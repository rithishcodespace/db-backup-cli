import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../../generated/prisma/client';
import { env } from './env';
import { createModuleLogger } from '../logger';

const log = createModuleLogger('database-config');

function ensureSqliteDir(databaseUrl: string): void {
  if (!databaseUrl.startsWith('file:')) return;
  const dbFilePath = databaseUrl.replace(/^file:/, '');
  const dir = path.dirname(path.resolve(dbFilePath));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

ensureSqliteDir(env.DATABASE_URL);

const adapter = new PrismaBetterSqlite3({
  url: env.DATABASE_URL,
});

export const prisma = new PrismaClient({
  adapter,
});

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS "StorageLocation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "config" JSONB,
    "bucket" TEXT,
    "region" TEXT,
    "accessKey" TEXT,
    "secretKey" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "default" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "BackupJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dbType" TEXT NOT NULL,
    "dbName" TEXT NOT NULL,
    "backupType" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "filePath" TEXT,
    "fileName" TEXT,
    "fileSize" INTEGER,
    "compressedSize" INTEGER,
    "checksum" TEXT,
    "baseBackupId" TEXT,
    "parentBackupId" TEXT,
    "backupLevel" INTEGER,
    "walPosition" TEXT,
    "binlogFile" TEXT,
    "binlogPosition" INTEGER,
    "oplogTimestamp" TEXT,
    "backupName" TEXT,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" DATETIME,
    "duration" INTEGER,
    "expiresAt" DATETIME,
    "storageType" TEXT NOT NULL DEFAULT 'local',
    "storagePath" TEXT,
    "storageRegion" TEXT,
    "storageLocationId" TEXT,
    "compressionType" TEXT,
    "encryptionType" TEXT,
    "encrypted" BOOLEAN NOT NULL DEFAULT false,
    "encryptionMetadata" JSONB,
    "backupVersion" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "metadata" JSONB,
    CONSTRAINT "BackupJob_storageLocationId_fkey" FOREIGN KEY ("storageLocationId") REFERENCES "StorageLocation" ("id") ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "BackupSchedule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "dbType" TEXT NOT NULL,
    "dbName" TEXT NOT NULL,
    "schedule" TEXT NOT NULL,
    "backupType" TEXT NOT NULL,
    "compress" BOOLEAN NOT NULL DEFAULT true,
    "storageType" TEXT NOT NULL,
    "retention" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "notifyOnSuccess" BOOLEAN NOT NULL DEFAULT false,
    "notifyOnError" BOOLEAN NOT NULL DEFAULT true,
    "slackWebhook" TEXT,
    "emailRecipients" TEXT,
    "metadata" JSONB,
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "lastRunAt" DATETIME,
    "nextRunAt" DATETIME,
    "lastRunStatus" TEXT,
    "error" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "BackupLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "backupJobId" TEXT NOT NULL,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "level" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "details" TEXT,
    CONSTRAINT "BackupLog_backupJobId_fkey" FOREIGN KEY ("backupJobId") REFERENCES "BackupJob" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "Notification" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "backupJobId" TEXT,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "recipient" TEXT,
    "subject" TEXT,
    "message" TEXT,
    "sentAt" DATETIME,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "Notification_backupJobId_fkey" FOREIGN KEY ("backupJobId") REFERENCES "BackupJob" ("id") ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "NotificationConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "smtpHost" TEXT,
    "smtpPort" INTEGER,
    "smtpUser" TEXT,
    "smtpPassword" TEXT,
    "from" TEXT,
    "to" TEXT,
    "webhook" TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_status_idx" ON "BackupJob"("status")`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_startedAt_idx" ON "BackupJob"("startedAt")`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_dbType_idx" ON "BackupJob"("dbType")`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_dbName_idx" ON "BackupJob"("dbName")`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_baseBackupId_idx" ON "BackupJob"("baseBackupId")`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_storageType_idx" ON "BackupJob"("storageType")`,
  `CREATE INDEX IF NOT EXISTS "BackupJob_expiresAt_idx" ON "BackupJob"("expiresAt")`,
  `CREATE INDEX IF NOT EXISTS "BackupSchedule_enabled_idx" ON "BackupSchedule"("enabled")`,
  `CREATE INDEX IF NOT EXISTS "BackupSchedule_nextRunAt_idx" ON "BackupSchedule"("nextRunAt")`,
  `CREATE INDEX IF NOT EXISTS "BackupLog_backupJobId_idx" ON "BackupLog"("backupJobId")`,
  `CREATE INDEX IF NOT EXISTS "BackupLog_timestamp_idx" ON "BackupLog"("timestamp")`,
  `CREATE INDEX IF NOT EXISTS "Notification_status_idx" ON "Notification"("status")`,
  `CREATE INDEX IF NOT EXISTS "Notification_createdAt_idx" ON "Notification"("createdAt")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "StorageLocation_name_key" ON "StorageLocation"("name")`,
  `CREATE INDEX IF NOT EXISTS "StorageLocation_type_idx" ON "StorageLocation"("type")`,
  `CREATE INDEX IF NOT EXISTS "StorageLocation_enabled_idx" ON "StorageLocation"("enabled")`,
  `CREATE INDEX IF NOT EXISTS "NotificationConfig_type_idx" ON "NotificationConfig"("type")`,
  `CREATE INDEX IF NOT EXISTS "NotificationConfig_enabled_idx" ON "NotificationConfig"("enabled")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "NotificationConfig_type_key" ON "NotificationConfig"("type")`,
];

async function ensureSqliteSchema(): Promise<void> {
  const existing = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='BackupJob'`
  );
  if (existing.length > 0) return;

  for (const stmt of SCHEMA_STATEMENTS) {
    await prisma.$executeRawUnsafe(stmt);
  }
  log.info('Initialized SQLite metadata schema on fresh database');
}

/**
 * Connect to metadata SQLite database and apply resilient locking pragmas.
 */
export async function connectDatabase(): Promise<void> {
  ensureSqliteDir(env.DATABASE_URL);
  await prisma.$connect();
  try {
    await prisma.$executeRawUnsafe('PRAGMA journal_mode = WAL;');
    await prisma.$executeRawUnsafe('PRAGMA busy_timeout = 5000;');
    await prisma.$executeRawUnsafe('PRAGMA synchronous = NORMAL;');
    await ensureSqliteSchema();
    log.debug('SQLite database connected with WAL and 5000ms busy_timeout');
  } catch (err) {
    log.debug('Pragma/schema initialization skipped or failed', { error: (err as any)?.message });
  }
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
}

export default prisma;
