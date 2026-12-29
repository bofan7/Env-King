#!/usr/bin/env node
'use strict';

/**
 * Phase 2 Zero-Third-Party-Kernel Guard.
 *
 * Env King ships WITHOUT bundled Wayfern / OpenBrowser-148 / third-party browser
 * kernels. Official Google Chrome Stable, Chrome for Testing, or verified
 * Chromium binaries are discovered and Authenticode/hash verified at runtime.
 */

const fs = require('fs');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const forbiddenDirs = [
  path.join(appRoot, 'kernels'),
  path.join(appRoot, 'bundled-kernels'),
];

function walkForbiddenArtifacts(dir, hits = []) {
  if (!fs.existsSync(dir)) return hits;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (/(?:wayfern|openbrowser_148|openbrowser-148|chrome_148|donut|libskit)/i.test(entry.name)) {
      hits.push(full);
    }
    if (entry.isDirectory()) {
      if (['windows-x64', 'macos-x64', 'macos-arm64', 'wayfern', 'openbrowser'].includes(entry.name.toLowerCase())) {
        hits.push(full);
      }
      walkForbiddenArtifacts(full, hits);
    }
  }
  return hits;
}

function main() {
  const hits = [];
  for (const dir of forbiddenDirs) {
    if (fs.existsSync(dir)) {
      const children = fs.readdirSync(dir);
      if (children.length > 0) {
        hits.push(`${dir} (${children.length} entries)`);
        walkForbiddenArtifacts(dir, hits);
      }
    }
  }
  if (hits.length > 0) {
    throw new Error(
      'Forbidden bundled Wayfern / OpenBrowser-148 / kernel directory detected:\n  - '
      + hits.slice(0, 20).join('\n  - ')
    );
  }

  if (process.platform === 'win32') {
    const { verifyWinInspectIntegrity } = require('../native/win-inspect-client');
    const info = verifyWinInspectIntegrity({ bypassCache: true });
    console.log(`[kernel] ok win32 WinInspect verified (${info.binarySha256})`);
  }
  console.log('[kernel] ok zero third-party bundled kernels present (standard-browser-only policy)');
}

try {
  main();
} catch (error) {
  console.error(`[kernel] ${error.message}`);
  process.exitCode = 1;
}
