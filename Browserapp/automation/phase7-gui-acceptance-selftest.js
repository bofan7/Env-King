'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { inspectProcessMetadata, processIdentity, killProcessTree } = require('./protocol/cross-platform');
const { resolveVerifiedWinInspectExe } = require('../native/win-inspect-client');
const { isPidAlive } = require('./isolation');

const APP_ROOT = path.resolve(__dirname, '..');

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

function resolveElectronBinary() {
  const ds = require('desktop-shell');
  if (typeof ds === 'string' && fs.existsSync(ds)) return ds;
  if (ds?.electronPath && fs.existsSync(ds.electronPath)) return ds.electronPath;
  throw new Error('Cannot resolve Electron runtime binary');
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
  if (!pageTarget) throw new Error('Timed out waiting for Electron page target');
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
  }, 20000);
  if (res?.exceptionDetails) {
    throw new Error(`GUI eval error: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res?.result?.value;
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
  throw new Error(`GUI selector timeout: ${selector}`);
}

async function stopVerifiedElectron(electronBin, pid, creationTimeMs) {
  if (!pid || !isPidAlive(pid)) return;
  const idOpts = {
    expectedExecutables: [electronBin],
    expectedCreationTimeMs: creationTimeMs || null,
    requireCreationTime: true,
    requireUserDataDir: false,
  };
  const check = processIdentity(pid, idOpts);
  if (!check.ok) {
    if (check.reason === 'process is not running') return;
    throw new Error(`Refusing to stop unverified Electron PID ${pid}: ${check.reason}`);
  }
  try {
    const winInspect = resolveVerifiedWinInspectExe();
    execFileSync(winInspect, ['--close-pid', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
  } catch (_) {}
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

async function run() {
  const electronBin = resolveElectronBinary();
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p7-gui-'));
  const tmpUd = path.join(tmpBase, 'userdata');
  const fakeAppData = path.join(tmpBase, 'fake-appdata');
  const legacySrcDir = path.join(fakeAppData, 'OpenBrowser');
  await fsp.mkdir(tmpUd, { recursive: true });
  await fsp.mkdir(path.join(legacySrcDir, 'browser-profiles-v2', 'leg-gui-1', 'Default'), { recursive: true });
  await fsp.writeFile(
    path.join(legacySrcDir, 'openbrowser-engine.json'),
    JSON.stringify({ profiles: [{ id: 'leg-gui-1', name: 'Legacy GUI Profile', startUrl: 'https://example.org' }] }),
  );
  await fsp.writeFile(
    path.join(legacySrcDir, 'browser-profiles-v2', 'leg-gui-1', 'Default', 'Bookmarks'),
    JSON.stringify({ version: 1, roots: { bookmark_bar: { type: 'folder', name: 'Bar', children: [{ type: 'url', name: 'Example', url: 'https://example.org' }] } } }),
  );

  let child = null;
  let meta = null;
  let ws = null;

  try {
    const cdpPort = await getFreePort();
    child = spawn(electronBin, [`--remote-debugging-port=${cdpPort}`, APP_ROOT], {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        ENV_KING_USER_DATA: tmpUd,
        APPDATA: fakeAppData,
        OPENBROWSER_HEADLESS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((r) => setTimeout(r, 500));
    meta = inspectProcessMetadata(child.pid);
    ws = await connectElectronWs(cdpPort);

    await waitForSelector(ws, '#create-profile');
    await evalUi(ws, `new Promise((r) => setTimeout(r, 900))`);

    // 1. Create environment via GUI
    await evalUi(ws, `document.getElementById('create-profile').click()`);
    await waitForSelector(ws, '#profile-dialog[open]');
    await evalUi(ws, `document.querySelector('#profile-form button[value="default"]').click()`);
    await waitForSelector(ws, '#profile-table tr[data-profile-id]');
    const profileId = await evalUi(ws, `(() => {
      const rows = [...document.querySelectorAll('#profile-table tr[data-profile-id]')];
      return rows.length ? rows[rows.length - 1].dataset.profileId : null;
    })()`);
    assert.ok(profileId, 'Created profile must appear in table');

    // 2. Bind account in editor + test unified Clear Cache & Cookies button in GUI
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(profileId)} + '"] [data-action="edit"]').click()`);
    await waitForSelector(ws, '#view-profile-editor.active');
    await evalUi(ws, `(() => {
      const userEl = document.getElementById('editor-platform-user');
      if (userEl) { userEl.value = 'gui-acct@example.test'; userEl.dispatchEvent(new Event('input', { bubbles: true })); }
      document.querySelector('#profile-editor-form button[type="submit"]').click();
    })()`);
    await waitForSelector(ws, '#view-profiles.active');

    // Re-open editor to click #editor-clear-cache-cookie + confirm modal
    await evalUi(ws, `document.querySelector('#profile-table tr[data-profile-id="' + ${JSON.stringify(profileId)} + '"] [data-action="edit"]').click()`);
    await waitForSelector(ws, '#view-profile-editor.active');
    await evalUi(ws, `document.getElementById('editor-clear-cache-cookie').click()`);
    await waitForSelector(ws, '#app-confirm-dialog[open]');
    await evalUi(ws, `document.getElementById('app-confirm-submit').click()`);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 500))`);
    const toastAfterClear = await evalUi(ws, `document.getElementById('toast')?.textContent || ''`);
    assert.ok(toastAfterClear.includes('缓存及 Cookie 已清除'), `Expected clear toast, got: ${toastAfterClear}`);
    await evalUi(ws, `document.getElementById('editor-back').click()`);
    await waitForSelector(ws, '#view-profiles.active');

    // 3. Run offline privacy diagnostics in Diagnostics view
    await evalUi(ws, `document.querySelector('.nav[data-view="diagnostics"]').click()`);
    await waitForSelector(ws, '#diag-run-btn');
    for (let i = 0; i < 40; i += 1) {
      const hasOpt = await evalUi(ws, `[...document.querySelectorAll('#diag-profile-select option')].some((o) => o.value === ${JSON.stringify(profileId)})`);
      if (hasOpt) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    await evalUi(ws, `(() => {
      const sel = document.getElementById('diag-profile-select');
      if (sel) sel.value = ${JSON.stringify(profileId)};
    })()`);
    await evalUi(ws, `document.getElementById('diag-run-btn').click()`);
    try {
      await waitForSelector(ws, '#diag-findings-body tr', 35000);
    } catch (diagWaitErr) {
      const diagDebug = await evalUi(ws, `({ toast: document.getElementById('toast')?.textContent, summary: document.getElementById('diag-result-summary')?.textContent, selVal: document.getElementById('diag-profile-select')?.value, rows: document.querySelectorAll('#diag-findings-body tr').length })`);
      throw new Error(`${diagWaitErr.message} | debug=${JSON.stringify(diagDebug)}`);
    }
    const diagText = await evalUi(ws, `document.getElementById('diag-findings-body')?.innerText || ''`);
    assert.ok(diagText.includes('headless-temp-browser'), 'Diagnostics table must explicitly show headless-temp-browser provenance');
    assert.ok(diagText.includes('manager-process'), 'Diagnostics table must explicitly show manager-process provenance');

    // 4. Legacy migration -> rollback preview + CANCEL -> confirm SAFE rollback
    await evalUi(ws, `document.querySelector('.nav[data-view="system"]').click()`);
    await waitForSelector(ws, '#migration-detect-btn');
    await evalUi(ws, `document.getElementById('migration-detect-btn').click()`);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 400))`);
    const detectedTxt = await evalUi(ws, `document.getElementById('migration-detected-summary')?.textContent || ''`);
    assert.ok(detectedTxt.includes('JSON=1'), `Expected detected synthetic JSON=1, got: ${detectedTxt}`);

    await evalUi(ws, `document.getElementById('migration-run-btn').click()`);
    await waitForSelector(ws, '#migration-history-list li button', 15000);

    // Click Rollback -> MUST show confirmation modal -> Click Cancel -> migrated item MUST NOT roll back!
    await evalUi(ws, `document.querySelector('#migration-history-list li button').click()`);
    await waitForSelector(ws, '#app-confirm-dialog[open]');
    const confirmMsg = await evalUi(ws, `document.getElementById('app-confirm-message')?.textContent || ''`);
    assert.ok(confirmMsg.includes('leg-gui-1') && confirmMsg.includes('migration-trash'), `Confirm modal must list scope & trash path, got: ${confirmMsg}`);
    await evalUi(ws, `document.getElementById('app-confirm-cancel').click()`);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 300))`);
    const stillHasRollbackBtn = await evalUi(ws, `Boolean(document.querySelector('#migration-history-list li button'))`);
    assert.strictEqual(stillHasRollbackBtn, true, 'Canceling rollback modal must NOT execute rollback');

    // Click Rollback again -> Confirm Submit -> verifies rollback completes & trash dir holds recoverable copy
    await evalUi(ws, `document.querySelector('#migration-history-list li button').click()`);
    await waitForSelector(ws, '#app-confirm-dialog[open]');
    await evalUi(ws, `document.getElementById('app-confirm-submit').click()`);
    await evalUi(ws, `new Promise((r) => setTimeout(r, 700))`);
    const histAfterRb = await evalUi(ws, `document.getElementById('migration-history-list')?.innerText || ''`);
    assert.ok(histAfterRb.includes('已回滚'), `Expected rolled_back status in history list, got: ${histAfterRb}`);
    assert.ok(fs.existsSync(path.join(tmpUd, 'migration-trash')), 'Recoverable migration-trash directory must exist after safe rollback');

    await evalUi(ws, `window.ops.setCloseAction('exit')`).catch(() => {});
    ws.close();
    ws = null;
    await stopVerifiedElectron(electronBin, child.pid, meta?.creationTimeMs);
    assert.strictEqual(isPidAlive(child.pid), false, 'Electron must exit cleanly');

    console.log('SELFTEST_PHASE7_GUI_ACCEPTANCE PASS');
  } finally {
    try { ws?.close(); } catch (_) {}
    if (child?.pid && isPidAlive(child.pid)) {
      await stopVerifiedElectron(electronBin, child.pid, meta?.creationTimeMs).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 400));
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_PHASE7_GUI_ACCEPTANCE FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
