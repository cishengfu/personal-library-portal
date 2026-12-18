@echo off
chcp 65001 >nul
setlocal

set "PORTAL_DIR=%~dp0"
if "%PORTAL_DIR:~-1%"=="\" set "PORTAL_DIR=%PORTAL_DIR:~0,-1%"

set "NODE_BIN=%PORTAL_DIR%\runtime\node\node.exe"
if not exist "%NODE_BIN%" (
  where node >nul 2>&1
  if not errorlevel 1 (
    set "NODE_BIN=node"
  )
)

if not exist "%NODE_BIN%" if /i not "%NODE_BIN%"=="node" (
  echo [提醒] 检测到便携版 node.exe 缺失，正在尝试使用盘内 7z 从冷备压缩包先行恢复 Node.js...
  if exist "%PORTAL_DIR%\runtime\7z\7z.exe" if exist "%PORTAL_DIR%\runtime\_archives\node.7z" (
    "%PORTAL_DIR%\runtime\7z\7z.exe" x -y "-o%PORTAL_DIR%\runtime\node" "%PORTAL_DIR%\runtime\_archives\node.7z" >nul
  )
  if exist "%PORTAL_DIR%\runtime\node\node.exe" set "NODE_BIN=%PORTAL_DIR%\runtime\node\node.exe"
)

if not defined NODE_BIN (
  echo [错误] 缺少 Node.js 且无法自动还原，请手动解压 runtime\_archives\node.7z 到 runtime\node\ 后重试。
  pause
  exit /b 1
)

echo ====================================================
echo   个人图书馆 · 便携运行库体检与防误删还原工具
echo ====================================================
"%NODE_BIN%" "%PORTAL_DIR%\scripts\restore-runtime.mjs" --root "%PORTAL_DIR%" --check
if errorlevel 1 (
  echo.
  echo [发现组件缺失或校验不一致] 正在从 runtime\_archives\ 自动解压还原...
  "%NODE_BIN%" "%PORTAL_DIR%\scripts\restore-runtime.mjs" --root "%PORTAL_DIR%" --restore
  echo.
  echo [还原后复检结果]
  "%NODE_BIN%" "%PORTAL_DIR%\scripts\restore-runtime.mjs" --root "%PORTAL_DIR%" --check
) else (
  echo.
  echo [全部通过] 全部 9 项便携运行库、双浏览器与根目录启动器完好无损！
)
echo.
pause
exit /b 0
