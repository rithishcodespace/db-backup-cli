import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { createModuleLogger } from '../logger';

const log = createModuleLogger('local-lock');

export interface LocalLockOptions {
  ttl?: number; // seconds (default: 3600)
  lockDir?: string;
}

interface LockPayload {
  id: string;
  pid: number;
  createdAt: number;
  expiresAt: number;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class LocalLock {
  private readonly lockPath: string;
  private readonly ttlMs: number;
  private lockValue: string | null = null;
  private held = false;

  constructor(key: string, options: LocalLockOptions = {}) {
    const lockDir = options.lockDir || path.join(os.homedir(), '.db-backup', 'locks');
    if (!fs.existsSync(lockDir)) {
      fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    }
    const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    this.lockPath = path.join(lockDir, `${safeKey}.lock`);
    this.ttlMs = (options.ttl || 3600) * 1000;
  }

  async acquire(): Promise<boolean> {
    this.reclaimIfStale();

    const now = Date.now();
    const lockId = randomUUID();
    const payload: LockPayload = {
      id: lockId,
      pid: process.pid,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };

    try {
      const fd = fs.openSync(this.lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      this.lockValue = lockId;
      this.held = true;
      return true;
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        return false;
      }
      throw new Error(`Failed to acquire local lock: ${err?.message || 'Unknown error'}`);
    }
  }

  async release(): Promise<boolean> {
    if (!this.held || !this.lockValue) {
      return false;
    }

    try {
      if (fs.existsSync(this.lockPath)) {
        const raw = fs.readFileSync(this.lockPath, 'utf8');
        const parsed = JSON.parse(raw) as LockPayload;
        if (parsed.id === this.lockValue) {
          fs.unlinkSync(this.lockPath);
        }
      }
      return true;
    } catch (err: any) {
      log.warn('Failed to release local lock cleanly', { error: err?.message });
      return false;
    } finally {
      this.held = false;
      this.lockValue = null;
    }
  }

  async extend(additionalSeconds?: number): Promise<boolean> {
    if (!this.held || !this.lockValue || !fs.existsSync(this.lockPath)) {
      return false;
    }
    try {
      const raw = fs.readFileSync(this.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as LockPayload;
      if (parsed.id !== this.lockValue) return false;
      parsed.expiresAt = Date.now() + (additionalSeconds ? additionalSeconds * 1000 : this.ttlMs);
      fs.writeFileSync(this.lockPath, JSON.stringify(parsed), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  isHeld(): boolean {
    return this.held;
  }

  getLockValue(): string | null {
    return this.lockValue;
  }

  private reclaimIfStale(): void {
    if (!fs.existsSync(this.lockPath)) return;
    try {
      const raw = fs.readFileSync(this.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as LockPayload;
      const expired = typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt;
      const deadPid = typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid);
      if (expired || deadPid) {
        fs.unlinkSync(this.lockPath);
        log.debug('Reclaimed stale local lock', { lockPath: this.lockPath, expired, deadPid });
      }
    } catch {
      try {
        fs.unlinkSync(this.lockPath);
      } catch {
        // ignore race
      }
    }
  }
}

