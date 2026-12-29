# Env King 最终工程验收报告（Phase 0 – Phase 5）

- **项目名称**：Env King（基于 `sheying2013/OpenBrowser` `v1.0.32` 二次开发重构，MIT 许可）
- **上游基线**：标签 `upstream-v1.0.32-baseline`（`ad1a26c`），开发分支 `env-king-dev`
- **阶段基线**：Phase 1 `c137669`（`phase1-baseline`）· Phase 2 `834093e`（`phase2-baseline`）· Phase 5（本报告对应提交）
- **验收运行环境**：Windows 11 x64（18 核 / 31.5 GB RAM），Node.js `v24.22.1`，Electron `43.1.1`，Google Chrome Stable `159.0.8154.113`（`C:\Program Files\Google\Chrome\Application\chrome.exe`）

---

## 一、核心架构与交付清单

| 阶段 | 核心产出 | 关键文件 |
|---|---|---|
| Phase 0 | 上游内核调用链与依赖审计 | [kernel-audit.md](file:///c:/Users/32770/Desktop/Env_king/docs/kernel-audit.md) |
| Phase 1 | `BrowserProvider` 抽象、`ChromeStableProvider`、真实隔离与标准模式闭环 | [browser-provider.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-provider.js), [chrome-stable-provider.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/chrome-stable-provider.js), [binary-verification.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/binary-verification.js) |
| Phase 2 | 彻底清除 Wayfern/148/5,237 个 LFS 存根、`WinInspect` 供应链保护、退出根治、零外连、无内核打包 | [WinInspect.cs](file:///c:/Users/32770/Desktop/Env_king/Browserapp/native/WinInspect.cs), [win-inspect-client.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/native/win-inspect-client.js), [network-audit.md](file:///c:/Users/32770/Desktop/Env_king/docs/network-audit.md), [phase2-report.md](file:///c:/Users/32770/Desktop/Env_king/docs/phase2-report.md) |
| Phase 3 | 多内核严格选择（Chrome Stable / CFT / Chromium）、更新策略、账号冲突阻止与 OAuth 脱敏、磁盘占用与清理 | [browser-update-policy.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-update-policy.js), [browser-kernel.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/browser-kernel.js), [account-manager.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/account-manager.js), [engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js) |
| Phase 4 | 只读隐私诊断中心（本地 Web API + 目录锁 + DNS/WebRTC）、旧版安全迁移与回滚、CSP 与离线 CSS 字体 | [browser-information.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/browser-information.js), [storage-isolation.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/storage-isolation.js), [network-diagnostics.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/network-diagnostics.js), [permission-audit.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js), [legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js) |
| Phase 5 | 默认暗色桌面控制台 UI（新增账号管理/内核管理/隐私检测视图）、CycloneDX 1.5 SBOM、便携包及全套回归基准 | [index.html](file:///c:/Users/32770/Desktop/Env_king/Browserapp/index.html), [ui-accounts.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-accounts.js), [ui-diagnostics.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-diagnostics.js), [sbom.json](file:///c:/Users/32770/Desktop/Env_king/docs/sbom.json), [migration-guide.md](file:///c:/Users/32770/Desktop/Env_king/docs/migration-guide.md) |

---

## 二、标准内核能力与安全边界矩阵

| 能力 / 特性 | Google Chrome Stable | Chrome for Testing | Chromium | 架构说明 |
|---|---|---|---|---|
| 独立 `--user-data-dir` 隔离 | ✅ 已实测 | ✅ 提供者已支持 | ✅ 提供者已支持 | 每个环境独立目录与 `.openbrowser-instance.lock` |
| Authenticode / 来源校验 | ✅ `official-signature-verified` | ✅ `official-signature-verified` / SHA-256 | ✅ `official-source-verified` / `user-built` | 启动前执行 [binary-verification.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/binary-verification.js) |
| 官方安全自动更新 | ✅ OS 托管 | ❌ 固定版本 | ❌ 自行管理 | [browser-update-policy.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-update-policy.js) 声明；默认不主动联网 |
| 命令行 `--load-extension` | ❌ 受限于 Chrome 137+ 策略 | ✅ 声明支持 | ✅ 声明支持 | Chrome Stable 分配本地扩展时发出 `extension-capability-warning` |
| 定制硬件/Canvas/WebGL 欺骗 | ❌ 已彻底移除 | ❌ 已彻底移除 | ❌ 已彻底移除 | 改为只读隐私诊断页面（真实读取不伪造） |
| 第三方定制内核 (Wayfern/148) | ❌ 阻断 | ❌ 阻断 | ❌ 阻断 | 发现/配置/迁移/打包全链路硬阻断 |

---

## 三、全量自动化测试结果（最终编辑后实测）

原始结果文件：[phase5-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase5-test-results.json)

| 套件 | 结果 | 耗时 | 实测摘要 / 证据等级 |
|---|---|---:|---|
| `prepare:bundled-kernel` | **PASS** | 313 ms | `WinInspect` SHA-256 校验通过，零第三方捆绑内核 |
| `selftest:phase1` | **PASS** | 80,354 ms | **25/25 通过**：真实浏览器 (12) · BrowserEngine (8) · Electron 主进程 T19b/T20b (`outbound=0, listeningPorts=0`) (2) · 模拟缺失 Chrome (2) · 静态 (1) |
| `selftest:phase345` | **PASS** | 24,836 ms | **6/6 通过**：多提供者不静默回退、账号防双开 (`ACCOUNT_CONFLICT_RUNNING`)、OAuth 脱敏、扩展告警、**T23 真实无头 Chrome 访问 `127.0.0.1` 隐私检测页面并持久化对比**、旧版迁移降级阻断与回滚、CSP 与脚本语法 |
| `phase1-gui-e2e` | **PASS** | 29,258 ms | **真实 Electron GUI 全闭环**：新建、编辑、双开真 Chrome (`chrome.exe`)、停一留一、退出无残留、重启持久化、截图验证「内核管理 / 账号管理 / 隐私检测」暗色视图 |
| `selftest:kernel` | **PASS** | 2,430 ms | 标准内核策略与 Wayfern 阻断全通过 |
| `selftest:kerneltrack` | **PASS** | 28,679 ms | **28/28 通过** |
| `selftest:sqlitestore` | **PASS** | 2,853 ms | SQLite WAL + 加密存储与 JSON 互操作通过 |
| `selftest:credentials` | **PASS** | 8,819 ms | **84/84 通过**（1,500 条记录 OBE2 加解密中位数 **236 ms** < 500 ms） |
| `selftest` | **PASS** | 249 ms | 环境一致性审计通过 |
| `selftest:shellguard` | **PASS** | 1,117 ms | **24/24 通过**（Electron 导航隔离与窗口白名单） |
| `selftest:apikey` | **PASS** | 744 ms | **20/20 通过** |
| `selftest:isolationasync` | **PASS** | 1,538 ms | **8/8 通过** |
| `selftest:emptylock` | **PASS** | 3,369 ms | **8/8 通过** |
| `selftest:logsan` | **PASS** | 291 ms | **54/54 通过**（URL 与下载错误日志脱敏） |
| `selftest:ui-modules` | **PASS** | 573 ms | 前端模块化脚本加载通过 |
| `selftest:mainlifecycle` | **PASS** | 388 ms | **15/15 通过**（Quit 清理容错与设置原子落盘） |
| `selftest:proxyguard` | **PASS** | 271 ms | 代理 fail-closed（禁止静默回退直连）通过 |
| `selftest:proxyconcurrency` | **PASS** | 462 ms | **28/28 通过** |
| **便携构建扫描与冷启冒烟** | **PASS** | — | `runtime/EnvKing.exe`（717 文件，**0 个 Wayfern/148/Donut 文件**，`interactive: true`） |

> 汇总：**18 / 18 自动化测试套件通过（`failedSuites: 0`）+ 便携构建安全扫描与冷启冒烟通过**。

---

## 四、性能基准对比（3 轮中位数）

原始数据：[phase5-perf-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase5-perf-results.json)

| 场景 | 启动耗时 | 退出耗时 | 进程数 | Private Commit (MB) | Working Set (MB) | 退出后 800ms / 3s / 10s 残留 |
|---|---:|---:|---:|---:|---:|---|
| **A. 原生 Chrome 单开** | 冷 4,602 ms / 热 1,689 ms | — | 8 | 261.8 MB | 510.8 MB | 0 |
| **B. 原生 Chrome 双开** | 并发 5,027 ms | — | 30 | 702.8 MB | 1425.4 MB | 0 |
| **C. Env King 空闲** | Ready 551 ms / Show 3,298 ms / UI 3,455 ms | 1,656 ms | 4 | 329.9 MB | 495.9 MB | 中位 0（第 3 轮瞬时 1） |
| **D. Env King + 1 Chrome** | 2,204 ms | 3,372 ms (`stop=2,894ms`) | 14 (4+10) | 628.1 MB | 1090.4 MB | **0 / 0 / 0** (`force=false`) |
| **E. Env King + 2 Chrome** | 4,416 ms | 4,252 ms (`stop=3,751ms`) | 24 (4+20) | 943.5 MB | 1693.9 MB | **0 / 0 / 0** (`force=false`) |

---

## 五、供应链与软件物料清单

- **便携可执行分发**：`Browserapp/dist/EnvKing-Windows-x86_64-standard`（启动入口 `START.cmd` → `runtime/EnvKing.exe`，共 717 个文件，零第三方浏览器内核）
- **CycloneDX 1.5 清单**：[sbom.json](file:///c:/Users/32770/Desktop/Env_king/docs/sbom.json)（34 个组件，含 `Env King` MIT、`WinInspect` 自源码编译清单及各依赖许可证）
- **第三方许可声明**：[THIRD-PARTY-NOTICES.md](file:///c:/Users/32770/Desktop/Env_king/Browserapp/THIRD-PARTY-NOTICES.md)

---

## 六、如实说明的限制与未在本机覆盖项

1. **Chrome for Testing 与独立 Chromium 二进制实测**：本机仅预装官方 `Google Chrome Stable 159.0.8154.113`。`ChromeTestingProvider`、`ChromiumProvider`、`browser-update-policy.js` 与 `BrowserKernelManager` 均已通过提供者接口契约、严格不回退与签名/哈希阻断验证，但未在宿主机上实际下载或运行第三方预编的 CFT / Chromium 压缩包（遵守不擅自拉取外部二进制的约束）。
2. **NSIS 单文件安装包装器 (`makensis`)**：宿主机 PATH 未安装 NSIS (`makensis`)，故打包步骤生成了完整的免安装便携目录 `Browserapp/dist/EnvKing-Windows-x86_64-standard` 并通过 `runtime/EnvKing.exe` 真实启动与无 Wayfern 扫描；GitHub Actions ([build-installers.yml](file:///c:/Users/32770/Desktop/Env_king/.github/workflows/build-installers.yml)) 已配置无 Wayfern 的正式打包流水线。
3. **可选 Rust 原生辅助模块 (`rust-core`)**：宿主机未安装 MSVC `link.exe`，应用按设计以纯 Node.js + `WinInspect`（.NET `csc.exe` 源码编译，SHA-256 校验）安全运行。
4. **公网出口 IP 真实联网测试**：依据隐私默认策略，默认诊断与启动流程禁用自动公网 IP 查询（实测确认 `outbound=0`）；外部 IP 端点仅作为按需可选项提供。
