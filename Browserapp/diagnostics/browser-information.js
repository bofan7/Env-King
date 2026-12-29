'use strict';

/**
 * Local read-only Web API probe page served ONLY on 127.0.0.1.
 * No third-party requests, no persistent tracking IDs, no spoofing.
 */

function escapeHtmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildDiagnosticsHtml(options = {}) {
  const runId = escapeHtmlAttr(options.runId || 'manual');
  const profileId = escapeHtmlAttr(options.profileId || 'local');
  const collectPath = escapeHtmlAttr(options.collectPath || '');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' http://127.0.0.1:*" />
  <title>Env King 本地隐私诊断页面</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1318; color: #e6edf3; margin: 0; padding: 24px; }
    .card { max-width: 900px; margin: 0 auto; background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 20px; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 16px; color: #8b949e; font-size: 13px; }
    pre { background: #0d1117; border: 1px solid #21262d; padding: 12px; border-radius: 6px; overflow: auto; font-size: 12px; line-height: 1.5; max-height: 460px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Env King 只读浏览器隐私诊断</h1>
    <p>本地检测会话：${profileId} (${runId}) · 仅读取真实浏览器 Web API，不上传至第三方服务。</p>
    <pre id="output">正在采集真实浏览器公开特征…</pre>
  </div>
  <script>
    (async () => {
      const outEl = document.getElementById('output');
      const runId = ${JSON.stringify(String(options.runId || 'manual'))};
      const profileId = ${JSON.stringify(String(options.profileId || 'local'))};
      const collectPath = ${JSON.stringify(String(options.collectPath || ''))};

      const safe = (fn, fallback = null) => {
        try { return fn(); } catch (err) { return fallback; }
      };

      const probeWebGL = () => {
        try {
          const canvas = document.createElement('canvas');
          const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
          if (!gl) return { supported: false, vendor: null, renderer: null, version: null, unmaskedVendor: null, unmaskedRenderer: null };
          const dbg = gl.getExtension('WEBGL_debug_renderer_info');
          return {
            supported: true,
            vendor: gl.getParameter(gl.VENDOR) || null,
            renderer: gl.getParameter(gl.RENDERER) || null,
            version: gl.getParameter(gl.VERSION) || null,
            unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
            unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
          };
        } catch (err) {
          return { supported: false, error: String(err && err.message || err) };
        }
      };

      const probeCanvasReadable = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 16;
          const ctx = canvas.getContext('2d');
          if (!ctx) return { readable: false, reason: 'no-2d-context' };
          ctx.fillStyle = '#388bfd';
          ctx.fillRect(0, 0, 64, 16);
          ctx.fillStyle = '#ffffff';
          ctx.font = '12px sans-serif';
          ctx.fillText('EnvKing', 4, 12);
          const dataUrl = canvas.toDataURL('image/png');
          return { readable: Boolean(dataUrl && dataUrl.startsWith('data:image/png')), byteLength: dataUrl ? dataUrl.length : 0 };
        } catch (err) {
          return { readable: false, reason: String(err && err.message || err) };
        }
      };

      const probeAudio = () => {
        try {
          const Ctor = window.AudioContext || window.webkitAudioContext;
          if (!Ctor) return { supported: false };
          const ctx = new Ctor();
          const info = { supported: true, sampleRate: ctx.sampleRate || null, state: ctx.state || null };
          if (typeof ctx.close === 'function') ctx.close().catch(() => {});
          return info;
        } catch (err) {
          return { supported: false, error: String(err && err.message || err) };
        }
      };

      const probeStorage = async () => {
        let localOk = false;
        let sessionOk = false;
        try {
          localStorage.setItem('__ek_probe', '1');
          localOk = localStorage.getItem('__ek_probe') === '1';
          localStorage.removeItem('__ek_probe');
        } catch (_) {}
        try {
          sessionStorage.setItem('__ek_probe', '1');
          sessionOk = sessionStorage.getItem('__ek_probe') === '1';
          sessionStorage.removeItem('__ek_probe');
        } catch (_) {}
        const estimate = await (navigator.storage && navigator.storage.estimate ? navigator.storage.estimate().catch(() => null) : Promise.resolve(null));
        return {
          cookieEnabled: Boolean(navigator.cookieEnabled),
          localStorage: localOk,
          sessionStorage: sessionOk,
          indexedDB: typeof indexedDB !== 'undefined',
          quotaBytes: estimate && typeof estimate.quota === 'number' ? estimate.quota : null,
          usageBytes: estimate && typeof estimate.usage === 'number' ? estimate.usage : null,
        };
      };

      const probePermissions = async () => {
        if (!navigator.permissions || !navigator.permissions.query) return { supported: false };
        const names = ['geolocation', 'notifications', 'microphone', 'camera'];
        const states = {};
        for (const name of names) {
          try {
            const res = await navigator.permissions.query({ name });
            states[name] = res.state;
          } catch (_) {
            states[name] = 'unsupported';
          }
        }
        return { supported: true, states };
      };

      const probeWebRtcLocal = async () => {
        if (typeof RTCPeerConnection !== 'function') {
          return { supported: false, status: '不支持', candidateTypes: [] };
        }
        return await new Promise((resolve) => {
          const pc = new RTCPeerConnection({ iceServers: [] });
          const candidateTypes = new Set();
          let settled = false;
          const finish = (timedOut) => {
            if (settled) return;
            settled = true;
            try { pc.close(); } catch (_) {}
            const types = [...candidateTypes];
            resolve({
              supported: true,
              status: types.length ? '信息可见' : (timedOut ? '权限已阻止' : '正常'),
              candidateTypes: types,
              hasHostCandidate: types.includes('host'),
              hasMdnsCandidate: types.includes('mdns'),
            });
          };
          pc.onicecandidate = (e) => {
            if (!e || !e.candidate) { finish(false); return; }
            const c = String(e.candidate.candidate || '');
            if (/\.local\b/i.test(c)) candidateTypes.add('mdns');
            else if (/\btyp host\b/i.test(c)) candidateTypes.add('host');
            else if (/\btyp srflx\b/i.test(c)) candidateTypes.add('srflx');
            else candidateTypes.add('other');
          };
          try {
            pc.createDataChannel('ek');
            pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => finish(false));
          } catch (_) {
            finish(false);
          }
          setTimeout(() => finish(true), 700);
        });
      };

      let uaData = null;
      if (navigator.userAgentData) {
        let high = null;
        if (typeof navigator.userAgentData.getHighEntropyValues === 'function') {
          high = await navigator.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'fullVersionList']).catch(() => null);
        }
        uaData = {
          brands: navigator.userAgentData.brands || [],
          mobile: Boolean(navigator.userAgentData.mobile),
          platform: navigator.userAgentData.platform || null,
          highEntropy: high,
        };
      }

      const [storage, permissions, webrtc] = await Promise.all([
        probeStorage(),
        probePermissions(),
        probeWebRtcLocal(),
      ]);

      const report = {
        runId,
        profileId,
        capturedAt: new Date().toISOString(),
        basic: {
          userAgent: navigator.userAgent,
          userAgentData: uaData,
          platform: navigator.platform || null,
          language: navigator.language || null,
          languages: Array.isArray(navigator.languages) ? navigator.languages : [],
          timeZone: safe(() => Intl.DateTimeFormat().resolvedOptions().timeZone, null),
          utcOffsetMinutes: new Date().getTimezoneOffset(),
          localTimeIso: new Date().toISOString(),
          doNotTrack: navigator.doNotTrack ?? null,
          globalPrivacyControl: typeof navigator.globalPrivacyControl === 'boolean' ? navigator.globalPrivacyControl : null,
        },
        display: {
          screenWidth: screen.width,
          screenHeight: screen.height,
          availWidth: screen.availWidth,
          availHeight: screen.availHeight,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          colorDepth: screen.colorDepth,
          pixelDepth: screen.pixelDepth,
          maxTouchPoints: Number(navigator.maxTouchPoints || 0),
          prefersColorSchemeDark: safe(() => Boolean(window.matchMedia('(prefers-color-scheme: dark)').matches), null),
        },
        hardware: {
          hardwareConcurrency: navigator.hardwareConcurrency ?? null,
          deviceMemoryGb: navigator.deviceMemory ?? null,
          webgl: probeWebGL(),
          webgpuSupported: Boolean(navigator.gpu),
        },
        privacyApis: {
          canvas: probeCanvasReadable(),
          audio: probeAudio(),
          speechVoicesCount: safe(() => window.speechSynthesis ? window.speechSynthesis.getVoices().length : null, null),
          mediaDevicesApiSupported: Boolean(navigator.mediaDevices && navigator.mediaDevices.enumerateDevices),
          permissions,
          storage,
          webrtc,
          onLine: Boolean(navigator.onLine),
        },
      };

      outEl.textContent = JSON.stringify(report, null, 2);
      if (collectPath) {
        await fetch(collectPath, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(report),
        }).catch(() => {});
      }
      window.__ENV_KING_DIAG_RESULT__ = report;
    })();
  </script>
</body>
</html>`;
}

module.exports = {
  buildDiagnosticsHtml,
};
