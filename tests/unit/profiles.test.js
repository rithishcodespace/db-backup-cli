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

test('ConfigManager manages multiple encrypted named profiles and switches active profile', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-profiles-'));
  const cfgFile = path.join(tmpDir, 'config.json');
  const prevCfgPath = process.env.CONFIG_PATH;
  const prevPass = process.env.DBVAULT_MASTER_PASSPHRASE;

  process.env.CONFIG_PATH = cfgFile;
  process.env.DBVAULT_MASTER_PASSPHRASE = 'test-profiles-passphrase';

  try {
    const configModulePath = require.resolve('../../src/config/index.ts');
    delete require.cache[configModulePath];
    const { config } = require('../../src/config/index.ts');

    config.setDatabase(
      { type: 'postgresql', host: 'pg.internal', port: 5432, username: 'pg', password: 'pg-secret-password', database: 'prod' },
      'prod-pg'
    );
    config.setDatabase(
      { type: 'mysql', host: 'mysql.internal', port: 3306, username: 'my', password: 'mysql-secret-password', database: 'analytics' },
      'analytics-mysql'
    );

    const listed = config.listProfiles();
    assert.equal(listed.activeProfile, 'analytics-mysql');
    assert.deepEqual(Object.keys(listed.profiles).sort(), ['analytics-mysql', 'prod-pg']);
    assert.equal(config.getDatabase('prod-pg').password, 'pg-secret-password');
    assert.equal(config.getDatabase('analytics-mysql').password, 'mysql-secret-password');

    // On disk, both profile passwords are encrypted
    const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf-8'));
    assert.ok(raw.profiles['prod-pg'].password.startsWith('enc:v1:'));
    assert.ok(raw.profiles['analytics-mysql'].password.startsWith('enc:v1:'));

    // Switch active profile
    const switched = config.useProfile('prod-pg');
    assert.equal(switched.database, 'prod');
    assert.equal(config.listProfiles().activeProfile, 'prod-pg');
    assert.equal(config.getDatabase().database, 'prod');

    // Reload from disk and verify decryption
    delete require.cache[configModulePath];
    const { config: reloaded } = require('../../src/config/index.ts');
    assert.equal(reloaded.listProfiles().activeProfile, 'prod-pg');
    assert.equal(reloaded.getDatabase('analytics-mysql').password, 'mysql-secret-password');

    // Remove profile
    assert.equal(reloaded.removeProfile('analytics-mysql'), true);
    assert.equal(reloaded.getDatabase('analytics-mysql'), undefined);
    assert.equal(reloaded.removeProfile('non-existent'), false);
  } finally {
    if (prevCfgPath !== undefined) process.env.CONFIG_PATH = prevCfgPath;
    else delete process.env.CONFIG_PATH;
    if (prevPass !== undefined) process.env.DBVAULT_MASTER_PASSPHRASE = prevPass;
    else delete process.env.DBVAULT_MASTER_PASSPHRASE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

