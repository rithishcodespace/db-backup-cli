import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../../generated/prisma/client';
import { env } from './env';
import { createModuleLogger } from '../logger';

const log = createModuleLogger('database-config');

function ensureSqliteDir(databaseUrl: string): void {
  if (!databaseUrl.startsWith('file:')) return;
  const dbFilePath = databaseUrl.replace(/^file:/, '');
  const dir = path.dirname(path.resolve(dbFilePath));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

ensureSqliteDir(env.DATABASE_URL);

const adapter = new PrismaBetterSqlite3({
  url: env.DATABASE_URL,
});

export const prisma = new PrismaClient({
  adapter,
});

/**
 * Connect to metadata SQLite database and apply resilient locking pragmas.
 */
export async function connectDatabase(): Promise<void> {
  ensureSqliteDir(env.DATABASE_URL);
  await prisma.$connect();
  try {
    await prisma.$executeRawUnsafe('PRAGMA journal_mode = WAL;');
    await prisma.$executeRawUnsafe('PRAGMA busy_timeout = 5000;');
    await prisma.$executeRawUnsafe('PRAGMA synchronous = NORMAL;');
    log.debug('SQLite database connected with WAL and 5000ms busy_timeout');
  } catch (err) {
    log.debug('Pragma initialization skipped or failed', { error: (err as any)?.message });
  }
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
}

export default prisma;
