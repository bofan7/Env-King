@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0Browserapp"
if errorlevel 1 (
  echo Failed to enter Env King app directory.
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to start Env King.
  echo Install Node.js LTS, then run: npm install --include=dev
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo npm is required to start Env King.
  echo Install Node.js LTS, then run: npm install --include=dev
  exit /b 1
)

rem Env King Phase 1: Do NOT scan Program Files/LocalAppData for OpenBrowser kernels,
rem do NOT honor OPENBROWSER_KERNEL_ROOT / OPENBROWSER_INSTALLED_KERNEL_ROOT,
rem and do NOT create mklink /J directory junctions to Wayfern binaries.

call npm start
if errorlevel 1 (
  echo Env King exited with an error.
  exit /b %errorlevel%
)
