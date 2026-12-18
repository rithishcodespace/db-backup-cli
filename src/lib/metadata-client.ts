import axios, { AxiosInstance, AxiosError } from 'axios';
import { createModuleLogger } from '../logger';
import { prisma, connectDatabase } from '../config/database';
import { keyManager } from './key-manager';

const log = createModuleLogger('metadata-client');

export interface MetadataClientConfig {
  baseUrl?: string;
  timeout?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface CreateJobInput {
  id?: string;
  dbType: string;
  dbName: string;
  backupType: string;
  status?: string;
  filePath?: string | null;
  fileName?: string | null;
  fileSize?: number | null;
  compressedSize?: number | null;
  checksum?: string | null;
  baseBackupId?: string | null;
  parentBackupId?: string | null;
  backupLevel?: number | null;
  walPosition?: string | null;
  binlogFile?: string | null;
  binlogPosition?: number | null;
  oplogTimestamp?: string | null;
  backupName?: string | null;
  startedAt?: Date | string;
  completedAt?: Date | string | null;
  duration?: number | null;
  expiresAt?: Date | string | null;
  storageType?: string;
  storagePath?: string | null;
  storageRegion?: string | null;
  storageLocationId?: string | null;
  compressionType?: string | null;
  encryptionType?: string | null;
  encrypted?: boolean;
  encryptionMetadata?: any;
  backupVersion?: string | null;
  retryCount?: number;
  error?: string | null;
  metadata?: any;
}

export interface UpdateJobInput {
  status?: string;
  filePath?: string | null;
  fileName?: string | null;
  fileSize?: number | null;
  compressedSize?: number | null;
  checksum?: string | null;
  baseBackupId?: string | null;
  parentBackupId?: string | null;
  backupLevel?: number | null;
  walPosition?: string | null;
  binlogFile?: string | null;
  binlogPosition?: number | null;
  oplogTimestamp?: string | null;
  backupName?: string | null;
  startedAt?: Date | string;
  completedAt?: Date | string | null;
  duration?: number | null;
  expiresAt?: Date | string | null;
  storageType?: string;
  storagePath?: string | null;
  storageRegion?: string | null;
  storageLocationId?: string | null;
  compressionType?: string | null;
  encryptionType?: string | null;
  encrypted?: boolean;
  encryptionMetadata?: any;
  backupVersion?: string | null;
  retryCount?: number;
  error?: string | null;
  metadata?: any;
}

export interface CreateScheduleInput {
  name?: string;
  dbType: string;
  dbName: string;
  schedule: string;
  backupType: string;
  compress?: boolean;
  storageType?: string;
  retention?: number;
  enabled?: boolean;
  notifyOnSuccess?: boolean;
  notifyOnError?: boolean;
  slackWebhook?: string | null;
  emailRecipients?: string | null;
  metadata?: any;
  createdBy?: string | null;
}

export interface CreateStorageInput {
  id?: string;
  name: string;
  type: string;
  bucket?: string | null;
  region?: string | null;
  accessKey?: string | null;
  secretKey?: string | null;
  config?: any;
  enabled?: boolean;
  default?: boolean;
}

export class MetadataClient {
  private readonly client: AxiosInstance;
  private baseUrl: string;
  private readonly gatewayUrl: string;
  private readonly hasCustomBaseUrl: boolean;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  constructor(config: MetadataClientConfig = {}) {
    this.hasCustomBaseUrl = Boolean(config.baseUrl);
    this.baseUrl = config.baseUrl || process.env.METADATA_SERVICE_URL || 'http://127.0.0.1:3005';
    this.gatewayUrl = process.env.GATEWAY_URL || 'http://127.0.0.1:3000';
    this.maxRetries = config.maxRetries !== undefined ? config.maxRetries : (process.env.METADATA_SERVICE_URL ? 2 : 0);
    this.retryDelayMs = config.retryDelayMs || 150;

    const axiosLib: any = axios;
    if (typeof axiosLib?.create === 'function') {
      this.client = axiosLib.create({
        baseURL: this.baseUrl,
        timeout: config.timeout || 5000,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
      });
    } else {
      this.client = axiosLib;
    }
  }

  private dbReady = false;

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private useDirectSqlite(): boolean {
    return !this.hasCustomBaseUrl && process.env.METADATA_MODE !== 'http';
  }

  private async ensureDb(): Promise<void> {
    if (!this.dbReady) {
      await connectDatabase();
      this.dbReady = true;
    }
  }

  private async request<T>(fn: () => Promise<{ data: T }>, operationName: string): Promise<T> {
    let attempt = 0;
    while (true) {
      attempt++;
      try {
        const response = await fn();
        return response.data;
      } catch (error: any) {
        const isAxios = axios.isAxiosError(error);
        const status = isAxios ? error.response?.status : undefined;
        const isNetworkOrTimeout = isAxios && (
          !error.response ||
          error.code === 'ECONNREFUSED' ||
          error.code === 'ECONNRESET' ||
          error.code === 'ETIMEDOUT' ||
          (status && status >= 502 && status <= 504)
        );

        // Fallback: If default port 3005 is unreachable on host, transparently route through API Gateway (:3000)
        if (
          isAxios &&
          error.code === 'ECONNREFUSED' &&
          !this.hasCustomBaseUrl &&
          this.baseUrl !== this.gatewayUrl &&
          !process.env.METADATA_SERVICE_URL
        ) {
          log.debug(`Metadata Service on ${this.baseUrl} unreachable, routing through API Gateway on ${this.gatewayUrl}`);
          this.baseUrl = this.gatewayUrl;
          if (this.client && (this.client as any).defaults) {
            (this.client as any).defaults.baseURL = this.gatewayUrl;
          }
          try {
            const fallbackResponse = await fn();
            return fallbackResponse.data;
          } catch (fallbackError: any) {
            error = fallbackError;
          }
        }

        if (isNetworkOrTimeout && attempt <= this.maxRetries) {
          log.warn(`Metadata Service call failed (${operationName}), retrying attempt ${attempt}/${this.maxRetries}...`, {
            error: error.message,
          });
          await new Promise((r) => setTimeout(r, this.retryDelayMs * Math.pow(2, attempt - 1)));
          continue;
        }

        // Format explicit descriptive error
        if (isAxios) {
          if (!error.response) {
            if (error.code === 'ECONNREFUSED') {
              throw new Error(`dbvault background runtime is offline. Run "dbvault start" to launch background services.`);
            }
            throw new Error(`Metadata service unavailable: ${error.message} (${operationName})`);
          }
          const respData = error.response.data;
          let serverError: string | undefined;
          if (respData) {
            if (respData.message && respData.error && respData.error !== respData.message) {
              serverError = `${respData.error}: ${respData.message}`;
            } else {
              serverError = respData.message || respData.error;
            }
          }
          const detailMsg = serverError ? `: ${serverError}` : ` (HTTP ${status})`;
          const customErr: any = new Error(`${operationName} failed${detailMsg}`);
          customErr.status = status;
          customErr.statusCode = status;
          customErr.response = error.response;
          throw customErr;
        }

        throw new Error(`${operationName} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // ==================== Health ====================

  async health(): Promise<{ status: string; database: string; uptime?: number; service?: string }> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      await prisma.$queryRawUnsafe('SELECT 1');
      return {
        service: 'sqlite-wal',
        status: 'healthy',
        database: 'connected',
      };
    }
    const res: any = await this.request(
      () => this.client.get('/health'),
      'Metadata service health check'
    );
    if (res && res.dependencies) {
      const metaHealthy = res.dependencies.metadataService?.status === 'healthy';
      return {
        service: 'metadata-service',
        status: metaHealthy ? 'healthy' : 'unhealthy',
        database: metaHealthy ? 'connected' : 'disconnected',
        uptime: res.uptime,
      };
    }
    return res;
  }

  // ==================== Backup Jobs ====================

  async createJob(data: CreateJobInput): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupJob.create({
        data: {
          ...data,
          startedAt: data.startedAt ? new Date(data.startedAt) : new Date(),
          completedAt: data.completedAt ? new Date(data.completedAt) : null,
          expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
        } as any,
      });
    }
    return this.request(
      () => this.client.post('/api/jobs', data),
      'Job creation'
    );
  }

  async getJob(id: string, includeLogs = false): Promise<any | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupJob.findUnique({
        where: { id },
        include: { storageLocation: true, ...(includeLogs ? { logs: true } : {}) },
      });
    }
    try {
      return await this.request(
        () => this.client.get(`/api/jobs/${encodeURIComponent(id)}`, {
          params: { includeLogs },
        }),
        `Get job '${id}'`
      );
    } catch (err: any) {
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        return null;
      }
      if (err.message && err.message.includes('HTTP 404')) {
        return null;
      }
      throw err;
    }
  }

  async updateJob(id: string, data: UpdateJobInput): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupJob.update({
        where: { id },
        data: {
          ...data,
          ...(data.startedAt !== undefined && { startedAt: new Date(data.startedAt) }),
          ...(data.completedAt !== undefined && { completedAt: data.completedAt ? new Date(data.completedAt) : null }),
          ...(data.expiresAt !== undefined && { expiresAt: data.expiresAt ? new Date(data.expiresAt) : null }),
        } as any,
      });
    }
    return this.request(
      () => this.client.patch(`/api/jobs/${encodeURIComponent(id)}`, data),
      `Job update '${id}'`
    );
  }

  async listJobs(params: {
    status?: string | string[];
    dbType?: string;
    dbName?: string;
    since?: Date | string;
    limit?: number;
    take?: number;
    skip?: number;
    orderBy?: 'asc' | 'desc';
  } = {}): Promise<{ success: boolean; jobs: any[]; total: number }> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const where: any = {};
      if (params.status) {
        where.status = Array.isArray(params.status) ? { in: params.status } : params.status;
      }
      if (params.dbType) where.dbType = params.dbType;
      if (params.dbName) where.dbName = params.dbName;
      if (params.since) where.startedAt = { gte: new Date(params.since) };
      const take = params.take ?? params.limit;
      const [jobs, total] = await Promise.all([
        prisma.backupJob.findMany({
          where,
          take,
          skip: params.skip,
          orderBy: { startedAt: params.orderBy || 'desc' },
          include: { storageLocation: true },
        }),
        prisma.backupJob.count({ where }),
      ]);
      return { success: true, jobs, total };
    }
    const queryParams: any = { ...params };
    if (Array.isArray(queryParams.status)) {
      queryParams.status = queryParams.status.join(',');
    }
    if (queryParams.since instanceof Date) {
      queryParams.since = queryParams.since.toISOString();
    }
    return this.request(
      () => this.client.get('/api/jobs', { params: queryParams }),
      'List jobs'
    );
  }

  async countJobs(where?: any): Promise<number> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupJob.count({ where });
    }
    const params: any = { countOnly: 'true' };
    if (where?.status) {
      params.status = Array.isArray(where.status?.in) ? where.status.in.join(',') : where.status;
    }
    if (where?.startedAt?.gte) {
      params.since = where.startedAt.gte instanceof Date ? where.startedAt.gte.toISOString() : where.startedAt.gte;
    }
    if (where?.dbType) params.dbType = where.dbType;
    if (where?.dbName) params.dbName = where.dbName;

    const res: any = await this.request(
      () => this.client.get('/api/jobs', { params }),
      'Count jobs'
    );
    return res.count || 0;
  }

  async getActiveJobs(): Promise<any[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupJob.findMany({
        where: { status: { in: ['running', 'pending', 'RUNNING', 'PENDING'] } },
        orderBy: { startedAt: 'desc' },
      });
    }
    const res: any = await this.request(
      () => this.client.get('/api/jobs-active'),
      'Get active jobs'
    );
    return res.jobs || [];
  }

  async getJobStats(since?: Date): Promise<{
    activeJobs: number;
    countSince: number;
    failedSince: number;
    totalJobs: number;
    recentFailed: any[];
  }> {
    const params: any = {};
    if (since) params.since = since.toISOString();
    return this.request(
      () => this.client.get('/api/jobs-stats', { params }),
      'Get job stats'
    );
  }

  // ==================== Backup Logs ====================

  async addLog(jobId: string, logData: { level: string; message: string; details?: string }): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupLog.create({
        data: { backupJobId: jobId, level: logData.level, message: logData.message, details: logData.details ?? null },
      });
    }
    return this.request(
      () => this.client.post(`/api/jobs/${encodeURIComponent(jobId)}/logs`, logData),
      `Add log to job '${jobId}'`
    );
  }

  async getJobLogs(jobId: string): Promise<any[]> {
    const res: any = await this.request(
      () => this.client.get(`/api/jobs/${encodeURIComponent(jobId)}/logs`),
      `Get logs for job '${jobId}'`
    );
    return res.logs || [];
  }

  async getLogs(params: { backupJobId?: string; level?: string; limit?: number; take?: number; skip?: number } = {}): Promise<any[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const where: any = {};
      if (params.backupJobId) where.backupJobId = params.backupJobId;
      if (params.level) where.level = params.level;
      return prisma.backupLog.findMany({
        where,
        take: params.take ?? params.limit,
        skip: params.skip,
        orderBy: { timestamp: 'desc' },
      });
    }
    const res: any = await this.request(
      () => this.client.get('/api/logs', { params }),
      'Query logs'
    );
    return res.logs || [];
  }

  // ==================== Schedules ====================

  async listSchedules(enabledOnly?: boolean): Promise<any[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupSchedule.findMany({
        where: enabledOnly !== undefined ? { enabled: enabledOnly } : undefined,
        orderBy: { createdAt: 'desc' },
      });
    }
    const params: any = {};
    if (enabledOnly !== undefined) params.enabled = String(enabledOnly);
    const res: any = await this.request(
      () => this.client.get('/api/schedules', { params }),
      'List schedules'
    );
    return res.schedules || [];
  }

  async countSchedules(where?: any): Promise<number> {
    const params: any = { countOnly: 'true' };
    if (where?.enabled !== undefined) params.enabled = String(where.enabled);
    const res: any = await this.request(
      () => this.client.get('/api/schedules', { params }),
      'Count schedules'
    );
    return res.count || 0;
  }

  async getSchedule(id: string): Promise<any | null> {
    try {
      return await this.request(
        () => this.client.get(`/api/schedules/${encodeURIComponent(id)}`),
        `Get schedule '${id}'`
      );
    } catch (err: any) {
      if (axios.isAxiosError(err) && err.response?.status === 404) return null;
      if (err.message && err.message.includes('HTTP 404')) return null;
      throw err;
    }
  }

  async createSchedule(data: CreateScheduleInput): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      return prisma.backupSchedule.create({ data: data as any });
    }
    return this.request(
      () => this.client.post('/api/schedules', data),
      'Create schedule'
    );
  }

  async updateSchedule(id: string, data: any): Promise<any> {
    return this.request(
      () => this.client.patch(`/api/schedules/${encodeURIComponent(id)}`, data),
      `Update schedule '${id}'`
    );
  }

  async deleteSchedule(id: string): Promise<boolean> {
    await this.request(
      () => this.client.delete(`/api/schedules/${encodeURIComponent(id)}`),
      `Delete schedule '${id}'`
    );
    return true;
  }

  // ==================== Storage Locations ====================

  private encryptStorageData(data: any): any {
    if (!data) return data;
    const copy = { ...data };
    if (typeof copy.accessKey === 'string' && copy.accessKey.length > 0) {
      copy.accessKey = keyManager.encryptSecret(copy.accessKey);
    }
    if (typeof copy.secretKey === 'string' && copy.secretKey.length > 0) {
      copy.secretKey = keyManager.encryptSecret(copy.secretKey);
    }
    return copy;
  }

  private decryptStorageRow(row: any): any {
    if (!row) return row;
    const copy = { ...row };
    if (typeof copy.accessKey === 'string' && copy.accessKey.length > 0) {
      try { copy.accessKey = keyManager.decryptSecret(copy.accessKey); } catch { /* leave as-is */ }
    }
    if (typeof copy.secretKey === 'string' && copy.secretKey.length > 0) {
      try { copy.secretKey = keyManager.decryptSecret(copy.secretKey); } catch { /* leave as-is */ }
    }
    return copy;
  }

  private encryptNotificationData(data: any): any {
    if (!data) return data;
    const copy = { ...data };
    if (typeof copy.smtpPassword === 'string' && copy.smtpPassword.length > 0) {
      copy.smtpPassword = keyManager.encryptSecret(copy.smtpPassword);
    }
    return copy;
  }

  private decryptNotificationRow(row: any): any {
    if (!row) return row;
    const copy = { ...row };
    if (typeof copy.smtpPassword === 'string' && copy.smtpPassword.length > 0) {
      try { copy.smtpPassword = keyManager.decryptSecret(copy.smtpPassword); } catch { /* leave as-is */ }
    }
    return copy;
  }

  async listStorage(enabledOnly?: boolean): Promise<any[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const rows = await prisma.storageLocation.findMany({
        where: enabledOnly !== undefined ? { enabled: enabledOnly } : undefined,
        orderBy: [{ default: 'desc' }, { createdAt: 'desc' }],
      });
      return rows.map((r) => this.decryptStorageRow(r));
    }
    const params: any = {};
    if (enabledOnly !== undefined) params.enabled = String(enabledOnly);
    const res: any = await this.request(
      () => this.client.get('/api/storage', { params }),
      'List storage locations'
    );
    return res.storages || [];
  }

  async countStorage(where?: any): Promise<number> {
    const params: any = { countOnly: 'true' };
    if (where?.enabled !== undefined) params.enabled = String(where.enabled);
    const res: any = await this.request(
      () => this.client.get('/api/storage', { params }),
      'Count storage locations'
    );
    return res.count || 0;
  }

  async getDefaultStorage(): Promise<any | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const row = await prisma.storageLocation.findFirst({ where: { default: true, enabled: true } });
      return this.decryptStorageRow(row);
    }
    try {
      return await this.request(
        () => this.client.get('/api/storage-default'),
        'Get default storage'
      );
    } catch (err: any) {
      if (err.status === 404 || err.statusCode === 404 || (axios.isAxiosError(err) && err.response?.status === 404)) return null;
      if (err.message && (err.message.includes('HTTP 404') || err.message.toLowerCase().includes('not found') || err.message.includes('No default storage'))) return null;
      throw err;
    }
  }

  async getStorage(nameOrId: string): Promise<any | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const row = await prisma.storageLocation.findFirst({ where: { OR: [{ name: nameOrId }, { id: nameOrId }] } });
      return this.decryptStorageRow(row);
    }
    try {
      return await this.request(
        () => this.client.get(`/api/storage/${encodeURIComponent(nameOrId)}`),
        `Get storage '${nameOrId}'`
      );
    } catch (err: any) {
      if (err.status === 404 || err.statusCode === 404 || (axios.isAxiosError(err) && err.response?.status === 404)) return null;
      if (err.message && (err.message.includes('HTTP 404') || err.message.toLowerCase().includes('not found'))) return null;
      throw err;
    }
  }

  async createStorage(data: CreateStorageInput): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      if (data.default) {
        await prisma.storageLocation.updateMany({ data: { default: false } });
      }
      const created = await prisma.storageLocation.create({ data: this.encryptStorageData(data) as any });
      return this.decryptStorageRow(created);
    }
    return this.request(
      () => this.client.post('/api/storage', data),
      `Create storage '${data.name}'`
    );
  }

  async updateStorage(id: string, data: any): Promise<any> {
    return this.request(
      () => this.client.patch(`/api/storage/${encodeURIComponent(id)}`, data),
      `Update storage '${id}'`
    );
  }

  async setDefaultStorage(nameOrId: string): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const target = await prisma.storageLocation.findFirst({ where: { OR: [{ name: nameOrId }, { id: nameOrId }] } });
      if (!target) throw new Error(`Storage '${nameOrId}' not found`);
      await prisma.storageLocation.updateMany({ data: { default: false } });
      return prisma.storageLocation.update({ where: { id: target.id }, data: { default: true } });
    }
    return this.request(
      () => this.client.post(`/api/storage/${encodeURIComponent(nameOrId)}/default`),
      `Set default storage '${nameOrId}'`
    );
  }

  async deleteStorage(nameOrId: string): Promise<boolean> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const target = await prisma.storageLocation.findFirst({ where: { OR: [{ name: nameOrId }, { id: nameOrId }] } });
      if (!target) return false;
      await prisma.storageLocation.delete({ where: { id: target.id } });
      return true;
    }
    await this.request(
      () => this.client.delete(`/api/storage/${encodeURIComponent(nameOrId)}`),
      `Delete storage '${nameOrId}'`
    );
    return true;
  }

  // ==================== Notification Configs ====================

  async listNotificationConfigs(): Promise<any[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const rows = await prisma.notificationConfig.findMany();
      return rows.map((r) => this.decryptNotificationRow(r));
    }
    const res: any = await this.request(
      () => this.client.get('/api/notifications/config'),
      'List notification configs'
    );
    return res.configs || [];
  }

  async countNotificationConfigs(): Promise<number> {
    const res: any = await this.request(
      () => this.client.get('/api/notifications/config', { params: { countOnly: 'true' } }),
      'Count notification configs'
    );
    return res.count || 0;
  }

  async getNotificationConfig(type: string): Promise<any | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const row = await prisma.notificationConfig.findUnique({ where: { type } });
      return this.decryptNotificationRow(row);
    }
    try {
      return await this.request(
        () => this.client.get(`/api/notifications/config/${encodeURIComponent(type)}`),
        `Get notification config '${type}'`
      );
    } catch (err: any) {
      if (axios.isAxiosError(err) && err.response?.status === 404) return null;
      if (err.message && err.message.includes('HTTP 404')) return null;
      throw err;
    }
  }

  async upsertNotificationConfig(type: string, data: any): Promise<any> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const encryptedData = this.encryptNotificationData(data);
      const row = await prisma.notificationConfig.upsert({
        where: { type },
        create: { type, ...encryptedData },
        update: encryptedData,
      });
      return this.decryptNotificationRow(row);
    }
    return this.request(
      () => this.client.post(`/api/notifications/config/${encodeURIComponent(type)}`, data),
      `Upsert notification config '${type}'`
    );
  }

  async deleteNotificationConfig(type: string): Promise<boolean> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      await prisma.notificationConfig.delete({ where: { type } }).catch(() => null);
      return true;
    }
    await this.request(
      () => this.client.delete(`/api/notifications/config/${encodeURIComponent(type)}`),
      `Delete notification config '${type}'`
    );
    return true;
  }

  // ==================== Notification Audit ====================

  async recordNotification(data: {
    backupJobId?: string | null;
    type: string;
    status: string;
    recipient?: string | null;
    subject?: string | null;
    message?: string | null;
    sentAt?: Date | string;
    error?: string | null;
    retryCount?: number;
  }): Promise<any> {
    return this.request(
      () => this.client.post('/api/notifications', data),
      'Record notification'
    );
  }
}

export const metadataClient = new MetadataClient();
export default metadataClient;
