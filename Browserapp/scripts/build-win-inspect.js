#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const NATIVE_DIR = path.resolve(__dirname, '..', 'native');
const SOURCE_PATH = path.join(NATIVE_DIR, 'WinInspect.cs');
const BINARY_PATH = path.join(NATIVE_DIR, 'envking-win-inspect.exe');
const MANIFEST_PATH = path.join(NATIVE_DIR, 'win-inspect-manifest.json');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function findCscCompiler() {
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Could not find .NET Framework csc.exe compiler on Windows');
}

function buildWinInspect() {
  if (process.platform !== 'win32') {
    throw new Error('WinInspect native helper is Windows-only');
  }
  if (!fs.existsSync(SOURCE_PATH)) {
    throw new Error(`Missing WinInspect source file: ${SOURCE_PATH}`);
  }
  const csc = findCscCompiler();
  execFileSync(
    csc,
    ['/nologo', '/optimize+', '/platform:x64', `/out:${BINARY_PATH}`, SOURCE_PATH],
    { windowsHide: true, stdio: 'inherit' },
  );

  const sourceStat = fs.statSync(SOURCE_PATH);
  const binaryStat = fs.statSync(BINARY_PATH);
  const manifest = {
    name: 'envking-win-inspect',
    sourceFile: 'WinInspect.cs',
    binaryFile: 'envking-win-inspect.exe',
    sourceSha256: sha256File(SOURCE_PATH),
    binarySha256: sha256File(BINARY_PATH),
    sourceBytes: sourceStat.size,
    binaryBytes: binaryStat.size,
    platform: 'win32-x64',
    compiler: path.basename(csc),
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

if (require.main === module) {
  const manifest = buildWinInspect();
  console.log(JSON.stringify(manifest, null, 2));
}

module.exports = {
  buildWinInspect,
  SOURCE_PATH,
  BINARY_PATH,
  MANIFEST_PATH,
};
