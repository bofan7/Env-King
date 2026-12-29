# Env King 旧版 OpenBrowser 数据迁移与回滚指南

本文档说明如何从上游/旧版 `OpenBrowser`（如 `%APPDATA%\openbrowser`）安全迁移至 **Env King**，以及 Phase 6 增强后的分阶段可恢复迁移与回滚机制。

---

## 一、核心安全原则

1. **绝不修改或删除旧版原始目录**：扫描与读取全程只读；绝不删除旧版 `%APPDATA%\openbrowser`、旧版内核目录或浏览器用户数据。
2. **剔除受禁第三方内核路径**：自动清除旧配置中的 Wayfern、`openbrowser-148` 或未校验可执行文件路径，重设为 `chrome-stable` + `standard` 安全模式，并写入迁移警告。
3. **禁止跨版本目录降级**：检查 `Last Version` / `Default/Preferences` 记录的源浏览器主版本；当 `sourceMajor > targetBrowserMajor` 时拒绝复制底层目录，仅迁移安全元数据。
4. **字段白名单复制（禁止整份 `Preferences` 与凭据）**：
   - **仅迁移**：工作区名称、分组、标签、备注、普通 `http`/`https` 启动网址（剔除疑似含 `access_token=`/`code=`/`client_secret=` 敏感 URL）、过滤掉 `javascript:` 等非 HTTP(S) 协议的 `Default/Bookmarks`，以及 `Default/Preferences` 中的最小白名单字段（`profile.name`、`bookmark_bar.show_on_all_tabs`、`intl.accept_languages`）。
   - **绝不迁移**：`Cookies`、`Login Data`、Chrome 扩展配置 (`extensions`)、网站权限 (`content_settings`)、`signin` 配置、私钥/令牌、旧版内核设置；迁移后环境 `loginStatus` 一律为 `unknown`。
5. **分阶段事务清单与安全回滚**：
   - 迁移清单在首次写入目标库或目标目录之前先以 `phase: 'prepared'` 持久化于 `{userData}/migrations/{migrationId}.json`（严格匹配 `^mig-[a-z0-9]{4,16}-[a-f0-9]{6,16}$`，禁止路径穿越）。
   - 完整生命周期阶段：`prepared` → `copying` → `committing` → `completed` → `rolling_back` → `rolled_back`（出错/部分失败时置 `failed` / `partial`，**绝不在存在失败项时伪造 `rolledBack=true`**）。
   - 回滚前不信任清单内保存的原始绝对路径，必须经 `validateDataRootIsolationSecure`、`assertProfileId` 与 `validateProfileRootSecure` 重新推导并校验非符号链接/junction，并核对工作区目录下的 `.envking-migration.json` 归属标记与新增用户文件情况。
   - **可恢复暂存删除**：回滚默认将工作区目录转存至 `{userData}/migration-trash/{migrationId}/{profileId}`，保留迁移后用户新增文件的恢复能力，并验证原目标路径确实移除；若存在任何权限拒绝或文件占用失败则抛出 `ROLLBACK_PARTIAL_FAILURE`。

---

## 二、界面与接口说明

- UI 入口：**本地设置** → **旧版 OpenBrowser 数据安全迁移与回滚**
- 实现模块：[legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js)
- 导出接口与 IPC（[main.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/main.js)）：
  - `migration:detect` (`detectLegacyOpenBrowserData`)
  - `migration:run` (`migrateLegacyOpenBrowserData`)
  - `migration:list` (`listLegacyMigrations`)
  - `migration:preview-rollback` (`previewRollbackLegacyMigration`)
  - `migration:rollback` (`rollbackLegacyMigration`)
  - `migration:recover` (`recoverIncompleteMigrations` —— 中断迁移自恢复)
- 自动化验证：
  - `selftest:migration-safety`（[phase6-migration-safety-selftest.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/phase6-migration-safety-selftest.js)）
  - `selftest:migration-recovery`（[phase6-migration-recovery-selftest.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/phase6-migration-recovery-selftest.js)）
