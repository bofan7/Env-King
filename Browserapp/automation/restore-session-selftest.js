'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');

async function waitFor(predicate, timeoutMs = 12000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-restore-session-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  let hits = [];
  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '/');
    if (reqUrl === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    hits.push(reqUrl);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(`<!doctype html><html><head><title>Restore Test ${reqUrl}</title></head><body><h1>${reqUrl}</h1><script>fetch('/beacon?page=' + encodeURIComponent(location.pathname)).catch(() => {});</script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const urlOne = `http://127.0.0.1:${port}/page-one`;
  const urlTwo = `http://127.0.0.1:${port}/page-two`;
  const urlDecoy = `http://127.0.0.1:${port}/should-not-open-while-restoring`;
  const urlFixed = `http://127.0.0.1:${port}/fixed-home`;

  let engine = null;
  const mockApp = {
    getPath: (key) => (key === 'userData' ? userDataDir : tmpBase),
    isPackaged: false,
  };

  try {
    engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
    await engine.init();

    // 1. Standard mode: initial launch with two tabs, stop cleanly, relaunch & auto-restore both tabs
    const stdProfile = (await engine.saveProfile({
      id: 'restore-std-1',
      name: 'Restore Standard Tabs',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      browserControlMode: 'standard',
      startUrl: urlOne,
      platform: { type: 'other', startUrl: urlOne },
      advanced: {
        restoreSession: true,
        tabMode: 'restore',
        blockRestoreDialog: false,
        startUrls: `${urlOne}\n${urlTwo}`,
      },
    })).profile;

    hits = [];
    await engine.start(stdProfile);
    const hitBothFirst = await waitFor(
      () => hits.includes('/page-one') && hits.includes('/page-two'),
      15000
    );
    assert.ok(hitBothFirst, `Initial launch should open both URLs, got hits=${JSON.stringify(hits)}`);

    // Give Chrome a moment to commit the multi-tab session to Default/Sessions before WM_CLOSE
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await engine.stop(stdProfile.id);

    const stdRoot = engine.profileRoot(stdProfile.id);
    const hasSaved = await engine.hasSavedBrowserSession(stdRoot);
    assert.strictEqual(hasSaved, true, 'Stopped Chrome workspace should persist session files in Default/Sessions');

    const prefsRaw = JSON.parse(await fsp.readFile(path.join(stdRoot, 'Default', 'Preferences'), 'utf8'));
    assert.strictEqual(
      prefsRaw?.session?.restore_on_startup,
      1,
      'restore_on_startup=1 must be written even when blockRestoreDialog is false'
    );

    // Mutate fixed startUrl to decoy while keeping restoreSession=true to ensure restored tabs win
    const mutatedStd = (await engine.saveProfile({
      ...engine.getProfile(stdProfile.id),
      startUrl: urlDecoy,
      platform: { type: 'other', startUrl: urlDecoy },
      advanced: {
        ...engine.getProfile(stdProfile.id).advanced,
        startUrls: urlDecoy,
        restoreSession: true,
        tabMode: 'restore',
      },
    })).profile;

    hits = [];
    await engine.start(mutatedStd);
    const hitBothRestored = await waitFor(
      () => hits.includes('/page-one') && hits.includes('/page-two'),
      15000
    );
    assert.ok(hitBothRestored, `Second launch in restore mode must automatically reopen BOTH previous pages, got hits=${JSON.stringify(hits)}`);
    assert.ok(!hits.includes('/should-not-open-while-restoring'), `Decoy fixed startUrl must NOT open when restoring saved session, got hits=${JSON.stringify(hits)}`);

    await new Promise((resolve) => setTimeout(resolve, 1000));
    await engine.stop(stdProfile.id);

    // 2. Batch patch back to fixed mode clears previous tabs and opens only fixed URL
    await engine.batchPatchProfiles({
      ids: [stdProfile.id],
      startUrl: urlFixed,
      preferenceModes: { restoreSession: 'off' },
    });
    const patchedStd = engine.getProfile(stdProfile.id);
    assert.strictEqual(patchedStd.advanced.restoreSession, false);
    assert.strictEqual(patchedStd.advanced.tabMode, 'fixed');
    assert.strictEqual(patchedStd.startUrl, urlFixed);

    hits = [];
    await engine.start(patchedStd);
    const hitFixedOnly = await waitFor(() => hits.includes('/fixed-home'), 15000);
    assert.ok(hitFixedOnly, `Fixed mode launch must open fixed URL, got hits=${JSON.stringify(hits)}`);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.ok(!hits.includes('/page-one') && !hits.includes('/page-two'), `Switching back to fixed mode must not reopen old session tabs, got hits=${JSON.stringify(hits)}`);
    await engine.stop(stdProfile.id);

    // 3. Advanced mode: initial two tabs -> stop -> relaunch -> auto-restore both tabs without keepDefaultTab clobbering
    const advProfile = (await engine.saveProfile({
      id: 'restore-adv-1',
      name: 'Restore Advanced Tabs',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      browserControlMode: 'advanced',
      startUrl: urlOne,
      platform: { type: 'other', startUrl: urlOne },
      advanced: {
        restoreSession: true,
        tabMode: 'restore',
        showInfoPage: false,
        startUrls: `${urlOne}\n${urlTwo}`,
      },
    })).profile;

    hits = [];
    await engine.start(advProfile);
    const hitAdvFirst = await waitFor(
      () => hits.includes('/page-one') && hits.includes('/page-two'),
      15000
    );
    assert.ok(hitAdvFirst, `Advanced mode initial launch should open both URLs, got hits=${JSON.stringify(hits)}`);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await engine.stop(advProfile.id);

    hits = [];
    await engine.start(engine.getProfile(advProfile.id));
    const hitAdvRestored = await waitFor(
      () => hits.includes('/page-one') && hits.includes('/page-two'),
      15000
    );
    assert.ok(hitAdvRestored, `Advanced mode second launch must automatically restore both tabs, got hits=${JSON.stringify(hits)}`);
    await engine.stop(advProfile.id);

    // 4. Static HTML/renderer wiring assertions
    const appDir = path.resolve(__dirname, '..');
    const html = await fsp.readFile(path.join(appDir, 'index.html'), 'utf8');
    const renderer = await fsp.readFile(path.join(appDir, 'renderer.js'), 'utf8');
    for (const id of [
      'profile-create-restore-session',
      'batch-add-restore-session',
      'batch-pref-restore-session',
      'editor-restore-session',
      'editor-tab-mode',
    ]) {
      assert.ok(html.includes(id), `index.html missing ${id}`);
      assert.ok(renderer.includes(id), `renderer.js missing ${id}`);
    }
    assert.ok(
      renderer.includes("restoreCheck.checked = radio.value === 'restore'"),
      'renderer.js must sync editor-tab-mode radio changes to #editor-restore-session'
    );
    assert.ok(
      renderer.includes("document.querySelector('input[name=\"editor-tab-mode\"][value=\"' + mode + '\"]')"),
      'renderer.js must sync #editor-restore-session changes back to editor-tab-mode radio'
    );

    console.log(JSON.stringify({
      ok: true,
      standardFirstLaunch: true,
      standardMultiTabRestored: true,
      fixedSwitchClearedTabs: true,
      advancedMultiTabRestored: true,
      uiWiringVerified: true,
    }, null, 2));
  } finally {
    if (engine) {
      await engine.stopAll?.().catch(() => {});
      engine.sqliteStore?.close?.();
    }
    await new Promise((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
