import { metadataClient, MetadataClient } from '../lib/metadata-client';
import { PrismaBackupRepository } from '../infrastructure/repositories/prisma-backup.repository';

export class BackupRepository extends PrismaBackupRepository {
  constructor(private readonly metadata: MetadataClient = metadataClient) {
    super(metadata);
  }

  async findActiveJobs() {
    return this.metadata.getActiveJobs();
  }

  override async findManyJobs(params: {
    where?: any;
    take?: number;
    skip?: number;
    orderBy?: any;
    include?: any;
  }) {
    const result = await this.metadata.listJobs({
      status: params.where?.status?.in || params.where?.status,
      dbType: params.where?.dbType,
      dbName: params.where?.dbName,
      since: params.where?.startedAt?.gte,
      take: params.take,
      skip: params.skip,
      orderBy: params.orderBy?.startedAt === 'asc' ? 'asc' : 'desc',
    });
    return result.jobs;
  }

  async countJobs(where?: any): Promise<number> {
    return this.metadata.countJobs(where);
  }

  async findLogs(params: { where?: any; take?: number; orderBy?: any }) {
    return this.metadata.getLogs({
      backupJobId: params.where?.backupJobId,
      level: params.where?.level,
      take: params.take,
    });
  }

  async createLog(data: any) {
    return this.metadata.addLog(data.backupJobId, {
      level: data.level,
      message: data.message,
      details: data.details,
    });
  }

  async countJobsSince(sinceDate: Date, statusList?: string[]): Promise<number> {
    return this.metadata.countJobs({
      startedAt: { gte: sinceDate },
      status: statusList ? { in: statusList } : undefined,
    });
  }

  async findRecentFailedJobs(sinceDate: Date, limit = 5) {
    const res = await this.metadata.listJobs({
      status: ['FAILED', 'failed'],
      since: sinceDate,
      take: limit,
      orderBy: 'desc',
    });
    return res.jobs;
  }
}

export const backupRepository = new BackupRepository();
export default backupRepository;
