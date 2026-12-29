'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const {
  assertProfileId,
  isLegacyForbiddenKernelPath,
  isSystemBrowserDataRoot,
  validateProfileRootSecure,
  validateDataRootIsolationSecure,
  isPathInsideOrEqual,
} = require('./isolation');

const MIGRATION_ID_RE = /^mig-[a-z0-9]{4,16}-[a-f0-9]{6,16}$/;
const MIGRATION_MARKER_NAME = '.envking-migration.json';
const MIGRATION_SCHEMA_VERSION = 2;

function assertValidMigrationId(migrationId) {
  const id = String(migrationId || '').trim();
  if (!MIGRATION_ID_RE.test(id)) {
    throw Object.assign(new Error(`Invalid migrationId format: ${id}`), { code: 'INVALID_MIGRATION_ID' });
  }
  return id;
}

function resolveSafeMigrationManifestPath(userDataDir, migrationId) {
  const base = path.resolve(String(userDataDir || ''));
  if (!base) throw new Error('userDataDir is required');
  const id = assertValidMigrationId(migrationId);
  const migrationsDir = path.join(base, 'migrations');
  const candidate = path.resolve(migrationsDir, `${id}.json`);
  if (path.dirname(candidate) !== path.resolve(migrationsDir)) {
    throw new Error('Migration manifest escapes migrations root');
  }
  return { migrationsDir, manifestFile: candidate, migrationId: id };
}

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

function sanitizeBookmarkNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'url') {
    const rawUrl = String(node.url || '').trim();
    if (!/^https?:\/\//i.test(rawUrl)) return null;
    return {
      type: 'url',
      name: String(node.name || '').slice(0, 200),
      url: rawUrl.slice(0, 2048),
    };
  }
  if (node.type === 'folder' || Array.isArray(node.children)) {
    const children = (Array.isArray(node.children) ? node.children : [])
      .map(sanitizeBookmarkNode)
      .filter(Boolean);
    return {
      type: 'folder',
      name: String(node.name || '').slice(0, 200),
      children,
    };
  }
  return null;
}

function extractSafePreferencesSubset(rawPrefs) {
  if (!rawPrefs || typeof rawPrefs !== 'object' || Array.isArray(rawPrefs)) return null;
  const out = {};
  if (typeof rawPrefs?.profile?.name === 'string') {
    out.profile = { name: String(rawPrefs.profile.name).slice(0, 120) };
  }
  if (typeof rawPrefs?.bookmark_bar?.show_on_all_tabs === 'boolean') {
    out.bookmark_bar = { show_on_all_tabs: rawPrefs.bookmark_bar.show_on_all_tabs };
  }
  if (typeof rawPrefs?.intl?.accept_languages === 'string') {
    out.intl = { accept_languages: String(rawPrefs.intl.accept_languages).slice(0, 120) };
  }
  return Object.keys(out).length ? out : null;
}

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

/**
 * Copy ONLY whitelisted, validated non-credential user convenience items.
 * Never copies full Default/Preferences, extensions, content_settings, Cookies, or Login Data.
 */
async function copySafeProfileNonCredentialFiles(srcDir, dstDir, options = {}) {
  if (!fs.existsSync(srcDir)) return { copied: false, reason: 'source-missing', migratedFields: [], skippedItems: [] };
  const defDst = path.join(dstDir, 'Default');
  await fsp.mkdir(defDst, { recursive: true });

  const initialFiles = [];
  const migratedFields = [];
  const skippedItems = ['Cookies', 'Login Data', 'Extensions', 'Content Settings', 'Session', 'Legacy Kernel Config'];

  // 1. Checked Bookmarks (only valid http/https entries)
  const bookmarksSrc = path.join(srcDir, 'Default', 'Bookmarks');
  if (fs.existsSync(bookmarksSrc)) {
    try {
      const st = await fsp.lstat(bookmarksSrc);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= 5 * 1024 * 1024) {
        const raw = JSON.parse(await fsp.readFile(bookmarksSrc, 'utf8'));
        if (raw && typeof raw.roots === 'object') {
          const safeRoots = {};
          for (const [k, rootNode] of Object.entries(raw.roots)) {
            const clean = sanitizeBookmarkNode(rootNode);
            if (clean) safeRoots[k] = clean;
          }
          const dstBm = path.join(defDst, 'Bookmarks');
          await fsp.writeFile(dstBm, JSON.stringify({ version: 1, roots: safeRoots }, null, 2), 'utf8');
          initialFiles.push(path.join('Default', 'Bookmarks'));
          migratedFields.push('Bookmarks(checked-http-https)');
        }
      }
    } catch (_) {
      skippedItems.push('Bookmarks(malformed)');
    }
  }

  // 2. Whitelisted safe subset of Preferences ONLY (never copy wholesale Preferences!)
  const prefsSrc = path.join(srcDir, 'Default', 'Preferences');
  if (fs.existsSync(prefsSrc)) {
    try {
      const st = await fsp.lstat(prefsSrc);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= 10 * 1024 * 1024) {
        const parsed = JSON.parse(await fsp.readFile(prefsSrc, 'utf8'));
        const subset = extractSafePreferencesSubset(parsed);
        if (subset) {
          const dstPrefs = path.join(defDst, 'Preferences');
          await fsp.writeFile(dstPrefs, JSON.stringify(subset, null, 2), 'utf8');
          initialFiles.push(path.join('Default', 'Preferences'));
          migratedFields.push('Preferences(whitelist:profile.name,bookmark_bar,intl.accept_languages)');
        }
      }
    } catch (_) {
      skippedItems.push('Preferences(malformed)');
    }
  }

  if (options.migrationId && options.profileId) {
    initialFiles.push(MIGRATION_MARKER_NAME);
    const markerFile = path.join(dstDir, MIGRATION_MARKER_NAME);
    const markerPayload = {
      schemaVersion: MIGRATION_SCHEMA_VERSION,
      migrationId: options.migrationId,
      profileId: options.profileId,
      createdAt: new Date().toISOString(),
      initialFiles,
    };
    await fsp.writeFile(markerFile, JSON.stringify(markerPayload, null, 2), 'utf8');
  }

  return {
    copied: migratedFields.length > 0,
    copiedFiles: migratedFields.length,
    initialFiles,
    migratedFields,
    skippedItems,
    skippedEncryptedSecrets: true,
  };
}

async function writeManifestPhase(manifestFile, manifest) {
  manifest.updatedAt = new Date().toISOString();
  const tmp = `${manifestFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  await fsp.rename(tmp, manifestFile);
}

/**
 * Phased, recoverable migration of legacy OpenBrowser profiles.
 * Persists manifest BEFORE mutating target DB or filesystem; never touches source directory.
 */
async function migrateLegacyOpenBrowserData(options = {}) {
  const {
    sourceProfiles = [],
    sourceDataDir = null,
    targetEngine,
    userDataDir,
    targetBrowserMajor = null,
    copyNonCredentialData = true,
    simulateInterruptAfterPhase = null,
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

  const migrationId = `mig-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const { migrationsDir, manifestFile } = resolveSafeMigrationManifestPath(userDataDir, migrationId);
  await fsp.mkdir(migrationsDir, { recursive: true });

  const profileDataRoot = targetEngine.getProfileDataRoot?.() || targetEngine.profileDataRootPath;
  const manifest = {
    schemaVersion: MIGRATION_SCHEMA_VERSION,
    migrationId,
    phase: 'prepared',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sourceDataDir: sourceDataDir || null,
    profileDataRoot: profileDataRoot || null,
    migratedIds: [],
    copiedProfileIds: [],
    warnings: [],
    results: [],
    rolledBack: false,
    error: null,
  };

  // Persist BEFORE any target database or filesystem modifications
  await writeManifestPhase(manifestFile, manifest);
  if (simulateInterruptAfterPhase === 'prepared') {
    throw Object.assign(new Error('Simulated interruption after prepared phase'), { code: 'MIGRATION_INTERRUPTED', migrationId });
  }

  try {
    manifest.phase = 'copying';
    await writeManifestPhase(manifestFile, manifest);

    for (const item of rawProfiles) {
      if (!item || typeof item !== 'object' || !item.id || !item.name) continue;
      const existing = targetEngine.getProfile?.(item.id) || targetEngine.profiles?.get?.(item.id);
      const id = existing
        ? `${String(item.id).slice(0, 48)}-mig-${crypto.randomBytes(2).toString('hex')}`
        : String(item.id);
      assertProfileId(id);

      const legacyExec = String(item.browserExecutablePath || item.browserPath || '');
      if (legacyExec && isLegacyForbiddenKernelPath(legacyExec)) {
        manifest.warnings.push(`环境「${item.name}」原配置包含受禁定制内核路径 (${legacyExec})，已移除并切换为 Chrome Stable。`);
      }

      const startUrlCandidate = String(item.startUrl || item.platform?.startUrl || '').trim();
      const safeStartUrl = /^https?:\/\//i.test(startUrlCandidate) && !/access_token=|code=|client_secret=/i.test(startUrlCandidate)
        ? startUrlCandidate
        : '';

      const sanitizedPayload = {
        id,
        name: String(item.name).slice(0, 100),
        groupId: item.groupId || '',
        group_name: item.group_name || item.groupName || '',
        tag: item.tag || '',
        note: item.note || '',
        startUrl: safeStartUrl,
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

      let dataCopyResult = { copied: false, reason: 'skipped', migratedFields: [], skippedItems: ['All profile files'] };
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
              migratedFields: [],
              skippedItems: ['Profile Directory (Downgrade Blocked)'],
              reason: `禁止跨版本降级目录（源版本 Chrome ${sourceMajor} > 目标版本 ${targetBrowserMajor}）`,
            };
            manifest.warnings.push(`环境「${sanitizedPayload.name}」检测到版本跨级降级风险 (${sourceMajor} -> ${targetBrowserMajor})，仅迁移安全元数据并保留原目录，请重新登录。`);
          } else {
            const dstProfileDir = targetEngine.profileRoot(id);
            const rootCheck = await validateProfileRootSecure(profileDataRoot, dstProfileDir, id, { create: true });
            if (!rootCheck.ok) throw new Error(`Invalid migration target root: ${rootCheck.message}`);
            dataCopyResult = await copySafeProfileNonCredentialFiles(srcProfileDir, dstProfileDir, {
              migrationId,
              profileId: id,
            });
            manifest.copiedProfileIds.push(id);
            await writeManifestPhase(manifestFile, manifest);
          }
        }
      }

      if (simulateInterruptAfterPhase === 'copying') {
        throw Object.assign(new Error('Simulated interruption during copying phase'), { code: 'MIGRATION_INTERRUPTED', migrationId });
      }

      manifest.phase = 'committing';
      const saveRes = await targetEngine.saveProfile(sanitizedPayload);
      const saved = saveRes?.profile || saveRes;
      manifest.migratedIds.push(saved.id);
      manifest.results.push({
        sourceId: item.id,
        migratedId: saved.id,
        name: saved.name,
        reloginRequired: true,
        dataCopyResult,
      });
      await writeManifestPhase(manifestFile, manifest);
    }

    manifest.phase = 'completed';
    await writeManifestPhase(manifestFile, manifest);
    return manifest;
  } catch (err) {
    manifest.phase = manifest.migratedIds.length > 0 || manifest.copiedProfileIds.length > 0 ? 'partial' : 'failed';
    manifest.error = String(err?.message || err);
    await writeManifestPhase(manifestFile, manifest).catch(() => {});
    throw err;
  }
}

function validateManifestSchema(manifest, expectedId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Corrupt migration manifest: not a JSON object');
  }
  if (manifest.schemaVersion !== MIGRATION_SCHEMA_VERSION) {
    throw new Error(`Unsupported or corrupt migration manifest version: ${manifest.schemaVersion}`);
  }
  if (assertValidMigrationId(manifest.migrationId) !== expectedId) {
    throw new Error('Migration manifest ID mismatch');
  }
  if (!Array.isArray(manifest.migratedIds) || !Array.isArray(manifest.copiedProfileIds)) {
    throw new Error('Malformed migration manifest arrays');
  }
}

async function loadValidatedManifest(userDataDir, migrationId) {
  const { manifestFile, migrationId: safeId } = resolveSafeMigrationManifestPath(userDataDir, migrationId);
  if (!fs.existsSync(manifestFile)) {
    throw new Error(`Migration manifest not found: ${safeId}`);
  }
  const st = await fsp.lstat(manifestFile);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Migration manifest is invalid or symlink: ${safeId}`);
  }
  const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
  validateManifestSchema(manifest, safeId);
  return { manifestFile, manifest, safeId };
}

async function inspectDirForUserFilesAfterMigration(dir, initialFiles = []) {
  const expectedSet = new Set(initialFiles.map((rel) => path.normalize(rel).toLowerCase()));
  const newFiles = [];
  const stack = [{ full: dir, rel: '' }];
  while (stack.length && newFiles.length < 50) {
    const cur = stack.pop();
    const entries = await fsp.readdir(cur.full, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const rel = cur.rel ? path.join(cur.rel, ent.name) : ent.name;
      const full = path.join(cur.full, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push({ full, rel });
      } else if (ent.isFile()) {
        if (!expectedSet.has(path.normalize(rel).toLowerCase())) {
          newFiles.push(rel);
        }
      }
    }
  }
  return newFiles;
}

/**
 * Preview the exact filesystem & profile scope before executing rollback.
 */
async function previewRollbackLegacyMigration(migrationId, options = {}) {
  const { targetEngine, userDataDir } = options;
  const { manifest } = await loadValidatedManifest(userDataDir, migrationId);
  const dataRootRaw = targetEngine?.getProfileDataRoot?.() || targetEngine?.profileDataRootPath || manifest.profileDataRoot;
  const rootCheck = validateDataRootIsolationSecure(dataRootRaw);
  if (!rootCheck.ok) throw new Error(`Invalid profileDataRoot: ${rootCheck.message}`);

  const affectedProfiles = [];
  const warnings = [];
  for (const idRaw of new Set([...manifest.migratedIds, ...manifest.copiedProfileIds])) {
    const pid = assertProfileId(idRaw);
    const derivedDir = path.resolve(rootCheck.root, pid);
    const profileRecord = targetEngine?.getProfile?.(pid) || targetEngine?.profiles?.get?.(pid) || null;
    let markerOk = false;
    let newUserFiles = [];
    let dirExists = false;
    let ownedByAnotherProfile = false;
    let pathSafe = true;

    try {
      const check = await validateProfileRootSecure(rootCheck.root, derivedDir, pid, { create: false });
      pathSafe = check.ok && !isSystemBrowserDataRoot(derivedDir);
    } catch (_) {
      pathSafe = false;
    }

    if (pathSafe && fs.existsSync(derivedDir)) {
      dirExists = true;
      try {
        const marker = JSON.parse(await fsp.readFile(path.join(derivedDir, MIGRATION_MARKER_NAME), 'utf8'));
        markerOk = marker?.migrationId === manifest.migrationId && marker?.profileId === pid;
        if (markerOk) {
          newUserFiles = await inspectDirForUserFilesAfterMigration(derivedDir, marker.initialFiles || []);
        }
      } catch (_) {}
      if (profileRecord && profileRecord.migratedFromId === undefined && !manifest.migratedIds.includes(pid)) {
        ownedByAnotherProfile = true;
      }
      if (!markerOk) warnings.push(`目录 ${pid} 缺少当前迁移标记，禁止盲删`);
      if (newUserFiles.length) warnings.push(`工作区 ${pid} 在迁移后新增了 ${newUserFiles.length} 个文件，默认将转入可恢复暂存区`);
    }

    affectedProfiles.push({
      profileId: pid,
      derivedDir,
      dirExists,
      pathSafe,
      markerOk,
      ownedByAnotherProfile,
      newUserFilesCount: newUserFiles.length,
    });
  }

  return {
    migrationId: manifest.migrationId,
    phase: manifest.phase,
    rolledBack: Boolean(manifest.rolledBack),
    affectedProfiles,
    warnings,
  };
}

/**
 * Safely roll back a migration:
 * - Re-derives every path from validated profileDataRoot + assertProfileId (ignores raw manifest dirs)
 * - Verifies .envking-migration.json marker + non-symlink bounds + no ownership conflict
 * - Stages directories to recoverable trash instead of blind rm; preserves recovery if post-migration user data exists
 * - Fails loudly and sets phase='partial' if ANY deletion/move step fails (never falsifies rolledBack=true)
 */
async function rollbackLegacyMigration(migrationId, options = {}) {
  const { targetEngine, userDataDir, simulateDeleteFailureProfileId = null } = options;
  const { manifestFile, manifest } = await loadValidatedManifest(userDataDir, migrationId);
  if (manifest.rolledBack === true && manifest.phase === 'rolled_back') {
    return { success: true, alreadyRolledBack: true, migrationId: manifest.migrationId };
  }

  const dataRootRaw = targetEngine?.getProfileDataRoot?.() || targetEngine?.profileDataRootPath || manifest.profileDataRoot;
  const rootCheck = validateDataRootIsolationSecure(dataRootRaw);
  if (!rootCheck.ok) {
    throw new Error(`Refusing rollback: invalid profileDataRoot (${rootCheck.message})`);
  }

  const preview = await previewRollbackLegacyMigration(migrationId, options);
  const blocked = preview.affectedProfiles.filter((item) => item.dirExists && (!item.pathSafe || !item.markerOk || item.ownedByAnotherProfile));
  if (blocked.length) {
    throw Object.assign(
      new Error(`回滚被安全策略阻断：${blocked.map((b) => `${b.profileId}(safe=${b.pathSafe},marker=${b.markerOk},other=${b.ownedByAnotherProfile})`).join(', ')}`),
      { code: 'ROLLBACK_OWNERSHIP_BLOCKED', blocked },
    );
  }

  manifest.phase = 'rolling_back';
  await writeManifestPhase(manifestFile, manifest);

  const trashRoot = path.resolve(userDataDir, 'migration-trash', manifest.migrationId);
  await fsp.mkdir(trashRoot, { recursive: true });

  const stagedDirs = [];
  const deletedProfileIds = [];
  const failures = [];

  for (const item of preview.affectedProfiles) {
    const pid = item.profileId;
    if (item.dirExists) {
      try {
        if (simulateDeleteFailureProfileId && pid === simulateDeleteFailureProfileId) {
          throw Object.assign(new Error(`Simulated EBUSY while staging ${pid}`), { code: 'EBUSY' });
        }
        const dstTrash = path.join(trashRoot, pid);
        await fsp.rm(dstTrash, { recursive: true, force: true }).catch(() => {});
        await fsp.cp(item.derivedDir, dstTrash, { recursive: true });
        await fsp.rm(item.derivedDir, { recursive: true, force: false });
        if (fs.existsSync(item.derivedDir)) {
          throw Object.assign(new Error(`目录在移除后仍然存在: ${item.derivedDir}`), { code: 'RM_INCOMPLETE' });
        }
        stagedDirs.push({ profileId: pid, trashDir: dstTrash, hadNewUserFiles: item.newUserFilesCount > 0 });
      } catch (err) {
        failures.push({ profileId: pid, step: 'stage-dir', code: err?.code || 'STAGE_ERROR', message: err?.message || String(err) });
        continue;
      }
    }

    if (targetEngine && typeof targetEngine.deleteProfiles === 'function' && manifest.migratedIds.includes(pid)) {
      const stillInEngine = Boolean(targetEngine.getProfile?.(pid) || targetEngine.profiles?.get?.(pid));
      if (stillInEngine) {
        try {
          await targetEngine.deleteProfiles([pid], false);
          deletedProfileIds.push(pid);
        } catch (err) {
          failures.push({ profileId: pid, step: 'delete-profile-record', code: err?.code || 'DB_DELETE_ERROR', message: err?.message || String(err) });
        }
      }
    }
  }

  manifest.rollbackTrashDir = trashRoot;
  if (failures.length > 0) {
    manifest.phase = stagedDirs.length > 0 || deletedProfileIds.length > 0 ? 'partial' : 'failed';
    manifest.rolledBack = false;
    manifest.rollbackFailures = failures;
    await writeManifestPhase(manifestFile, manifest);
    const err = new Error(`迁移回滚未完全成功 (${failures.length} 项失败): ${failures[0].message}`);
    err.code = 'ROLLBACK_PARTIAL_FAILURE';
    err.failures = failures;
    throw err;
  }

  manifest.phase = 'rolled_back';
  manifest.rolledBack = true;
  manifest.rolledBackAt = new Date().toISOString();
  manifest.stagedDirs = stagedDirs;
  await writeManifestPhase(manifestFile, manifest);
  return {
    success: true,
    migrationId: manifest.migrationId,
    deletedProfileIds,
    stagedDirs,
    recoverableTrashRoot: trashRoot,
  };
}

async function listLegacyMigrations(userDataDir) {
  const migrationsDir = path.join(String(userDataDir || ''), 'migrations');
  if (!fs.existsSync(migrationsDir)) return [];
  const entries = await fsp.readdir(migrationsDir).catch(() => []);
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = await fsp.readFile(path.join(migrationsDir, name), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && MIGRATION_ID_RE.test(String(parsed.migrationId || ''))) {
        out.push(parsed);
      }
    } catch (_) {}
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

/**
 * Inspect migrations stuck in incomplete phases (`prepared`, `copying`, `committing`, `rolling_back`, `partial`)
 * and roll them back or finalize safely on recovery.
 */
async function recoverIncompleteMigrations(options = {}) {
  const { userDataDir, targetEngine } = options;
  const all = await listLegacyMigrations(userDataDir);
  const incompletePhases = new Set(['prepared', 'copying', 'committing', 'rolling_back', 'partial', 'failed']);
  const recovered = [];
  for (const m of all) {
    if (!incompletePhases.has(m.phase)) continue;
    try {
      const res = await rollbackLegacyMigration(m.migrationId, { userDataDir, targetEngine });
      recovered.push({ migrationId: m.migrationId, previousPhase: m.phase, outcome: 'rolled_back', res });
    } catch (err) {
      recovered.push({ migrationId: m.migrationId, previousPhase: m.phase, outcome: 'recovery-error', error: err.message });
    }
  }
  return recovered;
}

module.exports = {
  MIGRATION_ID_RE,
  MIGRATION_MARKER_NAME,
  MIGRATION_SCHEMA_VERSION,
  assertValidMigrationId,
  detectLegacyChromeMajor,
  detectLegacyOpenBrowserData,
  copySafeProfileNonCredentialFiles,
  migrateLegacyOpenBrowserData,
  previewRollbackLegacyMigration,
  listLegacyMigrations,
  rollbackLegacyMigration,
  recoverIncompleteMigrations,
};
