<div align="center">

# Env King

[![Version](https://img.shields.io/badge/version-1.0.32--envking-blue)](https://github.com/bofan7/Env-King)
[![Platform](https://img.shields.io/badge/platform-Windows%2011%20x64-lightgrey)](https://github.com/bofan7/Env-King)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-LTS-339933.svg)](https://nodejs.org/)

**Multi-language / 多语言**

🇺🇸 **English** · 🇨🇳 [简体中文](./README_CN.md)

**Local, self-hosted, open-source multi-workspace browser isolation manager built on standard Chromium / Google Chrome.**

</div>

---

## Overview

**Env King** is a security-hardened, local-first multi-workspace browser manager derived from [sheying2013/OpenBrowser](https://github.com/sheying2013/OpenBrowser) (`v1.0.32`, MIT License).

Unlike third-party custom-kernel forks, Env King **completely removes Wayfern and OpenBrowser-148 binary dependencies** as well as active fingerprint spoofing, and runs verified standard browsers instead:

- **Google Chrome Stable** (default, verified on Windows 11 x64 with Authenticode signature + Google LLC publisher + official install directory + SHA-256)
- **Google Chrome for Testing** (supported provider contract; not runtime-verified on host without binary)
- **Chromium** (supported provider contract for official snapshots or explicitly user-selected builds)

Read [DISCLAIMER.md](./DISCLAIMER.md) and [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md) before use.

---

## Key Capabilities & Security Hardening

| Area | Implementation |
| --- | --- |
| **Strict Workspace Isolation** | Each environment uses an isolated `--user-data-dir` (no cookie, LocalStorage, IndexedDB, or cache bleed), rejecting system Chrome/Edge data dirs, overlaps, symlinks, and NTFS junctions. |
| **Zero-Bundled-Kernel Supply Chain** | Wayfern / OpenBrowser-148 removed from runtime, scripts, and portable builds. All Windows launches verify Authenticode signature, PE architecture, real path, and checksum via source-built [WinInspect.cs](./Browserapp/native/WinInspect.cs) before execution. |
| **Verified Process Lifecycle** | Pre-stop and crash-recovery termination verify PID, executable path, creation timestamp, isolated `--user-data-dir`, and profile ownership before closing or cleaning helpers. |
| **Site Data & Account Safety** | Single unified locked cleanup core (`cache`, `cookies`, `storage`, `cache+cookies`, `cookies+storage`, `all`) including `-wal`/`-shm`/`-journal` files; local account exclusivity prevents concurrent duplicate launches and locks account bindings while active. |
| **OAuth Transient Launch** | External OAuth URLs enforce HTTPS by default (HTTP restricted to loopback), pass as transient launch arguments (`transientStartUrl`) without polluting persisted `startUrl` / SQLite / backups, and redact `state`/`nonce`/`code`/`token` in logs. |
| **Read-Only Offline Privacy Diagnostics** | Reports real Web API & filesystem isolation findings with explicit evidence provenance (`headless-temp-browser`, `manager-process`, `profile-config`). Offline diagnostics never contact proxies or external IP endpoints unless explicitly authorized. |
| **Upstream `v1.0.32` Migration & Rollback** | Read-only snapshot import from `openbrowser-data.db` (WAL-safe without modifying source DB or decrypting credentials) / `openbrowser-engine.json` / `browser-profiles-v2/`, with phased manifests, confirmation modal, and recoverable `migration-trash` staging. |

---

## Quick Start (Windows 11 x64)

Requirements: Node.js LTS (tested on `v24.22.1`) and installed Google Chrome Stable.

```bash
cd Browserapp
npm install
npm start
```

### Run Full Verification Suite (31 Suites)

```bash
# Recompile WinInspect, build Windows portable payload, regenerate SBOM, and run all 31 suites:
node Browserapp/scripts/build-win-inspect.js
npm --prefix Browserapp run prepare:bundled-kernel
npm --prefix Browserapp run package:portable
node Browserapp/scripts/generate-sbom.js
npm --prefix Browserapp run selftest:phase7
```

Portable output is created at `Browserapp/dist/EnvKing-Windows-x86_64-standard/` (launch via `START.cmd` or `runtime\EnvKing.exe`).

---

## Documentation & Audit Reports

- [Phase 7 Audit & Pre/Post-Fix Evidence](./docs/phase7-audit.md)
- [Phase 7 Final Acceptance Report](./docs/phase7-final-report.md)
- [Browser Provider & Verification Architecture](./docs/browser-provider.md)
- [Network Behavior Audit](./docs/network-audit.md)
- [Diagnostics Evidence & Limitations](./docs/diagnostics-limitations.md)
- [Legacy Migration & Rollback Guide](./docs/migration-guide.md)
- [Build & Verification Guide](./docs/build-and-verification.md)
- [CycloneDX 1.5 SBOM](./docs/sbom.json)

---

## Upstream Attribution & License

- **License**: [MIT](./LICENSE) (see [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md) for third-party component notices including `desktop-shell` / Electron and `chrome-power` adaptation notice in `native-input-mirror.cs`).
- **Upstream Base**: Derived from [sheying2013/OpenBrowser](https://github.com/sheying2013/OpenBrowser) tag `v1.0.32`.
