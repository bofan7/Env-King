'use strict';

/**
 * Env King Phase 2 Standard-Browser Kernel Policy Self-Test (`selftest:kernel`).
 *
 * Replaces legacy Wayfern/OpenBrowser-148 seed discovery assertions with
 * verification of standard-browser providers (Chrome Stable, Chrome for Testing,
 * Chromium), Wayfern/OpenBrowser-148 rejection, archive traversal protection,
 * and system user-data-dir isolation.
 */

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const {
  BrowserKernelManager,
  validateArchiveMemberName,
  safeInstalledBinary,
  findOpenBrowserKernelBinary,
  findBundledWayfernKernel,
  isWayfernKernel,
  isIntegratedKernelCdpReady,
  termsAcceptanceArgsForKernel,
  SOURCE_OPENBROWSER,
  SOURCE_WAYFERN,
  SOURCE_CFT,
  SOURCE_CHROME_STABLE,
  SOURCE_CHROMIUM,
} = require('./browser-kernel');
const {
  ChromeStableProvider,
  ChromeTestingProvider,
  ChromiumProvider,
  verifyBrowserBinarySync,
  VERIFICATION_STATUS,
} = require('../browser-providers');
const { BrowserEngine, systemBrowserCandidatesForPlatform } = require('../engine');

async function main() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-kernel-policy-'));
  const openEngines = [];
  try {
    // 1. Legacy Wayfern / OpenBrowser-148 discovery helpers must remain permanently disabled.
    const fakeWayfernRoot = path.join(root, 'bundled-kernels', 'wayfern');
    const fakeWayfernBin = path.join(fakeWayfernRoot, process.platform === 'win32' ? 'wayfern.exe' : 'wayfern');
    await fsp.mkdir(fakeWayfernRoot, { recursive: true });
    await fsp.writeFile(fakeWayfernBin, 'stub', 'utf8');
    assert.strictEqual(findBundledWayfernKernel([root]), null);
    assert.strictEqual(findOpenBrowserKernelBinary(path.join(root, 'kernels'), [root]), null);
    assert.strictEqual(isWayfernKernel({ path: fakeWayfernBin }), true);
    assert.strictEqual(isWayfernKernel({ source: SOURCE_WAYFERN }), true);
    assert.strictEqual(isWayfernKernel({ source: SOURCE_OPENBROWSER }), true);
    assert.deepStrictEqual(termsAcceptanceArgsForKernel({ path: fakeWayfernBin }), []);
    assert.strictEqual(isIntegratedKernelCdpReady({ path: fakeWayfernBin, source: SOURCE_WAYFERN }), false);
    console.log('  PASS  legacy Wayfern & OpenBrowser-148 discovery and license acceptance disabled');

    // 2. Stale Wayfern / OpenBrowser-148 kernel-meta.json must never be loaded, even without falling back.
    await fsp.mkdir(path.join(root, 'kernels'), { recursive: true });
    await fsp.writeFile(path.join(root, 'kernels', 'kernel-meta.json'), JSON.stringify({
      binary: fakeWayfernBin,
      source: SOURCE_WAYFERN,
      version: '149.0.0.0',
    }), 'utf8');
    const mgr = new BrowserKernelManager(root);
    await mgr.loadMeta();
    const st = mgr.status();
    assert.ok(!st.kernel || (st.kernel.source !== SOURCE_WAYFERN && st.kernel.source !== SOURCE_OPENBROWSER));
    await assert.rejects(() => mgr.setCustomBinary(fakeWayfernBin), /禁止|Wayfern|OpenBrowser 148/i);
    console.log('  PASS  stale Wayfern metadata ignored and custom Wayfern selection rejected');

    // 3. Path traversal protection for archives & symlink/link rejection
    assert.throws(() => validateArchiveMemberName('../outside/chrome'));
    assert.throws(() => validateArchiveMemberName('/tmp/chrome'));
    assert.throws(() => validateArchiveMemberName('C:\\Windows\\chrome.exe'));
    assert.throws(() => validateArchiveMemberName('chrome.exe:payload'));
    assert.throws(() => validateArchiveMemberName('NUL.txt'));
    assert.strictEqual(validateArchiveMemberName('chrome dir/chrome'), 'chrome dir/chrome');
    if (process.platform !== 'win32') {
      const link = path.join(root, 'linked-chrome');
      await fsp.symlink(fakeWayfernBin, link);
      assert.strictEqual(safeInstalledBinary(link, root), null);
    }
    console.log('  PASS  archive path-traversal and symlink checks enforced');

    // 4. Fake 0-byte or unsigned chrome.exe in arbitrary path must NOT pass Chrome Stable verification
    const fakeChrome = path.join(root, 'untrusted', 'chrome.exe');
    await fsp.mkdir(path.dirname(fakeChrome), { recursive: true });
    await fsp.writeFile(fakeChrome, 'MZnot-valid-signed-chrome', 'utf8');
    const fakeCheck = verifyBrowserBinarySync(fakeChrome, { providerId: SOURCE_CHROME_STABLE });
    assert.strictEqual(fakeCheck.ok, false);
    assert.strictEqual(fakeCheck.status, VERIFICATION_STATUS.INTEGRITY_ERROR);
    console.log('  PASS  untrusted or forged chrome.exe fails binary verification before execution');

    // 5. Provider contract checks across ChromeStableProvider, ChromeTestingProvider, ChromiumProvider
    const stableProvider = new ChromeStableProvider();
    const cftProvider = new ChromeTestingProvider();
    const chromiumProvider = new ChromiumProvider();
    for (const provider of [stableProvider, cftProvider, chromiumProvider]) {
      for (const method of ['discover', 'validate', 'getVersion', 'getCapabilities', 'getExecutablePath', 'getUpdateStatus', 'launch', 'stop', 'healthCheck']) {
        assert.strictEqual(typeof provider[method], 'function', `${provider.constructor.name}.${method} must exist`);
      }
    }
    if (process.platform === 'win32') {
      const sysChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
      if (fs.existsSync(sysChrome)) {
        const res = await stableProvider.validate(sysChrome);
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.status, VERIFICATION_STATUS.OFFICIAL_SIGNATURE_VERIFIED);
        const upd = await stableProvider.getUpdateStatus();
        assert.strictEqual(upd.installed, true);
        assert.strictEqual(upd.autoUpdate, true);
      }
    }
    const fakeCftRes = await cftProvider.validate(fakeChrome);
    assert.strictEqual(fakeCftRes.ok, false);
    const fakeChromiumRes = await chromiumProvider.validate(fakeChrome);
    assert.strictEqual(fakeChromiumRes.ok, false);
    console.log('  PASS  standard BrowserProvider interfaces & verification contracts verified');

    // 6. Standard BrowserEngine browserSelection & chooseBrowser policy
    const windowsCandidates = systemBrowserCandidatesForPlatform('win32', {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      PROGRAMW6432: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
    });
    assert.ok(windowsCandidates.some((item) => item.path === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'));
    assert.ok(windowsCandidates.some((item) => item.path === 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'));

    const engineUd = path.join(root, 'engine-ud');
    await fsp.mkdir(engineUd, { recursive: true });
    await fsp.writeFile(path.join(engineUd, 'openbrowser-engine.json'), JSON.stringify({
      kernelPolicyVersion: 1,
      preferIndependentKernel: true,
      allowSystemBrowserFallback: true,
      systemBrowserPath: fakeWayfernBin,
    }), 'utf8');
    const engine = new BrowserEngine({ getPath: (name) => (name === 'userData' ? engineUd : root) });
    openEngines.push(engine);
    await engine.init(null);
    assert.strictEqual(engine.allowSystemBrowserFallback, false);
    assert.strictEqual(engine.systemBrowserPath, null);
    const sel = engine.browserSelection();
    if (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')) {
      assert.strictEqual(sel.mode, 'verified-standard');
      assert.strictEqual(sel.browser.source, SOURCE_CHROME_STABLE);
      const chosen = engine.chooseBrowser();
      assert.strictEqual(chosen.source, SOURCE_CHROME_STABLE);
    }
    console.log('  PASS  BrowserEngine migrates legacy fallback config and enforces standard providers');

    // 7. Chromium provider capabilities declare unsupported auto-update honestly
    assert.strictEqual(chromiumProvider.getCapabilities().autoUpdate, false);
    assert.strictEqual(cftProvider.getCapabilities().autoUpdate, false);
    assert.strictEqual(stableProvider.getCapabilities().autoUpdate, true);
    console.log('  PASS  provider capability matrices accurately declare autoUpdate & features');
  } finally {
    for (const eng of openEngines) {
      try { eng.sqliteStore?.close?.(); } catch (_) {}
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rm(root, { recursive: true, force: true });
        break;
      } catch (error) {
        const retriable = error?.code === 'EBUSY' || error?.code === 'ENOTEMPTY' || error?.code === 'EPERM';
        if (!retriable || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
