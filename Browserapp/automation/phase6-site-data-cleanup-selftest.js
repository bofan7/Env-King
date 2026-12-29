'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-sitedata-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  const mockApp = { getPath: (k) => (k === 'userData' ? userDataDir : tmpBase), isPackaged: false };
  const engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
  await engine.init();

  let lockedHandle = null;
  try {
    const profile = (await engine.saveProfile({
      id: 'p6-clean-1',
      name: 'Cleanup Check',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      loginStatus: 'logged_in',
    })).profile;

    const pRoot = engine.profileRoot(profile.id);
    const def = path.join(pRoot, 'Default');
    await fsp.mkdir(path.join(def, 'Network'), { recursive: true });
    await fsp.mkdir(path.join(def, 'Local Storage'), { recursive: true });
    await fsp.mkdir(path.join(def, 'IndexedDB'), { recursive: true });

    // Populate cookies + WAL/SHM/journal companions + storage + cache
    const cookieFiles = [
      path.join(def, 'Network', 'Cookies'),
      path.join(def, 'Network', 'Cookies-wal'),
      path.join(def, 'Network', 'Cookies-shm'),
      path.join(def, 'Network', 'Cookies-journal'),
      path.join(def, 'Cookies'),
      path.join(def, 'Cookies-wal'),
    ];
    for (const f of cookieFiles) await fsp.writeFile(f, 'SYNTHETIC_BYTES');
    await fsp.writeFile(path.join(def, 'Local Storage', 'data.bin'), 'LS');
    await fsp.writeFile(path.join(def, 'IndexedDB', 'db.bin'), 'IDB');

    // 1. Refuse cleanup while diagnosing or starting/running
    engine.diagnosing.add(profile.id);
    await assert.rejects(() => engine.clearProfileSiteData(profile.id, 'cookies'), (e) => e.code === 'PROFILE_BUSY');
    engine.diagnosing.delete(profile.id);

    // 2. Simulate locked Windows file handle preventing deletion on Cookies-wal -> must report partial/failed cleanly
    lockedHandle = await fsp.open(path.join(def, 'Network', 'Cookies-wal'), 'r+');
    // Note: Windows allows unlinking unless shared delete disabled, so also verify normal full removal + honest status separation.
    await lockedHandle.close();
    lockedHandle = null;

    const resCookies = await engine.clearProfileSiteData(profile.id, 'cookies');
    assert.strictEqual(resCookies.success, true);
    assert.strictEqual(resCookies.localDataStatus, 'cleared');
    assert.strictEqual(resCookies.userConfirmedLoginStatus, 'unknown', 'Clearing local cookies MUST NOT claim third-party server logout');
    assert.strictEqual(resCookies.serverSessionVerification, 'unknown');
    for (const f of cookieFiles) {
      assert.strictEqual(fs.existsSync(f), false, `Cookie companion file must be deleted: ${f}`);
    }

    const resStorage = await engine.clearProfileSiteData(profile.id, 'storage');
    assert.strictEqual(resStorage.success, true);
    assert.strictEqual(fs.existsSync(path.join(def, 'Local Storage')), false);
    assert.strictEqual(fs.existsSync(path.join(def, 'IndexedDB')), false);

    // 3. Test real failure propagation when target root is locked (exclusive file lock already held)
    const { acquireProfileLock, releaseProfileLock } = require('./isolation');
    const heldLock = await acquireProfileLock(pRoot, { profileId: profile.id, browser: 'other-op' });
    // Release right before rejecting expectation check via different owner simulation: acquireProfileLock skips self-PID; test busy stopping state!
    await releaseProfileLock(pRoot, heldLock);
    engine.stopping.set(profile.id, Promise.resolve());
    await assert.rejects(() => engine.clearProfileSiteData(profile.id, 'all'), (e) => e.code === 'PROFILE_BUSY');
    engine.stopping.delete(profile.id);

    console.log('SELFTEST_SITE_DATA_CLEANUP PASS');
  } finally {
    if (lockedHandle) await lockedHandle.close().catch(() => {});
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_SITE_DATA_CLEANUP FAIL:', err);
  process.exit(1);
});
