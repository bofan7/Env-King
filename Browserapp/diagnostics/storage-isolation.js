'use strict';

const fs = require('fs');
const path = require('path');
const { lockPath, auditIsolation, isPidAlive } = require('../automation/isolation');
const { getProfileStorageStats } = require('../engine/account-manager');

/**
 * Audit storage & directory isolation for a target profile.
 * Never attempts to decrypt Chrome DPAPI / App-Bound cookies or login data.
 */
async function inspectProfileStorageIsolation(options = {}) {
  const {
    profileId,
    profileDataRoot,
    profileRoot,
    allProfiles = [],
    running = false,
  } = options;

  const root = profileRoot || (profileDataRoot && profileId ? path.join(profileDataRoot, profileId) : null);
  const lockFile = root ? lockPath(root) : null;
  let lockState = {
    exists: false,
    pid: null,
    alive: false,
    status: '正常',
  };
  if (lockFile && fs.existsSync(lockFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const pid = Number(parsed?.pid) || null;
      const alive = Boolean(pid && isPidAlive(pid));
      lockState = {
        exists: true,
        pid,
        alive,
        status: running ? (alive ? '正常' : '隔离异常') : (alive ? '信息可见' : '正常'),
      };
    } catch (_) {
      lockState = { exists: true, pid: null, alive: false, status: '隔离异常' };
    }
  }

  let isolationAudit = { ok: true, issues: [] };
  if (profileDataRoot && allProfiles.length) {
    try {
      isolationAudit = await auditIsolation(allProfiles, profileDataRoot);
    } catch (err) {
      isolationAudit = { ok: false, issues: [String(err?.message || err)] };
    }
  }

  const storageStats = root ? await getProfileStorageStats(root) : null;

  const def = root ? path.join(root, 'Default') : null;
  const cookiesDbExists = Boolean(def && (fs.existsSync(path.join(def, 'Network', 'Cookies')) || fs.existsSync(path.join(def, 'Cookies'))));
  const localStorageExists = Boolean(def && fs.existsSync(path.join(def, 'Local Storage')));
  const indexedDbExists = Boolean(def && fs.existsSync(path.join(def, 'IndexedDB')));

  return {
    profileId,
    root,
    isolatedDirectory: Boolean(root && isolationAudit.ok),
    isolationIssues: Array.isArray(isolationAudit.issues) ? isolationAudit.issues : [],
    lockState,
    storageStats,
    artifacts: {
      cookiesDbPresent: cookiesDbExists,
      localStorageDirPresent: localStorageExists,
      indexedDbDirPresent: indexedDbExists,
      credentialsAccessPolicy: 'never-decrypt-browser-secrets',
    },
  };
}

module.exports = {
  inspectProfileStorageIsolation,
};
