'use strict';

/**
 * Reproducible repository-tracked test & supply-chain aggregator for Env King Phase 7.
 * Runs all 27 Phase 1-6 suites + all 4 new Phase 7 regression/GUI suites = 31 total suites,
 * and verifies Windows portable payload parity + native EXE SHA-256 against workspace & SBOM.
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const appRoot = path.join(repoRoot, 'Browserapp');
const distDir = path.join(appRoot, 'dist', 'EnvKing-Windows-x86_64-standard');
const reportFile = path.join(repoRoot, 'reports', 'phase7-test-results.json');
const sbomFile = path.join(repoRoot, 'docs', 'sbom.json');

const SUITES = [
  // Retained 18 Phase 1-5 suites
  { name: 'prepare:bundled-kernel', args: ['scripts/prepare-bundled-kernel.js'] },
  { name: 'selftest:phase1', args: ['automation/phase1-standard-browser-selftest.js'] },
  { name: 'selftest:phase345', args: ['automation/phase345-selftest.js'] },
  { name: 'phase1-gui-e2e', args: ['automation/phase1-gui-e2e.js'] },
  { name: 'selftest:kernel', args: ['automation/kernel-policy-selftest.js'] },
  { name: 'selftest:kerneltrack', args: ['scripts/kernel-track-selftest.mjs'] },
  { name: 'selftest:sqlitestore', args: ['automation/sqlite-store-selftest.js'] },
  { name: 'selftest:credentials', args: ['automation/credential-encryption-selftest.js'] },
  { name: 'selftest', args: ['environment-audit-selftest.js'] },
  { name: 'selftest:shellguard', args: ['automation/shell-guard-selftest.js'] },
  { name: 'selftest:apikey', args: ['automation/api-key-store-selftest.js'] },
  { name: 'selftest:isolationasync', args: ['automation/isolation-async-lock-selftest.js'] },
  { name: 'selftest:emptylock', args: ['automation/isolation-empty-lock-selftest.js'] },
  { name: 'selftest:logsan', args: ['automation/utility-selftest.js'] },
  { name: 'selftest:ui-modules', args: ['ui-module-load-selftest.js'] },
  { name: 'selftest:mainlifecycle', args: ['automation/main-lifecycle-settings-selftest.js'] },
  { name: 'selftest:proxyguard', args: ['automation/proxy-fail-closed-selftest.js'] },
  { name: 'selftest:proxyconcurrency', args: ['automation/proxy-concurrency-selftest.js'] },
  // Retained 9 Phase 6 suites
  { name: 'selftest:oauth-persistence', args: ['automation/phase6-oauth-persistence-selftest.js'] },
  { name: 'selftest:migration-safety', args: ['automation/phase6-migration-safety-selftest.js'] },
  { name: 'selftest:migration-recovery', args: ['automation/phase6-migration-recovery-selftest.js'] },
  { name: 'selftest:diagnostic-lifecycle', args: ['automation/phase6-diagnostic-lifecycle-selftest.js'] },
  { name: 'selftest:diagnostic-accuracy', args: ['automation/phase6-diagnostic-accuracy-selftest.js'] },
  { name: 'selftest:site-data-cleanup', args: ['automation/phase6-site-data-cleanup-selftest.js'] },
  { name: 'selftest:account-concurrency', args: ['automation/phase6-account-concurrency-selftest.js'] },
  { name: 'selftest:resource-cleanup', args: ['automation/phase6-resource-cleanup-selftest.js'] },
  { name: 'selftest:portable-e2e', args: ['automation/phase6-portable-e2e-selftest.js'] },
  // 4 New Phase 7 regression & GUI acceptance suites
  { name: 'selftest:phase7-migration', args: ['automation/phase7-migration-rollback-selftest.js'] },
  { name: 'selftest:phase7-lifecycle', args: ['automation/phase7-site-data-lifecycle-selftest.js'] },
  { name: 'selftest:phase7-misc', args: ['automation/phase7-account-diagnostics-oauth-kernel-selftest.js'] },
  { name: 'selftest:phase7-gui', args: ['automation/phase7-gui-acceptance-selftest.js'] },
  { name: 'selftest:restore-session', args: ['automation/restore-session-selftest.js'] },
];

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function auditPortableTreeAndSupplyChain() {
  if (!fs.existsSync(distDir)) {
    return { ok: false, exists: false, fileCount: 0, badHits: [], exeExists: false };
  }
  const allFiles = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) allFiles.push(path.relative(distDir, full));
    }
  };
  walk(distDir);

  const badHits = allFiles.filter((rel) => /wayfern|openbrowser-148|openbrowser_148|hubstudio|donut|\.ps1$/i.test(rel));
  const exeExists = fs.existsSync(path.join(distDir, 'runtime', 'EnvKing.exe'));
  const packagedAppDir = path.join(distDir, 'runtime', 'resources', 'app');

  // Verify SHA-256 parity on all app files inside resources/app against workspace Browserapp/
  const parityFiles = [];
  const parityWalk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) parityWalk(full);
      else if (ent.isFile()) parityFiles.push(path.relative(packagedAppDir, full));
    }
  };
  parityWalk(packagedAppDir);

  const parityMismatches = [];
  for (const rel of parityFiles) {
    const pkgFile = path.join(packagedAppDir, rel);
    const wsFile = path.join(appRoot, rel);
    if (!fs.existsSync(wsFile)) {
      parityMismatches.push({ rel, reason: 'missing-in-workspace' });
      continue;
    }
    if (sha256File(pkgFile) !== sha256File(wsFile)) {
      parityMismatches.push({ rel, reason: 'sha256-mismatch' });
    }
  }

  // Verify all native EXE hashes inside packagedAppDir against SBOM
  const sbom = fs.existsSync(sbomFile) ? JSON.parse(fs.readFileSync(sbomFile, 'utf8')) : { components: [] };
  const exeChecks = [];
  for (const rel of parityFiles.filter((r) => r.toLowerCase().endsWith('.exe'))) {
    const pkgExe = path.join(packagedAppDir, rel);
    const hash = sha256File(pkgExe);
    const compName = path.basename(rel, '.exe');
    const sbomComp = (sbom.components || []).find((c) => c.name === compName);
    const sbomHash = sbomComp?.hashes?.[0]?.content || null;
    exeChecks.push({
      rel,
      sha256: hash,
      sbomMatched: Boolean(sbomHash && sbomHash.toLowerCase() === hash.toLowerCase()),
    });
  }

  const allExesMatched = exeChecks.length > 0 && exeChecks.every((e) => e.sbomMatched);
  return {
    ok: badHits.length === 0 && exeExists && parityMismatches.length === 0 && allExesMatched,
    exists: true,
    exeExists,
    fileCount: allFiles.length,
    packagedAppFileCount: parityFiles.length,
    parityMismatches,
    exeChecks,
    badHits,
  };
}

(async () => {
  await fsp.mkdir(path.dirname(reportFile), { recursive: true });
  const results = [];
  for (const s of SUITES) {
    const t0 = Date.now();
    const res = spawnSync(process.execPath, s.args, { cwd: appRoot, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const elapsedMs = Date.now() - t0;
    const passed = res.status === 0;
    const depWarnings = ((res.stderr || '') + '\n' + (res.stdout || '')).match(/DEP0137|Closing file descriptor/gi) || [];
    results.push({
      name: s.name,
      status: passed ? 'PASS' : 'FAIL',
      exitCode: res.status,
      elapsedMs,
      dep0137Warnings: depWarnings.length,
      stdoutTail: String(res.stdout || '').trim().split(/\r?\n/).slice(-10),
      stderrTail: String(res.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-6),
    });
    console.log(`[${passed ? 'PASS' : 'FAIL'}] ${s.name} (${elapsedMs}ms, dep0137=${depWarnings.length})`);
    if (!passed) {
      const errLines = String(res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-8);
      for (const l of errLines) console.log(`  ERR: ${l}`);
    }
  }

  const portableTreeAudit = auditPortableTreeAndSupplyChain();
  console.log('[PORTABLE AUDIT]', JSON.stringify(portableTreeAudit));

  const totalDep0137 = results.reduce((sum, r) => sum + (r.dep0137Warnings || 0), 0);
  const summary = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    totalSuites: results.length,
    passedSuites: results.filter((r) => r.status === 'PASS').length,
    failedSuites: results.filter((r) => r.status === 'FAIL').length,
    totalDep0137Warnings: totalDep0137,
    portableTreeAudit,
    suites: results,
  };
  await fsp.writeFile(reportFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`Saved ${reportFile}`);
  if (summary.failedSuites > 0 || !portableTreeAudit.ok) process.exit(1);
})();
