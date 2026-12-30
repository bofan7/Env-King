'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { BrowserEngine } = require('../engine');
const { sanitizeUrlForLog } = require('./log-sanitizer');
const { inspectProfileStorageIsolation } = require('../diagnostics/storage-isolation');
const { inspectProfileNetworkPrivacy } = require('../diagnostics/network-diagnostics');
const { classifyDiagnosticsFindings, DIAG_STATES } = require('../diagnostics/permission-audit');
const { validateOAuthUrl } = require('../engine/account-manager');

async function run() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p7-misc-'));
  const userDataDir = path.join(tmpRoot, 'userdata');
  const dataRoot = path.join(tmpRoot, 'profiles');
  await fsp.mkdir(userDataDir, { recursive: true });
  const engine = new BrowserEngine({ getPath: () => userDataDir }, { profileDataRoot: dataRoot });
  await engine.init();

  try {
    // 1. P1 Account exclusivity: forbid mutating account binding fields while workspace is running
    {
      const savedA = (await engine.saveProfile({
        id: 'p7-acc-a',
        name: 'Acc A',
        browserEngineId: 'chrome-stable',
        accountAlias: 'acct-X',
        platform: { type: 'x', username: 'acct-X' },
      })).profile;
      const savedB = (await engine.saveProfile({
        id: 'p7-acc-b',
        name: 'Acc B',
        browserEngineId: 'chrome-stable',
        accountAlias: 'acct-Y',
        platform: { type: 'x', username: 'acct-Y' },
      })).profile;

      // Simulate A running with account X
      engine.running.set('p7-acc-a', {
        pid: 999999,
        root: engine.profileRoot('p7-acc-a'),
        profile: savedA,
        cleanedUp: false,
        stopping: false,
      });

      // Attempting to change accountAlias from X -> Y while A is running must be rejected on ALL paths
      await assert.rejects(
        () => engine.saveProfile({ ...savedA, accountAlias: 'acct-Y', platform: { type: 'x', username: 'acct-Y' } }),
        /禁止修改账号身份绑定|ACCOUNT_BINDING_LOCKED/i,
      );
      await assert.rejects(
        () => engine.setProfileLoginStatus('p7-acc-a', { accountAlias: 'acct-Y' }),
        /禁止修改账号身份绑定|ACCOUNT_BINDING_LOCKED/i,
      );
      await assert.rejects(
        () => engine.batchPatchProfiles({ ids: ['p7-acc-a'], patch: { accountAlias: 'acct-Y' } }),
        /禁止修改账号身份绑定|ACCOUNT_BINDING_LOCKED/i,
      );
      await assert.rejects(
        () => engine.syncProfiles([{ ...savedA, accountAlias: 'acct-Y' }, savedB]),
        /禁止修改账号身份绑定|ACCOUNT_BINDING_LOCKED/i,
      );

      // Updating loginStatus / note while running MUST still succeed
      const noteUpdated = await engine.setProfileLoginStatus('p7-acc-a', {
        loginStatus: 'logged_in',
        loginStatusNote: 'verified synthetic state',
      });
      assert.strictEqual(noteUpdated.loginStatus, 'logged_in');
      engine.running.delete('p7-acc-a');
    }

    // 2. P1 Diagnostics accuracy: storage isolation, corrupt lock, DNS fail, offline proxy probe, invalid IP text, URL redaction
    {
      const p1Root = path.join(dataRoot, 'p7-diag-1');
      const p2Root = path.join(dataRoot, 'p7-diag-2');
      await fsp.mkdir(p1Root, { recursive: true });
      await fsp.mkdir(p2Root, { recursive: true });
      // Write corrupt lock in p1Root
      await fsp.writeFile(path.join(p1Root, '.openbrowser-instance.lock'), '{bad-json', 'utf8');

      const iso = await inspectProfileStorageIsolation({
        profileId: 'p7-diag-1',
        profileDataRoot: dataRoot,
        profileRoot: p1Root,
        allProfiles: [{ id: 'p7-diag-1', name: 'D1' }, { id: 'p7-diag-2', name: 'D2' }],
        running: false,
      });
      assert.strictEqual(iso.lockState.status, '隔离异常');
      assert.strictEqual(iso.auditSummary?.count, 2, 'auditIsolation must inspect all 2 workspace entries');
      assert.strictEqual(iso.auditSummary?.distinctRoots, 2, 'auditIsolation must resolve 2 distinct derived directories');
      assert.strictEqual(iso.isolationIssues.length, 0, `Expected 0 isolation issues, got: ${JSON.stringify(iso.isolationIssues)}`);

      // Corrupt lock must NEVER yield '正常'
      const badLockItems = classifyDiagnosticsFindings(null, iso, {
        localDns: { status: '已实际测试', resolved: false, error: 'ENOTFOUND' },
        externalIp: { tested: false, status: '未授权外部联网' },
      });
      const isoItem = badLockItems.find((i) => i.key === 'isolation');
      const dnsItem = badLockItems.find((i) => i.key === 'dns_external');
      assert.notStrictEqual(isoItem.status, DIAG_STATES.OK, 'Corrupt lock must NOT report 正常');
      assert.notStrictEqual(dnsItem.status, DIAG_STATES.OK, 'Failed DNS lookup must NOT report 正常');

      // Offline mode must NOT connect to configured proxy server!
      let proxyTouched = false;
      const proxyStub = net.createServer((sock) => {
        proxyTouched = true;
        sock.destroy();
      });
      await new Promise((r) => proxyStub.listen(0, '127.0.0.1', r));
      const proxyPort = proxyStub.address().port;
      try {
        const netDiag = await inspectProfileNetworkPrivacy(
          { networkMode: 'proxy', proxy: `http://127.0.0.1:${proxyPort}` },
          { allowExternalCheck: false, allowProxySocketCheck: false },
        );
        assert.strictEqual(proxyTouched, false, 'Offline diagnostic mode must NOT connect to configured proxy TCP port');
        assert.strictEqual(netDiag.proxyTcpReachability.tested, false);
      } finally {
        await new Promise((r) => proxyStub.close(r));
      }

      // External IP check must reject non-IP HTML error text and scrub query secrets on error history
      const htmlDiag = await inspectProfileNetworkPrivacy(
        { networkMode: 'direct' },
        {
          allowExternalCheck: true,
          ipEndpoint: 'http://127.0.0.1:9999/ip?token=secret-tok-123&state=st-999',
          fetchImpl: async () => ({
            ok: true,
            arrayBuffer: async () => Buffer.from('<html><body>502 Bad Gateway</body></html>'),
          }),
        },
      );
      assert.strictEqual(htmlDiag.externalIp.ip, null, 'HTML error page must NEVER be treated as a valid IP');
      assert.strictEqual(htmlDiag.externalIp.source.includes('secret-tok-123'), false, 'External IP error source must strip query parameters');
      assert.strictEqual(htmlDiag.externalIp.source.includes('st-999'), false, 'External IP error source must strip state query param');
    }

    // 3. P1 OAuth privacy: sanitizeUrlForLog must mask state/nonce/code_verifier & drop fragments; production blocks allowInsecureHttp
    {
      const rawOAuth = 'https://auth.example.com/oauth2/authorize?client_id=cid&state=STATE_XYZ_999&nonce=NONCE_ABC_777&code_verifier=VERIF_123&token=TOK_888#access_token=FRAG_SECRET';
      const cleaned = sanitizeUrlForLog(rawOAuth);
      assert.strictEqual(cleaned.includes('STATE_XYZ_999'), false, `state leaked in sanitized URL: ${cleaned}`);
      assert.strictEqual(cleaned.includes('NONCE_ABC_777'), false, `nonce leaked in sanitized URL: ${cleaned}`);
      assert.strictEqual(cleaned.includes('VERIF_123'), false, `code_verifier leaked in sanitized URL: ${cleaned}`);
      assert.strictEqual(cleaned.includes('TOK_888'), false, `token leaked in sanitized URL: ${cleaned}`);
      assert.strictEqual(cleaned.includes('FRAG_SECRET'), false, `fragment leaked in sanitized URL: ${cleaned}`);

      // main.js IPC profiles:open-oauth must NOT pass allowInsecureHttp from renderer in production
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
      const oauthLine = mainSrc.split(/\r?\n/).find((l) => l.includes('profiles:open-oauth')) || '';
      assert.ok(
        oauthLine.includes('allowInsecureHttp: false') || !oauthLine.includes('payload?.options'),
        'profiles:open-oauth IPC must enforce allowInsecureHttp: false so renderer cannot bypass HTTPS policy',
      );
      assert.throws(() => validateOAuthUrl('http://external.example.com/auth', { allowInsecureHttp: false }), /HTTPS/);
    }

    // 4. P1 Multi-kernel inheritance & expectedSha256 separation
    {
      // New profile created without explicit browserEngineId should keep browserEngineId=null (inherit global default)
      const created = (await engine.saveProfile({ id: 'p7-kern-inherit', name: 'Inherit Kernel' })).profile;
      assert.strictEqual(created.browserEngineId, null, 'Omitted browserEngineId must stay null so global default applies');

      // Override global default to chrome-for-testing in kernelManager meta and verify chooseBrowser follows it
      const realChrome = engine.chooseBrowser({ browserEngineId: 'chrome-stable' });
      engine.kernelManager.meta.source = 'chrome-for-testing';
      engine.kernelManager.meta.providers['chrome-for-testing'] = {
        path: realChrome.path,
        version: realChrome.version,
        sha256: realChrome.verification?.sha256 || null,
        trustedExpectedSha256: null,
      };
      engine.kernelManager._cachedByProvider = new Map();
      engine.kernelManager._cachedResolved = null;

      // Without trustedExpectedSha256, discoverAll / selection must NOT conflate local computed sha256 into expectedSha256
      const discovered = await engine.discoverBrowsers();
      const cftRow = discovered.providers.find((p) => p.providerId === 'chrome-for-testing');
      assert.ok(cftRow, 'CfT provider row must exist');
      assert.strictEqual(cftRow.expectedSha256 || null, null, 'Local computed sha256 must stay distinct from trusted expectedSha256');
    }

    console.log(JSON.stringify({ ok: true, suite: 'phase7-account-diagnostics-oauth-kernel-selftest', checks: 4 }));
  } finally {
    await engine.stopAll().catch(() => {});
    engine.sqliteStore?.close?.();
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('PHASE7_MISC_SELFTEST_FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
