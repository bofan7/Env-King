# Env King 构建、打包与验证指南 (`docs/build-and-verification.md`)

> 基准分支：`env-king-dev`（Phase 2）

---

## 一、环境要求

- Windows 11 x64（已安装官方 Google Chrome Stable：`C:\Program Files\Google\Chrome\Application\chrome.exe`）
- Node.js v24+ / npm
- Windows 内置 `.NET Framework 4.x C# 编译器`（`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`）用于从源码编译 `WinInspect.cs` 及 `native-*.cs`
- 可选（CI/完整 Rust 构建环境）：Rust toolchain + MSVC `link.exe`（当前宿主无 MSVC linker，因此 `crates/openbrowser-core` 不在本地默认构建；便携包说明已明确标注）
- 可选（NSIS 安装器封装）：`makensis`（若本机未安装则仅输出便携目录，不生成伪安装包）

---

## 二、常用开发与构建命令

所有命令在仓库根目录 `c:\Users\32770\Desktop\Env_king` 执行：

1. **安装依赖（Electron 开发壳 43.1.1）**：
   ```powershell
   npm --prefix Browserapp ci --include=dev
   ```
2. **从源码编译 `WinInspect` 并刷新 SHA-256 清单**：
   ```powershell
   node Browserapp\scripts\build-win-inspect.js
   ```
3. **验证零第三方定制内核（禁止 Wayfern / OpenBrowser-148）**：
   ```powershell
   node Browserapp\scripts\prepare-bundled-kernel.js
   ```
4. **启动桌面管理器（开发模式）**：
   ```powershell
   .\start-test.cmd
   # 或
   npm --prefix Browserapp start
   ```
5. **生成 CycloneDX 1.5 SBOM**：
   ```powershell
   node Browserapp\scripts\generate-sbom.js
   ```
6. **打包无第三方内核 Windows 便携版**：
   ```powershell
   npm --prefix Browserapp run package:portable
   ```
   输出目录：`Browserapp\dist\EnvKing-Windows-x86_64-standard`

---

## 三、自动化验证命令

- 标准 Chrome 核心隔离与安全回归（T01–T25，含真机 Chrome、Electron 主进程代理抓包、WinInspect 篡改拒绝）：
  ```powershell
  npm --prefix Browserapp run selftest:phase1
  ```
- 真实 Electron GUI 端到端验收（自动创建/编辑/双开/单停/退出重启持久化并截图）：
  ```powershell
  node Browserapp\automation\phase1-gui-e2e.js
  ```
- 3 轮 A–E 启动/内存/退出性能基准测试：
  ```powershell
  node Browserapp\automation\phase1-perf-benchmark.js
  ```
- 内核策略与安全自检：
  ```powershell
  npm --prefix Browserapp run selftest:kernel
  npm --prefix Browserapp run selftest:kerneltrack
  npm --prefix Browserapp run selftest:sqlitestore
  npm --prefix Browserapp run selftest:credentials
  npm --prefix Browserapp run selftest:shellguard
  npm --prefix Browserapp run selftest:apikey
  npm --prefix Browserapp run selftest:isolationasync
  npm --prefix Browserapp run selftest:emptylock
  npm --prefix Browserapp run selftest
  ```
