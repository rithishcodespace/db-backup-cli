import { spawn, execFileSync, ChildProcess } from 'child_process';
import { createGzip } from 'zlib';
import { pipeline } from 'stream/promises';
import { v4 as uuidv4 } from 'uuid';
import { createWriteStream, createReadStream, existsSync, mkdirSync, openSync, closeSync, writeFileSync, unlinkSync } from 'fs';
import { promises as fs } from 'fs';
import path from 'path';
import mysql from 'mysql2/promise';
import { DatabaseConfig } from '../../shared/types';
import { createModuleLogger } from '../../../logger';
import { ReentrantFileLock } from './locks/reentrant-file-lock';
import { ChecksumTransform } from './transforms/checksum';
import { BinlogHeaderTransform } from './transforms/binlog-header';
import { EncryptionTransform } from './transforms/encryption';
import { DecryptionTransform } from './transforms/decryption';
import { IncrementalBackupMetadata, BackupChain, BackupResult } from './types';
import { createHash } from 'crypto';
import { resolveDatabaseHost } from '../../shared/utils/service-utils';
import { cryptoService } from '../../../infrastructure/crypto/aes256-crypto.service';
import { metadataClient } from '../../../lib/metadata-client';

const log = createModuleLogger('mysql-backup-manager');

export const ALGORITHM = 'aes-256-gcm';
export const IV_LENGTH = 16;
export const TAG_LENGTH = 16;
export const DEFAULT_TIMEOUT = 3600000;
export const MAGIC_BYTES = 'MYSQLBACKUP';
export const ENCRYPTION_VERSION = 1;
export const MAX_RETRIES = 3;
export const RETRY_DELAY = 1000;

export class MySQLIncrementalBackupManager {
    private connection: mysql.Connection | null = null;
    private backupDir: string;
    private metadataFile: string;
    private fileLock: ReentrantFileLock;
    private isRestoring: boolean = false;
    private restoreLockFile: string;
    private activeProcesses: ChildProcess[] = [];
    private connectionPromise: Promise<mysql.Connection> | null = null;
    private timeout: number;
    private static instance: MySQLIncrementalBackupManager | null = null;

    constructor(baseDir?: string, timeout?: number) {
        this.backupDir = baseDir || path.join(process.cwd(), 'backups', 'mysql');
        this.metadataFile = path.join(this.backupDir, 'metadata.json');
        this.restoreLockFile = path.join(this.backupDir, '.restore.lock');
        this.fileLock = new ReentrantFileLock(this.metadataFile);
        this.timeout = timeout || DEFAULT_TIMEOUT;
        
        if (!existsSync(this.backupDir)) {
            mkdirSync(this.backupDir, { recursive: true });
        }
    }

    static getInstance(baseDir?: string, timeout?: number): MySQLIncrementalBackupManager {
        if (!MySQLIncrementalBackupManager.instance) {
            MySQLIncrementalBackupManager.instance = new MySQLIncrementalBackupManager(baseDir, timeout);
        }
        return MySQLIncrementalBackupManager.instance;
    }

    private async getConnection(dbConfig: DatabaseConfig): Promise<mysql.Connection> {
        if (this.connection) {
            try {
                await this.connection.query('SELECT 1');
                return this.connection;
            } catch {
                this.connection = null;
                this.connectionPromise = null;
            }
        }

        if (!this.connectionPromise) {
            this.connectionPromise = mysql.createConnection({
                host: resolveDatabaseHost(dbConfig.host),
                port: dbConfig.port || 3306,
                user: dbConfig.username,
                password: dbConfig.password,
                database: dbConfig.database,
                multipleStatements: true,
                connectTimeout: 30000,
            });
        }

        this.connection = await this.connectionPromise;
        this.connectionPromise = null;
        return this.connection;
    }

    private async closeConnection(): Promise<void> {
        if (this.connection) {
            try {
                await this.connection.end();
            } catch (error) {
                log.warn('Error closing MySQL connection', { error });
            }
            this.connection = null;
            this.connectionPromise = null;
        }
    }

    private trackProcess(proc: ChildProcess): void {
        this.activeProcesses.push(proc);
        proc.on('exit', () => {
            const index = this.activeProcesses.indexOf(proc);
            if (index > -1) {
                this.activeProcesses.splice(index, 1);
            }
        });
    }

    private killAllProcesses(): void {
        for (const proc of this.activeProcesses) {
            try {
                if (!proc.killed) {
                    proc.kill('SIGTERM');
                    setTimeout(() => {
                        if (!proc.killed) {
                            proc.kill('SIGKILL');
                        }
                    }, 5000);
                }
            } catch (error) {
                log.warn('Failed to kill process', { error });
            }
        }
        this.activeProcesses = [];
    }

    async executeWithTimeout<T>(
        proc: ChildProcess,
        operation: () => Promise<T>,
        timeoutMs: number = this.timeout
    ): Promise<T> {
        this.trackProcess(proc);
        
        let timeoutId: NodeJS.Timeout;
        const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
                try {
                    if (!proc.killed) {
                        proc.kill('SIGTERM');
                        setTimeout(() => {
                            if (!proc.killed) {
                                proc.kill('SIGKILL');
                            }
                        }, 5000);
                    }
                } catch (error) {
                }
                reject(new Error(`Operation timed out after ${timeoutMs}ms`));
            }, timeoutMs);
        });

        try {
            return await Promise.race([operation(), timeoutPromise]);
        } finally {
            clearTimeout(timeoutId!);
        }
    }

    async executeWithRetry<T>(
        operation: () => Promise<T>,
        maxRetries: number = MAX_RETRIES
    ): Promise<T> {
        let lastError: Error | null = null;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                return await operation();
            } catch (error) {
                lastError = error instanceof Error ? error : new Error(String(error));
                log.warn(`Operation failed (attempt ${attempt}/${maxRetries})`, { error: lastError.message });
                if (attempt < maxRetries) {
                    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY * Math.pow(2, attempt - 1)));
                }
            }
        }
        throw lastError || new Error('Operation failed after retries');
    }

    async validatePrivileges(dbConfig: DatabaseConfig): Promise<{ valid: boolean; missing: string[] }> {
        const requiredPrivileges = ['SELECT', 'RELOAD', 'LOCK TABLES', 'REPLICATION CLIENT', 'REPLICATION SLAVE', 'PROCESS'];
        const missing: string[] = [];

        try {
            const conn = await this.getConnection(dbConfig);
            const [rows] = await conn.query("SHOW GRANTS FOR CURRENT_USER()") as any;
            const grants = rows.map((row: any) => Object.values(row)[0] as string).join(' ');
            
            for (const priv of requiredPrivileges) {
                if (!grants.includes(priv) && !grants.includes('ALL PRIVILEGES') && !grants.includes('ALL')) {
                    missing.push(priv);
                }
            }
        } catch (error) {
            log.error('Failed to validate privileges', { error });
            return { valid: false, missing: ['Unable to validate privileges'] };
        }

        return { valid: missing.length === 0, missing };
    }

    async checkBinlogStatus(dbConfig: DatabaseConfig): Promise<{
        enabled: boolean;
        format: string;
        retention?: number;
        error?: string;
    }> {
        try {
            const conn = await this.getConnection(dbConfig);
            const [rows] = await conn.query("SHOW VARIABLES LIKE 'log_bin'") as any;
            const enabled = rows[0]?.Value === 'ON' || rows[0]?.Value === '1';
            
            if (!enabled) {
                return { enabled: false, format: 'N/A', error: 'Binary logging is not enabled (log_bin = OFF).' };
            }

            const [formatRows] = await conn.query("SHOW VARIABLES LIKE 'binlog_format'") as any;
            const format = formatRows[0]?.Value || 'ROW';

            let retention: number | undefined;
            try {
                const [retentionRows] = await conn.query("SHOW VARIABLES LIKE 'binlog_expire_logs_seconds'") as any;
                if (retentionRows[0]?.Value) {
                    retention = parseInt(retentionRows[0].Value, 10) / 86400;
                }
            } catch {
            }

            return { enabled: true, format, retention };
        } catch (error: any) {
            log.error('Failed to check binlog status', { error: error.message });
            return { enabled: false, format: 'N/A', error: error.message };
        }
    }

    async getCurrentBinlogPosition(dbConfig: DatabaseConfig): Promise<{ file: string; position: number }> {
        const conn = await this.getConnection(dbConfig);
        try {
            const [rows] = await conn.query("SHOW BINARY LOG STATUS") as any;
            if (rows && rows.length > 0) {
                return { file: rows[0].File, position: parseInt(rows[0].Position, 10) };
            }
        } catch {
        }

        const [rows] = await conn.query("SHOW MASTER STATUS") as any;
        if (!rows || rows.length === 0) {
            throw new Error('Failed to get binlog position. Ensure REPLICATION CLIENT privilege and binary logging is enabled.');
        }

        return { file: rows[0].File, position: parseInt(rows[0].Position, 10) };
    }

    async listBinlogFiles(dbConfig: DatabaseConfig): Promise<string[]> {
        const conn = await this.getConnection(dbConfig);
        const [rows] = await conn.query("SHOW BINARY LOGS") as any;
        return rows.map((row: any) => row.Log_name);
    }

    async createFullBackup(dbConfig: DatabaseConfig, options: any = {}): Promise<BackupResult> {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupId = options.backupId || `full_${timestamp}_${uuidv4().slice(0, 8)}`;
        const fileName = `${backupId}.sql.gz`;
        const filePath = path.join(this.backupDir, fileName);

        log.info('Creating full backup', { backupId, database: dbConfig.database });

        const binlogStatus = await this.getCurrentBinlogPosition(dbConfig);

        const binDir = path.join(process.cwd(), 'bin');
        const envPath = process.env.PATH ? `${process.env.PATH}:${binDir}` : binDir;
        const env = { ...process.env, PATH: envPath, MYSQL_PWD: dbConfig.password };

        let binlogFlag = '--source-data=2';
        try {
            const verOut = execFileSync('mysqldump', ['--version'], { env, encoding: 'utf8' });
            if (/MariaDB|Distrib 10\.|Distrib 11\.|Distrib 5\./i.test(verOut)) {
                binlogFlag = '--master-data=2';
            }
        } catch {
            // fallback to default flag
        }

        const args = [
            `--host=${resolveDatabaseHost(dbConfig.host)}`,
            `--port=${String(dbConfig.port || 3306)}`,
            `--user=${dbConfig.username}`,
            `--single-transaction`,
            `--routines`,
            `--triggers`,
            `--events`,
            `--hex-blob`,
            `--add-drop-table`,
            `--flush-logs`,
            binlogFlag,
            dbConfig.database
        ];

        if (options.tables && options.tables.length > 0) {
            args.push(...options.tables);
        }

        if (options.excludeTables && options.excludeTables.length > 0) {
            options.excludeTables.forEach((table: string) => {
                args.push(`--ignore-table=${dbConfig.database}.${table}`);
            });
        }

        const mysqldump = spawn('mysqldump', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });

        const writeStream = createWriteStream(filePath);
        const gzip = createGzip();
        const checksumTransform = new ChecksumTransform();
        const binlogHeaderTransform = new BinlogHeaderTransform();

        let stderrOutput = '';
        mysqldump.stderr.on('data', (data) => {
            stderrOutput += data.toString();
            log.debug('mysqldump stderr', { backupId, msg: data.toString().substring(0, 200) });
        });

        await this.executeWithRetry(async () => {
            await this.executeWithTimeout(mysqldump, async () => {
                await pipeline(mysqldump.stdout, binlogHeaderTransform, gzip, checksumTransform, writeStream);
            });
        });

        if (mysqldump.exitCode !== null) {
            if (mysqldump.exitCode !== 0) {
                throw new Error(`mysqldump exited with code ${mysqldump.exitCode}: ${stderrOutput}`);
            }
        } else {
            await new Promise<void>((resolve, reject) => {
                mysqldump.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`mysqldump exited with code ${code}: ${stderrOutput}`));
                });
                mysqldump.on('error', reject);
            });
        }

        const headerCoord = binlogHeaderTransform.getBinlogCoordinate();
        const startFile = headerCoord.file || binlogStatus.file;
        const startPos = headerCoord.position !== null ? headerCoord.position : binlogStatus.position;

        const stats = await fs.stat(filePath);
        const checksum = checksumTransform.getChecksum();

        let encryptionMetadata = null;
        let finalFilePath = filePath;
        let finalFileName = fileName;

        if (options.encrypt && options.encryptionKey) {
            const encryptionResult = await this.encryptBackupFile(filePath, options.encryptionKey, fileName);
            finalFilePath = encryptionResult.filePath;
            finalFileName = encryptionResult.fileName;
            encryptionMetadata = encryptionResult.metadata;
        }

        const metadata: IncrementalBackupMetadata = {
            id: backupId,
            type: 'full',
            database: dbConfig.database,
            baseBackupId: backupId,
            parentBackupId: null,
            backupLevel: 0,
            startBinlogFile: startFile,
            startBinlogPosition: startPos,
            endBinlogFile: startFile,
            endBinlogPosition: startPos,
            timestamp: new Date(),
            file: finalFileName,
            size: stats.size,
            checksum: checksum,
            encrypted: !!encryptionMetadata,
            status: 'success'
        };

        await this.saveMetadata(metadata);

        log.info('Full backup completed', { 
            backupId, size: stats.size, binlogFile: startFile, 
            binlogPosition: startPos, encrypted: !!encryptionMetadata 
        });

        return {
            success: true,
            backupId,
            file: finalFilePath,
            binlogFile: startFile,
            binlogPosition: startPos,
            endBinlogFile: startFile,
            endBinlogPosition: startPos,
            baseBackupId: backupId,
            parentBackupId: null,
            backupLevel: 0,
            size: stats.size,
            metadata,
            checksum,
            encryptionMetadata: encryptionMetadata || undefined
        };
    }

    private async encryptBackupFile(filePath: string, encryptionKey: string, _originalFileName: string): Promise<{
        filePath: string;
        fileName: string;
        metadata: { iv: string; tag: string; algorithm: string; version: number };
    }> {
        const encryptedFileName = `${path.basename(filePath, '.sql.gz')}_encrypted.enc`;
        const encryptedFilePath = path.join(path.dirname(filePath), encryptedFileName);

        const encResult = await cryptoService.encryptFile(filePath, encryptedFilePath, encryptionKey);

        await fs.unlink(filePath);

        return {
            filePath: encryptedFilePath,
            fileName: encryptedFileName,
            metadata: {
                iv: encResult.iv,
                tag: encResult.tag,
                algorithm: encResult.algorithm,
                version: ENCRYPTION_VERSION,
            },
        };
    }

    private async decryptBackupFile(filePath: string, encryptionKey: string): Promise<string> {
        const decryptedPath = filePath.replace('_encrypted.enc', '_decrypted.sql.gz');
        
        const readStream = createReadStream(filePath);
        const writeStream = createWriteStream(decryptedPath);
        const decryptTransform = new DecryptionTransform(encryptionKey);
        
        await pipeline(readStream, decryptTransform, writeStream);
        
        return decryptedPath;
    }

    async createIncrementalBackup(dbConfig: DatabaseConfig, parentBackupId: string, options: any = {}): Promise<any> {
        const allMetadata = await this.listMetadata();
        const parent = allMetadata.find((m: any) => m.id === parentBackupId);

        if (!parent) {
            throw new Error(`Parent backup not found for ID: ${parentBackupId}`);
        }

        if (parent.status && parent.status !== 'success') {
            throw new Error(`Parent backup '${parentBackupId}' status is '${parent.status}'. Incremental backup requires a successful parent.`);
        }

        const baseBackupId = parent.baseBackupId || parent.id;
        const backupLevel = (parent.backupLevel ?? 0) + 1;
        const startBinlogFile = parent.endBinlogFile || parent.startBinlogFile;
        const startBinlogPosition = parent.endBinlogPosition || parent.startBinlogPosition;

        const binlogStatusCheck = await this.checkBinlogStatus(dbConfig);
        if (!binlogStatusCheck.enabled) {
            throw new Error(`Incremental backup failed: binary logging is disabled on MySQL server (log_bin = OFF). ${binlogStatusCheck.error || ''}`);
        }

        const binlogFiles = await this.listBinlogFiles(dbConfig);
        const startFileIndex = binlogFiles.indexOf(startBinlogFile);

        if (startFileIndex === -1) {
            throw new Error(`Cannot create incremental backup: required parent binary log '${startBinlogFile}' has been purged from MySQL server.`);
        }

        const currentServerPos = await this.getCurrentBinlogPosition(dbConfig);
        const endBinlogFile = currentServerPos.file;
        const endBinlogPosition = currentServerPos.position;

        const endFileIndex = binlogFiles.indexOf(endBinlogFile);

        if (endFileIndex < startFileIndex) {
            throw new Error(`Invalid binlog file sequence: end file '${endBinlogFile}' precedes start file '${startBinlogFile}'.`);
        }

        if (endFileIndex === startFileIndex && endBinlogPosition <= startBinlogPosition) {
            throw new Error(`No new binary log events since parent backup (start: ${startBinlogFile}:${startBinlogPosition}, current: ${endBinlogFile}:${endBinlogPosition}).`);
        }

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupId = options.backupId || `inc_${timestamp}_${uuidv4().slice(0, 8)}`;
        const fileName = `${backupId}.sql.gz`;
        const filePath = path.join(this.backupDir, fileName);

        log.info('Creating incremental backup', { 
            backupId, parentId: parentBackupId, baseBackupId, backupLevel,
            start: `${startBinlogFile}:${startBinlogPosition}`,
            end: `${endBinlogFile}:${endBinlogPosition}`
        });

        const targetBinlogFiles = binlogFiles.slice(startFileIndex, endFileIndex + 1);

        const binDir = path.join(process.cwd(), 'bin');
        const envPath = process.env.PATH ? `${process.env.PATH}:${binDir}` : binDir;
        const env = { ...process.env, PATH: envPath, MYSQL_PWD: dbConfig.password };
        const mysqlbinlogArgs = [
            `--host=${resolveDatabaseHost(dbConfig.host)}`,
            `--port=${String(dbConfig.port || 3306)}`,
            `--user=${dbConfig.username}`,
            `--read-from-remote-server`,
            `--start-position=${String(startBinlogPosition)}`,
            `--stop-position=${String(endBinlogPosition)}`,
            ...targetBinlogFiles
        ];

        const mysqlbinlog = spawn('mysqlbinlog', mysqlbinlogArgs, {
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        const writeStream = createWriteStream(filePath);
        const gzip = createGzip();
        const checksumTransform = new ChecksumTransform();

        let stderrOutput = '';
        mysqlbinlog.stderr.on('data', (data) => {
            stderrOutput += data.toString();
            log.debug('mysqlbinlog stderr', { backupId, msg: data.toString().substring(0, 200) });
        });

        try {
            await this.executeWithRetry(async () => {
                await this.executeWithTimeout(mysqlbinlog, async () => {
                    await pipeline(mysqlbinlog.stdout, gzip, checksumTransform, writeStream);
                });
            });

            if (mysqlbinlog.exitCode !== null) {
                if (mysqlbinlog.exitCode !== 0) {
                    throw new Error(`mysqlbinlog exited with code ${mysqlbinlog.exitCode}: ${stderrOutput}`);
                }
            } else {
                await new Promise<void>((resolve, reject) => {
                    mysqlbinlog.on('close', (code) => {
                        if (code === 0) resolve();
                        else reject(new Error(`mysqlbinlog exited with code ${code}: ${stderrOutput}`));
                    });
                    mysqlbinlog.on('error', reject);
                });
            }

            const stats = await fs.stat(filePath);
            if (stats.size === 0) {
                throw new Error('mysqlbinlog produced an empty backup file.');
            }

            const checksum = checksumTransform.getChecksum();

            let encryptionMetadata = null;
            let finalFilePath = filePath;
            let finalFileName = fileName;

            if (options.encrypt && options.encryptionKey) {
                const encryptionResult = await this.encryptBackupFile(filePath, options.encryptionKey, fileName);
                finalFilePath = encryptionResult.filePath;
                finalFileName = encryptionResult.fileName;
                encryptionMetadata = encryptionResult.metadata;
            }

            const metadata: IncrementalBackupMetadata = {
                id: backupId,
                type: 'incremental',
                database: dbConfig.database,
                baseBackupId: baseBackupId,
                parentBackupId: parentBackupId,
                backupLevel: backupLevel,
                fullBackupId: baseBackupId,
                startBinlogFile: startBinlogFile,
                startBinlogPosition: startBinlogPosition,
                endBinlogFile: endBinlogFile,
                endBinlogPosition: endBinlogPosition,
                binlogFiles: targetBinlogFiles,
                timestamp: new Date(),
                file: finalFileName,
                size: stats.size,
                checksum: checksum,
                encrypted: !!encryptionMetadata,
                status: 'success'
            };

            await this.saveMetadata(metadata);

            log.info('Incremental backup completed', {
                backupId, size: stats.size,
                start: `${startBinlogFile}:${startBinlogPosition}`,
                end: `${endBinlogFile}:${endBinlogPosition}`
            });

            return {
                success: true,
                backupId,
                file: finalFilePath,
                startBinlogFile: startBinlogFile,
                startBinlogPosition: startBinlogPosition,
                endBinlogFile: endBinlogFile,
                endBinlogPosition: endBinlogPosition,
                binlogFile: startBinlogFile,
                binlogPosition: startBinlogPosition,
                baseBackupId: baseBackupId,
                parentBackupId: parentBackupId,
                backupLevel: backupLevel,
                size: stats.size,
                metadata,
                checksum
            };
        } catch (error) {
            const failedMeta: IncrementalBackupMetadata = {
                id: backupId,
                type: 'incremental',
                database: dbConfig.database,
                baseBackupId: baseBackupId,
                parentBackupId: parentBackupId,
                backupLevel: backupLevel,
                startBinlogFile: startBinlogFile,
                startBinlogPosition: startBinlogPosition,
                endBinlogFile: endBinlogFile,
                endBinlogPosition: endBinlogPosition,
                timestamp: new Date(),
                file: fileName,
                size: 0,
                encrypted: false,
                status: 'failed'
            };
            await this.saveMetadata(failedMeta);
            if (existsSync(filePath)) {
                try { await fs.unlink(filePath); } catch {}
            }
            throw error;
        }
    }

    async getBackupChain(targetBackupId: string): Promise<BackupChain | null> {
        await this.fileLock.acquire();
        try {
            const allMetadata = await this.listMetadata();
            const target = allMetadata.find((m: any) => m.id === targetBackupId);
            if (!target) {
                return null;
            }

            const chainList: IncrementalBackupMetadata[] = [target];
            let current = target;

            while (current.parentBackupId) {
                const parent = allMetadata.find((m: any) => m.id === current.parentBackupId);
                if (!parent) {
                    throw new Error(`Broken backup chain: parent '${current.parentBackupId}' missing for backup '${current.id}'.`);
                }
                if (chainList.some(item => item.id === parent.id)) {
                    throw new Error(`Circular parent backup reference detected at '${parent.id}'.`);
                }
                chainList.unshift(parent);
                current = parent;
            }

            const fullBackup = chainList[0];
            if (fullBackup.type !== 'full') {
                throw new Error(`Chain root '${fullBackup.id}' is not a full base backup.`);
            }

            const increments = chainList.slice(1);
            return { fullBackup, increments };
        } finally {
            this.fileLock.release();
        }
    }

    async validateBackupChain(chain: BackupChain): Promise<void> {
        const full = chain.fullBackup;
        if (full.status && full.status !== 'success') {
            throw new Error(`Full base backup '${full.id}' status is '${full.status}'. Restore rejected.`);
        }

        const fullPath = path.join(this.backupDir, full.file);
        if (!existsSync(fullPath)) {
            throw new Error(`Base backup file missing from storage: ${fullPath}`);
        }

        if (full.checksum) {
            const calculated = await this.calculateFileChecksum(fullPath);
            if (calculated !== full.checksum) {
                throw new Error(`Checksum mismatch for base backup '${full.id}'. File may be corrupted.`);
            }
        }

        let previous: IncrementalBackupMetadata = full;

        for (let i = 0; i < chain.increments.length; i++) {
            const current = chain.increments[i];

            if (current.status && current.status !== 'success') {
                throw new Error(`Incremental backup '${current.id}' status is '${current.status}'. Restore rejected.`);
            }

            const incPath = path.join(this.backupDir, current.file);
            if (!existsSync(incPath)) {
                throw new Error(`Incremental backup file missing from storage: ${incPath}`);
            }

            if (current.checksum) {
                const calculated = await this.calculateFileChecksum(incPath);
                if (calculated !== current.checksum) {
                    throw new Error(`Checksum mismatch for incremental backup '${current.id}'. File may be corrupted.`);
                }
            }

            const prevEndFile = previous.endBinlogFile || previous.startBinlogFile;
            const prevEndPos = previous.endBinlogPosition || previous.startBinlogPosition;

            if (current.startBinlogFile !== prevEndFile || current.startBinlogPosition !== prevEndPos) {
                throw new Error(`Coordinate discontinuity in chain between '${previous.id}' (ends at ${prevEndFile}:${prevEndPos}) and '${current.id}' (starts at ${current.startBinlogFile}:${current.startBinlogPosition}).`);
            }

            const expectedLevel = (previous.backupLevel ?? 0) + 1;
            if (current.backupLevel !== undefined && current.backupLevel !== expectedLevel) {
                throw new Error(`Level mismatch in chain for backup '${current.id}'. Expected level ${expectedLevel}, got ${current.backupLevel}.`);
            }

            previous = current;
        }
    }

    async listBackupChains(): Promise<BackupChain[]> {
        await this.fileLock.acquire();
        try {
            const allMetadata = await this.listMetadata();
            const fullBackups = allMetadata.filter((m: any) => m.type === 'full' && m.status === 'success');
            
            const chains: BackupChain[] = [];
            for (const full of fullBackups) {
                const chain = await this.getBackupChain(full.id);
                if (chain) {
                    chains.push(chain);
                }
            }
            
            return chains;
        } finally {
            this.fileLock.release();
        }
    }

    async restoreToPointInTime(dbConfig: DatabaseConfig, targetBackupId: string, targetTime?: Date): Promise<void> {
        let lockFd: number | null = null;
        try {
            lockFd = openSync(this.restoreLockFile, 'wx');
        } catch (error) {
            throw new Error('A restore operation is already in progress.');
        }

        try {
            writeFileSync(this.restoreLockFile, JSON.stringify({
                pid: process.pid,
                startTime: new Date().toISOString(),
                backupId: targetBackupId
            }));

            this.isRestoring = true;

            const chain = await this.getBackupChain(targetBackupId);
            if (!chain) {
                throw new Error(`Backup chain not found for ID: ${targetBackupId}`);
            }

            log.info('Validating backup chain before restore', { targetBackupId });
            await this.validateBackupChain(chain);

            log.info('Starting restore execution', { targetBackupId, targetTime: targetTime?.toISOString() || 'latest' });

            await this.restoreFullBackup(dbConfig, chain.fullBackup);

            let appliedCount = 0;
            for (const inc of chain.increments) {
                if (targetTime && new Date(inc.timestamp) > targetTime) {
                    log.info('Stopping incremental application at target time', { targetTime: targetTime.toISOString() });
                    break;
                }

                await this.applyIncrementalBackup(dbConfig, inc);
                appliedCount++;
            }

            log.info('Restore completed successfully', { targetBackupId, incrementsApplied: appliedCount });
        } finally {
            this.isRestoring = false;
            if (lockFd !== null) {
                try {
                    closeSync(lockFd);
                    if (existsSync(this.restoreLockFile)) {
                        unlinkSync(this.restoreLockFile);
                    }
                } catch (error) {
                    log.warn('Failed to release restore lock', { error });
                }
            }
        }
    }

    private async calculateFileChecksum(filePath: string): Promise<string> {
        const hash = createHash('sha256');
        const stream = createReadStream(filePath);
        
        return new Promise((resolve, reject) => {
            stream.on('data', (data) => hash.update(data));
            stream.on('end', () => resolve(hash.digest('hex')));
            stream.on('error', reject);
        });
    }

    private async restoreFullBackup(dbConfig: DatabaseConfig, fullBackup: IncrementalBackupMetadata): Promise<void> {
        let filePath = path.join(this.backupDir, fullBackup.file);
        
        if (!existsSync(filePath)) {
            throw new Error(`Full base backup file not found: ${filePath}`);
        }

        let restoreFile = filePath;
        if (fullBackup.encrypted) {
            const key = process.env.BACKUP_ENCRYPTION_KEY;
            if (!key) {
                throw new Error('Encryption key not found in environment');
            }
            restoreFile = await this.decryptBackupFile(filePath, key);
        }

        const binDir = path.join(process.cwd(), 'bin');
        const envPath = process.env.PATH ? `${process.env.PATH}:${binDir}` : binDir;
        const env = { ...process.env, PATH: envPath, MYSQL_PWD: dbConfig.password };

        const gunzip = spawn('gunzip', ['-c', restoreFile]);
        this.trackProcess(gunzip);
        
        const mysqlArgs = [
            `--host=${resolveDatabaseHost(dbConfig.host)}`,
            `--port=${String(dbConfig.port || 3306)}`,
            `--user=${dbConfig.username}`,
            dbConfig.database
        ];

        const mysqlProcess = spawn('mysql', mysqlArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
        this.trackProcess(mysqlProcess);

        let stderrOutput = '';
        mysqlProcess.stderr.on('data', (data) => {
            stderrOutput += data.toString();
        });

        await this.executeWithRetry(async () => {
            await this.executeWithTimeout(mysqlProcess, async () => {
                await pipeline(gunzip.stdout, mysqlProcess.stdin);
            });
        });

        if (mysqlProcess.exitCode !== null) {
            if (mysqlProcess.exitCode !== 0) {
                throw new Error(`mysql restore failed with code ${mysqlProcess.exitCode}: ${stderrOutput}`);
            }
        } else {
            await new Promise<void>((resolve, reject) => {
                mysqlProcess.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`mysql restore failed with code ${code}: ${stderrOutput}`));
                });
                mysqlProcess.on('error', reject);
                gunzip.on('error', reject);
            });
        }

        if (restoreFile !== filePath && existsSync(restoreFile)) {
            await fs.unlink(restoreFile);
        }

        log.info('Full base backup restored', { file: fullBackup.file });
    }

    private async applyIncrementalBackup(dbConfig: DatabaseConfig, inc: IncrementalBackupMetadata): Promise<void> {
        let sqlFile = path.join(this.backupDir, inc.file);
        
        if (!existsSync(sqlFile)) {
            throw new Error(`Incremental backup file not found: ${sqlFile}`);
        }

        let restoreFile = sqlFile;
        if (inc.encrypted) {
            const key = process.env.BACKUP_ENCRYPTION_KEY;
            if (!key) {
                throw new Error('Encryption key not found in environment');
            }
            restoreFile = await this.decryptBackupFile(sqlFile, key);
        }

        const binDir = path.join(process.cwd(), 'bin');
        const envPath = process.env.PATH ? `${process.env.PATH}:${binDir}` : binDir;
        const env = { ...process.env, PATH: envPath, MYSQL_PWD: dbConfig.password };

        const gunzip = spawn('gunzip', ['-c', restoreFile]);
        this.trackProcess(gunzip);
        
        const mysqlArgs = [
            `--host=${resolveDatabaseHost(dbConfig.host)}`,
            `--port=${String(dbConfig.port || 3306)}`,
            `--user=${dbConfig.username}`,
            dbConfig.database
        ];

        const mysqlProcess = spawn('mysql', mysqlArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
        this.trackProcess(mysqlProcess);

        let stderrOutput = '';
        mysqlProcess.stderr.on('data', (data) => {
            stderrOutput += data.toString();
        });

        await this.executeWithRetry(async () => {
            await this.executeWithTimeout(mysqlProcess, async () => {
                await pipeline(gunzip.stdout, mysqlProcess.stdin);
            });
        });

        await new Promise<void>((resolve, reject) => {
            mysqlProcess.on('close', (code) => {
                if (code === 0) resolve();
                else reject(new Error(`mysql incremental restore failed for '${inc.id}' with code ${code}: ${stderrOutput}`));
            });
            mysqlProcess.on('error', reject);
            gunzip.on('error', reject);
        });

        if (restoreFile !== sqlFile && existsSync(restoreFile)) {
            await fs.unlink(restoreFile);
        }

        log.info('Incremental backup applied successfully', { id: inc.id });
    }

    async cleanup(retentionDays: number = 7): Promise<void> {
        await this.fileLock.acquire();
        try {
            const allMetadata = await this.listMetadata();
            const cutoff = new Date();
            cutoff.setDate(cutoff.getDate() - retentionDays);

            const toDelete: any[] = [];
            const toKeep: any[] = [];

            for (const meta of allMetadata) {
                const isOld = new Date(meta.timestamp) < cutoff;
                if (isOld) {
                    toDelete.push(meta);
                } else {
                    toKeep.push(meta);
                }
            }

            for (const meta of toDelete) {
                try {
                    const filePath = path.join(this.backupDir, meta.file);
                    if (existsSync(filePath)) {
                        await fs.rm(filePath, { recursive: true, force: true });
                    }
                    log.info('Deleted old backup', { id: meta.id });
                } catch (error) {
                    log.warn('Failed to delete old backup', { id: meta.id, error });
                }
            }

            await fs.writeFile(this.metadataFile, JSON.stringify(toKeep, null, 2));
            log.info('Cleanup completed', { deleted: toDelete.length, kept: toKeep.length, retentionDays });
        } finally {
            this.fileLock.release();
        }
    }

    private async saveMetadata(metadata: any): Promise<void> {
        try {
            const payload = {
                baseBackupId: metadata.baseBackupId || null,
                parentBackupId: metadata.parentBackupId || null,
                backupLevel: metadata.backupLevel ?? 0,
                binlogFile: metadata.startBinlogFile || metadata.endBinlogFile || null,
                binlogPosition: metadata.startBinlogPosition ?? metadata.endBinlogPosition ?? null,
                checksum: metadata.checksum || null,
                encrypted: Boolean(metadata.encrypted),
                metadata,
            };
            const existing = await metadataClient.getJob(metadata.id).catch(() => null);
            if (existing) {
                await metadataClient.updateJob(metadata.id, payload);
            } else {
                await metadataClient.createJob({
                    id: metadata.id,
                    dbType: 'mysql',
                    dbName: metadata.database || 'unknown',
                    backupType: metadata.type || 'full',
                    status: metadata.status || 'success',
                    fileName: metadata.file || null,
                    fileSize: metadata.size || null,
                    ...payload,
                });
            }
            return;
        } catch (err) {
            log.debug('Metadata service unavailable for MySQL chain save, falling back to local file', { error: (err as Error).message });
        }

        await this.fileLock.acquire();
        try {
            let allMetadata: any[] = [];
            if (existsSync(this.metadataFile)) {
                const content = await fs.readFile(this.metadataFile, 'utf-8');
                try {
                    allMetadata = JSON.parse(content);
                } catch {
                    allMetadata = [];
                }
            }

            allMetadata = allMetadata.filter((m: any) => m.id !== metadata.id);
            allMetadata.push(metadata);
            await fs.writeFile(this.metadataFile, JSON.stringify(allMetadata, null, 2));
        } finally {
            this.fileLock.release();
        }
    }

    private async listMetadata(): Promise<any[]> {
        try {
            const res = await metadataClient.listJobs({ dbType: 'mysql', take: 500 });
            if (res?.jobs && Array.isArray(res.jobs)) {
                return res.jobs
                    .map((job: any) => {
                        const m = job.metadata || {};
                        return {
                            id: job.id,
                            type: m.type || job.backupType || 'full',
                            database: m.database || job.dbName,
                            baseBackupId: job.baseBackupId || m.baseBackupId || job.id,
                            parentBackupId: job.parentBackupId || m.parentBackupId || null,
                            backupLevel: job.backupLevel ?? m.backupLevel ?? 0,
                            startBinlogFile: m.startBinlogFile || job.binlogFile || '',
                            startBinlogPosition: m.startBinlogPosition ?? job.binlogPosition ?? 0,
                            endBinlogFile: m.endBinlogFile || job.binlogFile || '',
                            endBinlogPosition: m.endBinlogPosition ?? job.binlogPosition ?? 0,
                            timestamp: m.timestamp || job.startedAt,
                            file: m.file || job.fileName || '',
                            size: m.size || job.fileSize || 0,
                            checksum: job.checksum || m.checksum || '',
                            encrypted: Boolean(job.encrypted),
                            status: job.status || m.status || 'success',
                        };
                    })
                    .filter((m: any) => m.file || m.startBinlogFile);
            }
        } catch (err) {
            log.debug('Metadata service unavailable for MySQL chain list, falling back to local file', { error: (err as Error).message });
        }

        if (!existsSync(this.metadataFile)) {
            return [];
        }

        const content = await fs.readFile(this.metadataFile, 'utf-8');
        try {
            return JSON.parse(content);
        } catch {
            return [];
        }
    }

    async shutdown(): Promise<void> {
        log.info('Shutting down manager...');
        this.killAllProcesses();
        await this.closeConnection();
        if (this.fileLock.isHeld()) {
            this.fileLock.release();
        }
        MySQLIncrementalBackupManager.instance = null;
        log.info('Manager shutdown complete');
    }
}