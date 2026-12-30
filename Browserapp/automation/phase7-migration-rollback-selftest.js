'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { BrowserEngine } = require('../engine');
const {
  detectLegacyOpenBrowserData,
  migrateLegacyOpenBrowserData,
  previewRollbackLegacyMigration,
  rollbackLegacyMigration,
  recoverIncompleteMigrations,
} = require('./legacy-migration');

async function run() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p7-mig-'));
  const origApp = {
    getPath: (name) => (name === 'userData' ? path.join(tmpRoot, 'userdata') : tmpRoot),
  };

  try {
    // 1. P0-1a: Retrying rollback after partial EBUSY deletion MUST NOT wipe previous complete backup
    {
      const engineDir = path.join(tmpRoot, 'case1-userdata');
      const dataRoot = path.join(tmpRoot, 'case1-profiles');
      await fsp.mkdir(engineDir, { recursive: true });
      const engine = new BrowserEngine({ getPath: () => engineDir }, { profileDataRoot: dataRoot });
      await engine.init();

      const legacyDir = path.join(tmpRoot, 'case1-legacy');
      const legacyProfDir = path.join(legacyDir, 'profiles', 'leg-01');
      await fsp.mkdir(path.join(legacyProfDir, 'Default'), { recursive: true });
      await fsp.writeFile(
        path.join(legacyProfDir, 'Default', 'Bookmarks'),
        JSON.stringify({ version: 1, roots: { bookmark_bar: { type: 'folder', name: 'Bar', children: [{ type: 'url', name: 'Docs', url: 'https://example.org/docs' }] } } }),
      );

      const mig = await migrateLegacyOpenBrowserData({
        sourceProfiles: [{ id: 'leg-01', name: 'Legacy 1', startUrl: 'https://example.org' }],
        sourceDataDir: legacyDir,
        targetEngine: engine,
        userDataDir: engineDir,
        copyNonCredentialData: true,
      });
      assert.strictEqual(mig.migratedIds.includes('leg-01'), true);

      // Add a post-migration user file inside the migrated profile directory
      const liveDir = engine.profileRoot('leg-01');
      const postFile = path.join(liveDir, 'user-notes.txt');
      await fsp.writeFile(postFile, 'important-post-migration-note-v1', 'utf8');

      // Simulate first rollback failure where liveDir loses postFile during partial delete then throws EBUSY
      const origRm = fsp.rm;
      let firstRun = true;
      fsp.rm = async (target, opts) => {
        if (firstRun && path.resolve(String(target)) === path.resolve(liveDir)) {
          await origRm.call(fsp, postFile, { force: true }).catch(() => {});
          throw Object.assign(new Error('Simulated EBUSY on liveDir removal'), { code: 'EBUSY' });
        }
        return origRm.call(fsp, target, opts);
      };
      try {
        await assert.rejects(
          () => rollbackLegacyMigration(mig.migrationId, { targetEngine: engine, userDataDir: engineDir, preferCopyStage: true }),
          /EBUSY|ROLLBACK_PARTIAL_FAILURE/i,
        );
      } finally {
        firstRun = false;
        fsp.rm = origRm;
      }

      // Retry rollback: MUST NOT erase the complete recoverable backup from prior attempt!
      const resRetry = await rollbackLegacyMigration(mig.migrationId, {
        targetEngine: engine,
        userDataDir: engineDir,
        preferCopyStage: true,
      });
      assert.strictEqual(resRetry.success, true);
      const stagedEntry = (resRetry.stagedDirs || []).find((d) => d.profileId === 'leg-01');
      assert.ok(stagedEntry && fs.existsSync(stagedEntry.trashDir), 'Staged trash directory must exist');
      const preservedNotes = fs.existsSync(path.join(stagedEntry.trashDir, 'user-notes.txt'))
        ? fs.readFileSync(path.join(stagedEntry.trashDir, 'user-notes.txt'), 'utf8')
        : null;
      assert.strictEqual(preservedNotes, 'important-post-migration-note-v1', 'Retry rollback must preserve complete backup from prior attempt');
      engine.sqliteStore?.close?.();
    }

    // 2. P0-1b: Crash after DB saveProfile BEFORE manifest update must still be cleanly rolled back on recovery
    {
      const engineDir = path.join(tmpRoot, 'case2-userdata');
      const dataRoot = path.join(tmpRoot, 'case2-profiles');
      await fsp.mkdir(engineDir, { recursive: true });
      const engine = new BrowserEngine({ getPath: () => engineDir }, { profileDataRoot: dataRoot });
      await engine.init();

      const legacyDir = path.join(tmpRoot, 'case2-legacy');
      await fsp.mkdir(legacyDir, { recursive: true });
      await fsp.writeFile(
        path.join(legacyDir, 'openbrowser-engine.json'),
        JSON.stringify({ profiles: [{ id: 'leg-crash', name: 'Crash Profile' }] }),
      );

      await assert.rejects(
        () => migrateLegacyOpenBrowserData({
          sourceDataDir: legacyDir,
          targetEngine: engine,
          userDataDir: engineDir,
          copyNonCredentialData: false,
          simulateInterruptAfterPhase: 'db-commit-before-manifest',
        }),
        /MIGRATION_INTERRUPTED|Simulated interruption|Simulated crash/i,
      );

      const recovery = await recoverIncompleteMigrations({ userDataDir: engineDir, targetEngine: engine });
      assert.ok(recovery.some((r) => r.outcome === 'rolled_back'), 'Incomplete migration must be recovered');
      assert.strictEqual(Boolean(engine.getProfile('leg-crash')), false, 'Orphaned DB record committed before crash must be rolled back');
      engine.sqliteStore?.close?.();
    }

    // 3. P0-1c: Profile ID reuse protection (rollback MUST NOT delete a newly created unrelated profile with same ID)
    {
      const engineDir = path.join(tmpRoot, 'case3-userdata');
      const dataRoot = path.join(tmpRoot, 'case3-profiles');
      await fsp.mkdir(engineDir, { recursive: true });
      const engine = new BrowserEngine({ getPath: () => engineDir }, { profileDataRoot: dataRoot });
      await engine.init();

      const mig = await migrateLegacyOpenBrowserData({
        sourceProfiles: [{ id: 'reuse-id', name: 'Old Migrated' }],
        targetEngine: engine,
        userDataDir: engineDir,
        copyNonCredentialData: false,
      });
      // User deletes the migrated profile manually and creates a brand-new profile reusing 'reuse-id'
      await engine.deleteProfiles(['reuse-id'], true);
      await engine.saveProfile({ id: 'reuse-id', name: 'Brand New User Profile', browserEngineId: 'chrome-stable' });

      await assert.rejects(
        () => rollbackLegacyMigration(mig.migrationId, { targetEngine: engine, userDataDir: engineDir }),
        /OWNERSHIP|OWNED_BY_OTHER|ROLLBACK_OWNERSHIP_BLOCKED|回滚被安全策略阻断|other=true/i,
      );
      assert.strictEqual(engine.getProfile('reuse-id')?.name, 'Brand New User Profile', 'Newly created profile reusing same ID must survive');
      engine.sqliteStore?.close?.();
    }

    // 4. P0-2: Authentic v1.0.32 SQLite DB (openbrowser-data.db + WAL) & zero-profile rejection & read-only guarantee
    {
      const engineDir = path.join(tmpRoot, 'case4-userdata');
      const dataRoot = path.join(tmpRoot, 'case4-profiles');
      await fsp.mkdir(engineDir, { recursive: true });
      const engine = new BrowserEngine({ getPath: () => engineDir }, { profileDataRoot: dataRoot });
      await engine.init();

      const legacyDir = path.join(tmpRoot, 'case4-legacy');
      const v2Root = path.join(legacyDir, 'browser-profiles-v2', 'sq-01', 'Default');
      await fsp.mkdir(v2Root, { recursive: true });
      await fsp.writeFile(path.join(v2Root, 'Preferences'), JSON.stringify({ profile: { name: 'SQLite User' }, intl: { accept_languages: 'zh-CN' } }));

      const dbPath = path.join(legacyDir, 'openbrowser-data.db');
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec('PRAGMA journal_mode = WAL;');
      legacyDb.exec(`
        CREATE TABLE profiles (id TEXT PRIMARY KEY, number INTEGER, name TEXT NOT NULL, title TEXT, tag TEXT, proxy_text TEXT, group_id TEXT, trashed INTEGER DEFAULT 0, trashed_at TEXT, created_at TEXT, updated_at TEXT, data TEXT NOT NULL);
        CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT, note TEXT, sort INTEGER DEFAULT 0, created_at TEXT, data TEXT NOT NULL);
      `);
      // Insert data and keep legacyDb open during detection/migration OR measure after close
      legacyDb.prepare('INSERT INTO profiles (id, number, name, title, tag, proxy_text, group_id, trashed, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)')
        .run('sq-01', 1, 'Upstream Env 1', 'Title 1', 'vip', 'http://127.0.0.1:8080', 'grp-1', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'enc:v1:secret-must-not-decrypt');
      // Also insert a second row still inside the WAL before closing
      legacyDb.prepare('INSERT INTO profiles (id, number, name, title, tag, proxy_text, group_id, trashed, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)')
        .run('sq-02', 2, 'Upstream WAL Env 2', 'Title 2', 'wal', 'direct', 'grp-1', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'enc:v1:secret-must-not-decrypt-2');
      const beforeDbStat = fs.statSync(dbPath);

      const detected = await detectLegacyOpenBrowserData({ candidateDirs: [legacyDir] });
      assert.strictEqual(detected.length, 1);
      assert.strictEqual(detected[0].hasSqliteDb, true, 'Must detect openbrowser-data.db');
      assert.strictEqual(detected[0].profileDirRoot, path.join(legacyDir, 'browser-profiles-v2'), 'Must detect browser-profiles-v2');
      assert.strictEqual(detected[0].sqliteProfileCount, 2, 'Must read all profiles including uncheckpointed WAL rows');

      const migRes = await migrateLegacyOpenBrowserData({
        sourceDataDir: legacyDir,
        targetEngine: engine,
        userDataDir: engineDir,
        copyNonCredentialData: true,
      });
      assert.strictEqual(migRes.migratedIds.includes('sq-01'), true, 'Must import profile from openbrowser-data.db');
      assert.strictEqual(migRes.migratedIds.includes('sq-02'), true, 'Must import uncheckpointed WAL row sq-02');
      const imported = engine.getProfile('sq-01');
      assert.strictEqual(imported.name, 'Upstream Env 1');
      assert.strictEqual(imported.loginStatus, 'unknown');
      assert.strictEqual(fs.existsSync(path.join(engine.profileRoot('sq-01'), 'Default', 'Preferences')), true);

      // Source DB must remain untouched by detection & migration (check BEFORE closing legacyDb!)
      const afterDbStat = fs.statSync(dbPath);
      assert.strictEqual(afterDbStat.size, beforeDbStat.size, 'Source legacy DB must remain untouched');
      legacyDb.close();

      // Zero valid profiles / unrecognized format must NOT report completed success
      const emptyDir = path.join(tmpRoot, 'case4-empty');
      await fsp.mkdir(emptyDir, { recursive: true });
      await fsp.writeFile(path.join(emptyDir, 'unknown.json'), '{"hello":1}');
      await assert.rejects(
        () => migrateLegacyOpenBrowserData({ sourceDataDir: emptyDir, targetEngine: engine, userDataDir: engineDir }),
        /未识别的旧版目录格式|UNRECOGNIZED_LEGACY_FORMAT/i,
      );
      const zeroJsonDir = path.join(tmpRoot, 'case4-zero-json');
      await fsp.mkdir(zeroJsonDir, { recursive: true });
      await fsp.writeFile(path.join(zeroJsonDir, 'openbrowser-engine.json'), JSON.stringify({ profiles: [] }));
      await assert.rejects(
        () => migrateLegacyOpenBrowserData({ sourceDataDir: zeroJsonDir, targetEngine: engine, userDataDir: engineDir }),
        /未发现|有效环境|NO_VALID_LEGACY_PROFILES/i,
      );

      // (afterDbStat already verified before legacyDb.close())
      engine.sqliteStore?.close?.();
    }

    // 5. P0-1d: UI rollback must require explicit confirmation modal before executing migrationRollback
    {
      const uiDiagSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'ui-diagnostics.js'), 'utf8');
      const rbSlice = uiDiagSrc.slice(uiDiagSrc.indexOf('migrationPreviewRollback'));
      const confirmPos = rbSlice.search(/confirmAction\s*\(|confirmFn\s*\(/);
      const cancelGuardPos = rbSlice.indexOf('if (!confirmed)');
      const execPos = rbSlice.indexOf('migrationRollback(');
      assert.ok(
        confirmPos >= 0 && cancelGuardPos > confirmPos && execPos > cancelGuardPos,
        'Rollback UI must present an explicit confirmation prompt with scope/risks and wait for user approval before executing migrationRollback',
      );
    }

    console.log(JSON.stringify({ ok: true, suite: 'phase7-migration-rollback-selftest', checks: 5 }));
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('PHASE7_MIGRATION_SELFTEST_FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
