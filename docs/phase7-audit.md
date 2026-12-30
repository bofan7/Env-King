# Env King Phase 7 专项审计与修复清单

- **审计基线**：分支 `env-king-dev`，提交 `670b77c`，标签 `phase6-release`
- **上游参照**：标签 `upstream-v1.0.32-baseline`（`ad1a26c`）
- **开发边界**：仅使用独立临时目录、合成账号与合成数据；不触碰宿主用户真实 Chrome 数据或既有备份；不推远端。

---

## 一、P0 / P1 问题清单（修复前源码核实）

| 编号 | 级别 | 原始文件与行号 | 根因说明 | 修复前复现方式与现象 |
|---|---|---|---|---|
| **P0-1a** | P0 | [legacy-migration.js#L561-L568](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js#L561-L568) | 回滚前先 `fsp.rm(dstTrash)` 清空上一次完整恢复副本，再复制当前目录并删除；若首次删除中途发生 `EBUSY`，二次重试会用残缺目录覆盖完整备份，造成用户新增文件永久丢失 | 内存/临时目录模拟：首次删除部分失败后保留完整副本；二次重试回滚把首次完整副本覆盖为残缺目录，新增文件丢失且状态置为 `rolled_back` |
| **P0-1b** | P0 | [legacy-migration.js#L356-L385](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js#L356-L385) | `targetEngine.saveProfile()` 提交后才将 ID 写入 `manifest.migratedIds` 并写盘；在此窗口崩溃会留下无法被 `recoverIncompleteMigrations()` 识别的孤立数据库记录 | `saveProfile` 后、清单落盘前模拟中断：`migratedIds` 为空，`recoverIncompleteMigrations()` 回滚后数据库仍残留环境记录 |
| **P0-1c** | P0 | [legacy-migration.js#L479-L580](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js#L479-L580) | 回滚按 `manifest.migratedIds.includes(pid)` 删库，未核验 `migrationId`/`migratedFromId`/代次，ID 重用后可能误删新环境；`dirExists=false` 时 `blocked` 过滤忽略 `pathSafe=false` | 迁移后重建同 ID 非迁移环境，执行旧迁移回滚直接把新建环境从数据库删除 |
| **P0-1d** | P0 | [ui-diagnostics.js#L276-L289](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-diagnostics.js#L276-L289) | 点击「回滚」仅弹出 `toast()` 警告后直接调用 `window.ops.migrationRollback()`，未提供确认弹窗展示受影响环境、新增文件、暂存位置及取消按钮 | 静态/UI 断言：`btnRb` 事件中无 `confirmAction`/确认对话框门控 |
| **P0-2** | P0 | [legacy-migration.js#L119-L140](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js#L119-L140), [#L254-L260](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js#L254-L260), [#L336-L341](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js#L336-L341) | 对比 `upstream-v1.0.32-baseline` 源码确认原版默认存储为 `openbrowser-engine.json`、`openbrowser-data.db`、`browser-profiles-v2/`；现迁移器硬编码查找 `profiles-state.json`、`openbrowser.db`、`profiles/`，且 0 条有效环境也返回 `completed` | 按 `v1.0.32` 真实目录构造夹具：`detectLegacyOpenBrowserData` 识别 `jsonProfileCount=0`、`hasSqliteDb=false`，`migrateLegacyOpenBrowserData` 导入 0 个环境却返回 `phase: 'completed'` |
| **P0-3** | P0 | [engine.js#L2835-L2858](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L2835-L2858), [renderer.js#L5768](file:///c:/Users/32770/Desktop/Env_king/Browserapp/renderer.js#L5768), [ui-accounts.js#L132-L151](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-accounts.js#L132-L151) | 编辑器「清除缓存及 Cookie」走旧方法 `clearProfileCacheAndCookies()`：未加状态锁与文件锁、漏删 `Cookies-wal`/`Cookies-shm`/`OpenBrowserCache`、吞掉全部 `rm`/`persist` 错误并恒返回 `{ success: true }`、不重置 `loginStatus` | 全部删除失败 + `persist()` 失败时仍返回 `{ success: true }` 且 `loginStatus` 保持 `logged_in`；`Cookies-wal` 未尝试清理 |
| **P0-4** | P0 | [engine.js#L5311-L5337](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L5311-L5337), [isolation.js#L539-L541](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/isolation.js#L539-L541), [permission-audit.js#L498-L505](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js#L498-L505) | 启动失败恢复分支出现 `killProcessTree(helperPid, { force: true })`（缺失 `expectedExecutables`/`profileRoot`/`creationTimeMs`）并兜底 `process.kill(numericPid, 'SIGKILL')` / `process.kill(helperPid, 'SIGKILL')`；诊断浏览器未确认退出时仍继续 `releaseProfileLock` 与删目录 | 源码与进程清理调用审计：存在未走 `processIdentity` 校验的强杀路径；`cleanupError` 存在时锁仍被释放 |
| **P1-1** | P1 | [account-manager.js#L42](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/account-manager.js#L42), [engine.js#L2258-L2271](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L2258-L2271), [#L2165-L2480](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L2165-L2480), [#L2877-L2893](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L2877-L2893) | `running` 持有启动期快照；运行中通过 `saveProfile` / `syncProfiles` / `batchPatchProfiles` / `setProfileLoginStatus` 把 `accountAlias` 从 `X` 改为未占用 `Y` 可成功保存，导致快照仍占用 `X` 而新绑定 `Y` 不互斥 | 并发互斥测试：A 以 `X` 运行期间改绑 `Y` 未被拒绝，随后 B 以 `Y` 启动成功逃逸互斥 |
| **P1-2a** | P1 | [storage-isolation.js#L48](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/storage-isolation.js#L48), [isolation.js#L819-L866](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/isolation.js#L819-L866) | `auditIsolation(allProfiles, profileDataRoot)` 签名不匹配：`allProfiles` 不含 `root` 字段，且 `issues` 仅按 `critical` 判失败 | 传入 2 个环境实际返回 `distinctRoots: 0`、`issues.length: 2` 且 `ok: true` |
| **P1-2b** | P1 | [permission-audit.js#L206](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js#L206), [#L222-L235](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/permission-audit.js#L222-L235) | `lockOk = !alive \|\| status === '正常'` 导致锁损坏（`alive=false, status='隔离异常'`）仍判「正常」；DNS 解析失败或外部 IP 探测失败仍判「正常」或「信息可见」 | 锁文件损坏或 DNS 失败条件下面板条目状态仍为 `正常` |
| **P1-2c** | P1 | [network-diagnostics.js#L77-L95](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/network-diagnostics.js#L77-L95), [#L114-L155](file:///c:/Users/32770/Desktop/Env_king/Browserapp/diagnostics/network-diagnostics.js#L114-L155) | 关闭外部检测时仍主动 TCP 连接配置的代理；未流式限制响应体大小、未限制重定向、未用 `net.isIP` 校验 IP；失败时把含 query 参数的原始 URL 写入 `source` | 关闭 `allowExternalCheck` 仍触发本地桩代理端口连接；错误 HTML 文本被写入 `ip`；失败 `source` 泄露 query 参数 |
| **P1-3** | P1 | [log-sanitizer.js#L41](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/log-sanitizer.js#L41), [main.js#L2029](file:///c:/Users/32770/Desktop/Env_king/Browserapp/main.js#L2029), [engine.js#L5677-L5696](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L5677-L5696) | `SENSITIVE_QUERY_KEY` 未涵盖 `state`、`nonce`、`code_challenge`、`code_verifier` 等 OAuth 参数；`main.js` 允许透传 `allowInsecureHttp`；`restoreSession` 与高级模式一次性启动 URL 行为需核验 | `sanitizeUrlForLog('https://idp.example/auth?state=abc123456&nonce=xyz789012')` 保留了 `state`/`nonce` 明文 |
| **P1-4** | P1 | [profile-sanitizer.js#L53](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine/profile-sanitizer.js#L53), [browser-kernel.js#L570-L578](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/browser-kernel.js#L570-L578), [engine.js#L2663-L2700](file:///c:/Users/32770/Desktop/Env_king/Browserapp/engine.js#L2663-L2700), [ui-diagnostics.js#L86-L97](file:///c:/Users/32770/Desktop/Env_king/Browserapp/ui/ui-diagnostics.js#L86-L97) | 新环境省略 `browserEngineId` 时被强置为 `chrome-stable`，导致全局默认设成 CfT 后新建环境仍选 Chrome Stable；`browser-kernel.js` 把本地计算的 `sha256` 当成 `expectedSha256` 传入；`engine.js` 自定义路径校验未透传 `expectedSha256`；UI 「选择路径」未传入对应 `providerId` | 默认设为 CfT 后新建并选择内核返回 `chrome-stable`；本地 `sha256` 与 `expectedSha256` 未严格区分 |
| **P1-5** | P1 | [package-portable.js#L71-L146](file:///c:/Users/32770/Desktop/Env_king/Browserapp/scripts/package-portable.js#L71-L146) | `Browserapp/patch_shortcuts.ps1`、`patch_shortcuts_ui.ps1` 等开发补丁脚本与测试夹具未从便携打包排除列表完全剔除 | 打包审计检查 `Browserapp/*.ps1` 可能被带入便携包 `resources/app` |

---

## 二、修复前专项回归复现结果（Pre-fix Evidence）

在任何业务代码修改之前，先行运行 3 套 Phase 7 专项回归测试并记录失败输出：

1. `Browserapp/automation/phase7-migration-rollback-selftest.js` (`EXIT=1`)：
   - 失败输出：`AssertionError [ERR_ASSERTION]: Retry rollback must preserve complete backup from prior attempt`（`actual: null`, `expected: 'important-post-migration-note-v1'`）。
2. `Browserapp/automation/phase7-site-data-lifecycle-selftest.js` (`EXIT=1`)：
   - 失败输出：`AssertionError [ERR_ASSERTION]: clearProfileCacheAndCookies must not return success=true when Cookies-wal deletion fails: {"success":true,"id":"p7-clear-01"}`。
3. `Browserapp/automation/phase7-account-diagnostics-oauth-kernel-selftest.js` (`EXIT=1`)：
   - 失败输出：`AssertionError [ERR_ASSERTION]: Missing expected rejection.`（运行中改绑 `accountAlias` 未被拒绝）。

---

## 三、修复后逐项验证与剩余未覆盖边界

- 修复后复测全量 **31 / 31** 套件通过（见 [phase7-final-report.md](file:///c:/Users/32770/Desktop/Env_king/docs/phase7-final-report.md) 与 [phase7-test-results.json](file:///c:/Users/32770/Desktop/Env_king/reports/phase7-test-results.json)），`totalDep0137Warnings: 0`。
- **尚未覆盖的真机边界**：宿主机仅预装官方 `Google Chrome Stable 159.0.8154.113`，`Chrome for Testing` 与独立 `Chromium` 二进制未预装于宿主机，未执行真机进程启动验收；宿主机无 `makensis`（无 NSIS `.exe` 安装器包装，交付便携包）与 MSVC `link.exe`（Rust `openbrowser-core` 未在本地编译，运行时零依赖）。
