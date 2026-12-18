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

test('KeyManager.encryptSecret and decryptSecret round-trip and stay backward-compatible with plaintext', () => {
  const prevPass = process.env.DBVAULT_MASTER_PASSPHRASE;
  process.env.DBVAULT_MASTER_PASSPHRASE = 'test-passphrase-for-secrets-at-rest';
  try {
    const { KeyManager } = require('../../src/lib/key-manager.ts');
    const km = new KeyManager();

    const raw = 'super-secret-db-password!';
    const encrypted = km.encryptSecret(raw);

    assert.ok(encrypted.startsWith('enc:v1:'));
    assert.notEqual(encrypted, raw);
    assert.equal(encrypted.includes(raw), false);

    // Avoid double-encryption
    assert.equal(km.encryptSecret(encrypted), encrypted);

    // Decrypts back to plaintext
    assert.equal(km.decryptSecret(encrypted), raw);

    // Legacy plaintext passes through unchanged
    assert.equal(km.decryptSecret('legacy-plaintext'), 'legacy-plaintext');
  } finally {
    if (prevPass !== undefined) process.env.DBVAULT_MASTER_PASSPHRASE = prevPass;
    else delete process.env.DBVAULT_MASTER_PASSPHRASE;
  }
});

test('ConfigManager stores database.password encrypted in config.json while returning plaintext in memory', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-cfg-enc-'));
  const cfgFile = path.join(tmpDir, 'config.json');
  const prevCfgPath = process.env.CONFIG_PATH;
  const prevPass = process.env.DBVAULT_MASTER_PASSPHRASE;

  process.env.CONFIG_PATH = cfgFile;
  process.env.DBVAULT_MASTER_PASSPHRASE = 'test-config-passphrase';

  try {
    const configPath = require.resolve('../../src/config/index.ts');
    delete require.cache[configPath];
    const { config } = require('../../src/config/index.ts');

    config.setDatabase({
      type: 'postgresql',
      host: '127.0.0.1',
      port: 5432,
      username: 'postgres',
      password: 'my-prod-password-999',
      database: 'appdb',
    });

    // In memory, password is plaintext
    assert.equal(config.get('database').password, 'my-prod-password-999');

    // On disk, password is encrypted
    const rawJson = JSON.parse(fs.readFileSync(cfgFile, 'utf-8'));
    assert.ok(rawJson.database.password.startsWith('enc:v1:'));
    assert.equal(rawJson.database.password.includes('my-prod-password-999'), false);

    // Reloading from disk decrypts password back to plaintext
    delete require.cache[configPath];
    const { config: reloaded } = require('../../src/config/index.ts');
    assert.equal(reloaded.get('database').password, 'my-prod-password-999');
  } finally {
    if (prevCfgPath !== undefined) process.env.CONFIG_PATH = prevCfgPath;
    else delete process.env.CONFIG_PATH;
    if (prevPass !== undefined) process.env.DBVAULT_MASTER_PASSPHRASE = prevPass;
    else delete process.env.DBVAULT_MASTER_PASSPHRASE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MetadataClient encrypts StorageLocation keys and NotificationConfig smtpPassword before SQLite write', () => {
  const prevPass = process.env.DBVAULT_MASTER_PASSPHRASE;
  process.env.DBVAULT_MASTER_PASSPHRASE = 'test-meta-passphrase';
  try {
    const { MetadataClient } = require('../../src/lib/metadata-client.ts');
    const client = new MetadataClient('http://127.0.0.1:3005');

    const encStorage = client.encryptStorageData({
      name: 's3-prod',
      type: 's3',
      accessKey: 'AKIAEXAMPLEKEY',
      secretKey: 'superSecretS3Key',
    });
    assert.ok(encStorage.accessKey.startsWith('enc:v1:'));
    assert.ok(encStorage.secretKey.startsWith('enc:v1:'));
    assert.equal(encStorage.accessKey.includes('AKIAEXAMPLEKEY'), false);

    const decStorage = client.decryptStorageRow(encStorage);
    assert.equal(decStorage.accessKey, 'AKIAEXAMPLEKEY');
    assert.equal(decStorage.secretKey, 'superSecretS3Key');

    const encNotif = client.encryptNotificationData({
      smtpHost: 'smtp.example.com',
      smtpPassword: 'smtp-app-password',
    });
    assert.ok(encNotif.smtpPassword.startsWith('enc:v1:'));
    assert.equal(encNotif.smtpPassword.includes('smtp-app-password'), false);

    const decNotif = client.decryptNotificationRow(encNotif);
    assert.equal(decNotif.smtpPassword, 'smtp-app-password');
  } finally {
    if (prevPass !== undefined) process.env.DBVAULT_MASTER_PASSPHRASE = prevPass;
    else delete process.env.DBVAULT_MASTER_PASSPHRASE;
  }
});

