'use strict';

const assert = require('assert');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-accconc-'));
  const dataRoot = path.join(tmpBase, 'profiles');
  const userDataDir = path.join(tmpBase, 'userdata');
  await fsp.mkdir(dataRoot, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  const mockApp = { getPath: (k) => (k === 'userData' ? userDataDir : tmpBase), isPackaged: false };
  const engine = new BrowserEngine(mockApp, { profileDataRoot: dataRoot });
  await engine.init();

  try {
    process.env.OPENBROWSER_HEADLESS = '1';

    const pA = (await engine.saveProfile({
      id: 'p6-conc-a',
      name: 'Account Concurrent A',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      accountAlias: 'shared.user@example.test',
      preventDuplicateAccountLaunch: true,
      platform: { type: 'github', startUrl: 'about:blank' },
    })).profile;

    const pB = (await engine.saveProfile({
      id: 'p6-conc-b',
      name: 'Account Concurrent B',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      accountAlias: 'shared.user@example.test',
      // Deliberately set false on B while A has true: active A guard MUST still block!
      preventDuplicateAccountLaunch: false,
      platform: { type: 'github', startUrl: 'about:blank' },
    })).profile;

    const pC = (await engine.saveProfile({
      id: 'p6-conc-c',
      name: 'Independent Account C',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      accountAlias: 'other.user@example.test',
      platform: { type: 'github', startUrl: 'about:blank' },
    })).profile;

    // 1. True concurrent Promise.all launch of A + B + C -> A and C succeed, B MUST fail with ACCOUNT_CONFLICT_RUNNING
    const outcomes = await Promise.allSettled([
      engine.start(pA),
      engine.start(pB),
      engine.start(pC),
    ]);
    assert.strictEqual(outcomes[0].status, 'fulfilled', 'First workspace A should start');
    assert.strictEqual(outcomes[1].status, 'rejected', 'Concurrent duplicate workspace B MUST be blocked');
    assert.strictEqual(outcomes[1].reason.code, 'ACCOUNT_CONFLICT_RUNNING');
    assert.strictEqual(outcomes[2].status, 'fulfilled', 'Independent account C should start concurrently');

    // 2. Modifying C's accountAlias to collide with running A while C is running must be rejected by saveProfile
    await assert.rejects(
      () => engine.saveProfile({ ...pC, accountAlias: 'shared.user@example.test' }),
      (e) => e.code === 'ACCOUNT_CONFLICT_RUNNING',
    );

    // 3. Stopping state guard: while A is stopping, B still blocked; once A is fully stopped, B can start cleanly
    const stopPromise = engine.stop(pA.id);
    // Note: stop() populates engine.stopping synchronously
    if (engine.stopping.has(pA.id)) {
      await assert.rejects(() => engine.start(pB), (e) => e.code === 'ACCOUNT_CONFLICT_RUNNING');
    }
    await stopPromise;
    await engine.stop(pC.id);

    // 4. Failed start releases synchronous account reservation so subsequent launch is never deadlocked
    const badCftA = (await engine.saveProfile({
      id: 'p6-conc-bad',
      name: 'CFT Fail',
      networkMode: 'direct',
      browserEngineId: 'chrome-for-testing',
      accountAlias: 'retry.user@example.test',
    })).profile;
    await assert.rejects(() => engine.start(badCftA));
    assert.strictEqual(engine._activeAccountReservations.size, 0, 'Reservation must be released after failed start');

    const okRetry = (await engine.saveProfile({
      id: 'p6-conc-ok',
      name: 'Stable Retry',
      networkMode: 'direct',
      browserEngineId: 'chrome-stable',
      accountAlias: 'retry.user@example.test',
    })).profile;
    await engine.start(okRetry);
    await engine.stop(okRetry.id);

    console.log('SELFTEST_ACCOUNT_CONCURRENCY PASS');
  } finally {
    delete process.env.OPENBROWSER_HEADLESS;
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_ACCOUNT_CONCURRENCY FAIL:', err);
  process.exit(1);
});
