import http from 'http';
import { Command } from 'commander';
import chalk from 'chalk';
import { app } from '../app';
import { env } from '../config/env';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { cronScheduler } from '../services/cron-scheduler.service';
import { createModuleLogger } from '../utils/logger';

const log = createModuleLogger('serve-command');

export function registerServeCommand(program: Command): void {
  program
    .command('serve')
    .description('Start the standalone dbvault daemon (REST API, Web Dashboard, Swagger, and Cron Scheduler)')
    .option('-p, --port <port>', 'Port to listen on', String(env.PORT || 3000))
    .option('-H, --host <host>', 'Host interface to bind', '127.0.0.1')
    .action(async (options) => {
      const port = parseInt(options.port, 10) || 3000;
      const host = options.host || '127.0.0.1';

      await connectDatabase();
      await cronScheduler.start();

      const server = http.createServer(app);
      let shuttingDown = false;

      const shutdown = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        log.info(`Received ${signal}, shutting down dbvault daemon...`);
        cronScheduler.stop();
        server.close(async () => {
          await disconnectDatabase().catch(() => {});
          process.exit(0);
        });
        setTimeout(() => process.exit(1), 10000).unref();
      };

      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));

      server.listen(port, host, () => {
        console.log(chalk.green(`\n✔ dbvault daemon running at http://${host}:${port}`));
        console.log(chalk.dim(`  • Web Dashboard : http://${host}:${port}/dashboard`));
        console.log(chalk.dim(`  • Swagger Docs  : http://${host}:${port}/api-docs`));
        console.log(chalk.dim(`  • Cron Scheduler: active\n`));
        log.info('dbvault daemon listening', { host, port });
      });
    });
}

