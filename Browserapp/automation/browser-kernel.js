'use strict';

/**
 * Env King Standard Browser Kernel Manager (Phase 1).
 *
 * Delegates discovery, pre-launch verification, launch, and stop to the
 * `browser-providers/` layer:
 *   - Google Chrome Stable (default recommended)
 *   - Google Chrome for Testing
 *   - Chromium
 *
 * Wayfern, Donut Browser, and OpenBrowser 148 discovery, download, license
 * acceptance, and byte-marker checks are disabled and explicitly rejected.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { compareVersions } = require('./version-compare');
const {
  isLegacyForbiddenKernelPath,
  evaluateBrowserExecutablePolicy,
} = require('./isolation');
const { ensureManifest, readManifest, verifyManifest, MANIFEST_FILENAME } = require('./asset-integrity');
const {
  ChromeStableProvider,
  ChromeTestingProvider,
  ChromiumProvider,
  createProvider,
  discoverStandardBrowsers,
  verifyBrowserBinary,
  isLegacyForbiddenBinaryPath,
} = require('../browser-providers');

const CFT_META = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const CHROME_STABLE_PACKAGES = Object.freeze({
  'linux:x64': { url: 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb', kind: 'deb' },
  'darwin:x64': { url: 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg', kind: 'dmg' },
  'darwin:arm64': { url: 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg', kind: 'dmg' },
  'win32:x64': { url: 'https://dl.google.com/chrome/install/googlechromestandaloneenterprise64.msi', kind: 'msi' },
  'win32:arm64': { url: 'https://dl.google.com/chrome/install/googlechromestandaloneenterprise64.msi', kind: 'msi' },
});

const SOURCE_CHROME_STABLE = 'chrome-stable';
const SOURCE_CFT = 'chrome-for-testing';
const SOURCE_CHROMIUM = 'chromium';
const SOURCE_CUSTOM = 'chromium';
// Retained only as constants for legacy-config rejection checks.
const SOURCE_WAYFERN = 'donut-wayfern';
const SOURCE_OPENBROWSER = 'openbrowser-148';

const MAX_INTEGRITY_ENTRIES = 60000;

function platformKey() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'darwin') return `macos-${arch}`;
  if (process.platform === 'win32') return `windows-${arch}`;
  return `linux-${arch}`;
}

function cftPlatformKey() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (process.platform === 'win32') return 'win64';
  return 'linux64';
}

function kernelDisplayName(source) {
  if (source === SOURCE_CHROME_STABLE) return 'Google Chrome Stable';
  if (source === SOURCE_CFT) return 'Google Chrome for Testing';
  if (source === SOURCE_CHROMIUM) return 'Chromium';
  return 'Unknown Browser';
}

function isWayfernKernel(candidate = {}, versionOutput = '') {
  const source = String(candidate?.source || '').toLowerCase();
  const binaryPath = String(candidate?.path || candidate?.binary || candidate || '');
  const version = String(versionOutput || candidate?.versionOutput || '').toLowerCase();
  return source === SOURCE_WAYFERN
    || source === SOURCE_OPENBROWSER
    || isLegacyForbiddenBinaryPath(binaryPath)
    || isLegacyForbiddenKernelPath(binaryPath)
    || /\bwayfern\b/i.test(version);
}

function validateArchiveMemberName(value) {
  const name = String(value || '').replace(/\\/g, '/');
  if (!name || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:\//.test(name)) {
    throw new Error('Kernel archive contains an absolute or invalid path');
  }
  const parts = name.split('/').filter(Boolean);
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  if (parts.some((part) => part === '..' || part.includes(':') || /[. ]$/.test(part) || reserved.test(part))) {
    throw new Error('Kernel archive contains an unsafe path segment');
  }
  return name;
}

function isPathInsideRoot(candidate, root) {
  const child = path.resolve(candidate);
  const base = path.resolve(root);
  const normalize = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  return normalize(child) === normalize(base) || normalize(child).startsWith(normalize(base) + path.sep);
}

function safeInstalledBinary(candidate, root) {
  if (!candidate || !root) return null;
  const lexical = path.resolve(candidate);
  const base = path.resolve(root);
  if (!isPathInsideRoot(lexical, base)) return null;
  if (isLegacyForbiddenBinaryPath(lexical) || isLegacyForbiddenKernelPath(lexical)) return null;
  try {
    const linkStat = fs.lstatSync(lexical);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) return null;
    const real = fs.realpathSync.native(lexical);
    const realBase = fs.realpathSync.native(base);
    if (isLegacyForbiddenBinaryPath(real) || isLegacyForbiddenKernelPath(real)) return null;
    return isPathInsideRoot(real, realBase) ? lexical : null;
  } catch (_) {
    return null;
  }
}

/**
 * Legacy Wayfern / OpenBrowser-148 discovery helpers are permanently disabled.
 */
function findOpenBrowserKernelBinary() { return null; }
function findBundledWayfernKernel() { return null; }
function findWayfernKernelBinary() { return null; }
function isIntegratedKernelCdpReady() { return false; }
function termsAcceptanceArgsForKernel() { return []; }

async function ensureKernelReadyForLaunch(candidate = {}) {
  const binary = String(candidate?.path || candidate?.binary || candidate || '').trim();
  if (!binary) {
    throw new Error('浏览器内核不可用：未找到已验证的标准浏览器路径');
  }
  if (isWayfernKernel(candidate)) {
    throw new Error(`已拒绝加载旧版或第三方定制内核 (${binary})。请使用官方 Google Chrome Stable、Chrome for Testing 或 Chromium。`);
  }
  const providerId = [SOURCE_CHROME_STABLE, SOURCE_CFT, SOURCE_CHROMIUM].includes(candidate?.source)
    ? candidate.source
    : SOURCE_CHROME_STABLE;
  const verification = await verifyBrowserBinary(binary, {
    providerId,
    allowCustomInstallDir: Boolean(candidate?.allowCustomInstallDir),
    expectedSha256: candidate?.expectedSha256 || null,
    userBuilt: Boolean(candidate?.userBuilt),
  });
  const policy = evaluateBrowserExecutablePolicy(binary, verification);
  if (!policy.allowed) {
    throw new Error(
      `浏览器来源或完整性验证失败 (${verification.status || 'error'})：${policy.reason}。`
      + '请从官方渠道获取标准浏览器：https://www.google.com/chrome/'
    );
  }
  return verification;
}

class BrowserKernelManager {
  constructor(userDataPath, options = {}) {
    this.userData = userDataPath;
    this.kernelsRoot = path.join(userDataPath, 'kernels');
    this.metaFile = path.join(this.kernelsRoot, 'kernel-meta.json');
    this.onProgress = options.onProgress || (() => {});
    // Explicitly ignore legacy resourceRoots / OPENBROWSER_KERNEL_ROOT for Wayfern seeds.
    this.resourceRoots = [];
    this.integritySummary = null;
    this._cachedResolved = null;
    this.meta = {
      version: null,
      platform: platformKey(),
      binary: null,
      updatedAt: null,
      source: SOURCE_CHROME_STABLE,
      remoteVersion: null,
      downloadUrl: null,
      verification: null,
      providers: {},
    };
  }

  _sanitizeMetaObject(raw) {
    const next = { ...this.meta, ...(raw && typeof raw === 'object' ? raw : {}) };
    if (next.source === SOURCE_WAYFERN || next.source === SOURCE_OPENBROWSER || isWayfernKernel({ path: next.binary, source: next.source })) {
      next.binary = null;
      next.version = null;
      next.source = SOURCE_CHROME_STABLE;
      next.downloadUrl = null;
      next.installRoot = null;
      next.verification = null;
    }
    if (next.providers && typeof next.providers === 'object') {
      for (const [key, entry] of Object.entries(next.providers)) {
        if (entry?.path && isWayfernKernel({ path: entry.path, source: key })) {
          delete next.providers[key];
        }
      }
    }
    return next;
  }

  async loadMeta() {
    let loaded = null;
    try {
      loaded = JSON.parse(await fsp.readFile(this.metaFile, 'utf8'));
    } catch (_) {}
    const sanitized = this._sanitizeMetaObject(loaded);
    const hadLegacy = Boolean(loaded && (
      loaded.source === SOURCE_WAYFERN
      || loaded.source === SOURCE_OPENBROWSER
      || isWayfernKernel({ path: loaded.binary, source: loaded.source })
    ));
    this.meta = sanitized;

    const installed = await this.resolveInstalledAsync();
    if (installed && (this.meta.binary !== installed.path || this.meta.source !== installed.source || this.meta.version !== installed.version)) {
      this.meta.binary = installed.path;
      this.meta.source = installed.source;
      this.meta.version = installed.version;
      this.meta.verification = installed.verification || null;
      this.meta.updatedAt = new Date().toISOString();
      await this.saveMeta();
    } else if (hadLegacy) {
      await this.saveMeta();
    }
    return this.meta;
  }

  async saveMeta() {
    await fsp.mkdir(this.kernelsRoot, { recursive: true });
    await fsp.writeFile(this.metaFile, JSON.stringify(this.meta, null, 2), 'utf8');
  }

  getProvider(providerId = SOURCE_CHROME_STABLE, options = {}) {
    const id = String(providerId || this.meta?.source || SOURCE_CHROME_STABLE).toLowerCase();
    const configured = this.meta?.providers?.[id] || {};
    const execPath = options.executablePath || configured.path || (this.meta?.source === id ? this.meta?.binary : null) || null;
    if (execPath && isWayfernKernel({ path: execPath, source: id })) {
      throw new Error(`已拒绝旧版或第三方定制内核路径: ${execPath}`);
    }
    return createProvider(id, {
      ...configured,
      ...options,
      executablePath: execPath,
    });
  }

  async resolveInstalledAsync(preferredProviderId = null) {
    const order = [];
    const pushId = (id) => {
      if (id && [SOURCE_CHROME_STABLE, SOURCE_CFT, SOURCE_CHROMIUM].includes(id) && !order.includes(id)) {
        order.push(id);
      }
    };
    pushId(preferredProviderId);
    pushId(this.meta?.source);
    pushId(SOURCE_CHROME_STABLE);
    pushId(SOURCE_CFT);
    pushId(SOURCE_CHROMIUM);

    for (const id of order) {
      try {
        const provider = this.getProvider(id);
        const found = await provider.discover();
        const verified = found.find((item) => item.verified && item.verification?.ok && !isWayfernKernel(item));
        if (verified) {
          const resolved = {
            name: verified.name,
            providerId: verified.providerId,
            path: verified.verification.realPath || verified.path,
            version: verified.version || 'stable',
            independent: true,
            source: verified.providerId,
            verified: true,
            verification: verified.verification,
            capabilities: provider.getCapabilities(),
          };
          this._cachedResolved = resolved;
          return resolved;
        }
      } catch (_) {}
    }
    this._cachedResolved = null;
    return null;
  }

  resolveInstalled(preferredProviderId = null) {
    if (preferredProviderId && this._cachedResolved && this._cachedResolved.providerId === preferredProviderId) {
      return this._cachedResolved;
    }
    if (!preferredProviderId && this._cachedResolved) {
      return this._cachedResolved;
    }
    const provider = new ChromeStableProvider({
      executablePath: this.meta?.source === SOURCE_CHROME_STABLE ? this.meta?.binary : null,
    });
    const syncHit = provider.discoverSync();
    if (syncHit) {
      this._cachedResolved = syncHit;
      return syncHit;
    }
    return null;
  }

  kernelIntegrityRoot() {
    const recorded = String(this.meta.installRoot || '');
    if (!recorded) return null;
    const root = path.resolve(recorded);
    const base = path.resolve(this.kernelsRoot);
    const inside = root === base || root.startsWith(base + path.sep);
    if (!inside || root === base) return null;
    return root;
  }

  async recordInstallBaseline(root) {
    const target = path.resolve(String(root || ''));
    const base = path.resolve(this.kernelsRoot);
    if (!target || (target !== base && !target.startsWith(base + path.sep))) {
      this.integritySummary = { status: 'skipped', reason: 'outside-data-root', checkedAt: new Date().toISOString() };
      return this.integritySummary;
    }
    try {
      const result = await ensureManifest(target, {
        exclude: [MANIFEST_FILENAME],
        maxEntries: MAX_INTEGRITY_ENTRIES,
        checkMtime: false,
      });
      this.meta.installRoot = target;
      await this.saveMeta();
      this.integritySummary = {
        status: result.status === 'created' ? 'baselined' : result.status,
        files: result.report?.checked ?? null,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      this.integritySummary = {
        status: 'skipped',
        reason: String(error?.message || error),
        checkedAt: new Date().toISOString(),
      };
    }
    return this.integritySummary;
  }

  async checkInstalledKernelIntegrity() {
    const installed = await this.resolveInstalledAsync();
    const checkedAt = new Date().toISOString();
    if (!installed) {
      this.integritySummary = {
        status: 'missing',
        reason: 'No verified Chrome Stable / Chrome for Testing / Chromium installation found',
        checkedAt,
      };
      return this.integritySummary;
    }
    this.integritySummary = {
      status: 'ok',
      providerId: installed.providerId,
      verificationStatus: installed.verification?.status || 'verified',
      sha256: installed.verification?.sha256 || null,
      version: installed.version,
      checkedAt,
    };
    return this.integritySummary;
  }

  status() {
    const installed = this.resolveInstalled();
    const source = installed?.source || SOURCE_CHROME_STABLE;
    const provider = (() => {
      try { return createProvider(source); } catch (_) { return new ChromeStableProvider(); }
    })();
    const caps = provider.getCapabilities();
    return {
      platform: platformKey(),
      cftPlatform: cftPlatformKey(),
      kernelsRoot: this.kernelsRoot,
      installed: Boolean(installed),
      kernel: installed,
      meta: this.meta,
      integrity: this.integritySummary,
      autoDownload: false,
      channel: {
        name: kernelDisplayName(source),
        metaUrl: null,
        site: caps.officialDownloadUrl,
        engineSite: caps.officialDownloadUrl,
      },
      capabilities: caps,
      note: installed
        ? `使用已验证标准内核 ${installed.name} (${installed.version || 'unknown'})`
        : `未找到已验证的标准浏览器内核。请安装官方 Google Chrome Stable (${caps.officialDownloadUrl}) 或选择已验证的 Chrome for Testing / Chromium。`,
    };
  }

  async ensureIntegrated() {
    await this.loadMeta();
    const existing = await this.resolveInstalledAsync();
    if (existing) {
      this.onProgress({
        phase: 'done',
        message: `标准浏览器内核就绪：${existing.name} ${existing.version || ''}`.trim(),
        version: existing.version,
        binary: existing.path,
      });
      return existing;
    }
    const err = new Error(
      '未找到已验证的标准浏览器内核（Google Chrome Stable / Chrome for Testing / Chromium）。'
      + '请从官方渠道安装 Google Chrome：https://www.google.com/chrome/'
    );
    err.code = 'BROWSER_NOT_INSTALLED';
    throw err;
  }

  async probeBrowserBinary(binaryPath, options = {}) {
    const raw = String(binaryPath || '').trim();
    if (isWayfernKernel({ path: raw })) {
      throw new Error('已禁止选择 Wayfern / Donut / OpenBrowser 148 等第三方定制内核');
    }
    const providerId = options.providerId || SOURCE_CHROMIUM;
    const verification = await verifyBrowserBinary(raw, {
      providerId,
      allowCustomInstallDir: true,
      expectedSha256: options.expectedSha256 || null,
      userBuilt: Boolean(options.userBuilt),
      computeHash: true,
    });
    if (!verification.ok) {
      throw new Error(`浏览器来源或完整性验证失败 (${verification.status})：${verification.reason}`);
    }
    return {
      path: verification.realPath || verification.executablePath,
      version: verification.version || 'unknown',
      browser: verification.productName || kernelDisplayName(providerId),
      verification,
    };
  }

  async setCustomBinary(binaryPath, options = {}) {
    const providerId = options.providerId || SOURCE_CHROMIUM;
    const probe = await this.probeBrowserBinary(binaryPath, { ...options, providerId });
    const detectedProvider = probe.verification?.status === 'official-signature-verified'
      && /Google Chrome/i.test(String(probe.verification?.productName || ''))
      ? SOURCE_CHROME_STABLE
      : providerId;
    this.meta.binary = probe.path;
    this.meta.version = probe.version;
    this.meta.source = detectedProvider;
    this.meta.updatedAt = new Date().toISOString();
    this.meta.platform = platformKey();
    this.meta.downloadUrl = null;
    this.meta.installRoot = null;
    this.meta.verification = probe.verification;
    this.meta.providers = {
      ...(this.meta.providers || {}),
      [detectedProvider]: {
        path: probe.path,
        version: probe.version,
        sha256: probe.verification?.sha256 || null,
        userBuilt: Boolean(options.userBuilt),
      },
    };
    this._cachedResolved = {
      name: kernelDisplayName(detectedProvider),
      providerId: detectedProvider,
      path: probe.path,
      version: probe.version,
      independent: true,
      source: detectedProvider,
      verified: true,
      verification: probe.verification,
      capabilities: createProvider(detectedProvider).getCapabilities(),
    };
    await this.saveMeta();
    return { ...this._cachedResolved, validation: probe };
  }

  async checkUpdate() {
    await this.loadMeta();
    const installed = await this.resolveInstalledAsync();
    const provider = this.getProvider(installed?.providerId || SOURCE_CHROME_STABLE);
    const updateStatus = await provider.getUpdateStatus();
    return {
      installed,
      remote: null,
      needsUpdate: false,
      upToDate: Boolean(installed),
      autoDownload: false,
      updateStatus,
    };
  }

  async discoverAll() {
    return discoverStandardBrowsers({
      chromeForTesting: this.meta?.providers?.[SOURCE_CFT] ? { executablePath: this.meta.providers[SOURCE_CFT].path } : undefined,
      chromium: this.meta?.providers?.[SOURCE_CHROMIUM] ? {
        executablePath: this.meta.providers[SOURCE_CHROMIUM].path,
        userBuilt: this.meta.providers[SOURCE_CHROMIUM].userBuilt,
      } : undefined,
    });
  }
}

module.exports = {
  BrowserKernelManager,
  platformKey,
  donutPlatformKey: platformKey,
  cftPlatformKey,
  CFT_META,
  CHROME_STABLE_PACKAGES,
  SOURCE_WAYFERN,
  SOURCE_CFT,
  SOURCE_CHROME_STABLE,
  SOURCE_CHROMIUM,
  SOURCE_CUSTOM,
  SOURCE_OPENBROWSER,
  isWayfernKernel,
  isIntegratedKernelCdpReady,
  termsAcceptanceArgsForKernel,
  ensureKernelReadyForLaunch,
  compareVersions,
  validateArchiveMemberName,
  safeInstalledBinary,
  findOpenBrowserKernelBinary,
  findWayfernKernelBinary,
  findBundledWayfernKernel,
};
