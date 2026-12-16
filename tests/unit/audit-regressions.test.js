require('ts-node/register/transpile-only');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { RestoreUseCase } = require('../../src/application/use-cases/restore.use-case');
const { AES256CryptoService } = require('../../src/infrastructure/crypto/aes256-crypto.service');
const { GzipCompressionService } = require('../../src/infrastructure/compression/gzip-compression.service');
const { DecryptionError } = require('../../src/domain/errors');
const { showHelp } = require('../../src/commands/help');

test('RestoreUseCase dry-run decrypts with encryptionMetadata and verifies pre-encryption checksum', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-reg-'));
  const rawPath = path.join(tmpDir, 'dump.sql');
  const gzPath = path.join(tmpDir, 'dump.sql.gz');
  const encPath = path.join(tmpDir, 'dump.sql.gz.enc');

  fs.writeFileSync(rawPath, 'CREATE TABLE t (id INT);\nINSERT INTO t VALUES (1);\n');

  const compression = new GzipCompressionService();
  const crypto = new AES256CryptoService();

  await compression.compressFile(rawPath, gzPath);
  const preEncChecksum = await crypto.calculateChecksum(gzPath);
  const key = crypto.generateKey();
  const encMeta = await crypto.encryptFile(gzPath, encPath, key);

  const mockRepo = {
    findJobById: async () => ({
      id: 'bk-enc-1',
      dbType: 'postgresql',
      dbName: 'testdb',
      encrypted: true,
      encryptionMetadata: { iv: encMeta.iv, tag: encMeta.tag, algorithm: 'aes-256-gcm' },
      checksum: preEncChecksum,
      filePath: encPath,
      fileName: 'dump.sql.gz.enc',
      storageType: 'local',
    }),
  };

  const mockConfig = { get: () => ({ type: 'postgresql', database: 'testdb' }) };
  const mockKeyManager = { getKey: () => ({ key }) };
  const useCase = new RestoreUseCase(mockConfig, mockRepo, crypto, compression, {}, mockKeyManager);

  const result = await useCase.execute({ backupId: 'bk-enc-1', dryRun: true });
  assert.equal(result.success, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('RestoreUseCase dry-run fails with DecryptionError on wrong key rather than ChecksumMismatchError', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-reg-wrong-'));
  const rawPath = path.join(tmpDir, 'dump.sql');
  const gzPath = path.join(tmpDir, 'dump.sql.gz');
  const encPath = path.join(tmpDir, 'dump.sql.gz.enc');

  fs.writeFileSync(rawPath, 'SELECT 1;\n');

  const compression = new GzipCompressionService();
  const crypto = new AES256CryptoService();

  await compression.compressFile(rawPath, gzPath);
  const preEncChecksum = await crypto.calculateChecksum(gzPath);
  const key = crypto.generateKey();
  const wrongKey = '0'.repeat(64);
  const encMeta = await crypto.encryptFile(gzPath, encPath, key);

  const mockRepo = {
    findJobById: async () => ({
      id: 'bk-enc-2',
      dbType: 'postgresql',
      dbName: 'testdb',
      encrypted: true,
      encryptionMetadata: { iv: encMeta.iv, tag: encMeta.tag, algorithm: 'aes-256-gcm' },
      checksum: preEncChecksum,
      filePath: encPath,
      fileName: 'dump.sql.gz.enc',
      storageType: 'local',
    }),
  };

  const mockConfig = { get: () => ({ type: 'postgresql', database: 'testdb' }) };
  const mockKeyManager = { getKey: () => null };
  const useCase = new RestoreUseCase(mockConfig, mockRepo, crypto, compression, {}, mockKeyManager);

  await assert.rejects(
    () => useCase.execute({ backupId: 'bk-enc-2', dryRun: true, key: wrongKey }),
    (err) => err instanceof DecryptionError
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('RestoreUseCase gateway dispatch resolves stored key from keyManager when --key is omitted', async () => {
  let postedBody = null;
  const storedKey = 'a'.repeat(64);

  const mockRepo = {
    findJobById: async () => ({
      id: 'bk-enc-3',
      dbType: 'postgresql',
      dbName: 'testdb',
      encrypted: true,
      filePath: '/app/backups/test.enc',
    }),
  };

  const mockHttp = {
    post: async (_url, body) => {
      postedBody = body;
      return { data: { success: true, restoreId: 'res-1' } };
    },
    get: async () => ({ data: { status: 'completed', message: 'ok' } }),
  };

  const mockConfig = { get: () => ({ type: 'postgresql', database: 'testdb' }) };
  const mockKeyManager = { getKey: (id) => (id === 'bk-enc-3' ? { key: storedKey } : null) };
  const useCase = new RestoreUseCase(mockConfig, mockRepo, {}, {}, {}, mockKeyManager, mockHttp, 'http://localhost:3000');

  const prevMode = process.env.EXECUTION_MODE;
  process.env.EXECUTION_MODE = 'gateway';
  try {
    const res = await useCase.execute({ backupId: 'bk-enc-3', dryRun: false });
    assert.equal(res.success, true);
    assert.equal(postedBody.options.key, storedKey);
  } finally {
    if (prevMode === undefined) delete process.env.EXECUTION_MODE;
    else process.env.EXECUTION_MODE = prevMode;
  }
});

test('showHelp documents --database instead of invalid --db flag for connect', () => {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    showHelp();
  } finally {
    console.log = origLog;
  }
  const output = logs.join('\n');
  assert.ok(output.includes('--database mydb'));
  assert.ok(!output.includes(' --db '));
});


test('S3StorageProvider supports custom endpoint, forcePathStyle, and downloadStream', async () => {
  const { S3StorageProvider } = require('../../src/microservices/storage-service/providers/s3');
  const provider = new S3StorageProvider({
    type: 's3',
    bucket: 'test-bucket',
    region: 'us-east-1',
    accessKey: 'minioadmin',
    secretKey: 'minioadmin',
    endpoint: 'http://127.0.0.1:9000',
    forcePathStyle: true,
  });

  const cfg = provider.client.config;
  assert.equal(cfg.forcePathStyle, true);
  assert.equal(typeof cfg.endpoint, 'function');
  assert.equal(typeof provider.downloadStream, 'function');
});

test('KeyManager derives master key from DBVAULT_MASTER_PASSPHRASE via scrypt without writing master.key', () => {
  const prevPass = process.env.DBVAULT_MASTER_PASSPHRASE;
  process.env.DBVAULT_MASTER_PASSPHRASE = 'super-secret-passphrase-123';
  try {
    const { KeyManager } = require('../../src/lib/key-manager');
    const km = new KeyManager();
    const k1 = km.getOrCreateMasterKey();
    assert.equal(Buffer.isBuffer(k1), true);
    assert.equal(k1.length, 32);
  } finally {
    if (prevPass === undefined) delete process.env.DBVAULT_MASTER_PASSPHRASE;
    else process.env.DBVAULT_MASTER_PASSPHRASE = prevPass;
  }
});
