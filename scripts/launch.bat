@echo off
chcp 65001 >nul
setlocal

set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..") do set "SOURCE_DIR=%%~fI"
if defined LIBRARY_PORTAL_LOCAL_HOME (
  set "LOCAL_HOME=%LIBRARY_PORTAL_LOCAL_HOME%"
) else (
  set "LOCAL_HOME=%LOCALAPPDATA%\PersonalLibraryPortal"
)

set "NODE_BIN="
if exist "%SOURCE_DIR%\runtime\node\node.exe" set "NODE_BIN=%SOURCE_DIR%\runtime\node\node.exe"
if defined NODE_BIN goto :have_node
where node >nul 2>&1
if not errorlevel 1 set "NODE_BIN=node"
if defined NODE_BIN goto :have_node

echo [提示] 未检测到门户自带或本机 Node.js，将为您以纯离线备用模式打开门户页面...
if exist "%LOCAL_HOME%\3.个人图书馆（纯离线备用版）.html" (
  start "" "%LOCAL_HOME%\3.个人图书馆（纯离线备用版）.html"
  exit /b 0
)
if exist "%SOURCE_DIR%\3.个人图书馆（纯离线备用版）.html" (
  start "" "%SOURCE_DIR%\3.个人图书馆（纯离线备用版）.html"
  exit /b 0
)
echo [错误] 找不到离线备用门户文件，且当前环境缺少 Node.js。
pause
exit /b 0

:have_node
if not exist "%LOCAL_HOME%\scripts\server.mjs" (
  "%NODE_BIN%" "%SOURCE_DIR%\scripts\sync-home.mjs" --deploy --source "%SOURCE_DIR%" --local-home "%LOCAL_HOME%"
  if errorlevel 1 exit /b 1
)
cd /d "%LOCAL_HOME%" || exit /b 1
"%NODE_BIN%" "%LOCAL_HOME%\scripts\server.mjs" --open
exit /b %errorlevel%
