param(
  [string]$PortalRoot = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'

$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = 'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $csc)) {
  throw '未找到 .NET Framework csc.exe 编译器'
}

$srcFile = Join-Path $PortalRoot 'scripts\portal-launcher.cs'
$dataDir = Join-Path $PortalRoot 'data'

$targets = @(
  @{
    Name = '1.【点我打开】个人图书馆（完整版）.exe'
    Define = 'MODE_FULL'
    Icon = (Join-Path $dataDir 'library-seal.ico')
  },
  @{
    Name = '1.5.【异机随身零留痕】个人图书馆（全便携版）.exe'
    Define = 'MODE_PORTABLE'
    Icon = (Join-Path $dataDir 'portable-seal.ico')
  },
  @{
    Name = '2.一键刷新目录与本机快照.exe'
    Define = 'MODE_REFRESH'
    Icon = (Join-Path $dataDir 'refresh-seal.ico')
  }
)

foreach ($t in $targets) {
  if (-not (Test-Path -LiteralPath $t.Icon)) {
    throw "缺少图标文件：$($t.Icon)"
  }
  $outExe = Join-Path $PortalRoot $t.Name
  & $csc /nologo /utf8output /target:winexe /optimize+ /platform:anycpu /define:$($t.Define) "/win32icon:$($t.Icon)" "/out:$outExe" $srcFile
  if ($LASTEXITCODE -ne 0) {
    throw "编译失败：$($t.Name) (exit=$LASTEXITCODE)"
  }
  $info = Get-Item -LiteralPath $outExe
  Write-Host ("编译成功：{0} ({1} bytes)" -f $info.Name, $info.Length)
}
