import { Router, Request, Response, NextFunction } from 'express';
import axios from 'axios';
import { env } from '../config/env';
import { createModuleLogger } from '../utils/logger';
import { authMiddleware } from '../middleware/auth.middleware';
import { apiRateLimiter } from '../middleware/rate-limit.middleware';
import { metadataClient } from '../lib/metadata-client';
import { cronScheduler } from '../services/cron-scheduler.service';

const log = createModuleLogger('metadata-proxy');
const router = Router();

/**
 * Require authMiddleware on all mutating (non-GET/HEAD/OPTIONS) requests,
 * and apply apiRateLimiter to every metadata/scheduler route.
 */
function guardMetadataRoute(req: Request, res: Response, next: NextFunction): void {
  apiRateLimiter(req, res, (rateErr?: any) => {
    if (rateErr) return next(rateErr);
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) {
      return next();
    }
    return authMiddleware(req, res, next);
  });
}

/**
 * Universal proxy handler that forwards requests to the container-internal Metadata Service (:3005).
 */
async function forwardToMetadataService(req: Request, res: Response): Promise<void> {
  if (process.env.METADATA_MODE !== 'http') {
    res.status(501).json({ error: 'Direct SQLite mode active; use typed endpoints.' });
    return;
  }
  const metadataBaseUrl = env.METADATA_SERVICE_URL || 'http://127.0.0.1:3005';
  const targetUrl = `${metadataBaseUrl}${req.originalUrl}`;

  try {
    const response = await axios({
      method: req.method as any,
      url: targetUrl,
      params: req.query,
      data: req.body,
      headers: {
        'content-type': req.headers['content-type'] || 'application/json',
        'accept': 'application/json',
      },
      validateStatus: () => true,
      timeout: 10000,
    });

    res.status(response.status).json(response.data);
  } catch (err: any) {
    log.error('Failed to proxy request to internal metadata service', {
      method: req.method,
      targetUrl,
      error: err.message,
    });
    res.status(502).json({
      error: 'Metadata service gateway error',
      message: err.message,
    });
  }
}

router.use(guardMetadataRoute);

// In-process metadata & schedule endpoints (with HTTP proxy fallback only when METADATA_MODE=http)
router.get('/jobs-active', async (_req, res) => {
  try {
    const jobs = await metadataClient.getActiveJobs();
    res.json({ success: true, jobs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/jobs-stats', async (req, res) => {
  try {
    const since = req.query.since ? new Date(String(req.query.since)) : undefined;
    const stats = await metadataClient.getJobStats(since);
    res.json(stats);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/jobs', async (req, res) => {
  try {
    const result = await metadataClient.listJobs({
      status: req.query.status ? String(req.query.status).split(',') : undefined,
      dbType: req.query.dbType ? String(req.query.dbType) : undefined,
      dbName: req.query.dbName ? String(req.query.dbName) : undefined,
      take: req.query.limit ? parseInt(String(req.query.limit), 10) : undefined,
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/jobs/:id', async (req, res) => {
  try {
    const job = await metadataClient.getJob(String(req.params.id), req.query.includeLogs === 'true');
    if (!job) {
      res.status(404).json({ success: false, error: 'Job not found' });
      return;
    }
    res.json(job);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/logs', async (req, res) => {
  try {
    const logs = await metadataClient.getLogs({
      backupJobId: req.query.backupJobId ? String(req.query.backupJobId) : undefined,
      level: req.query.level ? String(req.query.level) : undefined,
      limit: req.query.limit ? parseInt(String(req.query.limit), 10) : 50,
    });
    res.json({ success: true, logs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/schedules', async (req, res) => {
  try {
    const enabled = req.query.enabled !== undefined ? req.query.enabled === 'true' : undefined;
    const schedules = await metadataClient.listSchedules(enabled);
    res.json({ success: true, schedules });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/schedule', async (req, res) => {
  try {
    const created = await metadataClient.createSchedule({
      name: req.body?.options?.name || req.body?.name || 'scheduled_backup',
      dbType: req.body?.dbConfig?.type || req.body?.dbType || 'postgresql',
      dbName: req.body?.dbConfig?.database || req.body?.dbName || 'default',
      backupType: req.body?.backupType || 'full',
      schedule: req.body?.schedule,
      storageType: req.body?.storageType || 'local',
      retention: req.body?.retention || 30,
      enabled: true,
    });
    await cronScheduler.reload();
    res.status(201).json({ success: true, scheduleId: created.id, schedule: created });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/schedules', async (req, res) => {
  try {
    const created = await metadataClient.createSchedule(req.body);
    await cronScheduler.reload();
    res.status(201).json(created);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/schedules/:id', async (req, res) => {
  try {
    await metadataClient.deleteSchedule(String(req.params.id));
    await cronScheduler.reload();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/storage-default', async (_req, res) => {
  try {
    const storage = await metadataClient.getDefaultStorage();
    if (!storage) {
      res.status(404).json({ error: 'No default storage' });
      return;
    }
    res.json(storage);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/storage', async (req, res) => {
  try {
    const enabled = req.query.enabled !== undefined ? req.query.enabled === 'true' : undefined;
    const storages = await metadataClient.listStorage(enabled);
    res.json({ success: true, storages });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/storage', async (req, res) => {
  try {
    const created = await metadataClient.createStorage(req.body);
    res.status(201).json(created);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/storage/:name', async (req, res) => {
  try {
    const ok = await metadataClient.deleteStorage(String(req.params.name));
    res.json({ success: ok });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/notifications/config', async (_req, res) => {
  try {
    const configs = await metadataClient.listNotificationConfigs();
    res.json({ success: true, configs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/config/:type', async (req, res) => {
  try {
    const upserted = await metadataClient.upsertNotificationConfig(String(req.params.type), req.body);
    res.json(upserted);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.use('/jobs', forwardToMetadataService);
router.use('/storage', forwardToMetadataService);
router.use('/notifications', forwardToMetadataService);

export default router;
