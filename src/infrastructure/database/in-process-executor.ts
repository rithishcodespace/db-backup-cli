import path from 'path';
import { createReadStream, existsSync } from 'fs';
import { spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import { DatabaseConfig } from '../../microservices/shared/types';
import { resolveDatabaseHost } from '../../microservices/shared/utils/service-utils';
import { performBackup as pgBackup, performRestore as pgRestore } from '../../microservices/database-services/postgres/service';
import { performBackup as mongoBackup, performRestore as mongoRestore } from '../../microservices/database-services/mongodb/service';
import { performBackup as sqliteBackup, performRestore as sqliteRestore } from '../../microservices/database-services/sqlite/service';
import { MySQLIncrementalBackupManager } from '../../microservices/database-services/mysql/manager';

export type InProcessDbConfig = DatabaseConfig & { type?: string };

export async function executeInProcessBackup(
  dbConfig: InProcessDbConfig,
  backupType: string,
  options: any = {}
): Promise<any> {
  const backupId = options?.backupId || uuidv4();
  const dbType = (dbConfig.type || '').toLowerCase();

  switch (dbType) {
    case 'postgresql':
    case 'postgres':
      return pgBackup(backupId, dbConfig, backupType, options);

    case 'mongodb':
    case 'mongo':
      return mongoBackup(backupId, dbConfig, backupType, options);

    case 'sqlite':
    case 'sqlite3':
      return sqliteBackup(backupId, dbConfig, backupType, options);

    case 'mysql':
    case 'mariadb': {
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
      }

      let result: any;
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
          parentId =
            latestChain.increments.length > 0
              ? latestChain.increments[latestChain.increments.length - 1].id
              : latestChain.fullBackup.id;
        }
        result = await backupManager.createIncrementalBackup(dbConfig, parentId, { ...options, backupId });
      } else {
        throw new Error(`Unsupported backup type: ${backupType}`);
      }

      return {
        success: true,
        backupId,
        filePath: result.file,
        fileName: result.file ? path.basename(result.file) : undefined,
        fileSize: result.size,
        encrypted: Boolean(options?.encrypt && options?.encryptionKey),
        encryptionType: options?.encrypt && options?.encryptionKey ? 'aes-256-gcm' : null,
        ...result,
      };
    }

    default:
      throw new Error(`Unsupported database type: ${dbConfig.type}`);
  }
}

export async function executeInProcessRestore(
  dbConfig: InProcessDbConfig,
  backupFilePath: string,
  options: any = {}
): Promise<{ success: boolean; duration: number; message: string }> {
  const dbType = (dbConfig.type || '').toLowerCase();

  switch (dbType) {
    case 'postgresql':
    case 'postgres':
      return pgRestore(dbConfig, backupFilePath, options);

    case 'mongodb':
    case 'mongo':
      return mongoRestore(dbConfig, backupFilePath, options);

    case 'sqlite':
    case 'sqlite3':
      return sqliteRestore(dbConfig, backupFilePath, options);

    case 'mysql':
    case 'mariadb': {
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
        mysqlProc.stderr.on('data', (d) => {
          stderr += d.toString();
        });
        mysqlProc.on('error', reject);
        mysqlProc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`mysql restore failed with exit code ${code}: ${stderr.trim()}`));
        });
        const rs = createReadStream(backupFilePath);
        rs.on('error', reject);
        rs.pipe(mysqlProc.stdin);
      });
      return {
        success: true,
        duration: (Date.now() - startTime) / 1000,
        message: 'MySQL restore completed successfully',
      };
    }

    default:
      throw new Error(`Unsupported database type: ${dbConfig.type}`);
  }
}
