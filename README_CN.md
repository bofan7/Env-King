<div align="center">

# Env King

[![Version](https://img.shields.io/badge/version-1.0.32--envking-blue)](https://github.com/bofan7/Env-King)
[![Platform](https://img.shields.io/badge/platform-Windows%2011%20x64-lightgrey)](https://github.com/bofan7/Env-King)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-LTS-339933.svg)](https://nodejs.org/)

**多语言 / Multi-language**

🇺🇸 [English](./README.md) · 🇨🇳 **简体中文**

**本地运行、自托管、开源、基于官方标准 Chrome / Chromium 内核的多浏览器工作区与会话隔离管理器。**

</div>

---

## 简介

**Env King** 基于开源项目 [sheying2013/OpenBrowser](https://github.com/sheying2013/OpenBrowser)（`v1.0.32`，MIT 许可证）二次开发与安全重构，面向多账号、多 AI 工具并行登录与本地会话隔离场景。

项目已**彻底移除 Wayfern 与 OpenBrowser-148 第三方定制内核**及主动指纹篡改逻辑，仅运行经来源与完整性验证的标准浏览器内核：

- **Google Chrome Stable**（默认推荐，已在 Windows 11 x64 完成 Authenticode 签名 + `Google LLC` 发布者 + 官方安装目录 + SHA-256 与真机隔离实测）
- **Google Chrome for Testing**（支持 Provider 契约与自定义路径校验）
- **Chromium**（支持官方快照与用户自编译版本声明校验）

使用前请阅读 [DISCLAIMER.md](./DISCLAIMER.md) 与 [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md)。

---

## 核心特性与安全加固

| 模块 | 说明 |
| --- | --- |
| **真隔离多工作区** | 每个环境绑定独立 `--user-data-dir`，Cookie / LocalStorage / IndexedDB / 缓存彻底隔离；严格禁止复用或链接系统 Chrome/Edge 默认目录。 |
| **零第三方内核供应链** | 彻底剔除 Wayfern / OpenBrowser-148；浏览器启动前通过源码可复现编译的 [WinInspect.cs](./Browserapp/native/WinInspect.cs) 完成数字签名与哈希校验。 |
| **严格进程生命周期管理** | 停止、批量退出、异常恢复均校验 PID、可执行文件真实路径、进程创建时间、独立 `--user-data-dir` 与环境归属，杜绝 PID 复用误杀其他应用。 |
| **统一数据清理与账号互斥** | 统一加锁清理站点缓存/Cookie（含 `-wal`/`-shm`/`-journal`），如实报告部分失败状态；本地账号互斥防止同账号重复并发启动。 |
| **OAuth 一次性启动与脱敏** | 外部 OAuth 强制 HTTPS（HTTP 仅限本地回环），通过内存参数 `transientStartUrl` 启动而不污染持久化配置，日志自动脱敏 `state`/`nonce`/`code`/`token`。 |
| **离线优先隐私检测** | 只读检测环境公开 Web API 与目录/锁隔离状态，显式标注证据来源与边界；未主动授权绝不外连代理或公网 IP 查询站。 |
| **安全旧版迁移与可恢复回滚** | 兼容上游 `v1.0.32`（`openbrowser-data.db` 只读 WAL 快照、`openbrowser-engine.json`、`browser-profiles-v2/`），迁移不改原目录且不解密原凭据，回滚前弹窗确认并保留 `migration-trash` 可恢复暂存区。 |

---

## 快速开始（Windows 11 x64）

前置条件：已安装 **Node.js LTS**（验证版本 `v24.22.1`）与官方 **Google Chrome Stable**。

```bash
cd Browserapp
npm install
npm start
```

### 打包便携版与运行全量 31 套自测

```bash
node Browserapp/scripts/build-win-inspect.js
npm --prefix Browserapp run prepare:bundled-kernel
npm --prefix Browserapp run package:portable
node Browserapp/scripts/generate-sbom.js
npm --prefix Browserapp run selftest:phase7
```

构建完成后，双击 `Browserapp/dist/EnvKing-Windows-x86_64-standard/START.cmd`（或 `runtime\EnvKing.exe`）即可直接运行免安装便携版。

---

## 审计与验收文档

- [Phase 7 审计与修复前复现清单](./docs/phase7-audit.md)
- [Phase 7 最终验收报告](./docs/phase7-final-report.md)
- [BrowserProvider 内核架构说明](./docs/browser-provider.md)
- [管理器网络行为审计](./docs/network-audit.md)
- [隐私诊断证据边界说明](./docs/diagnostics-limitations.md)
- [旧版数据安全迁移指南](./docs/migration-guide.md)
- [构建与验证指南](./docs/build-and-verification.md)
- [CycloneDX 1.5 软件物料清单](./docs/sbom.json)

---

## 致谢与许可证

- **许可证**：[MIT](./LICENSE)（第三方组件说明见 [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md)）。
- **上游基线**：基于 [sheying2013/OpenBrowser](https://github.com/sheying2013/OpenBrowser) `v1.0.32`。
