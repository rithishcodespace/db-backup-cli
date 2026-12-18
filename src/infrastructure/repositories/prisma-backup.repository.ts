import { metadataClient, MetadataClient } from '../../lib/metadata-client';
import { IBackupRepository } from '../../domain/interfaces/backup-repository.interface';
import { BackupJobModel, StorageLocationModel } from '../../domain/models';
import { prisma, connectDatabase } from '../../config/database';
import { keyManager } from '../../lib/key-manager';

export class PrismaBackupRepository implements IBackupRepository {
  private dbInitialized = false;

  constructor(private readonly client?: MetadataClient) {}

  private useDirectSqlite(): boolean {
    return !this.client && process.env.METADATA_MODE !== 'http';
  }

  private async ensureDb(): Promise<void> {
    if (!this.dbInitialized) {
      await connectDatabase();
      this.dbInitialized = true;
    }
  }

  private getClient(): MetadataClient {
    return this.client || metadataClient;
  }

  private decryptStorage(storage: any): any {
    if (!storage) return storage;
    const copy = { ...storage };
    if (typeof copy.accessKey === 'string' && copy.accessKey.length > 0) {
      try { copy.accessKey = keyManager.decryptSecret(copy.accessKey); } catch { /* leave as-is */ }
    }
    if (typeof copy.secretKey === 'string' && copy.secretKey.length > 0) {
      try { copy.secretKey = keyManager.decryptSecret(copy.secretKey); } catch { /* leave as-is */ }
    }
    return copy;
  }

  private decryptJobStorage(job: any): any {
    if (!job || !job.storageLocation) return job;
    return { ...job, storageLocation: this.decryptStorage(job.storageLocation) };
  }

  async findJobById(id: string): Promise<BackupJobModel | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const job = await prisma.backupJob.findUnique({
        where: { id },
        include: { storageLocation: true },
      });
      return (this.decryptJobStorage(job) as unknown as BackupJobModel) || null;
    }
    const job = await this.getClient().getJob(id);
    return (job as unknown as BackupJobModel) || null;
  }

  async findManyJobs(params?: {
    where?: any;
    take?: number;
    skip?: number;
    orderBy?: any;
  }): Promise<BackupJobModel[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const jobs = await prisma.backupJob.findMany({
        where: params?.where,
        take: params?.take,
        skip: params?.skip,
        orderBy: params?.orderBy || { startedAt: 'desc' },
        include: { storageLocation: true },
      });
      return (jobs || []) as unknown as BackupJobModel[];
    }
    const res = await this.getClient().listJobs({
      status: params?.where?.status,
      dbType: params?.where?.dbType,
      dbName: params?.where?.dbName,
      take: params?.take,
      skip: params?.skip,
      orderBy: params?.orderBy?.startedAt === 'asc' ? 'asc' : 'desc',
    });
    return (res.jobs || []) as unknown as BackupJobModel[];
  }

  async createJob(data: any): Promise<BackupJobModel> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const job = await prisma.backupJob.create({ data });
      return job as unknown as BackupJobModel;
    }
    const job = await this.getClient().createJob(data);
    return job as unknown as BackupJobModel;
  }

  async updateJob(id: string, data: any): Promise<BackupJobModel> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const job = await prisma.backupJob.update({ where: { id }, data });
      return job as unknown as BackupJobModel;
    }
    const job = await this.getClient().updateJob(id, data);
    return job as unknown as BackupJobModel;
  }

  async findStorageByName(name: string): Promise<StorageLocationModel | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const storage = await prisma.storageLocation.findUnique({ where: { name } });
      return (this.decryptStorage(storage) as unknown as StorageLocationModel) || null;
    }
    const storage = await this.getClient().getStorage(name);
    return (storage as unknown as StorageLocationModel) || null;
  }

  async findDefaultStorage(): Promise<StorageLocationModel | null> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const storage = await prisma.storageLocation.findFirst({ where: { default: true, enabled: true } });
      return (this.decryptStorage(storage) as unknown as StorageLocationModel) || null;
    }
    const storage = await this.getClient().getDefaultStorage();
    return (storage as unknown as StorageLocationModel) || null;
  }

  async listStorages(enabledOnly = true): Promise<StorageLocationModel[]> {
    if (this.useDirectSqlite()) {
      await this.ensureDb();
      const storages = await prisma.storageLocation.findMany({
        where: enabledOnly ? { enabled: true } : undefined,
        orderBy: [{ default: 'desc' }, { createdAt: 'desc' }],
      });
      return (storages || []).map((s) => this.decryptStorage(s)) as unknown as StorageLocationModel[];
    }
    const storages = await this.getClient().listStorage(enabledOnly);
    return (storages || []) as unknown as StorageLocationModel[];
  }
}

export const prismaBackupRepository = new PrismaBackupRepository();
