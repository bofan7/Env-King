<div align="center">

# Env King

**Local, Self-Hosted, Open-Source Multi-Workspace Browser Manager**

[![Version](https://img.shields.io/badge/version-1.0.32--envking-blue)](https://github.com/bofan7/Env-King)
[![Platform](https://img.shields.io/badge/platform-Windows%2011%20x64-lightgrey)](https://github.com/bofan7/Env-King)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-LTS-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/selftests-31%2F31%20passing-brightgreen)](./reports/phase7-test-results.json)

🇺🇸 **English** · 🇨🇳 [简体中文](./README_CN.md)

**One Workspace = One Official Chrome Profile · Zero Account Limits · Zero Custom-Kernel Black Boxes**

</div>

---

## Why Env King?

Most commercial multi-account browser managers lock profile counts behind monthly subscriptions or ship opaque, patched third-party browser binaries. **Env King** takes a different approach:

- **100% Free, Open-Source, Self-Hosted, No Artificial Limits** — No registration, no cloud account required, and no cap on how many browser workspaces you can create or open locally.
- **Run Official Google Chrome Instead of Untrusted Forks** — Completely removes third-party custom browser kernels (`Wayfern` / `OpenBrowser-148`) and active fingerprint spoofing. Your accounts run on genuine, signed **Google Chrome Stable** with official security updates and full web compatibility.
- **True Local Session Isolation (Multi-AI & Multi-Account Ready)** — Every workspace owns an isolated `--user-data-dir`. Sign into multiple ChatGPT, Claude, Gemini, GitHub, X, or SaaS accounts simultaneously in separate windows without cookie, `LocalStorage`, `IndexedDB`, or cache cross-talk—and keep your everyday desktop Chrome untouched.
- **Local-First & Offline-Safe by Default** — Sensitive workspace configs are encrypted at rest; idle startup makes zero unauthorized outbound requests; offline privacy diagnostics never probe external servers or configured proxies unless you explicitly opt in.
- **Supply-Chain & Data-Safety Hardened** — Before launching Chrome, Env King verifies Authenticode signatures (`CN=Google LLC`), official install directories, PE architecture, and SHA-256 via source-built [WinInspect.cs](./Browserapp/native/WinInspect.cs). Process shutdown checks PID, real path, creation time, and `--user-data-dir` ownership so PID reuse can never kill unrelated apps.

> Please review [DISCLAIMER.md](./DISCLAIMER.md) and [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md) before use. Env King focuses on clean local workspace isolation and transparency—it does not spoof device fingerprints or promise server-side anonymity.

---

## Core Selling Points

| Feature | What You Get |
| --- | --- |
| **Unlimited Workspaces & Groups** | Create, tag, group, search, batch-edit, and clone browser workspaces locally without paywalls. |
| **Multi-Window Simultaneous Launch** | Open multiple isolated Chrome windows side-by-side; stopping or clearing one workspace never interrupts others or your personal Chrome. |
| **Per-Workspace Proxy Routing** | Bind HTTP / HTTPS / SOCKS5 proxies per environment with concurrency caps and fail-closed startup protection (never silently falls back to host IP when a proxy fails). |
| **Account Exclusivity & OAuth Safety** | Bind logical account aliases to prevent duplicate concurrent launches; launch one-shot HTTPS OAuth URLs via memory (`transientStartUrl`) without polluting persisted `startUrl` or leaking `state`/`nonce`/`token` in logs. |
| **Read-Only Privacy & Isolation Diagnostics** | Inspect Web APIs (`User-Agent`, WebGL, Canvas, WebRTC, permissions) and lock/directory isolation with explicit evidence provenance (`headless-temp-browser`, `manager-process`, `profile-config`). |
| **Verified Site-Data Cleanup** | Clear cache, cookies (including SQLite `-wal`/`-shm`/`-journal` files), or site storage with exclusive locking and real failure reporting—never falsely marking incomplete deletions as succeeded. |
| **Safe Upstream `v1.0.32` Migration** | Read-only WAL-safe snapshot import from `openbrowser-data.db`, `openbrowser-engine.json`, and `browser-profiles-v2/`, with confirmation modals and recoverable `migration-trash` rollback. |
| **6 Built-In Desktop Themes** | Includes Oceanic Fingerprint, Pixel Workstation, Merge Gateway, NES Light, Retro Desktop, and System Native dark/light themes. |

---

## Typical Use Cases

1. **Multi-AI Workstation**: Keep ChatGPT, Claude, Gemini, and Perplexity Work vs. Personal accounts logged in side-by-side with persistent sessions.
2. **Developer & QA Testing**: Test multi-tenant SaaS apps, role permissions, OAuth callbacks, and clean browser sessions across isolated profiles on the same origin (`127.0.0.1` or production).
3. **Separate Client / Operations Workspaces**: Organize client dashboards and social tools by group and proxy without mixing cookies or browser history.

---

## Supported Browsers & Honest Boundaries

| Browser Provider | Status on Windows 11 x64 | Notes |
| --- | --- | --- |
| **Google Chrome Stable** | ✅ Verified (Default) | Authenticode (`CN=Google LLC`) + official path + SHA-256 + real multi-instance isolation verified. |
| **Chrome for Testing** | ⚠️ Provider Contract Ready | Verification and selection implemented; binary not preinstalled/runtime-verified on build host. |
| **Chromium** | ⚠️ Provider Contract Ready | Supports official snapshots or explicit user-built binaries; binary not preinstalled/runtime-verified on build host. |

- Native Windows helper (`envking-win-inspect.exe`) is compiled reproducibly from [WinInspect.cs](./Browserapp/native/WinInspect.cs) and hash-checked before every run.
- Portable Windows package (`Browserapp/dist/EnvKing-Windows-x86_64-standard/`) is produced cleanly when `makensis` is absent; optional Rust helper (`crates/openbrowser-core`) is not required at runtime.

---

## Quick Start (Windows 11 x64)

Prerequisites: **Node.js LTS** (`v24.22.1` verified) and official **Google Chrome Stable** installed.

### Run from Source

```bash
cd Browserapp
npm install
npm start
```

### Build Portable Package & Run Full Verification (31 Suites)

```bash
node Browserapp/scripts/build-win-inspect.js
npm --prefix Browserapp run prepare:bundled-kernel
npm --prefix Browserapp run package:portable
node Browserapp/scripts/generate-sbom.js
npm --prefix Browserapp run selftest:phase7
```

Once built, double-click `Browserapp/dist/EnvKing-Windows-x86_64-standard/START.cmd` (or `runtime\EnvKing.exe`) to launch the portable app directly.

---

## Architecture & Audit Documentation

- [Phase 7 Audit & Pre/Post-Fix Evidence](./docs/phase7-audit.md)
- [Phase 7 Final Acceptance Report](./docs/phase7-final-report.md)
- [Browser Provider & Verification Architecture](./docs/browser-provider.md)
- [Network Behavior Audit](./docs/network-audit.md)
- [Diagnostics Evidence & Limitations](./docs/diagnostics-limitations.md)
- [Legacy Migration & Rollback Guide](./docs/migration-guide.md)
- [Build & Verification Guide](./docs/build-and-verification.md)
- [CycloneDX 1.5 SBOM](./docs/sbom.json)

---

## Attribution & License

- **License**: [MIT](./LICENSE) (third-party notices including `desktop-shell` / Electron and `chrome-power` adaptation in `native-input-mirror.cs` are documented in [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md)).
- **Upstream Base**: Forked and security-hardened from [sheying2013/OpenBrowser](https://github.com/sheying2013/OpenBrowser) tag `v1.0.32`.
