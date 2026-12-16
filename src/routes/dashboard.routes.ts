import { Router } from 'express';
import { dashboardController } from '../controllers/dashboard.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import { apiRateLimiter, backupRateLimiter } from '../middleware/rate-limit.middleware';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../middleware/validation.middleware';
import {
  IdParamSchema,
  TriggerBackupSchema,
  DashboardBackupsQuerySchema,
  DashboardLogsQuerySchema,
} from '../schemas';

const router = Router();

router.get('/summary', apiRateLimiter, (req, res) => dashboardController.getSummary(req, res));
router.get('/backups', apiRateLimiter, validateQuery(DashboardBackupsQuerySchema), (req, res) =>
  dashboardController.getBackups(req, res)
);
router.get('/backups/active', apiRateLimiter, (req, res) => dashboardController.getActiveBackups(req, res));
router.get('/queues', apiRateLimiter, (req, res) => dashboardController.getQueues(req, res));
router.get('/logs', apiRateLimiter, validateQuery(DashboardLogsQuerySchema), (req, res) =>
  dashboardController.getLogs(req, res)
);
router.get('/alerts', apiRateLimiter, (req, res) => dashboardController.getAlerts(req, res));
router.get('/health', apiRateLimiter, (req, res) => dashboardController.getHealth(req, res));
router.post('/backups/:id/cancel-waiting', authMiddleware, apiRateLimiter, validateParams(IdParamSchema), (req, res) =>
  dashboardController.cancelWaitingJob(req, res)
);
router.post('/trigger-backup', authMiddleware, backupRateLimiter, validateBody(TriggerBackupSchema), (req, res) =>
  dashboardController.triggerBackup(req, res)
);

export default router;
