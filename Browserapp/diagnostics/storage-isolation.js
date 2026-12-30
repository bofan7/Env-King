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

  let rootReadable = false;
  if (root && fs.existsSync(root)) {
    try {
      fs.accessSync(root, fs.constants.R_OK);
      rootReadable = true;
    } catch (_) {
      rootReadable = false;
    }
  }

  let isolationAudit = { ok: false, count: 0, distinctRoots: 0, distinctPorts: 0, issues: [] };
  if (profileDataRoot && allProfiles.length) {
    try {
      const entries = allProfiles.map((p) => ({
        id: p.id,
        root: p.root || p.profileDirectory || (p.id ? path.join(profileDataRoot, String(p.id)) : null),
      }));
      isolationAudit = auditIsolation(entries, profileDataRoot);
    } catch (err) {
      isolationAudit = { ok: false, count: allProfiles.length, distinctRoots: 0, distinctPorts: 0, issues: [String(err?.message || err)] };
    }
  } else if (root && profileId) {
    isolationAudit = auditIsolation([{ id: profileId, root }]);
  } else {
    isolationAudit = { ok: false, count: 0, distinctRoots: 0, distinctPorts: 0, issues: ['缺少工作区根目录，无法核验隔离'] };
  }

  const issueMessages = (Array.isArray(isolationAudit.issues) ? isolationAudit.issues : [])
    .map((iss) => (typeof iss === 'string' ? iss : `${iss.id || ''}: ${iss.message || ''}`.trim()));
  if (root && !fs.existsSync(root)) {
    issueMessages.push('工作区用户目录尚未创建或不存在');
  } else if (root && !rootReadable) {
    issueMessages.push('工作区用户目录不可读取');
  }

  const storageStats = root ? await getProfileStorageStats(root) : null;

  const def = root ? path.join(root, 'Default') : null;
  const cookiesDbExists = Boolean(def && (fs.existsSync(path.join(def, 'Network', 'Cookies')) || fs.existsSync(path.join(def, 'Cookies'))));
  const localStorageExists = Boolean(def && fs.existsSync(path.join(def, 'Local Storage')));
  const indexedDbExists = Boolean(def && fs.existsSync(path.join(def, 'IndexedDB')));

  const isolatedDirectory = Boolean(
    root
    && fs.existsSync(root)
    && rootReadable
    && isolationAudit.ok
    && isolationAudit.distinctRoots > 0
    && issueMessages.length === 0,
  );

  return {
    profileId,
    root,
    rootExists: Boolean(root && fs.existsSync(root)),
    rootReadable,
    isolatedDirectory,
    auditSummary: {
      ok: isolationAudit.ok,
      count: isolationAudit.count || 0,
      distinctRoots: isolationAudit.distinctRoots || 0,
    },
    isolationIssues: issueMessages,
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
