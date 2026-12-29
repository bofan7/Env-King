'use strict';

const assert = require('assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { inspectProcessMetadata, processIdentity, killProcessTree } = require('./protocol/cross-platform');
const { resolveVerifiedWinInspectExe } = require('../native/win-inspect-client');
const { scanProcessesUsingProfileAsync, isPidAlive } = require('./isolation');

const DIST_DIR = path.resolve(__dirname, '..', 'dist', 'EnvKing-Windows-x86_64-standard');
const PORTABLE_EXE = path.join(DIST_DIR, 'runtime', 'EnvKing.exe');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function connectElectronWs(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let pageTarget = null;
  while (Date.now() < deadline && !pageTarget) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await resp.json();
      pageTarget = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch (_) {}
    if (!pageTarget) await new Promise((r) => setTimeout(r, 150));
  }
  if (!pageTarget) throw new Error('Timed out waiting for portable EnvKing.exe page target');
  const WS = global.WebSocket || require('ws');
  const ws = new WS(pageTarget.webSocketDebuggerUrl);
  let seq = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return {
    command: (method, params = {}, cmdTimeout = 15000) => new Promise((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, cmdTimeout);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    }),
    close: () => { try { ws.close(); } catch (_) {} },
  };
}

async function evalUi(ws, expression) {
  const res = await ws.command('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, 15000);
  if (res?.exceptionDetails) {
    throw new Error(`Portable UI eval error: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res?.result?.value;
}

async function stopVerifiedPortableElectron(pid, creationTimeMs) {
  if (!pid || !isPidAlive(pid)) return;
  const idOpts = {
    expectedExecutables: [PORTABLE_EXE],
    expectedCreationTimeMs: creationTimeMs || null,
    requireCreationTime: true,
    requireUserDataDir: false,
  };
  const check = processIdentity(pid, idOpts);
  if (!check.ok) {
    if (check.reason === 'process is not running') return;
    throw new Error(`Refusing to stop unverified portable EnvKing PID ${pid}: ${check.reason}`);
  }
  const winInspect = resolveVerifiedWinInspectExe();
  try { execFileSync(winInspect, ['--close-pid', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (_) {}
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

async function waitForSelector(ws, selector, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await evalUi(ws, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return Boolean(el.offsetParent !== null || (el.tagName === 'DIALOG' && el.open) || (rect.width > 0 && rect.height > 0));
    })()`);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Portable UI selector timeout: ${selector}`);
}

async function run() {
  assert.ok(fs.existsSync(PORTABLE_EXE), `Portable EXE missing at ${PORTABLE_EXE}; run package:portable first`);

  const tmpUd = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-portable-'));
  let hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Portable E2E Landing OK</body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const httpPort = srv.address().port;

  let child = null;
  let meta = null;
  let ws = null;

  try {
    const cdpPort = await getFreePort();
    child = spawn(PORTABLE_EXE, [`--remote-debugging-port=${cdpPort}`], {
      cwd: path.dirname(PORTABLE_EXE),
      env: { ...process.env, ENV_KING_USER_DATA: tmpUd, OPENBROWSER_HEADLESS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((r) => setTimeout(r, 500));
    meta = inspectProcessMetadata(child.pid);
    ws = await connectElectronWs(cdpPort);

    await waitForSelector(ws, '#create-profile');
    await evalUi(ws, `new Promise((r) => setTimeout(r, 1200))`);

    // 1. Navigate Kernels, Accounts, Diagnostics views in packaged EnvKing.exe
    await evalUi(ws, `document.querySelector('.nav[data-view="kernels"]').click()`);
    await waitForSelector(ws, '#kernels-matrix-body tr', 25000);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 300))`);
    const kernelText = await evalUi(ws, `document.getElementById('kernels-matrix-body')?.innerText || ''`);
    assert.ok(kernelText.includes('Google Chrome Stable') && kernelText.includes('官方签名已验证'));

    await evalUi(ws, `document.querySelector('.nav[data-view="diagnostics"]').click()`);
    await waitForSelector(ws, '#diag-run-btn');

    await evalUi(ws, `document.querySelector('.nav[data-view="profiles"]').click()`);
    await waitForSelector(ws, '#create-profile');

    // 2. Create & start real Chrome from packaged EnvKing.exe UI
    await evalUi(ws, `document.getElementById('create-profile').click()`);
    await waitForSelector(ws, '#profile-dialog[open]');
    const targetUrl = `http://127.0.0.1:${httpPort}/portable-test`;
    await evalUi(ws, `(() => {
      const u = document.querySelector('#profile-form input[name="startUrl"]');
      if (u) { u.value = ${JSON.stringify(targetUrl)}; u.dispatchEvent(new Event('input', { bubbles: true })); }
      document.querySelector('#profile-form button[value="default"]').click();
    })()`);
    await waitForSelector(ws, '#profile-table tr[data-profile-id]');
    const profileId = await evalUi(ws, `(() => {
      const rows = [...document.querySelectorAll('#profile-table tr[data-profile-id]')];
      return rows.length ? rows[rows.length - 1].dataset.profileId : null;
    })()`);
    assert.ok(profileId, 'Created profile row must exist in portable UI');
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(profileId)} + '"] [data-action="edit"]').click()`);
    await waitForSelector(ws, '#view-profile-editor.active');
    await evalUi(ws, `(() => {
      const titleEl = document.getElementById('editor-title');
      if (titleEl) { titleEl.value = 'Portable Chrome E2E'; titleEl.dispatchEvent(new Event('input', { bubbles: true })); }
      const urlEl = document.getElementById('editor-start-url');
      urlEl.value = ${JSON.stringify(targetUrl)};
      urlEl.dispatchEvent(new Event('input', { bubbles: true }));
      const infoCb = document.getElementById('editor-show-info-page');
      if (infoCb && infoCb.checked) infoCb.click();
      document.querySelector('#profile-editor-form button[type="submit"]').click();
    })()`);
    await waitForSelector(ws, '#view-profiles.active');
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${profileId}"] [data-action="start"]`);
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(profileId)} + '"] [data-action="start"]').click()`);
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${profileId}"] [data-action="stop"]`);

    const deadline = Date.now() + 15000;
    while (hits.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(hits.some((u) => u.includes('/portable-test')), 'Portable EnvKing.exe must launch real Chrome reaching local server');

    const info = await evalUi(ws, `window.ops.getInfo()`);
    const profRoot = path.join(info.profileRoot, profileId);
    const liveScan = await scanProcessesUsingProfileAsync(profRoot);
    assert.ok(liveScan.pids.length > 0, 'Real Chrome child PID must match isolated profileRoot');
    const idCheck = processIdentity(liveScan.pids[0]);
    assert.ok(/chrome\.exe$/i.test(idCheck.executablePath || ''), `Expected Chrome exe, got ${idCheck.executablePath}`);

    // 3. Stop Chrome cleanly via portable UI
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(profileId)} + '"] [data-action="stop"]').click()`);
    await waitForSelector(ws, `#profile-table tr[data-profile-id="${profileId}"] [data-action="start"]`);
    await new Promise((r) => setTimeout(r, 600));
    const afterStopScan = await scanProcessesUsingProfileAsync(profRoot);
    assert.strictEqual(afterStopScan.pids.filter(isPidAlive).length, 0, 'Portable UI stop must leave zero Chrome processes');

    await evalUi(ws, `window.ops.setCloseAction('exit')`).catch(() => {});
    ws.close();
    ws = null;
    await stopVerifiedPortableElectron(child.pid, meta?.creationTimeMs);
    assert.strictEqual(isPidAlive(child.pid), false, 'Portable EnvKing.exe must exit cleanly');

    console.log('SELFTEST_PORTABLE_E2E PASS');
  } finally {
    try { ws?.close(); } catch (_) {}
    if (child?.pid && isPidAlive(child.pid)) {
      await stopVerifiedPortableElectron(child.pid, meta?.creationTimeMs).catch(() => {});
    }
    await new Promise((resolve) => srv.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 400));
    await fsp.rm(tmpUd, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_PORTABLE_E2E FAIL:', err);
  process.exit(1);
});
