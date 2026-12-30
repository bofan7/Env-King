'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { sanitizeUrlForLog } = require('../automation/log-sanitizer');

const LOGIN_STATES = Object.freeze(['unknown', 'logged_in', 'logged_out', 'expired_suspected']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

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
 * Find any running, starting, stopping, or synchronously reserved workspace bound to the same logical account key.
 * Enforces exclusivity if EITHER the target profile OR the active/reserved profile enables `preventDuplicateAccountLaunch`.
 * Strictly local-only: never claims cross-device or server-side login coordination.
 */
function findConflictingRunningAccount(runningMap, startingMap, profilesMap, targetProfile, extra = {}) {
  const key = accountIdentityKey(targetProfile);
  if (!key) return null;
  const targetId = String(targetProfile?.id || '');
  const targetWantsGuard = targetProfile?.preventDuplicateAccountLaunch !== false;

  const stoppingMap = extra.stoppingMap instanceof Map ? extra.stoppingMap : null;
  const reservedMap = extra.reservedMap instanceof Map ? extra.reservedMap : null;

  const activeEntries = [];
  if (runningMap instanceof Map) {
    for (const id of runningMap.keys()) activeEntries.push({ id, state: 'running', profile: runningMap.get(id)?.profile || null });
  }
  if (startingMap instanceof Map) {
    for (const id of startingMap.keys()) activeEntries.push({ id, state: 'starting', profile: null });
  }
  if (stoppingMap) {
    for (const id of stoppingMap.keys()) activeEntries.push({ id, state: 'stopping', profile: null });
  }
  if (reservedMap) {
    for (const [rKey, info] of reservedMap.entries()) {
      if (rKey === key && info?.profileId && info.profileId !== targetId) {
        activeEntries.push({ id: info.profileId, state: 'reserved', profile: info.profile || null });
      }
    }
  }

  for (const entry of activeEntries) {
    const activeId = String(entry.id || '');
    if (!activeId || activeId === targetId) continue;
    const activeProfile = entry.profile || (profilesMap instanceof Map ? profilesMap.get(activeId) : null);
    if (!activeProfile) continue;
    const activeKey = accountIdentityKey(activeProfile);
    if (!activeKey || activeKey !== key) continue;
    const activeWantsGuard = activeProfile.preventDuplicateAccountLaunch !== false;
    if (!targetWantsGuard && !activeWantsGuard) continue;
    return {
      conflict: true,
      accountKey: key,
      activeState: entry.state,
      conflictingProfileId: activeId,
      conflictingProfileName: activeProfile.name || activeId,
      conflictingAccountAlias: activeProfile.accountAlias || activeProfile.platform?.username || '',
    };
  }
  return null;
}

/**
 * Validate an OAuth authorization URL before transient launch inside a managed environment.
 * - Default permits strictly `https:` for external hosts.
 * - `http:` is permitted ONLY for explicit local loopback hosts (`127.0.0.1`, `localhost`, `::1`).
 * - Rejects embedded credentials (`username:password@`) and lengths over 8192 bytes.
 */
function validateOAuthUrl(rawUrl, options = {}) {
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
  if (parsed.protocol === 'https:') {
    // valid
  } else if (parsed.protocol === 'http:') {
    const host = String(parsed.hostname || '').toLowerCase();
    const isLoopback = LOOPBACK_HOSTS.has(host);
    if (!isLoopback && options.allowInsecureHttp !== true) {
      throw new Error(`外部 OAuth 授权链接默认仅允许 HTTPS（本地测试仅限回环地址，收到 http://${host}）`);
    }
  } else {
    throw new Error(`仅允许 HTTPS（或本地回环 HTTP）授权链接（收到 ${parsed.protocol}）`);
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
  for (const rel of [
    path.join('Network', 'Cookies'),
    path.join('Network', 'Cookies-wal'),
    path.join('Network', 'Cookies-shm'),
    path.join('Network', 'Cookies-journal'),
    'Cookies',
    'Cookies-wal',
    'Cookies-shm',
    'Cookies-journal',
  ]) {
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

function assertAccountBindingMutable(profileId, previousProfile, nextProfile, activeSets = {}) {
  const id = String(profileId || nextProfile?.id || '');
  if (!id || !previousProfile || !nextProfile) return;
  const isActive = Boolean(
    activeSets.running?.has?.(id)
    || activeSets.starting?.has?.(id)
    || activeSets.stopping?.has?.(id)
    || [...(activeSets.reserved?.values?.() || [])].some((r) => r?.profileId === id),
  );
  if (!isActive) return;

  const prevKey = accountIdentityKey(previousProfile);
  const nextKey = accountIdentityKey(nextProfile);
  const prevGuard = previousProfile.preventDuplicateAccountLaunch !== false;
  const nextGuard = nextProfile.preventDuplicateAccountLaunch !== false;
  if (prevKey !== nextKey || prevGuard !== nextGuard) {
    const err = new Error('工作区在运行、启动或停止期间禁止修改账号身份绑定字段（允许更新登录状态与备注）');
    err.code = 'ACCOUNT_BINDING_LOCKED_WHILE_RUNNING';
    err.profileId = id;
    throw err;
  }
}

module.exports = {
  LOGIN_STATES,
  normalizeLoginStatus,
  accountIdentityKey,
  findConflictingRunningAccount,
  assertAccountBindingMutable,
  validateOAuthUrl,
  getProfileStorageStats,
};
