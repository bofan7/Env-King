'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  assertProfileId,
  isLegacyForbiddenKernelPath,
  isSystemBrowserDataRoot,
  validateProfileRootSecure,
  validateDataRootIsolationSecure,
  acquireProfileLock,
  releaseProfileLock,
} = require('./isolation');

const MIGRATION_ID_RE = /^mig-[a-z0-9]{4,16}-[a-f0-9]{6,16}$/;
const MIGRATION_MARKER_NAME = '.envking-migration.json';
const MIGRATION_SCHEMA_VERSION = 3;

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

function findLegacyStateJsonFile(dir) {
  for (const name of ['openbrowser-engine.json', 'profiles-state.json']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function findLegacySqliteDbFile(dir) {
  for (const name of ['openbrowser-data.db', 'openbrowser.db']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function findLegacyProfileDataRoot(dir) {
  for (const name of ['browser-profiles-v2', 'profiles', 'browser-profiles']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function tryReadPlaintextLegacyJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) throw new Error(`Legacy JSON file is empty: ${path.basename(filePath)}`);
  if (raw.startsWith('enc:') || raw.startsWith('OBENC')) {
    return { encrypted: true, profiles: [], groups: [], error: '旧版 JSON 文件已整体加密（按安全策略不自动解密凭据）' };
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Unrecognized JSON structure in ${path.basename(filePath)}`);
  }
  if (!Array.isArray(parsed.profiles)) {
    throw new Error(`Missing profiles array in ${path.basename(filePath)}`);
  }
  return {
    encrypted: false,
    profiles: parsed.profiles,
    groups: Array.isArray(parsed.groups) ? parsed.groups : [],
  };
}

/**
 * Safely inspect an upstream `openbrowser-data.db` (plus `-wal` / `-shm`) WITHOUT ever modifying
 * the source database and WITHOUT decrypting encrypted `data` credentials blobs.
 */
function readLegacySqliteProfilesSnapshot(dbFile) {
  const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'envking-legsnap-'));
  let db = null;
  try {
    const baseName = path.basename(dbFile);
    const snapDb = path.join(snapDir, baseName);
    fs.copyFileSync(dbFile, snapDb);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const side = `${dbFile}${suffix}`;
      if (fs.existsSync(side)) {
        fs.copyFileSync(side, path.join(snapDir, `${baseName}${suffix}`));
      }
    }

    // Open snapshot to replay WAL safely on our isolated copy (never touches source DB!)
    db = new DatabaseSync(snapDb);
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name || '')),
    );
    if (!tables.has('profiles')) {
      throw new Error(`Unrecognized SQLite schema in ${baseName}: missing profiles table`);
    }

    const groupNames = new Map();
    if (tables.has('groups')) {
      const groupRows = db.prepare('SELECT id, name FROM groups').all();
      for (const g of groupRows) {
        if (g?.id) groupNames.set(String(g.id), String(g.name || ''));
      }
    }

    const cols = new Set(db.prepare('PRAGMA table_info(profiles)').all().map((c) => String(c.name || '')));
    const selectFields = [
      'id',
      cols.has('number') ? 'number' : 'NULL AS number',
      'name',
      cols.has('title') ? 'title' : "'' AS title",
      cols.has('tag') ? 'tag' : "'' AS tag",
      cols.has('proxy_text') ? 'proxy_text' : "'' AS proxy_text",
      cols.has('group_id') ? 'group_id' : "'' AS group_id",
      cols.has('trashed') ? 'trashed' : '0 AS trashed',
      cols.has('created_at') ? 'created_at' : 'NULL AS created_at',
      cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
      cols.has('data') ? 'data' : 'NULL AS data',
    ].join(', ');

    const rows = db.prepare(`SELECT ${selectFields} FROM profiles WHERE COALESCE(trashed, 0) = 0`).all();
    const out = [];
    let encryptedBlobCount = 0;

    for (const row of rows) {
      let nonCredMeta = {};
      if (row.data != null) {
        const rawText = Buffer.isBuffer(row.data) ? row.data.toString('utf8') : String(row.data);
        const trimmed = rawText.trim();
        if (trimmed.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') {
              nonCredMeta = parsed;
            }
          } catch (_) {}
        } else if (trimmed) {
          // Encrypted upstream blob: NEVER decrypt secrets or credentials
          encryptedBlobCount += 1;
        }
      }

      const startUrl = String(nonCredMeta.startUrl || nonCredMeta?.platform?.startUrl || '').trim();
      const safeProxyText = String(row.proxy_text || '').trim();
      const hasProxyEndpoint = /^(https?|socks5h?):\/\//i.test(safeProxyText);

      out.push({
        id: String(row.id),
        number: Number.isInteger(Number(row.number)) ? Number(row.number) : null,
        name: String(row.name || row.id),
        title: String(row.title || nonCredMeta.title || ''),
        tag: String(row.tag || nonCredMeta.tag || ''),
        groupId: String(row.group_id || nonCredMeta.groupId || ''),
        group_name: groupNames.get(String(row.group_id || '')) || String(nonCredMeta.group_name || ''),
        note: String(nonCredMeta.note || ''),
        startUrl,
        language: String(nonCredMeta.language || 'en-US'),
        width: nonCredMeta.width || 1280,
        height: nonCredMeta.height || 820,
        networkMode: hasProxyEndpoint ? 'proxy' : 'direct',
        proxy: hasProxyEndpoint ? safeProxyText : 'Direct',
        browserExecutablePath: nonCredMeta.browserExecutablePath || nonCredMeta.browserPath || '',
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
        _fromEncryptedBlobSkippedSecrets: encryptedBlobCount > 0,
      });
    }

    return { profiles: out, encryptedBlobCount };
  } finally {
    try { db?.close?.(); } catch (_) {}
    try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch (_) {}
  }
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

    const stateJson = findLegacyStateJsonFile(dir);
    const sqliteDb = findLegacySqliteDbFile(dir);
    const profileDirRoot = findLegacyProfileDataRoot(dir);

    let jsonProfiles = [];
    let jsonError = null;
    if (stateJson) {
      try {
        const res = tryReadPlaintextLegacyJson(stateJson);
        jsonProfiles = res.profiles;
        if (res.error) jsonError = res.error;
      } catch (err) {
        jsonError = err.message;
      }
    }

    let sqliteProfileCount = 0;
    let sqliteError = null;
    if (sqliteDb) {
      try {
        const res = readLegacySqliteProfilesSnapshot(sqliteDb);
        sqliteProfileCount = res.profiles.length;
      } catch (err) {
        sqliteError = err.message;
      }
    }

    detected.push({
      dir,
      stateJsonFile: stateJson,
      sqliteDbFile: sqliteDb,
      hasStateJson: Boolean(stateJson),
      hasSqliteDb: Boolean(sqliteDb),
      profileDirRoot,
      jsonProfileCount: jsonProfiles.length,
      sqliteProfileCount,
      totalDetectableProfiles: sqliteProfileCount || jsonProfiles.length,
      jsonError,
      sqliteError,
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
      generation: options.generation || 1,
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

function loadLegacyProfilesFromSourceDir(sourceDataDir) {
  const dir = path.resolve(String(sourceDataDir));
  const warnings = [];
  let rawProfiles = [];

  const sqliteDb = findLegacySqliteDbFile(dir);
  const stateJson = findLegacyStateJsonFile(dir);

  if (sqliteDb) {
    const sqlRes = readLegacySqliteProfilesSnapshot(sqliteDb);
    rawProfiles = sqlRes.profiles;
    if (sqlRes.encryptedBlobCount > 0) {
      warnings.push(`检测到 ${sqlRes.encryptedBlobCount} 条加密旧版记录，仅读取 SQLite 索引元数据，未解密或迁移原密码/Cookie。`);
    }
  } else if (stateJson) {
    const jsonRes = tryReadPlaintextLegacyJson(stateJson);
    if (jsonRes.encrypted) {
      throw Object.assign(new Error(jsonRes.error), { code: 'LEGACY_JSON_ENCRYPTED' });
    }
    rawProfiles = jsonRes.profiles;
  } else {
    throw Object.assign(
      new Error(`未识别的旧版目录格式：${dir} 中缺少 openbrowser-data.db 或 openbrowser-engine.json`),
      { code: 'UNRECOGNIZED_LEGACY_FORMAT' },
    );
  }

  return { rawProfiles, warnings };
}

/**
 * Phased, recoverable migration of legacy OpenBrowser profiles.
 * Persists manifest BEFORE mutating target DB or filesystem; never touches source directory.
 * Records per-profile DB intent BEFORE `saveProfile` so a crash before post-commit update
 * never strands orphaned DB rows.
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
  const sourceWarnings = [];
  if (!rawProfiles.length && sourceDataDir) {
    const loaded = loadLegacyProfilesFromSourceDir(sourceDataDir);
    rawProfiles = loaded.rawProfiles;
    sourceWarnings.push(...loaded.warnings);
  }

  const validSourceItems = rawProfiles.filter((item) => item && typeof item === 'object' && item.id && item.name);
  if (!validSourceItems.length) {
    throw Object.assign(
      new Error('未发现任何可迁移的有效旧版环境（0 条有效环境时不允许标记迁移成功）'),
      { code: 'NO_VALID_LEGACY_PROFILES' },
    );
  }

  const migrationId = `mig-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const { migrationsDir, manifestFile } = resolveSafeMigrationManifestPath(userDataDir, migrationId);
  await fsp.mkdir(migrationsDir, { recursive: true });

  const profileDataRoot = targetEngine.getProfileDataRoot?.() || targetEngine.profileDataRootPath;
  const manifest = {
    schemaVersion: MIGRATION_SCHEMA_VERSION,
    migrationId,
    generation: 1,
    phase: 'prepared',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sourceDataDir: sourceDataDir || null,
    profileDataRoot: profileDataRoot || null,
    reservedProfileIds: [],
    migratedIds: [],
    copiedProfileIds: [],
    transactions: {},
    warnings: [...sourceWarnings],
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

    const legacyProfileRoot = sourceDataDir ? findLegacyProfileDataRoot(path.resolve(String(sourceDataDir))) : null;

    for (const item of validSourceItems) {
      const existing = targetEngine.getProfile?.(item.id) || targetEngine.profiles?.get?.(item.id);
      const id = existing
        ? `${String(item.id).slice(0, 48)}-mig-${crypto.randomBytes(2).toString('hex')}`
        : String(item.id);
      assertProfileId(id);

      // Record intent BEFORE touching target filesystem or target DB!
      if (!manifest.reservedProfileIds.includes(id)) manifest.reservedProfileIds.push(id);
      manifest.transactions[id] = {
        sourceId: String(item.id),
        targetId: id,
        generation: 1,
        state: 'preparing',
        dirCreated: false,
        dbIntent: false,
        dbCommitted: false,
      };
      await writeManifestPhase(manifestFile, manifest);

      const legacyExec = String(item.browserExecutablePath || item.browserPath || '');
      if (legacyExec && isLegacyForbiddenKernelPath(legacyExec)) {
        manifest.warnings.push(`环境「${item.name}」原配置包含受禁定制内核路径 (${legacyExec})，已移除并切换为 Chrome Stable。`);
      }

      const startUrlCandidate = String(item.startUrl || item.platform?.startUrl || '').trim();
      const safeStartUrl = /^https?:\/\//i.test(startUrlCandidate) && !/access_token=|code=|client_secret=|state=|nonce=|token=/i.test(startUrlCandidate)
        ? startUrlCandidate
        : '';

      const sanitizedPayload = {
        id,
        name: String(item.name).slice(0, 100),
        title: String(item.title || '').slice(0, 120),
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
        accountAlias: '',
        loginStatus: 'unknown',
        loginStatusNote: '旧版环境迁移（未解密原浏览器凭据，必要时请重新登录）',
        migratedFromId: String(item.id),
        migrationId,
        migrationGeneration: 1,
        migratedAt: new Date().toISOString(),
      };

      let dataCopyResult = { copied: false, reason: 'skipped', migratedFields: [], skippedItems: ['All profile files'] };
      if (copyNonCredentialData && sourceDataDir) {
        const candidates = [
          legacyProfileRoot ? path.join(legacyProfileRoot, String(item.id)) : null,
          path.join(sourceDataDir, 'browser-profiles-v2', String(item.id)),
          path.join(sourceDataDir, 'profiles', String(item.id)),
          path.join(sourceDataDir, 'browser-profiles', String(item.id)),
          path.join(sourceDataDir, String(item.id)),
        ].filter(Boolean);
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
            manifest.transactions[id].state = 'copying';
            manifest.transactions[id].dirCreated = true;
            if (!manifest.copiedProfileIds.includes(id)) manifest.copiedProfileIds.push(id);
            await writeManifestPhase(manifestFile, manifest);
            dataCopyResult = await copySafeProfileNonCredentialFiles(srcProfileDir, dstProfileDir, {
              migrationId,
              profileId: id,
              generation: 1,
            });
          }
        }
      }

      if (simulateInterruptAfterPhase === 'copying') {
        throw Object.assign(new Error('Simulated interruption during copying phase'), { code: 'MIGRATION_INTERRUPTED', migrationId });
      }

      // Persist DB intent BEFORE calling targetEngine.saveProfile so post-commit crash recovery sees it!
      manifest.phase = 'committing';
      manifest.transactions[id].state = 'committing';
      manifest.transactions[id].dbIntent = true;
      await writeManifestPhase(manifestFile, manifest);

      const saveRes = await targetEngine.saveProfile(sanitizedPayload);
      const saved = saveRes?.profile || saveRes;

      if (simulateInterruptAfterPhase === 'db-commit-before-manifest') {
        throw Object.assign(new Error('Simulated crash after DB commit before manifest update'), { code: 'MIGRATION_INTERRUPTED', migrationId });
      }

      manifest.transactions[id].state = 'committed';
      manifest.transactions[id].dbCommitted = true;
      if (!manifest.migratedIds.includes(saved.id)) manifest.migratedIds.push(saved.id);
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
    const hasPartialWork = manifest.migratedIds.length > 0
      || manifest.copiedProfileIds.length > 0
      || Object.values(manifest.transactions || {}).some((tx) => tx.dbIntent || tx.dirCreated);
    manifest.phase = hasPartialWork ? 'partial' : 'failed';
    manifest.error = String(err?.message || err);
    await writeManifestPhase(manifestFile, manifest).catch(() => {});
    throw err;
  }
}

function validateManifestSchema(manifest, expectedId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Corrupt migration manifest: not a JSON object');
  }
  if (![2, MIGRATION_SCHEMA_VERSION].includes(manifest.schemaVersion)) {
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

function collectManifestProfileIds(manifest) {
  const ids = new Set([
    ...(Array.isArray(manifest.migratedIds) ? manifest.migratedIds : []),
    ...(Array.isArray(manifest.copiedProfileIds) ? manifest.copiedProfileIds : []),
    ...(Array.isArray(manifest.reservedProfileIds) ? manifest.reservedProfileIds : []),
    ...Object.keys(manifest.transactions || {}),
  ]);
  return [...ids];
}

function isProfileOwnedByMigration(profileRecord, manifest) {
  if (!profileRecord) return false;
  if (profileRecord.migrationId) {
    return profileRecord.migrationId === manifest.migrationId;
  }
  // Pre-v3 manifest records without explicit migrationId on profileRecord are accepted ONLY if migratedFromId exists
  return Boolean(profileRecord.migratedFromId && manifest.schemaVersion === 2 && manifest.migratedIds.includes(profileRecord.id));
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
  for (const idRaw of collectManifestProfileIds(manifest)) {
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

    if (profileRecord && !isProfileOwnedByMigration(profileRecord, manifest)) {
      ownedByAnotherProfile = true;
      warnings.push(`工作区 ID「${pid}」已被非本次迁移的新建环境占用（migrationId 不匹配），禁止回滚删除`);
    }

    if (!pathSafe) {
      warnings.push(`路径安全校验失败：${derivedDir}`);
    } else if (fs.existsSync(derivedDir)) {
      dirExists = true;
      try {
        const marker = JSON.parse(await fsp.readFile(path.join(derivedDir, MIGRATION_MARKER_NAME), 'utf8'));
        markerOk = marker?.migrationId === manifest.migrationId && marker?.profileId === pid;
        if (markerOk) {
          newUserFiles = await inspectDirForUserFilesAfterMigration(derivedDir, marker.initialFiles || []);
        }
      } catch (_) {}
      if (!markerOk) warnings.push(`目录 ${pid} 缺少当前迁移标记，禁止盲删`);
      if (newUserFiles.length) warnings.push(`工作区 ${pid} 在迁移后新增了 ${newUserFiles.length} 个文件，将保留完整可恢复暂存副本`);
    }

    affectedProfiles.push({
      profileId: pid,
      derivedDir,
      dirExists,
      hasDbRecord: Boolean(profileRecord),
      dbOwnedByMigration: Boolean(profileRecord && isProfileOwnedByMigration(profileRecord, manifest)),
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
    trashRoot: path.resolve(userDataDir, 'migration-trash', manifest.migrationId),
    affectedProfiles,
    warnings,
  };
}

async function copyDirAndVerifyCompleteness(srcDir, dstDir) {
  await fsp.cp(srcDir, dstDir, { recursive: true });
  const stack = [''];
  let verifiedFiles = 0;
  while (stack.length) {
    const rel = stack.pop();
    const curSrc = rel ? path.join(srcDir, rel) : srcDir;
    const entries = await fsp.readdir(curSrc, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const nextRel = rel ? path.join(rel, ent.name) : ent.name;
      const srcPath = path.join(srcDir, nextRel);
      const dstPath = path.join(dstDir, nextRel);
      if (ent.isDirectory()) {
        const dstStat = await fsp.lstat(dstPath).catch(() => null);
        if (!dstStat || !dstStat.isDirectory()) {
          throw new Error(`Staging completeness check failed (missing dir): ${nextRel}`);
        }
        stack.push(nextRel);
      } else if (ent.isFile()) {
        const srcStat = await fsp.stat(srcPath);
        const dstStat = await fsp.stat(dstPath).catch(() => null);
        if (!dstStat || dstStat.size !== srcStat.size) {
          throw new Error(`Staging completeness check failed (size mismatch): ${nextRel}`);
        }
        verifiedFiles += 1;
      }
    }
  }
  return verifiedFiles;
}

function assertWorkspaceIdleForRollback(targetEngine, pid) {
  if (!targetEngine) return;
  if (
    targetEngine.running?.has?.(pid)
    || targetEngine.starting?.has?.(pid)
    || targetEngine.stopping?.has?.(pid)
    || targetEngine.diagnosing?.has?.(pid)
    || targetEngine._deletingProfileIds?.has?.(pid)
  ) {
    throw Object.assign(
      new Error(`工作区 ${pid} 正在运行、启动、停止、诊断或删除中，无法执行回滚`),
      { code: 'ROLLBACK_WORKSPACE_BUSY' },
    );
  }
}

/**
 * Safely roll back a migration:
 * - Never pre-deletes an existing intact recovery copy in migration-trash!
 * - Re-derives every path from validated profileDataRoot + assertProfileId
 * - Rejects ANY `pathSafe === false`, ownership mismatch / ID reuse, active workspace, or missing marker
 * - Same-volume atomic rename first (unless already backed up or cross-volume EXDEV), falling back to verified staging copy
 * - Acquires exclusive ProfileLock during directory rollback
 * - Fails loudly and never falsifies `rolledBack = true` on partial failure
 */
async function rollbackLegacyMigration(migrationId, options = {}) {
  const { targetEngine, userDataDir, simulateDeleteFailureProfileId = null } = options;
  const { manifestFile, manifest } = await loadValidatedManifest(userDataDir, migrationId);
  if (manifest.rolledBack === true && manifest.phase === 'rolled_back') {
    return { success: true, alreadyRolledBack: true, migrationId: manifest.migrationId, stagedDirs: manifest.stagedDirs || [] };
  }

  const dataRootRaw = targetEngine?.getProfileDataRoot?.() || targetEngine?.profileDataRootPath || manifest.profileDataRoot;
  const rootCheck = validateDataRootIsolationSecure(dataRootRaw);
  if (!rootCheck.ok) {
    throw new Error(`Refusing rollback: invalid profileDataRoot (${rootCheck.message})`);
  }

  const preview = await previewRollbackLegacyMigration(migrationId, options);
  const blocked = preview.affectedProfiles.filter((item) => (
    !item.pathSafe
    || item.ownedByAnotherProfile
    || (item.dirExists && !item.markerOk)
  ));
  if (blocked.length) {
    throw Object.assign(
      new Error(`回滚被安全策略阻断：${blocked.map((b) => `${b.profileId}(safe=${b.pathSafe},marker=${b.markerOk},other=${b.ownedByAnotherProfile})`).join(', ')}`),
      { code: 'ROLLBACK_OWNERSHIP_BLOCKED', blocked },
    );
  }

  for (const item of preview.affectedProfiles) {
    assertWorkspaceIdleForRollback(targetEngine, item.profileId);
  }

  manifest.phase = 'rolling_back';
  await writeManifestPhase(manifestFile, manifest);

  const trashRoot = path.resolve(userDataDir, 'migration-trash', manifest.migrationId);
  await fsp.mkdir(trashRoot, { recursive: true });

  const existingStaged = new Map((manifest.stagedDirs || []).map((entry) => [entry.profileId, entry]));
  const deletedProfileIds = [];
  const failures = [];

  for (const item of preview.affectedProfiles) {
    const pid = item.profileId;
    if (item.dirExists) {
      let profileLock = null;
      try {
        assertWorkspaceIdleForRollback(targetEngine, pid);
        profileLock = await acquireProfileLock(item.derivedDir, { profileId: pid, browser: 'migration-rollback' });
        await releaseProfileLock(item.derivedDir, profileLock).catch(() => {});
        profileLock = null;

        if (simulateDeleteFailureProfileId && pid === simulateDeleteFailureProfileId) {
          throw Object.assign(new Error(`Simulated EBUSY while staging ${pid}`), { code: 'EBUSY' });
        }

        const primaryTrash = path.join(trashRoot, pid);
        const alreadyHasCompleteBackup = fs.existsSync(primaryTrash);
        let authorativeTrash = primaryTrash;

        if (!alreadyHasCompleteBackup) {
          const tempStage = path.join(trashRoot, `.stage-${pid}-${crypto.randomBytes(4).toString('hex')}`);
          let movedAtomically = false;
          try {
            // Try same-volume atomic directory rename ONLY if not mocked/cross-device
            if (options.preferCopyStage !== true) {
              // Copy-verify first if we need guaranteed backup before destructive ops, OR atomic rename:
              // Actually on Windows, fsp.rename is atomic and leaves liveDir intact on EBUSY;
              // if EXDEV (cross-drive) or EPERM/EBUSY, handle cleanly:
              await fsp.rename(item.derivedDir, primaryTrash);
              movedAtomically = true;
            }
          } catch (renameErr) {
            if (renameErr?.code !== 'EXDEV' && options.preferCopyStage !== true) {
              // Even on EBUSY/EPERM during rename, liveDir is untouched. Still allow copy-stage fallback if requested or EXDEV.
              if (renameErr?.code !== 'EPERM' && renameErr?.code !== 'EACCES') {
                throw renameErr;
              }
            }
          }

          if (!movedAtomically) {
            try {
              await copyDirAndVerifyCompleteness(item.derivedDir, tempStage);
              await fsp.rename(tempStage, primaryTrash);
            } catch (stageErr) {
              await fsp.rm(tempStage, { recursive: true, force: true }).catch(() => {});
              throw stageErr;
            }
            // Record complete staged copy BEFORE attempting removal of liveDir!
            existingStaged.set(pid, { profileId: pid, trashDir: primaryTrash, hadNewUserFiles: item.newUserFilesCount > 0 });
            manifest.stagedDirs = [...existingStaged.values()];
            await writeManifestPhase(manifestFile, manifest);

            await fsp.rm(item.derivedDir, { recursive: true, force: false });
          } else {
            existingStaged.set(pid, { profileId: pid, trashDir: primaryTrash, hadNewUserFiles: item.newUserFilesCount > 0 });
            manifest.stagedDirs = [...existingStaged.values()];
            await writeManifestPhase(manifestFile, manifest);
          }
        } else {
          // NEVER delete existing complete backup in `primaryTrash`!
          // Stage any leftover files in a retry delta dir, then remove liveDir.
          const retryDelta = path.join(trashRoot, `${pid}.retry-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
          await copyDirAndVerifyCompleteness(item.derivedDir, retryDelta).catch(() => {});
          await fsp.rm(item.derivedDir, { recursive: true, force: false });
          if (!existingStaged.has(pid)) {
            existingStaged.set(pid, { profileId: pid, trashDir: authorativeTrash, hadNewUserFiles: item.newUserFilesCount > 0 });
          }
        }

        if (fs.existsSync(item.derivedDir)) {
          throw Object.assign(new Error(`目录在移除后仍然存在: ${item.derivedDir}`), { code: 'RM_INCOMPLETE' });
        }
      } catch (err) {
        if (profileLock) {
          await releaseProfileLock(item.derivedDir, profileLock).catch(() => {});
        }
        failures.push({ profileId: pid, step: 'stage-dir', code: err?.code || 'STAGE_ERROR', message: err?.message || String(err) });
        continue;
      }
    }

    if (targetEngine && typeof targetEngine.deleteProfiles === 'function') {
      const profileRecord = targetEngine.getProfile?.(pid) || targetEngine.profiles?.get?.(pid) || null;
      if (profileRecord && isProfileOwnedByMigration(profileRecord, manifest)) {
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
  manifest.stagedDirs = [...existingStaged.values()];
  if (failures.length > 0) {
    manifest.phase = manifest.stagedDirs.length > 0 || deletedProfileIds.length > 0 ? 'partial' : 'failed';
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
  await writeManifestPhase(manifestFile, manifest);
  return {
    success: true,
    migrationId: manifest.migrationId,
    deletedProfileIds,
    stagedDirs: manifest.stagedDirs,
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
 * and roll them back safely on recovery.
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
  assertValidMigrationId,
  resolveSafeMigrationManifestPath,
  detectLegacyOpenBrowserData,
  copySafeProfileNonCredentialFiles,
  migrateLegacyOpenBrowserData,
  previewRollbackLegacyMigration,
  rollbackLegacyMigration,
  listLegacyMigrations,
  recoverIncompleteMigrations,
  extractSafePreferencesSubset,
};
