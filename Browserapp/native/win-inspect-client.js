'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const NATIVE_DIR = path.resolve(__dirname);
const SOURCE_PATH = path.join(NATIVE_DIR, 'WinInspect.cs');
const BINARY_PATH = path.join(NATIVE_DIR, 'envking-win-inspect.exe');
const MANIFEST_PATH = path.join(NATIVE_DIR, 'win-inspect-manifest.json');

let cachedVerification = null;

function sha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function assertNonLinkRealFile(filePath, label) {
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    const e = new Error(`${label} is missing: ${filePath} (${err.code || err.message})`);
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    const e = new Error(`${label} must be a regular non-link file: ${filePath}`);
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }
  const real = fs.realpathSync.native(filePath);
  const cmpA = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
  const cmpB = process.platform === 'win32' ? real.toLowerCase() : real;
  if (cmpA !== cmpB) {
    const e = new Error(`${label} traverses a symlink or NTFS junction: ${filePath} -> ${real}`);
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }
  return { real, size: lstat.size, mtimeMs: Math.trunc(lstat.mtimeMs || 0) };
}

/**
 * Verify WinInspect.cs, win-inspect-manifest.json, and envking-win-inspect.exe
 * hashes and non-symlink status BEFORE executing the native helper.
 * Fails loudly on mismatch or absence — never falls back silently to untrusted binaries.
 */
function verifyWinInspectIntegrity(options = {}) {
  if (process.platform !== 'win32') {
    const e = new Error('WinInspect helper is only supported on win32');
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }
  const sourcePath = options.sourcePath ? path.resolve(options.sourcePath) : SOURCE_PATH;
  const binaryPath = options.binaryPath ? path.resolve(options.binaryPath) : BINARY_PATH;
  const manifestPath = options.manifestPath ? path.resolve(options.manifestPath) : MANIFEST_PATH;
  const usingDefaults = !options.sourcePath && !options.binaryPath && !options.manifestPath;

  const srcInfo = assertNonLinkRealFile(sourcePath, 'WinInspect.cs');
  const binInfo = assertNonLinkRealFile(binaryPath, 'envking-win-inspect.exe');
  const manInfo = assertNonLinkRealFile(manifestPath, 'win-inspect-manifest.json');

  if (
    usingDefaults
    && !options.bypassCache
    && cachedVerification
    && cachedVerification.srcSize === srcInfo.size
    && cachedVerification.srcMtime === srcInfo.mtimeMs
    && cachedVerification.binSize === binInfo.size
    && cachedVerification.binMtime === binInfo.mtimeMs
    && cachedVerification.manSize === manInfo.size
    && cachedVerification.manMtime === manInfo.mtimeMs
  ) {
    return cachedVerification.result;
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manInfo.real, 'utf8'));
  } catch (err) {
    const e = new Error(`Malformed win-inspect-manifest.json: ${err.message}`);
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }

  const actualSourceSha = sha256Sync(srcInfo.real);
  const actualBinarySha = sha256Sync(binInfo.real);
  if (
    !manifest.sourceSha256
    || !manifest.binarySha256
    || actualSourceSha.toLowerCase() !== String(manifest.sourceSha256).toLowerCase()
  ) {
    if (usingDefaults) cachedVerification = null;
    const e = new Error('WinInspect.cs SHA-256 mismatch against win-inspect-manifest.json; rebuild via scripts/build-win-inspect.js');
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }
  if (actualBinarySha.toLowerCase() !== String(manifest.binarySha256).toLowerCase()) {
    if (usingDefaults) cachedVerification = null;
    const e = new Error('envking-win-inspect.exe SHA-256 mismatch against win-inspect-manifest.json; refusing execution');
    e.code = 'WIN_INSPECT_INTEGRITY_ERROR';
    throw e;
  }

  const result = {
    ok: true,
    executablePath: binInfo.real,
    sourcePath: srcInfo.real,
    manifestPath: manInfo.real,
    sourceSha256: actualSourceSha,
    binarySha256: actualBinarySha,
    builtAt: manifest.builtAt || null,
  };
  if (usingDefaults) {
    cachedVerification = {
      srcSize: srcInfo.size,
      srcMtime: srcInfo.mtimeMs,
      binSize: binInfo.size,
      binMtime: binInfo.mtimeMs,
      manSize: manInfo.size,
      manMtime: manInfo.mtimeMs,
      result,
    };
  }
  return result;
}

function resolveVerifiedWinInspectExe(options = {}) {
  return verifyWinInspectIntegrity(options).executablePath;
}

function clearWinInspectCache() {
  cachedVerification = null;
}

module.exports = {
  verifyWinInspectIntegrity,
  resolveVerifiedWinInspectExe,
  clearWinInspectCache,
  SOURCE_PATH,
  BINARY_PATH,
  MANIFEST_PATH,
};
