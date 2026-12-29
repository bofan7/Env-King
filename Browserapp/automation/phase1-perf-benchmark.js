#!/usr/bin/env node
'use strict';

/**
 * Phase 1 Full Resource & Timing Benchmark (Scenarios A - E, 3 trials + median).
 *
 * Scenarios:
 *   A. Native Chrome single instance (cold/warm)
 *   B. Native Chrome dual independent --user-data-dir instances
 *   C. Real Env King Electron manager idle (clean launch, exact ready/show/ui/exit timings)
 *   D. Real Env King Electron manager + 1 Chrome environment
 *   E. Real Env King Electron manager + 2 Chrome environments
 *
 * Memory metrics explicitly distinguish:
 *   - privateMb: Win32_Process.PrivatePageCount (non-overlapping private commit per process)
 *   - workingSetMb: Win32_Process.WorkingSetSize (includes shared DLL/code pages across multi-process Chrome)
 * WMI/PowerShell sampler overhead runs outside target trees and is excluded from all sums.
 */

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

const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ELECTRON_EXE = path.resolve(__dirname, '..', 'node_modules', 'desktop-shell', 'dist', 'electron.exe');
const APP_ROOT = path.resolve(__dirname, '..');
const TRIALS = Math.max(1, Number(process.env.ENV_KING_BENCH_TRIALS || 3));
const WIN_INSPECT_EXE = resolveVerifiedWinInspectExe();

function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : Math.round(((nums[mid - 1] + nums[mid]) / 2) * 100) / 100;
}

function summarizeTrials(trials, keys) {
  const out = { trials };
  const med = {};
  for (const k of keys) {
    med[k] = median(trials.map((t) => t[k]));
  }
  out.median = med;
  return out;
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

function createBenchServer() {
  const waiters = new Map();
  const seen = new Map();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/bench') {
      const tag = u.searchParams.get('tag') || 'default';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Env King Bench</title></head><body>
<h1>Env King Benchmark Page (${tag})</h1>
<script>
fetch('/beacon?tag=' + encodeURIComponent(${JSON.stringify(tag)}), { method: 'POST' }).catch(() => {});
</script></body></html>`);
      return;
    }
    if (u.pathname === '/beacon' && req.method === 'POST') {
      const tag = u.searchParams.get('tag') || 'default';
      const ts = Date.now();
      seen.set(tag, ts);
      if (waiters.has(tag)) {
        const resolve = waiters.get(tag);
        waiters.delete(tag);
        resolve(ts);
      }
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return {
    waitFor(tag, timeoutMs = 30000) {
      if (seen.has(tag)) return Promise.resolve(seen.get(tag));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          waiters.delete(tag);
          reject(new Error(`Timeout waiting for beacon ${tag}`));
        }, timeoutMs);
        waiters.set(tag, (ts) => {
          clearTimeout(t);
          resolve(ts);
        });
      });
    },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function queryProcessSnapshot() {
  const out = execFileSync(WIN_INSPECT_EXE, ['--list-procs', 'chrome.exe', 'electron.exe', 'openbrowser-core.exe'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function aggregateGroup(rows) {
  const wsBytes = rows.reduce((a, r) => a + (Number(r.WorkingSetSize) || 0), 0);
  const privBytes = rows.reduce((a, r) => a + (Number(r.PrivatePageCount) || 0), 0);
  const cpuNs100 = rows.reduce((a, r) => a + (Number(r.KernelModeTime) || 0) + (Number(r.UserModeTime) || 0), 0);
  return {
    count: rows.length,
    pids: rows.map((r) => Number(r.ProcessId)),
    workingSetMb: Math.round((wsBytes / (1024 * 1024)) * 10) / 10,
    privateMb: Math.round((privBytes / (1024 * 1024)) * 10) / 10,
    cpuMs: cpuNs100 / 10000,
  };
}

function buildTreePids(rows, rootPid) {
  const set = new Set([Number(rootPid)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of rows) {
      if (set.has(Number(r.ParentProcessId)) && !set.has(Number(r.ProcessId))) {
        set.add(Number(r.ProcessId));
        changed = true;
      }
    }
  }
  return set;
}

function sampleTargets({ electronRootPid = null, chromeMarkers = [] }) {
  const rows = queryProcessSnapshot();
  let electronRows = [];
  if (electronRootPid) {
    const eTree = buildTreePids(rows, electronRootPid);
    electronRows = rows.filter((r) => eTree.has(Number(r.ProcessId)) && /^electron\.exe$/i.test(String(r.Name || '')));
  }
  const lowerMarkers = chromeMarkers.map((m) => path.win32.normalize(String(m)).toLowerCase());
  const chromeRows = rows.filter((r) => {
    if (!/^chrome\.exe$/i.test(String(r.Name || ''))) return false;
    const cmd = String(r.CommandLine || '').toLowerCase();
    return lowerMarkers.some((m) => cmd.includes(m));
  });
  // Separate standalone Rust helper processes if any exist in tree
  const rustRows = rows.filter((r) => /openbrowser-core/i.test(String(r.Name || '')));
  return {
    electron: aggregateGroup(electronRows),
    chrome: aggregateGroup(chromeRows),
    rust: aggregateGroup(rustRows),
    total: aggregateGroup([...electronRows, ...chromeRows, ...rustRows]),
  };
}

async function measureWindowedSample({ electronRootPid = null, chromeMarkers = [], settleMs = 3000, windowMs = 2000, expectElectron = false, expectChrome = false }) {
  await new Promise((r) => setTimeout(r, settleMs));
  const s1 = sampleTargets({ electronRootPid, chromeMarkers });
  const t1 = Date.now();
  await new Promise((r) => setTimeout(r, windowMs));
  const s2 = sampleTargets({ electronRootPid, chromeMarkers });
  const t2 = Date.now();
  if (expectElectron && s2.electron.count === 0) {
    throw new Error('Empty Electron process sample detected; refusing to report 0 MB');
  }
  if (expectChrome && s2.chrome.count === 0) {
    throw new Error('Empty Chrome process sample detected; refusing to report 0 MB');
  }
  const wallMs = Math.max(1, t2 - t1);
  const cores = os.cpus().length || 1;
  const cpuPct = (a, b) => Math.round((Math.max(0, b.cpuMs - a.cpuMs) / (wallMs * cores)) * 10000) / 100;
  return {
    electronCount: s2.electron.count,
    electronPrivateMb: s2.electron.privateMb,
    electronWorkingSetMb: s2.electron.workingSetMb,
    electronCpuPercent: cpuPct(s1.electron, s2.electron),
    chromeCount: s2.chrome.count,
    chromePrivateMb: s2.chrome.privateMb,
    chromeWorkingSetMb: s2.chrome.workingSetMb,
    chromeCpuPercent: cpuPct(s1.chrome, s2.chrome),
    rustHelperCount: s2.rust.count,
    totalCount: s2.total.count,
    totalPrivateMb: s2.total.privateMb,
    totalWorkingSetMb: s2.total.workingSetMb,
    totalCpuPercent: cpuPct(s1.total, s2.total),
  };
}

async function stopOwnedChrome(pid, creationTimeMs, userDataDir) {
  if (!pid || !isPidAlive(pid)) return;
  const identityOpts = {
    expectedExecutables: [CHROME_EXE],
    expectedUserDataDir: userDataDir,
    expectedCreationTimeMs: creationTimeMs || null,
    requireCreationTime: Boolean(creationTimeMs),
    requireUserDataDir: true,
  };
  let verified = processIdentity(pid, identityOpts);
  if (!verified.ok && verified.reason === 'unable to inspect process identity') {
    await new Promise((r) => setTimeout(r, 150));
    verified = processIdentity(pid, identityOpts);
  }
  if (!verified.ok) {
    if (verified.reason === 'process is not running' || !isPidAlive(pid)) return;
    throw new Error(`Refusing to stop unverified Chrome PID ${pid}: ${verified.reason}`);
  }
  try {
    execFileSync(WIN_INSPECT_EXE, ['--close-pid', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
  } catch (_) {}
  for (let i = 0; i < 45; i += 1) {
    if (!isPidAlive(pid)) break;
    if (i === 15) {
      try { execFileSync('taskkill.exe', ['/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (isPidAlive(pid)) {
    await killProcessTree(pid, { force: true, ...identityOpts }).catch(() => {});
  }
  for (let i = 0; i < 20; i += 1) {
    const left = sampleTargets({ chromeMarkers: [userDataDir] }).chrome.count;
    if (left === 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function stopOwnedElectron(pid, creationTimeMs) {
  if (!pid || !isPidAlive(pid)) return { exitDurationMs: 0 };
  const identityOpts = {
    expectedExecutables: [ELECTRON_EXE],
    expectedCreationTimeMs: creationTimeMs || null,
    requireCreationTime: Boolean(creationTimeMs),
  };
  let verified = processIdentity(pid, identityOpts);
  if (!verified.ok && verified.reason === 'unable to inspect process identity') {
    await new Promise((r) => setTimeout(r, 150));
    verified = processIdentity(pid, identityOpts);
  }
  if (!verified.ok) {
    if (verified.reason === 'process is not running' || !isPidAlive(pid)) return { exitDurationMs: 0 };
    throw new Error(`Refusing to stop unverified Electron PID ${pid}: ${verified.reason}`);
  }
  const tExit0 = Date.now();
  let forceTriggered = false;
  try {
    execFileSync(WIN_INSPECT_EXE, ['--close-pid', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
  } catch (_) {}
  for (let i = 0; i < 140; i += 1) {
    if (!isPidAlive(pid)) break;
    if (i === 40) {
      try { execFileSync('taskkill.exe', ['/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (isPidAlive(pid)) {
    forceTriggered = true;
    await killProcessTree(pid, { force: true, ...identityOpts }).catch(() => {});
  }
  return { exitDurationMs: Date.now() - tExit0, forceTriggered };
}

function launchTimedElectron(userDataDir, { extraArgs = [] } = {}) {
  const timings = { spawnAtMs: Date.now() };
  const child = spawn(ELECTRON_EXE, [...extraArgs, APP_ROOT], {
    env: {
      ...process.env,
      ENV_KING_USER_DATA: userDataDir,
      ENV_KING_PERF_TIMING: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let creationTimeMs = null;
  const metaPromise = new Promise((resolve) => setTimeout(resolve, 300))
    .then(() => inspectProcessMetadata(child.pid))
    .then((m) => { if (m?.ok && m.creationTimeMs) creationTimeMs = m.creationTimeMs; return m; })
    .catch(() => null);

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      const m = line.match(/\[envking-timing\]\s+([a-z-]+)=(\d+)/);
      if (m) timings[m[1]] = Number(m[2]);
    }
  });

  async function waitUiInteractive(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (timings['ui-interactive']) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!timings['ui-interactive']) throw new Error('Timed out waiting for Electron ui-interactive');
    await metaPromise;
    return {
      creationTimeMs,
      appReadyMs: timings['app-ready'] ? timings['app-ready'] - timings.spawnAtMs : null,
      readyToShowMs: timings['ready-to-show'] ? timings['ready-to-show'] - timings.spawnAtMs : null,
      uiInteractiveMs: timings['ui-interactive'] - timings.spawnAtMs,
    };
  }

  return {
    child,
    waitUiInteractive,
    getCreationTimeMs: () => creationTimeMs,
    getQuitTimings: () => ({
      quitBrowserStopMs: timings['quit-browser-stop'] ?? null,
      quitCleanupDoneMs: timings['quit-cleanup-done'] ?? null,
    }),
  };
}

async function connectElectronRendererWs(debugPort, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await cdp.targets(debugPort);
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'));
      if (page) {
        const ws = await cdp.connect(page.webSocketDebuggerUrl);
        return ws;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out connecting to Electron DevTools page');
}

async function evalInElectron(ws, expression, timeoutMs = 45000) {
  const res = await ws.command('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, timeoutMs);
  if (res?.exceptionDetails) {
    throw new Error(`Renderer eval failed: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res?.result?.value;
}

async function runScenarioA(srv, scratch, origin, trialIdx) {
  const dir = path.join(scratch, `a-${trialIdx}`);
  await fsp.mkdir(dir, { recursive: true });
  const args = (tag) => [
    `--user-data-dir=${dir}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--window-size=1280,820',
    `${origin}/bench?tag=${tag}`,
  ];

  const tCold = Date.now();
  const cold = spawn(CHROME_EXE, args(`a-cold-${trialIdx}`), { stdio: 'ignore' });
  const coldMetaPromise = new Promise((r) => setTimeout(r, 300)).then(() => inspectProcessMetadata(cold.pid));
  try {
    await srv.waitFor(`a-cold-${trialIdx}`, 30000);
    const coldStartMs = Date.now() - tCold;
    await new Promise((r) => setTimeout(r, 1200));
    const coldMeta = await coldMetaPromise;
    await stopOwnedChrome(cold.pid, coldMeta?.creationTimeMs, dir);
    await new Promise((r) => setTimeout(r, 800));

    const tWarm = Date.now();
    const warm = spawn(CHROME_EXE, args(`a-warm-${trialIdx}`), { stdio: 'ignore' });
    const warmMetaPromise = new Promise((r) => setTimeout(r, 300)).then(() => inspectProcessMetadata(warm.pid));
    try {
      await srv.waitFor(`a-warm-${trialIdx}`, 30000);
      const warmStartMs = Date.now() - tWarm;
      const stats = await measureWindowedSample({ chromeMarkers: [dir], expectChrome: true });
      const warmMeta = await warmMetaPromise;
      await stopOwnedChrome(warm.pid, warmMeta?.creationTimeMs, dir);
      await new Promise((r) => setTimeout(r, 500));
      const residualProcesses = sampleTargets({ chromeMarkers: [dir] }).chrome.count;
      return {
        coldStartMs,
        warmStartMs,
        processCount: stats.chromeCount,
        privateMb: stats.chromePrivateMb,
        workingSetMb: stats.chromeWorkingSetMb,
        idleCpuPercent: stats.chromeCpuPercent,
        residualProcesses,
      };
    } catch (err) {
      const warmMeta = await warmMetaPromise.catch(() => null);
      await stopOwnedChrome(warm.pid, warmMeta?.creationTimeMs, dir).catch(() => {});
      throw err;
    }
  } catch (err) {
    const coldMeta = await coldMetaPromise.catch(() => null);
    await stopOwnedChrome(cold.pid, coldMeta?.creationTimeMs, dir).catch(() => {});
    throw err;
  }
}

async function runScenarioB(srv, scratch, origin, trialIdx) {
  const dir1 = path.join(scratch, `b1-${trialIdx}`);
  const dir2 = path.join(scratch, `b2-${trialIdx}`);
  await fsp.mkdir(dir1, { recursive: true });
  await fsp.mkdir(dir2, { recursive: true });
  const args = (dir, tag) => [
    `--user-data-dir=${dir}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--window-size=1280,820',
    `${origin}/bench?tag=${tag}`,
  ];
  const t0 = Date.now();
  const c1 = spawn(CHROME_EXE, args(dir1, `b1-${trialIdx}`), { stdio: 'ignore' });
  const c2 = spawn(CHROME_EXE, args(dir2, `b2-${trialIdx}`), { stdio: 'ignore' });
  const m1P = new Promise((r) => setTimeout(r, 300)).then(() => inspectProcessMetadata(c1.pid));
  const m2P = new Promise((r) => setTimeout(r, 300)).then(() => inspectProcessMetadata(c2.pid));
  try {
    await Promise.all([srv.waitFor(`b1-${trialIdx}`, 35000), srv.waitFor(`b2-${trialIdx}`, 35000)]);
    const concurrentLaunchMs = Date.now() - t0;
    const stats = await measureWindowedSample({ chromeMarkers: [dir1, dir2], expectChrome: true });
    const [m1, m2] = await Promise.all([m1P, m2P]);
    await Promise.all([
      stopOwnedChrome(c1.pid, m1?.creationTimeMs, dir1),
      stopOwnedChrome(c2.pid, m2?.creationTimeMs, dir2),
    ]);
    await new Promise((r) => setTimeout(r, 500));
    const residualProcesses = sampleTargets({ chromeMarkers: [dir1, dir2] }).chrome.count;
    return {
      concurrentLaunchMs,
      processCount: stats.chromeCount,
      privateMb: stats.chromePrivateMb,
      workingSetMb: stats.chromeWorkingSetMb,
      idleCpuPercent: stats.chromeCpuPercent,
      residualProcesses,
    };
  } catch (err) {
    const [m1, m2] = await Promise.all([m1P.catch(() => null), m2P.catch(() => null)]);
    await stopOwnedChrome(c1.pid, m1?.creationTimeMs, dir1).catch(() => {});
    await stopOwnedChrome(c2.pid, m2?.creationTimeMs, dir2).catch(() => {});
    throw err;
  }
}

async function runScenarioC(scratch, trialIdx) {
  const ud = path.join(scratch, `c-ud-${trialIdx}`);
  const profRoot = path.join(scratch, `c-prof-${trialIdx}`);
  await fsp.mkdir(ud, { recursive: true });
  await fsp.mkdir(profRoot, { recursive: true });
  await fsp.writeFile(path.join(ud, 'openbrowser-local-settings.json'), JSON.stringify({
    profileDataRoot: profRoot,
    closeAction: 'exit',
    browserControlMode: 'standard',
  }), 'utf8');

  const launcher = launchTimedElectron(ud);
  try {
    const timings = await launcher.waitUiInteractive(25000);
    const stats = await measureWindowedSample({
      electronRootPid: launcher.child.pid,
      expectElectron: true,
    });
    const { exitDurationMs } = await stopOwnedElectron(launcher.child.pid, timings.creationTimeMs);
    await new Promise((r) => setTimeout(r, 400));
    const residualProcesses = sampleTargets({ electronRootPid: launcher.child.pid }).total.count;
    return {
      appReadyMs: timings.appReadyMs,
      readyToShowMs: timings.readyToShowMs,
      uiInteractiveMs: timings.uiInteractiveMs,
      exitDurationMs,
      electronCount: stats.electronCount,
      electronPrivateMb: stats.electronPrivateMb,
      electronWorkingSetMb: stats.electronWorkingSetMb,
      electronCpuPercent: stats.electronCpuPercent,
      rustHelperCount: stats.rustHelperCount,
      residualProcesses,
    };
  } catch (err) {
    await stopOwnedElectron(launcher.child.pid, launcher.getCreationTimeMs()).catch(() => {});
    throw err;
  }
}

async function runScenarioDOrE(srv, scratch, origin, envCount, trialIdx) {
  const label = envCount === 1 ? 'd' : 'e';
  const ud = path.join(scratch, `${label}-ud-${trialIdx}`);
  const profRoot = path.join(scratch, `${label}-prof-${trialIdx}`);
  await fsp.mkdir(ud, { recursive: true });
  await fsp.mkdir(profRoot, { recursive: true });
  await fsp.writeFile(path.join(ud, 'openbrowser-local-settings.json'), JSON.stringify({
    profileDataRoot: profRoot,
    closeAction: 'exit',
    browserControlMode: 'standard',
  }), 'utf8');

  const debugPort = await getFreePort();
  const launcher = launchTimedElectron(ud, { extraArgs: [`--remote-debugging-port=${debugPort}`] });
  let ws = null;
  try {
    const timings = await launcher.waitUiInteractive(25000);
    ws = await connectElectronRendererWs(debugPort, 15000);
    await ws.command('Runtime.enable', {}, 5000);

    const ids = [];
    const tags = [];
    const profiles = [];
    for (let i = 1; i <= envCount; i += 1) {
      const id = `bench-${label}-${trialIdx}-${i}`;
      const tag = `${label}-${trialIdx}-${i}`;
      ids.push(id);
      tags.push(tag);
      const saved = await evalInElectron(ws, `window.ops.saveProfile(${JSON.stringify({
        id,
        name: `Bench ${i}`,
        title: `Bench ${i}`,
        browser: 'Google Chrome',
        browserEngineId: 'chrome-stable',
        browserControlMode: 'standard',
        networkMode: 'direct',
        platform: { type: 'other', startUrl: `${origin}/bench?tag=${tag}` },
        advanced: { showInfoPage: false },
      })})`, 15000);
      profiles.push(saved?.profile || saved);
    }

    const tLaunch0 = Date.now();
    await evalInElectron(ws, `(() => {
      window.__benchStartDone = false;
      window.__benchStartError = null;
      Promise.all(${JSON.stringify(profiles)}.map((p) => window.ops.startProfile(p)))
        .then(() => { window.__benchStartDone = true; })
        .catch((err) => { window.__benchStartError = String(err && err.message || err); });
      return true;
    })()`, 10000);
    await Promise.all(tags.map((tag) => srv.waitFor(tag, 35000)));
    const browserLaunchMs = Date.now() - tLaunch0;
    const startErr = await evalInElectron(ws, `window.__benchStartError`, 5000);
    if (startErr) throw new Error(`Electron startProfile failed: ${startErr}`);

    const chromeMarkers = ids.map((id) => path.join(profRoot, id));
    const stats = await measureWindowedSample({
      electronRootPid: launcher.child.pid,
      chromeMarkers,
      expectElectron: true,
      expectChrome: true,
    });

    try { ws.close(); } catch (_) {}
    ws = null;
    const { exitDurationMs, forceTriggered } = await stopOwnedElectron(launcher.child.pid, timings.creationTimeMs);
    const quitTimings = launcher.getQuitTimings();
    await new Promise((r) => setTimeout(r, 800));
    const residual800ms = sampleTargets({ electronRootPid: launcher.child.pid, chromeMarkers }).total.count;
    await new Promise((r) => setTimeout(r, 2200));
    const residual3s = sampleTargets({ electronRootPid: launcher.child.pid, chromeMarkers }).total.count;
    await new Promise((r) => setTimeout(r, 7000));
    const residual10s = sampleTargets({ electronRootPid: launcher.child.pid, chromeMarkers }).total.count;
    return {
      browserLaunchMs,
      exitDurationMs,
      quitBrowserStopMs: quitTimings.quitBrowserStopMs,
      quitCleanupDoneMs: quitTimings.quitCleanupDoneMs,
      forceTriggered,
      ...stats,
      residualAt800ms: residual800ms,
      residualAt3s: residual3s,
      residualAt10s: residual10s,
      residualProcesses: residual10s,
    };
  } catch (err) {
    try { ws?.close(); } catch (_) {}
    await stopOwnedElectron(launcher.child.pid, launcher.getCreationTimeMs()).catch(() => {});
    throw err;
  }
}

async function main() {
  if (!fs.existsSync(ELECTRON_EXE)) {
    throw new Error(`Electron runtime missing at ${ELECTRON_EXE}`);
  }
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-bench-v2-'));
  const srv = createBenchServer();
  const origin = await srv.start();
  const hostMeta = inspectProcessMetadata(process.pid);
  const chromeVerInfo = require('../browser-providers').verifyBrowserBinarySync(CHROME_EXE, { providerId: 'chrome-stable' });

  const trialsA = [];
  const trialsB = [];
  const trialsC = [];
  const trialsD = [];
  const trialsE = [];

  try {
    for (let t = 1; t <= TRIALS; t += 1) {
      console.error(`[bench] trial ${t}/${TRIALS} -> Scenario A (Native Chrome x1)`);
      trialsA.push(await runScenarioA(srv, scratch, origin, t));
      console.error(`[bench] trial ${t}/${TRIALS} -> Scenario B (Native Chrome x2)`);
      trialsB.push(await runScenarioB(srv, scratch, origin, t));
      console.error(`[bench] trial ${t}/${TRIALS} -> Scenario C (Electron Idle)`);
      trialsC.push(await runScenarioC(scratch, t));
      console.error(`[bench] trial ${t}/${TRIALS} -> Scenario D (Electron + 1 Chrome)`);
      trialsD.push(await runScenarioDOrE(srv, scratch, origin, 1, t));
      console.error(`[bench] trial ${t}/${TRIALS} -> Scenario E (Electron + 2 Chrome)`);
      trialsE.push(await runScenarioDOrE(srv, scratch, origin, 2, t));
    }

    const report = {
      chromeVersion: chromeVerInfo?.version || 'unknown',
      chromeExecutable: CHROME_EXE,
      electronVersion: '43.1.1',
      cpuCores: os.cpus().length,
      totalRamGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
      trialCount: TRIALS,
      memoryDefinition: {
        privateMb: 'Win32_Process.PrivatePageCount (non-overlapping private commit per process)',
        workingSetMb: 'Win32_Process.WorkingSetSize (physical RSS; multi-process DLLs like chrome.dll overlap across processes)',
      },
      scenarios: {
        A_nativeChromeSingle: summarizeTrials(trialsA, ['coldStartMs', 'warmStartMs', 'processCount', 'privateMb', 'workingSetMb', 'idleCpuPercent', 'residualProcesses']),
        B_nativeChromeDual: summarizeTrials(trialsB, ['concurrentLaunchMs', 'processCount', 'privateMb', 'workingSetMb', 'idleCpuPercent', 'residualProcesses']),
        C_electronIdle: summarizeTrials(trialsC, ['appReadyMs', 'readyToShowMs', 'uiInteractiveMs', 'exitDurationMs', 'electronCount', 'electronPrivateMb', 'electronWorkingSetMb', 'electronCpuPercent', 'rustHelperCount', 'residualProcesses']),
        D_electronPlus1Chrome: summarizeTrials(trialsD, ['browserLaunchMs', 'exitDurationMs', 'quitBrowserStopMs', 'quitCleanupDoneMs', 'electronCount', 'electronPrivateMb', 'electronWorkingSetMb', 'electronCpuPercent', 'chromeCount', 'chromePrivateMb', 'chromeWorkingSetMb', 'chromeCpuPercent', 'rustHelperCount', 'totalCount', 'totalPrivateMb', 'totalWorkingSetMb', 'totalCpuPercent', 'residualAt800ms', 'residualAt3s', 'residualAt10s', 'residualProcesses']),
        E_electronPlus2Chrome: summarizeTrials(trialsE, ['browserLaunchMs', 'exitDurationMs', 'quitBrowserStopMs', 'quitCleanupDoneMs', 'electronCount', 'electronPrivateMb', 'electronWorkingSetMb', 'electronCpuPercent', 'chromeCount', 'chromePrivateMb', 'chromeWorkingSetMb', 'chromeCpuPercent', 'rustHelperCount', 'totalCount', 'totalPrivateMb', 'totalWorkingSetMb', 'totalCpuPercent', 'residualAt800ms', 'residualAt3s', 'residualAt10s', 'residualProcesses']),
      },
      hostPidVerified: Boolean(hostMeta?.ok),
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await srv.stop().catch(() => {});
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
