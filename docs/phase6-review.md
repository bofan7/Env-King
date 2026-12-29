# Env King Phase 6 安全加固与发布前验收报告

- **当前分支**：`env-king-dev`
- **基准对照**：Phase 5 基线 `fe31a10`（标签 `phase5-release`，保留未改）
- **运行与测试环境**：Windows 11 x64（18 核 / 31.5 GB RAM），Node.js `v24.22.1`，Electron `43.1.1`，Google Chrome Stable `159.0.8154.113`
- **全量自动化验证**：**27 / 27 套件全部通过（`failedSuites: 0`，`totalDep0137Warnings: 0`）**，原始结果见 [phase6-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase6-test-results.json)
- **性能基准验证**：3 轮 A–E 全景基准见 [phase6-perf-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase6-perf-results.json)

---

## 一、Phase 6 审计问题逐项核实与修复结论

| 编号 | 审计指出的问题 | 独立源码核实结果 | Phase 6 实施修复与源码位置 | 专项回归套件 |
|---|---|---|---|---|
| **P0-1** | `openOAuthUrlInProfile()` 通过 `this.start({ ...profile, startUrl: validated.url })` 启动，导致一次性授权 URL 覆盖持久化配置、被 2000 字符截断并进入 SQLite 与备份 | ✅ 问题完全成立 | 重构为 `transientStartUrl` 一次性内存启动参数（`start`/`_start` 传递），禁止修改 `startUrl` / `platform.startUrl` / `advanced.startUrls` / SQLite / 备份；默认外部链接仅允许 `https:`（仅回环测试允许 `http:`），支持 >2000 字符链接，启动失败亦脱敏且不留存 ([engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js), [account-manager.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/account-manager.js)) | `selftest:oauth-persistence` |
| **P0-2** | 旧版迁移回滚直接依据 manifest 内目录执行 `rm(..., { recursive: true, force: true })` 并 `.catch(() => {})` 吞错、强制置 `rolledBack=true`，且最后才写 manifest | ✅ 问题完全成立 | 重构为分阶段可恢复事务清单 (`prepared`/`copying`/`committing`/`completed`/`rolling_back`/`rolled_back`/`failed`/`partial`)；`migrationId` 严格正则校验并限定在受管目录内；首次修改前即落盘清单；回滚前强制从受信任 `profileDataRoot + assertProfileId` 重新推导目录、验证 `.envking-migration.json` 归属标记及非符号链接/junction 边界；采用可恢复 `migration-trash` 暂存目录而非盲删；任何失败均抛出真实错误且绝不伪造 `rolledBack=true`；新增 `previewRollbackLegacyMigration` 与 `recoverIncompleteMigrations` ([legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js)) | `selftest:migration-safety`, `selftest:migration-recovery` |
| **P0-3** | 外部 IP 使用管理器 `global.fetch`，不能代表隔离浏览器代理出口；无头诊断关闭 GPU 使 WebGL/屏幕不等于可见窗口结果 | ✅ 问题完全成立 | 建立显式证据模型（`target`/`source`/`sourceKind`/`executionEnvironment`/`headless`/`visibleWindow`/`usesExternalNetwork`/`trustScope`/`limitations`），明确标注 `manager-process` 与 `headless-temp-browser` 边界，外部 IP 强制 HTTPS（回环除外）与 16KB 响应上限 ([network-diagnostics.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/network-diagnostics.js), [permission-audit.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js), [diagnostics-limitations.md](file:///c:/Users/32770/Desktop/Env_king/docs/diagnostics-limitations.md)) | `selftest:diagnostic-accuracy` |
| **P0-4** | `runRealProfileDiagnosticCapture()` 绕过 `BrowserEngine` 与 `BrowserProvider` 直接 `spawn`，未检查 `starting`/`stopping`/`deleting`/并发诊断状态 | ✅ 问题完全成立 | 统一接入 `engine.runProfileDiagnostics()`，维护 `this.diagnosing` 并发互斥集合并校验 `running`/`starting`/`stopping`/`deleting`；默认在独立临时子目录运行以零污染真实工作区目录，非临时目录模式强制获取 `acquireProfileLock` 排他锁；通过 `BrowserProvider.launch/stop` 启停并显式抛出清理失败误差 ([engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js), [permission-audit.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js), [browser-provider.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-provider.js)) | `selftest:diagnostic-lifecycle` |
| **P1-1** | `clearProfileSiteData()` 忽略 `fsp.rm` 失败并直接把 `loginStatus` 置为 `'logged_out'` | ✅ 问题完全成立 | 加状态锁与 `acquireProfileLock` 排他文件锁，覆盖 `Cookies-wal`/`-shm`/`-journal` 全伴随文件并验证删除结果；任何失败返回真实 `failedTargets` 与 `partial`/`failed` 状态；本地清理成功后仅置 `userConfirmedLoginStatus='unknown'`、`serverSessionVerification='unknown'` ([engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js), [ui-accounts.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-accounts.js)) | `selftest:site-data-cleanup` |
| **P1-2** | 账号互斥在异步 `start()` 前未做同步原子占位，且运行中修改 `accountAlias` 或一方关闭开关存在绕过风险 | ✅ 问题完全成立 | 在 `start()` 首个 `await` 之前同步登记 `_activeAccountReservations`，同时覆盖 `running`/`starting`/`stopping`/`reserved` 状态；任一方开启保护均生效，运行期间 `saveProfile` 改绑同账号亦被拒绝 ([engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js), [account-manager.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/account-manager.js)) | `selftest:account-concurrency` |
| **P1-3** | 旧版迁移直接复制整份 `Default/Preferences` | ✅ 问题完全成立 | 改为严格字段白名单 (`profile.name`, `bookmark_bar.show_on_all_tabs`, `intl.accept_languages`) 及过滤 `javascript:` 的书签清理，彻底忽略旧扩展、权限、会话与 Wayfern 配置 ([legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js)) | `selftest:migration-safety` |
| **P1-4** | 测试日志存在 `DEP0137` / `Closing file descriptor on garbage collection` | ✅ 问题完全成立（定位为 Windows 目录句柄未 `finally.close()`） | 定位为 [state-storage.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/state-storage.js) 与 [proxy-store.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/proxy-store.js) 中目录 `directoryHandle.sync()` 在 Windows 抛异常导致未 `close()`；改为 `try/finally` 安全关闭并跳过 Windows 目录 `fsync`。全量 27 套测试现为 **`totalDep0137Warnings: 0`** | `selftest:resource-cleanup` |
| **P1-5** | 缺少仓库内置的可复现汇总测试脚本，便携版未跑真实 Chrome 启停 E2E | ✅ 已补全 | 新增仓库追踪的汇总脚本 [run-phase6-tests.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/scripts/run-phase6-tests.js)（`npm run selftest:phase6`）与真实编译后便携版 `EnvKing.exe` 启停真 Chrome 的 [phase6-portable-e2e-selftest.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/phase6-portable-e2e-selftest.js) | `selftest:portable-e2e` |

---

## 二、全量 27 套件实测汇总（最终编辑与便携重构之后）

详见 [phase6-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase6-test-results.json)：

- **总套件数**：`27`
- **通过**：**`27 / 27`**（`failedSuites: 0`）
- **文件句柄警告 (`DEP0137`)**：**`0`**（27/27 全部 `dep0137=0`）
- **便携构建目录审计**：`EnvKing-Windows-x86_64-standard`（`fileCount: 718`，`exeExists: true`，`badHits: []`）
- **真实便携端端到端实测 (`selftest:portable-e2e`)**：`runtime/EnvKing.exe` 实启界面并切换核心视图、新建并编辑环境、从便携端拉起官方 `chrome.exe` 访问独立 `127.0.0.1` 靶场、停止环境后 Chrome 零残留、关闭 `EnvKing.exe` 后管理器零残留（`15,884 ms` PASS）。

---

## 三、Phase 6 性能基准数据（3 轮中位数）

详见 [phase6-perf-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase6-perf-results.json)：

| 场景 | 启动耗时 | 退出耗时 | 进程数 | Private Commit (MB) | Working Set (MB) | 退出后 800ms / 3s / 10s 残留 |
|---|---:|---:|---:|---:|---:|---|
| **A. 原生 Chrome 单开** | 冷 887 ms / 热 979 ms | — | 8 | 258.7 MB | 510.4 MB | 0 |
| **B. 原生 Chrome 双开** | 并发 4,835 ms | — | 25 | 664.6 MB | 1304.3 MB | 0 |
| **C. Env King 空闲** | Ready 640 ms / Show 4,046 ms / UI 4,169 ms | 697 ms | 4 | 331.3 MB | 495.9 MB | **0**（3/3 轮为 0） |
| **D. Env King + 1 Chrome** | 1,766 ms | 1,708 ms (`stop=1,197ms`) | 14 (4+10) | 637.0 MB | 1098.8 MB | **0 / 0 / 0** (`force=false`) |
| **E. Env King + 2 Chrome** | 1,975 ms | 2,154 ms (`stop=1,468ms`) | 24 (4+20) | 968.2 MB | 1711.1 MB | **0 / 0 / 0** (`force=false`) |

---

## 四、供应链、工作区卫生与未覆盖边界说明

1. **Git 未追踪文件说明**：`Browserapp/automation/session-inventory-selftest.js` 与 `Browserapp/automation/window-actions-selftest.js` 系二次开发介入前宿主机工作区已存在的独立 `node:test` 草稿测试文件，本阶段保持原样未篡改、未纳入发布提交，亦不参与生产运行时打包。
2. **标准内核真机覆盖**：宿主机预装并真机实测了官方 `Google Chrome Stable 159.0.8154.113`；`Chrome for Testing` 与独立 `Chromium` 二进制未预装于宿主机，相关验证基于 Provider 接口契约、静态/篡改/缺失测试。
3. **打包包装器与可选原生组件**：宿主机无 `makensis`，产出免安装便携版 `Browserapp/dist/EnvKing-Windows-x86_64-standard`（`runtime/EnvKing.exe` + `START.cmd`）；无 MSVC `link.exe`，以纯 Node.js + `WinInspect`（源码编译 + SHA-256 校验，[sbom.json](file:///c:/Users/32770/Desktop/Env_king/docs/sbom.json)）安全运行。
