# OpenBrowser v1.0.32 内核、供应链与安全审计报告 (`docs/kernel-audit.md`)

> 审计基准仓库：`https://github.com/sheying2013/OpenBrowser.git`
> 基准版本：`v1.0.32`（Commit SHA: `ad1a26ce445aac0ff80f410f21f25e403f5fb008`）
> 本地基线标签：`upstream-v1.0.32-baseline`
> 本地开发分支：`env-king-dev`
> 审计方式：静态源码与配置审计（克隆时启用 `GIT_LFS_SKIP_SMUDGE=1`，未拉取/执行任何未知二进制文件）

---

## 1. 基线环境与工具链记录

| 项目 | 实测值 |
| --- | --- |
| 操作系统 | Microsoft Windows 11 家庭中文版 (`10.0.26300`, 64-bit) |
| Git | `2.47.1.windows.1` |
| Node.js | `v24.22.1` |
| npm | `11.19.1` |
| Rust / Cargo | `rustc 1.99.1 (58cf8f9c3 2026-10-13)` / `cargo 1.99.1 (5f94df478 2026-08-27)` |
| Electron (`Browserapp/package.json`) | `desktop-shell: npm:electron@43.1.1`（当前仅静态审计，尚未运行 `npm install`） |
| 宿主机已安装标准浏览器 | Google Chrome `159.0.8154.113` (`C:\Program Files\Google\Chrome\Application\chrome.exe`)；Microsoft Edge `158.0.4370.33` (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) |
| 工作区修改状态 | 仅含检出时因 Windows 长路径限制未落盘的 3 个 `macos-x64` LFS 指针文件及残留 2 个未跟踪测试文件（来自中断的初始检出），核心代码未修改 |

---

## 2. 供应链、Git LFS 与第三方许可证审计

### 2.1 Git LFS 与内核二进制资产发现
- `.gitattributes` 将 `Browserapp/kernels/**` 全部纳入 Git LFS（总计 **5,228** 个 LFS 对象），仅 `Browserapp/kernels/meta/**` 为普通文本。
- 与上游 `README_CN.md` 声称“仓库不保存内核二进制”不同，LFS 树实际包含以下定制内核文件树：
  - `Browserapp/kernels/windows-x64/`：Chromium `149.0.7827.114`（`chrome.exe`、`chrome.dll`、`wayfern_data_files/`、`wayfern_fonts/` 等）。
  - `Browserapp/kernels/macos-arm64/Wayfern.app/`：Chromium `149.0.7827.114`（`Wayfern Framework.framework`）。
  - `Browserapp/kernels/macos-x64/chrome_148/openbrowser_148/OpenBrowser.app/`：Chromium `148.0.7778.165`（内含 `HubStudio Framework.framework`、`libskit.dylib`、`ipc-stub.py`、`init_template.json`、`launch_openbrowser.sh`）。
  - `Browserapp/kernels/meta/wayfern.json`：LFS 指针（`sha256:ca81f9fa4f3638b673aec608262cdad5f665f1554de2d192c9179c21c791ff62`，406 bytes）。
- **处理方式**：在 Phase 2 彻底移除 `Browserapp/kernels/` 下所有 Wayfern 与 `openbrowser_148` LFS 资产及 `.gitattributes` LFS 规则，防止任何人克隆或打包时拉取第三方闭源二进制。

### 2.2 第三方许可证核查
1. **仓库主许可**：`LICENSE` 为 MIT License（`Copyright (c) 2026 OpenBrowser contributors`）。
2. **npm 锁文件 (`Browserapp/package-lock.json`)**：共 25 项（含 root 1 项与 24 个包）：
   - `MIT`: 16（含 `desktop-shell` 即 `electron@43.1.1`、`rcedit@5.0.2`、`undici@7.28.0`、`cross-spawn@7.0.6` 等）
   - `ISC`: 4（`graceful-fs`、`isexe`、`semver`、`which`）
   - `Apache-2.0`: 3（`@malept/cross-spawn-promise`、`cross-spawn-windows-exe`、`sumchecker`）
   - `BSD-2-Clause`: 1（`@electron-internal/extract-zip`）
3. **Rust 核心 (`Cargo.lock`)**：87 个 crate，主要依赖 `tokio`、`serde`、`serde_json`、`thiserror`、`tracing`、`socket2`、`sha2`、`windows-sys`（MIT / Apache-2.0 生态，需在最终 SBOM 中逐项生成 SPDX 清单）。
4. **高风险传染性许可发现 (`Browserapp/THIRD-PARTY-NOTICES.md`)**：
   - `Browserapp/native-input-mirror.cs` 改编自 `chrome-power-app`（`LICENSE.chrome-power.txt`），采用 **GNU Affero General Public License v3.0 (AGPL-3.0)**！
   - 若未来不希望项目受 AGPL-3.0 传染，应在后续清理/替换 Windows 后台输入同步方案时移除或独立隔离 `native-input-mirror.cs`。

---

## 3. Wayfern / OpenBrowser 148 / 定制内核依赖逐项清单

以下区分**生产代码**、**构建与 CI 脚本**、**自动化测试**和**历史文档**进行记录。

### 3.1 生产代码依赖

| 位置 | 关键符号 / 内容 | 用途 | 是否实际参与运行 | 处理方式 | 验证方法 |
| --- | --- | --- | --- | --- | --- |
| `Browserapp/automation/browser-kernel.js` (L26, L37-59) | `WAYFERN_META`, `SOURCE_WAYFERN`, `SOURCE_OPENBROWSER`, `WAYFERN_ACCEPT_TERMS_ARG`, `KERNEL_HOSTS` (`donutbrowser.com`, `download.wayfern.com`) | 定义 Wayfern 与 OpenBrowser 148 常量、下载白名单及条款状态集合 | **是**（启动与内核解析核心） | 移除 Wayfern/148 常量与下载域名，迁移至 `BrowserProvider` 体系 | 单元测试 + 静态 grep 校验 |
| `Browserapp/automation/browser-kernel.js` (L217-454) | `findOpenBrowserKernelBinary`, `isWayfernKernel`, `companionLibraryForKernelBinary`, `INTEGRATED_KERNEL_CDP_MARKERS`, `isIntegratedKernelCdpReady`, `termsAcceptanceArgsForKernel`, `wayfernLicenseAcceptedPath` | 检测内核路径、校验 `chrome.dll` / `Wayfern Framework` 二进制补丁字节偏移、`%APPDATA%/Wayfern/license-accepted` | **是**（`ensureKernelReadyForLaunch` 每次启动调用） | 完全删除二进制补丁校验与 Wayfern 条款逻辑；改为正规二进制签名/哈希/版本校验 | 启动 Chrome Stable 验证无阻塞 |
| `Browserapp/automation/browser-kernel.js` (L456-501) | `ensureKernelReadyForLaunch()` | 执行 `--accept-terms-and-conditions` 一次性子进程并校验 CDP 补丁 | **是**（`engine.js:5488`） | 替换为 `BrowserProvider.validate()`，不执行未知二进制参数 | T01 / T04 / T18 测试 |
| `Browserapp/automation/browser-kernel.js` (L770-893) | `resolveWayfernBinary`, `wayfernSeedDirNames`, `findWayfernKernelBinary`, `findBundledWayfernKernel` | 扫描 `resourceRoots` 和 `kernels/{windows-x64,macos-arm64,wayfern}` 中的 Wayfern 内核 | **是**（`resolveInstalled()` 优先分支） | 彻底删除所有 Wayfern 发现与目录扫描逻辑 | T01 / T02 / T03 测试 |
| `Browserapp/automation/browser-kernel.js` (L1131-1309) | `BrowserKernelManager.resolveInstalled()` | 将 `openbrowser-148` 与 `findBundledWayfernKernel` 置于 `chrome-stable` 之前 | **是**（每次启动与状态查询） | 重构为 `BrowserDiscovery` + 多 Provider 解析（按环境选择 Chrome Stable / CfT / Chromium） | T04 / T05 / T06 / T13 |
| `Browserapp/automation/browser-kernel.js` (L1323-1598) | `status()`, `fetchOfficialRelease()`, `ensureIntegratedInternal()`, `installWayfern()` | 展示 Wayfern 频道信息，请求 `wayfern.json` 并下载解压安装 | **是**（`status()` 每次查询执行；`installWayfern` 按需触发） | 移除 `installWayfern`、`fetchOfficialRelease` 中的 Wayfern 分支，禁止自动下载未知内核 | T01 / T15 / T16 |
| `Browserapp/automation/browser-kernel.js` (L1706-1784) | `probeBrowserBinary()`, `setCustomBinary()` | 通过 `isSystemBrowserExecutable()` 拒绝本机 Chrome/Edge/Chromium | **是**（选择自定义浏览器时） | 允许选择已验证官方 Chrome Stable / Edge / CfT / Chromium，同时严格保持独立 `user-data-dir` 隔离 | T04 / T05 / T06 / T21 |
| `Browserapp/automation/kernel-init-sync.js` (全文件 1105 行) | `writeOpenBrowserKernelInit`, `isOpenBrowser148`, `mapFingerprintToInitFields` | 为 `openbrowser-148` 写入 `init.json`（含原生设备/WebGPU/Canvas/字体欺骗字段） | **是**（`engine.js:5323` 判断分支） | 移除生产调用与文件依赖 | 静态引用检查 + 启动测试 |
| `Browserapp/engine.js` (L1028-1035, L1374-1425, L2596-2627, L5191-5488) | `OPENBROWSER_KERNEL_ROOT`, `ensureKernelBootstrap`, `ensureIndependentKernel`, `browserSelection`, `chooseBrowser`, `_start` | 启动前初始化内核、选择全局内核、写入 `init.json`、注入伪造指纹、执行 `ensureKernelReadyForLaunch` | **是**（核心生命周期） | 重构为按环境绑定的 `BrowserProvider` 选择与校验；移除指纹欺骗注入，保留只读隐私诊断 | T01-T23 回归套件 |
| `Browserapp/main.js` (L65-77, L285-524, L1827, L1894-1931) | `UPDATE_REPOSITORY` (`sheying2013/OpenBrowser`), `UPDATE_ASSETS` (`*-with-kernel.exe`), `startAppUpdateWatcher`, `kernel:*` IPC | 启动 2.5s 后自动联网检查原版 GitHub Release 并可下载原版带 Wayfern 的安装包 | **是**（启动即联网） | 切断原版更新源与启动自动更新检查；独立维护 Env King 更新策略；本地 API 默认关闭 | T14 / T16 断网与无遥测验证 |
| `Browserapp/main.js` (L1837-1863) & `Browserapp/automation/index.js` | `startAutomation()` | 随主进程无条件启动 Local API HTTP 服务 | **是** | 改为默认关闭（设置中显式开启，仅绑定 `127.0.0.1` 且强制 API Key 认证） | 安全审计 & 本地测试 |
| `Browserapp/preload.js` & `Browserapp/ui/ui-kernel.js` & `Browserapp/index.html` | `kernelDownload`, `'donut-wayfern'` 标签, `github-link`, 更新红绿灯 | 渲染进程与内核下载/原版 GitHub 交互 | **是** | 更新为多内核 Provider 管理面板与只读隐私检测 UI，移除无效伪造开关 | UI 冒烟测试 |
| `Browserapp/automation/isolation.js` (L586-619) | `systemBrowserExecutablePaths`, `isSystemBrowserExecutable` | 把系统 Chrome / Edge / Chromium 判定为禁止用作环境内核 | **是** | 保留 `systemBrowserDataRoots` 禁止冲突校验，重构可执行文件策略以区分“官方发行浏览器”与“默认用户目录禁止共用” | 隔离审计测试 |
| `Browserapp/automation/fingerprint.js` 及关联欺骗模块 | `buildFingerprint`, `applyFingerprintToTab`, `RequestHeaderRewriter`, `font-subsets`, `webrtc-fallback`, `css-font-local-gate` | 在 JS/CDP 层覆盖 Canvas/WebGL/Audio/硬件/UA-CH/字体/ClientRects | **是**（`_start` 与 CDP tab 挂载） | 按工程边界要求默认移除对抗性指纹篡改逻辑，转为只读诊断与标准浏览器设置（语言、窗口、权限、代理） | T23 诊断验证 |

### 3.2 启动脚本、构建、打包与 CI/CD 依赖

| 位置 | 关键内容 | 用途 | 处理方式 |
| --- | --- | --- | --- |
| `start-test.cmd` (L27-76) | 检测 `%OPENBROWSER_INSTALLED_KERNEL_ROOT%`、`%OPENBROWSER_KERNEL_ROOT%`、`%ProgramFiles%\OpenBrowser`、`%LOCALAPPDATA%\Programs\OpenBrowser` 并通过 `mklink /J` 联接进 `Browserapp\kernels\windows-x64` | Windows 开发启动自动引用已安装 OpenBrowser 的 Wayfern 内核 | **彻底删除**所有旧安装目录扫描、`OPENBROWSER_*KERNEL_ROOT` 联接与 `mklink /J` 逻辑（防 T02 污染） |
| `Browserapp/scripts/prepare-bundled-kernel.js` | 校验 `kernels/windows-x64` / `macos-arm64` / `macos-x64` 种子及 Wayfern CDP 字节标记 | 打包前校验内置内核 | 重构为校验打包产物不含任何 Wayfern/148 二进制，可选校验官方 CfT/Chromium 清单 |
| `Browserapp/scripts/package-portable.js` | `shouldShipIntegratedWayfern`, `shouldShipOpenBrowser148Kernel`, `assertKernelPackagePolicy`, NSIS `OpenBrowser-Windows-*-with-kernel-setup.exe` | 打包便携版与 Windows NSIS 安装包，强制内嵌 Wayfern | 移除所有 Wayfern / 148 打包分支与资源复制，构建不含定制内核的安装包并生成 SBOM |
| `Browserapp/scripts/kernel-track.mjs` | 请求 `https://donutbrowser.com/wayfern.json` 并读取 `kernels/meta/wayfern.json` | 跟踪 Wayfern 与官方 Chrome 版本漂移 | 移除 `wayfern` 数据源，保留并改造为 Chrome Stable / Chrome for Testing / Chromium 官方版本追踪 |
| `Browserapp/scripts/install-kernel-macx86.sh` | 从 `kernels/macos-x64` 安装 `openbrowser_148`、`libskit.dylib`、`ipc-stub.py` | macOS x64 安装脚本 | 删除 |
| `.github/workflows/build-installers.yml` | 拉取 Git LFS `windows-x64`/`macos-arm64`/`macos-x64` 并发布带 Wayfern 的安装包 | GitHub Releases 发布工作流 | 重构为 Env King 无定制内核构建流水线 + SBOM 生成 |
| `.github/workflows/kernel-track.yml` | 每日运行 `node scripts/kernel-track.mjs --ci` | 自动版本漂移监控 | 更新为仅追踪官方 Chromium / CfT / Chrome Stable 源 |

### 3.3 自动化测试与历史文档

| 类别 | 位置 | 说明 | 处理方式 |
| --- | --- | --- | --- |
| 定制内核专属测试 | `Browserapp/automation/wayfern-launch-selftest.js`, `kernel-cdp-ready-selftest.js`, `kernel-init-sync-selftest.js`, `kernel-init-contract-selftest.js`, `kernel-init-webrtc-contract-selftest.js`, `kernel-template-invariants-selftest.js` | 专门测试 Wayfern 条款参数、二进制补丁偏移、`init.json` 与 `wayfern_fonts` | 归档或移除，替换为标准内核（Chrome Stable / CfT / Chromium）Provider 与签名/完整性校验测试 |
| 混合型内核/隔离测试 | `Browserapp/automation/kernel-policy-selftest.js`, `kernel-integrity-selftest.js`, `isolation-fingerprint-selftest.js`, `browser-startup-diagnostic-selftest.js` | 部分断言验证真实隔离锁、路径穿越与目录完整性，部分断言耦合 Wayfern / 指纹欺骗 | 保留隔离、互斥锁、归档路径安全、崩溃诊断断言；拆分/替换 Wayfern 与指纹篡改断言 |
| 历史文档与说明 | `README.md`, `README_CN.md`, `README_EN.md`, `Browserapp/automation/README.md` | 说明原项目 Wayfern 与 OpenBrowser 148 架构及接口 | 保留原始版权声明与迁移历史说明，新增 Env King 架构、内核选型与迁移文档 |

---

## 4. 风险与隔离结论

1. **隐式内核回退风险**：`start-test.cmd` 的目录联接、`engine.js` 中的 `OPENBROWSER_KERNEL_ROOT` 环境变量、以及 `BrowserKernelManager.resolveInstalled()` 的全局搜索顺序，都会导致即使用户配置了 Chrome 路径，在特定场景下仍可能解析并启动本机遗留的 Wayfern 内核。
2. **数据兼容与安全基础良好**：原项目已实现基于 Node 内置 `node:sqlite` 的 `ProfileStoreSqlite`（含 WAL 模式与 JSON 迁移回滚）、基于 Electron `safeStorage` + AES-256-GCM 的 `credential-crypto.js`、基于进程命令行检验与原子锁文件（`O_CREAT | O_EXCL`）的 `isolation.js`、以及 Rust 核心 `openbrowser-core`（进程守护、SOCKS5/HTTP 代理转发、fail-closed 策略）。这些核心资产均可在 Env King 中直接复用并加固。
3. **默认安全策略缺口**：原版 `main.js` 默认启动 Local API 并开启向原版 GitHub 仓库轮询更新，且 `index.html` 缺乏显式 `<meta http-equiv="Content-Security-Policy">` 声明；这些将在 Phase 2 & Phase 4 中重点收敛。
