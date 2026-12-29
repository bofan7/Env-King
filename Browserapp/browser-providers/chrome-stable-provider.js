'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { BrowserProvider, stopVerifiedBrowserProcess } = require('./browser-provider');
const { getCapabilitiesForProvider } = require('./browser-capabilities');
const { verifyBrowserBinary, verifyBrowserBinarySync } = require('./binary-verification');
const { isPidAlive } = require('../automation/isolation');

function chromeStableCandidatePaths(platform = process.platform, env = process.env, includeDefaultDriveRoots = true) {
  if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env.PROGRAMFILES,
      env['ProgramFiles(x86)'],
      env['PROGRAMFILES(X86)'],
      env.ProgramW6432,
      ...(includeDefaultDriveRoots ? ['C:\\Program Files', 'C:\\Program Files (x86)'] : []),
      env.LOCALAPPDATA,
    ].filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const root of roots) {
      const candidate = path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
      const key = candidate.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(candidate);
      }
    }
    return out;
  }
  if (platform === 'darwin') {
    const home = env.HOME || '';
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      home ? path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome') : '',
    ].filter(Boolean);
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
}

class ChromeStableProvider extends BrowserProvider {
  constructor(options = {}) {
    super('chrome-stable', options);
    this.customPath = options.executablePath || null;
    this.env = options.env || process.env;
    this.includeDefaultDriveRoots = !options.env;
    this._lastVerification = null;
  }

  getCapabilities() {
    return getCapabilitiesForProvider(this.id);
  }

  async discover() {
    const candidates = this.customPath
      ? [this.customPath]
      : chromeStableCandidatePaths(process.platform, this.env, this.includeDefaultDriveRoots);

    const discovered = [];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const verification = await this.validate(candidate);
      discovered.push({
        providerId: this.id,
        name: 'Google Chrome Stable',
        path: verification.executablePath || candidate,
        version: verification.version || null,
        verified: verification.ok,
        verification,
      });
    }
    return discovered;
  }

  discoverSync() {
    const candidates = this.customPath
      ? [this.customPath]
      : chromeStableCandidatePaths(process.platform, this.env, this.includeDefaultDriveRoots);

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const verification = this.validateSync(candidate);
      if (verification.ok) {
        return {
          providerId: this.id,
          id: this.id,
          name: 'Google Chrome Stable',
          source: this.id,
          path: verification.realPath || verification.executablePath,
          version: verification.version || 'stable',
          independent: true,
          verified: true,
          verification,
          capabilities: this.getCapabilities(),
        };
      }
    }
    return null;
  }

  async validate(candidatePath = null) {
    const target = candidatePath || await this.getExecutablePath();
    if (!target) {
      const missing = {
        ok: false,
        status: 'integrity-error',
        reason: 'Google Chrome Stable is not installed in standard locations. Install official Chrome from https://www.google.com/chrome/',
        executablePath: null,
      };
      this._lastVerification = missing;
      return missing;
    }
    const result = await verifyBrowserBinary(target, {
      providerId: this.id,
      allowCustomInstallDir: Boolean(this.customPath),
      computeHash: true,
    });
    this._lastVerification = result;
    return result;
  }

  validateSync(candidatePath) {
    const result = verifyBrowserBinarySync(candidatePath, {
      providerId: this.id,
      allowCustomInstallDir: Boolean(this.customPath),
      computeHash: false,
    });
    this._lastVerification = result;
    return result;
  }

  async getExecutablePath() {
    const candidates = this.customPath
      ? [this.customPath]
      : chromeStableCandidatePaths(process.platform, this.env, this.includeDefaultDriveRoots);
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  async getVersion() {
    const verified = await this.validate();
    if (!verified.ok) return null;
    return verified.version || null;
  }

  async getUpdateStatus() {
    const verified = await this.validate();
    return {
      providerId: this.id,
      managedByBrowserVendor: true,
      autoUpdate: true,
      installed: verified.ok,
      version: verified.version || null,
      verificationStatus: verified.status,
      officialDownloadUrl: this.getCapabilities().officialDownloadUrl,
    };
  }

  /**
   * Verify Chrome Stable BEFORE spawning, then launch with explicit argv array
   * (never shell string interpolation) and isolated --user-data-dir.
   */
  async launch(launchOptions = {}) {
    const {
      executablePath,
      args = [],
      env = process.env,
      windowsHide = false,
      stdio = ['ignore', 'pipe', 'pipe'],
    } = launchOptions;

    const target = executablePath || await this.getExecutablePath();
    const verification = await this.validate(target);
    if (!verification.ok) {
      const err = new Error(
        `Chrome Stable verification failed (${verification.status}): ${verification.reason}. `
        + `Official source: ${this.getCapabilities().officialDownloadUrl}`
      );
      err.code = 'BROWSER_VERIFICATION_FAILED';
      err.verification = verification;
      throw err;
    }

    const safeBinary = verification.realPath || verification.executablePath;
    const child = spawn(safeBinary, args, {
      detached: process.platform !== 'win32',
      windowsHide: Boolean(windowsHide),
      stdio,
      env,
    });
    return { child, executablePath: safeBinary, verification };
  }

  async stop(context = {}) {
    return stopVerifiedBrowserProcess(context);
  }

  async healthCheck(context = {}) {
    const pid = context.pid || context.child?.pid;
    if (!pid) return { ok: false, alive: false, reason: 'no pid' };
    const alive = isPidAlive(pid);
    return { ok: alive, alive, pid };
  }
}

module.exports = {
  ChromeStableProvider,
  chromeStableCandidatePaths,
};
