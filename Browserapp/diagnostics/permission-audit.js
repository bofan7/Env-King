'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { buildDiagnosticsHtml } = require('./browser-information');
const { inspectProfileStorageIsolation } = require('./storage-isolation');
const { inspectProfileNetworkPrivacy } = require('./network-diagnostics');
const { stopVerifiedBrowserProcess } = require('../browser-providers/browser-provider');
const { ensureKernelReadyForLaunch } = require('../automation/browser-kernel');
const { inspectProcessMetadataAsync } = require('../automation/protocol/cross-platform');

const DIAG_STATES = Object.freeze({
  OK: '正常',
  VISIBLE: '信息可见',
  BLOCKED: '权限已阻止',
  RISK: '存在隐私风险',
  UNSUPPORTED: '不支持',
  UNVERIFIED: '无法验证',
});

function classifyDiagnosticsFindings(probe, storageIsolation, networkDiag) {
  const items = [];
  const push = (category, key, label, value, status, detail = '') => {
    items.push({ category, key, label, value, status, detail });
  };

  if (probe?.basic) {
    push('浏览器信息', 'userAgent', 'User-Agent', probe.basic.userAgent || '-', DIAG_STATES.VISIBLE, '标准网页可读字段');
    push('浏览器信息', 'language', '语言与时区', `${probe.basic.language || '-'} / ${probe.basic.timeZone || '-'}`, DIAG_STATES.VISIBLE);
    push('浏览器信息', 'dnt_gpc', 'DNT / GPC 隐私信号', `DNT=${probe.basic.doNotTrack ?? 'unset'}, GPC=${probe.basic.globalPrivacyControl ?? 'unsupported'}`, probe.basic.globalPrivacyControl === null ? DIAG_STATES.UNSUPPORTED : DIAG_STATES.OK);
  }
  if (probe?.display) {
    push('显示设备', 'screen', '屏幕分辨率 / DPR', `${probe.display.screenWidth}x${probe.display.screenHeight} @ ${probe.display.devicePixelRatio}x`, DIAG_STATES.VISIBLE);
  }
  if (probe?.hardware) {
    push('硬件公开信息', 'cpu_mem', 'CPU 核心 / 内存提示', `${probe.hardware.hardwareConcurrency ?? '-'} cores / ${probe.hardware.deviceMemoryGb ?? '-'} GB`, DIAG_STATES.VISIBLE);
    const wgl = probe.hardware.webgl || {};
    push('硬件公开信息', 'webgl', 'WebGL 渲染器', wgl.unmaskedRenderer || wgl.renderer || '不可用', wgl.supported ? DIAG_STATES.VISIBLE : DIAG_STATES.UNSUPPORTED);
    push('硬件公开信息', 'webgpu', 'WebGPU 支持', probe.hardware.webgpuSupported ? '支持' : '不支持', probe.hardware.webgpuSupported ? DIAG_STATES.VISIBLE : DIAG_STATES.UNSUPPORTED);
  }
  if (probe?.privacyApis) {
    const canvas = probe.privacyApis.canvas || {};
    push('浏览器隐私特征', 'canvas', 'Canvas 像素读取', canvas.readable ? `可读 (${canvas.byteLength} chars)` : `受限 (${canvas.reason || 'blocked'})`, canvas.readable ? DIAG_STATES.VISIBLE : DIAG_STATES.BLOCKED);
    const audio = probe.privacyApis.audio || {};
    push('浏览器隐私特征', 'audio', 'AudioContext 可用性', audio.supported ? `可用 (${audio.sampleRate || '-'} Hz)` : '不可用', audio.supported ? DIAG_STATES.VISIBLE : DIAG_STATES.UNSUPPORTED);
    const st = probe.privacyApis.storage || {};
    push('网站存储支持', 'storage', 'Cookie / LocalStorage / IndexedDB', `Cookie=${st.cookieEnabled}, LS=${st.localStorage}, IDB=${st.indexedDB}`, st.cookieEnabled && st.localStorage ? DIAG_STATES.OK : DIAG_STATES.BLOCKED);

    const perms = probe.privacyApis.permissions?.states || {};
    const permSummary = Object.entries(perms).map(([k, v]) => `${k}:${v}`).join(', ') || 'unsupported';
    const hasPromptOrDenied = Object.values(perms).every((v) => v === 'denied' || v === 'prompt' || v === 'unsupported');
    push('网站权限', 'permissions', '定位 / 通知 / 音视频权限', permSummary, hasPromptOrDenied ? DIAG_STATES.OK : DIAG_STATES.RISK);

    const rtc = probe.privacyApis.webrtc || {};
    let rtcState = DIAG_STATES.UNSUPPORTED;
    if (rtc.supported) {
      if (rtc.hasHostCandidate && !rtc.hasMdnsCandidate) {
        rtcState = networkDiag?.networkMode === 'proxy' ? DIAG_STATES.RISK : DIAG_STATES.VISIBLE;
      } else if (rtc.hasMdnsCandidate || !rtc.candidateTypes?.length) {
        rtcState = DIAG_STATES.OK;
      } else {
        rtcState = DIAG_STATES.VISIBLE;
      }
    }
    push('网络隐私', 'webrtc', 'WebRTC ICE 本地探测', rtc.supported ? (rtc.candidateTypes?.join(', ') || '无候选露出') : '不支持', rtcState);
  }

  if (storageIsolation) {
    const dirOk = storageIsolation.isolatedDirectory;
    const lockOk = !storageIsolation.lockState?.alive || storageIsolation.lockState?.status === '正常';
    push(
      '目录隔离',
      'isolation',
      '环境目录与互斥锁隔离',
      `目录唯一=${dirOk}, 锁状态=${storageIsolation.lockState?.status || '正常'}`,
      dirOk && lockOk ? DIAG_STATES.OK : DIAG_STATES.RISK,
      storageIsolation.isolationIssues?.join('; ') || '',
    );
  }

  if (networkDiag) {
    push(
      '网络隐私',
      'dns_external',
      'DNS 与外部 IP 状态',
      `本地DNS=${networkDiag.localDns?.status}, 公网IP=${networkDiag.externalIp?.ip || networkDiag.externalIp?.status}`,
      networkDiag.externalIp?.tested ? DIAG_STATES.VISIBLE : DIAG_STATES.OK,
      networkDiag.externalIp?.note || '',
    );
  }

  return items;
}

class DiagnosticHistoryStore {
  constructor(baseDir) {
    this.baseDir = path.join(String(baseDir || ''), 'diagnostic-reports');
  }

  _fileFor(profileId) {
    const safe = String(profileId || '').replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.baseDir, `${safe}.json`);
  }

  async list(profileId) {
    const file = this._fileFor(profileId);
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  async append(profileId, report) {
    await fsp.mkdir(this.baseDir, { recursive: true });
    const existing = await this.list(profileId);
    const next = [report, ...existing].slice(0, 30);
    await fsp.writeFile(this._fileFor(profileId), JSON.stringify(next, null, 2), 'utf8');
    return report;
  }

  diffReports(reportA, reportB) {
    if (!reportA || !reportB) return [];
    const mapA = new Map((reportA.items || []).map((it) => [it.key, it]));
    const mapB = new Map((reportB.items || []).map((it) => [it.key, it]));
    const keys = new Set([...mapA.keys(), ...mapB.keys()]);
    const diffs = [];
    for (const key of keys) {
      const a = mapA.get(key);
      const b = mapB.get(key);
      const changed = (a?.value !== b?.value) || (a?.status !== b?.status);
      diffs.push({
        key,
        label: b?.label || a?.label || key,
        leftValue: a?.value ?? null,
        leftStatus: a?.status ?? null,
        rightValue: b?.value ?? null,
        rightStatus: b?.status ?? null,
        changed,
      });
    }
    return diffs;
  }
}

/**
 * Run a real verified browser diagnostic capture against a stopped profile's isolated directory.
 */
async function runRealProfileDiagnosticCapture(options = {}) {
  const {
    profile,
    profileRoot,
    browser,
    allowExternalIpCheck = false,
    ipEndpoint = null,
    headless = true,
    timeoutMs = 20000,
    allProfiles = [],
    profileDataRoot = null,
    running = false,
  } = options;

  if (!profile?.id) throw new Error('Profile ID is required for diagnostics');
  if (!browser?.path) throw new Error('Verified browser binary is required for diagnostics');
  if (!profileRoot) throw new Error('Isolated profileRoot is required for diagnostics');

  const storageIsolation = await inspectProfileStorageIsolation({
    profileId: profile.id,
    profileDataRoot,
    profileRoot,
    allProfiles,
    running,
  });
  const networkDiag = await inspectProfileNetworkPrivacy(profile, {
    allowExternalCheck: Boolean(allowExternalIpCheck),
    ipEndpoint,
  });

  if (running) {
    const items = classifyDiagnosticsFindings(null, storageIsolation, networkDiag);
    return {
      id: `diag-${Date.now().toString(36)}`,
      profileId: profile.id,
      profileName: profile.name || profile.id,
      capturedAt: new Date().toISOString(),
      mode: 'storage-and-network-only',
      browserVersion: browser.version || null,
      browserProvider: browser.providerId || browser.source || 'chrome-stable',
      note: '当前环境正在运行中；为遵守 Chromium 单目录互斥锁，未重复启动进程。请关闭窗口后点击「执行完整真实检测」以采集完整 Web API 指纹。',
      probe: null,
      storageIsolation,
      networkDiag,
      items,
    };
  }

  await ensureKernelReadyForLaunch(browser);

  const runId = crypto.randomBytes(6).toString('hex');
  let capturedProbe = null;
  let resolveProbe = null;
  const probePromise = new Promise((resolve) => {
    resolveProbe = resolve;
  });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/diag') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buildDiagnosticsHtml({ runId, profileId: profile.id, collectPath: `/collect?run=${runId}` }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/collect' && u.searchParams.get('run') === runId) {
      let body = '';
      req.on('data', (chunk) => {
        if (body.length < 512 * 1024) body += chunk.toString('utf8');
      });
      req.on('end', () => {
        try {
          capturedProbe = JSON.parse(body);
        } catch (_) {}
        res.writeHead(204);
        res.end();
        resolveProbe(capturedProbe);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const targetUrl = `http://127.0.0.1:${port}/diag`;
  const args = [
    `--user-data-dir=${profileRoot}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    ...(headless ? ['--headless=new', '--disable-gpu'] : []),
    targetUrl,
  ];
  if (profile.language) args.push(`--lang=${String(profile.language).split(',')[0].trim()}`);

  const child = spawn(browser.path, args, {
    detached: process.platform !== 'win32',
    windowsHide: Boolean(headless),
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  let creationTimeMs = null;
  const metaPromise = inspectProcessMetadataAsync(child.pid)
    .then((m) => {
      if (m?.ok && m.creationTimeMs) creationTimeMs = m.creationTimeMs;
      return m;
    })
    .catch(() => null);

  try {
    await Promise.race([
      probePromise,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } finally {
    await metaPromise;
    await stopVerifiedBrowserProcess({
      child,
      pid: child.pid,
      root: profileRoot,
      executablePath: browser.path,
      profileId: profile.id,
      creationTimeMs,
    }).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }

  const items = classifyDiagnosticsFindings(capturedProbe, storageIsolation, networkDiag);
  return {
    id: `diag-${runId}`,
    profileId: profile.id,
    profileName: profile.name || profile.id,
    capturedAt: new Date().toISOString(),
    mode: capturedProbe ? 'real-browser-verified' : 'capture-timeout',
    browserVersion: browser.version || null,
    browserProvider: browser.providerId || browser.source || 'chrome-stable',
    probe: capturedProbe,
    storageIsolation,
    networkDiag,
    items,
  };
}

module.exports = {
  DIAG_STATES,
  classifyDiagnosticsFindings,
  DiagnosticHistoryStore,
  runRealProfileDiagnosticCapture,
};
