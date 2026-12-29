'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { BrowserEngine } = require('../engine');
const {
  BrowserKernelManager,
  SOURCE_CHROME_STABLE,
  SOURCE_CFT,
  SOURCE_CHROMIUM,
} = require('../automation/browser-kernel');
const {
  checkProviderUpdateStatus,
  getUpdatePolicyForProvider,
} = require('../browser-providers/browser-update-policy');
const { validateOAuthUrl } = require('../engine/account-manager');
const {
  DiagnosticHistoryStore,
  runRealProfileDiagnosticCapture,
} = require('../diagnostics/permission-audit');
const {
  detectLegacyOpenBrowserData,
  migrateLegacyOpenBrowserData,
  rollbackLegacyMigration,
} = require('../automation/legacy-migration');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p345-'));
  const results = [];
  const record = (id, name, evidenceLevel, detail) => {
    results.push({ id, name, status: 'PASS', evidenceLevel, detail });
    console.log(`[PASS] ${id}: ${name} (${detail})`);
  };

  let engine = null;
  try {
    // -----------------------------------------------------------------------
    // P3-01: Multi-provider strict selection & Wayfern path rejection
    // -----------------------------------------------------------------------
    const km = new BrowserKernelManager(path.join(tmpBase, 'kernels'));
    await km.loadMeta();
    const stableResolved = km.resolveInstalled(SOURCE_CHROME_STABLE);
    assert.ok(stableResolved && fs.existsSync(stableResolved.path), 'Chrome Stable should resolve on host');
    assert.strictEqual(km.resolveInstalled(SOURCE_CFT), null, 'Unconfigured Chrome for Testing must NOT silently fall back to Chrome Stable');
    assert.strictEqual(km.resolveInstalled(SOURCE_CHROMIUM), null, 'Unconfigured Chromium must NOT silently fall back to Chrome Stable');
    const legacyCheck = km.verifyCustomExecutableSync('C:\\OpenBrowser\\kernels\\wayfern\\chrome.exe', { providerId: SOURCE_CHROMIUM });
    assert.strictEqual(legacyCheck.ok, false, 'Legacy Wayfern executable path must be rejected');
    const discovered = await km.discoverAll();
    assert.strictEqual(discovered.providers.length, 3, 'discoverAll returns 3 standard browser providers');
    record('P3-01', 'Multi-provider strict selection & Wayfern rejection', 'provider-integration', `stable=${stableResolved.version}`);

    // -----------------------------------------------------------------------
    // P3-02: Browser update policy & offline-by-default check
    // -----------------------------------------------------------------------
    const stablePolicy = getUpdatePolicyForProvider(SOURCE_CHROME_STABLE);
    assert.strictEqual(stablePolicy.autoDownloadByManager, false);
    assert.strictEqual(stablePolicy.mode, 'os-managed');
    const offlineCft = await checkProviderUpdateStatus(SOURCE_CFT, '130.0.0.0', { onlineCheck: false });
    assert.strictEqual(offlineCft.checkedOnline, false, 'Default update status check must not hit network');
    const onlineCft = await checkProviderUpdateStatus(SOURCE_CFT, '130.0.0.0', {
      onlineCheck: true,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ channels: { Stable: { version: '132.0.6834.83' } } }),
      }),
    });
    assert.strictEqual(onlineCft.checkedOnline, true);
    assert.strictEqual(onlineCft.updateAvailable, true);
    assert.strictEqual(onlineCft.remoteVersion, '132.0.6834.83');
    record('P3-02', 'Browser update policy & offline default', 'unit-contract', `cftUpdateDetected=${onlineCft.remoteVersion}`);

    // -----------------------------------------------------------------------
    // P3-03 / P3-04 / P3-05 / P3-06: Engine Account Binding, OAuth, Extensions, Storage
    // -----------------------------------------------------------------------
    const dataRoot = path.join(tmpBase, 'profiles-root');
    const userDataDir = path.join(tmpBase, 'userdata');
    await fsp.mkdir(dataRoot, { recursive: true });
    await fsp.mkdir(userDataDir, { recursive: true });

    const mockApp = {
      getPath: (name) => (name === 'userData' ? userDataDir : tmpBase),
      isPackaged: false,
    };
    engine = new BrowserEngine(mockApp, {
      profileDataRoot: dataRoot,
    });
    await engine.init();

    // Check profile with unconfigured CFT fails closed
    const pCft = engine.sanitizeProfile({
      id: 'p3-cft',
      name: 'CFT Unconfigured',
      browserEngineId: 'chrome-for-testing',
      networkMode: 'direct',
    });
    assert.throws(() => engine.chooseBrowser(pCft), /chrome-for-testing/, 'Explicit unconfigured CFT profile must fail cleanly');

    // Extension capability warning when Chrome Stable has unpacked extensions assigned
    const extDir = path.join(tmpBase, 'dummy-ext');
    await fsp.mkdir(extDir, { recursive: true });
    await fsp.writeFile(path.join(extDir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'SyntheticTestExt',
      version: '1.0.0',
    }));
    engine.extensions.set('ext-1', { id: 'ext-1', name: 'SyntheticTestExt', path: extDir });
    engine.assignments.set('p3-acc-a', new Set(['ext-1']));

    const events = [];
    engine.listeners.add((evt) => events.push(evt));

    const pAccA = (await engine.saveProfile({
      id: 'p3-acc-a',
      name: 'Account Workspace A',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      accountAlias: 'alice@example.test',
      platform: { type: 'github', username: 'alice@example.test', startUrl: 'about:blank' },
    })).profile;
    const pAccB = (await engine.saveProfile({
      id: 'p3-acc-b',
      name: 'Account Workspace B',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      accountAlias: 'alice@example.test',
      platform: { type: 'github', username: 'alice@example.test', startUrl: 'about:blank' },
    })).profile;

    process.env.OPENBROWSER_HEADLESS = '1';
    const prevHeadless = process.env.OPENBROWSER_HEADLESS;
    await engine.start(pAccA);

    // Warning emitted because Chrome Stable blocks CLI --load-extension
    assert.ok(events.some((e) => e.type === 'extension-capability-warning' && e.id === 'p3-acc-a'), 'Should emit honest extension capability warning for Chrome Stable');
    // Runtime vs LoginStatus separation
    const startedProfile = engine.getProfile('p3-acc-a');
    assert.strictEqual(startedProfile.loginStatus, 'unknown', 'Running browser must NOT automatically mark loginStatus=logged_in');
    assert.ok(startedProfile.lastOpenedAt, 'lastOpenedAt should be populated on launch');

    // Duplicate account concurrent launch guard
    let conflictErr = null;
    try {
      await engine.start(pAccB);
    } catch (err) {
      conflictErr = err;
    }
    assert.ok(conflictErr && conflictErr.code === 'ACCOUNT_CONFLICT_RUNNING', `Expected ACCOUNT_CONFLICT_RUNNING, got ${conflictErr?.code || conflictErr?.message}`);

    // Explicit loginStatus update
    const updatedLogin = await engine.setProfileLoginStatus('p3-acc-a', {
      loginStatus: 'logged_in',
      loginStatusNote: 'Manual verified',
    });
    assert.strictEqual(updatedLogin.loginStatus, 'logged_in');

    // Clone strips cookies, accountAlias, loginStatus, lastOpenedAt
    const cloned = await engine.cloneProfiles({ ids: ['p3-acc-a'] });
    assert.strictEqual(cloned.count, 1);
    assert.strictEqual(cloned.profiles[0].accountAlias, '');
    assert.strictEqual(cloned.profiles[0].loginStatus, 'unknown');
    assert.strictEqual(cloned.profiles[0].cookies, '');
    assert.strictEqual(cloned.profiles[0].lastOpenedAt, null);

    // OAuth validation & log redaction
    assert.throws(() => validateOAuthUrl('javascript:alert(1)'));
    assert.throws(() => validateOAuthUrl('file:///C:/Windows/win.ini'));
    assert.throws(() => validateOAuthUrl('https://user:pass@example.com/auth'));
    const oauthRes = await engine.openOAuthUrlInProfile('p3-acc-a', 'https://auth.example.test/authorize?client_id=abc&code=SUPER_SECRET_CODE&access_token=TOK123');
    assert.ok(!oauthRes.redactedUrl.includes('SUPER_SECRET_CODE'), 'OAuth log URL must redact secret code');
    assert.ok(!oauthRes.redactedUrl.includes('TOK123'), 'OAuth log URL must redact access_token');
    const oauthEvt = events.find((e) => e.type === 'oauth-launch');
    assert.ok(oauthEvt && !oauthEvt.redactedUrl.includes('SUPER_SECRET_CODE'));

    await engine.stop('p3-acc-a');

    // Disk stats & selective clear
    const statsBefore = await engine.getProfileStorageStats('p3-acc-a');
    assert.strictEqual(statsBefore.exists, true);
    assert.ok(statsBefore.totalBytes > 0, 'Profile directory should have non-zero bytes after Chrome launch');
    const clearRes = await engine.clearProfileSiteData('p3-acc-a', 'cookies');
    const afterClear = engine.getProfile('p3-acc-a');
    assert.strictEqual(clearRes.localDataStatus, 'cleared');
    assert.strictEqual(clearRes.serverSessionVerification, 'unknown');
    assert.strictEqual(afterClear.loginStatus, 'unknown', 'Clearing local cookies resets loginStatus to unknown (server session unverified)');

    if (!prevHeadless) delete process.env.OPENBROWSER_HEADLESS;

    record('P3-03..06', 'Account conflict guard, clone sanitization, OAuth redaction, extension warning & disk stats', 'real-browser+engine', `totalBytes=${statsBefore.totalBytes}`);

    // -----------------------------------------------------------------------
    // P4-01 (T23): Real Chrome Headless Read-Only Privacy Diagnostics & Diff
    // -----------------------------------------------------------------------
    const diagProfile = (await engine.saveProfile({
      id: 'p4-diag',
      name: 'Diagnostics Target',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      language: 'en-US',
    })).profile;
    const diagBrowser = engine.chooseBrowser(diagProfile);
    const report1 = await runRealProfileDiagnosticCapture({
      profile: diagProfile,
      profileRoot: engine.profileRoot(diagProfile.id),
      profileDataRoot: engine.getProfileDataRoot(),
      allProfiles: [...engine.profiles.values()],
      browser: diagBrowser,
      allowExternalIpCheck: false,
      headless: true,
      timeoutMs: 20000,
    });
    assert.strictEqual(report1.mode, 'real-browser-verified', `Expected real-browser-verified, got ${report1.mode}`);
    assert.ok(report1.probe?.basic?.userAgent?.includes('Chrome/'), 'Real browser UA must contain Chrome/');
    assert.strictEqual(report1.networkDiag?.externalIp?.tested, false, 'External IP check must stay off by default');
    assert.ok(report1.items.length >= 10, 'Classified findings list must be populated');

    const historyStore = new DiagnosticHistoryStore(userDataDir);
    await historyStore.append(diagProfile.id, report1);
    const report2 = {
      ...report1,
      id: 'diag-synthetic-2',
      items: report1.items.map((it) => it.key === 'language' ? { ...it, value: 'ja-JP / Asia/Tokyo' } : it),
    };
    const diffs = historyStore.diffReports(report1, report2);
    const langDiff = diffs.find((d) => d.key === 'language');
    assert.ok(langDiff && langDiff.changed === true, 'Diagnostic history diff should detect changed fields');
    record('T23', 'Real Chrome read-only Web API diagnostics & history diff', 'real-browser', `ua=${report1.probe.basic.userAgent.slice(0, 64)}`);

    // -----------------------------------------------------------------------
    // P4-02: Legacy OpenBrowser Non-Destructive Migration, Downgrade Guard & Rollback
    // -----------------------------------------------------------------------
    const fakeLegacyRoot = path.join(tmpBase, 'legacy-openbrowser');
    const fakeLegacyProfileDir = path.join(fakeLegacyRoot, 'profiles', 'leg-001');
    await fsp.mkdir(path.join(fakeLegacyProfileDir, 'Default'), { recursive: true });
    await fsp.writeFile(path.join(fakeLegacyRoot, 'profiles-state.json'), JSON.stringify({
      profiles: [
        {
          id: 'leg-001',
          name: 'Legacy Profile One',
          browserExecutablePath: 'C:\\OpenBrowser\\kernels\\wayfern\\chrome.exe',
          note: 'Legacy Note',
          networkMode: 'direct',
        },
      ],
    }));
    await fsp.writeFile(path.join(fakeLegacyProfileDir, 'Last Version'), '165.0.0.0');
    await fsp.writeFile(path.join(fakeLegacyProfileDir, 'Default', 'Bookmarks'), '{"roots":{}}');
    await fsp.writeFile(path.join(fakeLegacyProfileDir, 'Default', 'Cookies'), 'RAW_LEGACY_ENCRYPTED_COOKIES');

    const foundLegacy = await detectLegacyOpenBrowserData({ candidateDirs: [fakeLegacyRoot] });
    assert.strictEqual(foundLegacy.length, 1);
    assert.strictEqual(foundLegacy[0].jsonProfileCount, 1);

    const migManifest = await migrateLegacyOpenBrowserData({
      sourceDataDir: fakeLegacyRoot,
      targetEngine: engine,
      userDataDir,
      targetBrowserMajor: 159,
      copyNonCredentialData: true,
    });
    assert.strictEqual(migManifest.migratedIds.length, 1);
    assert.ok(migManifest.warnings.some((w) => w.includes('Wayfern') || w.includes('受禁定制内核')));
    assert.strictEqual(migManifest.results[0].dataCopyResult.blockedDowngrade, true, 'Must block cross-version downgrade copy');
    const migratedProfile = engine.getProfile('leg-001');
    assert.strictEqual(migratedProfile.browserEngineId, 'chrome-stable');
    assert.strictEqual(migratedProfile.browserExecutablePath, null);
    assert.strictEqual(fs.existsSync(path.join(fakeLegacyProfileDir, 'Default', 'Cookies')), true, 'Legacy original directory must remain untouched');

    await rollbackLegacyMigration(migManifest.migrationId, { targetEngine: engine, userDataDir });
    assert.strictEqual(Boolean(engine.getProfile('leg-001')), false, 'Rollback must remove migrated profile from Env King');
    assert.strictEqual(fs.existsSync(path.join(fakeLegacyProfileDir, 'Default', 'Bookmarks')), true, 'Rollback must NEVER delete original legacy files');
    record('P4-02', 'Legacy migration non-destructive downgrade guard & rollback', 'integration', `migrationId=${migManifest.migrationId}`);

    // -----------------------------------------------------------------------
    // P5-01: UI CSP, Dark Theme Default, Remote Font Removal & Syntax Verification
    // -----------------------------------------------------------------------
    const indexHtml = await fsp.readFile(path.join(__dirname, '..', 'index.html'), 'utf8');
    const stylesCss = await fsp.readFile(path.join(__dirname, '..', 'styles.css'), 'utf8');
    assert.ok(indexHtml.includes('http-equiv="Content-Security-Policy"'), 'Strict CSP meta tag must exist in index.html');
    assert.ok(!indexHtml.includes("'unsafe-eval'"), 'CSP must not allow unsafe-eval');
    assert.ok(indexHtml.includes("script-src 'self'"), 'CSP must restrict script-src to self');
    assert.ok(!stylesCss.includes('fonts.googleapis.com'), 'Remote Google Fonts @import must be removed from styles.css');
    assert.ok(indexHtml.includes('data-color-mode="dark"'), 'Dark theme must be default on cold HTML load');
    assert.ok(indexHtml.includes('id="view-accounts"') && indexHtml.includes('id="view-kernels"') && indexHtml.includes('id="view-diagnostics"'), 'Accounts, Kernels, Diagnostics views must exist');
    assert.ok(indexHtml.includes('id="legacy-migration-card"'), 'Legacy migration UI card must exist in Settings view');

    // Parse all renderer UI scripts cleanly via vm.Script
    for (const rel of ['ui/ui-accounts.js', 'ui/ui-diagnostics.js', 'ui/ui-kernel.js', 'renderer.js']) {
      const code = await fsp.readFile(path.join(__dirname, '..', rel), 'utf8');
      new vm.Script(code, { filename: rel });
    }
    record('P5-01', 'CSP hardening, offline CSS fonts, dark UI default & syntax checks', 'static+syntax', 'all 4 UI scripts parsed cleanly');

    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    engine = null;
    console.log('\nPhase 3/4/5 Selftest Summary: ALL CHECKS PASSED (' + results.length + ' groups)');
  } finally {
    if (engine) {
      await engine.stopAll().catch(() => {});
      engine.sqliteStore?.close?.();
    }
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
