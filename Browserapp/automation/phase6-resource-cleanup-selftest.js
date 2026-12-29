'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

async function run() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'envking-p6-res-'));
  try {
    const driverScript = path.join(tmpBase, 'driver.js');
    const code = `
      const path = require('path');
      const fsp = require('fs/promises');
      const { writeRawAtomically, writeJsonAtomically } = require(${JSON.stringify(path.resolve(__dirname, '../engine/state-storage.js'))});
      const { ProxyStore } = require(${JSON.stringify(path.resolve(__dirname, './proxy-store.js'))});
      const { acquireProfileLock, releaseProfileLock } = require(${JSON.stringify(path.resolve(__dirname, './isolation.js'))});
      const { DiagnosticHistoryStore } = require(${JSON.stringify(path.resolve(__dirname, '../diagnostics/permission-audit.js'))});
      const tmp = ${JSON.stringify(tmpBase)};
      (async () => {
        for (let i = 0; i < 20; i += 1) {
          await writeRawAtomically(path.join(tmp, 'raw-' + i + '.txt'), 'hello-' + i);
          await writeJsonAtomically(path.join(tmp, 'obj-' + i + '.json'), { i });
        }
        const ps = new ProxyStore(path.join(tmp, 'proxies.json'), { encrypt: false });
        await ps.load();
        await ps.create({ name: 'P1', protocol: 'socks5', host: '127.0.0.1', port: 1080 });
        await ps.flush();

        const profDir = path.join(tmp, 'prof-1');
        await fsp.mkdir(profDir, { recursive: true });
        for (let i = 0; i < 5; i += 1) {
          const tok = await acquireProfileLock(profDir, { profileId: 'prof-1', browser: 'chrome' });
          await releaseProfileLock(profDir, tok);
        }

        const hs = new DiagnosticHistoryStore(tmp);
        await hs.append('prof-1', { id: 'diag-1', items: [] });

        if (typeof global.gc === 'function') global.gc();
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    await fsp.writeFile(driverScript, code, 'utf8');

    // Run under --expose-gc and --throw-deprecation so ANY DEP0137 leaks fail fatally!
    const res = spawnSync(process.execPath, ['--expose-gc', '--throw-deprecation', driverScript], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.strictEqual(res.status, 0, `Resource cleanup driver failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
    assert.ok(!/DEP0137|Closing file descriptor/i.test(res.stderr + res.stdout), `File descriptor leak detected:\n${res.stderr}`);

    console.log('SELFTEST_RESOURCE_CLEANUP PASS (zero unclosed FileHandle warnings across 20 atomic cycles)');
  } finally {
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('SELFTEST_RESOURCE_CLEANUP FAIL:', err);
  process.exit(1);
});
