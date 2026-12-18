import fs from 'fs';
import path from 'path';
import os from 'os';
import { prisma, connectDatabase } from '../config/database';
import { config } from '../config';
import { StorageProviderFactory } from '../infrastructure/storage/storage-provider.factory';
import { keyManager } from '../lib/key-manager';
import { createModuleLogger } from '../utils/logger';

const log = createModuleLogger('retention-service');

export interface PruneOptions {
  days?: number;
  keepMin?: number;
  dbType?: string;
  dbName?: string;
  dryRun?: boolean;
  now?: Date;
}

export interface PrunedBackupItem {
  id: string;
  dbType: string;
  dbName: string;
  storageType: string;
  location: string;
  fileSize: number;
  startedAt: Date;
  expiresAt: Date | null;
}

export interface PruneFailureItem {
  id: string;
  error: string;
}

export interface PruneResult {
  dryRun: boolean;
  scanned: number;
  pruned: PrunedBackupItem[];
  skipped: number;
  failed: PruneFailureItem[];
  bytesFreed: number;
}

function extractS3Key(storagePath?: string | null, fileName?: string | null): string {
  if (storagePath) {
    const s3Match = storagePath.match(/^s3:\/\/[^/]+\/(.+)$/);
    if (s3Match) {
      return s3Match[1];
    }
    return storagePath;
  }
  return fileName || '';
}

export class RetentionService {
  constructor(
    private readonly db: any = prisma,
    private readonly ensureDb: () => Promise<void> = connectDatabase,
    private readonly storageFactory: typeof StorageProviderFactory = StorageProviderFactory
  ) {}

  async pruneExpired(options: PruneOptions = {}): Promise<PruneResult> {
    await this.ensureDb();

    const now = options.now ?? new Date();
    const dryRun = Boolean(options.dryRun);
    const keepMin = Math.max(0, options.keepMin ?? 0);

    const where: Record<string, any> = {
      status: 'success',
    };
    if (options.dbType) where.dbType = options.dbType;
    if (options.dbName) where.dbName = options.dbName;

    const jobs: any[] = await this.db.backupJob.findMany({
      where,
      include: { storageLocation: true },
      orderBy: { startedAt: 'desc' },
    });

    // Track protected newest backups per (dbType, dbName) when keepMin > 0
    const protectedIds = new Set<string>();
    if (keepMin > 0) {
      const counts = new Map<string, number>();
      for (const job of jobs) {
        const key = `${job.dbType}:${job.dbName}`;
        const count = counts.get(key) || 0;
        if (count < keepMin) {
          protectedIds.add(job.id);
          counts.set(key, count + 1);
        }
      }
    }

    const cutoff =
      options.days !== undefined && options.days >= 0
        ? new Date(now.getTime() - options.days * 86400_000)
        : null;

    const candidates = jobs.filter((job) => {
      if (protectedIds.has(job.id)) return false;
      if (cutoff) {
        const refDate = new Date(job.completedAt || job.startedAt);
        return refDate <= cutoff;
      }
      if (!job.expiresAt) return false;
      return new Date(job.expiresAt) <= now;
    });

    const result: PruneResult = {
      dryRun,
      scanned: jobs.length,
      pruned: [],
      skipped: jobs.length - candidates.length,
      failed: [],
      bytesFreed: 0,
    };

    for (const job of candidates) {
      const location = job.storagePath || job.filePath || job.fileName || '';
      const item: PrunedBackupItem = {
        id: job.id,
        dbType: job.dbType,
        dbName: job.dbName,
        storageType: job.storageType || 'local',
        location,
        fileSize: job.fileSize || 0,
        startedAt: new Date(job.startedAt),
        expiresAt: job.expiresAt ? new Date(job.expiresAt) : null,
      };

      if (dryRun) {
        result.pruned.push(item);
        result.bytesFreed += item.fileSize;
        continue;
      }

      try {
        await this.deleteArtifact(job);
        await this.db.backupJob.update({
          where: { id: job.id },
          data: { status: 'pruned' },
        });
        result.pruned.push(item);
        result.bytesFreed += item.fileSize;
        log.info('Pruned expired backup', {
          backupId: job.id,
          storageType: item.storageType,
          location,
        });
      } catch (err: any) {
        const message = err?.message || 'Unknown prune failure';
        log.warn('Failed to prune expired backup', { backupId: job.id, error: message });
        result.failed.push({ id: job.id, error: message });
      }
    }

    return result;
  }

  private async deleteArtifact(job: any): Promise<void> {
    if (job.storageType === 's3') {
      const storageLocation = job.storageLocation;
      if (!storageLocation) {
        throw new Error('Missing S3 storage location metadata for backup');
      }
      const key = extractS3Key(job.storagePath, job.fileName);
      if (!key) {
        throw new Error('Missing S3 object key for backup');
      }
      const decryptedStorage = { ...storageLocation };
      if (typeof decryptedStorage.accessKey === 'string' && decryptedStorage.accessKey.length > 0) {
        try { decryptedStorage.accessKey = keyManager.decryptSecret(decryptedStorage.accessKey); } catch { /* leave as-is */ }
      }
      if (typeof decryptedStorage.secretKey === 'string' && decryptedStorage.secretKey.length > 0) {
        try { decryptedStorage.secretKey = keyManager.decryptSecret(decryptedStorage.secretKey); } catch { /* leave as-is */ }
      }
      const provider = this.storageFactory.create(decryptedStorage);
      if (typeof provider.delete === 'function') {
        await provider.delete(key);
      }
      return;
    }

    // Local disk cleanup
    const candidates: string[] = [];
    if (job.filePath) candidates.push(job.filePath);
    if (job.fileName) {
      const localBase = config.get('storage.localPath') || path.join(os.homedir(), '.db-backup', 'backups');
      candidates.push(path.join(localBase, job.fileName));
    }

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        fs.unlinkSync(candidate);
        return;
      }
    }

    log.warn('Local backup file already missing during prune', {
      backupId: job.id,
      filePath: job.filePath,
    });
  }
}

export const retentionService = new RetentionService();

