'use strict';

const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fsp = require('fs/promises');
const { inspectProfileNetworkPrivacy, MAX_EXTERNAL_IP_RESPONSE_BYTES } = require('../diagnostics/network-diagnostics');
const { runRealProfileDiagnosticCapture } = require('../diagnostics/permission-audit');
const { ChromeStableProvider } = require('../browser-providers/chrome-stable-provider');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-diagacc-'));

  const server = http.createServer((req, res) => {
    if (req.url === '/ip-ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: '203.0.113.42' }));
      return;
    }
    if (req.url === '/ip-huge') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('A'.repeat(MAX_EXTERNAL_IP_RESPONSE_BYTES + 2048));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. Default network diag never hits external IP service
    const defaultNet = await inspectProfileNetworkPrivacy({ networkMode: 'direct' }, { allowExternalCheck: false, ipEndpoint: `http://127.0.0.1:${port}/ip-ok` });
    assert.strictEqual(defaultNet.externalIp.tested, false);
    assert.strictEqual(defaultNet.externalIp.sourceKind, 'manager-process');
    assert.strictEqual(defaultNet.externalIp.representsBrowserWorkspace, false);

    // 2. Opt-in external IP check strictly labels manager-process (NOT browser workspace egress)
    const extNet = await inspectProfileNetworkPrivacy({ networkMode: 'proxy', proxy: 'socks5://127.0.0.1:1080' }, {
      allowExternalCheck: true,
      ipEndpoint: `http://127.0.0.1:${port}/ip-ok`,
    });
    assert.strictEqual(extNet.externalIp.tested, true);
    assert.strictEqual(extNet.externalIp.ip, '203.0.113.42');
    assert.strictEqual(extNet.externalIp.sourceKind, 'manager-process');
    assert.strictEqual(extNet.externalIp.representsBrowserWorkspace, false);

    // 3. Rejects oversized response and non-HTTPS remote URLs
    const hugeRes = await inspectProfileNetworkPrivacy({ networkMode: 'direct' }, {
      allowExternalCheck: true,
      ipEndpoint: `http://127.0.0.1:${port}/ip-huge`,
    });
    assert.strictEqual(hugeRes.externalIp.ip, null);
    assert.ok(String(hugeRes.externalIp.error).includes('exceeds'));

    const httpRemote = await inspectProfileNetworkPrivacy({ networkMode: 'direct' }, {
      allowExternalCheck: true,
      ipEndpoint: 'http://example.org/ip',
    });
    assert.strictEqual(httpRemote.externalIp.ip, null);
    assert.ok(String(httpRemote.externalIp.error).includes('HTTPS'));

    // 4. Full real headless capture carries explicit evidence provenance & limitations
    const prov = new ChromeStableProvider();
    const browser = prov.discoverSync();
    assert.ok(browser, 'Chrome Stable must be present');

    const report = await runRealProfileDiagnosticCapture({
      profile: { id: 'p6-acc-diag', name: 'Diag Accuracy', networkMode: 'direct', language: 'en-US' },
      profileRoot: path.join(tmpBase, 'p6-acc-diag'),
      profileDataRoot: tmpBase,
      browser,
      provider: prov,
      useTemporaryDir: true,
      headless: true,
      allowExternalIpCheck: false,
    });
    assert.strictEqual(report.sourceKind, 'headless-temp-browser');
    assert.strictEqual(report.headless, true);

    const webglItem = report.items.find((i) => i.key === 'webgl');
    assert.ok(webglItem && webglItem.evidence);
    assert.strictEqual(webglItem.evidence.sourceKind, 'headless-temp-browser');
    assert.strictEqual(webglItem.evidence.headless, true);
    assert.strictEqual(webglItem.evidence.visibleWindow, false);
    assert.ok(webglItem.evidence.limitations.includes('--disable-gpu'), 'Headless WebGL item must carry GPU limitation disclosure');

    const dnsItem = report.items.find((i) => i.key === 'dns_external');
    assert.ok(dnsItem && dnsItem.evidence.sourceKind === 'manager-process');
    assert.ok(dnsItem.evidence.limitations.includes('管理器进程'), 'DNS/IP item must clearly distinguish manager process from browser workspace');

    console.log('SELFTEST_DIAGNOSTIC_ACCURACY PASS');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_DIAGNOSTIC_ACCURACY FAIL:', err);
  process.exit(1);
});
