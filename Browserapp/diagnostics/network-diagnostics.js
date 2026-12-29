'use strict';

const dns = require('dns').promises;
const net = require('net');
const { parseProxy } = require('../proxy-forwarder');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const MAX_EXTERNAL_IP_RESPONSE_BYTES = 16 * 1024;

function validateExternalIpEndpoint(rawUrl) {
  const endpoint = new URL(String(rawUrl || '').trim());
  if (endpoint.username || endpoint.password) {
    throw new Error('外部检测地址不得包含内嵌认证信息');
  }
  const host = String(endpoint.hostname || '').toLowerCase();
  if (endpoint.protocol === 'https:') {
    return endpoint;
  }
  if (endpoint.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) {
    return endpoint;
  }
  throw new Error(`外部检测地址必须使用 HTTPS（仅回环测试允许 HTTP，收到 ${endpoint.protocol}）`);
}

/**
 * Local network & privacy diagnostics helper.
 * Explicitly separates:
 * - 'profile-config' (proxy & WebRTC configuration)
 * - 'host-network' / 'manager-process' (Node.js manager lookups — NEVER mislabeled as workspace browser egress)
 * - 'unverified' (untested or requires live visible window)
 */
async function inspectProfileNetworkPrivacy(profile = {}, options = {}) {
  const now = new Date().toISOString();
  const networkMode = String(profile?.networkMode || 'direct').toLowerCase();
  const parsed = networkMode === 'proxy' ? parseProxy(profile?.proxy || '') : { protocol: 'direct', host: '', port: 0 };
  const webrtcMode = String(profile?.privacy?.webrtc || 'proxy');

  let localDns = {
    status: '无法判断',
    sourceKind: 'host-network',
    target: 'host-localhost-dns',
    resolved: false,
    family: null,
    limitations: '宿主机 Node.js 进程本地解析能力检查，不代表隔离浏览器或代理隧道远端 DNS。',
  };
  if (options.skipLocalDns !== true) {
    try {
      const hit = await dns.lookup('localhost');
      localDns = {
        ...localDns,
        status: '已实际测试',
        resolved: Boolean(hit?.address),
        address: hit?.address || null,
        family: hit?.family || null,
        capturedAt: now,
      };
    } catch (err) {
      localDns = {
        ...localDns,
        status: '已实际测试',
        resolved: false,
        error: String(err?.message || err),
        capturedAt: now,
      };
    }
  }

  let proxyTcpReachability = {
    tested: false,
    sourceKind: 'manager-process',
    target: 'configured-proxy-socket',
    ok: null,
    latencyMs: null,
    status: '无需测试',
    limitations: '从管理器直连代理端口测活，仅证明 TCP 端口可达，不代表代理鉴权与目标站连通。',
  };
  if (networkMode === 'proxy' && parsed?.host && parsed?.port) {
    const start = Date.now();
    proxyTcpReachability = await new Promise((resolve) => {
      const sock = net.createConnection({ host: parsed.host, port: Number(parsed.port), timeout: 3000 });
      sock.once('connect', () => {
        const latencyMs = Date.now() - start;
        sock.destroy();
        resolve({ ...proxyTcpReachability, tested: true, ok: true, latencyMs, status: '已实际测试', capturedAt: new Date().toISOString() });
      });
      sock.once('timeout', () => {
        sock.destroy();
        resolve({ ...proxyTcpReachability, tested: true, ok: false, latencyMs: Date.now() - start, status: '已实际测试', error: 'timeout' });
      });
      sock.once('error', (err) => {
        sock.destroy();
        resolve({ ...proxyTcpReachability, tested: true, ok: false, latencyMs: Date.now() - start, status: '已实际测试', error: String(err?.message || err) });
      });
    });
  }

  let externalIp = {
    tested: false,
    status: '需要外部检测服务器',
    sourceKind: 'manager-process',
    target: 'manager-egress-ip',
    usesExternalNetwork: false,
    representsBrowserWorkspace: false,
    source: null,
    ip: null,
    note: '默认本地运行不自动查询公网 IP；管理器外部 IP 查询也不等同于隔离浏览器实际出口。',
  };

  if (options.allowExternalCheck === true && options.ipEndpoint) {
    try {
      const endpoint = validateExternalIpEndpoint(options.ipEndpoint);
      const fetchImpl = options.fetchImpl || global.fetch;
      if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
      const resp = await fetchImpl(endpoint.toString(), {
        method: 'GET',
        signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > MAX_EXTERNAL_IP_RESPONSE_BYTES) {
        throw new Error(`Response size ${buf.byteLength} exceeds ${MAX_EXTERNAL_IP_RESPONSE_BYTES} byte limit`);
      }
      const text = buf.toString('utf8');
      let ip = null;
      try {
        const json = JSON.parse(text);
        ip = String(json.ip || json.query || json.origin || '').trim().slice(0, 80) || null;
      } catch (_) {
        ip = text.trim().slice(0, 80) || null;
      }
      externalIp = {
        tested: true,
        status: ip ? '已实际测试' : '无法判断',
        sourceKind: 'manager-process',
        target: 'manager-egress-ip',
        usesExternalNetwork: true,
        representsBrowserWorkspace: false,
        source: endpoint.origin + endpoint.pathname,
        ip,
        note: '此 IP 由 Env King 管理器进程（宿主网络）发起外部查询获取，仅反映宿主出口，不代表工作区浏览器经代理后的真实出口。',
      };
    } catch (err) {
      externalIp = {
        tested: true,
        status: '无法判断',
        sourceKind: 'manager-process',
        target: 'manager-egress-ip',
        usesExternalNetwork: true,
        representsBrowserWorkspace: false,
        source: String(options.ipEndpoint || ''),
        ip: null,
        error: String(err?.message || err),
        note: '管理器外部 IP 检测请求失败，且结果不代表浏览器真实出口。',
      };
    }
  }

  return {
    networkMode,
    sourceKind: 'profile-config',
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
  validateExternalIpEndpoint,
  MAX_EXTERNAL_IP_RESPONSE_BYTES,
};
