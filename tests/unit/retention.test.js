'use strict';

require('ts-node').register({
  transpileOnly: true,
  compilerOptions: { module: 'commonjs' },
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RetentionService } = require('../../src/services/retention.service.ts');

function createMockDb(jobs) {
  const updated = [];
  return {
    updated,
    backupJob: {
      findMany: async () => jobs,
      update: async ({ where, data }) => {
        updated.push({ id: where.id, data });
        return { id: where.id, ...data };
      },
    },
  };
}

test('RetentionService prunes expired local files and preserves active backups', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-prune-'));
  const expiredFile = path.join(tmpDir, 'expired.sql.gz');
  const activeFile = path.join(tmpDir, 'active.sql.gz');
  fs.writeFileSync(expiredFile, 'old-backup');
  fs.writeFileSync(activeFile, 'new-backup');

  const now = new Date('2026-12-18T12:00:00Z');
  const db = createMockDb([
    {
      id: 'bk-active',
      dbType: 'postgresql',
      dbName: 'appdb',
      storageType: 'local',
      filePath: activeFile,
      fileName: 'active.sql.gz',
      fileSize: 100,
      startedAt: new Date('2026-12-17T12:00:00Z'),
      expiresAt: new Date('2027-01-17T12:00:00Z'),
    },
    {
      id: 'bk-expired',
      dbType: 'postgresql',
      dbName: 'appdb',
      storageType: 'local',
      filePath: expiredFile,
      fileName: 'expired.sql.gz',
      fileSize: 250,
      startedAt: new Date('2026-11-01T12:00:00Z'),
      expiresAt: new Date('2026-12-01T12:00:00Z'),
    },
  ]);

  try {
    const service = new RetentionService(db, async () => {});
    const res = await service.pruneExpired({ now });

    assert.equal(res.pruned.length, 1);
    assert.equal(res.pruned[0].id, 'bk-expired');
    assert.equal(res.bytesFreed, 250);
    assert.equal(res.skipped, 1);
    assert.equal(fs.existsSync(expiredFile), false);
    assert.equal(fs.existsSync(activeFile), true);
    assert.deepEqual(db.updated, [{ id: 'bk-expired', data: { status: 'pruned' } }]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RetentionService prunes expired S3 objects using extracted S3 key', async () => {
  const deletedKeys = [];
  const fakeFactory = {
    create: () => ({
      delete: async (key) => {
        deletedKeys.push(key);
      },
    }),
  };

  const now = new Date('2026-12-18T12:00:00Z');
  const db = createMockDb([
    {
      id: 'bk-s3-expired',
      dbType: 'sqlite',
      dbName: 'test.db',
      storageType: 's3',
      storagePath: 's3://my-bucket/backups/test_expired.enc',
      fileName: 'test_expired.enc',
      fileSize: 512,
      startedAt: new Date('2026-11-01T12:00:00Z'),
      expiresAt: new Date('2026-12-01T12:00:00Z'),
      storageLocation: { id: 'st-1', type: 's3', bucket: 'my-bucket' },
    },
  ]);

  const service = new RetentionService(db, async () => {}, fakeFactory);
  const res = await service.pruneExpired({ now });

  assert.equal(res.pruned.length, 1);
  assert.deepEqual(deletedKeys, ['backups/test_expired.enc']);
  assert.deepEqual(db.updated, [{ id: 'bk-s3-expired', data: { status: 'pruned' } }]);
});

test('RetentionService dryRun and keepMin protect newest backups without deleting', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-prune-keep-'));
  const f1 = path.join(tmpDir, 'b1.gz');
  const f2 = path.join(tmpDir, 'b2.gz');
  fs.writeFileSync(f1, '1');
  fs.writeFileSync(f2, '2');

  const now = new Date('2026-12-18T12:00:00Z');
  const db = createMockDb([
    {
      id: 'bk-newest',
      dbType: 'mysql',
      dbName: 'shop',
      storageType: 'local',
      filePath: f1,
      fileName: 'b1.gz',
      fileSize: 100,
      startedAt: new Date('2026-11-10T12:00:00Z'),
      completedAt: new Date('2026-11-10T12:00:00Z'),
      expiresAt: null,
    },
    {
      id: 'bk-oldest',
      dbType: 'mysql',
      dbName: 'shop',
      storageType: 'local',
      filePath: f2,
      fileName: 'b2.gz',
      fileSize: 200,
      startedAt: new Date('2026-11-01T12:00:00Z'),
      completedAt: new Date('2026-11-01T12:00:00Z'),
      expiresAt: null,
    },
  ]);

  try {
    const service = new RetentionService(db, async () => {});
    const res = await service.pruneExpired({ days: 7, keepMin: 1, dryRun: true, now });

    assert.equal(res.dryRun, true);
    assert.equal(res.pruned.length, 1);
    assert.equal(res.pruned[0].id, 'bk-oldest');
    assert.equal(res.skipped, 1);
    assert.equal(fs.existsSync(f1), true);
    assert.equal(fs.existsSync(f2), true);
    assert.equal(db.updated.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

