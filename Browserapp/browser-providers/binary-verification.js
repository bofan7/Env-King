'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const VERIFICATION_STATUS = Object.freeze({
  OFFICIAL_SIGNATURE_VERIFIED: 'official-signature-verified',
  OFFICIAL_SOURCE_VERIFIED: 'official-source-verified',
  USER_BUILT: 'user-built',
  UNVERIFIED: 'unverified',
  INTEGRITY_ERROR: 'integrity-error',
});

const LEGACY_FORBIDDEN_PATTERNS = [
  /(?:^|[/\\])wayfern(?:[/\\.]|$)/i,
  /donutbrowser/i,
  /openbrowser_148/i,
  /(?:^|[/\\])kernels[/\\](?:windows-x64|macos-arm64|macos-x64|openbrowser|wayfern)(?:[/\\]|$)/i,
  /(?:^|[/\\])OpenBrowser[/\\]runtime[/\\]/i,
  /libskit/i,
  /HubStudio/i,
];

function isLegacyForbiddenBinaryPath(candidatePath) {
  const raw = String(candidatePath || '').trim();
  if (!raw) return false;
  return LEGACY_FORBIDDEN_PATTERNS.some((re) => re.test(raw));
}

/**
 * Check that neither the target file nor any ancestor component inside a symlinked
 * tree is a symbolic link or NTFS junction.
 */
function resolveRealNonLinkFile(candidatePath) {
  const resolved = path.resolve(String(candidatePath || ''));
  if (!resolved || !path.isAbsolute(resolved)) {
    return { ok: false, reason: 'Executable path must be absolute', resolved };
  }
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    return { ok: false, reason: `File does not exist or cannot be stat'd (${err.code || err.message})`, resolved };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, reason: 'Executable path must not be a symbolic link or junction', resolved };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: 'Executable path must point to a regular file', resolved };
  }
  let realPath;
  try {
    realPath = fs.realpathSync.native(resolved);
  } catch (err) {
    return { ok: false, reason: `Failed to resolve real path (${err.code || err.message})`, resolved };
  }
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normReal = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
  if (normResolved !== normReal) {
    return {
      ok: false,
      reason: 'Executable path traverses a symbolic link or junction',
      resolved,
      realPath,
    };
  }
  return { ok: true, resolved, realPath, size: stat.size, mtimeMs: stat.mtimeMs };
}

/**
 * Read PE COFF machine architecture from a Windows executable without executing it.
 */
function inspectPeArchitectureSync(filePath) {
  if (process.platform !== 'win32') return process.arch;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64) return 'unknown';
    if (dos.readUInt16LE(0) !== 0x5a4d) return 'not-pe'; // 'MZ'
    const peOffset = dos.readUInt32LE(0x3c);
    if (!Number.isFinite(peOffset) || peOffset < 64 || peOffset > 1024 * 1024) return 'invalid-pe';
    const coff = Buffer.alloc(8);
    if (fs.readSync(fd, coff, 0, 8, peOffset) < 8) return 'invalid-pe';
    if (coff.readUInt32LE(0) !== 0x00004550) return 'invalid-pe'; // 'PE\0\0'
    const machine = coff.readUInt16LE(4);
    if (machine === 0x8664) return 'x64';
    if (machine === 0x014c) return 'x86';
    if (machine === 0xaa64) return 'arm64';
    return `0x${machine.toString(16)}`;
  } catch (_) {
    return 'unknown';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function parseWindowsInspectJson(rawOutput) {
  const text = String(rawOutput || '').replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  return JSON.parse(text);
}

function buildWindowsInspectEncodedCommand(filePath) {
  const escaped = String(filePath).replace(/'/g, "''");
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    `$p = '${escaped}'`,
    '$sig = Get-AuthenticodeSignature -LiteralPath $p',
    '$vi = (Get-Item -LiteralPath $p).VersionInfo',
    '$dirInfo = Get-Item -LiteralPath (Split-Path -Parent $p)',
    '$out = [ordered]@{',
    '  signatureStatus = [string]$sig.Status',
    '  statusMessage = [string]$sig.StatusMessage',
    '  signerSubject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { "" }',
    '  signerIssuer = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Issuer } else { "" }',
    '  signerThumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { "" }',
    '  notAfter = if ($sig.SignerCertificate) { $sig.SignerCertificate.NotAfter.ToString("o") } else { "" }',
    '  productName = [string]$vi.ProductName',
    '  fileDescription = [string]$vi.FileDescription',
    '  companyName = [string]$vi.CompanyName',
    '  fileVersion = [string]$vi.FileVersion',
    '  productVersion = [string]$vi.ProductVersion',
    '  originalFilename = [string]$vi.OriginalFilename',
    '  internalName = [string]$vi.InternalName',
    '  installDir = [string]$dirInfo.FullName',
    '  installDirAttributes = [string]$dirInfo.Attributes',
    '}',
    '[Console]::Out.Write(($out | ConvertTo-Json -Compress))',
  ].join('\n');
  return Buffer.from(script, 'utf16le').toString('base64');
}

const WINDOWS_INSPECT_TIMEOUT_MS = 25000;
const VERIFY_CACHE_TTL_MS = 5000;
const inFlightVerifications = new Map();
const verifiedBinaryCache = new Map();
const WIN_INSPECT_EXE = path.resolve(__dirname, '..', 'native', 'envking-win-inspect.exe');

/**
 * Inspect Windows Authenticode signature and PE VersionInfo without executing the target binary.
 * Uses native WinVerifyTrust P/Invoke helper when built (~10ms), falling back to PowerShell.
 */
async function inspectWindowsBinaryMetadata(filePath) {
  if (fs.existsSync(WIN_INSPECT_EXE)) {
    const { stdout } = await execFileAsync(
      WIN_INSPECT_EXE,
      ['--verify-binary', filePath],
      { windowsHide: true, timeout: WINDOWS_INSPECT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }
    );
    return parseWindowsInspectJson(stdout);
  }
  const encoded = buildWindowsInspectEncodedCommand(filePath);
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { windowsHide: true, timeout: WINDOWS_INSPECT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }
  );
  return parseWindowsInspectJson(stdout);
}

function inspectWindowsBinaryMetadataSync(filePath) {
  if (fs.existsSync(WIN_INSPECT_EXE)) {
    const stdout = execFileSync(
      WIN_INSPECT_EXE,
      ['--verify-binary', filePath],
      { windowsHide: true, timeout: WINDOWS_INSPECT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }
    );
    return parseWindowsInspectJson(stdout);
  }
  const encoded = buildWindowsInspectEncodedCommand(filePath);
  const stdout = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { windowsHide: true, timeout: WINDOWS_INSPECT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }
  );
  return parseWindowsInspectJson(stdout);
}

function isOfficialGoogleChromeInstallDir(dirPath, env = process.env) {
  if (process.platform !== 'win32') return true;
  const normalized = path.win32.normalize(String(dirPath || '')).toLowerCase();
  const candidates = [
    env.ProgramFiles,
    env.PROGRAMFILES,
    env['ProgramFiles(x86)'],
    env['PROGRAMFILES(X86)'],
    env.ProgramW6432,
    env.LOCALAPPDATA,
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ]
    .filter(Boolean)
    .map((root) => path.win32.normalize(path.win32.join(root, 'Google', 'Chrome', 'Application')).toLowerCase());
  return candidates.includes(normalized);
}

function matchesGooglePublisher(meta) {
  const subject = String(meta?.signerSubject || '');
  const company = String(meta?.companyName || '');
  const product = String(meta?.productName || '');
  return /\bCN=Google LLC\b/i.test(subject)
    && /Google/i.test(company)
    && /Google Chrome/i.test(product);
}

function evaluateVerificationRecord(base, meta, arch, expectedSha256 = null, actualSha256 = null, options = {}) {
  const providerId = String(options.providerId || 'chrome-stable');
  const installDir = path.dirname(base.realPath);

  if (expectedSha256 && actualSha256 && expectedSha256.toLowerCase() !== actualSha256.toLowerCase()) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: 'SHA-256 checksum mismatch against trusted manifest',
      executablePath: base.resolved,
      realPath: base.realPath,
      installDir,
      version: meta?.fileVersion || meta?.productVersion || null,
      architecture: arch,
      sha256: actualSha256,
      signature: meta ? {
        status: meta.signatureStatus,
        publisher: meta.signerSubject,
      } : null,
    };
  }

  if (process.platform === 'win32') {
    if (arch !== 'x64' && arch !== 'arm64' && arch !== 'x86') {
      return {
        ok: false,
        status: VERIFICATION_STATUS.INTEGRITY_ERROR,
        reason: `Executable is not a valid Windows PE binary (arch=${arch})`,
        executablePath: base.resolved,
        realPath: base.realPath,
        installDir,
        version: null,
        architecture: arch,
        sha256: actualSha256,
        signature: null,
      };
    }

    const sigStatus = String(meta?.signatureStatus || 'Unknown');
    if (providerId === 'chrome-stable') {
      if (sigStatus !== 'Valid') {
        return {
          ok: false,
          status: VERIFICATION_STATUS.INTEGRITY_ERROR,
          reason: `Chrome Stable Authenticode signature is not Valid (status=${sigStatus})`,
          executablePath: base.resolved,
          realPath: base.realPath,
          installDir,
          version: meta?.fileVersion || meta?.productVersion || null,
          architecture: arch,
          sha256: actualSha256,
          signature: {
            status: sigStatus,
            statusMessage: meta?.statusMessage || '',
            publisher: meta?.signerSubject || '',
            thumbprint: meta?.signerThumbprint || '',
          },
        };
      }
      if (!matchesGooglePublisher(meta)) {
        return {
          ok: false,
          status: VERIFICATION_STATUS.INTEGRITY_ERROR,
          reason: `Chrome Stable publisher mismatch (subject=${meta?.signerSubject || 'none'}, product=${meta?.productName || 'none'})`,
          executablePath: base.resolved,
          realPath: base.realPath,
          installDir,
          version: meta?.fileVersion || meta?.productVersion || null,
          architecture: arch,
          sha256: actualSha256,
          signature: {
            status: sigStatus,
            publisher: meta?.signerSubject || '',
            thumbprint: meta?.signerThumbprint || '',
          },
        };
      }
      if (!options.allowCustomInstallDir && !isOfficialGoogleChromeInstallDir(installDir)) {
        return {
          ok: false,
          status: VERIFICATION_STATUS.INTEGRITY_ERROR,
          reason: `Chrome Stable must reside in an official Google Chrome installation directory (got ${installDir})`,
          executablePath: base.resolved,
          realPath: base.realPath,
          installDir,
          version: meta?.fileVersion || meta?.productVersion || null,
          architecture: arch,
          sha256: actualSha256,
          signature: {
            status: sigStatus,
            publisher: meta?.signerSubject || '',
            thumbprint: meta?.signerThumbprint || '',
          },
        };
      }
      return {
        ok: true,
        status: VERIFICATION_STATUS.OFFICIAL_SIGNATURE_VERIFIED,
        reason: 'Verified Google LLC Authenticode signature and official install path',
        executablePath: base.resolved,
        realPath: base.realPath,
        installDir,
        version: String(meta?.fileVersion || meta?.productVersion || '').trim() || null,
        productName: meta?.productName || 'Google Chrome',
        architecture: arch,
        sha256: actualSha256,
        signature: {
          status: sigStatus,
          statusMessage: meta?.statusMessage || '',
          publisher: meta?.signerSubject || '',
          issuer: meta?.signerIssuer || '',
          thumbprint: meta?.signerThumbprint || '',
          notAfter: meta?.notAfter || '',
        },
      };
    }

    // Chrome for Testing or Chromium
    if (sigStatus === 'Valid' && /\bCN=Google LLC\b/i.test(String(meta?.signerSubject || ''))) {
      return {
        ok: true,
        status: VERIFICATION_STATUS.OFFICIAL_SIGNATURE_VERIFIED,
        reason: 'Verified Google LLC Authenticode signature',
        executablePath: base.resolved,
        realPath: base.realPath,
        installDir,
        version: String(meta?.fileVersion || meta?.productVersion || '').trim() || null,
        productName: meta?.productName || providerId,
        architecture: arch,
        sha256: actualSha256,
        signature: {
          status: sigStatus,
          publisher: meta?.signerSubject || '',
          thumbprint: meta?.signerThumbprint || '',
        },
      };
    }

    if (expectedSha256 && actualSha256) {
      return {
        ok: true,
        status: VERIFICATION_STATUS.OFFICIAL_SOURCE_VERIFIED,
        reason: 'Verified SHA-256 against trusted release manifest',
        executablePath: base.resolved,
        realPath: base.realPath,
        installDir,
        version: String(meta?.fileVersion || meta?.productVersion || '').trim() || null,
        productName: meta?.productName || providerId,
        architecture: arch,
        sha256: actualSha256,
        signature: { status: sigStatus, publisher: meta?.signerSubject || '' },
      };
    }

    if (sigStatus === 'HashMismatch' || sigStatus === 'NotTrusted') {
      return {
        ok: false,
        status: VERIFICATION_STATUS.INTEGRITY_ERROR,
        reason: `Binary signature integrity check failed (${sigStatus})`,
        executablePath: base.resolved,
        realPath: base.realPath,
        installDir,
        version: String(meta?.fileVersion || meta?.productVersion || '').trim() || null,
        architecture: arch,
        sha256: actualSha256,
        signature: { status: sigStatus, publisher: meta?.signerSubject || '' },
      };
    }

    if (options.userBuilt === true && providerId === 'chromium') {
      return {
        ok: true,
        status: VERIFICATION_STATUS.USER_BUILT,
        reason: 'User-built Chromium binary (unsigned; explicit user selection)',
        executablePath: base.resolved,
        realPath: base.realPath,
        installDir,
        version: String(meta?.fileVersion || meta?.productVersion || '').trim() || null,
        productName: meta?.productName || 'Chromium',
        architecture: arch,
        sha256: actualSha256,
        signature: { status: sigStatus, publisher: meta?.signerSubject || '' },
      };
    }

    return {
      ok: false,
      status: VERIFICATION_STATUS.UNVERIFIED,
      reason: 'Binary lacks a verified official signature or trusted release checksum',
      executablePath: base.resolved,
      realPath: base.realPath,
      installDir,
      version: String(meta?.fileVersion || meta?.productVersion || '').trim() || null,
      architecture: arch,
      sha256: actualSha256,
      signature: { status: sigStatus, publisher: meta?.signerSubject || '' },
    };
  }

  // POSIX fallback (non-Windows future support; never auto-trust without expected hash or userBuilt)
  if (expectedSha256 && actualSha256) {
    return {
      ok: true,
      status: VERIFICATION_STATUS.OFFICIAL_SOURCE_VERIFIED,
      reason: 'Verified SHA-256 against trusted release manifest',
      executablePath: base.resolved,
      realPath: base.realPath,
      installDir,
      version: null,
      architecture: arch,
      sha256: actualSha256,
      signature: null,
    };
  }
  return {
    ok: options.allowUnverifiedPosix === true,
    status: options.userBuilt ? VERIFICATION_STATUS.USER_BUILT : VERIFICATION_STATUS.UNVERIFIED,
    reason: 'POSIX signature verification not yet implemented',
    executablePath: base.resolved,
    realPath: base.realPath,
    installDir,
    version: null,
    architecture: arch,
    sha256: actualSha256,
    signature: null,
  };
}

/**
 * Verify a browser binary strictly BEFORE any process execution.
 */
async function verifyBrowserBinary(candidatePath, options = {}) {
  const raw = String(candidatePath || '').trim();
  if (!raw) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: 'Browser executable path is empty',
      executablePath: null,
    };
  }
  if (isLegacyForbiddenBinaryPath(raw)) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: `Legacy or third-party custom kernel path is blocked by policy: ${raw}`,
      executablePath: raw,
    };
  }

  const base = resolveRealNonLinkFile(raw);
  if (!base.ok) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: base.reason,
      executablePath: base.resolved,
    };
  }

  if (isLegacyForbiddenBinaryPath(base.realPath)) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: `Resolved real path targets a blocked legacy kernel: ${base.realPath}`,
      executablePath: base.resolved,
      realPath: base.realPath,
    };
  }

  const cacheKey = [
    String(options.providerId || 'chrome-stable'),
    options.allowCustomInstallDir ? '1' : '0',
    options.computeHash !== false ? '1' : '0',
    String(options.expectedSha256 || ''),
    process.platform === 'win32' ? base.realPath.toLowerCase() : base.realPath,
    String(base.size),
    String(Math.trunc(base.mtimeMs || 0)),
  ].join('|');

  if (!options.bypassCache) {
    const cached = verifiedBinaryCache.get(cacheKey);
    if (cached && (Date.now() - cached.cachedAt) < VERIFY_CACHE_TTL_MS) {
      return { ...cached.result };
    }
  }

  if (inFlightVerifications.has(cacheKey)) {
    return inFlightVerifications.get(cacheKey);
  }

  const pending = (async () => {
    const arch = inspectPeArchitectureSync(base.realPath);
    const actualSha256 = options.computeHash !== false
      ? await computeFileSha256(base.realPath).catch(() => null)
      : null;
    let meta = null;
    if (process.platform === 'win32') {
      try {
        meta = await inspectWindowsBinaryMetadata(base.realPath);
      } catch (err) {
        return {
          ok: false,
          status: VERIFICATION_STATUS.INTEGRITY_ERROR,
          reason: `Windows Authenticode inspection failed: ${err.message}`,
          executablePath: base.resolved,
          realPath: base.realPath,
          architecture: arch,
          sha256: actualSha256,
        };
      }
    }
    const result = evaluateVerificationRecord(base, meta, arch, options.expectedSha256 || null, actualSha256, options);
    if (result.ok) {
      verifiedBinaryCache.set(cacheKey, { cachedAt: Date.now(), result });
    } else {
      verifiedBinaryCache.delete(cacheKey);
    }
    return result;
  })();

  inFlightVerifications.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    inFlightVerifications.delete(cacheKey);
  }
}

function verifyBrowserBinarySync(candidatePath, options = {}) {
  const raw = String(candidatePath || '').trim();
  if (!raw) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: 'Browser executable path is empty',
      executablePath: null,
    };
  }
  if (isLegacyForbiddenBinaryPath(raw)) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: `Legacy or third-party custom kernel path is blocked by policy: ${raw}`,
      executablePath: raw,
    };
  }
  const base = resolveRealNonLinkFile(raw);
  if (!base.ok) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: base.reason,
      executablePath: base.resolved,
    };
  }
  if (isLegacyForbiddenBinaryPath(base.realPath)) {
    return {
      ok: false,
      status: VERIFICATION_STATUS.INTEGRITY_ERROR,
      reason: `Resolved real path targets a blocked legacy kernel: ${base.realPath}`,
      executablePath: base.resolved,
      realPath: base.realPath,
    };
  }
  const arch = inspectPeArchitectureSync(base.realPath);
  const actualSha256 = options.computeHash ? crypto.createHash('sha256').update(fs.readFileSync(base.realPath)).digest('hex') : null;
  let meta = null;
  if (process.platform === 'win32') {
    try {
      meta = inspectWindowsBinaryMetadataSync(base.realPath);
    } catch (err) {
      return {
        ok: false,
        status: VERIFICATION_STATUS.INTEGRITY_ERROR,
        reason: `Windows Authenticode inspection failed: ${err.message}`,
        executablePath: base.resolved,
        realPath: base.realPath,
        architecture: arch,
        sha256: actualSha256,
      };
    }
  }
  return evaluateVerificationRecord(base, meta, arch, options.expectedSha256 || null, actualSha256, options);
}

module.exports = {
  VERIFICATION_STATUS,
  isLegacyForbiddenBinaryPath,
  resolveRealNonLinkFile,
  inspectPeArchitectureSync,
  computeFileSha256,
  isOfficialGoogleChromeInstallDir,
  verifyBrowserBinary,
  verifyBrowserBinarySync,
};
