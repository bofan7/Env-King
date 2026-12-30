# Env King Phase 7 专项修复与发布前最终验收报告

- **当前分支**：`env-king-dev`
- **基准对照**：Phase 6 基线 `670b77c`（标签 `phase6-release`），上游对照 `upstream-v1.0.32-baseline`（`ad1a26c`）
- **测试环境**：Windows 11 x64（18 核 / 31.5 GB RAM），Node.js `v24.22.1`，Electron `43.1.1`，Google Chrome Stable `159.0.8154.113`
- **全量自动化验收**：**`31 / 31` 套件全部通过**（`failedSuites: 0`，`totalDep0137Warnings: 0`），原始结果见 [phase7-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase7-test-results.json)
- **性能基准验证**：3 轮 A–E 全景基准见 [phase7-perf-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase7-perf-results.json)

---

## 一、Phase 7 审计问题闭环摘要

详细修复前文件行号、根因与复现输出见 [phase7-audit.md](file:///c:/Users/32770/Desktop/Env_king/docs/phase7-audit.md)：

1. **P0-1 迁移与回滚事务安全**
   - [legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js)：回滚不再预先清空已存在的 `migration-trash` 完整备份；同盘优先采用原子目录重命名，跨盘或复制暂存模式先完整复制并逐文件校验字节大小后才移交暂存记录并删除原目录；在 `saveProfile()` 提交前持久化 `dbIntent` 与 `reservedProfileIds`；工作区记录写入 `migrationId` 与 `migrationGeneration`，回滚前核验归属以防止 ID 重用误删新建环境；任何 `pathSafe=false` 或运行/启动/停止/诊断/删除中工作区直接拒绝回滚。
   - [ui-diagnostics.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-diagnostics.js)：回滚按钮先拉取 `migrationPreviewRollback`，通过模态确认窗展示受影响工作区、新增文件数、暂存恢复目录与风险提示，确认后方可执行回滚，取消不产生任何变更。
2. **P0-2 真实上游 `v1.0.32` 存储兼容**
   - [legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js)：支持上游 `openbrowser-data.db`（只读临时快照重放 `-wal`/`-shm` 索引表，绝不修改源数据库亦不解密/复制原密码与 Cookie）、`openbrowser-engine.json` 及 `browser-profiles-v2` 目录；对不可识别格式或 0 条有效环境明确报错，禁止标记成功。
3. **P0-3 统一站点数据清除入口**
   - [engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js)、[renderer.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/renderer.js)、[ui-accounts.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-accounts.js)：编辑器旧入口 `clearProfileCacheAndCookies()` 统一收口到加锁校验核心 `clearProfileSiteData(id, 'cache+cookies')`，保留缓存+Cookie 作用域（不误删 LocalStorage/IndexedDB），覆盖 `Cookies-wal`/`-shm`/`-journal` 并核验删除与持久化结果；账号中心「清Cookie/存储」合并为 `cookies+storage` 原子范围。任何磁盘删除失败或 `persist()` 失败均直接报错或返回 `partial`/`failed`，绝不伪造 `success=true`。
4. **P0-4 进程生命周期与关闭校验统一**
   - [engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js)、[isolation.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/isolation.js)、[permission-audit.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js)：清理了 `_start()` 失败恢复路径中的裸 `process.kill(..., 'SIGKILL')` 与无校验 `killProcessTree(helperPid, { force: true })`，统一使用带 `expectedExecutables`、`profileRoot`、`creationTimeMs` 校验的关闭/辅助进程回收链；诊断浏览器未确认退出时保留工作区互斥锁与诊断目录，绝不提前释放。
5. **P1 账号绑定互斥、隐私诊断真实性、OAuth 脱敏与多内核默认设置**
   - [account-manager.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/account-manager.js) & [engine.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js)：新增 `assertAccountBindingMutable()`，禁止在 `running`/`starting`/`stopping`/预留状态期间通过 `saveProfile`、`syncProfiles`、`batchPatchProfiles`、`setProfileLoginStatus` 修改账号绑定字段。
   - [storage-isolation.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/storage-isolation.js)、[isolation.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/isolation.js)、[permission-audit.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js)、[network-diagnostics.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/network-diagnostics.js)：修复 `auditIsolation` 路径推导与计数校验，禁止锁损坏/DNS 失败/零目录报告「正常」；离线诊断不主动 TCP 连接代理；外部 IP 检测实施 16KB 流式上限、`redirect: 'error'`、`net.isIP()` 校验及错误来源去参数脱敏；修复诊断视图优先读取引擎列表而非演示缓存。
   - [log-sanitizer.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/log-sanitizer.js) & [main.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/main.js)：`SENSITIVE_QUERY_KEY` 补全 `state`/`nonce`/`code_challenge`/`code_verifier` 等参数，生产 IPC `profiles:open-oauth` 强制 `allowInsecureHttp: false`，修复高级+恢复会话模式下一次性 OAuth URL 打开路径。
   - [profile-sanitizer.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/profile-sanitizer.js)、[browser-kernel.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/browser-kernel.js)、[ui-diagnostics.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-diagnostics.js)、[preload.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/preload.js)、[package-portable.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/scripts/package-portable.js)：未指定 `browserEngineId` 的新建环境保持 `null` 以继承全局默认内核；严格区分本地 `sha256` 与 `trustedExpectedSha256`；UI「选择路径」透传 `providerId`；排除 `*.ps1` 开发补丁脚本进入便携包。

---

## 二、全量 31 套件实测与供应链审计（最终构建之后）

详见 [phase7-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase7-test-results.json) 与 [sbom.json](file:///c:/Users/32770/Desktop/Env_king/docs/sbom.json)：

- **自动化套件总计**：`31 / 31 PASS`（`failedSuites: 0`，含保留的全部 27 套 Phase 1–6 测试与新增 4 套 Phase 7 专项回归 / 真实 Electron GUI 验收套件）
- **`DEP0137` 文件句柄警告**：`0`（31 个套件全部为 `dep0137=0`）
- **便携包全量一致校验（`EnvKing-Windows-x86_64-standard`）**：
  - 总文件数：`713`（含运行壳），应用核心文件 `633` 项与工作区 `Browserapp/` SHA-256 **零差异（`parityMismatches: []`）**
  - 违禁内核与开发脚本检查：`badHits: []`（零 Wayfern / OpenBrowser-148 / `*.ps1` 文件）
  - 全部 8 个随包原生 `.exe` 文件与 [sbom.json](file:///c:/Users/32770/Desktop/Env_king/docs/sbom.json) 中登记的 SHA-256 **8/8 匹配**（`envking-win-inspect.exe` + 7 个 `native-*.exe`）
- **真实 GUI 验收 (`selftest:phase7-gui` & `phase1-gui-e2e` & `selftest:portable-e2e`)**：均在本次最终代码下实测通过，零残留 Electron / Chrome 进程。

---

## 三、Phase 7 性能基准（3 轮中位数）

详见 [phase7-perf-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase7-perf-results.json)（Chrome `159.0.8154.113` / Electron `43.1.1`）：

| 场景 | 启动耗时 | 退出耗时 | 进程数 | Private Commit (MB) | Working Set (MB) | 退出后 800ms / 3s / 10s 残留 |
|---|---:|---:|---:|---:|---:|---|
| **A. 原生 Chrome 单开** | 冷 1,942 ms / 热 1,900 ms | — | 10 | 295.7 MB | 589.3 MB | 0 |
| **B. 原生 Chrome 双开** | 并发 4,328 ms | — | 32 | 784.5 MB | 1569.6 MB | 0 |
| **C. Env King 空闲** | Ready 779 ms / Show 3,691 ms / UI 3,803 ms | 921 ms | 4 | 332.6 MB | 497.4 MB | **0**（3/3 轮） |
| **D. Env King + 1 Chrome** | 1,422 ms | 5,137 ms (`stop=4,154ms`) | 14 (4+10) | 630.9 MB | 1089.9 MB | **0 / 0 / 0** (`force=false`) |
| **E. Env King + 2 Chrome** | 4,921 ms | 4,325 ms (`stop=3,347ms`) | 24 (4+20) | 954.3 MB | 1696.4 MB | **0 / 0 / 0** (`force=false`) |

---

## 四、已知环境限制（诚实声明）

1. 宿主机未安装 `Chrome for Testing` 与独立 `Chromium` 二进制文件，两者的真实进程级兼容尚未在本机实机验收（UI 与文档已明确标注，未伪造通过）。
2. 宿主机未安装 NSIS (`makensis`) 与 MSVC (`link.exe`)，因此当前交付产物为 Windows x64 免安装便携包（`runtime/EnvKing.exe` + `START.cmd`）与 C# 源码编译并经 SHA-256 校验的原生组件。
