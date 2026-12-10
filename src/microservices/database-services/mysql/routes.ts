import express from 'express';
import path from 'path';
import { createReadStream, existsSync } from 'fs';
import { spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import { createModuleLogger } from '../../../logger';
import { MySQLIncrementalBackupManager } from './manager';
import { resolveDatabaseHost } from '../../shared/utils/service-utils';
import {
  validateBody,
  validateQuery,
  BackupRequestSchema,
  MySQLRestoreSchema,
  MySQLCheckBinlogSchema,
  MySQLCleanupSchema,
  MySQLListBackupsQuerySchema,
} from '../../../validators';

const log = createModuleLogger('mysql-backup-routes');
const router = express.Router();

router.post('/backup', validateBody(BackupRequestSchema), async (req, res) => {
    const { dbConfig, backupType, options } = req.body;
    const backupId = options?.backupId || uuidv4();
    
    log.info('Received MySQL backup request', { backupId, database: dbConfig.database, type: backupType });
    
    try {
        const backupManager = MySQLIncrementalBackupManager.getInstance(options?.backupDir, options?.timeout);
        
        const privilegeCheck = await backupManager.validatePrivileges(dbConfig);
        if (!privilegeCheck.valid) {
            throw new Error(`Missing required MySQL privileges: ${privilegeCheck.missing.join(', ')}`);
        }

        if (backupType === 'incremental') {
            const status = await backupManager.checkBinlogStatus(dbConfig);
            if (!status.enabled) {
                throw new Error(`Binlog is not enabled. ${status.error || 'Please enable log_bin in MySQL config.'}`);
            }
            log.info('Binlog status checked', { format: status.format, retention: status.retention });
        }

        let result;
        if (backupType === 'full' || backupType === 'full-backup') {
            result = await backupManager.createFullBackup(dbConfig, { ...options, backupId });
        } else if (backupType === 'incremental') {
            let parentId = options?.parentBackupId;
            if (!parentId) {
                const chains = await backupManager.listBackupChains();
                if (chains.length === 0) {
                    throw new Error('No full backup found. Please create a full backup first.');
                }
                const latestChain = chains[chains.length - 1];
                if (latestChain.increments.length > 0) {
                    parentId = latestChain.increments[latestChain.increments.length - 1].id;
                } else {
                    parentId = latestChain.fullBackup.id;
                }
            }
            result = await backupManager.createIncrementalBackup(dbConfig, parentId, { ...options, backupId });
        } else {
            throw new Error(`Unsupported backup type: ${backupType}`);
        }
        
        res.json({
            success: true,
            backupId,
            filePath: result.file,
            fileName: result.file ? path.basename(result.file) : undefined,
            fileSize: result.size,
            encrypted: Boolean(options?.encrypt && options?.encryptionKey),
            encryptionType: options?.encrypt && options?.encryptionKey ? 'aes-256-gcm' : null,
            ...result,
        });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        log.error('MySQL backup failed', { backupId, error: errorMessage });
        res.status(500).json({ success: false, backupId, error: errorMessage });
    }
});

router.get('/backups', validateQuery(MySQLListBackupsQuerySchema), async (req, res) => {
    try {
        const { backupDir } = req.query;
        const backupManager = new MySQLIncrementalBackupManager(backupDir as string);
        const chains = await backupManager.listBackupChains();
        res.json({ success: true, chains, total: chains.length });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        res.status(500).json({ success: false, error: errorMessage });
    }
});

router.post('/restore', validateBody(MySQLRestoreSchema), async (req, res) => {
    const { dbConfig, backupId, backupFilePath, targetTime, options } = req.body;
    
    log.info('Received MySQL restore request', { backupId, backupFilePath, targetTime });
    
    try {
        if (backupFilePath) {
            if (!existsSync(backupFilePath)) {
                throw new Error(`Backup file not found: ${backupFilePath}`);
            }
            const host = resolveDatabaseHost(dbConfig.host || 'localhost');
            const port = String(dbConfig.port || 3306);
            const args = [
                `--host=${host}`,
                `--port=${port}`,
                `--user=${dbConfig.username || 'root'}`,
                dbConfig.database,
            ];
            const env = { ...process.env, MYSQL_PWD: dbConfig.password };
            const startTime = Date.now();
            await new Promise<void>((resolve, reject) => {
                const mysqlProc = spawn('mysql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
                let stderr = '';
                mysqlProc.stderr.on('data', (d) => { stderr += d.toString(); });
                mysqlProc.on('error', reject);
                mysqlProc.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`mysql restore failed with exit code ${code}: ${stderr.trim()}`));
                });
                const rs = createReadStream(backupFilePath);
                rs.on('error', reject);
                rs.pipe(mysqlProc.stdin);
            });
            res.json({
                success: true,
                duration: (Date.now() - startTime) / 1000,
                message: 'MySQL restore completed successfully',
            });
            return;
        }

        if (!backupId) {
            throw new Error('Either backupId or backupFilePath is required for MySQL restore.');
        }

        const backupManager = MySQLIncrementalBackupManager.getInstance(options?.backupDir, options?.timeout);
        
        const chain = await backupManager.getBackupChain(backupId);
        if (!chain) {
            throw new Error(`Backup chain not found for ID: ${backupId}`);
        }

        const targetDate = targetTime ? new Date(targetTime) : undefined;
        await backupManager.restoreToPointInTime(dbConfig, backupId, targetDate);
        
        res.json({
            success: true,
            backupId,
            targetTime: targetDate?.toISOString() || 'latest',
            message: 'Restore completed successfully'
        });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        log.error('MySQL restore failed', { backupId, error: errorMessage });
        res.status(500).json({ success: false, backupId, error: errorMessage });
    }
});

router.post('/check-binlog', validateBody(MySQLCheckBinlogSchema), async (req, res) => {
    const { dbConfig } = req.body;
    
    try {
        const backupManager = new MySQLIncrementalBackupManager();
        const status = await backupManager.checkBinlogStatus(dbConfig);
        res.json({ success: true, ...status });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        res.status(500).json({ success: false, error: errorMessage });
    }
});

router.post('/cleanup', validateBody(MySQLCleanupSchema), async (req, res) => {
    const { retentionDays, backupDir } = req.body;
    
    try {
        const backupManager = new MySQLIncrementalBackupManager(backupDir);
        await backupManager.cleanup(retentionDays || 7);
        res.json({ success: true, retentionDays: retentionDays || 7, message: 'Cleanup completed successfully' });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        res.status(500).json({ success: false, error: errorMessage });
    }
});

export default router;