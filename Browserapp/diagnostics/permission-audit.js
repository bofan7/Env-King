'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { buildDiagnosticsHtml } = require('./browser-information');
const { inspectProfileStorageIsolation } = require('./storage-isolation');
const { inspectProfileNetworkPrivacy } = require('./network-diagnostics');
const { stopVerifiedBrowserProcess } = require('../browser-providers/browser-provider');
const { ensureKernelReadyForLaunch } = require('../automation/browser-kernel');
const { acquireProfileLock, releaseProfileLock } = require('../automation/isolation');
const { inspectProcessMetadataAsync } = require('../automation/protocol/cross-platform');

const DIAG_STATES = Object.freeze({
  OK: '正常',
  VISIBLE: '信息可见',
  BLOCKED: '权限已阻止',
  RISK: '存在隐私风险',
  UNSUPPORTED: '不支持',
  UNVERIFIED: '无法验证',
});

function buildEvidenceItem(fields) {
  return {
    category: fields.category,
    key: fields.key,
    label: fields.label,
    value: fields.value,
    status: fields.status,
    detail: fields.detail || '',
    evidence: {
      target: fields.target || fields.key,
      source: fields.source || 'envking-diagnostics',
      sourceKind: fields.sourceKind || 'unverified',
      capturedAt: fields.capturedAt || new Date().toISOString(),
      executionEnvironment: fields.executionEnvironment || 'unknown',
      browserVersion: fields.browserVersion || null,
      headless: Boolean(fields.headless),
      visibleWindow: Boolean(fields.visibleWindow),
      usesExternalNetwork: Boolean(fields.usesExternalNetwork),
      trustScope: fields.trustScope || 'limited',
      limitations: fields.limitations || '',
    },
  };
}

function classifyDiagnosticsFindings(probe, storageIsolation, networkDiag, meta = {}) {
  const items = [];
  const execMode = meta.sourceKind || (probe ? (meta.headless ? 'headless-temp-browser' : 'live-browser-page') : 'profile-config');
  const browserVersion = meta.browserVersion || null;
  const headless = Boolean(meta.headless);
  const visibleWindow = Boolean(meta.visibleWindow);
  const capturedAt = probe?.capturedAt || meta.capturedAt || new Date().toISOString();

  const browserCtx = {
    source: 'local-127.0.0.1-web-api-probe',
    sourceKind: execMode,
    capturedAt,
    executionEnvironment: headless ? 'Chromium Headless' : 'Chromium Visible Window',
    browserVersion,
    headless,
    visibleWindow,
    usesExternalNetwork: false,
    trustScope: meta.usingTemporaryDir ? 'ephemeral-temp-dir' : 'isolated-profile-dir',
  };

  if (probe?.basic) {
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '浏览器信息',
      key: 'userAgent',
      label: 'User-Agent',
      value: probe.basic.userAgent || '-',
      status: DIAG_STATES.VISIBLE,
      detail: `${browserCtx.sourceKind}`,
      limitations: meta.usingTemporaryDir ? '来自临时诊断目录的浏览器实例，不含用户已有Cookie。' : '',
    }));
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '浏览器信息',
      key: 'language',
      label: '语言与时区',
      value: `${probe.basic.language || '-'} / ${probe.basic.timeZone || '-'}`,
      status: DIAG_STATES.VISIBLE,
    }));
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '浏览器信息',
      key: 'dnt_gpc',
      label: 'DNT / GPC 隐私信号',
      value: `DNT=${probe.basic.doNotTrack ?? 'unset'}, GPC=${probe.basic.globalPrivacyControl ?? 'unsupported'}`,
      status: probe.basic.globalPrivacyControl === null ? DIAG_STATES.UNSUPPORTED : DIAG_STATES.OK,
    }));
  }

  if (probe?.display) {
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '显示设备',
      key: 'screen',
      label: '屏幕分辨率 / DPR',
      value: `${probe.display.screenWidth}x${probe.display.screenHeight} @ ${probe.display.devicePixelRatio}x`,
      status: DIAG_STATES.VISIBLE,
      limitations: headless ? '无头模式下屏幕与窗口视口尺寸为默认合成尺寸，不代表可见桌面窗口实际分辨率。' : '',
    }));
  }

  if (probe?.hardware) {
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '硬件公开信息',
      key: 'cpu_mem',
      label: 'CPU 核心 / 内存提示',
      value: `${probe.hardware.hardwareConcurrency ?? '-'} cores / ${probe.hardware.deviceMemoryGb ?? '-'} GB`,
      status: DIAG_STATES.VISIBLE,
    }));
    const wgl = probe.hardware.webgl || {};
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '硬件公开信息',
      key: 'webgl',
      label: 'WebGL 渲染器',
      value: wgl.unmaskedRenderer || wgl.renderer || '不可用',
      status: wgl.supported ? DIAG_STATES.VISIBLE : DIAG_STATES.UNSUPPORTED,
      limitations: headless ? '无头诊断启动参数包含 --disable-gpu，此处观测为软件渲染（SwiftShader），不同于日常可见硬件 GPU 窗口。' : '',
    }));
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '硬件公开信息',
      key: 'webgpu',
      label: 'WebGPU 支持',
      value: probe.hardware.webgpuSupported ? '支持' : '不支持',
      status: probe.hardware.webgpuSupported ? DIAG_STATES.VISIBLE : DIAG_STATES.UNSUPPORTED,
      limitations: headless ? '无头禁 GPU 模式下 WebGPU 通常不可用。' : '',
    }));
  }

  if (probe?.privacyApis) {
    const canvas = probe.privacyApis.canvas || {};
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '浏览器隐私特征',
      key: 'canvas',
      label: 'Canvas 像素读取',
      value: canvas.readable ? `可读 (${canvas.byteLength} chars)` : `受限 (${canvas.reason || 'blocked'})`,
      status: canvas.readable ? DIAG_STATES.VISIBLE : DIAG_STATES.BLOCKED,
    }));
    const audio = probe.privacyApis.audio || {};
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '浏览器隐私特征',
      key: 'audio',
      label: 'AudioContext 可用性',
      value: audio.supported ? `可用 (${audio.sampleRate || '-'} Hz)` : '不可用',
      status: audio.supported ? DIAG_STATES.VISIBLE : DIAG_STATES.UNSUPPORTED,
    }));
    const st = probe.privacyApis.storage || {};
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '网站存储支持',
      key: 'storage',
      label: 'Cookie / LocalStorage / IndexedDB',
      value: `Cookie=${st.cookieEnabled}, LS=${st.localStorage}, IDB=${st.indexedDB}`,
      status: st.cookieEnabled && st.localStorage ? DIAG_STATES.OK : DIAG_STATES.BLOCKED,
    }));
    const perms = probe.privacyApis.permissions?.states || {};
    const permSummary = Object.entries(perms).map(([k, v]) => `${k}:${v}`).join(', ') || 'unsupported';
    const hasPromptOrDenied = Object.values(perms).every((v) => v === 'denied' || v === 'prompt' || v === 'unsupported');
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '网站权限',
      key: 'permissions',
      label: '定位 / 通知 / 音视频权限',
      value: permSummary,
      status: hasPromptOrDenied ? DIAG_STATES.OK : DIAG_STATES.RISK,
      limitations: meta.usingTemporaryDir ? '临时诊断目录的默认站点权限，不反映用户在日常工作区目录已手动授予的权限。' : '',
    }));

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
    items.push(buildEvidenceItem({
      ...browserCtx,
      category: '网络隐私',
      key: 'webrtc',
      label: 'WebRTC ICE 本地探测',
      value: rtc.supported ? (rtc.candidateTypes?.join(', ') || '无候选露出') : '不支持',
      status: rtcState,
      limitations: '仅本地 ICE 无 STUN 测试（iceServers: []），未探测公网 STUN 反射地址。',
    }));
  }

  if (storageIsolation) {
    const dirOk = Boolean(storageIsolation.isolatedDirectory)
      && (!Array.isArray(storageIsolation.isolationIssues) || storageIsolation.isolationIssues.length === 0);
    const lockRawStatus = storageIsolation.lockState?.status || '正常';
    const lockBroken = lockRawStatus === '隔离异常';
    const lockOk = !lockBroken && (lockRawStatus === '正常' || (lockRawStatus === '信息可见' && storageIsolation.lockState?.alive));
    const isoStatus = (dirOk && lockOk)
      ? DIAG_STATES.OK
      : (lockBroken || (storageIsolation.isolationIssues?.length > 0) ? DIAG_STATES.RISK : DIAG_STATES.UNVERIFIED);
    items.push(buildEvidenceItem({
      category: '目录隔离',
      key: 'isolation',
      label: '环境目录与互斥锁隔离',
      value: `目录唯一=${dirOk}, 锁状态=${lockRawStatus}`,
      status: isoStatus,
      detail: storageIsolation.isolationIssues?.join('; ') || '',
      source: 'filesystem-isolation-audit',
      sourceKind: 'profile-config',
      executionEnvironment: 'Node.js Main Process',
      trustScope: 'local-filesystem',
    }));
  }

  if (networkDiag) {
    const dnsOk = networkDiag.localDns?.resolved === true;
    const dnsFailed = networkDiag.localDns?.resolved === false;
    const extTested = Boolean(networkDiag.externalIp?.tested);
    const extValid = Boolean(extTested && networkDiag.externalIp?.ip);
    const extFailed = Boolean(extTested && !networkDiag.externalIp?.ip);
    const proxyFailed = Boolean(networkDiag.proxyTcpReachability?.tested && networkDiag.proxyTcpReachability?.ok === false);
    let netStatus = DIAG_STATES.OK;
    if (dnsFailed || extFailed) {
      netStatus = DIAG_STATES.UNVERIFIED;
    } else if (proxyFailed) {
      netStatus = DIAG_STATES.RISK;
    } else if (extValid) {
      netStatus = DIAG_STATES.VISIBLE;
    } else if (!dnsOk) {
      netStatus = DIAG_STATES.UNVERIFIED;
    }
    items.push(buildEvidenceItem({
      category: '网络隐私',
      key: 'dns_external',
      label: '宿主 DNS 与管理器外部 IP 检查',
      value: `宿主DNS=${networkDiag.localDns?.status}${dnsFailed ? ' (失败)' : ''}, 管理器IP=${networkDiag.externalIp?.ip || networkDiag.externalIp?.status}`,
      status: netStatus,
      detail: networkDiag.externalIp?.error
        ? `${networkDiag.externalIp.note || ''} (${networkDiag.externalIp.error})`.trim()
        : (networkDiag.localDns?.error ? `DNS错误: ${networkDiag.localDns.error}` : (networkDiag.externalIp?.note || '')),
      source: networkDiag.externalIp?.source || 'manager-node-process',
      sourceKind: 'manager-process',
      executionEnvironment: 'Node.js Manager Process',
      usesExternalNetwork: extTested,
      trustScope: 'manager-process-only',
      limitations: '管理器进程测得的 DNS/IP 仅反映宿主机或管理器自身，不能替代目标隔离浏览器工作区的真实代理出口。',
    }));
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
 * Run unified, locked diagnostic capture using BrowserProvider (not raw bypass spawn).
 * - By default uses a clean temporary diagnostic dir (`useTemporaryDir: true`) so user profile directory is NEVER mutated!
 * - If `useTemporaryDir: false`, acquires the profile's exclusive filesystem lock and requires no running/starting/stopping/deleting state.
 * - Never swallows process termination failures (`cleanupError` surfaced cleanly).
 */
async function runRealProfileDiagnosticCapture(options = {}) {
  const {
    profile,
    profileRoot,
    browser,
    provider = null,
    allowExternalIpCheck = false,
    ipEndpoint = null,
    headless = true,
    useTemporaryDir = true,
    timeoutMs = 20000,
    allProfiles = [],
    profileDataRoot = null,
    running = false,
    starting = false,
    stopping = false,
    deleting = false,
  } = options;

  if (!profile?.id) throw new Error('Profile ID is required for diagnostics');
  if (!browser?.path) throw new Error('Verified browser binary is required for diagnostics');
  if (!profileRoot) throw new Error('Isolated profileRoot is required for diagnostics');
  if (starting || stopping || deleting) {
    throw Object.assign(new Error(`工作区 ${profile.id} 正在切换状态（启动/停止/删除中），无法执行诊断`), { code: 'PROFILE_BUSY' });
  }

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

  if (running && !useTemporaryDir) {
    const items = classifyDiagnosticsFindings(null, storageIsolation, networkDiag, {
      sourceKind: 'profile-config',
      browserVersion: browser.version,
      headless: false,
      visibleWindow: false,
      usingTemporaryDir: false,
    });
    return {
      id: `diag-${Date.now().toString(36)}`,
      profileId: profile.id,
      profileName: profile.name || profile.id,
      capturedAt: new Date().toISOString(),
      mode: 'storage-and-network-only',
      sourceKind: 'profile-config',
      browserVersion: browser.version || null,
      browserProvider: browser.providerId || browser.source || 'chrome-stable',
      note: '工作区运行中且未启用临时诊断目录；已仅检测存储与配置状态，未触碰运行中浏览器目录。',
      probe: null,
      storageIsolation,
      networkDiag,
      items,
    };
  }

  await ensureKernelReadyForLaunch(browser);

  const runId = crypto.randomBytes(6).toString('hex');
  const tempDiagParent = useTemporaryDir
    ? await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-diag-'))
    : null;
  const effectiveUserDataDir = tempDiagParent
    ? path.join(tempDiagParent, profile.id)
    : profileRoot;
  if (tempDiagParent) {
    await fsp.mkdir(effectiveUserDataDir, { recursive: true });
  }

  let profileLock = null;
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

  let launchedChild = null;
  let creationTimeMs = null;
  let cleanupError = null;
  let serverClosed = false;

  try {
    if (!useTemporaryDir) {
      await fsp.mkdir(profileRoot, { recursive: true });
      profileLock = await acquireProfileLock(profileRoot, {
        profileId: profile.id,
        browser: browser.path,
        diagnosticRunId: runId,
      });
    }

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const targetUrl = `http://127.0.0.1:${port}/diag`;
    const args = [
      `--user-data-dir=${effectiveUserDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      ...(headless ? ['--headless=new', '--disable-gpu'] : []),
      targetUrl,
    ];
    if (profile.language) args.push(`--lang=${String(profile.language).split(',')[0].trim()}`);

    if (provider && typeof provider.launch === 'function') {
      const launched = await provider.launch({
        executablePath: browser.path,
        args,
        windowsHide: Boolean(headless),
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      launchedChild = launched.child;
    } else {
      const { createProvider } = require('../browser-providers');
      const prov = createProvider(browser.providerId || browser.source || 'chrome-stable', { executablePath: browser.path });
      const launched = await prov.launch({
        executablePath: browser.path,
        args,
        windowsHide: Boolean(headless),
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      launchedChild = launched.child;
    }

    const metaPromise = launchedChild?.pid
      ? inspectProcessMetadataAsync(launchedChild.pid)
        .then((m) => {
          if (m?.ok && m.creationTimeMs) creationTimeMs = m.creationTimeMs;
          return m;
        })
        .catch(() => null)
      : Promise.resolve(null);

    await Promise.race([
      probePromise,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    await metaPromise;
  } finally {
    if (launchedChild?.pid) {
      const stopCtx = {
        child: launchedChild,
        pid: launchedChild.pid,
        root: effectiveUserDataDir,
        executablePath: browser.path,
        profileId: profile.id,
        creationTimeMs,
      };
      try {
        const stopRes = provider && typeof provider.stop === 'function'
          ? await provider.stop(stopCtx)
          : await stopVerifiedBrowserProcess(stopCtx);
        if (stopRes && stopRes.stopped === false) {
          cleanupError = new Error(`诊断浏览器子进程未能确认退出 (pid=${launchedChild.pid})`);
          cleanupError.code = 'DIAGNOSTIC_CLEANUP_FAILED';
        }
      } catch (err) {
        cleanupError = err;
      }
    }
    if (!serverClosed && server.listening) {
      serverClosed = true;
      await new Promise((resolve) => server.close(resolve)).catch(() => {});
    }
    if (!cleanupError) {
      if (profileLock && !useTemporaryDir) {
        await releaseProfileLock(profileRoot, profileLock).catch((err) => {
          cleanupError = err;
        });
      }
      if (tempDiagParent) {
        await fsp.rm(tempDiagParent, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      cleanupError.lockRetained = Boolean(profileLock && !useTemporaryDir);
      cleanupError.retainedDir = effectiveUserDataDir;
    }
  }

  if (cleanupError) {
    throw cleanupError;
  }

  const sourceKind = capturedProbe
    ? (headless ? (useTemporaryDir ? 'headless-temp-browser' : 'headless-profile-browser') : 'live-browser-page')
    : 'unverified';

  const items = classifyDiagnosticsFindings(capturedProbe, storageIsolation, networkDiag, {
    sourceKind,
    browserVersion: browser.version,
    headless,
    visibleWindow: !headless,
    usingTemporaryDir: Boolean(useTemporaryDir),
  });

  return {
    id: `diag-${runId}`,
    profileId: profile.id,
    profileName: profile.name || profile.id,
    capturedAt: new Date().toISOString(),
    mode: capturedProbe ? 'real-browser-verified' : 'capture-timeout',
    sourceKind,
    usingTemporaryDir: Boolean(useTemporaryDir),
    headless: Boolean(headless),
    browserVersion: browser.version || null,
    browserProvider: browser.providerId || browser.source || 'chrome-stable',
    note: useTemporaryDir
      ? '本次检测在独立临时目录中以无头模式完成，未写入或修改工作区真实数据目录；GPU/屏幕结果不同于桌面可见窗口。'
      : '本次检测直接在工作区隔离目录上加锁执行，会产生常规浏览器目录状态记录。',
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
