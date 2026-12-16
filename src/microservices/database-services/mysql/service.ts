import express from 'express';
import { createModuleLogger } from '../../../logger';
import { MySQLIncrementalBackupManager } from './manager';
import routes from './routes';
import { APP_VERSION } from '../../../version';

const log = createModuleLogger('mysql-backup-service');

const app = express();
app.use(express.json());

const SERVICE_PORT = process.env.MYSQL_SERVICE_PORT || 3011;
const SERVICE_NAME = 'mysql-backup-service';
const startTime = Date.now();

app.get('/health', (req, res) => {
    res.json({
        service: SERVICE_NAME,
        status: 'healthy',
        version: APP_VERSION,
        uptime: (Date.now() - startTime) / 1000,
        timestamp: new Date()
    });
});

app.use('/', routes);

// Graceful Shutdown
let isShuttingDown = false;

async function shutdown(): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;
    
    log.info('Shutting down gracefully...');
    try {
        const manager = MySQLIncrementalBackupManager.getInstance();
        await manager.shutdown();
        log.info('Shutdown completed');
    } catch (error) {
        log.error('Error during shutdown', { error });
    }
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (error) => {
    log.error('Uncaught exception', { error });
    shutdown();
});

process.on('unhandledRejection', (reason) => {
    log.error('Unhandled rejection', { reason });
    shutdown();
});

app.listen(SERVICE_PORT, () => {
    log.info(`${SERVICE_NAME} listening on port ${SERVICE_PORT}`);
});

export default app;
