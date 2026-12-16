require('ts-node/register/transpile-only');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { LocalLock } = require('../../src/lib/local-lock');

test('LocalLock acquires, prevents concurrent acquisition, and releases cleanly', async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-lock-'));
  const lock1 = new LocalLock('restore:testdb', { lockDir, ttl: 60 });
  const lock2 = new LocalLock('restore:testdb', { lockDir, ttl: 60 });

  assert.equal(await lock1.acquire(), true);
  assert.equal(lock1.isHeld(), true);
  assert.equal(await lock2.acquire(), false);

  assert.equal(await lock1.release(), true);
  assert.equal(lock1.isHeld(), false);
  assert.equal(await lock2.acquire(), true);

  await lock2.release();
  fs.rmSync(lockDir, { recursive: true, force: true });
});

test('LocalLock reclaims expired or dead-PID stale locks', async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-lock-stale-'));
  const lockFile = path.join(lockDir, 'restore_stale.lock');
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ id: 'old', pid: 9999999, createdAt: 0, expiresAt: 1 })
  );

  const lock = new LocalLock('restore:stale', { lockDir, ttl: 60 });
  assert.equal(await lock.acquire(), true);
  await lock.release();

  fs.rmSync(lockDir, { recursive: true, force: true });
});

