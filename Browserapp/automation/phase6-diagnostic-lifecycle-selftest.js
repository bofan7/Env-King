'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');
const { lockPath } = require('./isolation');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-diaglife-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  const mockApp = { getPath: (k) => (k === 'userData' ? userDataDir : tmpBase), isPackaged: false };
  const engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
  await engine.init();

  try {
    const profile = (await engine.saveProfile({
      id: 'p6-diag-life',
      name: 'Diag Lifecycle Test',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
    })).profile;

    // 1. Refuse diagnostics while starting / stopping / deleting
    engine.starting.set(profile.id, Promise.resolve());
    await assert.rejects(() => engine.runProfileDiagnostics(profile.id), (err) => err.code === 'PROFILE_BUSY');
    engine.starting.delete(profile.id);

    engine.stopping.set(profile.id, Promise.resolve());
    await assert.rejects(() => engine.runProfileDiagnostics(profile.id), (err) => err.code === 'PROFILE_BUSY');
    engine.stopping.delete(profile.id);

    // 2. Concurrent diagnostic lock on same workspace must reject second concurrent call
    const firstRun = engine.runProfileDiagnostics(profile.id, { useTemporaryDir: true, headless: true, timeoutMs: 20000 });
    await assert.rejects(
      () => engine.runProfileDiagnostics(profile.id, { useTemporaryDir: true, headless: true }),
      (err) => err.code === 'DIAGNOSTIC_IN_PROGRESS',
    );
    const report1 = await firstRun;
    assert.strictEqual(report1.mode, 'real-browser-verified');
    assert.strictEqual(report1.usingTemporaryDir, true);
    assert.strictEqual(engine.diagnosing.has(profile.id), false, 'diagnosing lock cleared after completion');

    // 3. Direct profile directory diagnostic (useTemporaryDir: false) acquires and releases profile lock cleanly
    const reportDirect = await engine.runProfileDiagnostics(profile.id, { useTemporaryDir: false, headless: true, timeoutMs: 20000 });
    assert.strictEqual(reportDirect.usingTemporaryDir, false);
    assert.strictEqual(reportDirect.sourceKind, 'headless-profile-browser');
    assert.strictEqual(fs.existsSync(lockPath(engine.profileRoot(profile.id))), false, 'Diagnostic lock file must not remain after completion');

    // 4. Refuse starting profile while diagnostic is active
    const p2Run = engine.runProfileDiagnostics(profile.id, { useTemporaryDir: true, headless: true, timeoutMs: 20000 });
    await assert.rejects(
      () => engine.start(profile),
      (err) => err.code === 'DIAGNOSTIC_IN_PROGRESS',
    );
    await p2Run;

    // 5. Refuse non-temporary diagnostic when profile is actively running
    process.env.OPENBROWSER_HEADLESS = '1';
    await engine.start(profile);
    await assert.rejects(
      () => engine.runProfileDiagnostics(profile.id, { useTemporaryDir: false }),
      (err) => err.code === 'PROFILE_RUNNING',
    );
    await engine.stop(profile.id);

    console.log('SELFTEST_DIAGNOSTIC_LIFECYCLE PASS');
  } finally {
    delete process.env.OPENBROWSER_HEADLESS;
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_DIAGNOSTIC_LIFECYCLE FAIL:', err);
  process.exit(1);
});
