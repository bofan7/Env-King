'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');
const {
  MIGRATION_MARKER_NAME,
  detectLegacyOpenBrowserData,
  migrateLegacyOpenBrowserData,
  previewRollbackLegacyMigration,
  rollbackLegacyMigration,
} = require('./legacy-migration');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-mig-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  const legacyRoot = path.join(tmpBase, 'legacy-openbrowser');
  const legProfDir = path.join(legacyRoot, 'profiles', 'leg-safe-01');

  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(path.join(legProfDir, 'Default'), { recursive: true });

  await fsp.writeFile(path.join(legacyRoot, 'profiles-state.json'), JSON.stringify({
    profiles: [
      {
        id: 'leg-safe-01',
        name: 'Safe Migrated Env',
        browserExecutablePath: 'C:\\OpenBrowser\\kernels\\wayfern\\chrome.exe',
        startUrl: 'https://portal.example.test',
        networkMode: 'direct',
      },
    ],
  }));
  await fsp.writeFile(path.join(legProfDir, 'Last Version'), '158.0.0.0');
  await fsp.writeFile(path.join(legProfDir, 'Default', 'Bookmarks'), JSON.stringify({
    roots: {
      bookmark_bar: {
        type: 'folder',
        name: 'Bar',
        children: [
          { type: 'url', name: 'Safe', url: 'https://good.example.test' },
          { type: 'url', name: 'XSS', url: 'javascript:alert(1)' },
        ],
      },
    },
  }));
  await fsp.writeFile(path.join(legProfDir, 'Default', 'Preferences'), JSON.stringify({
    profile: { name: 'Safe User' },
    bookmark_bar: { show_on_all_tabs: true },
    intl: { accept_languages: 'en-US,zh-CN' },
    extensions: { settings: { malicious_ext: { path: 'C:\\evil' } } },
    content_settings: { exceptions: { geolocation: { '*': { setting: 1 } } } },
    signin: { allowed: true },
  }));
  await fsp.writeFile(path.join(legProfDir, 'Default', 'Cookies'), 'LEGACY_SECRET_COOKIE_BYTES');

  const mockApp = { getPath: (k) => (k === 'userData' ? userDataDir : tmpBase), isPackaged: false };
  const engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
  await engine.init();

  try {
    // 1. Invalid / traversal migrationId rejected cleanly
    await assert.rejects(() => rollbackLegacyMigration('../outside', { targetEngine: engine, userDataDir }), /Invalid migrationId/);
    await assert.rejects(() => rollbackLegacyMigration('mig-doesnotexist-1234abcd', { targetEngine: engine, userDataDir }), /not found/);

    // 2. Execute whitelisted migration
    const detected = await detectLegacyOpenBrowserData({ candidateDirs: [legacyRoot] });
    assert.strictEqual(detected.length, 1);

    const manifest = await migrateLegacyOpenBrowserData({
      sourceDataDir: legacyRoot,
      targetEngine: engine,
      userDataDir,
      targetBrowserMajor: 159,
      copyNonCredentialData: true,
    });
    assert.strictEqual(manifest.phase, 'completed');

    // Verify P1-3: Preferences stripped dangerous extensions/content_settings/signin; Bookmarks stripped javascript:
    const dstDir = engine.profileRoot('leg-safe-01');
    const dstPrefs = JSON.parse(await fsp.readFile(path.join(dstDir, 'Default', 'Preferences'), 'utf8'));
    assert.strictEqual(dstPrefs.profile?.name, 'Safe User');
    assert.strictEqual(dstPrefs.extensions, undefined, 'Extensions must NOT be migrated from legacy Preferences');
    assert.strictEqual(dstPrefs.content_settings, undefined, 'Content settings must NOT be migrated from legacy Preferences');
    assert.strictEqual(dstPrefs.signin, undefined, 'Signin config must NOT be migrated');
    const dstBookmarks = JSON.parse(await fsp.readFile(path.join(dstDir, 'Default', 'Bookmarks'), 'utf8'));
    assert.strictEqual(dstBookmarks.roots.bookmark_bar.children.length, 1);
    assert.strictEqual(dstBookmarks.roots.bookmark_bar.children[0].url, 'https://good.example.test');
    assert.strictEqual(fs.existsSync(path.join(dstDir, 'Default', 'Cookies')), false, 'Legacy Cookies file must never be copied');

    // 3. Simulate post-migration user file created inside workspace
    const userNoteFile = path.join(dstDir, 'Default', 'user-created-post-migration.txt');
    await fsp.writeFile(userNoteFile, 'important user artifact');
    const preview = await previewRollbackLegacyMigration(manifest.migrationId, { targetEngine: engine, userDataDir });
    assert.strictEqual(preview.affectedProfiles[0].newUserFilesCount, 1);
    assert.ok(preview.warnings.length >= 1);

    // 4. Simulate partial deletion failure (EBUSY) -> rollback must fail loudly and NEVER set rolledBack=true
    await assert.rejects(
      () => rollbackLegacyMigration(manifest.migrationId, { targetEngine: engine, userDataDir, simulateDeleteFailureProfileId: 'leg-safe-01' }),
      /Simulated EBUSY/,
    );
    const failedManifest = JSON.parse(await fsp.readFile(path.join(userDataDir, 'migrations', `${manifest.migrationId}.json`), 'utf8'));
    assert.strictEqual(failedManifest.rolledBack, false, 'Partial/failed rollback must NEVER set rolledBack=true');
    assert.ok(['partial', 'failed'].includes(failedManifest.phase));

    // 5. Tamper ownership check: removing marker blocks rollback cleanly
    const markerPath = path.join(dstDir, MIGRATION_MARKER_NAME);
    const savedMarker = await fsp.readFile(markerPath, 'utf8');
    await fsp.rm(markerPath);
    await assert.rejects(
      () => rollbackLegacyMigration(manifest.migrationId, { targetEngine: engine, userDataDir }),
      /回滚被安全策略阻断/,
    );
    await fsp.writeFile(markerPath, savedMarker, 'utf8');

    // 6. Real rollback succeeds, preserves post-migration user data in recoverable trash, leaves legacy dir untouched
    const rbRes = await rollbackLegacyMigration(manifest.migrationId, { targetEngine: engine, userDataDir });
    assert.strictEqual(rbRes.success, true);
    assert.strictEqual(fs.existsSync(dstDir), false);
    assert.strictEqual(Boolean(engine.getProfile('leg-safe-01')), false);
    assert.ok(fs.existsSync(path.join(rbRes.recoverableTrashRoot, 'leg-safe-01', 'Default', 'user-created-post-migration.txt')), 'Post-migration user file must be preserved in recoverable trash');
    assert.strictEqual(fs.existsSync(path.join(legProfDir, 'Default', 'Cookies')), true, 'Original legacy directory must stay untouched');

    // 7. Repeat rollback is safely idempotent
    const rb2 = await rollbackLegacyMigration(manifest.migrationId, { targetEngine: engine, userDataDir });
    assert.strictEqual(rb2.alreadyRolledBack, true);

    // 8. Corrupt manifest is rejected
    const badManifestId = 'mig-bad1-abcdef12';
    await fsp.writeFile(path.join(userDataDir, 'migrations', `${badManifestId}.json`), '{"corrupt":true}');
    await assert.rejects(() => rollbackLegacyMigration(badManifestId, { targetEngine: engine, userDataDir }), /Unsupported or corrupt migration manifest/);

    console.log('SELFTEST_MIGRATION_SAFETY PASS');
  } finally {
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_MIGRATION_SAFETY FAIL:', err);
  process.exit(1);
});
