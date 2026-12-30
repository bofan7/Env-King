<div align="center">

# Env King

**本地自托管 · 开源 · 零环境数量限制的多浏览器工作区与会话隔离管理器**

[![Version](https://img.shields.io/badge/version-1.0.32--envking-blue)](https://github.com/bofan7/Env-King)
[![Platform](https://img.shields.io/badge/platform-Windows%2011%20x64-lightgrey)](https://github.com/bofan7/Env-King)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-LTS-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/selftests-31%2F31%20passing-brightgreen)](./reports/phase7-test-results.json)

🇺🇸 [English](./README.md) · 🇨🇳 **简体中文**

**一个工作区 = 一份独立官方 Chrome 数据目录 · 无收费席位限制 · 彻底告别不明来源定制内核**

</div>

---

## 为什么选择 Env King？

市面上大多数多开浏览器要么按“环境数量”收月费，要么捆绑来历不明、魔改过的第三方定制内核。**Env King** 走的是完全透明、安全可控的工程路线：

- **完全开源 · 本地自托管 · 无环境数量限制**
  无需注册账号，不上传登录态到第三方服务器，也没有“免费版只能建 2 个/10 个环境”的人为限制——你的电脑性能撑得住多少，就能创建和同时开启多少。
- **彻底移除第三方定制内核，只跑官方标准 Chrome**
  已从源码、启动链路和打包产物中完全清除 `Wayfern` 与 `OpenBrowser-148` 依赖，并移除主动指纹篡改代码。默认直接驱动你本机已安装的官方 **Google Chrome Stable**，享受 Google 官方安全更新与 100% 正常网页兼容性。
- **一台电脑同时登多个 AI / 社媒 / 开发账号，互不串号**
  每个环境绑定独立的 `--user-data-dir`，Cookie、`LocalStorage`、`IndexedDB` 与缓存物理隔离。可以同时开多个窗口分别登录不同的 ChatGPT、Claude、Gemini、GitHub、X 或电商后台账号；关闭其中任意一个不影响其他窗口，也不影响你平时桌面正在用的日常 Chrome。
- **默认离线零外连，隐私与安全先于花哨功能**
  配置与凭据通过本地加密落盘；空闲与常规启停不触发上游更新轮询或遥测外连；离线隐私诊断绝不偷连代理节点或公网 IP 查询服务。
- **供应链验证 + 防误杀进程生命周期**
  启动前通过可复现编译的 C# 组件 [WinInspect.cs](./Browserapp/native/WinInspect.cs) 校验官方 Authenticode 数字签名（`CN=Google LLC`）、真实路径（防 symlink / junction 绕过）、PE 架构与 SHA-256；关闭或异常恢复前强制核验 PID、可执行文件、进程创建时间与 `--user-data-dir` 归属，杜绝 PID 复用误杀宿主机其他程序。

> 使用前请先阅读 [DISCLAIMER.md](./DISCLAIMER.md) 与 [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md)。Env King 专注于真实本地目录隔离与安全管理，不主动伪造设备指纹，也不承诺绕过服务端风控或提供网络匿名。

---

## 核心卖点一览

| 能力维度 | 具体体验与工程保障 |
| --- | --- |
| **无限环境与分组管理** | 支持自由新建、批量创建、标签分类、分组管理、搜索筛选、克隆配置（不复制敏感 Cookie 与密码）与本地持久化。 |
| **真正多开与独立持久化** | 多窗口同时启动互不干扰；正常关闭或异常退出后可安全恢复，重启环境仍保留之前的登录态。 |
| **分环境代理与防泄漏阻断** | 支持为每个工作区独立配置 HTTP / HTTPS / SOCKS5 代理及并发窗口上限；代理失效或不可用时按策略阻断启动，**绝不静默回退走本机直连暴露真实 IP**。 |
| **账号独占互斥与 OAuth 安全** | 支持绑定逻辑账号别名，防止同账号被多个环境同时误开；外部 OAuth 授权强制 HTTPS（HTTP 仅限本地回环），以内存参数 `transientStartUrl` 一次性打开，不写入持久化配置且日志自动脱敏 `state`/`nonce`/`code`/`token`。 |
| **只读隐私与隔离诊断中心** | 真实检测浏览器公开 Web API（`User-Agent`、WebGL、Canvas、WebRTC、站点权限）及目录/互斥锁状态，每项结果显式标注证据来源与限制（区分临时无头浏览器、管理器进程与工作区配置）。 |
| **可核验的站点数据清理** | 一键清理缓存、Cookie（完整覆盖 `-wal`/`-shm`/`-journal`）或本地存储；加锁执行并真实校验删除与落盘结果，磁盘占用或写入失败绝不假报成功。 |
| **上游 `v1.0.32` 安全迁移与回滚** | 兼容读取上游 `openbrowser-data.db`（只读快照安全重放 WAL，绝不改写源库、绝不解密或拷贝原密码/Cookie）、`openbrowser-engine.json` 与 `browser-profiles-v2/`；回滚前弹窗预览范围与新增用户文件，移入 `migration-trash` 可恢复暂存区。 |
| **6 套高质感本地桌面主题** | 内置深海指纹、像素工作站、Merge Gateway、浅色像素风、复古桌面、系统原生 6 套主题，纯离线本地静态资源渲染。 |

---

## 典型使用场景

1. **多 AI 账号并行工作台**：同一台电脑同时登录工作号、个人号、团队号等多个 ChatGPT / Claude / Gemini 账号，分屏对话不掉线、不串上下文。
2. **全栈开发与多租户测试**：在 `127.0.0.1` 或测试环境同时模拟多个角色账号的登录态、权限边界、OAuth 授权回调与缓存清理。
3. **跨区 / 多项目隔离办公**：按项目分组管理不同后台账号与对应代理链路，避免长期累积的 Cookie 和历史记录混杂。

---

## 支持的浏览器内核与诚实边界

| 内核提供者 | Windows 11 x64 验证状态 | 说明 |
| --- | --- | --- |
| **Google Chrome Stable** | ✅ **已完成真机实测（默认）** | 验证 Google 官方数字签名、安装路径与 SHA-256，已完成 31 套自动化及真机多开隔离实测。 |
| **Chrome for Testing** | ⚠️ 已完成 Provider 契约 | 支持路径配置与来源校验逻辑；宿主机未预装二进制，尚未进行真机进程拉起实测。 |
| **Chromium** | ⚠️ 已完成 Provider 契约 | 支持官方快照或用户自编译路径声明；宿主机未预装二进制，尚未进行真机进程拉起实测。 |

- 无 `makensis` 时打包产物为免安装便携目录（`Browserapp/dist/EnvKing-Windows-x86_64-standard/`）；可选 Rust 组件（`crates/openbrowser-core`）非运行时必需，当前纯 Node.js + SHA-256 校验的 C# 原生组件即可完整运行。

---

## 快速上手（Windows 11 x64）

前置条件：本机已安装 **Node.js LTS**（实测版本 `v24.22.1`）与官方 **Google Chrome Stable**。

### 方式一：源码直接启动

```bash
cd Browserapp
npm install
npm start
```

### 方式二：打包便携版并运行全量 31 套自测

```bash
node Browserapp/scripts/build-win-inspect.js
npm --prefix Browserapp run prepare:bundled-kernel
npm --prefix Browserapp run package:portable
node Browserapp/scripts/generate-sbom.js
npm --prefix Browserapp run selftest:phase7
```

打包完成后，直接双击 `Browserapp/dist/EnvKing-Windows-x86_64-standard/START.cmd`（或 `runtime\EnvKing.exe`）即可免安装运行；测试与性能实测原始数据会输出到 `reports/phase7-test-results.json` 与 `reports/phase7-perf-results.json`。

---

## 工程文档与审计报告

- [Phase 7 审计与修复前复现清单](./docs/phase7-audit.md)
- [Phase 7 最终验收报告](./docs/phase7-final-report.md)
- [BrowserProvider 多内核架构说明](./docs/browser-provider.md)
- [管理器网络行为审计](./docs/network-audit.md)
- [隐私诊断证据边界说明](./docs/diagnostics-limitations.md)
- [旧版数据安全迁移与回滚指南](./docs/migration-guide.md)
- [构建、打包与测试验证指南](./docs/build-and-verification.md)
- [CycloneDX 1.5 软件物料清单 (SBOM)](./docs/sbom.json)

---

## 致谢与许可证

- **许可证**：[MIT](./LICENSE)（第三方组件声明见 [Browserapp/THIRD-PARTY-NOTICES.md](./Browserapp/THIRD-PARTY-NOTICES.md)，含 `desktop-shell` / Electron 及 `native-input-mirror.cs` 所参照 `chrome-power` 的 AGPL-3.0 声明）。
- **上游基础**：基于 [sheying2013/OpenBrowser](https://github.com/sheying2013/OpenBrowser) `v1.0.32` 二次开发与深度安全重构。
