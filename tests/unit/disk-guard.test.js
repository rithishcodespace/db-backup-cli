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

const {
  getAvailableDiskBytes,
  assertDiskSpace,
  InsufficientDiskSpaceError,
  PartialArtifactTracker,
} = require('../../src/utils/disk-guard.ts');

test('assertDiskSpace passes for small requirement and throws InsufficientDiskSpaceError when exceeded', () => {
  const tmpDir = os.tmpdir();
  const available = getAvailableDiskBytes(tmpDir);
  assert.ok(typeof available === 'number' && available > 0);

  // Small requirement passes
  assert.doesNotThrow(() => assertDiskSpace(tmpDir, 1024, 'unit-test'));

  // Requirement larger than available space throws ENOSPC_PREFLIGHT
  assert.throws(
    () => assertDiskSpace(tmpDir, available + 1024 * 1024 * 1024, 'large restore'),
    (err) => {
      assert.ok(err instanceof InsufficientDiskSpaceError);
      assert.equal(err.code, 'ENOSPC_PREFLIGHT');
      assert.match(err.message, /Insufficient disk space for large restore/);
      return true;
    }
  );
});

test('PartialArtifactTracker removes uncommitted files, runs abort hooks, and keeps committed files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbvault-tracker-'));
  const partialFile = path.join(tmpDir, 'partial.enc');
  const committedFile = path.join(tmpDir, 'complete.enc');
  fs.writeFileSync(partialFile, 'incomplete');
  fs.writeFileSync(committedFile, 'complete');

  let aborted = false;
  const tracker = new PartialArtifactTracker();
  tracker.attachSignalHandlers(() => {});
  tracker.trackFile(partialFile);
  tracker.trackFile(committedFile);
  tracker.commitFile(committedFile);
  tracker.trackAbort(async () => {
    aborted = true;
  });

  try {
    await tracker.cleanup();
    assert.equal(aborted, true);
    assert.equal(fs.existsSync(partialFile), false);
    assert.equal(fs.existsSync(committedFile), true);
  } finally {
    tracker.detachSignalHandlers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

