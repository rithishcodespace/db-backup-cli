import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../config/env';
import { createModuleLogger } from '../utils/logger';
import { backupRepository } from '../repositories/backup.repository';
import { BackupRequestDTO, BackupResponseDTO, BackupStatusDTO } from '../types/backup.types';
import { executeInProcessBackup } from '../infrastructure/database/in-process-executor';
import { LocalLock } from '../lib/local-lock';

const log = createModuleLogger('backup-service');

export class BackupService {
  private orchestratorUrl: string;

  constructor(orchestratorUrl: string = env.ORCHESTRATOR_URL) {
    this.orchestratorUrl = orchestratorUrl;
  }

  async triggerBackup(payload: BackupRequestDTO, clientId?: string): Promise<BackupResponseDTO> {
    if (process.env.EXECUTION_MODE === 'gateway') {
      log.info('Forwarding backup request to orchestrator', {
        clientId: clientId ? `${clientId.substring(0, 8)}...` : undefined,
        dbType: payload.dbConfig?.type,
        database: payload.dbConfig?.database,
      });

      const response = await axios.post(`${this.orchestratorUrl}/backup`, payload, {
        headers: clientId ? { 'x-client-id': clientId } : undefined,
      });

      return response.data;
    }

    const backupId = uuidv4();
    const dbConfig = payload.dbConfig;
    const backupType = payload.backupType || 'full';

    await backupRepository.createJob({
      id: backupId,
      dbType: dbConfig.type,
      dbName: dbConfig.database,
      backupType,
      status: 'running',
      storageType: payload.options?.storage?.type || 'local',
      encrypted: Boolean(payload.options?.encrypt),
      backupName: payload.options?.backupName || null,
    });

    const lock = new LocalLock(`backup:${dbConfig.type}:${dbConfig.database}`, { ttl: 3600 });
    const acquired = await lock.acquire().catch(() => false);
    if (!acquired) {
      await backupRepository.updateJob(backupId, { status: 'failed', error: 'Backup already running for this database', completedAt: new Date() });
      throw new Error(`A backup is already running for ${dbConfig.database}`);
    }

    setImmediate(async () => {
      try {
        const result = await executeInProcessBackup(dbConfig as any, backupType, {
          ...payload.options,
          backupId,
        });
        await backupRepository.updateJob(backupId, {
          status: 'success',
          filePath: result?.filePath || null,
          fileName: result?.fileName || null,
          fileSize: result?.fileSize ?? null,
          duration: result?.duration ? Math.round(result.duration) : null,
          checksum: result?.checksum || null,
          encrypted: Boolean(result?.encrypted ?? payload.options?.encrypt),
          encryptionMetadata: result?.encryptionMetadata || null,
          completedAt: new Date(),
        });
      } catch (err: any) {
        await backupRepository.updateJob(backupId, {
          status: 'failed',
          error: err?.message || 'Backup execution failed',
          completedAt: new Date(),
        }).catch(() => {});
      } finally {
        await lock.release().catch(() => {});
      }
    });

    return {
      success: true,
      backupId,
      status: 'queued',
      queued: true,
      message: 'Backup started in-process',
    } as any;
  }

  async getBackupStatus(id: string): Promise<BackupStatusDTO> {
    if (process.env.EXECUTION_MODE === 'gateway') {
      try {
        const response = await axios.get(`${this.orchestratorUrl}/backup/${id}/status`);
        return response.data;
      } catch {
        // fallback to database query below
      }
    }

    const job = await backupRepository.findJobById(id);
    if (!job) {
      throw new Error(`Backup job ${id} not found`);
    }
    return {
      id: job.id,
      status: job.status,
      error: job.error || undefined,
    };
  }
}

export const backupService = new BackupService();
export default backupService;
