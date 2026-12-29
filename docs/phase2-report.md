# Env King Phase 2 工程实施与验收报告 (`docs/phase2-report.md`)

> 开发分支：`env-king-dev`（Phase 1 基线：`phase1-baseline` / `c137669`；上游基线：`upstream-v1.0.32-baseline` / `ad1a26c`）  
> 测试主机：Windows x64，18 CPU cores，31.5 GB RAM，Google Chrome Stable `159.0.8154.113`，Electron `43.1.1`

---

## 一、Phase 2 核心任务完成总览

| # | 任务项 | 状态 | 关键交付与结果 |
|---|---|---|---|
| 1 | 保存 Phase 1 Git 基线 | ✅ 完成 | 提交 `c137669` 并打标签 `phase1-baseline`，保留 `upstream-v1.0.32-baseline` |
| 2 | 修复进程归属验证降级 | ✅ 完成 | 主进程停止及强杀均强制 `requireCreationTime: true` & `requireUserDataDir: true`；Helper 进程在同 Win32 句柄上原子校验 Exe+CreationTime+profileRoot |
| 3 | 修复 T13 空对照问题 | ✅ 完成 | `selftest:phase1` 启动独立非托管临时 Chrome 对照实例并全程确认其存活（`controlPid` 验真） |
| 4 | 定位并修复退出超时与残留 | ✅ 完成 | 修复 `WinInspect` 只向可见主窗口发 `WM_CLOSE` + `--kill-verified-batch` 消除子进程风暴；Scenario E 退出耗时由 **28–37s** 降至 **3.98s (`quitBrowserStopMs`) / 4.87s (`exitDurationMs`)**，**3/3 轮零强制强杀、零残留** |
| 5 | 彻底移除第三方定制内核 | ✅ 完成 | `git rm` 移除 `Browserapp/kernels/` 下 5,237 条 LFS 存根、移除 `install-kernel-macx86.sh` / `wayfern-launch-selftest.js`，清理 `.gitattributes`、`prepare-bundled-kernel.js`、`package-portable.js`、`kernel-track.mjs`、`.github/workflows/build-installers.yml` |
| 6 | 审计管理器实际网络行为 | ✅ 完成 | 修复 `engine.js` 直连启动不再自动调用 `lookupDirectCountry()`；输出 [network-audit.md](file:///c:/Users/32770/Desktop/Env_king/docs/network-audit.md)；T19b 扩展至冷启动+建改启停全周期 `outbound=0, listeningPorts=0` |
| 7 | 清理旧指纹伪造 UI 与控件 | ✅ 完成 | 清理 `index.html`、`ui/ui-kernel.js`、`environment-audit.js`、`renderer.js` 中旧版内核下载/回退及硬件指纹伪造控件，真实展示 `Google Chrome` 与内核校验状态 |
| 8 | 启动性能优化 | ✅ 完成 | `binary-verification.js` 对完全相同的 `(realPath, size, mtimeMs)` 在 300s 内安全复用验签/哈希缓存（每次仍强制 `lstat`/`realpath` 防篡改）；单实例启动由 **8.11s** 降至 **1.61s**，双实例降至 **4.71s** |
| 9 | `WinInspect` 供应链保护 | ✅ 完成 | [build-win-inspect.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/scripts/build-win-inspect.js) 从源码编译并生成 [win-inspect-manifest.json](file:///c:/Users/32770/Desktop/Env_king/Browserapp/native/win-inspect-manifest.json)；运行前强制核验源码与 EXE SHA-256；T25 验证篡改与缺失均 fail-closed |
| 10 | 修复现有回归测试 | ✅ 区分处理 | 修复 `sqlite-store-selftest.js` WAL 句柄未关闭 `EPERM`（全部通过）；`credential-encryption-selftest.js` 功能 1–83 全部通过，保留 `#84 < 500ms` 阈值不放宽（空载中位 `142ms` 通过；重顺序负载下受主机调度影响中位 `1361ms` 未通过，详见第 4 节） |
| 11 | 无第三方内核构建与 SBOM | ✅ 完成 | 生成 `dist/EnvKing-Windows-x86_64-standard`（710 文件，0 Wayfern/148 资产，冒烟冷启 `interactive=true, exitCode=0`）及 CycloneDX 1.5 [sbom.json](file:///c:/Users/32770/Desktop/Env_king/docs/sbom.json)（34 组件） |
| 12 | 控制范围 & 交付文档 | ✅ 完成 | 未进行 React 重写/FastAPI/云同步等越界开发；交付完整报告与原始 JSON |

---

## 二、退出稳定性与性能对比（Phase 1 vs Phase 2，3 轮 A–E 中位数）

原始数据见 [phase2-perf-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase2-perf-results.json)。

| 场景 | 指标 | Phase 1 报告基线 | Phase 2 实测中位数 | 变化与结论 |
|---|---|---|---|---|
| **A. 原生 Chrome 单开** | 冷启动 / 热启动 | 3.66s | **2.18s / 1.13s** | 9 进程，Private **276.9 MB** |
| **B. 原生 Chrome 双开** | 并发启动 | 4.40s | **4.27s** | 23 进程，Private **685.4 MB** |
| **C. Electron 空闲** | `appReady` / `uiInteractive` / 退出 | 4.53s (交互) / 16.21s (退出) | **0.57s / 3.51s / 0.54s** | 退出提速 **30x**，3/3 轮 `residual=0` |
| **D. Electron + 1 Chrome** | 浏览器启动 / `quitBrowserStopMs` / 总退出 | 8.11s / 12.23s / 16.73s | **1.61s / 1.23s / 2.17s** | 启动提速 **5.0x**，退出提速 **7.7x**，800ms/3s/10s 残留全 **0** |
| **E. Electron + 2 Chrome** | 浏览器启动 / `quitBrowserStopMs` / 总退出 | 7.00s / 28.01s / 37.11s (`force=3/3`) | **4.71s / 3.98s / 4.87s (`force=0/3`)** | 启动接近原生（+0.44s），退出提速 **7.6x**，`forceTriggered=false`，800ms/3s/10s 残留全 **0** |

> 内存定义：`privateMb` 采用 `Win32_Process.PrivatePageCount`（非共享私有提交）；`workingSetMb` 采用 `Win32_Process.WorkingSetSize`（含 Chrome 多进程共享 DLL 页）。采样通过独立 Node 统计，已剔除 WinInspect 自身进程开销。

---

## 三、自动化测试实测结果

原始汇总见 [phase2-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase2-test-results.json)。

| 测试套件 | 结果 | 说明与证据等级 |
|---|---|---|
| `prepare:bundled-kernel` | ✅ PASS (206ms) | 校验仓库无 `kernels/` / `bundled-kernels/` 且 `WinInspect` SHA-256 一致 |
| `selftest:phase1` (T01–T25) | ✅ PASS (97.1s) | 真实 Chrome 同源隔离、T13 独立对照 Chrome 存活、T19b 全周期零外连、T25 WinInspect 篡改与元数据缺失均 fail-closed |
| `phase1-gui-e2e.js` | ✅ PASS (30.6s) | 真实 Electron GUI 新建/编辑/双开/单停/退出重启持久化 + 5 张截图 |
| `selftest:kernel` | ✅ PASS (2.9s) | Phase 2 标准内核 Provider 契约、Wayfern 拒绝与历史策略迁移 |
| `selftest:kerneltrack` | ✅ PASS (31.6s) | 28/28 通过（官方 CfT & ChromiumDash 跟踪与 LFS 指针拒收） |
| `selftest:sqlitestore` | ✅ PASS (10.9s) | 5/5 场景全通过（已显式关闭 WAL 句柄，无 Windows EPERM） |
| `selftest` / `shellguard` / `apikey` / `isolationasync` / `emptylock` | ✅ ALL PASS | 5 项安全与锁隔离套件全部退出码 0 |
| `selftest:credentials` | ⚠️ 功能 83/83 PASS；#84 随主机负载波动 | 优化 `deriveObe2Key` 缓冲区复用后，空载运行 `rounds=[142, 102, 387]ms median=142ms` 通过；在 12 套件连续顺序高负载下运行报 `rounds=[3495, 667, 1361]ms median=1361ms`。按规范未放宽 `< 500ms` 阈值。 |

---

## 四、已知局限与未验证项

1. **Rust 核心未在本地编译**：当前 Windows 宿主未安装 MSVC `link.exe`，`crates/openbrowser-core` 未在本地产出可执行文件（`rustHelperCount = 0`）；完整跨平台发布（含 Linux/macOS 包与 NSIS `.exe` 安装器）需在 GitHub Actions CI runner 验证。
2. **第三方扩展（Chrome Stable 限制）**：Chrome 137+ 正式品牌版限制部分命令行扩展加载能力，需测试扩展的场景应使用 `Chrome for Testing` 或 `Chromium`。
3. **仅含已实测路径**：Mac / Linux 平台脚本清理为静态与 CI 工作流适配，尚未在真实 macOS / Ubuntu 机器执行运行验收。
