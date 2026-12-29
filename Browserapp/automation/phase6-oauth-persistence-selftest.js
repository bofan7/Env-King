'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');
const { validateOAuthUrl } = require('../engine/account-manager');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-oauth-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  let oauthHits = [];
  const server = http.createServer((req, res) => {
    oauthHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>Synthetic OAuth Landing OK</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  let engine = null;
  const mockApp = { getPath: (k) => (k === 'userData' ? userDataDir : tmpBase), isPackaged: false };

  try {
    // URL policy checks
    assert.throws(() => validateOAuthUrl('http://external.example.com/auth'), /HTTPS/, 'Non-loopback HTTP OAuth must be rejected by default');
    assert.throws(() => validateOAuthUrl('javascript:alert(1)'));
    assert.throws(() => validateOAuthUrl('https://user:pass@oauth.example.com/auth'));
    const loopOk = validateOAuthUrl(`http://127.0.0.1:${port}/auth?code=SYNTHETIC_CODE`);
    assert.ok(loopOk.url.startsWith(`http://127.0.0.1:${port}/`));

    engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
    await engine.init();

    const events = [];
    engine.listeners.add((evt) => events.push(evt));

    const originalStart = 'https://original-home.example.test/dashboard';
    const saved = (await engine.saveProfile({
      id: 'p6-oauth-1',
      name: 'OAuth Clean Workspace',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      startUrl: originalStart,
      platform: { type: 'other', startUrl: originalStart },
      advanced: { startUrls: originalStart },
    })).profile;

    // 1. Over-2000-char synthetic OAuth URL when stopped (transient launch)
    const pad = 'a'.repeat(2300);
    const marker = 'SYNTHETIC_OAUTH_MARKER_8899';
    const longUrl = `http://127.0.0.1:${port}/oauth/authorize?client_id=ek&code=${marker}&state=${pad}`;
    assert.ok(longUrl.length > 2350, 'Synthetic URL must exceed old 2000-char startUrl cap');

    process.env.OPENBROWSER_HEADLESS = '1';
    const resStopped = await engine.openOAuthUrlInProfile(saved.id, longUrl);
    assert.strictEqual(resStopped.launchedNewWindow, true);
    assert.strictEqual(resStopped.transient, true);
    assert.strictEqual(resStopped.persistedUrl, false);

    // Wait briefly for browser request to land on loopback server
    const deadline = Date.now() + 10000;
    while (oauthHits.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(oauthHits.some((u) => u.includes(marker)), 'Chrome should actually receive the >2000 char OAuth URL without truncation');

    // 2. Open second transient URL while already running
    const marker2 = 'SECOND_TRANSIENT_TOKEN_7766';
    const resRunning = await engine.openOAuthUrlInProfile(saved.id, `http://127.0.0.1:${port}/oauth/callback?access_token=${marker2}`);
    assert.strictEqual(resRunning.launchedNewWindow, false);
    assert.strictEqual(resRunning.persistedUrl, false);

    await engine.stop(saved.id);

    // 3. Verify SQLite / memory / exported backup retain ZERO OAuth markers & preserve original startUrl
    const inMem = engine.getProfile(saved.id);
    const fromSqlite = engine.sqliteStore.getProfile(saved.id);
    const dumped = engine.dumpToJson();
    for (const p of [inMem, fromSqlite]) {
      assert.strictEqual(p.startUrl, originalStart, 'startUrl must remain unchanged');
      assert.strictEqual(p.platform.startUrl, originalStart, 'platform.startUrl must remain unchanged');
      assert.strictEqual(p.advanced.startUrls, originalStart, 'advanced.startUrls must remain unchanged');
    }
    assert.ok(!dumped.includes(marker) && !dumped.includes(marker2), 'Exported JSON/backup must never contain transient OAuth tokens');
    assert.ok(!JSON.stringify(events).includes(marker) && !JSON.stringify(events).includes(marker2), 'Event logs must never contain raw OAuth tokens');

    // 4. Restart fresh engine and confirm persistence intact
    engine.sqliteStore?.close?.();
    const engine2 = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
    await engine2.init();
    const reloaded = engine2.getProfile(saved.id);
    assert.strictEqual(reloaded.startUrl, originalStart);
    assert.strictEqual(reloaded.platform.startUrl, originalStart);
    assert.strictEqual(reloaded.advanced.startUrls, originalStart);

    // 5. Failed transient OAuth launch must not leave URL behind
    const badCft = (await engine2.saveProfile({
      id: 'p6-oauth-fail',
      name: 'CFT Fail',
      browserEngineId: 'chrome-for-testing',
      networkMode: 'direct',
      startUrl: 'https://safe.example.test',
    })).profile;
    let errThrown = null;
    try {
      await engine2.openOAuthUrlInProfile(badCft.id, `http://127.0.0.1:${port}/oauth?code=SHOULD_NOT_PERSIST_9911`);
    } catch (e) {
      errThrown = e;
    }
    assert.ok(errThrown, 'Missing CFT launch should throw');
    assert.ok(!String(errThrown.message).includes('SHOULD_NOT_PERSIST_9911'), 'Thrown error message must not leak OAuth code');
    assert.strictEqual(engine2.getProfile(badCft.id).startUrl, 'https://safe.example.test');

    await engine2.stopAll().catch(() => {});
    engine2.sqliteStore?.close?.();
    engine = null;
    console.log('SELFTEST_OAUTH_PERSISTENCE PASS');
  } finally {
    delete process.env.OPENBROWSER_HEADLESS;
    if (engine) {
      await engine.stopAll().catch(() => {});
      engine.sqliteStore?.close?.();
    }
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_OAUTH_PERSISTENCE FAIL:', err);
  process.exit(1);
});
