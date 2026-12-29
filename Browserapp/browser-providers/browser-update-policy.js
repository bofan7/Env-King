'use strict';

/**
 * Browser & manager update policy layer.
 * - Never triggers network calls during startup automatically.
 * - Never downloads third-party custom kernels (Wayfern / OpenBrowser 148).
 * - Separates manager updates, Chrome Stable OS updates, Chrome for Testing official metadata,
 *   and Chromium user/official channel status.
 */

const OFFICIAL_UPDATE_CHANNELS = Object.freeze({
  'chrome-stable': Object.freeze({
    providerId: 'chrome-stable',
    mode: 'os-managed',
    autoDownloadByManager: false,
    officialDocsUrl: 'https://www.google.com/chrome/',
    description: '由 Google Chrome 官方更新服务维护安全补丁（管理器不下载覆盖系统 Chrome）',
  }),
  'chrome-for-testing': Object.freeze({
    providerId: 'chrome-for-testing',
    mode: 'official-manual-or-verified',
    autoDownloadByManager: false,
    officialMetadataUrl: 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json',
    officialDocsUrl: 'https://googlechromelabs.github.io/chrome-for-testing/',
    description: '固定测试版本，请从 Google 官方 Chrome for Testing 渠道获取并校验 SHA-256',
  }),
  chromium: Object.freeze({
    providerId: 'chromium',
    mode: 'user-verified-or-self-built',
    autoDownloadByManager: false,
    officialDocsUrl: 'https://www.chromium.org/getting-involved/download-chromium/',
    description: '标准 Chromium 构建（需提供官方 SHA-256 或显式标记自行构建）',
  }),
});

function getUpdatePolicyForProvider(providerId) {
  const id = String(providerId || 'chrome-stable').trim().toLowerCase();
  const base = OFFICIAL_UPDATE_CHANNELS[id];
  if (!base) {
    return {
      providerId: id,
      mode: 'blocked',
      autoDownloadByManager: false,
      officialDocsUrl: null,
      description: '不支持的浏览器来源',
    };
  }
  return { ...base };
}

function compareDottedVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

/**
 * Explicit user-triggered online check for official Chrome for Testing stable milestone.
 * Disabled unless `{ onlineCheck: true }` is explicitly passed.
 */
async function checkProviderUpdateStatus(providerId, installedVersion = null, options = {}) {
  const policy = getUpdatePolicyForProvider(providerId);
  const result = {
    providerId: policy.providerId,
    policy,
    installedVersion: installedVersion || null,
    remoteVersion: null,
    updateAvailable: false,
    checkedOnline: false,
    sourceUrl: policy.officialDocsUrl || null,
    note: policy.description,
  };

  if (!options.onlineCheck || policy.providerId !== 'chrome-for-testing') {
    return result;
  }

  try {
    const fetchImpl = options.fetchImpl || global.fetch;
    if (typeof fetchImpl !== 'function') {
      result.note = '当前运行环境不支持在线检查，请手动访问官方发布页确认版本。';
      return result;
    }
    const resp = await fetchImpl(policy.officialMetadataUrl, {
      method: 'GET',
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const json = await resp.json();
    const stableVersion = String(json?.channels?.Stable?.version || '').trim() || null;
    result.remoteVersion = stableVersion;
    result.checkedOnline = true;
    result.sourceUrl = policy.officialMetadataUrl;
    if (stableVersion && installedVersion) {
      result.updateAvailable = compareDottedVersions(stableVersion, installedVersion) > 0;
    }
    result.note = stableVersion
      ? (result.updateAvailable
        ? `检测到 Chrome for Testing 官方 Stable 更新版本 ${stableVersion}（当前 ${installedVersion}）`
        : `Chrome for Testing 版本检查完成（官方 Stable：${stableVersion}）`)
      : result.note;
  } catch (err) {
    result.checkedOnline = true;
    result.error = String(err?.message || err);
    result.note = `官方版本清单检查失败：${result.error}`;
  }
  return result;
}

module.exports = {
  OFFICIAL_UPDATE_CHANNELS,
  getUpdatePolicyForProvider,
  checkProviderUpdateStatus,
  compareDottedVersions,
};
