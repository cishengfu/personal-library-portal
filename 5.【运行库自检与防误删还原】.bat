@echo off
setlocal
set "PORTAL_PREFIX=%~dp0"
set "PORTAL_DIR=%PORTAL_PREFIX%"
if not "%PORTAL_DIR:~-2%"==":\" if "%PORTAL_DIR:~-1%"=="\" set "PORTAL_DIR=%PORTAL_DIR:~0,-1%"
set "NODE_BIN="
set "RC=1"
set "RUNTIME_TOOL=%PORTAL_PREFIX%scripts\restore-runtime.mjs"
set "POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

if not exist "%RUNTIME_TOOL%" goto :no_node

if not exist "%PORTAL_PREFIX%runtime\node\node.exe" goto :try_sys_node
"%POWERSHELL%" -NoProfile -NonInteractive -Command "try { $ErrorActionPreference='Stop'; $r=Join-Path $env:PORTAL_DIR 'runtime'; $m=Get-Content -LiteralPath (Join-Path $r 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json; $n=$m.components | Where-Object { $_.id -eq 'node' } | Select-Object -First 1; if (-not $n -or -not $n.keyExeSha256) { exit 1 }; if ((Get-FileHash -LiteralPath (Join-Path $r 'node\node.exe') -Algorithm SHA256).Hash -ne $n.keyExeSha256.ToUpperInvariant()) { exit 1 } } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 set "NODE_BIN=%PORTAL_PREFIX%runtime\node\node.exe"
if defined NODE_BIN goto :check

:try_sys_node
where.exe node.exe >nul 2>&1
if errorlevel 1 goto :try_bootstrap
node.exe -e "process.exit(Number(process.versions.node.split('.')[0])>=18?0:1)" >nul 2>&1
if not errorlevel 1 set "NODE_BIN=node.exe"
if defined NODE_BIN goto :check

:try_bootstrap
"%POWERSHELL%" -NoProfile -NonInteractive -Command "$tmp=$null; try { $ErrorActionPreference='Stop'; $r=Join-Path $env:PORTAL_DIR 'runtime'; $m=Get-Content -LiteralPath (Join-Path $r 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json; $n=$m.components | Where-Object { $_.id -eq 'node' } | Select-Object -First 1; if (-not $n -or -not $n.keyExeSha256 -or -not $n.archiveRelPath -or -not $n.archiveSha256) { exit 1 }; $arcDir=[IO.Path]::GetFullPath((Join-Path $r '_archives')); $arc=[IO.Path]::GetFullPath((Join-Path $env:PORTAL_DIR $n.archiveRelPath)); if (-not [IO.Path]::GetDirectoryName($arc).Equals($arcDir,[StringComparison]::OrdinalIgnoreCase)) { exit 1 }; if ((Get-FileHash -LiteralPath $arc -Algorithm SHA256).Hash -ne $n.archiveSha256.ToUpperInvariant()) { exit 1 }; if ($n.archiveParts) { foreach ($p in $n.archiveParts) { $pa=[IO.Path]::GetFullPath((Join-Path $env:PORTAL_DIR $p.rel)); if (-not [IO.Path]::GetDirectoryName($pa).Equals($arcDir,[StringComparison]::OrdinalIgnoreCase)) { exit 1 }; if ((Get-FileHash -LiteralPath $pa -Algorithm SHA256).Hash -ne $p.sha256.ToUpperInvariant()) { exit 1 } } }; $tmp=Join-Path $env:TEMP ('plp-node-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $tmp | Out-Null; $isZip=[IO.Path]::GetExtension($arc).Equals('.zip',[StringComparison]::OrdinalIgnoreCase); $tool=Join-Path $r '7z\7z.exe'; $z=$m.components | Where-Object { $_.id -eq '7z' } | Select-Object -First 1; $use7z=$false; if ($z -and $z.keyExeSha256 -and (Test-Path -LiteralPath $tool) -and ((Get-FileHash -LiteralPath $tool -Algorithm SHA256).Hash -eq $z.keyExeSha256.ToUpperInvariant())) { $dll=$z.extraExes | Where-Object { $_.rel -ieq 'runtime\7z\7z.dll' } | Select-Object -First 1; if (-not $dll -or ((Test-Path -LiteralPath (Join-Path $r '7z\7z.dll')) -and ((Get-FileHash -LiteralPath (Join-Path $r '7z\7z.dll') -Algorithm SHA256).Hash -eq $dll.sha256.ToUpperInvariant()))) { $use7z=$true } }; if ($use7z) { & $tool e -y ('-o' + $tmp) $arc node.exe -r | Out-Null; if ($LASTEXITCODE -ne 0) { exit 1 } } elseif ($isZip) { Expand-Archive -LiteralPath $arc -DestinationPath $tmp -Force } else { exit 1 }; $nodeItem=Get-ChildItem -LiteralPath $tmp -Filter 'node.exe' -File -Recurse | Select-Object -First 1; if (-not $nodeItem) { exit 1 }; if ((Get-FileHash -LiteralPath $nodeItem.FullName -Algorithm SHA256).Hash -ne $n.keyExeSha256.ToUpperInvariant()) { exit 1 }; & $nodeItem.FullName $env:RUNTIME_TOOL --root ($env:PORTAL_PREFIX + '.') --restore --only node; if ($LASTEXITCODE -ne 0) { exit 1 } } catch { exit 1 } finally { if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } }" 2>nul
if errorlevel 1 goto :no_node
if not exist "%PORTAL_PREFIX%runtime\node\node.exe" goto :no_node
set "NODE_BIN=%PORTAL_PREFIX%runtime\node\node.exe"

:check
"%NODE_BIN%" "%RUNTIME_TOOL%" --root "%PORTAL_PREFIX%." --check
set "RC=%ERRORLEVEL%"
if not "%RC%"=="2" goto :finish
"%NODE_BIN%" "%RUNTIME_TOOL%" --root "%PORTAL_PREFIX%." --restore
set "RESTORE_RC=%ERRORLEVEL%"
"%NODE_BIN%" "%RUNTIME_TOOL%" --root "%PORTAL_PREFIX%." --check
set "RC=%ERRORLEVEL%"
if not "%RESTORE_RC%"=="0" set "RC=%RESTORE_RC%"
goto :finish

:no_node
echo [ERROR] Verified Node.js 18+ is unavailable. Please restore runtime\node and runtime\manifest.json.
set "RC=1"

:finish
if not defined PORTAL_NO_PAUSE pause
exit /b %RC%
