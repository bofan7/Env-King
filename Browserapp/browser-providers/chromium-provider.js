'use strict';

const fs = require('fs');
const { BrowserProvider, stopVerifiedBrowserProcess } = require('./browser-provider');
const { getCapabilitiesForProvider } = require('./browser-capabilities');
const { verifyBrowserBinary, verifyBrowserBinarySync } = require('./binary-verification');
const { isPidAlive } = require('../automation/isolation');
const { spawn } = require('child_process');

/**
 * Provider for official Chromium snapshots or explicitly marked user-built Chromium.
 */
class ChromiumProvider extends BrowserProvider {
  constructor(options = {}) {
    super('chromium', options);
    this.customPath = options.executablePath || null;
  }

  getCapabilities() {
    return getCapabilitiesForProvider(this.id);
  }

  async discover() {
    if (!this.customPath || !fs.existsSync(this.customPath)) return [];
    const verification = await this.validate(this.customPath);
    return [{
      providerId: this.id,
      name: 'Chromium',
      path: verification.executablePath || this.customPath,
      version: verification.version || null,
      verified: verification.ok,
      verification,
    }];
  }

  discoverSync() {
    if (!this.customPath || !fs.existsSync(this.customPath)) return null;
    const verification = this.validateSync(this.customPath);
    if (!verification.ok) return null;
    return {
      providerId: this.id,
      id: this.id,
      name: 'Chromium',
      source: this.id,
      path: verification.realPath || verification.executablePath,
      version: verification.version || 'chromium',
      independent: true,
      verified: true,
      verification,
      capabilities: this.getCapabilities(),
    };
  }

  validateSync(candidatePath = null) {
    const target = candidatePath || this.customPath;
    if (!target) {
      return {
        ok: false,
        status: 'unverified',
        reason: 'Chromium path is not configured',
        executablePath: null,
      };
    }
    return verifyBrowserBinarySync(target, {
      providerId: this.id,
      allowCustomInstallDir: true,
      expectedSha256: this.options.expectedSha256 || null,
      userBuilt: Boolean(this.options.userBuilt),
      computeHash: false,
    });
  }

  async validate(candidatePath = null) {
    const target = candidatePath || this.customPath;
    if (!target) {
      return {
        ok: false,
        status: 'unverified',
        reason: 'Chromium path is not configured',
        executablePath: null,
      };
    }
    return verifyBrowserBinary(target, {
      providerId: this.id,
      expectedSha256: this.options.expectedSha256 || null,
      userBuilt: Boolean(this.options.userBuilt),
      computeHash: true,
    });
  }

  async getExecutablePath() {
    return this.customPath && fs.existsSync(this.customPath) ? this.customPath : null;
  }

  async getVersion() {
    const verified = await this.validate();
    return verified.ok ? verified.version : null;
  }

  async launch(launchOptions = {}) {
    const target = launchOptions.executablePath || await this.getExecutablePath();
    const verification = await this.validate(target);
    if (!verification.ok) {
      const err = new Error(`Chromium verification failed (${verification.status}): ${verification.reason}`);
      err.code = 'BROWSER_VERIFICATION_FAILED';
      err.verification = verification;
      throw err;
    }
    const safeBinary = verification.realPath || verification.executablePath;
    const child = spawn(safeBinary, launchOptions.args || [], {
      detached: process.platform !== 'win32',
      windowsHide: Boolean(launchOptions.windowsHide),
      stdio: launchOptions.stdio || ['ignore', 'pipe', 'pipe'],
      env: launchOptions.env || process.env,
    });
    return { child, executablePath: safeBinary, verification };
  }

  async stop(context = {}) {
    return stopVerifiedBrowserProcess(context);
  }

  async healthCheck(context = {}) {
    const pid = context.pid || context.child?.pid;
    const alive = Boolean(pid && isPidAlive(pid));
    return { ok: alive, alive, pid: pid || null };
  }
}

module.exports = { ChromiumProvider };
