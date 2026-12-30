'use strict';

const dns = require('dns').promises;
const net = require('net');
const { parseProxy } = require('../proxy-forwarder');
const { sanitizeUrlForLog, safeUrlOriginPath } = require('../automation/log-sanitizer');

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

async function readResponseWithByteLimit(resp, maxBytes = MAX_EXTERNAL_IP_RESPONSE_BYTES) {
  if (resp?.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Response size exceeds ${maxBytes} byte limit`);
          }
          chunks.push(Buffer.from(value));
        }
      }
      return Buffer.concat(chunks, total);
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new Error(`Response size ${buf.byteLength} exceeds ${maxBytes} byte limit`);
  }
  return buf;
}

/**
 * Local network & privacy diagnostics helper.
 * Explicitly separates:
 * - 'profile-config' (proxy & WebRTC configuration)
 * - 'host-network' / 'manager-process' (Node.js manager lookups — NEVER mislabeled as workspace browser egress)
 * - 'unverified' (untested or requires live visible window)
 *
 * Offline diagnostic mode (`allowExternalCheck !== true` and `allowProxySocketCheck !== true`)
 * NEVER opens remote proxy TCP connections or external HTTP requests.
 */
async function inspectProfileNetworkPrivacy(profile = {}, options = {}) {
  const now = new Date().toISOString();
  const networkMode = String(profile?.networkMode || 'direct').toLowerCase();
  const parsed = networkMode === 'proxy' ? parseProxy(profile?.proxy || '') : { protocol: 'direct', host: '', port: 0 };
  const webrtcMode = String(profile?.privacy?.webrtc || 'proxy');

  let localDns = {
    status: '未检测',
    sourceKind: 'host-network',
    target: 'host-localhost-dns',
    resolved: null,
    family: null,
    limitations: '宿主机 Node.js 进程本地解析能力检查，不代表隔离浏览器或代理隧道远端 DNS。',
  };
  if (options.skipLocalDns !== true) {
    try {
      const hit = await dns.lookup('localhost');
      const resolved = Boolean(hit?.address && net.isIP(String(hit.address)));
      localDns = {
        ...localDns,
        status: resolved ? '已实际测试' : '无法判断',
        resolved,
        address: resolved ? hit.address : null,
        family: hit?.family || null,
        capturedAt: now,
      };
    } catch (err) {
      localDns = {
        ...localDns,
        status: '解析失败',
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
    status: options.allowProxySocketCheck === true ? '无需测试' : '离线模式未主动连接代理',
    limitations: '从管理器直连代理端口测活需明确授权，且仅证明 TCP 端口可达，不代表代理鉴权与目标站连通。',
  };
  if (options.allowProxySocketCheck === true && networkMode === 'proxy' && parsed?.host && parsed?.port) {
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
        resolve({ ...proxyTcpReachability, tested: true, ok: false, latencyMs: Date.now() - start, status: '连接超时', error: 'timeout' });
      });
      sock.once('error', (err) => {
        sock.destroy();
        resolve({ ...proxyTcpReachability, tested: true, ok: false, latencyMs: Date.now() - start, status: '连接失败', error: String(err?.message || err) });
      });
    });
  }

  let externalIp = {
    tested: false,
    status: '未授权外部联网',
    sourceKind: 'manager-process',
    target: 'manager-egress-ip',
    usesExternalNetwork: false,
    representsBrowserWorkspace: false,
    source: null,
    ip: null,
    note: '默认本地离线诊断不自动连接外部检测服务器；即使授权外部 IP 查询也仅反映管理器网络出口。',
  };

  if (options.allowExternalCheck === true && options.ipEndpoint) {
    let safeSource = safeUrlOriginPath(options.ipEndpoint);
    try {
      const endpoint = validateExternalIpEndpoint(options.ipEndpoint);
      safeSource = `${endpoint.origin}${endpoint.pathname}`;
      const fetchImpl = options.fetchImpl || global.fetch;
      if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
      const resp = await fetchImpl(endpoint.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await readResponseWithByteLimit(resp, MAX_EXTERNAL_IP_RESPONSE_BYTES);
      const text = buf.toString('utf8');
      let candidate = null;
      try {
        const json = JSON.parse(text);
        candidate = String(json.ip || json.query || json.origin || '').trim().slice(0, 80) || null;
      } catch (_) {
        candidate = text.trim().slice(0, 80) || null;
      }
      const validIp = candidate && net.isIP(candidate) > 0 ? candidate : null;
      externalIp = {
        tested: true,
        status: validIp ? '已实际测试' : '响应无效（非合法 IP）',
        sourceKind: 'manager-process',
        target: 'manager-egress-ip',
        usesExternalNetwork: true,
        representsBrowserWorkspace: false,
        source: safeSource,
        ip: validIp,
        ...(validIp ? {} : { error: 'External endpoint returned non-IP payload' }),
        note: validIp
          ? '此 IP 由 Env King 管理器进程（宿主网络）发起外部查询获取，仅反映宿主出口，不代表工作区浏览器经代理后的真实出口。'
          : '外部检测响应未包含有效的 IP 地址，已拒绝将非 IP 文本记为出口地址。',
      };
    } catch (err) {
      externalIp = {
        tested: true,
        status: '无法判断',
        sourceKind: 'manager-process',
        target: 'manager-egress-ip',
        usesExternalNetwork: true,
        representsBrowserWorkspace: false,
        source: safeSource,
        ip: null,
        error: sanitizeUrlForLog(String(err?.message || err)),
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
