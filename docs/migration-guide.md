# Env King 旧版 OpenBrowser 数据迁移与回滚指南

本文档说明如何从上游/旧版 `OpenBrowser`（如 `%APPDATA%\openbrowser`）安全迁移至 **Env King**，以及如何完整回滚。

## 1. 安全原则

1. **绝不修改或删除旧版目录**：扫描与读取均为只读操作；绝不自动删除 `%APPDATA%\openbrowser`、旧版内核目录或浏览器个人数据。
2. **清除受禁定制内核路径**：若旧配置中包含 Wayfern、`openbrowser-148` 或第三方定制可执行文件路径，迁移时自动清除并重设为受验证的 `chrome-stable` 与 `standard` 安全模式。
3. **禁止跨版本目录降级**：对比源配置目录版本（`Last Version` / `Default/Preferences`）与目标标准浏览器主版本；当 `sourceMajor > targetBrowserMajor` 时，拒绝复制底层浏览器数据目录，仅迁移环境元数据与非敏感网络配置，避免配置文件损坏或被降级。
4. **不破解浏览器凭据保护**：绝不尝试解密或绕过 Windows DPAPI / Chrome App-Bound Encryption（`Cookies`、`Login Data`）。迁移后的环境将 `loginStatus` 标记为 `unknown`，要求用户在真实浏览器中重新确认登录或重新授权。
5. **一键原子回滚**：每次迁移均生成清单 `{userData}/migrations/{migrationId}.json`，回滚时仅删除本次新写入的环境记录与新复制的隔离目录，完全不影响旧版原始数据与 Env King 中已有的其他环境。

## 2. 界面操作步骤

1. 在 Env King 左侧栏进入 **设置 (`本地设置`)** → **旧版 OpenBrowser 数据安全迁移与回滚** 卡片。
2. 点击 **扫描旧版目录**，查看检测到的旧版数据目录与环境数。
3. 点击 **安全迁移（保留原目录）**：
   - 将安全的环境元数据（名称、分组、标签、备注、启动页、非敏感代理模式、账号别名）写入 Env King SQLite 数据库。
   - 若通过版本兼容检查，仅复制非凭据文件（`Default/Bookmarks`、`Default/Preferences`、`First Run`）。
   - 查看提示的警告条目（如已清除的 Wayfern 路径或跳过的跨版本目录）。
4. 如需撤销：在下方 **迁移历史列表** 点击对应记录的 **回滚** 按钮，即可清理本次迁入的环境与拷贝目录。

## 3. 程序接口与自测验证

- 实现模块：[legacy-migration.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/legacy-migration.js)
- IPC 通道（[main.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/main.js)）：`migration:detect`、`migration:run`、`migration:list`、`migration:rollback`
- 自动化验证：`P4-02`（位于 [phase345-selftest.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/phase345-selftest.js)），已实测验证非破坏读取、Wayfern 路径剔除、跨大版本降级阻断（`165 -> 159`）与回滚保持原目录完好。
