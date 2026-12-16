import cron, { ScheduledTask } from 'node-cron';
import { v4 as uuidv4 } from 'uuid';
import { metadataClient } from '../lib/metadata-client';
import { LocalLock } from '../lib/local-lock';
import { config } from '../config';
import { executeInProcessBackup } from '../infrastructure/database/in-process-executor';
import { createModuleLogger } from '../utils/logger';

const log = createModuleLogger('cron-scheduler');

export class CronSchedulerService {
  private tasks: Map<string, ScheduledTask> = new Map();
  private running = false;

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.reload();
    log.info('In-process cron scheduler started', { activeSchedules: this.tasks.size });
  }

  async reload(): Promise<number> {
    this.stopAllTasks();
    if (!this.running) return 0;

    try {
      const schedules = await metadataClient.listSchedules(true);
      for (const sched of schedules) {
        this.registerSchedule(sched);
      }
      return this.tasks.size;
    } catch (err: any) {
      log.warn('Failed to load schedules from metadata store', { error: err?.message });
      return 0;
    }
  }

  private registerSchedule(sched: any): void {
    if (!sched?.id || !sched?.schedule || !cron.validate(sched.schedule)) {
      log.warn('Skipping invalid schedule entry', { id: sched?.id, schedule: sched?.schedule });
      return;
    }

    const task = cron.schedule(sched.schedule, async () => {
      await this.executeScheduledBackup(sched);
    });

    this.tasks.set(sched.id, task);
  }

  private async executeScheduledBackup(sched: any): Promise<void> {
    const dbConfig = config.get('database') || {
      type: sched.dbType,
      database: sched.dbName,
    };

    const lock = new LocalLock(`schedule:${sched.id}`, { ttl: 3600 });
    const acquired = await lock.acquire().catch(() => false);
    if (!acquired) {
      log.warn('Skipping scheduled backup because previous run is still active', { scheduleId: sched.id });
      return;
    }

    const backupId = uuidv4();
    try {
      await metadataClient.createJob({
        id: backupId,
        dbType: dbConfig.type || sched.dbType,
        dbName: dbConfig.database || sched.dbName,
        backupType: sched.backupType || 'full',
        status: 'running',
        storageType: sched.storageType || 'local',
        backupName: sched.name,
      });

      const result = await executeInProcessBackup(dbConfig, sched.backupType || 'full', {
        backupId,
        compress: true,
        backupName: sched.name,
      });

      await metadataClient.updateJob(backupId, {
        status: 'success',
        filePath: result?.filePath || null,
        fileName: result?.fileName || null,
        fileSize: result?.fileSize ?? null,
        duration: result?.duration ? Math.round(result.duration) : null,
        checksum: result?.checksum || null,
        completedAt: new Date(),
      });

      await metadataClient.updateSchedule(sched.id, { lastRunAt: new Date() }).catch(() => {});
      log.info('Scheduled backup completed', { scheduleId: sched.id, backupId });
    } catch (err: any) {
      log.error('Scheduled backup failed', { scheduleId: sched.id, backupId, error: err?.message });
      await metadataClient
        .updateJob(backupId, { status: 'failed', error: err?.message || 'Scheduled backup failed', completedAt: new Date() })
        .catch(() => {});
    } finally {
      await lock.release().catch(() => {});
    }
  }

  private stopAllTasks(): void {
    for (const task of this.tasks.values()) {
      try {
        task.stop();
      } catch {
        // ignore
      }
    }
    this.tasks.clear();
  }

  stop(): void {
    this.running = false;
    this.stopAllTasks();
    log.info('In-process cron scheduler stopped');
  }
}

export const cronScheduler = new CronSchedulerService();

