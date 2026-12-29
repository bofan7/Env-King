# Env King 网络行为与外连隐私审计报告 (`docs/network-audit.md`)

> 审计基准：`env-king-dev`（Phase 2 P0 → Phase 6 加固完成）  
> 审计范围：`Browserapp/main.js`、`Browserapp/engine.js`、`Browserapp/proxy-forwarder.js`、`Browserapp/store-extension.js`、`Browserapp/automation/*.js`、`Browserapp/renderer.js`、`Browserapp/browser-providers/*.js`

---

## 一、四类网络行为边界定义

在评估和审计桌面端网络行为时，严格区分以下四类连接主体：

1. **Electron 桌面管理器自身发起的联网行为**：由 Electron 主进程（Node.js `http`/`https`/`fetch`）或渲染进程（`index.html`）发起请求。默认离线/直连场景下，管理器不得在用户未触发网络检测时主动查询公网 IP 或上报状态。
2. **官方 Google Chrome 自身行为**：独立 Chrome 实例启动后，Chromium 自身可能连接 Google 安全浏览（Safe Browsing）、组件更新、CRLite 等官方服务（属于用户所选官方浏览器自身的正常安全机制，Phase 2 不通过破坏浏览器安全机制加以屏蔽）。
3. **用户主动访问网页产生的流量**：在受管 Chrome 实例中打开用户设定主页或目标网站（包括测试时本地 `127.0.0.1` 靶场）产生的 HTTP(S) 流量。
4. **用户主动执行的网络与代理检测**：用户在界面主动点击「代理检测 / 出口检测 / 批量测速 / 刷新代理 / 应用中心商店下载 / 云端备份」时，按用户明确配置发起的连接。

---

## 二、管理器潜在外连点逐项审计清单

| # | 发起模块与位置 | 目标域名 / URL | 数据内容类别 | 触发条件 | Phase 1 状态 | Phase 2 处理与默认策略 | 用户可否关闭 / 禁用后影响 | 验证依据 |
|---|---|---|---|---|---|---|---|---|
| 1 | `proxy-forwarder.js:2415-2478` (`lookupDirectCountry` / `lookupDirectIpApi` / `lookupDirectIpWho` / `lookupDirectIpInfo` / `lookupDirectIpWhoisApp` / `lookupDirectFreeIpApi` / `lookupDirectCloudflareTrace` / `lookupIpPureDirect`) | `http://ip-api.com/json/?fields=...`<br>`https://ipwho.is/`<br>`https://ipinfo.io/json`<br>`https://ipwhois.app/json/`<br>`https://freeipapi.com/api/json`<br>`https://www.cloudflare.com/cdn-cgi/trace`<br>`https://my.ippure.com/v1/info` | 本机公网 IP、ASN、ISP、经纬度、国家、时区 | **Phase 1 隐患**：`engine.js:5205` (`ensureExitNetworkForLocale`) 与 `engine.js:4214` (`buildStartPageUrl`) 在启动 `direct` 直连环境时自动触发 `lookupDirectCountry()` | 默认开启（且包含明文 HTTP `ip-api.com`） | **已修复**：默认直连启动不再主动调用 `lookupDirectCountry()`，仅在用户主动触发出口检测（`allowDirectPublicLookup: true`）或明确配置代理启动检测时触发 | 默认关闭；禁用后直连环境不自动外连第三方 IP API，使用本机默认语言与时区，且直连启动提速 | 源码审查 (`engine.js:3791,4209,5205`) + 运行时代理抓包实测 (`outbound=0`) |
| 2 | `proxy-forwarder.js` (`lookupProxyCountry` / `checkProxy` / `lookupIpPureProxy`) | `ip-api.com`, `ipwho.is`, `ipinfo.io`, `ipwhois.app`, `freeipapi.com`, `cloudflare.com/cdn-cgi/trace`, `my.ippure.com`, `ifconfig.me/ip` | 通过代理隧道发起出口 IP/地区/时区探测 | 配置了代理并启动代理环境，或在 UI 点击「检测出口 / 测速」 | 代理环境及手动检测开启 | 仅在用户主动点击检测，或明确启用代理环境且配置代理时通过代理链路执行；直连环境不再自动触发 | 选择 `Direct` 模式或关闭代理启动检测即可关闭 | 源码审查 (`proxy-forwarder.js`, `engine.js:7440`) |
| 3 | `main.js:67-115,343` (`UPDATE_REPOSITORY`, `startAppUpdateWatcher`, `app:update-check`) | 原版硬编码 GitHub Releases（已清空） | 应用版本检查/安装包下载 | 启动定时检查或手动检查更新 | 已清空禁用 | **保持关闭**：`UPDATE_REPOSITORY=''`、`UPDATE_ASSETS={}`、`startAppUpdateWatcher()` 不发起任何请求 | 不可触发原版 OpenBrowser 更新；后续版本将接入独立可信更新源 | `main.js:67-75,400+` + 运行时零外连验证 |
| 4 | `automation/cloud-sync.js:605,644` & WebDAV 客户端 | `https://api.github.com/repos/...` 或用户自填 WebDAV URL | 加密后的环境元数据/可选备份包 | 仅当用户手动启用云备份并填写 Token/WebDAV URL | 默认关闭 | 保持默认关闭；普通模式启动/创建/启停环境均不触发 | 默认关闭，不影响任何本地功能 | `main.js:1770,2559` + `cloud-sync.js` |
| 5 | `main.js:1436,1492` & `store-extension.js:150,175` | `https://clients2.google.com/service/update2/crx`<br>`https://chromewebstore.google.com/detail/...` | Chrome Web Store CRX 扩展包下载 | 用户在扩展中心手动输入扩展 ID/URL 点击安装 | 手动触发 | 保持仅在用户显式点击「从商店添加扩展」时触发 | 不主动触发；普通浏览无后台下载 | `store-extension.js`, `main.js` |
| 6 | `automation/rpa-store.js` & `renderer.js` (`rpaTemplateSyncRemote`) | 用户手动填写的远程 RPA 模板仓库 URL | 模板 JSON | 仅用户手动配置远程 URL 并点击同步 | 默认无 URL，不触发 | 保持关闭，无默认第三方 RPA 服务器域名 | 默认关闭 | `rpa-store.js` |
| 7 | `automation/proxy-providers.js` | 用户手动填写的动态代理提取 API URL / 刷新 URL | 提取代理节点响应 | 用户配置 `apiExtractUrl` / `refreshUrl` 并显式启用 | 默认空 | 保持仅在用户主动配置动态代理 URL 时触发 | 默认关闭 | `proxy-providers.js:30`, `engine.js:7462` |
| 8 | `browser-providers/browser-update-policy.js` (`checkProviderUpdateStatus`) | `https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json` | Chrome for Testing 官方里程碑版本号 | 仅用户在「内核管理」页显式点击 CFT 「更新策略」(`onlineCheck: true`) | Phase 3 新增 | 默认离线不请求，仅按需读取官方版本清单；不自动下载二进制 | 默认不请求 | `browser-update-policy.js`, `phase345-selftest` P3-02 |
| 9 | `diagnostics/network-diagnostics.js` (`inspectProfileNetworkPrivacy`) | 用户显式勾选并指定的 HTTPS 端点（如 `https://api.ipify.org?format=json`） | 管理器进程宿主公网 IP | 默认关闭；仅用户在「隐私检测」勾选外部 IP 服务并点击检测后触发 | Phase 4–6 | 强制 HTTPS（测试回环除外）、5s 超时、16KB 响应体上限；严格标注 `sourceKind: 'manager-process'` 与 `representsBrowserWorkspace: false` | 默认关闭；不代表代理浏览器真实出口 | `network-diagnostics.js`, `phase6-diagnostic-accuracy-selftest` |
| 10 | `styles.css` 字体引用 | `https://fonts.googleapis.com/...`（历史残留 `@import`） | 静态渲染样式表请求 | 主窗口每次加载 CSS 时 | Phase 5 前存在 | **已彻底移除**：改用本地 `assets/fonts/pixelify-sans.css`，配合 `index.html` 严格 CSP (`default-src 'self'`) | 已永久移除 | `styles.css`, `phase345-selftest` P5-01 |
| 11 | 第三方遥测 / 统计上报 | 无 | 无 | 无 | 无 | 全仓库无 Google Analytics / Sentry / Mixpanel / 上游遥测埋点 | — | 全仓库 grep + Electron 代理监听验证 |

---

## 三、局限与验证边界说明

1. **代理观察器范围局限**：在 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY`/`HTTPS_PROXY` 环境下抓包仅覆盖遵守环境变量代理设置的 Node/Electron HTTP(S) 请求。对于独立原生子进程（如 Chrome 自身进程或未走环境变量代理的底层 socket）不能仅靠单一 HTTP 代理抓包证明零外包。
2. **Phase 2 覆盖升级**：Phase 2 将网络运行时监听测试从“仅启动空闲”扩展至 **冷启动 → 空闲 → 新建环境 → 编辑环境 → 启动直连环境 → 关闭环境 → 退出管理器** 全生命周期，并对 `lookupDirectCountry()` 的自动调用实施硬拦截与回归断言。
3. **DNS 与系统级 socket 说明**：官方 Chrome 浏览器自身的后台服务网络通信由 Google Chrome 安全机制控制；若需完整系统级封包审计，需在后续阶段结合 Windows WFP / ETW 或本机防火墙日志进行系统级验证。
