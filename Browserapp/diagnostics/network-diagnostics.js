'use strict';

const dns = require('dns').promises;
const net = require('net');
const { parseProxy } = require('../proxy-forwarder');

/**
 * Local network & privacy diagnostics helper.
 * - Default mode performs strictly local checks (configuration inspection + local DNS sanity).
 * - External IP check ONLY runs when explicitly requested with `allowExternalCheck: true` and discloses exact endpoint used.
 */
async function inspectProfileNetworkPrivacy(profile = {}, options = {}) {
  const networkMode = String(profile?.networkMode || 'direct').toLowerCase();
  const parsed = networkMode === 'proxy' ? parseProxy(profile?.proxy || '') : { protocol: 'direct', host: '', port: 0 };
  const webrtcMode = String(profile?.privacy?.webrtc || 'proxy');

  let localDns = { status: '无法判断', resolved: false, family: null };
  if (options.skipLocalDns !== true) {
    try {
      const hit = await dns.lookup('localhost');
      localDns = { status: '已实际测试', resolved: Boolean(hit?.address), address: hit?.address || null, family: hit?.family || null };
    } catch (err) {
      localDns = { status: '已实际测试', resolved: false, error: String(err?.message || err) };
    }
  }

  let proxyTcpReachability = { tested: false, ok: null, latencyMs: null, status: '无需测试' };
  if (networkMode === 'proxy' && parsed?.host && parsed?.port) {
    const start = Date.now();
    proxyTcpReachability = await new Promise((resolve) => {
      const sock = net.createConnection({ host: parsed.host, port: Number(parsed.port), timeout: 3000 });
      sock.once('connect', () => {
        const latencyMs = Date.now() - start;
        sock.destroy();
        resolve({ tested: true, ok: true, latencyMs, status: '已实际测试' });
      });
      sock.once('timeout', () => {
        sock.destroy();
        resolve({ tested: true, ok: false, latencyMs: Date.now() - start, status: '已实际测试', error: 'timeout' });
      });
      sock.once('error', (err) => {
        sock.destroy();
        resolve({ tested: true, ok: false, latencyMs: Date.now() - start, status: '已实际测试', error: String(err?.message || err) });
      });
    });
  }

  let externalIp = {
    tested: false,
    status: '需要外部检测服务器',
    source: null,
    ip: null,
    note: '默认本地运行不自动查询公网 IP；仅当用户主动点击联网检测时使用已声明服务。',
  };

  if (options.allowExternalCheck === true && options.ipEndpoint) {
    try {
      const endpoint = new URL(String(options.ipEndpoint));
      if (!['http:', 'https:'].includes(endpoint.protocol)) {
        throw new Error('Invalid external IP endpoint protocol');
      }
      const fetchImpl = options.fetchImpl || global.fetch;
      if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
      const resp = await fetchImpl(endpoint.toString(), {
        method: 'GET',
        signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      });
      const text = await resp.text();
      let ip = null;
      try {
        const json = JSON.parse(text);
        ip = String(json.ip || json.query || json.origin || '').trim() || null;
      } catch (_) {
        ip = text.trim().slice(0, 80) || null;
      }
      externalIp = {
        tested: true,
        status: ip ? '已实际测试' : '无法判断',
        source: endpoint.origin + endpoint.pathname,
        ip,
      };
    } catch (err) {
      externalIp = {
        tested: true,
        status: '无法判断',
        source: String(options.ipEndpoint || ''),
        ip: null,
        error: String(err?.message || err),
      };
    }
  }

  return {
    networkMode,
    proxyProtocol: parsed?.protocol || 'direct',
    webrtcEnforcement: networkMode === 'proxy' || webrtcMode === 'disabled'
      ? 'disable_non_proxied_udp'
      : 'browser-default',
    localDns,
    proxyTcpReachability,
    externalIp,
  };
}

module.exports = {
  inspectProfileNetworkPrivacy,
};
