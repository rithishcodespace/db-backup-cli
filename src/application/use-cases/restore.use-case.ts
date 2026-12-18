import path from 'path';
import os from 'os';
import { existsSync, unlinkSync, createWriteStream } from 'fs';
import { createDecipheriv, createHash } from 'crypto';
import { createGunzip } from 'zlib';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { RestoreRequestInputDTO, RestoreExecutionResultDTO } from '../dto';
import { IBackupRepository } from '../../domain/interfaces/backup-repository.interface';
import { ICryptoService } from '../../domain/interfaces/crypto-service.interface';
import { ICompressionService } from '../../domain/interfaces/compression-service.interface';
import { DatabaseAdapterFactory } from '../../infrastructure/database/database-adapter.factory';
import { StorageProviderFactory } from '../../infrastructure/storage/storage-provider.factory';
import { IConfigStore } from './connect.use-case';
import {
  RestoreExecutionError,
  ChecksumMismatchError,
  ConfigurationError,
} from '../../domain/errors';
import { createModuleLogger } from '../../logger';
import { assertDiskSpace, PartialArtifactTracker } from '../../utils/disk-guard';

const log = createModuleLogger('restore-use-case');

export interface IKeyManagerReadonly {
  getKey(name: string): { key: string } | null;
}

export class RestoreUseCase {
  constructor(
    private readonly configStore: IConfigStore,
    private readonly backupRepo: IBackupRepository,
    private readonly cryptoService: ICryptoService,
    private readonly compressionService: ICompressionService,
    private readonly adapterFactory: DatabaseAdapterFactory,
    private readonly keyManager: IKeyManagerReadonly,
    private readonly httpClient?: any,
    private readonly gatewayUrl?: string
  ) {}

  async execute(input: RestoreRequestInputDTO): Promise<RestoreExecutionResultDTO> {
    const startTime = Date.now();
    const tempFilesToClean: string[] = [];

    if (!input.backupId && !input.filePath) {
      throw new RestoreExecutionError('Either --id <backupId> or direct file path is required for restore.');
    }

    if (input.filePath && !existsSync(input.filePath)) {
      throw new RestoreExecutionError(`Backup file not found at path: ${input.filePath}`);
    }

    let tracker: PartialArtifactTracker | null = null;
    try {
      let backupRecord: any = null;
      let workingFilePath: string = input.filePath || '';

      // 1. Resolve Backup Record if ID is provided
      if (input.backupId) {
        let tracker: PartialArtifactTracker | null = null;
    try {
          backupRecord = await this.backupRepo.findJobById(input.backupId);
        } catch {
          // Fall back to API gateway query if metadata service is internal
          if (this.httpClient && this.gatewayUrl) {
            let tracker: PartialArtifactTracker | null = null;
    try {
              const res = await this.httpClient.get(`${this.gatewayUrl}/api/dashboard/backups`, {
                params: { search: input.backupId },
              });
              backupRecord = res.data?.backups?.find((b: any) => b.id === input.backupId) || null;
            } catch {
              // ignore
            }
          }
        }
        if (!backupRecord) {
          throw new RestoreExecutionError(`Backup with ID "${input.backupId}" not found.`);
        }
      }

      // Optional gateway dispatch when explicitly in gateway mode
      if (process.env.EXECUTION_MODE === 'gateway' && !input.dryRun && typeof this.httpClient?.post === 'function' && this.gatewayUrl) {
        const activeDbConfig = input.profile
          ? this.configStore.get(`profiles.${input.profile}`)
          : this.configStore.get('database');
        if (!activeDbConfig) {
          throw new ConfigurationError(
            input.profile
              ? `Connection profile "${input.profile}" not found.`
              : 'No active database configuration found. Please run connect first.'
          );
        }

        const targetDbConfig = {
          ...activeDbConfig,
          database: input.database || activeDbConfig.database,
        };

        const dbType = backupRecord?.dbType || targetDbConfig.type;

        log.info('Dispatching restore request to API gateway', {
          gatewayUrl: this.gatewayUrl,
          backupId: input.backupId,
          filePath: input.filePath,
          dbType,
        });

        let resolvedKey = input.key;
        if (!resolvedKey && input.backupId && (backupRecord?.encrypted || backupRecord?.filePath?.endsWith('.enc'))) {
          const keyEntry = this.keyManager.getKey(input.backupId);
          if (keyEntry) {
            resolvedKey = keyEntry.key;
          }
        }

        const restoreResponse = await this.httpClient.post(`${this.gatewayUrl}/api/restore`, {
          dbConfig: targetDbConfig,
          backupId: input.backupId,
          filePath: input.filePath,
          options: {
            clean: input.clean !== false,
            ifExists: input.ifExists !== false,
            dryRun: false,
            key: resolvedKey,
            skipChecksum: input.skipChecksum,
            tables: input.tables,
          },
        });

        if (!restoreResponse.data || !restoreResponse.data.success) {
          throw new RestoreExecutionError(restoreResponse.data?.error || 'Restore request rejected by gateway');
        }

        const restoreId = restoreResponse.data.restoreId;
        let jobData = restoreResponse.data;

        // Poll restore status until finished
        const maxAttempts = 120;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          await new Promise((r) => setTimeout(r, 1000));
          let tracker: PartialArtifactTracker | null = null;
    try {
            const statusRes = await this.httpClient.get(`${this.gatewayUrl}/api/restore/${encodeURIComponent(restoreId)}/status`);
            if (statusRes.data && statusRes.data.status && !['waiting', 'active', 'delayed', 'queued'].includes(statusRes.data.status)) {
              jobData = statusRes.data;
              break;
            }
          } catch {
            // Ignore transient status polling errors
          }
        }

        if (jobData.status === 'failed' || jobData.error) {
          throw new RestoreExecutionError(jobData.error || 'Restore job failed during queue execution');
        }

        return {
          success: true,
          backupId: input.backupId,
          message: jobData.message || 'Database restore completed successfully via queue worker.',
          duration: (Date.now() - startTime) / 1000,
        };
      }

      if (input.backupId) {
        // Pre-flight disk space check in os.tmpdir() for downloaded/decrypted/decompressed artifacts
        const artifactSize = Number(backupRecord?.fileSize || 0);
        if (artifactSize > 0) {
          assertDiskSpace(os.tmpdir(), Math.max(artifactSize * 3, 10 * 1024 * 1024), 'restore temp staging');
        }

        tracker = new PartialArtifactTracker();
        tracker.attachSignalHandlers(() => {
          for (const f of tempFilesToClean) {
            let tracker: PartialArtifactTracker | null = null;
    try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ }
          }
          process.exit(130);
        });

        // 2. Download from S3 if needed
        if (backupRecord.storageType === 's3' || backupRecord.storageLocation?.type === 's3') {
          const storageLocation = backupRecord.storageLocation;
          if (!storageLocation) {
            throw new RestoreExecutionError('Backup storage location metadata is missing for S3 download.');
          }

          const storageProvider = StorageProviderFactory.create(storageLocation);
          await storageProvider.initialize();

          const tempDownloadPath = path.join(
            os.tmpdir(),
            `db-backup-download-${Date.now()}-${backupRecord.fileName || 'backup.bin'}`
          );
          tempFilesToClean.push(tempDownloadPath);

          const remotePath = backupRecord.storagePath || backupRecord.fileName;
          log.info('Streaming backup artifact from cloud storage', { remotePath });

          if (typeof (storageProvider as any).downloadStream === 'function') {
            const sourceStream: Readable = await (storageProvider as any).downloadStream(remotePath);
            const streamStages: NodeJS.ReadWriteStream[] = [];

            const isEncrypted =
              backupRecord?.encrypted ||
              remotePath.endsWith('.enc') ||
              Boolean(input.key);

            if (isEncrypted) {
              let decKey = input.key;
              if (!decKey && input.backupId) {
                const keyEntry = this.keyManager.getKey(input.backupId);
                if (keyEntry) decKey = keyEntry.key;
              }
              if (!decKey) {
                throw new ConfigurationError('This backup is encrypted. Please provide an encryption key via --key <hex>.');
              }
              const encMeta = backupRecord?.encryptionMetadata || {};
              const iv = Buffer.from(encMeta.iv || backupRecord?.encryptionIv || '', 'base64');
              const tag = Buffer.from(encMeta.tag || backupRecord?.encryptionTag || '', 'base64');
              const decipher = createDecipheriv('aes-256-gcm', Buffer.from(decKey, 'hex'), iv);
              decipher.setAuthTag(tag);
              streamStages.push(decipher);
            }

            let computedChecksum: string | null = null;
            if (!input.skipChecksum && backupRecord?.checksum) {
              const hash = createHash('sha256');
              const checksumPass = new Transform({
                transform(chunk, _enc, cb) {
                  hash.update(chunk);
                  cb(null, chunk);
                },
                flush(cb) {
                  computedChecksum = hash.digest('hex');
                  cb();
                },
              });
              streamStages.push(checksumPass);
            }

            const isGz =
              backupRecord?.compressionType === 'gzip' ||
              backupRecord?.metadata?.compression === 'gzip' ||
              remotePath.endsWith('.gz') ||
              remotePath.endsWith('.gz.enc');
            if (isGz) {
              streamStages.push(createGunzip());
            }

            const finalName = path.basename(remotePath).replace(/\.enc$/, '').replace(/\.gz$/, '');
            const streamedPath = path.join(os.tmpdir(), `db-backup-streamed-${Date.now()}-${finalName || 'restore.sql'}`);
            tempFilesToClean.push(streamedPath);

            await (pipeline as any)(sourceStream, ...streamStages, createWriteStream(streamedPath));

            if (computedChecksum && backupRecord?.checksum && computedChecksum !== backupRecord.checksum) {
              throw new ChecksumMismatchError(backupRecord.checksum, computedChecksum);
            }

            if (!isGz && this.compressionService.isCompressed(streamedPath)) {
              const decompressedPath = `${streamedPath}.decompressed`;
              tempFilesToClean.push(decompressedPath);
              await this.compressionService.decompressFile(streamedPath, decompressedPath);
              workingFilePath = decompressedPath;
            } else {
              workingFilePath = streamedPath;
            }

            if (input.dryRun) {
              return {
                success: true,
                backupId: input.backupId,
                message: 'Dry run completed successfully. Streaming verification, decryption, and decompression passed.',
                duration: (Date.now() - startTime) / 1000,
              };
            }

            // Skip duplicate file-based decrypt/checksum/decompress steps below
            const activeDbConfig = input.profile
              ? this.configStore.get(`profiles.${input.profile}`)
              : this.configStore.get('database');
            if (!activeDbConfig) {
              throw new ConfigurationError(
                input.profile
                  ? `Connection profile "${input.profile}" not found.`
                  : 'No active database configuration found. Please run connect first.'
              );
            }
            const targetDbConfig = {
              ...activeDbConfig,
              database: input.database || activeDbConfig.database,
            };
            const dbType = backupRecord?.dbType || targetDbConfig.type;
            const adapter = this.adapterFactory.getAdapter(dbType);
            const res = await adapter.restore({
              dbConfig: targetDbConfig,
              backupFilePath: workingFilePath,
              backupRecord,
              tables: input.tables,
              clean: input.clean,
              ifExists: input.ifExists,
              dryRun: false,
            });
            return {
              success: res.success,
              backupId: input.backupId,
              message: res.message || 'Database restored successfully via streaming S3 pipeline.',
              duration: (Date.now() - startTime) / 1000,
            };
          }

          await storageProvider.download(remotePath, tempDownloadPath);
          workingFilePath = tempDownloadPath;
        } else {
          // Local storage resolution
          if (!workingFilePath) {
            workingFilePath = backupRecord.filePath || '';
            if (!existsSync(workingFilePath)) {
              const localBase = this.configStore.get('storage.localPath') || path.join(os.homedir(), '.db-backup', 'backups');
              if (backupRecord.fileName) {
                const candidate = path.join(localBase, backupRecord.fileName);
                if (existsSync(candidate)) {
                  workingFilePath = candidate;
                }
              }
              if ((!workingFilePath || !existsSync(workingFilePath)) && backupRecord.filePath?.startsWith('/app/backups')) {
                const rel = path.relative('/app/backups', backupRecord.filePath);
                const hostCandidate = path.join(os.homedir(), '.db-backup', rel);
                if (existsSync(hostCandidate)) {
                  workingFilePath = hostCandidate;
                }
              }
            }
          }
        }
      }

      if (!workingFilePath || !existsSync(workingFilePath)) {
        throw new RestoreExecutionError(`Backup file not found at path: ${workingFilePath}`);
      }

      // 3. Handle Encryption Check & Decryption (checksums are computed pre-encryption)
      const isEncrypted =
        backupRecord?.encrypted ||
        workingFilePath.endsWith('.enc') ||
        Boolean(input.key);

      if (isEncrypted) {
        let decKey = input.key;
        if (!decKey && input.backupId) {
          const keyEntry = this.keyManager.getKey(input.backupId);
          if (keyEntry) {
            decKey = keyEntry.key;
          }
        }

        if (!decKey) {
          throw new ConfigurationError('This backup is encrypted. Please provide an encryption key via --key <hex>.');
        }

        const encMeta = backupRecord?.encryptionMetadata || {};
        const iv = encMeta.iv || backupRecord?.encryptionIv || '';
        const tag = encMeta.tag || backupRecord?.encryptionTag || '';

        const decryptedPath = path.join(
          os.tmpdir(),
          `db-backup-decrypted-${Date.now()}-${path.basename(workingFilePath, '.enc')}`
        );
        tempFilesToClean.push(decryptedPath);

        log.info('Decrypting backup artifact');
        await this.cryptoService.decryptFile(workingFilePath, decryptedPath, decKey, iv, tag);
        workingFilePath = decryptedPath;
      }

      // 4. Verify Checksum (on decrypted payload before decompression)
      if (!input.skipChecksum && backupRecord?.checksum) {
        log.debug('Verifying artifact SHA-256 checksum');
        const calculatedChecksum = await this.cryptoService.calculateChecksum(workingFilePath);
        if (calculatedChecksum !== backupRecord.checksum) {
          throw new ChecksumMismatchError(backupRecord.checksum, calculatedChecksum);
        }
        log.info('Checksum verification passed', { checksum: calculatedChecksum });
      }

      // 5. Handle Decompression
      if (this.compressionService.isCompressed(workingFilePath)) {
        const decompressedPath = path.join(
          os.tmpdir(),
          `db-backup-decompressed-${Date.now()}-${path.basename(workingFilePath).replace(/\.gz$/, '')}`
        );
        tempFilesToClean.push(decompressedPath);

        log.info('Decompressing backup archive');
        await this.compressionService.decompressFile(workingFilePath, decompressedPath);
        workingFilePath = decompressedPath;
      }

      // 6. Dry Run Check
      if (input.dryRun) {
        return {
          success: true,
          backupId: input.backupId,
          message: 'Dry run completed successfully. Verification, decryption, and decompression passed.',
          duration: (Date.now() - startTime) / 1000,
        };
      }

      // 7. Resolve Target Database Configuration
      const activeDbConfig = input.profile
        ? this.configStore.get(`profiles.${input.profile}`)
        : this.configStore.get('database');
      if (!activeDbConfig) {
        throw new ConfigurationError(
          input.profile
            ? `Connection profile "${input.profile}" not found.`
            : 'No active database configuration found. Please run connect first.'
        );
      }

      const targetDbConfig = {
        ...activeDbConfig,
        database: input.database || activeDbConfig.database,
      };

      const dbType = backupRecord?.dbType || targetDbConfig.type;

      const adapter = this.adapterFactory.getAdapter(dbType);

      log.info('Executing database restore via adapter', {
        dbType,
        database: targetDbConfig.database,
      });

      const restoreResult = await adapter.restore({
        backupFilePath: workingFilePath,
        dbConfig: targetDbConfig,
        tables: input.tables,
        clean: input.clean !== false,
        ifExists: input.ifExists !== false,
        singleTransaction: input.singleTransaction,
        targetDir: input.target,
        backupRecord,
      });

      return {
        success: true,
        backupId: input.backupId,
        message: restoreResult.message || 'Database restore completed successfully.',
        duration: (Date.now() - startTime) / 1000,
        details: restoreResult.details,
      };
    } finally {
      tracker?.detachSignalHandlers();
      // 8. Safely Clean Up All Temporary Staging Files
      for (const f of tempFilesToClean) {
        let tracker: PartialArtifactTracker | null = null;
    try {
          if (existsSync(f)) {
            unlinkSync(f);
          }
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }
}
