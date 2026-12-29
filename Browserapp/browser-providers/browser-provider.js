'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const { isPidAlive } = require('../automation/isolation');
const { killProcessTree, processIdentity } = require('../automation/protocol/cross-platform');
const { resolveVerifiedWinInspectExe } = require('../native/win-inspect-client');

const execFileAsync = promisify(execFile);

async function sendGracefulCloseWindows(targetPid) {
  let posted = 0;
  let inspectOut = '';
  const winInspectExe = resolveVerifiedWinInspectExe();
  try {
    const { stdout } = await execFileAsync(winInspectExe, ['--close-pid', String(targetPid)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    inspectOut = String(stdout || '').trim();
    const parsed = inspectOut ? JSON.parse(inspectOut) : null;
    posted = Number(parsed?.posted || 0);
  } catch (_) {}
  if (posted === 0) {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(targetPid)], {
        windowsHide: true,
        timeout: 5000,
      });
    } catch (_) {}
  }
  return { posted, inspectOut };
}

/**
 * Stop a managed browser process ONLY after verifying PID, real executable path,
 * process creation time, isolated --user-data-dir, and profile ownership.
 * Refuses to terminate if ANY required ownership evidence is missing or mismatches.
 */
async function stopVerifiedBrowserProcess(context = {}) {
  const tStop0 = Date.now();
  const perfTiming = process.env.ENV_KING_PERF_TIMING === '1';
  const {
    child,
    pid,
    root,
    executablePath,
    profileId = null,
    creationTimeMs = null,
    timeoutMs = 6500,
  } = context;
  const targetPid = Number(pid || child?.pid || 0);
  if (!Number.isSafeInteger(targetPid) || targetPid <= 0) {
    return { stopped: true, graceful: true, alreadyExited: true };
  }
  if (!isPidAlive(targetPid)) {
    return { stopped: true, graceful: true, alreadyExited: true };
  }
  if (!executablePath || !root || !creationTimeMs) {
    return {
      stopped: false,
      graceful: false,
      ownershipMismatch: true,
      reason: 'Missing executablePath, isolated user-data-dir, or creationTimeMs for strict pre-stop ownership check',
    };
  }

  const identityOptions = {
    expectedExecutables: [executablePath],
    expectedUserDataDir: root,
    expectedProfileId: profileId || null,
    expectedCreationTimeMs: creationTimeMs,
    requireCreationTime: true,
    requireUserDataDir: true,
  };

  const preCheck = processIdentity(targetPid, identityOptions);
  if (!preCheck.ok) {
    if (preCheck.reason === 'process is not running' && !isPidAlive(targetPid)) {
      return { stopped: true, graceful: true, alreadyExited: true };
    }
    return {
      stopped: false,
      graceful: false,
      ownershipMismatch: true,
      reason: preCheck.reason || 'Process ownership verification failed before stop',
    };
  }
  const tPreCheckMs = Date.now() - tStop0;

  // Graceful WM_CLOSE / SIGTERM first (never /T or /F on initial stop)
  let graceful = false;
  if (process.platform === 'win32') {
    const closeInfo = await sendGracefulCloseWindows(targetPid);
    const tSentMs = Date.now() - tStop0;
    const deadline = Date.now() + Math.max(1500, timeoutMs);
    while (Date.now() < deadline) {
      if (!isPidAlive(targetPid)) {
        graceful = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (perfTiming) {
      console.log(`[envking-timing] stop-provider pid=${targetPid} posted=${closeInfo.posted} preCheckMs=${tPreCheckMs} closeSentMs=${tSentMs} waitDoneMs=${Date.now() - tStop0} graceful=${graceful}`);
    }
  } else {
    try { process.kill(targetPid, 'SIGTERM'); } catch (_) {}
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    while (Date.now() < deadline) {
      if (!isPidAlive(targetPid)) {
        graceful = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }

  // Forced close ONLY after explicit graceful exit timeout AND fresh identity re-check inside killProcessTree
  let forceAttempted = false;
  if (!graceful && isPidAlive(targetPid)) {
    forceAttempted = true;
    await killProcessTree(targetPid, {
      force: true,
      ...identityOptions,
    }).catch(() => false);
    const killDeadline = Date.now() + 1500;
    while (isPidAlive(targetPid) && Date.now() < killDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }

  return {
    stopped: !isPidAlive(targetPid),
    graceful,
    forceAttempted,
    verifiedOwnership: true,
  };
}

/**
 * Abstract BrowserProvider contract.
 */
class BrowserProvider {
  constructor(id, options = {}) {
    if (!id) throw new Error('BrowserProvider requires an id');
    this.id = String(id);
    this.options = options;
  }

  async discover() {
    throw new Error(`${this.constructor.name}.discover() not implemented`);
  }

  async validate(_candidatePath) {
    throw new Error(`${this.constructor.name}.validate() not implemented`);
  }

  async getVersion() {
    throw new Error(`${this.constructor.name}.getVersion() not implemented`);
  }

  getCapabilities() {
    throw new Error(`${this.constructor.name}.getCapabilities() not implemented`);
  }

  async getExecutablePath() {
    throw new Error(`${this.constructor.name}.getExecutablePath() not implemented`);
  }

  async getUpdateStatus() {
    return {
      managedByProvider: false,
      autoUpdate: Boolean(this.getCapabilities()?.autoUpdate),
      status: 'unknown',
    };
  }

  async launch(_launchOptions) {
    throw new Error(`${this.constructor.name}.launch() not implemented`);
  }

  async stop(_runningContext) {
    throw new Error(`${this.constructor.name}.stop() not implemented`);
  }

  async healthCheck(_runningContext) {
    return { ok: false, alive: false, reason: 'not implemented' };
  }
}

module.exports = { BrowserProvider, stopVerifiedBrowserProcess };
