'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');
const {
  migrateLegacyOpenBrowserData,
  listLegacyMigrations,
  recoverIncompleteMigrations,
} = require('./legacy-migration');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-migrec-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  const legacyRoot = path.join(tmpBase, 'legacy-openbrowser');
  const legProfDir = path.join(legacyRoot, 'profiles', 'leg-rec-01');

  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(path.join(legProfDir, 'Default'), { recursive: true });
  await fsp.writeFile(path.join(legacyRoot, 'profiles-state.json'), JSON.stringify({
    profiles: [{ id: 'leg-rec-01', name: 'Interrupted Env', networkMode: 'direct' }],
  }));
  await fsp.writeFile(path.join(legProfDir, 'Default', 'Bookmarks'), JSON.stringify({ roots: {} }));
  await fsp.writeFile(path.join(legProfDir, 'Last Version'), '159.0.0.0');

  const mockApp = { getPath: (k) => (k === 'userData' ? userDataDir : tmpBase), isPackaged: false };
  const engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
  await engine.init();

  try {
    // 1. Interrupt right after 'prepared'
    let id1 = null;
    try {
      await migrateLegacyOpenBrowserData({
        sourceDataDir: legacyRoot,
        targetEngine: engine,
        userDataDir,
        targetBrowserMajor: 159,
        simulateInterruptAfterPhase: 'prepared',
      });
    } catch (e) {
      id1 = e.migrationId;
    }
    assert.ok(id1, 'Manifest must already exist on disk before mutation');

    // 2. Interrupt during 'copying' (after directory copied, before DB save completes)
    let id2 = null;
    try {
      await migrateLegacyOpenBrowserData({
        sourceDataDir: legacyRoot,
        targetEngine: engine,
        userDataDir,
        targetBrowserMajor: 159,
        simulateInterruptAfterPhase: 'copying',
      });
    } catch (e) {
      id2 = e.migrationId;
    }
    assert.ok(id2);
    assert.strictEqual(fs.existsSync(engine.profileRoot('leg-rec-01')), true, 'Copied dir remains until recovery');

    const beforeRec = await listLegacyMigrations(userDataDir);
    assert.strictEqual(beforeRec.length, 2);
    assert.ok(beforeRec.every((m) => ['prepared', 'failed', 'partial'].includes(m.phase)));

    // 3. Recover incomplete migrations cleanly
    const recovered = await recoverIncompleteMigrations({ targetEngine: engine, userDataDir });
    assert.strictEqual(recovered.length, 2);
    assert.ok(recovered.every((r) => r.outcome === 'rolled_back'));
    assert.strictEqual(fs.existsSync(engine.profileRoot('leg-rec-01')), false, 'Interrupted directory cleaned cleanly via recovery');
    assert.strictEqual(fs.existsSync(path.join(legProfDir, 'Default', 'Bookmarks')), true, 'Original legacy source remains untouched');

    console.log('SELFTEST_MIGRATION_RECOVERY PASS');
  } finally {
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_MIGRATION_RECOVERY FAIL:', err);
  process.exit(1);
});
