import { v4 as uuidv4 } from 'uuid';
import { BackupRequestInputDTO, BackupExecutionResultDTO } from '../dto';
import { IBackupRepository } from '../../domain/interfaces/backup-repository.interface';
import { ICryptoService } from '../../domain/interfaces/crypto-service.interface';
import { IConfigStore } from './connect.use-case';
import { ConfigurationError, StorageNotFoundError, BackupExecutionError } from '../../domain/errors';
import { createModuleLogger } from '../../logger';
import { executeInProcessBackup } from '../../infrastructure/database/in-process-executor';
import { assertDiskSpace, DEFAULT_MIN_BACKUP_FREE_BYTES, PartialArtifactTracker } from '../../utils/disk-guard';
import os from 'os';

const log = createModuleLogger('backup-use-case');

export interface IHttpClient {
  post(url: string, data?: any, config?: any): Promise<any>;
  get(url: string, config?: any): Promise<any>;
}

export interface IKeystoreService {
  addKey(name: string, key: string, database?: string, dbType?: string): void;
  deleteKey(name: string): boolean;
  getKey(name: string): any;
}

export class BackupUseCase {
  constructor(
    private readonly configStore: IConfigStore,
    private readonly backupRepo: IBackupRepository,
    private readonly cryptoService: ICryptoService,
    private readonly keystore: IKeystoreService,
    private readonly httpClient: IHttpClient,
    private readonly gatewayUrl: string = process.env.GATEWAY_URL || 'http://localhost:3000'
  ) {}

  async execute(input: BackupRequestInputDTO): Promise<BackupExecutionResultDTO> {
    const dbConfig = input.profile
      ? this.configStore.get(`profiles.${input.profile}`)
      : this.configStore.get('database');
    if (!dbConfig) {
      throw new ConfigurationError(
        input.profile
          ? `Connection profile "${input.profile}" not found. Please run connect --profile ${input.profile} first.`
          : 'No database configuration found. Please run connect first.'
      );
    }

    // Resolve storage configuration
    let storageConfig: any = null;
    let storageLocationId: string | null = null;

    if (input.storage) {
      let storage: any = null;
      try {
        storage = await this.backupRepo.findStorageByName(input.storage);
      } catch (err: any) {
        log.warn('Could not contact metadata service for storage lookup, proceeding with named storage', {
          storage: input.storage,
          error: err.message,
        });
      }
      if (!storage && !input.storage) {
        throw new StorageNotFoundError(input.storage || 'default');
      }
      storageLocationId = storage?.id || null;
      const cfg = storage?.config || {};
      if (storage?.type === 's3') {
        storageConfig = {
          type: 's3',
          name: storage.name,
          bucket: storage.bucket,
          region: storage.region,
          accessKey: storage.accessKey,
          secretKey: storage.secretKey,
          prefix: cfg.prefix || '',
          endpoint: cfg.endpoint,
          forcePathStyle: cfg.forcePathStyle,
        };
      } else {
        storageConfig = {
          type: storage?.type || 'local',
          name: storage?.name || input.storage,
          basePath: cfg.basePath || input.output || this.configStore.get('storage.localPath'),
        };
      }
    } else {
      let defaultStorage: any = null;
      if (process.env.METADATA_SERVICE_URL || process.env.ENGINE === 'local') {
        try {
          defaultStorage = await this.backupRepo.findDefaultStorage();
        } catch (err: any) {
          log.debug('Could not contact metadata service for default storage lookup, using local defaults', {
            error: err.message,
          });
        }
      }
      if (defaultStorage) {
        storageLocationId = defaultStorage.id;
        const cfg = defaultStorage.config || {};
        if (defaultStorage.type === 's3') {
          storageConfig = {
            type: 's3',
            name: defaultStorage.name,
            bucket: defaultStorage.bucket,
            region: defaultStorage.region,
            accessKey: defaultStorage.accessKey,
            secretKey: defaultStorage.secretKey,
            prefix: cfg.prefix || '',
          endpoint: cfg.endpoint,
          forcePathStyle: cfg.forcePathStyle,
          };
        } else {
          storageConfig = {
            type: 'local',
            name: defaultStorage.name,
            basePath: cfg.basePath || input.output || this.configStore.get('storage.localPath'),
          };
        }
      } else {
        storageConfig = {
          type: 'local',
          name: 'local',
          basePath: input.output || this.configStore.get('storage.localPath') || './backups/local',
        };
      }
    }

    // Handle Encryption Key
    let encryptionKey: string | null = null;
    const storeKey = !input.noStoreKey;

    if (input.encrypt) {
      if (input.key) {
        if (!this.cryptoService.validateKey(input.key)) {
          throw new ConfigurationError('Encryption key must be 64 hexadecimal characters (32 bytes)');
        }
        encryptionKey = input.key;
      } else {
        encryptionKey = this.cryptoService.generateKey();
      }

      if (storeKey) {
        this.keystore.addKey('pending', encryptionKey, dbConfig.database, dbConfig.type);
      }
    }

    const effectiveType = input.incremental ? 'incremental' : input.type || 'full';
    const backupRequest = {
      dbConfig,
      backupType: effectiveType,
      options: {
        compress: input.compress !== false,
        tables: input.tables,
        excludeTables: input.excludeTables,
        outputPath: input.output || this.configStore.get('storage.localPath'),
        backupName: input.name,
        storage: storageConfig,
        storageLocationId: storageLocationId || undefined,
        encrypt: input.encrypt || false,
        encryptionKey: encryptionKey || undefined,
        storeKey,
        parentBackupId: input.parentId || undefined,
        physical: input.physical || false,
      },
    };

    if (process.env.EXECUTION_MODE === 'gateway' && typeof this.httpClient?.post === 'function') {
      log.debug('Dispatching backup request to API gateway', {
        gatewayUrl: this.gatewayUrl,
        dbType: dbConfig.type,
        storage: storageConfig.type,
      });

      const response = await this.httpClient.post(`${this.gatewayUrl}/api/backup`, backupRequest);

      if (!response.data || !response.data.success) {
        throw new BackupExecutionError(response.data?.error || 'Backup request rejected by gateway');
      }

      const backupId = response.data.backupId;
      let jobData = response.data;

      if (response.data.queued && !input.async) {
        const maxAttempts = 60;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          await new Promise((r) => setTimeout(r, 1000));
          try {
            const statusRes = await this.httpClient.get(`${this.gatewayUrl}/api/backup/${backupId}/status`);
            if (statusRes.data && statusRes.data.status && !['running', 'queued'].includes(statusRes.data.status)) {
              jobData = statusRes.data;
              break;
            }
          } catch {
            // ignore status polling transient errors
          }
        }
      }

      if (jobData.status === 'failed' || jobData.error) {
        if (input.encrypt && storeKey) {
          this.keystore.deleteKey('pending');
        }
        throw new BackupExecutionError(jobData.error || 'Backup job failed during execution');
      }

      if (input.encrypt && storeKey && encryptionKey) {
        this.keystore.addKey(backupId, encryptionKey, dbConfig.database, dbConfig.type);
        this.keystore.deleteKey('pending');
      }

      return {
        success: true,
        backupId,
        filePath: jobData.filePath,
        fileName: jobData.fileName,
        fileSize: jobData.fileSize,
        duration: jobData.duration,
        status: jobData.status || (response.data.queued ? 'queued' : 'success'),
        queued: response.data.queued,
      };
    }

    // Standalone in-process execution (default)
    if (storageConfig.type === 'local') {
      const targetDir = storageConfig.basePath || this.configStore.get('storage.localPath') || os.tmpdir();
      assertDiskSpace(targetDir, DEFAULT_MIN_BACKUP_FREE_BYTES, 'local backup');
    }

    const tracker = new PartialArtifactTracker();
    tracker.attachSignalHandlers();

    const backupId = uuidv4();
    const retentionDays = input.retentionDays ?? this.configStore.get('storage.retention');
    const expiresAt =
      typeof retentionDays === 'number' && retentionDays > 0
        ? new Date(Date.now() + retentionDays * 86400_000)
        : null;
    try {
      await this.backupRepo.createJob({
        id: backupId,
        dbType: dbConfig.type,
        dbName: dbConfig.database,
        backupType: effectiveType,
        status: 'running',
        storageType: storageConfig.type,
        storageLocationId: storageLocationId || null,
        compressionType: input.compress ? 'gzip' : 'none',
        encrypted: Boolean(input.encrypt),
        encryptionType: input.encrypt ? 'aes-256-gcm' : null,
        backupName: input.name || null,
        expiresAt,
      });
    } catch (repoErr: any) {
      log.debug('Could not pre-create backup job record', { error: repoErr?.message });
    }

    try {
      const result = await executeInProcessBackup(dbConfig, effectiveType, {
        ...backupRequest.options,
        backupId,
      });

      if (!result || result.success === false) {
        throw new BackupExecutionError(result?.error || 'Backup execution failed');
      }

      try {
        await this.backupRepo.updateJob(backupId, {
          status: 'success',
          filePath: result.filePath || null,
          fileName: result.fileName || null,
          fileSize: result.fileSize ?? null,
          duration: result.duration ? Math.round(result.duration) : null,
          checksum: result.checksum || null,
          compressionType: result.compression || (input.compress ? 'gzip' : 'none'),
          encrypted: Boolean(result.encrypted ?? input.encrypt),
          encryptionType: result.encryptionType || (input.encrypt ? 'aes-256-gcm' : null),
          encryptionMetadata: result.encryptionMetadata || null,
          completedAt: new Date(),
          expiresAt,
        });
      } catch (repoErr: any) {
        log.debug('Could not update backup job record', { error: repoErr?.message });
      }

      if (input.encrypt && storeKey && encryptionKey) {
        this.keystore.addKey(backupId, encryptionKey, dbConfig.database, dbConfig.type);
        this.keystore.deleteKey('pending');
      }

      return {
        success: true,
        backupId,
        filePath: result.filePath,
        fileName: result.fileName,
        fileSize: result.fileSize,
        duration: result.duration,
        status: 'success',
        queued: false,
      };
    } catch (execErr: any) {
      await tracker.cleanup();
      if (input.encrypt && storeKey) {
        this.keystore.deleteKey('pending');
      }
      try {
        await this.backupRepo.updateJob(backupId, {
          status: 'failed',
          error: execErr?.message || 'Backup execution failed',
          completedAt: new Date(),
        });
      } catch {
        // ignore metadata update failure
      }
      throw execErr;
    } finally {
      tracker.detachSignalHandlers();
    }
  }
}
