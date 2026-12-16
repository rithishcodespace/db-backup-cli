import { backupRepository } from '../repositories/backup.repository';
import { backupService } from './backup.service';
import { createModuleLogger } from '../utils/logger';
import {
  DashboardSummaryDTO,
  ActiveBackupDTO,
  QueueStatsDTO,
  QueueStateCounts,
  SystemHealthDTO,
  ServiceHealthItem,
  BackupHistoryDTO,
  LogItemDTO,
  AlertDTO,
} from '../types/dashboard.types';

const log = createModuleLogger('dashboard-service');

const MAX_CONCURRENT_BACKUPS = parseInt(process.env.MAX_CONCURRENT_BACKUPS || '3', 10);

function toIso(d: any): string | null {
  if (!d) return null;
  if (typeof d.toISOString === 'function') return d.toISOString();
  const parsed = new Date(d);
  return isNaN(parsed.getTime()) ? String(d) : parsed.toISOString();
}

export function humanizeError(rawError: string | null | undefined): string {
  if (!rawError) return 'No detailed error message was recorded.';
  const err = rawError.toString();

  if (err.includes('ECONNREFUSED')) {
    return 'Database Connection Error: The target database server refused the connection. Please verify that the database service is running on the specified host and port.';
  }
  if (err.includes('ETIMEDOUT') || err.includes('timeout')) {
    return 'Connection Timeout: The database or network request timed out. High server load or firewall block might be delaying responses.';
  }
  if (err.includes('Access denied') || err.includes('Authentication failed') || err.includes('password') || err.includes('ER_ACCESS_DENIED')) {
    return 'Authentication Failure: The configured database credentials (username/password) were rejected by the database server.';
  }
  if (err.includes('NoSuchBucket') || err.includes('InvalidAccessKeyId') || err.includes('SignatureDoesNotMatch') || err.includes('s3')) {
    return 'S3 Storage Error: Cloud storage provider rejected the upload. Check your AWS access key, secret key, or S3 bucket name.';
  }
  if (err.includes('ENOSPC') || err.includes('space left on device')) {
    return 'Storage Disk Full: The local disk destination ran out of available storage space during backup creation.';
  }
  if (err.includes('pg_dump') || err.includes('mysqldump') || err.includes('mongodump')) {
    return 'CLI Tool Error: The underlying database backup binary failed to execute. Ensure native client utilities are installed.';
  }
  if (err.includes('Queue is full')) {
    return 'Queue Saturation: The backup queue has reached maximum allowed waiting items. Please allow current backups to finish.';
  }

  return `Operational Issue: ${err.length > 180 ? err.substring(0, 180) + '...' : err}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || isNaN(bytes) || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export class DashboardService {
  async getQueueStats(): Promise<QueueStatsDTO> {
    const emptyStats: QueueStateCounts = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0, total: 0 };
    try {
      const [waiting, active, completed, failed] = await Promise.all([
        backupRepository.countJobs({ status: { in: ['pending', 'PENDING', 'queued'] } }).catch(() => 0),
        backupRepository.countJobs({ status: { in: ['running', 'RUNNING'] } }).catch(() => 0),
        backupRepository.countJobs({ status: { in: ['success', 'SUCCESS', 'completed'] } }).catch(() => 0),
        backupRepository.countJobs({ status: { in: ['failed', 'FAILED'] } }).catch(() => 0),
      ]);

      return {
        backupQueue: {
          waiting,
          active,
          completed,
          failed,
          delayed: 0,
          total: waiting + active + completed + failed,
        },
        storageQueue: emptyStats,
        notificationQueue: emptyStats,
      };
    } catch (err) {
      log.error('Failed to get queue stats', { error: (err as any).message });
      return {
        backupQueue: emptyStats,
        storageQueue: emptyStats,
        notificationQueue: emptyStats,
      };
    }
  }

  async getActiveBackups(): Promise<ActiveBackupDTO[]> {
    try {
      const activeJobs = await backupRepository.findActiveJobs();
      const results: ActiveBackupDTO[] = [];
      const now = Date.now();

      for (const job of activeJobs) {
        const progress: number | null = job.status === 'running' ? 50 : 10;
        const stage = job.status === 'running' ? 'Executing Backup' : 'Pending';

        const elapsedSeconds = Math.max(0, Math.floor((now - new Date(job.startedAt).getTime()) / 1000));

        results.push({
          id: job.id,
          dbType: job.dbType,
          dbName: job.dbName,
          backupType: job.backupType,
          status: job.status,
          startedAt: toIso(job.startedAt) || new Date().toISOString(),
          elapsedSeconds,
          stage,
          progress,
          fileName: job.fileName,
          storageLocationName: job.storageLocation?.name || null,
          storageType: job.storageType || job.storageLocation?.type || 'local',
          error: job.error,
        });
      }

      return results;
    } catch (err) {
      log.error('Failed to fetch active backups', { error: (err as any).message });
      return [];
    }
  }

  async getSummary(): Promise<DashboardSummaryDTO> {
    const activeBackups = await this.getActiveBackups();
    const queueStats = await this.getQueueStats();
    const activeConcurrencyCount = queueStats.backupQueue.active || activeBackups.length;

    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [total24h, failed24h, healthData] = await Promise.all([
      backupRepository.countJobsSince(since24h).catch(() => 0),
      backupRepository.countJobsSince(since24h, ['failed', 'FAILED']).catch(() => 0),
      this.getSystemHealth().catch(() => null),
    ]);

    const success24h = Math.max(0, total24h - failed24h);
    const successRate24h = total24h > 0 ? Math.round((success24h / total24h) * 100) : 100;

    let systemStatus: 'healthy' | 'degraded' | 'critical' = 'healthy';
    if (healthData) {
      systemStatus = healthData.status;
    } else if (failed24h > 0 || queueStats.backupQueue.failed > 0) {
      systemStatus = 'degraded';
    }

    const alerts = await this.getAlerts();

    return {
      activeBackupsCount: activeBackups.length,
      maxConcurrencyLimit: MAX_CONCURRENT_BACKUPS,
      activeConcurrencyCount,
      queueStats,
      successRate24h,
      totalBackups24h: total24h,
      failedBackups24h: failed24h,
      systemStatus,
      alertsCount: alerts.length,
      timestamp: new Date().toISOString(),
    };
  }

  async getBackupHistory(query: {
    status?: string;
    dbType?: string;
    search?: string;
    limit?: number;
    page?: number;
  }): Promise<{ backups: BackupHistoryDTO[]; total: number; page: number; limit: number }> {
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const page = Math.max(1, query.page || 1);
    const skip = (page - 1) * limit;

    const whereClause: any = {};
    if (query.status && query.status !== 'all') {
      const s = query.status.trim();
      whereClause.status = { in: [s.toLowerCase(), s.toUpperCase()] };
    }
    if (query.dbType && query.dbType !== 'all') {
      whereClause.dbType = query.dbType.toLowerCase();
    }
    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      whereClause.OR = [
        { id: { contains: q } },
        { dbName: { contains: q } },
        { fileName: { contains: q } },
        { backupName: { contains: q } },
      ];
    }

    const [jobs, total] = await Promise.all([
      backupRepository.findManyJobs({
        where: whereClause,
        include: { storageLocation: true },
        orderBy: { startedAt: 'desc' },
        take: limit,
        skip: skip,
      }),
      backupRepository.countJobs(whereClause),
    ]);

    const backups: BackupHistoryDTO[] = jobs.map((job: any) => ({
      id: job.id,
      dbType: job.dbType,
      dbName: job.dbName,
      backupType: job.backupType,
      status: job.status,
      startedAt: toIso(job.startedAt) || new Date().toISOString(),
      completedAt: toIso(job.completedAt),
      durationSeconds: job.duration ? job.duration : null,
      fileSizeBytes: job.fileSize || null,
      formattedSize: formatBytes(job.fileSize),
      fileName: job.fileName,
      filePath: job.filePath,
      storageType: job.storageType || job.storageLocation?.type || 'local',
      storageName: job.storageLocation?.name || null,
      error: job.error,
      humanError: job.error ? humanizeError(job.error) : null,
      checksum: job.checksum ?? null,
      encrypted: Boolean(job.encrypted),
      encryptionType: job.encryptionType ?? null,
      encryptionMetadata: job.encryptionMetadata ?? null,
      metadata: job.metadata,
    }));

    return { backups, total, page, limit };
  }

  async getLogs(query: {
    level?: string;
    jobId?: string;
    search?: string;
    limit?: number;
  }): Promise<LogItemDTO[]> {
    const limit = Math.min(200, Math.max(1, query.limit || 50));
    const whereClause: any = {};

    if (query.level && query.level !== 'ALL') {
      whereClause.level = query.level.toUpperCase();
    }
    if (query.jobId && query.jobId.trim()) {
      whereClause.backupJobId = query.jobId.trim();
    }
    if (query.search && query.search.trim()) {
      whereClause.message = { contains: query.search.trim() };
    }

    const logs = await backupRepository.findLogs({
      where: whereClause,
      take: limit,
      orderBy: { timestamp: 'desc' },
    });

    return logs.map((l: any) => ({
      id: l.id,
      backupJobId: l.backupJobId,
      timestamp: toIso(l.timestamp) || new Date().toISOString(),
      level: (l.level?.toUpperCase() as any) || 'INFO',
      message: l.message,
      details: l.details,
    }));
  }

  async getAlerts(): Promise<AlertDTO[]> {
    const alerts: AlertDTO[] = [];
    const nowStr = new Date().toISOString();

    const failedJobs = await backupRepository.findRecentFailedJobs(
      new Date(Date.now() - 24 * 60 * 60 * 1000),
      5
    );

    for (const job of failedJobs) {
      alerts.push({
        id: `failed-job-${job.id}`,
        type: 'error',
        title: `Backup Failed: ${job.dbType}/${job.dbName}`,
        message: humanizeError(job.error),
        humanizedAction: 'Check database connectivity and credentials in CLI',
        timestamp: toIso(job.startedAt) || new Date().toISOString(),
        source: 'Backup Execution',
      });
    }

    return alerts;
  }

  async getSystemHealth(): Promise<SystemHealthDTO> {
    const start = Date.now();
    let dbOk = true;
    try {
      await backupRepository.countJobs();
    } catch {
      dbOk = false;
    }

    const serviceResults: ServiceHealthItem[] = [
      {
        name: 'dbvault Daemon',
        port: parseInt(process.env.PORT || '3000', 10),
        status: 'healthy',
        url: `http://localhost:${process.env.PORT || '3000'}/health`,
        responseTimeMs: 1,
      },
      {
        name: 'SQLite WAL Metadata Store',
        port: 0,
        status: dbOk ? 'healthy' : 'unhealthy',
        url: 'sqlite://backup-meta.db',
        responseTimeMs: Date.now() - start,
      },
    ];

    const queueStats = await this.getQueueStats();

    return {
      status: dbOk ? 'healthy' : 'critical',
      services: serviceResults,
      workers: [
        {
          name: 'In-Process Backup Executor',
          concurrency: MAX_CONCURRENT_BACKUPS,
          activeCount: queueStats.backupQueue.active,
          status: 'running',
        },
      ],
      redisConnected: false,
      timestamp: new Date().toISOString(),
    };
  }

  async cancelWaitingJob(id: string): Promise<{ success: boolean; message: string }> {
    const job = await backupRepository.findJobById(id);
    if (!job) {
      throw new Error(`Job ${id} not found`);
    }
    if (!['pending', 'PENDING', 'queued'].includes(job.status)) {
      throw new Error(`Only PENDING or QUEUED jobs can be cancelled. Current job state is '${job.status}'.`);
    }

    await backupRepository.updateJob(id, {
      status: 'CANCELLED',
      completedAt: new Date(),
      error: 'Cancelled by operator via Dashboard.',
    });

    log.info('Waiting job cancelled by operator', { jobId: id });
    return {
      success: true,
      message: `Job ${id} was cancelled safely.`,
    };
  }

  async triggerBackup(payload: {
    dbType: string;
    dbName: string;
    backupType?: string;
    storageType?: string;
  }): Promise<{ success: boolean; backupId?: string; message: string }> {
    const dbType = (payload.dbType || 'postgresql').toLowerCase();
    const dbName = payload.dbName || 'appdb';
    const backupType = payload.backupType || 'full';
    const storageType = payload.storageType || 'local';

    try {
      const response = await backupService.triggerBackup(
        {
          dbConfig: {
            type: dbType as any,
            database: dbName,
          },
          backupType: backupType as any,
          options: {
            backupName: `${dbName}_${backupType}_${Date.now()}`,
            storage: {
              name: storageType,
              type: storageType as any,
            },
          },
        },
        'dashboard-admin-ui'
      );

      return {
        success: true,
        backupId: response.backupId,
        message: response.message || `Quick backup triggered for ${dbType}/${dbName}`,
      };
    } catch (err: any) {
      const errMsg = err?.message || 'Failed to trigger backup';
      log.error('Failed to trigger quick backup', { error: errMsg });
      throw new Error(errMsg);
    }
  }
}

export const dashboardService = new DashboardService();
export default dashboardService;
