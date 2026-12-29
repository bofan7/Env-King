'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { isLegacyForbiddenKernelPath, isSystemBrowserDataRoot } = require('./isolation');

function parseMajorVersion(raw) {
  const m = String(raw || '').match(/^(\d{2,3})(?:\.|$)/);
  return m ? parseInt(m[1], 10) : null;
}

function detectLegacyChromeMajor(profileDir) {
  if (!profileDir || !fs.existsSync(profileDir)) return null;
  for (const rel of ['Last Version', path.join('Default', 'Last Version')]) {
    try {
      const text = fs.readFileSync(path.join(profileDir, rel), 'utf8').trim();
      const major = parseMajorVersion(text);
      if (major) return major;
    } catch (_) {}
  }
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, 'Default', 'Preferences'), 'utf8'));
    const ver = prefs?.extensions?.last_chrome_version || prefs?.profile?.last_chrome_version || '';
    const major = parseMajorVersion(ver);
    if (major) return major;
  } catch (_) {}
  return null;
}

/**
 * Read-only detection of legacy OpenBrowser metadata & user directories.
 * Never modifies original directories and never touches browser credentials.
 */
async function detectLegacyOpenBrowserData(options = {}) {
  const appData = options.appData || process.env.APPDATA || '';
  const candidates = Array.isArray(options.candidateDirs) && options.candidateDirs.length
    ? options.candidateDirs
    : [
      path.join(appData, 'openbrowser'),
      path.join(appData, 'OpenBrowser'),
    ].filter(Boolean);

  const detected = [];
  const seen = new Set();
  for (const rawDir of candidates) {
    const dir = path.resolve(String(rawDir));
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key) || !fs.existsSync(dir)) continue;
    seen.add(key);

    const stateJson = path.join(dir, 'profiles-state.json');
    const sqliteDb = path.join(dir, 'openbrowser.db');
    const profileDirRoot = fs.existsSync(path.join(dir, 'profiles'))
      ? path.join(dir, 'profiles')
      : (fs.existsSync(path.join(dir, 'browser-profiles')) ? path.join(dir, 'browser-profiles') : null);

    let jsonProfiles = [];
    if (fs.existsSync(stateJson)) {
      try {
        const parsed = JSON.parse(await fsp.readFile(stateJson, 'utf8'));
        if (Array.isArray(parsed?.profiles)) jsonProfiles = parsed.profiles;
      } catch (_) {}
    }

    detected.push({
      dir,
      hasStateJson: fs.existsSync(stateJson),
      hasSqliteDb: fs.existsSync(sqliteDb),
      profileDirRoot,
      jsonProfileCount: jsonProfiles.length,
    });
  }
  return detected;
}

async function copySafeProfileNonCredentialFiles(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return { copied: false, reason: 'source-missing' };
  await fsp.mkdir(path.join(dstDir, 'Default'), { recursive: true });
  const safeFiles = [
    path.join('Default', 'Bookmarks'),
    path.join('Default', 'Preferences'),
    'First Run',
  ];
  let copiedFiles = 0;
  for (const rel of safeFiles) {
    const srcFile = path.join(srcDir, rel);
    const dstFile = path.join(dstDir, rel);
    if (!fs.existsSync(srcFile)) continue;
    const st = await fsp.lstat(srcFile).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;
    await fsp.mkdir(path.dirname(dstFile), { recursive: true });
    await fsp.copyFile(srcFile, dstFile);
    copiedFiles += 1;
  }
  return { copied: copiedFiles > 0, copiedFiles, skippedEncryptedSecrets: true };
}

/**
 * Migrate legacy OpenBrowser profiles safely with full rollback support.
 */
async function migrateLegacyOpenBrowserData(options = {}) {
  const {
    sourceProfiles = [],
    sourceDataDir = null,
    targetEngine,
    userDataDir,
    targetBrowserMajor = null,
    copyNonCredentialData = true,
  } = options;

  if (!targetEngine || typeof targetEngine.saveProfile !== 'function') {
    throw new Error('Target BrowserEngine instance is required');
  }
  if (!userDataDir) {
    throw new Error('userDataDir is required to store migration manifests');
  }

  let rawProfiles = Array.isArray(sourceProfiles) ? sourceProfiles : [];
  if (!rawProfiles.length && sourceDataDir) {
    const stateJson = path.join(path.resolve(String(sourceDataDir)), 'profiles-state.json');
    if (fs.existsSync(stateJson)) {
      const parsed = JSON.parse(await fsp.readFile(stateJson, 'utf8'));
      rawProfiles = Array.isArray(parsed?.profiles) ? parsed.profiles : [];
    }
  }

  const migrationId = `mig-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const migrationsDir = path.join(userDataDir, 'migrations');
  await fsp.mkdir(migrationsDir, { recursive: true });

  const migratedIds = [];
  const createdProfileDirs = [];
  const warnings = [];
  const results = [];

  for (const item of rawProfiles) {
    if (!item || typeof item !== 'object' || !item.id || !item.name) continue;
    const existing = targetEngine.getProfile?.(item.id) || targetEngine.profiles?.get?.(item.id);
    const id = existing
      ? `${String(item.id).slice(0, 48)}-mig-${crypto.randomBytes(2).toString('hex')}`
      : String(item.id);

    const legacyExec = String(item.browserExecutablePath || item.browserPath || '');
    if (legacyExec && isLegacyForbiddenKernelPath(legacyExec)) {
      warnings.push(`环境「${item.name}」原配置包含受禁定制内核路径 (${legacyExec})，已移除并切换为 Chrome Stable。`);
    }

    const sanitizedPayload = {
      id,
      name: String(item.name).slice(0, 100),
      groupId: item.groupId || '',
      group_name: item.group_name || item.groupName || '',
      tag: item.tag || '',
      note: item.note || '',
      startUrl: item.startUrl || item.platform?.startUrl || '',
      language: item.language || 'en-US',
      width: item.width || 1280,
      height: item.height || 820,
      networkMode: item.networkMode === 'proxy' ? 'proxy' : 'direct',
      proxy: item.networkMode === 'proxy' ? String(item.proxy || '') : 'Direct',
      browserEngineId: 'chrome-stable',
      browserControlMode: 'standard',
      browserExecutablePath: null,
      accountAlias: item.accountAlias || item.platform?.username || '',
      loginStatus: 'unknown',
      loginStatusNote: '旧版环境迁移（未解密原浏览器凭据，必要时请重新登录）',
      migratedFromId: item.id,
      migratedAt: new Date().toISOString(),
    };

    const saveRes = await targetEngine.saveProfile(sanitizedPayload);
    const saved = saveRes?.profile || saveRes;
    migratedIds.push(saved.id);

    let dataCopyResult = { copied: false, reason: 'skipped' };
    if (copyNonCredentialData && sourceDataDir) {
      const candidates = [
        path.join(sourceDataDir, 'profiles', String(item.id)),
        path.join(sourceDataDir, 'browser-profiles', String(item.id)),
        path.join(sourceDataDir, String(item.id)),
      ];
      const srcProfileDir = candidates.find((p) => fs.existsSync(p) && !isSystemBrowserDataRoot(p));
      if (srcProfileDir) {
        const sourceMajor = detectLegacyChromeMajor(srcProfileDir);
        if (sourceMajor && targetBrowserMajor && targetBrowserMajor < sourceMajor) {
          dataCopyResult = {
            copied: false,
            blockedDowngrade: true,
            sourceMajor,
            targetMajor: targetBrowserMajor,
            reason: `禁止跨版本降级目录（源版本 Chrome ${sourceMajor} > 目标版本 ${targetBrowserMajor}）`,
          };
          warnings.push(`环境「${saved.name}」检测到版本跨级降级风险 (${sourceMajor} -> ${targetBrowserMajor})，仅迁移安全元数据并保留原目录，请重新登录。`);
        } else {
          const dstProfileDir = targetEngine.profileRoot(saved.id);
          dataCopyResult = await copySafeProfileNonCredentialFiles(srcProfileDir, dstProfileDir);
          if (fs.existsSync(dstProfileDir)) createdProfileDirs.push(dstProfileDir);
        }
      }
    }

    results.push({
      sourceId: item.id,
      migratedId: saved.id,
      name: saved.name,
      reloginRequired: true,
      dataCopyResult,
    });
  }

  const manifest = {
    migrationId,
    createdAt: new Date().toISOString(),
    sourceDataDir: sourceDataDir || null,
    migratedIds,
    createdProfileDirs,
    warnings,
    results,
    rolledBack: false,
  };
  await fsp.writeFile(path.join(migrationsDir, `${migrationId}.json`), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

async function listLegacyMigrations(userDataDir) {
  const migrationsDir = path.join(String(userDataDir || ''), 'migrations');
  if (!fs.existsSync(migrationsDir)) return [];
  const entries = await fsp.readdir(migrationsDir).catch(() => []);
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await fsp.readFile(path.join(migrationsDir, name), 'utf8'));
      out.push(parsed);
    } catch (_) {}
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

async function rollbackLegacyMigration(migrationId, options = {}) {
  const { targetEngine, userDataDir } = options;
  const manifestFile = path.join(String(userDataDir || ''), 'migrations', `${migrationId}.json`);
  if (!fs.existsSync(manifestFile)) {
    throw new Error(`Migration manifest not found: ${migrationId}`);
  }
  const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
  if (manifest.rolledBack) {
    return { success: true, alreadyRolledBack: true, migrationId };
  }
  const deleted = [];
  if (targetEngine && typeof targetEngine.deleteProfiles === 'function' && Array.isArray(manifest.migratedIds) && manifest.migratedIds.length) {
    await targetEngine.deleteProfiles(manifest.migratedIds, true);
    deleted.push(...manifest.migratedIds);
  }
  for (const dir of manifest.createdProfileDirs || []) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  manifest.rolledBack = true;
  manifest.rolledBackAt = new Date().toISOString();
  await fsp.writeFile(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');
  return { success: true, migrationId, deletedProfileIds: deleted };
}

module.exports = {
  detectLegacyChromeMajor,
  detectLegacyOpenBrowserData,
  migrateLegacyOpenBrowserData,
  listLegacyMigrations,
  rollbackLegacyMigration,
};
