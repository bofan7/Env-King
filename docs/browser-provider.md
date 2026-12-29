# Env King 标准浏览器内核提供者架构 (`docs/browser-provider.md`)

> 基准分支：`env-king-dev`（Phase 2）  
> 目标：以经来源与完整性验证的官方标准浏览器彻底替代 Wayfern / OpenBrowser-148 定制内核。

---

## 一、核心原则

1. **三类标准内核支持**：
   - `chrome-stable`：[ChromeStableProvider](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/chrome-stable-provider.js)（默认推荐，享 Google 官方自动安全更新）
   - `chrome-for-testing`：[ChromeTestingProvider](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/chrome-testing-provider.js)（支持固定版本、扩展测试与自动化）
   - `chromium`：[ChromiumProvider](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/chromium-provider.js)（支持官方快照与用户自行构建版本）
2. **禁止隐式回退第三方内核**：[BrowserKernelManager](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/browser-kernel.js) 与 `BrowserEngine` 启动前均拒绝加载 Wayfern / Donut / `openbrowser_148` 路径与配置。
3. **强制独立配置目录**：所有受管浏览器仅允许使用 Env King 管理的 `{profileDataRoot}/{profileId}`，严禁指向宿主 Chrome / Edge 默认用户目录或跨目录 symlink/NTFS junction。

---

## 二、统一 `BrowserProvider` 接口与能力矩阵

基类定义于 [browser-provider.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-provider.js)，能力声明定义于 [browser-capabilities.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-capabilities.js)：

- `discover()`
- `validate(candidatePath)`
- `getVersion()`
- `getCapabilities()`
- `getExecutablePath()`
- `getUpdateStatus()`
- `launch(launchOptions)`
- `stop(context)`
- `healthCheck(context)`

| Provider ID | 浏览器来源 | 自动更新声明 | 独立目录 | 扩展支持 | 普通登录 | 指纹修改 |
|---|---|---|---|---|---|---|
| `chrome-stable` | Google Chrome Stable | `true`（Google Update） | ✅ | 正式版 Chrome 限制命令行加载 | ✅ | ❌ 已移除 |
| `chrome-for-testing` | Google Chrome for Testing | `false` | ✅ | 支持测试扩展加载 | ✅ | ❌ 已移除 |
| `chromium` | Chromium 官方构建 / 用户自建 | `false` | ✅ | ✅ | ✅ | ❌ 已移除 |

---

## 三、启动前来源与完整性验证

[binary-verification.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/binary-verification.js) 在**启动任何浏览器进程前**静态完成校验（禁止以提前执行未知二进制探测版本，也禁止仅凭 `chrome.exe` 文件名放行）：

1. 拦截历史非法路径匹配（`wayfern`、`openbrowser_148`、`libskit`、`HubStudio` 等）。
2. `lstatSync` + `realpathSync.native` 校验非符号链接/NTFS junction 与真实绝对路径。
3. 解析 PE COFF 机器架构（`x64` / `arm64`）。
4. 调用经 SHA-256 清单验签的 [envking-win-inspect.exe](file:///c:/Users/32770/Desktop/Env_king/Browserapp/native/WinInspect.cs) 执行 Win32 `WinVerifyTrust` Authenticode 校验、签名发布者与 `FileVersionInfo` 读取，并计算 SHA-256。
5. 未改变的二进制在严格核对 `(realPath, size, mtimeMs)` 一致后可复用同会话缓存（最长 300s），一旦更新或替换立即失效重新验签。

---

## 四、进程归属与安全关闭链路

- **主进程停止**：[stopVerifiedBrowserProcess](file:///c:/Users/32770/Desktop/Env_king/Browserapp/browser-providers/browser-provider.js) 强制要求 `executablePath`、`root`、`creationTimeMs` 全部齐备（`requireCreationTime: true`、`requireUserDataDir: true`），通过 `processIdentity()` 校验通过后才发送温和 `WM_CLOSE`（WinInspect `--close-pid` 优先投递给 `IsWindowVisible` 主窗口），仅在超时未退出且二次身份复核通过后才触发 `killProcessTree`。
- **Helper 进程排空**：[isolation.js](file:///c:/Users/32770/Desktop/Env_king/Browserapp/automation/isolation.js) 中 `terminateProcessIds()` 调用 `WinInspect --kill-verified-batch`，在**同一 Win32 进程句柄**上核验 `ExecutablePath`、`CreationTimeMs`（`<=2000ms` 误差及 `>= minCreationTimeMs - 3000`）与 `CommandLine`（匹配目标 `profileRoot`）后执行 `TerminateProcess`，避免 TOCTOU PID 复用竞争与子进程启动风暴。
