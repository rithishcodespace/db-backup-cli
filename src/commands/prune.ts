import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { retentionService } from '../services/retention.service';
import { createModuleLogger } from '../utils/logger';

const log = createModuleLogger('prune-command');

export function registerPruneCommand(program: Command): void {
  program
    .command('prune')
    .description('Delete expired backups from local and S3 storage according to retention policies')
    .option('-d, --days <days>', 'Override retention cutoff and prune backups older than <days> days', (v) => parseInt(v, 10))
    .option('--keep-min <count>', 'Always retain at least <count> newest backups per database', (v) => parseInt(v, 10), 0)
    .option('--db <name>', 'Filter by database name')
    .option('-t, --type <dbType>', 'Filter by database type (postgresql, mysql, mongodb, sqlite)')
    .option('--dry-run', 'Preview backups that would be deleted without removing files', false)
    .action(async (options) => {
      if (options.days !== undefined && (Number.isNaN(options.days) || options.days < 0)) {
        console.error(chalk.red('\n✗ Invalid --days value. Must be a non-negative integer.'));
        process.exit(1);
      }
      if (Number.isNaN(options.keepMin) || options.keepMin < 0) {
        console.error(chalk.red('\n✗ Invalid --keep-min value. Must be a non-negative integer.'));
        process.exit(1);
      }

      const spinner = ora(options.dryRun ? 'Scanning expired backups (dry run)...' : 'Pruning expired backups...').start();
      try {
        const result = await retentionService.pruneExpired({
          days: options.days,
          keepMin: options.keepMin,
          dbName: options.db,
          dbType: options.type,
          dryRun: options.dryRun,
        });

        spinner.stop();

        if (result.pruned.length === 0 && result.failed.length === 0) {
          console.log(chalk.green(`\n✓ No expired backups to prune (${result.scanned} scanned).`));
          return;
        }

        const verb = result.dryRun ? 'Would prune' : 'Pruned';
        const mbFreed = (result.bytesFreed / (1024 * 1024)).toFixed(2);
        console.log(chalk.green(`\n✓ ${verb} ${result.pruned.length} backup(s) (${mbFreed} MB), ${result.skipped} retained.`));

        for (const item of result.pruned) {
          console.log(chalk.dim(`  • ${item.id} (${item.dbType}/${item.dbName} · ${item.storageType}) — ${item.location}`));
        }

        if (result.failed.length > 0) {
          console.log(chalk.yellow(`\n⚠ Failed to prune ${result.failed.length} backup(s):`));
          for (const fail of result.failed) {
            console.log(chalk.red(`  ✗ ${fail.id}: ${fail.error}`));
          }
          process.exit(1);
        }
      } catch (err: any) {
        spinner.fail('Backup pruning failed');
        log.error('Prune command failed', { error: err?.message });
        console.error(chalk.red(`\n✗ Error: ${err?.message || 'Unknown error'}`));
        process.exit(1);
      }
    });
}

