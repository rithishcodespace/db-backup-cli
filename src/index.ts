import { Command } from 'commander';
import chalk from 'chalk';
import { config } from './config';
import { logger } from './logger';
import { showHelp } from './commands/help';
import { registerConnectCommand } from './commands/connect';
import { registerBackupCommand } from './commands/backup';
import { registerListCommand } from './commands/list';
import { registerRestoreCommand } from "./commands/restore";
import { registerScheduleCommand, registerScheduleListCommand } from "./commands/schedule";
import { registerStorageCommand } from './commands/storage';
import { registerNotificationCommand } from './commands/notification';
import { registerKeyCommand } from './commands/key';
import { registerInitCommand } from './commands/init';
import { registerConfigCheckCommand } from './commands/config-check';
import { registerDashboardCommand } from './commands/dashboard';
import { registerInfraCommand } from './commands/infra';
import { registerDoctorCommand } from './commands/doctor';
import { registerPitrCommand } from './commands/pitr';
import { registerLifecycleCommands } from './commands/lifecycle';
import { registerServeCommand } from './commands/serve';
import { registerPruneCommand } from './commands/prune';
import { registerProfileCommand } from './commands/profile';

const program = new Command();

{
  // CLI MODE
  // Configure CLI
  program
    .name('dbvault')
    .description('dbvault - Database Backup and Recovery CLI Utility')
    .version(config.get('version'), '-v, --version', 'Display current version')
    .option('-c, --config <path>', 'Path to configuration file')
    .option('--verbose', 'Enable verbose logging')
    .option('--no-color', 'Disable colored output')
    .hook('preAction', (thisCommand) => {
      const opts = thisCommand.opts();
      
      if (opts.verbose) {
        logger.level = 'debug';
        logger.debug('Verbose logging enabled');
      }
      
      if (process.env.NO_COLOR || process.argv.includes('--no-color')) {
        chalk.level = 0;
      } else {
        chalk.level = 3;
      }
      
      logger.debug('CLI started', { 
        version: config.get('version'),
        args: process.argv,
      });
    });

  // Register commands
  registerLifecycleCommands(program);
  registerServeCommand(program);
  registerInitCommand(program);
  registerConfigCheckCommand(program);
  registerConnectCommand(program);
  registerBackupCommand(program);
  registerListCommand(program);
  registerRestoreCommand(program);
  registerScheduleCommand(program);
  registerScheduleListCommand(program);
  registerStorageCommand(program);
  registerNotificationCommand(program);
  registerKeyCommand(program);
  registerDashboardCommand(program);
  registerInfraCommand(program);
  registerDoctorCommand(program);
  registerPitrCommand(program);
  registerPruneCommand(program);
  registerProfileCommand(program);

  // Default help
  program
    .command('help')
    .description('Show help information')
    .action(() => {
      showHelp();
    });

  // Handle unknown commands
  program.on('command:*', (operands) => {
    console.error(chalk.red(`\n✗ Error: Unknown command '${operands[0]}'\n`));
    showHelp();
    process.exit(1);
  });

  // Parse arguments
  if (process.argv.length <= 2) {
    showHelp();
  } else {
    program.parse(process.argv);
  }

  // Graceful shutdown for CLI mode
  process.on('SIGINT', () => {
    logger.info('Received SIGINT, shutting down gracefully');
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    logger.info('Received SIGTERM, shutting down gracefully');
    process.exit(0);
  });

  // Error handling
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', { error });
    console.error(chalk.red('\n✗ Fatal error:'), error);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { reason });
    console.error(chalk.red('\n✗ Unhandled promise rejection:'), reason);
    process.exit(1);
  });

}

export default program;