import fs from 'fs';
import path from 'path';
import { createModuleLogger } from './logger';

const log = createModuleLogger('disk-guard');

export const DEFAULT_MIN_BACKUP_FREE_BYTES = parseInt(
  process.env.DBVAULT_MIN_FREE_BYTES || String(50 * 1024 * 1024),
  10
);

export class InsufficientDiskSpaceError extends Error {
  readonly code = 'ENOSPC_PREFLIGHT';
  readonly availableBytes: number;
  readonly requiredBytes: number;

  constructor(targetPath: string, availableBytes: number, requiredBytes: number, label = 'operation') {
    const availMb = (availableBytes / (1024 * 1024)).toFixed(1);
    const reqMb = (requiredBytes / (1024 * 1024)).toFixed(1);
    super(
      `Insufficient disk space for ${label} at "${targetPath}": ${availMb} MB available, at least ${reqMb} MB required.`
    );
    this.name = 'InsufficientDiskSpaceError';
    this.availableBytes = availableBytes;
    this.requiredBytes = requiredBytes;
  }
}

/**
 * Resolves nearest existing ancestor directory and returns available bytes via fs.statfsSync.
 */
export function getAvailableDiskBytes(targetPath: string): number | null {
  if (typeof fs.statfsSync !== 'function') {
    return null;
  }

  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }

  const stats = fs.statfsSync(current);
  return Number(stats.bavail) * Number(stats.bsize);
}

/**
 * Throws InsufficientDiskSpaceError if available free space is below requiredBytes.
 */
export function assertDiskSpace(targetPath: string, requiredBytes: number, label = 'operation'): void {
  if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) return;

  const available = getAvailableDiskBytes(targetPath);
  if (available === null) return;

  if (available < requiredBytes) {
    throw new InsufficientDiskSpaceError(targetPath, available, requiredBytes, label);
  }
}

/**
 * Tracks in-flight partial artifacts and abort hooks, cleaning them up on failure or SIGINT/SIGTERM.
 */
export class PartialArtifactTracker {
  private files = new Set<string>();
  private abortHooks = new Set<() => Promise<void> | void>();
  private sigintHandler: (() => void) | null = null;
  private sigtermHandler: (() => void) | null = null;
  private cleaned = false;

  attachSignalHandlers(onSignal?: (signal: NodeJS.Signals) => void): void {
    if (this.sigintHandler) return;

    const handle = (signal: NodeJS.Signals) => {
      void this.cleanup().finally(() => {
        if (onSignal) {
          onSignal(signal);
        } else {
          process.exit(signal === 'SIGINT' ? 130 : 143);
        }
      });
    };

    this.sigintHandler = () => handle('SIGINT');
    this.sigtermHandler = () => handle('SIGTERM');
    process.once('SIGINT', this.sigintHandler);
    process.once('SIGTERM', this.sigtermHandler);
  }

  detachSignalHandlers(): void {
    if (this.sigintHandler) {
      process.removeListener('SIGINT', this.sigintHandler);
      this.sigintHandler = null;
    }
    if (this.sigtermHandler) {
      process.removeListener('SIGTERM', this.sigtermHandler);
      this.sigtermHandler = null;
    }
  }

  trackFile(filePath: string): void {
    if (filePath) this.files.add(filePath);
  }

  commitFile(filePath: string): void {
    this.files.delete(filePath);
  }

  trackAbort(fn: () => Promise<void> | void): void {
    this.abortHooks.add(fn);
  }

  clearAbort(fn: () => Promise<void> | void): void {
    this.abortHooks.delete(fn);
  }

  async cleanup(): Promise<void> {
    if (this.cleaned) return;
    this.cleaned = true;
    this.detachSignalHandlers();

    for (const abortFn of this.abortHooks) {
      try {
        await abortFn();
      } catch (err: any) {
        log.debug('Abort hook error during cleanup', { error: err?.message });
      }
    }
    this.abortHooks.clear();

    for (const filePath of this.files) {
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          log.debug('Removed partial artifact', { filePath });
        }
      } catch (err: any) {
        log.warn('Failed to remove partial artifact', { filePath, error: err?.message });
      }
    }
    this.files.clear();
  }
}

