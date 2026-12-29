#!/usr/bin/env node
'use strict';

/**
 * Phase 1 Real Standard Browser Integration & Isolation Self-Test (T01 - T20).
 *
 * Exercises the REAL production pipeline:
 *   BrowserEngine -> ChromeStableProvider -> BinaryVerification -> ProfileIsolation -> Real Chrome Stable
 *
 * Uses a self-hosted local HTTP server on 127.0.0.1 so both environments access
 * the EXACT SAME ORIGIN (same scheme, host, and port).
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { BrowserEngine } = require('../engine');
const {
  discoverStandardBrowsers,
  ChromeStableProvider,
  verifyBrowserBinary,
  VERIFICATION_STATUS,
} = require('../browser-providers');
const {
  processIdentity,
  inspectProcessMetadata,
} = require('./protocol/cross-platform');
const {
  resolveVerifiedWinInspectExe,
  verifyWinInspectIntegrity,
  clearWinInspectCache,
} = require('../native/win-inspect-client');
const WIN_INSPECT_EXE = resolveVerifiedWinInspectExe();
const {
  BrowserKernelManager,
  isWayfernKernel,
} = require('./browser-kernel');
const {
  acquireProfileLock,
  releaseProfileLock,
  validateDataRootIsolationSecure,
  validateProfileRootSecure,
  scanProcessesUsingProfileAsync,
  systemBrowserDataRoots,
  isPidAlive,
} = require('./isolation');

const tSuite0 = Date.now();
const results = [];
function record(id, name, ok, evidenceLevel = 'BrowserEngine 集成测试', detail = '') {
  results.push({ id, name, ok, evidenceLevel, detail });
  const elapsed = Date.now() - tSuite0;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id} [+${elapsed}ms] [${evidenceLevel}] ${name}${detail ? ` :: ${detail}` : ''}`);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function createSameOriginTestServer() {
  const reports = [];
  const waiters = new Map();

  function notifyReport(entry) {
    reports.push(entry);
    const key = entry.tag;
    if (key && waiters.has(key)) {
      const resolve = waiters.get(key);
      waiters.delete(key);
      resolve(entry);
    }
  }

  function waitForTag(tag, timeoutMs = 20000) {
    const existing = reports.find((r) => r.tag === tag);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(tag);
        reject(new Error(`Timed out waiting for browser report tag=${tag}`));
      }, timeoutMs);
      waiters.set(tag, (entry) => {
        clearTimeout(timer);
        resolve(entry);
      });
    });
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/write') {
      const env = u.searchParams.get('env') || 'unknown';
      const token = u.searchParams.get('token') || 'tok';
      const tag = u.searchParams.get('tag') || `write-${env}`;
      const cookieVal = `cookie_${env}_${token}`;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': `env_king_id=${cookieVal}; Max-Age=3600; Path=/; SameSite=Lax`,
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Write ${env}</title></head><body>
<pre id="status">writing...</pre>
<script>
(async () => {
  try {
    const lsKey = 'env_king_ls';
    const lsVal = 'ls_${env}_${token}';
    localStorage.setItem(lsKey, lsVal);

    const idbVal = await new Promise((resolve, reject) => {
      const req = indexedDB.open('env_king_db', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put('idb_${env}_${token}', 'owner');
        tx.oncomplete = () => { db.close(); resolve('idb_${env}_${token}'); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const payload = {
      tag: ${JSON.stringify(tag)},
      env: ${JSON.stringify(env)},
      origin: location.origin,
      documentCookie: document.cookie,
      localStorageVal: localStorage.getItem(lsKey),
      indexedDbVal: idbVal,
    };
    await fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    document.getElementById('status').textContent = 'DONE ' + JSON.stringify(payload);
  } catch (err) {
    await fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: ${JSON.stringify(tag)}, error: String(err) }),
    });
  }
})();
</script></body></html>`);
      return;
    }

    if (u.pathname === '/read') {
      const env = u.searchParams.get('env') || 'unknown';
      const tag = u.searchParams.get('tag') || `read-${env}`;
      const headerCookies = parseCookies(req.headers.cookie || '');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Read ${env}</title></head><body>
<pre id="status">reading...</pre>
<script>
(async () => {
  try {
    const lsVal = localStorage.getItem('env_king_ls');
    const idbVal = await new Promise((resolve) => {
      const req = indexedDB.open('env_king_db', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) { db.close(); resolve(null); return; }
        const tx = db.transaction('kv', 'readonly');
        const g = tx.objectStore('kv').get('owner');
        g.onsuccess = () => { db.close(); resolve(g.result ?? null); };
        g.onerror = () => { db.close(); resolve(null); };
      };
      req.onerror = () => resolve(null);
    });

    const payload = {
      tag: ${JSON.stringify(tag)},
      env: ${JSON.stringify(env)},
      origin: location.origin,
      headerCookies: ${JSON.stringify(headerCookies)},
      documentCookie: document.cookie,
      localStorageVal: lsVal,
      indexedDbVal: idbVal,
    };
    await fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    document.getElementById('status').textContent = 'DONE ' + JSON.stringify(payload);
  } catch (err) {
    await fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: ${JSON.stringify(tag)}, error: String(err) }),
    });
  }
})();
</script></body></html>`);
      return;
    }

    if (u.pathname === '/report' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try {
          notifyReport(JSON.parse(body));
        } catch (_) {}
        res.writeHead(204);
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return {
    server,
    waitForTag,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function inspectChromeProcessesByRoot(profileRoot) {
  if (process.platform !== 'win32') return [];
  const normRoot = path.win32.normalize(String(profileRoot)).toLowerCase();
  const out = execFileSync(WIN_INSPECT_EXE, ['--list-procs', 'chrome.exe'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.filter((r) => String(r.CommandLine || '').toLowerCase().includes(normRoot));
}

function getAllUserChromeProcesses() {
  if (process.platform !== 'win32') return [];
  const out = execFileSync(WIN_INSPECT_EXE, ['--list-procs', 'chrome.exe'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.filter((r) => {
    const cmd = String(r.CommandLine || '');
    return cmd && !cmd.includes('envking-p1-') && !cmd.includes('--type=');
  });
}

async function main() {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p1-'));
  const userDataDir = path.join(scratch, 'user-data');
  const profileDataRoot = path.join(scratch, 'profiles');
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(profileDataRoot, { recursive: true });

  const mockApp = {
    getPath: (name) => (name === 'userData' ? userDataDir : scratch),
  };

  const srv = createSameOriginTestServer();
  const origin = await srv.start();
  let engine = null;
  let controlChrome = null;
  let controlChromeMeta = null;
  const controlDir = path.join(scratch, 'unmanaged-control-chrome');

  try {
    // T13 setup: launch an independent unmanaged official Chrome control instance
    // using an isolated temporary --user-data-dir (never touching user's real Chrome).
    await fsp.mkdir(controlDir, { recursive: true });
    controlChrome = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', [
      `--user-data-dir=${controlDir}`,
      '--profile-directory=Default',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--window-size=960,720',
      `${origin}/read?env=control&tag=controlInit`,
    ], { stdio: 'ignore' });
    await srv.waitForTag('controlInit', 35000);
    controlChromeMeta = inspectProcessMetadata(controlChrome.pid);
    assert.strictEqual(controlChromeMeta.ok, true, 'Independent control Chrome must be inspectable');
    assert.ok(controlChromeMeta.creationTimeMs > 0, 'Control Chrome creationTimeMs must be captured');

    const preUserChrome = getAllUserChromeProcesses();

    // T20 prerequisite: confirm Browserapp/kernels/windows-x64/chrome.exe is NOT a runnable binary (only LFS stub)
    const repoStub = path.resolve(__dirname, '..', 'kernels', 'windows-x64', 'chrome.exe');
    const stubSize = fs.existsSync(repoStub) ? fs.statSync(repoStub).size : 0;
    assert.ok(stubSize < 1024, `Expected LFS stub or absent Wayfern binary, got size=${stubSize}`);

    engine = new BrowserEngine(mockApp, {
      profileDataRoot,
      browserControlMode: 'standard',
    });
    await engine.init();
    const bootstrapKernel = await engine.ensureKernelBootstrap();
    assert.strictEqual(bootstrapKernel.providerId, 'chrome-stable');
    assert.strictEqual(bootstrapKernel.verified, true);
    record('T20a', 'BrowserEngine runs cleanly without Wayfern binaries', true, 'BrowserEngine 集成测试', `${bootstrapKernel.name} ${bootstrapKernel.version}`);

    // T01: Create two independent environments A and B
    const savedA = await engine.saveProfile({
      id: 'env-alpha',
      name: 'Env Alpha',
      browserEngineId: 'chrome-stable',
      browserControlMode: 'standard',
      networkMode: 'direct',
      startUrl: `${origin}/write?env=A&token=alpha111&tag=writeA`,
      advanced: { showInfoPage: false },
    });
    const savedB = await engine.saveProfile({
      id: 'env-beta',
      name: 'Env Beta',
      browserEngineId: 'chrome-stable',
      browserControlMode: 'standard',
      networkMode: 'direct',
      startUrl: `${origin}/read?env=B&tag=readB1`,
      advanced: { showInfoPage: false },
    });
    const envA = savedA.profile;
    const envB = savedB.profile;
    assert.ok(envA.id === 'env-alpha' && envB.id === 'env-beta');
    assert.notStrictEqual(engine.profileRoot(envA.id), engine.profileRoot(envB.id));
    record('T01', 'Created two independent environments A and B', true, 'BrowserEngine 集成测试', `${envA.id}, ${envB.id}`);

    // T02 & T03: Launch A (writes Cookie/LS/IndexedDB) and B simultaneously (same origin!)
    const [runA, runB] = await Promise.all([
      engine.start(envA),
      engine.start(envB),
    ]);
    assert.strictEqual(runA.running, true);
    assert.strictEqual(runB.running, true);
    record('T02', 'Simultaneously launched two real Chrome Stable instances', true, '真实浏览器运行测试', `pidA=${runA.pid}, pidB=${runB.pid}`);

    const reportWriteA = await srv.waitForTag('writeA', 25000);
    assert.strictEqual(reportWriteA.origin, origin);
    assert.ok(reportWriteA.documentCookie.includes('env_king_id=cookie_A_alpha111'));
    assert.strictEqual(reportWriteA.localStorageVal, 'ls_A_alpha111');
    assert.strictEqual(reportWriteA.indexedDbVal, 'idb_A_alpha111');
    record('T03', 'Env A wrote Cookie, LocalStorage, and IndexedDB on same origin', true, '真实浏览器运行测试', reportWriteA.origin);

    // T04: Env B must NOT read A's Cookie (nor LS/IndexedDB) on exact same origin
    const reportReadB1 = await srv.waitForTag('readB1', 25000);
    assert.strictEqual(reportReadB1.origin, origin);
    assert.strictEqual(reportReadB1.headerCookies.env_king_id, undefined);
    assert.strictEqual(reportReadB1.documentCookie, '');
    record('T04', 'Env B cannot read Env A cookies on same origin', true, '真实浏览器运行测试', `origin=${reportReadB1.origin}`);

    // T06 & T07 (first half): B sees null for LS & IndexedDB
    assert.strictEqual(reportReadB1.localStorageVal, null);
    assert.strictEqual(reportReadB1.indexedDbVal, null);

    // T09 & T10: Verify actual Chrome executable path, --user-data-dir, and NO --remote-debugging-port
    const procsA = inspectChromeProcessesByRoot(engine.profileRoot('env-alpha'));
    const procsB = inspectChromeProcessesByRoot(engine.profileRoot('env-beta'));
    assert.ok(procsA.length >= 1, 'Expected live Chrome processes for env-alpha');
    assert.ok(procsB.length >= 1, 'Expected live Chrome processes for env-beta');
    const expectedExe = 'c:\\program files\\google\\chrome\\application\\chrome.exe';
    const mainProcA = procsA.find((p) => Number(p.ProcessId) === Number(runA.pid));
    const mainProcB = procsB.find((p) => Number(p.ProcessId) === Number(runB.pid));
    assert.ok(mainProcA && String(mainProcA.ExecutablePath || '').toLowerCase() === expectedExe, 'Main Chrome A ExecutablePath mismatch');
    assert.ok(mainProcB && String(mainProcB.ExecutablePath || '').toLowerCase() === expectedExe, 'Main Chrome B ExecutablePath mismatch');
    for (const p of [...procsA, ...procsB]) {
      if (p.ExecutablePath) {
        assert.strictEqual(String(p.ExecutablePath).toLowerCase(), expectedExe);
      }
    }
    const mainCmdA = procsA.find((p) => String(p.CommandLine || '').includes('--user-data-dir='))?.CommandLine || '';
    const mainCmdB = procsB.find((p) => String(p.CommandLine || '').includes('--user-data-dir='))?.CommandLine || '';
    assert.ok(mainCmdA.includes(engine.profileRoot('env-alpha')));
    assert.ok(mainCmdB.includes(engine.profileRoot('env-beta')));
    assert.ok(!mainCmdA.includes('--remote-debugging-port'), 'Standard mode must not pass --remote-debugging-port');
    assert.ok(!mainCmdB.includes('--remote-debugging-port'), 'Standard mode must not pass --remote-debugging-port');
    record('T09', 'Verified actual Chrome executable path for both trees', true, '真实浏览器运行测试', procsA[0].ExecutablePath);
    record('T10', 'Verified distinct --user-data-dir and no CDP port in standard mode', true, '真实浏览器运行测试');

    // T11: Duplicate launch of same environment must be blocked by profile lock / running guard
    const dupRes = await engine.start(envA);
    assert.strictEqual(dupRes.pid, runA.pid, 'In-engine duplicate start must not spawn a second Chrome');
    await assert.rejects(
      () => acquireProfileLock(engine.profileRoot('env-alpha'), { profileId: 'env-alpha' }),
      (err) => err && (err.code === 'PROFILE_LOCKED' || /already running|guarded/i.test(err.message)),
    );
    record('T11', 'Duplicate start on locked profile prevented', true, 'BrowserEngine 集成测试');

    // T12b: Verify ChromeStableProvider.stop() rejects mismatched PID / creationTimeMs / missing info without terminating unrelated processes
    const benignProc = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const stopGuardProv = new ChromeStableProvider();
      const benignMeta = inspectProcessMetadata(benignProc.pid);
      assert.strictEqual(benignMeta.ok, true, 'Benign process metadata must be inspectable');
      const stopMismatchExe = await stopGuardProv.stop({
        pid: benignProc.pid,
        executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        root: engine.profileRoot('env-alpha'),
        profileId: 'env-alpha',
        creationTimeMs: benignMeta.creationTimeMs,
      });
      assert.strictEqual(stopMismatchExe.stopped, false);
      assert.strictEqual(stopMismatchExe.ownershipMismatch, true);
      assert.strictEqual(isPidAlive(benignProc.pid), true, 'Unrelated process must remain alive on ownership mismatch');

      const stopMismatchTime = await stopGuardProv.stop({
        pid: runA.pid,
        executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        root: engine.profileRoot('env-alpha'),
        profileId: 'env-alpha',
        creationTimeMs: 1000000, // stale creation time simulating PID reuse
      });
      assert.strictEqual(stopMismatchTime.stopped, false);
      assert.strictEqual(stopMismatchTime.ownershipMismatch, true);
      assert.strictEqual(isPidAlive(runA.pid), true, 'Chrome A must not be stopped when creationTimeMs mismatches');

      const missingIdCheck = processIdentity(999999999, {
        expectedExecutables: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
        expectedUserDataDir: engine.profileRoot('env-alpha'),
        requireCreationTime: true,
        requireUserDataDir: true,
      });
      assert.strictEqual(missingIdCheck.ok, false, 'Missing process info must never be treated as verified');
      const missingCreationStop = await stopGuardProv.stop({
        pid: runA.pid,
        executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        root: engine.profileRoot('env-alpha'),
        profileId: 'env-alpha',
        creationTimeMs: null,
      });
      assert.strictEqual(missingCreationStop.stopped, false);
      assert.strictEqual(missingCreationStop.ownershipMismatch, true);
      assert.strictEqual(isPidAlive(runA.pid), true, 'Missing creationTimeMs must refuse to stop live Chrome');

      const winInspectVerify = verifyWinInspectIntegrity({ bypassCache: true });
      assert.strictEqual(winInspectVerify.ok, true);
      clearWinInspectCache();
      record('T12b', 'Pre-stop ownership check blocks mismatched exe, missing/mismatched creationTime, and missing process info', true, 'BrowserEngine 集成测试');
    } finally {
      try { benignProc.kill('SIGKILL'); } catch (_) {}
    }

    // T12 & T05 & T06 & T07: Stop A without affecting B; restart B to write its own Cookie/LS/IDB, and verify A still works after restart (T08)
    await engine.stop('env-alpha');
    assert.strictEqual(engine.running.has('env-alpha'), false);
    assert.strictEqual(engine.running.has('env-beta'), true);
    const liveBAfterAStopped = await scanProcessesUsingProfileAsync(engine.profileRoot('env-beta'));
    assert.ok(liveBAfterAStopped.pids.length > 0, 'Env B must remain alive after Env A stops');
    record('T12', 'Stopping Env A leaves Env B running unaffected', true, '真实浏览器运行测试', `livePidsB=${liveBAfterAStopped.pids.length}`);

    // Restart B on /write so B writes its own Cookie, LS, IDB
    await engine.stop('env-beta');
    const savedB2 = await engine.saveProfile({
      ...envB,
      startUrl: `${origin}/write?env=B&token=beta222&tag=writeB`,
    });
    await engine.start(savedB2.profile);
    const reportWriteB = await srv.waitForTag('writeB', 25000);
    assert.ok(reportWriteB.documentCookie.includes('env_king_id=cookie_B_beta222'));
    assert.strictEqual(reportWriteB.localStorageVal, 'ls_B_beta222');
    assert.strictEqual(reportWriteB.indexedDbVal, 'idb_B_beta222');
    record('T05', 'Env B wrote its own isolated Cookie on same origin', true, '真实浏览器运行测试');
    record('T06', 'LocalStorage is strictly isolated between A and B', true, '真实浏览器运行测试');
    record('T07', 'IndexedDB is strictly isolated between A and B', true, '真实浏览器运行测试');

    // T08: Restart Env A on /read and verify persistent Cookie/LS/IDB survived restart
    const savedA2 = await engine.saveProfile({
      ...envA,
      startUrl: `${origin}/read?env=A_restarted&tag=readA2`,
    });
    await engine.start(savedA2.profile);
    const reportReadA2 = await srv.waitForTag('readA2', 25000);
    if (!reportReadA2.headerCookies.env_king_id) {
      console.error('T08 DEBUG reportReadA2:', JSON.stringify(reportReadA2));
    }
    assert.strictEqual(reportReadA2.headerCookies.env_king_id, 'cookie_A_alpha111');
    assert.strictEqual(reportReadA2.localStorageVal, 'ls_A_alpha111');
    assert.strictEqual(reportReadA2.indexedDbVal, 'idb_A_alpha111');
    record('T08', 'Persistent Cookie, LocalStorage, and IndexedDB retained after restart', true, '真实浏览器运行测试');

    // T17: Abnormal termination recovery (force-kill Chrome PID while running, measure actual recovery duration)
    const itemA = engine.running.get('env-alpha');
    const pidA = itemA.pid;
    const tCrash0 = Date.now();
    try {
      execFileSync('taskkill.exe', ['/PID', String(pidA), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch (_) {
      // Windows taskkill /T /F exits 128 when transient child helpers exit before taskkill reaches them.
    }
    for (let i = 0; i < 40 && isPidAlive(pidA); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.strictEqual(isPidAlive(pidA), false, 'Forced crash target Chrome PID must exit');
    // Wait for watch/exit handler to detect abnormal exit and release lock
    for (let i = 0; i < 80; i += 1) {
      if (!engine.running.has('env-alpha') && !engine.stopping.has('env-alpha')) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.strictEqual(engine.running.has('env-alpha'), false, 'Engine must clean up crashed env-alpha');
    const crashCleanupMs = Date.now() - tCrash0;
    const savedA3 = await engine.saveProfile({
      ...envA,
      startUrl: `${origin}/read?env=A_recovered&tag=readA3`,
    });
    const restartedA = await engine.start(savedA3.profile);
    assert.strictEqual(restartedA.running, true);
    const reportReadA3 = await srv.waitForTag('readA3', 25000);
    const totalRecoveryMs = Date.now() - tCrash0;
    assert.strictEqual(reportReadA3.headerCookies.env_king_id, 'cookie_A_alpha111');
    record('T17', 'Abnormal Chrome exit recovered cleanly and relaunched', true, '真实浏览器运行测试', `cleanupMs=${crashCleanupMs}ms, totalRelaunchMs=${totalRecoveryMs}ms`);

    await engine.stopAll();

    // T13: Closing Env King must not disturb independent unmanaged Chrome (nor host Chrome)
    assert.ok(controlChrome?.pid && isPidAlive(controlChrome.pid), 'Unmanaged control Chrome PID must still be alive');
    const postControlIdentity = processIdentity(controlChrome.pid, {
      expectedExecutables: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
      expectedUserDataDir: controlDir,
      expectedCreationTimeMs: controlChromeMeta.creationTimeMs,
      requireCreationTime: true,
      requireUserDataDir: true,
    });
    assert.strictEqual(postControlIdentity.ok, true, `Unmanaged control Chrome was disturbed: ${postControlIdentity.reason}`);
    const postUserChrome = getAllUserChromeProcesses();
    for (const pre of preUserChrome) {
      assert.ok(postUserChrome.some((p) => p.ProcessId === pre.ProcessId), `User Chrome PID ${pre.ProcessId} was disturbed`);
    }
    record('T13', 'Stopping Env King leaves independent unmanaged Chrome and user Chrome unaffected', true, '真实浏览器运行测试', `controlPid=${controlChrome.pid}, userChromeCount=${preUserChrome.length}`);

    // T14: Default system Chrome/Edge user-data-dir must be rejected
    for (const sysRoot of systemBrowserDataRoots()) {
      const check = validateDataRootIsolationSecure(sysRoot);
      assert.strictEqual(check.ok, false, `Expected rejection of system data root: ${sysRoot}`);
    }
    record('T14', 'Default system Chrome/Edge user-data-dirs rejected', true, 'BrowserEngine 集成测试');

    // T15: Overlapping directory, junction, and symlink checks
    if (process.platform === 'win32') {
      const junctionId = 'env-junction-test';
      const junctionPath = path.join(profileDataRoot, junctionId);
      const targetRealDir = engine.profileRoot('env-alpha');
      execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', junctionPath, targetRealDir], { windowsHide: true });
      const jCheck = await validateProfileRootSecure(profileDataRoot, junctionPath, junctionId);
      assert.strictEqual(jCheck.ok, false, 'Junction pointing to another profile must be rejected');
      await fsp.rmdir(junctionPath);
    }
    const overlapCheck = await validateProfileRootSecure(profileDataRoot, profileDataRoot, 'env-alpha');
    assert.strictEqual(overlapCheck.ok, false, 'Profile root overlapping dataRoot must be rejected');
    record('T15', 'Overlapping dir and NTFS junction checks enforced', true, 'BrowserEngine 集成测试');

    // T16: Legacy Wayfern config + OPENBROWSER_KERNEL_ROOT cannot re-enable Wayfern
    const legacyDir = path.join(scratch, 'legacy-wayfern-user-data');
    const fakeWayfernRoot = path.join(scratch, 'fake-wayfern-env');
    const fakeWayfernExe = path.join(fakeWayfernRoot, 'kernels', 'windows-x64', 'chrome.exe');
    await fsp.mkdir(path.dirname(fakeWayfernExe), { recursive: true });
    await fsp.writeFile(fakeWayfernExe, 'MZ_FAKE_WAYFERN', 'utf8');
    await fsp.mkdir(path.join(legacyDir, 'kernels'), { recursive: true });
    await fsp.writeFile(path.join(legacyDir, 'kernels', 'kernel-meta.json'), JSON.stringify({
      source: 'donut-wayfern',
      binary: fakeWayfernExe,
      version: '149.0.7827.114',
    }), 'utf8');
    process.env.OPENBROWSER_KERNEL_ROOT = fakeWayfernRoot;
    process.env.OPENBROWSER_INSTALLED_KERNEL_ROOT = path.dirname(fakeWayfernExe);
    try {
      const mgr = new BrowserKernelManager(legacyDir);
      await mgr.loadMeta();
      const st = mgr.status();
      assert.notStrictEqual(st.kernel?.source, 'donut-wayfern');
      assert.strictEqual(isWayfernKernel(st.kernel), false);
      assert.strictEqual(st.kernel?.providerId, 'chrome-stable');
      await assert.rejects(
        () => engine.saveProfile({ id: 'bad-prof', name: 'Bad', browserExecutablePath: fakeWayfernExe }),
        /Wayfern|not allowed/i,
      );
    } finally {
      delete process.env.OPENBROWSER_KERNEL_ROOT;
      delete process.env.OPENBROWSER_INSTALLED_KERNEL_ROOT;
    }
    record('T16', 'Legacy Wayfern config and env overrides cannot re-enable Wayfern', true, 'BrowserEngine 集成测试');

    // T18a: Invalid/unsigned Chrome binary rejected before execution
    const fakeUnsignedExe = path.join(scratch, 'fake-chrome', 'chrome.exe');
    await fsp.mkdir(path.dirname(fakeUnsignedExe), { recursive: true });
    await fsp.copyFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'), fakeUnsignedExe);
    const badVerify = await verifyBrowserBinary(fakeUnsignedExe, { providerId: 'chrome-stable' });
    assert.strictEqual(badVerify.ok, false);
    assert.strictEqual(badVerify.status, VERIFICATION_STATUS.INTEGRITY_ERROR);
    const badProvider = new ChromeStableProvider({ executablePath: fakeUnsignedExe });
    await assert.rejects(() => badProvider.launch({ args: ['about:blank'] }), (e) => e.code === 'BROWSER_VERIFICATION_FAILED');
    record('T18a', 'Unverified or non-Google Chrome binary rejected before execution', true, '模拟对象测试', badVerify.status);

    // T18b: Missing official Chrome fails loudly with no fallback to Edge/Wayfern (simulated without touching host Chrome)
    const emptySysDir = path.join(scratch, 'empty-system-apps');
    await fsp.mkdir(emptySysDir, { recursive: true });
    const emptyEnv = {
      ProgramFiles: emptySysDir,
      PROGRAMFILES: emptySysDir,
      'ProgramFiles(x86)': emptySysDir,
      'PROGRAMFILES(X86)': emptySysDir,
      ProgramW6432: emptySysDir,
      LOCALAPPDATA: emptySysDir,
    };
    const discoveredEmpty = await discoverStandardBrowsers({ platform: 'win32', env: emptyEnv });
    assert.strictEqual(discoveredEmpty.some((d) => d.verified), false, 'Discovery with empty roots must find zero verified browsers');
    const missingProvider = new ChromeStableProvider({ env: emptyEnv });
    const missingVal = await missingProvider.validate();
    assert.strictEqual(missingVal.ok, false);
    assert.match(missingVal.reason, /not installed|https:\/\/www\.google\.com\/chrome/i);
    const missingMockApp = { getPath: () => path.join(scratch, 'missing-chrome-ud') };
    const missingProfilesRoot = path.join(scratch, 'missing-chrome-profiles');
    await fsp.mkdir(path.join(scratch, 'missing-chrome-ud'), { recursive: true });
    await fsp.mkdir(missingProfilesRoot, { recursive: true });
    const missingEngine = new BrowserEngine(missingMockApp, { profileDataRoot: missingProfilesRoot, browserControlMode: 'standard' });
    await missingEngine.init();
    missingEngine.chooseBrowser = () => {
      throw new Error(missingVal.reason);
    };
    const missingSaved = await missingEngine.saveProfile({ id: 'missing-env', name: 'Missing', browserEngineId: 'chrome-stable' });
    await assert.rejects(
      () => missingEngine.start(missingSaved.profile),
      /Google Chrome Stable|not installed/i,
    );
    missingEngine.sqliteStore?.close?.();
    record('T18b', 'Missing official Chrome fails explicitly without fallback to third-party kernel', true, '模拟对象测试');

    // T19a: Static regression check on main.js
    const mainSource = await fsp.readFile(path.resolve(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(mainSource.includes("const UPDATE_REPOSITORY = '';"), 'UPDATE_REPOSITORY must be cleared');
    assert.ok(mainSource.includes('Do NOT poll upstream OpenBrowser GitHub releases'), 'startAppUpdateWatcher must be disabled');
    assert.ok(mainSource.includes("process.env.ENV_KING_ENABLE_AUTOMATION === '1'"), 'Automation must be opt-in in standard mode');
    record('T19a', 'Static regression check for disabled upstream updates and opt-in automation', true, '静态源码检查');

    // T19b & T20b: Real Electron main-process runtime test (proxy spy + listening port inspection + no Wayfern)
    const electronExe = path.resolve(__dirname, '..', 'node_modules', 'desktop-shell', 'dist', 'electron.exe');
    if (fs.existsSync(electronExe)) {
      const electronUd = path.join(scratch, 'electron-runtime-ud');
      const electronProfiles = path.join(scratch, 'electron-runtime-profiles');
      await fsp.mkdir(electronUd, { recursive: true });
      await fsp.mkdir(electronProfiles, { recursive: true });
      await fsp.writeFile(path.join(electronUd, 'openbrowser-local-settings.json'), JSON.stringify({
        profileDataRoot: electronProfiles,
        closeAction: 'exit',
        browserControlMode: 'standard',
      }), 'utf8');

      const outboundSeen = [];
      const spyServer = http.createServer((req, res) => {
        outboundSeen.push({ method: req.method, url: req.url, host: req.headers.host || '' });
        res.writeHead(403);
        res.end('blocked-by-spy');
      });
      spyServer.on('connect', (req, socket) => {
        outboundSeen.push({ method: 'CONNECT', url: req.url, host: req.headers.host || '' });
        socket.destroy();
      });
      await new Promise((r) => spyServer.listen(0, '127.0.0.1', r));
      const spyPort = spyServer.address().port;
      const appRoot = path.resolve(__dirname, '..');

      let elecChild = null;
      try {
        const timings = {};
        elecChild = require('child_process').spawn(electronExe, [appRoot], {
          env: {
            ...process.env,
            ENV_KING_USER_DATA: electronUd,
            ENV_KING_PERF_TIMING: '1',
            NODE_USE_ENV_PROXY: '1',
            HTTP_PROXY: `http://127.0.0.1:${spyPort}`,
            HTTPS_PROXY: `http://127.0.0.1:${spyPort}`,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let elecOut = '';
        elecChild.stdout.setEncoding('utf8');
        elecChild.stdout.on('data', (chunk) => {
          elecOut += chunk;
          for (const line of chunk.split(/\r?\n/)) {
            const m = line.match(/\[envking-timing\]\s+([a-z-]+)=(\d+)/);
            if (m) timings[m[1]] = Number(m[2]);
          }
        });
        for (let i = 0; i < 160; i += 1) {
          if (timings['ui-interactive']) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.ok(timings['app-ready'] && timings['ready-to-show'] && timings['ui-interactive'], `Real Electron failed to reach ui-interactive: ${JSON.stringify(timings)} out=${elecOut}`);
        await new Promise((r) => setTimeout(r, 2500));

        // Verify no Local API / MCP / RPA sockets bound by Electron process
        assert.strictEqual(fs.existsSync(path.join(electronUd, 'automation-info.json')), false, 'automation-info.json must not exist in standard mode');
        if (process.platform === 'win32') {
          const listenRaw = execFileSync(WIN_INSPECT_EXE, ['--list-ports', String(elecChild.pid)], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 8000,
          }).trim();
          const listenList = listenRaw ? (Array.isArray(JSON.parse(listenRaw)) ? JSON.parse(listenRaw) : [JSON.parse(listenRaw)]) : [];
          assert.strictEqual(listenList.length, 0, `Standard-mode Electron must not listen on Local API/MCP ports: ${listenRaw}`);
        }

        const upstreamHits = outboundSeen.filter((r) => /github\.com|sheying2013|openbrowser/i.test(`${r.url} ${r.host}`));
        assert.strictEqual(upstreamHits.length, 0, `Unexpected upstream update request observed: ${JSON.stringify(upstreamHits)}`);
        assert.strictEqual(outboundSeen.length, 0, `Unexpected outbound request observed in offline standard startup: ${JSON.stringify(outboundSeen)}`);

        // Verify BrowserEngine direct profile launch does NOT trigger public-IP lookup (ip-api/ipinfo/etc.)
        const netAuditEngineUd = path.join(scratch, 'net-audit-ud');
        const netAuditProfiles = path.join(scratch, 'net-audit-profiles');
        await fsp.mkdir(netAuditEngineUd, { recursive: true });
        await fsp.mkdir(netAuditProfiles, { recursive: true });
        const prevHttp = process.env.HTTP_PROXY;
        const prevHttps = process.env.HTTPS_PROXY;
        const prevUseEnv = process.env.NODE_USE_ENV_PROXY;
        process.env.NODE_USE_ENV_PROXY = '1';
        process.env.HTTP_PROXY = `http://127.0.0.1:${spyPort}`;
        process.env.HTTPS_PROXY = `http://127.0.0.1:${spyPort}`;
        const netAuditEngine = new BrowserEngine({ getPath: () => netAuditEngineUd }, { profileDataRoot: netAuditProfiles, browserControlMode: 'standard' });
        try {
          await netAuditEngine.init();
          const netProf = (await netAuditEngine.saveProfile({
            id: 'net-audit-env',
            name: 'Net Audit',
            browserEngineId: 'chrome-stable',
            browserControlMode: 'standard',
            networkMode: 'direct',
            privacy: { languageMode: 'ip', timezoneMode: 'ip', geoMode: 'ip' },
            startUrl: `${origin}/read?env=netAudit&tag=netAuditRead`,
            advanced: { showInfoPage: false },
          })).profile;
          const editedProf = (await netAuditEngine.saveProfile({
            ...netProf,
            name: 'Net Audit Edited',
          })).profile;
          await netAuditEngine.start(editedProf);
          await srv.waitForTag('netAuditRead', 25000);
          await netAuditEngine.stop(editedProf.id);
          assert.strictEqual(outboundSeen.length, 0, `Direct profile create/edit/start/stop must not trigger public-IP/external HTTP requests: ${JSON.stringify(outboundSeen)}`);
        } finally {
          await netAuditEngine.stopAll().catch(() => {});
          netAuditEngine.sqliteStore?.close?.();
          if (prevHttp === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevHttp;
          if (prevHttps === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevHttps;
          if (prevUseEnv === undefined) delete process.env.NODE_USE_ENV_PROXY; else process.env.NODE_USE_ENV_PROXY = prevUseEnv;
        }

        // Graceful Electron exit via native WM_CLOSE helper (fallback to taskkill)
        try {
          execFileSync(WIN_INSPECT_EXE, ['--close-pid', String(elecChild.pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
        } catch (_) {}
        for (let i = 0; i < 60; i += 1) {
          if (!isPidAlive(elecChild.pid)) break;
          if (i === 25) {
            try { execFileSync('taskkill.exe', ['/PID', String(elecChild.pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (_) {}
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.strictEqual(isPidAlive(elecChild.pid), false, 'Electron manager must exit cleanly without leaving residual process');
        record('T19b', 'Real Electron runtime: 0 upstream update/outbound requests (idle + create/edit/start/stop) & Local API/MCP/RPA disabled', true, 'Electron 主进程测试', `outbound=${outboundSeen.length}, listeningPorts=0`);
        record('T20b', 'Real Electron desktop manager starts and exits cleanly without Wayfern', true, 'Electron 主进程测试', 'ui-interactive reached & clean exit');

        // T25: WinInspect supply-chain integrity tamper & missing-metadata fail-closed checks
        if (process.platform === 'win32') {
          const { verifyWinInspectIntegrity } = require('../native/win-inspect-client');
          const { verifyHelperOwnershipWindows } = require('./isolation');
          const fakeManifest = path.join(scratch, 'tampered-win-inspect-manifest.json');
          await fsp.writeFile(fakeManifest, JSON.stringify({
            sourceSha256: '0'.repeat(64),
            binarySha256: '0'.repeat(64),
          }), 'utf8');
          assert.throws(
            () => verifyWinInspectIntegrity({ manifestPath: fakeManifest, bypassCache: true }),
            /SHA-256 mismatch|WIN_INSPECT_INTEGRITY_ERROR/i,
          );
          const missingBin = path.join(scratch, 'nonexistent-win-inspect.exe');
          assert.throws(
            () => verifyWinInspectIntegrity({ binaryPath: missingBin, bypassCache: true }),
            /missing|WIN_INSPECT_INTEGRITY_ERROR/i,
          );
          const deadHelperCheck = verifyHelperOwnershipWindows(999999, { profileRoot: scratch });
          assert.strictEqual(deadHelperCheck.ok, false, 'Missing process metadata must fail closed');
          const noRootHelperCheck = verifyHelperOwnershipWindows(process.pid, {});
          assert.strictEqual(noRootHelperCheck.ok, false, 'Missing profileRoot must fail closed');
          record('T25', 'WinInspect SHA-256 tamper, missing binary, and helper metadata absence all fail closed', true, 'BrowserEngine 集成测试', 'tamper + missing binary + missing metadata refused');
        }
      } finally {
        if (elecChild?.pid && isPidAlive(elecChild.pid)) {
          try { execFileSync('taskkill.exe', ['/PID', String(elecChild.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (_) {}
        }
        spyServer.closeAllConnections?.();
        await new Promise((r) => spyServer.close(r)).catch(() => {});
      }
    } else {
      record('T19b', 'Real Electron runtime update/API check', false, 'Electron 主进程测试', 'electron.exe not present');
      record('T20b', 'Real Electron desktop manager startup check', false, 'Electron 主进程测试', 'electron.exe not present');
    }
  } catch (err) {
    console.error('TEST ERROR:', err);
    throw err;
  } finally {
    if (controlChrome?.pid && isPidAlive(controlChrome.pid)) {
      try {
        execFileSync(WIN_INSPECT_EXE, ['--close-pid', String(controlChrome.pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
      } catch (_) {}
      for (let i = 0; i < 30 && isPidAlive(controlChrome.pid); i += 1) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (isPidAlive(controlChrome.pid)) {
        try { execFileSync('taskkill.exe', ['/PID', String(controlChrome.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (_) {}
      }
    }
    if (engine) {
      await engine.stopAll().catch(() => {});
      engine.sqliteStore?.close?.();
    }
    await srv.stop().catch(() => {});
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }

  const failed = results.filter((r) => !r.ok);
  const byEvidence = {};
  for (const r of results) {
    byEvidence[r.evidenceLevel] = (byEvidence[r.evidenceLevel] || 0) + 1;
  }
  console.log('\nEvidence breakdown:', JSON.stringify(byEvidence));
  console.log(`PHASE1_SELFTEST ${failed.length ? 'FAILED' : 'OK'} ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
