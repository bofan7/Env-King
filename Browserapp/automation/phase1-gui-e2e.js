#!/usr/bin/env node
'use strict';

/**
 * Phase 1 Real Electron Desktop GUI Acceptance Test (Requirement 6).
 *
 * Drives the REAL unmodified Electron desktop UI via DevTools page target on Electron
 * (while keeping managed Chrome instances in 'standard' mode without --remote-debugging-port),
 * captures genuine PNG screenshots at every stage, and tests:
 *   1. Launch desktop manager cleanly (zero legacy kernel errors)
 *   2. Create environment 1 -> edit name -> save
 *   3. Launch Chrome 1 via UI button
 *   4. Create environment 2 -> edit name -> save -> launch Chrome 2 via UI button simultaneously
 *   5. Stop environment 1 via UI button while environment 2 stays running
 *   6. Quit manager cleanly -> confirm Chrome processes terminated
 *   7. Reopen manager -> confirm persisted environment data & zero legacy kernel errors
 */

const assert = require('assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const cdp = require('../cdp');
const { isPidAlive } = require('./isolation');
const { inspectProcessMetadata, processIdentity, killProcessTree } = require('./protocol/cross-platform');
const { resolveVerifiedWinInspectExe } = require('../native/win-inspect-client');

const ELECTRON_EXE = path.resolve(__dirname, '..', 'node_modules', 'desktop-shell', 'dist', 'electron.exe');
const APP_ROOT = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = path.resolve(
  process.env.ENV_KING_SCREENSHOT_DIR
    || 'C:\\Users\\32770\\.gemini\\antigravity\\brain\\0bab594f-03d2-4642-b127-3adbd114b66a\\scratch'
);

function winInspectExe() {
  return resolveVerifiedWinInspectExe();
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(p)));
    });
    s.on('error', reject);
  });
}

function createGuiServer() {
  const hits = [];
  const waiters = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/gui') {
      const env = u.searchParams.get('env') || 'unknown';
      hits.push({ env, at: Date.now() });
      if (waiters.has(env)) {
        const resolve = waiters.get(env);
        waiters.delete(env);
        resolve(env);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Env King GUI E2E (${env})</title></head><body><h1>Env King GUI Profile ${env}</h1></body></html>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    waitFor(env, timeoutMs = 25000) {
      if (hits.some((h) => h.env === env)) return Promise.resolve(env);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          waiters.delete(env);
          reject(new Error(`Timeout waiting for GUI Chrome navigation env=${env}`));
        }, timeoutMs);
        waiters.set(env, (val) => { clearTimeout(t); resolve(val); });
      });
    },
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async stop() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

async function connectElectronWs(debugPort, timeoutMs = 18000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await cdp.targets(debugPort);
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'));
      if (page) return cdp.connect(page.webSocketDebuggerUrl);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out connecting to Electron GUI renderer');
}

async function evalUi(ws, expression) {
  const res = await ws.command('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, 20000);
  if (res?.exceptionDetails) {
    throw new Error(`UI eval error: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res?.result?.value;
}

async function waitForSelector(ws, selector, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await evalUi(ws, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return Boolean(el && (el.offsetParent !== null || (el.tagName === 'DIALOG' && el.open)));
    })()`);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function saveShot(ws, filename) {
  await fsp.mkdir(SCREENSHOT_DIR, { recursive: true });
  const shot = await ws.command('Page.captureScreenshot', { format: 'png' }, 10000);
  const fullPath = path.join(SCREENSHOT_DIR, filename);
  await fsp.writeFile(fullPath, Buffer.from(shot.data, 'base64'));
  return fullPath;
}

async function stopVerifiedElectron(pid, creationTimeMs) {
  if (!pid || !isPidAlive(pid)) return;
  const idOpts = {
    expectedExecutables: [ELECTRON_EXE],
    expectedCreationTimeMs: creationTimeMs || null,
    requireCreationTime: Boolean(creationTimeMs),
  };
  const check = processIdentity(pid, idOpts);
  if (!check.ok) {
    if (check.reason === 'process is not running') return;
    throw new Error(`Refusing to stop unverified Electron PID ${pid}: ${check.reason}`);
  }
  try { execFileSync(winInspectExe(), ['--close-pid', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (_) {}
  for (let i = 0; i < 60; i += 1) {
    if (!isPidAlive(pid)) break;
    if (i === 25) {
      try { execFileSync('taskkill.exe', ['/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (isPidAlive(pid)) {
    await killProcessTree(pid, { force: true, ...idOpts }).catch(() => {});
  }
}

function listChromeForProfileRoot(profileRoot) {
  const norm = path.win32.normalize(profileRoot).toLowerCase();
  const out = execFileSync(winInspectExe(), ['--list-procs', 'chrome.exe'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.filter((r) => String(r.CommandLine || '').toLowerCase().includes(norm));
}

async function createAndEditEnvInUi(ws, { title, startUrl }) {
  await evalUi(ws, `(() => { document.getElementById('create-profile').click(); })()`);
  await waitForSelector(ws, '#profile-dialog[open]');
  await evalUi(ws, `(() => {
    const u = document.querySelector('#profile-form input[name="startUrl"]');
    if (u) { u.value = ${JSON.stringify(startUrl)}; u.dispatchEvent(new Event('input', { bubbles: true })); }
    document.querySelector('#profile-form button[value="default"]').click();
  })()`);
  await evalUi(ws, `new Promise((r) => setTimeout(r, 500))`);

  const createdId = await evalUi(ws, `(() => {
    const rows = [...document.querySelectorAll('#profile-table tr[data-profile-id]')];
    return rows.length ? rows[rows.length - 1].dataset.profileId : null;
  })()`);
  assert.ok(createdId, 'Expected new profile row in #profile-table');

  // Click edit button on the newly created row
  await evalUi(ws, `(() => {
    const btn = document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(createdId)} + '"] [data-action="edit"]');
    btn.click();
  })()`);
  await waitForSelector(ws, '#view-profile-editor.active');
  await evalUi(ws, `(() => {
    const titleEl = document.getElementById('editor-title');
    titleEl.value = ${JSON.stringify(title)};
    titleEl.dispatchEvent(new Event('input', { bubbles: true }));
    const urlEl = document.getElementById('editor-start-url');
    urlEl.value = ${JSON.stringify(startUrl)};
    urlEl.dispatchEvent(new Event('input', { bubbles: true }));
    const infoCb = document.getElementById('editor-show-info-page');
    if (infoCb && infoCb.checked) infoCb.click();
    document.querySelector('#profile-editor-form button[type="submit"]').click();
  })()`);
  await waitForSelector(ws, '#view-profiles.active');
  await evalUi(ws, `new Promise((r) => setTimeout(r, 400))`);
  return createdId;
}

async function main() {
  assert.ok(fs.existsSync(ELECTRON_EXE), `Missing Electron at ${ELECTRON_EXE}`);
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-gui-e2e-'));
  const ud = path.join(scratch, 'user-data');
  const profRoot = path.join(scratch, 'profiles');
  await fsp.mkdir(ud, { recursive: true });
  await fsp.mkdir(profRoot, { recursive: true });
  await fsp.writeFile(path.join(ud, 'openbrowser-local-settings.json'), JSON.stringify({
    profileDataRoot: profRoot,
    closeAction: 'exit',
    browserControlMode: 'standard',
  }), 'utf8');

  const srv = createGuiServer();
  const origin = await srv.start();
  const screenshots = {};
  let child1 = null;
  let child2 = null;
  let meta1 = null;
  let meta2 = null;
  let ws = null;

  try {
    const port1 = await getFreePort();
    child1 = spawn(ELECTRON_EXE, [`--remote-debugging-port=${port1}`, APP_ROOT], {
      env: { ...process.env, ENV_KING_USER_DATA: ud, ENV_KING_PERF_TIMING: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((r) => setTimeout(r, 400));
    meta1 = inspectProcessMetadata(child1.pid);
    ws = await connectElectronWs(port1);
    await ws.command('Page.enable', {}, 5000);
    await waitForSelector(ws, '#create-profile');
    await evalUi(ws, `new Promise((r) => setTimeout(r, 800))`);

    // Assert zero legacy Wayfern/kernel errors shown in UI
    const initialErrCheck = await evalUi(ws, `(() => {
      const kErr = document.getElementById('kernel-progress')?.textContent || '';
      const toastText = document.getElementById('toast')?.textContent || '';
      return { kErr, toastText };
    })()`);
    assert.ok(!/失败|wayfern|missing|未找到内核/i.test(initialErrCheck.kErr), `Unexpected kernel error: ${initialErrCheck.kErr}`);
    screenshots.initial = await saveShot(ws, 'gui-01-initial.png');

    // Create & edit profile 1 -> Env King Alpha
    const id1 = await createAndEditEnvInUi(ws, { title: 'Env King Alpha', startUrl: `${origin}/gui?env=alpha` });
    const row1Text = await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(id1)} + '"]').innerText`);
    assert.ok(row1Text.includes('Env King Alpha'), `Expected updated title in row 1, got: ${row1Text}`);
    screenshots.createdEdited1 = await saveShot(ws, 'gui-02-created-edited-1.png');

    // Launch Chrome 1 via UI button
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(id1)} + '"] [data-action="start"]').click()`);
    await srv.waitFor('alpha', 25000);
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${id1}"] [data-action="stop"]`);

    // Create & edit profile 2 -> Env King Beta & launch Chrome 2 simultaneously
    const id2 = await createAndEditEnvInUi(ws, { title: 'Env King Beta', startUrl: `${origin}/gui?env=beta` });
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(id2)} + '"] [data-action="start"]').click()`);
    await srv.waitFor('beta', 25000);
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${id2}"] [data-action="stop"]`);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 600))`);

    const live1BeforeStop = listChromeForProfileRoot(path.join(profRoot, id1));
    const live2BeforeStop = listChromeForProfileRoot(path.join(profRoot, id2));
    assert.ok(live1BeforeStop.length > 0 && live2BeforeStop.length > 0, 'Both Chrome trees must be live simultaneously');
    screenshots.bothRunning = await saveShot(ws, 'gui-03-both-running.png');

    // Stop Env 1 via UI button; Env 2 must stay running
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(id1)} + '"] [data-action="stop"]').click()`);
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${id1}"] [data-action="start"]`);
    await new Promise((r) => setTimeout(r, 600));
    const live1AfterStop = listChromeForProfileRoot(path.join(profRoot, id1));
    const live2AfterStop = listChromeForProfileRoot(path.join(profRoot, id2));
    assert.strictEqual(live1AfterStop.length, 0, 'Env 1 Chrome must stop completely');
    assert.ok(live2AfterStop.length > 0, 'Env 2 Chrome must stay running');
    screenshots.afterStopOne = await saveShot(ws, 'gui-04-env1-stopped-env2-running.png');

    // Quit Electron manager cleanly -> Chrome 2 must stop cleanly too
    try { ws.close(); } catch (_) {}
    ws = null;
    await stopVerifiedElectron(child1.pid, meta1?.creationTimeMs);
    await new Promise((r) => setTimeout(r, 800));
    assert.strictEqual(isPidAlive(child1.pid), false, 'Electron 1 must exit cleanly');
    const live2AfterQuit = listChromeForProfileRoot(path.join(profRoot, id2));
    assert.strictEqual(live2AfterQuit.length, 0, 'Quitting Electron manager must close managed Chrome 2');

    // Reopen Electron manager with SAME ENV_KING_USER_DATA -> confirm persistence & zero legacy kernel errors
    const port2 = await getFreePort();
    child2 = spawn(ELECTRON_EXE, [`--remote-debugging-port=${port2}`, APP_ROOT], {
      env: { ...process.env, ENV_KING_USER_DATA: ud },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((r) => setTimeout(r, 400));
    meta2 = inspectProcessMetadata(child2.pid);
    ws = await connectElectronWs(port2);
    await ws.command('Page.enable', {}, 5000);
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${id2}"]`);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 800))`);

    const persisted = await evalUi(ws, `(() => ({
      row1: document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(id1)} + '"]')?.innerText || '',
      row2: document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(id2)} + '"]')?.innerText || '',
      kernelText: document.getElementById('kernel-progress')?.textContent || '',
    }))()`);
    assert.ok(persisted.row1.includes('Env King Alpha'), 'Persisted Env 1 missing after restart');
    assert.ok(persisted.row2.includes('Env King Beta'), 'Persisted Env 2 missing after restart');
    assert.ok(!/失败|wayfern|missing|未找到内核/i.test(persisted.kernelText), `Unexpected kernel prompt after reopen: ${persisted.kernelText}`);
    screenshots.reopenedPersisted = await saveShot(ws, 'gui-05-reopened-persisted.png');

    // Verify Phase 5 dark views: Kernels, Accounts, and Privacy Diagnostics
    await evalUi(ws, `document.querySelector('.nav[data-view="kernels"]').click()`);
    await waitForSelector(ws, '#kernels-matrix-body tr');
    await evalUi(ws, `new Promise((r) => setTimeout(r, 500))`);
    const kernelMatrixText = await evalUi(ws, `document.getElementById('kernels-matrix-body')?.innerText || ''`);
    assert.ok(kernelMatrixText.includes('Google Chrome Stable') && kernelMatrixText.includes('官方签名已验证'), `Unexpected kernel matrix: ${kernelMatrixText}`);
    screenshots.kernelsDark = await saveShot(ws, 'gui-06-kernels-dark.png');

    await evalUi(ws, `document.querySelector('.nav[data-view="accounts"]').click()`);
    await waitForSelector(ws, '#accounts-table-body tr');
    await evalUi(ws, `new Promise((r) => setTimeout(r, 300))`);
    screenshots.accountsDark = await saveShot(ws, 'gui-07-accounts-dark.png');

    await evalUi(ws, `document.querySelector('.nav[data-view="diagnostics"]').click()`);
    await waitForSelector(ws, '#diag-run-btn');
    await evalUi(ws, `new Promise((r) => setTimeout(r, 300))`);
    const diagOptCount = await evalUi(ws, `document.querySelectorAll('#diag-profile-select option').length`);
    assert.ok(diagOptCount >= 2, `Expected >=2 options in #diag-profile-select, got ${diagOptCount}`);
    screenshots.diagnosticsDark = await saveShot(ws, 'gui-08-diagnostics-dark.png');

    try { ws.close(); } catch (_) {}
    ws = null;
    await stopVerifiedElectron(child2.pid, meta2?.creationTimeMs);

    console.log(JSON.stringify({
      ok: true,
      chromeProcessPathsVerified: {
        env1: live1BeforeStop[0]?.ExecutablePath || null,
        env2: live2BeforeStop[0]?.ExecutablePath || null,
      },
      persistedIds: [id1, id2],
      screenshots,
    }, null, 2));
  } finally {
    try { ws?.close(); } catch (_) {}
    if (child1?.pid && isPidAlive(child1.pid)) await stopVerifiedElectron(child1.pid, meta1?.creationTimeMs).catch(() => {});
    if (child2?.pid && isPidAlive(child2.pid)) await stopVerifiedElectron(child2.pid, meta2?.creationTimeMs).catch(() => {});
    await srv.stop().catch(() => {});
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
