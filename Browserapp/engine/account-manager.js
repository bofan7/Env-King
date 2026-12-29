'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { sanitizeUrlForLog } = require('../automation/log-sanitizer');

const LOGIN_STATES = Object.freeze(['unknown', 'logged_in', 'logged_out', 'expired_suspected']);

function normalizeLoginStatus(value) {
  const s = String(value || '').trim().toLowerCase();
  return LOGIN_STATES.includes(s) ? s : 'unknown';
}

function accountIdentityKey(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const explicit = String(profile.exclusiveAccountKey || '').trim().toLowerCase();
  if (explicit) return explicit;
  const platform = String(profile.platform?.type || 'other').trim().toLowerCase();
  const alias = String(profile.accountAlias || profile.platform?.username || '').trim().toLowerCase();
  if (!alias) return '';
  return `${platform}:${alias}`;
}

/**
 * Find any already-running or starting profile bound to the same logical account key.
 * Strictly separates workspace runtime state (`running`) from user-confirmed `loginStatus`.
 */
function findConflictingRunningAccount(runningMap, startingMap, profilesMap, targetProfile) {
  const key = accountIdentityKey(targetProfile);
  if (!key) return null;
  const targetId = String(targetProfile?.id || '');

  const activeIds = new Set([
    ...(runningMap instanceof Map ? runningMap.keys() : []),
    ...(startingMap instanceof Map ? startingMap.keys() : []),
  ]);

  for (const activeId of activeIds) {
    if (!activeId || activeId === targetId) continue;
    const activeProfile = profilesMap instanceof Map ? profilesMap.get(activeId) : null;
    if (!activeProfile) continue;
    const activeKey = accountIdentityKey(activeProfile);
    if (activeKey && activeKey === key) {
      return {
        conflict: true,
        accountKey: key,
        conflictingProfileId: activeId,
        conflictingProfileName: activeProfile.name || activeId,
        conflictingAccountAlias: activeProfile.accountAlias || activeProfile.platform?.username || '',
      };
    }
  }
  return null;
}

/**
 * Validate an OAuth authorization URL before opening inside a managed environment.
 * Allows strictly http: or https: URLs without embedded credentials (`username:password@`).
 */
function validateOAuthUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) {
    throw new Error('授权链接不能为空');
  }
  if (raw.length > 8192) {
    throw new Error('授权链接长度超出安全限制');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new Error('无效的授权链接格式');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`仅允许 HTTP/HTTPS 授权链接（收到 ${parsed.protocol}）`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('授权链接不得包含嵌入的用户名或密码');
  }
  return {
    url: parsed.toString(),
    redactedUrl: sanitizeUrlForLog(parsed.toString()),
    origin: parsed.origin,
    host: parsed.hostname,
  };
}

async function safeStatSize(targetPath, maxFiles = 50000) {
  let bytes = 0;
  let files = 0;
  const stack = [targetPath];
  while (stack.length && files < maxFiles) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      if (files >= maxFiles) break;
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          const st = await fsp.stat(full);
          bytes += st.size || 0;
        } catch (_) {}
      }
    }
  }
  return { bytes, files };
}

/**
 * Compute non-sensitive disk usage breakdown for an environment directory.
 */
async function getProfileStorageStats(profileRoot) {
  const exists = Boolean(profileRoot && fs.existsSync(profileRoot));
  if (!exists) {
    return {
      exists: false,
      totalBytes: 0,
      cacheBytes: 0,
      cookiesBytes: 0,
      localStorageBytes: 0,
      indexedDbBytes: 0,
      serviceWorkerBytes: 0,
      fileCount: 0,
    };
  }
  const def = path.join(profileRoot, 'Default');
  const [total, httpCache, codeCache, gpuCache, ls, idb, sw] = await Promise.all([
    safeStatSize(profileRoot),
    safeStatSize(path.join(def, 'Cache')),
    safeStatSize(path.join(def, 'Code Cache')),
    safeStatSize(path.join(def, 'GPUCache')),
    safeStatSize(path.join(def, 'Local Storage')),
    safeStatSize(path.join(def, 'IndexedDB')),
    safeStatSize(path.join(def, 'Service Worker')),
  ]);
  let cookiesBytes = 0;
  for (const rel of [path.join('Network', 'Cookies'), 'Cookies']) {
    try {
      const st = await fsp.stat(path.join(def, rel));
      cookiesBytes += st.size || 0;
    } catch (_) {}
  }
  return {
    exists: true,
    totalBytes: total.bytes,
    fileCount: total.files,
    cacheBytes: httpCache.bytes + codeCache.bytes + gpuCache.bytes,
    cookiesBytes,
    localStorageBytes: ls.bytes,
    indexedDbBytes: idb.bytes,
    serviceWorkerBytes: sw.bytes,
  };
}

module.exports = {
  LOGIN_STATES,
  normalizeLoginStatus,
  accountIdentityKey,
  findConflictingRunningAccount,
  validateOAuthUrl,
  getProfileStorageStats,
};
