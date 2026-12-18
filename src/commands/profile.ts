import { Command } from 'commander';
import chalk from 'chalk';
import { config } from '../config';

export function registerProfileCommand(program: Command): void {
  const profileCmd = program
    .command('profile')
    .description('Manage named database connection profiles');

  profileCmd
    .command('list')
    .description('List all saved connection profiles')
    .action(() => {
      const { activeProfile, profiles } = config.listProfiles();
      const names = Object.keys(profiles);

      if (names.length === 0) {
        console.log(chalk.yellow('\n📭 No named profiles saved.'));
        console.log(chalk.dim('Save one with: dbvault connect --profile prod-pg --type postgresql ...\n'));
        return;
      }

      console.log(chalk.bold.cyan('\n📋 Saved Connection Profiles:\n'));
      for (const name of names) {
        const p = profiles[name];
        const isActive = name === activeProfile;
        const marker = isActive ? chalk.green('* ') : '  ';
        const badge = isActive ? chalk.green(' (active)') : '';
        const target = p.type === 'sqlite' ? p.database : `${p.host || 'localhost'}:${p.port || 'default'}/${p.database}`;
        console.log(`${marker}${chalk.bold(name)}${badge} — ${p.type} (${target})`);
      }
      console.log('');
    });

  profileCmd
    .command('use <name>')
    .description('Switch active database connection to a saved profile')
    .action((name: string) => {
      try {
        const selected = config.useProfile(name);
        console.log(chalk.green(`\n✓ Active profile switched to "${name}" (${selected.type}/${selected.database})`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ ${err.message}`));
        process.exit(1);
      }
    });

  profileCmd
    .command('remove <name>')
    .description('Remove a saved connection profile')
    .action((name: string) => {
      const removed = config.removeProfile(name);
      if (!removed) {
        console.error(chalk.red(`\n✗ Profile "${name}" not found.`));
        process.exit(1);
      }
      console.log(chalk.green(`\n✓ Removed profile "${name}".`));
    });
}

