'use strict';

/**
 * Reproducible repository-tracked test aggregator for Env King Phase 6.
 * Runs all 18 Phase 1-5 suites + all 9 new Phase 6 hardening suites = 27 total suites,
 * and audits the Windows portable payload cleanly.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const appRoot = path.join(repoRoot, 'Browserapp');
const distDir = path.join(appRoot, 'dist', 'EnvKing-Windows-x86_64-standard');
const reportFile = path.join(repoRoot, 'reports', 'phase6-test-results.json');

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
  // 9 New Phase 6 hardening suites
  { name: 'selftest:oauth-persistence', args: ['automation/phase6-oauth-persistence-selftest.js'] },
  { name: 'selftest:migration-safety', args: ['automation/phase6-migration-safety-selftest.js'] },
  { name: 'selftest:migration-recovery', args: ['automation/phase6-migration-recovery-selftest.js'] },
  { name: 'selftest:diagnostic-lifecycle', args: ['automation/phase6-diagnostic-lifecycle-selftest.js'] },
  { name: 'selftest:diagnostic-accuracy', args: ['automation/phase6-diagnostic-accuracy-selftest.js'] },
  { name: 'selftest:site-data-cleanup', args: ['automation/phase6-site-data-cleanup-selftest.js'] },
  { name: 'selftest:account-concurrency', args: ['automation/phase6-account-concurrency-selftest.js'] },
  { name: 'selftest:resource-cleanup', args: ['automation/phase6-resource-cleanup-selftest.js'] },
  { name: 'selftest:portable-e2e', args: ['automation/phase6-portable-e2e-selftest.js'] },
];

function auditPortableTree() {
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
  const badHits = allFiles.filter((rel) => /wayfern|openbrowser-148|openbrowser_148|hubstudio|donut/i.test(rel));
  const exeExists = fs.existsSync(path.join(distDir, 'runtime', 'EnvKing.exe'));
  return {
    ok: badHits.length === 0 && exeExists,
    exists: true,
    exeExists,
    fileCount: allFiles.length,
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
  }

  const portableTreeAudit = auditPortableTree();
  console.log('[PORTABLE TREE]', JSON.stringify(portableTreeAudit));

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
