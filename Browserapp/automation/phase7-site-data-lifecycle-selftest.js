'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { BrowserEngine } = require('../engine');
const { killProcessTree, processIdentity } = require('./protocol/cross-platform');
const { runRealProfileDiagnosticCapture } = require('../diagnostics/permission-audit');
const { releaseProfileLock } = require('./isolation');

async function run() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p7-life-'));
  const userDataDir = path.join(tmpRoot, 'userdata');
  const dataRoot = path.join(tmpRoot, 'profiles');
  await fsp.mkdir(userDataDir, { recursive: true });
  const engine = new BrowserEngine({ getPath: () => userDataDir }, { profileDataRoot: dataRoot });
  await engine.init();

  try {
    // 1. P0-3: Legacy clearProfileCacheAndCookies must route through unified safe cleanup,
    //    preserve Local Storage/IndexedDB scope, clean Cookies-wal/shm, and NEVER return success=true when rm or persist fails!
    {
      await engine.saveProfile({
        id: 'p7-clear-01',
        name: 'Clear Test 1',
        browserEngineId: 'chrome-stable',
        loginStatus: 'logged_in',
        cookies: '[{"name":"sid","value":"synth"}]',
      });
      const profRoot = engine.profileRoot('p7-clear-01');
      const netDir = path.join(profRoot, 'Default', 'Network');
      const lsDir = path.join(profRoot, 'Default', 'Local Storage');
      const cacheDir = path.join(profRoot, 'OpenBrowserCache');
      await fsp.mkdir(netDir, { recursive: true });
      await fsp.mkdir(lsDir, { recursive: true });
      await fsp.mkdir(cacheDir, { recursive: true });
      const cookiesWal = path.join(netDir, 'Cookies-wal');
      const cookiesMain = path.join(netDir, 'Cookies');
      const lsFile = path.join(lsDir, 'keep.txt');
      const cacheFile = path.join(cacheDir, 'c.bin');
      await fsp.writeFile(cookiesWal, 'wal-data');
      await fsp.writeFile(cookiesMain, 'cookie-data');
      await fsp.writeFile(lsFile, 'keep-local-storage');
      await fsp.writeFile(cacheFile, 'cache-data');

      // 1a. Simulate rm failure on Cookies-wal: clearProfileCacheAndCookies MUST fail / report partial, NOT success=true!
      const origRm = fsp.rm;
      fsp.rm = async (target, opts) => {
        if (String(target).endsWith('Cookies-wal')) {
          throw Object.assign(new Error('Simulated EBUSY on Cookies-wal'), { code: 'EBUSY' });
        }
        return origRm.call(fsp, target, opts);
      };
      let resFail = null;
      let threwFail = false;
      try {
        resFail = await engine.clearProfileCacheAndCookies('p7-clear-01');
      } catch (_) {
        threwFail = true;
      } finally {
        fsp.rm = origRm;
      }
      assert.ok(
        threwFail || (resFail && resFail.success === false && ['partial', 'failed'].includes(resFail.localDataStatus)),
        `clearProfileCacheAndCookies must not return success=true when Cookies-wal deletion fails: ${JSON.stringify(resFail)}`,
      );
      assert.strictEqual(fs.existsSync(lsFile), true, 'Cache+Cookies cleanup must NOT remove Local Storage');
      assert.strictEqual(engine.getProfile('p7-clear-01').loginStatus, 'logged_in', 'Partial cleanup failure must not reset loginStatus');

      // 1b. Simulate persist failure -> must NOT report success=true
      await fsp.writeFile(cookiesMain, 'cookie-data-2');
      const origPersist = engine.persist.bind(engine);
      engine.persist = async () => {
        throw new Error('Simulated DB write failure');
      };
      let persistFailedProperly = false;
      try {
        const resPersist = await engine.clearProfileCacheAndCookies('p7-clear-01');
        if (resPersist && resPersist.success === false) persistFailedProperly = true;
      } catch (_) {
        persistFailedProperly = true;
      } finally {
        engine.persist = origPersist;
      }
      assert.strictEqual(persistFailedProperly, true, 'DB persistence failure during cleanup must be reported, never hidden behind success=true');

      // 1c. Real clean succeed check: removes Cookies, Cookies-wal, OpenBrowserCache, keeps Local Storage, sets loginStatus='unknown'
      await fsp.mkdir(cacheDir, { recursive: true });
      await fsp.writeFile(cookiesMain, 'cookie-data-3');
      await fsp.writeFile(cookiesWal, 'wal-3');
      await fsp.writeFile(cacheFile, 'cache-3');
      const okRes = await engine.clearProfileCacheAndCookies('p7-clear-01');
      assert.strictEqual(okRes.success, true);
      assert.strictEqual(okRes.localDataStatus, 'cleared');
      assert.strictEqual(fs.existsSync(cookiesWal), false, 'Cookies-wal must be deleted');
      assert.strictEqual(fs.existsSync(cacheFile), false, 'OpenBrowserCache must be deleted');
      assert.strictEqual(fs.existsSync(lsFile), true, 'Local Storage must remain intact on cache+cookies clear');
      assert.strictEqual(engine.getProfile('p7-clear-01').loginStatus, 'unknown', 'loginStatus must become unknown (never silently logged_out)');
      assert.strictEqual(okRes.serverSessionVerification, 'unknown');
    }

    // 2. P0-3b: ui-accounts multi-step clear (cookies + storage) must aggregate partial failures instead of dropping first error
    {
      const uiAccSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'ui-accounts.js'), 'utf8');
      const block = uiAccSrc.slice(uiAccSrc.indexOf("tx('清Cookie/存储')"));
      assert.ok(
        /clearProfileSiteData\([^,]+,\s*['"]cookies\+storage['"]\)|failedTargets|allFailures/i.test(block),
        'Account view Cookie/Storage cleanup must use atomic multi-scope or aggregate failures cleanly without losing step errors',
      );
    }

    // 3. P0-4a: Static & runtime check — engine.js must NEVER fall back to unverified raw process.kill(pid, 'SIGKILL') or unverified helper killProcessTree({ force: true })
    {
      const engineSrc = fs.readFileSync(path.join(__dirname, '..', 'engine.js'), 'utf8');
      const badMatches = engineSrc.match(/process\.kill\([^,]+,\s*['"]SIGKILL['"]\)/g) || [];
      assert.strictEqual(badMatches.length, 0, `engine.js must not contain raw unverified process.kill(..., 'SIGKILL'): found ${badMatches.length}`);
      assert.ok(
        !/killProcessTree\(\s*helperPid\s*,\s*\{\s*force:\s*true\s*\}\s*\)/.test(engineSrc),
        'engine.js must not invoke killProcessTree(helperPid, { force: true }) without ownership verification options',
      );
    }

    // 4. P0-4b: PID identity / reuse protection refuses killing mismatched non-browser process
    {
      const dummy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true, stdio: 'ignore' });
      try {
        const idCheck = processIdentity(dummy.pid, {
          expectedExecutables: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
          expectedUserDataDir: path.join(dataRoot, 'p7-clear-01'),
          expectedProfileId: 'p7-clear-01',
          expectedCreationTimeMs: Date.now(),
          requireCreationTime: true,
          requireUserDataDir: true,
        });
        assert.strictEqual(idCheck.ok, false, 'processIdentity must reject non-matching Node dummy process');
        const killed = await killProcessTree(dummy.pid, {
          force: true,
          expectedExecutables: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
          expectedUserDataDir: path.join(dataRoot, 'p7-clear-01'),
          expectedProfileId: 'p7-clear-01',
          expectedCreationTimeMs: Date.now(),
          requireCreationTime: true,
          requireUserDataDir: true,
        });
        assert.strictEqual(killed, false, 'killProcessTree must refuse killing unowned dummy process');
      } finally {
        try { dummy.kill('SIGKILL'); } catch (_) {}
      }
    }

    // 5. P0-4c: When diagnostic browser fails to stop (cleanupError), MUST NOT release profileLock or delete live diagnostic dir
    {
      const lockDir = path.join(tmpRoot, 'p7-diag-unconfirmed-root');
      await fsp.mkdir(lockDir, { recursive: true });
      const stubBrowser = engine.chooseBrowser();
      // Pass a provider whose launch returns a live child and whose stop reports { stopped: false }
      let liveDummy = null;
      const fakeProvider = {
        launch: async () => {
          liveDummy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { windowsHide: true, stdio: 'ignore' });
          return { child: liveDummy, executablePath: stubBrowser.path };
        },
        stop: async () => ({ stopped: false, graceful: false, reason: 'simulated-unconfirmed-exit' }),
      };
      try {
        await assert.rejects(
          () => runRealProfileDiagnosticCapture({
            profile: { id: 'p7-diag-lock', name: 'Diag Lock', browserEngineId: 'chrome-stable' },
            profileRoot: lockDir,
            profileDataRoot: tmpRoot,
            browser: stubBrowser,
            provider: fakeProvider,
            useTemporaryDir: false,
            timeoutMs: 300,
          }),
          /未能确认退出|DIAGNOSTIC_CLEANUP_FAILED/i,
        );
        // Lock file MUST still exist on disk because browser exit was not confirmed!
        const lockFile = path.join(lockDir, '.openbrowser-instance.lock');
        assert.strictEqual(fs.existsSync(lockFile), true, 'Profile lock MUST be retained when diagnostic browser exit is unconfirmed');
      } finally {
        if (liveDummy) {
          try { liveDummy.kill('SIGKILL'); } catch (_) {}
        }
        await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    console.log(JSON.stringify({ ok: true, suite: 'phase7-site-data-lifecycle-selftest', checks: 5 }));
  } finally {
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('PHASE7_SITE_DATA_LIFECYCLE_FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
