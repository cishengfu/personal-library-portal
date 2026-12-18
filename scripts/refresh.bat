@echo off
chcp 65001 >nul
setlocal
set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..") do set "SOURCE_DIR=%%~fI"
set "LOCAL_HOME=%LOCALAPPDATA%\PersonalLibraryPortal"
if defined LIBRARY_PORTAL_LOCAL_HOME set "LOCAL_HOME=%LIBRARY_PORTAL_LOCAL_HOME%"

set "NODE_BIN="
if exist "%SOURCE_DIR%\runtime\node\node.exe" set "NODE_BIN=%SOURCE_DIR%\runtime\node\node.exe"
if defined NODE_BIN goto :have_node
where node >nul 2>&1
if not errorlevel 1 set "NODE_BIN=node"
if defined NODE_BIN goto :have_node

echo [错误] 未检测到门户自带或本机 Node.js。
if not defined PORTAL_NO_PAUSE pause
exit /b 1

:have_node
if not exist "%LOCAL_HOME%\scripts\maintenance.mjs" (
  echo 请先从主盘启动一次新版门户。
  if not defined PORTAL_NO_PAUSE pause
  exit /b 1
)
cd /d "%LOCAL_HOME%" || exit /b 1
set "MODE="
if /i "%~1"=="--full" set "MODE=--full"
"%NODE_BIN%" "%LOCAL_HOME%\scripts\maintenance.mjs" %MODE%
if errorlevel 1 (
  echo 本次刷新未全部完成，请检查上方提示。
  if not defined PORTAL_NO_PAUSE pause
  exit /b 1
)
if not defined PORTAL_NO_PAUSE pause
exit /b 0
