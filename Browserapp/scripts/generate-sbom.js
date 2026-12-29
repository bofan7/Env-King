#!/usr/bin/env node
'use strict';

/**
 * Generate CycloneDX 1.5 JSON SBOM for Env King from actual workspace manifests,
 * lockfiles, and verified native binaries.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const appRoot = path.resolve(__dirname, '..');
const docsDir = path.join(repoRoot, 'docs');
const sbomOut = path.join(docsDir, 'sbom.json');

function sha256(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function main() {
  const pkg = readJson(path.join(appRoot, 'package.json'));
  const lock = fs.existsSync(path.join(appRoot, 'package-lock.json'))
    ? readJson(path.join(appRoot, 'package-lock.json'))
    : { packages: {} };
  const winInspectManifest = fs.existsSync(path.join(appRoot, 'native', 'win-inspect-manifest.json'))
    ? readJson(path.join(appRoot, 'native', 'win-inspect-manifest.json'))
    : null;

  const components = [];

  // 1. npm packages from package-lock.json (direct + top-level recorded)
  const packages = lock.packages || {};
  for (const [pkgKey, meta] of Object.entries(packages)) {
    if (!pkgKey) continue;
    const name = pkgKey.replace(/^node_modules\//, '');
    const resolvedName = name === 'desktop-shell' ? 'desktop-shell (npm:electron)' : name;
    const entry = {
      type: 'library',
      name: resolvedName,
      version: String(meta.version || 'unknown'),
      scope: meta.dev ? 'optional' : 'required',
    };
    if (meta.license) entry.licenses = [{ license: { id: String(meta.license) } }];
    if (meta.integrity) entry.description = `integrity=${meta.integrity}`;
    components.push(entry);
  }

  // 2. Verified WinInspect native helper
  if (winInspectManifest) {
    components.push({
      type: 'application',
      name: 'envking-win-inspect',
      version: String(pkg.version || '1.0.32'),
      licenses: [{ license: { id: 'MIT' } }],
      hashes: [
        { alg: 'SHA-256', content: winInspectManifest.binarySha256 },
      ],
      properties: [
        { name: 'sourceFile', value: 'Browserapp/native/WinInspect.cs' },
        { name: 'sourceSha256', value: winInspectManifest.sourceSha256 },
        { name: 'compiler', value: winInspectManifest.compiler || 'csc.exe' },
        { name: 'platform', value: winInspectManifest.platform || 'win32-x64' },
      ],
    });
  }

  // 3. Other C# native helpers built from source
  for (const file of fs.readdirSync(appRoot).sort()) {
    if (/^native-.*\.cs$/i.test(file)) {
      const csPath = path.join(appRoot, file);
      const exeName = file.replace(/\.cs$/i, '.exe');
      const exePath = path.join(appRoot, exeName);
      const hashes = [{ alg: 'SHA-256', content: sha256(exePath) }];
      components.push({
        type: 'application',
        name: exeName.replace(/\.exe$/i, ''),
        version: String(pkg.version || '1.0.32'),
        licenses: [{
          license: {
            id: file === 'native-input-mirror.cs' ? 'AGPL-3.0-only' : 'MIT',
          },
        }],
        hashes: fs.existsSync(exePath) ? hashes : [],
        properties: [
          { name: 'sourceFile', value: `Browserapp/${file}` },
          { name: 'sourceSha256', value: sha256(csPath) },
        ],
      });
    }
  }

  // 4. Rust workspace crate declarations (from Cargo.toml)
  const cargoTomlPath = path.join(repoRoot, 'crates', 'openbrowser-core', 'Cargo.toml');
  if (fs.existsSync(cargoTomlPath)) {
    const rawToml = fs.readFileSync(cargoTomlPath, 'utf8');
    const deps = [];
    let inDeps = false;
    for (const line of rawToml.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        inDeps = /^\[(?:dependencies|target\..*\.dependencies)\]$/.test(trimmed);
        continue;
      }
      if (!inDeps || !trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
      if (m) deps.push({ name: m[1], spec: m[2] });
    }
    components.push({
      type: 'application',
      name: 'openbrowser-core (Rust workspace, optional native helper)',
      version: String(pkg.version || '1.0.32'),
      licenses: [{ license: { id: 'MIT' } }],
      properties: [
        { name: 'rustDependenciesCount', value: String(deps.length) },
        { name: 'declaredCrates', value: deps.map((d) => d.name).join(', ') },
        { name: 'builtLocally', value: fs.existsSync(path.join(appRoot, 'rust-core', 'openbrowser-core.exe')) ? 'true' : 'false (MSVC link.exe absent on host)' },
      ],
    });
  }

  // 5. Frontend vendored assets
  const lucidePath = path.join(appRoot, 'assets', 'vendor', 'lucide.min.js');
  if (fs.existsSync(lucidePath)) {
    components.push({
      type: 'library',
      name: 'lucide',
      version: 'vendored',
      licenses: [{ license: { id: 'ISC' } }],
      hashes: [{ alg: 'SHA-256', content: sha256(lucidePath) }],
    });
  }

  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      component: {
        type: 'application',
        name: 'Env King',
        version: String(pkg.version || '1.0.32'),
        licenses: [{ license: { id: 'MIT' } }],
        description: 'Standard-browser multi-workspace isolation manager (Wayfern & OpenBrowser-148 removed)',
      },
      properties: [
        { name: 'thirdPartyKernelsBundled', value: 'false' },
        { name: 'excludedLegacyKernels', value: 'Wayfern, Donut Browser, OpenBrowser-148' },
        { name: 'supportedRuntimeBrowsers', value: 'Google Chrome Stable, Chrome for Testing, Chromium (verified at launch)' },
      ],
    },
    components,
  };

  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(sbomOut, JSON.stringify(sbom, null, 2) + '\n', 'utf8');
  console.log(`Generated SBOM with ${components.length} components at ${sbomOut}`);
}

main();
