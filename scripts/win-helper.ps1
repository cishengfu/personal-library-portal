param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('drives', 'hidden', 'stats', 'thumbs', 'sort', 'reveal-daemon', 'scan-daemon')]
  [string]$Action,

  [Parameter(Mandatory = $false)]
  [string]$InputJson = '',

  [Parameter(Mandatory = $false)]
  [string]$OutputJson = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Read-Payload([string]$path) {
  $raw = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
  return $raw | ConvertFrom-Json
}

function Write-Payload([string]$path, $obj) {
  $json = $obj | ConvertTo-Json -Depth 8 -Compress
  [System.IO.File]::WriteAllText($path, $json, $utf8NoBom)
}

function Normalize-PathKey([string]$p) {
  if ([string]::IsNullOrEmpty($p)) { return '' }
  return $p.TrimEnd('\', '/').ToLowerInvariant()
}

if ($Action -eq 'drives') {
  $payload = Read-Payload $InputJson
  $results = @()
  foreach ($d in $payload.drives) {
    $root = [string]$d.root
    $item = [ordered]@{
      id          = [string]$d.id
      root        = $root
      label       = [string]$d.label
      role        = [string]$d.role
      ready       = $false
      volumeLabel = ''
      driveFormat = ''
      totalBytes  = 0
      freeBytes   = 0
      usedBytes   = 0
    }
    try {
      $di = New-Object System.IO.DriveInfo($root)
      if ($di.IsReady) {
        $item.ready = $true
        $item.volumeLabel = [string]$di.VolumeLabel
        $item.driveFormat = [string]$di.DriveFormat
        $item.totalBytes = [int64]$di.TotalSize
        $item.freeBytes = [int64]$di.AvailableFreeSpace
        $item.usedBytes = [int64]($di.TotalSize - $di.AvailableFreeSpace)
      }
    } catch {
      # Drive offline or unavailable
    }
    $results += $item
  }
  Write-Payload $OutputJson @{ drives = $results }
  exit 0
}

if ($Action -eq 'hidden') {
  $payload = Read-Payload $InputJson
  $maxDepth = if ($payload.maxDepth) { [int]$payload.maxDepth } else { 5 }
  $excludeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($n in $payload.excludeNames) {
    if ($n) { [void]$excludeSet.Add([string]$n) }
  }
  foreach ($ph in $payload.ignorePlaceholderNames) {
    if ($ph) { [void]$excludeSet.Add([string]$ph) }
  }
  $excludePatterns = @()
  foreach ($pat in $payload.excludeNamePatterns) {
    if ($pat) { $excludePatterns += ([string]$pat).ToLowerInvariant() }
  }
  $hiddenList = New-Object 'System.Collections.Generic.List[string]'
  $hiddenAttr = [System.IO.FileAttributes]::Hidden
  $systemAttr = [System.IO.FileAttributes]::System

  foreach ($root in $payload.roots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $stack = New-Object 'System.Collections.Generic.Stack[object]'
    $stack.Push(@{ Path = [string]$root; Depth = 0 })

    while ($stack.Count -gt 0) {
      $cur = $stack.Pop()
      $curPath = [string]$cur.Path
      $depth = [int]$cur.Depth
      if ($depth -gt $maxDepth) { continue }

      try {
        $dirInfo = New-Object System.IO.DirectoryInfo($curPath)
        foreach ($entry in $dirInfo.EnumerateFileSystemInfos()) {
          $name = $entry.Name
          $attrs = $entry.Attributes
          $isHiddenOrSys = (($attrs -band $hiddenAttr) -ne 0) -or (($attrs -band $systemAttr) -ne 0)

          if ($isHiddenOrSys) {
            if ($name -ine 'desktop.ini') {
              $hiddenList.Add($entry.FullName)
            }
            # Immediately prune hidden/system directories without inspecting inside
            continue
          }

          if ($excludeSet.Contains($name)) {
            $hiddenList.Add($entry.FullName)
            continue
          }

          if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
            if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            if ($depth + 1 -le $maxDepth) {
              $stack.Push(@{ Path = $entry.FullName; Depth = ($depth + 1) })
            }
          }
        }
      } catch {
        # Skip unreadable directories safely
      }
    }
  }

  Write-Payload $OutputJson @{ hiddenPaths = @($hiddenList) }
  exit 0
}

if ($Action -eq 'stats') {
  $payload = Read-Payload $InputJson
  $excludeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($n in $payload.excludeNames) {
    if ($n) { [void]$excludeSet.Add([string]$n) }
  }
  foreach ($ph in $payload.ignorePlaceholderNames) {
    if ($ph) { [void]$excludeSet.Add([string]$ph) }
  }
  $excludePatterns = @()
  foreach ($pat in $payload.excludeNamePatterns) {
    if ($pat) { $excludePatterns += ([string]$pat).ToLowerInvariant() }
  }
  $hiddenAttr = [System.IO.FileAttributes]::Hidden
  $systemAttr = [System.IO.FileAttributes]::System
  $dirAttr = [System.IO.FileAttributes]::Directory
  $reparseAttr = [System.IO.FileAttributes]::ReparsePoint
  $epoch = New-Object System.DateTime(1970, 1, 1, 0, 0, 0, [System.DateTimeKind]::Utc)

  $map = @{}
  foreach ($targetPath in $payload.paths) {
    $p = [string]$targetPath
    if (-not (Test-Path -LiteralPath $p)) { continue }

    $sizeBytes = [int64]0
    $fileCount = 0
    $dirCount = 0
    $latestTicks = [int64]0

    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($p)

    while ($stack.Count -gt 0) {
      $cur = $stack.Pop()
      try {
        $di = New-Object System.IO.DirectoryInfo($cur)
        foreach ($entry in $di.EnumerateFileSystemInfos()) {
          $attrs = $entry.Attributes
          if ((($attrs -band $hiddenAttr) -ne 0) -or (($attrs -band $systemAttr) -ne 0)) { continue }
          if ($excludeSet.Contains($entry.Name)) { continue }
          if ($excludePatterns.Count -gt 0) {
            $lowName = $entry.Name.ToLowerInvariant()
            $hitPat = $false
            foreach ($pat in $excludePatterns) {
              if ($lowName.Contains($pat)) { $hitPat = $true; break }
            }
            if ($hitPat) { continue }
          }

          $utcTicks = $entry.LastWriteTimeUtc.Ticks
          if ($utcTicks -gt $latestTicks) { $latestTicks = $utcTicks }

          if (($attrs -band $dirAttr) -ne 0) {
            if (($attrs -band $reparseAttr) -ne 0) { continue }
            $dirCount++
            $stack.Push($entry.FullName)
          } else {
            $fileCount++
            $sizeBytes += ([System.IO.FileInfo]$entry).Length
          }
        }
      } catch {
        # Skip unreadable paths
      }
    }

    $latestMs = if ($latestTicks -gt $epoch.Ticks) { [int64](($latestTicks - $epoch.Ticks) / 10000) } else { 0 }
    $map[$p] = [ordered]@{
      sizeBytes     = $sizeBytes
      fileCount     = $fileCount
      dirCount      = $dirCount
      latestMtimeMs = $latestMs
    }
  }

  Write-Payload $OutputJson @{ stats = $map }
  exit 0
}

if ($Action -eq 'thumbs') {
  Add-Type -AssemblyName System.Drawing
  $payload = Read-Payload $InputJson

  $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
    Where-Object { $_.MimeType -eq 'image/jpeg' } |
    Select-Object -First 1

  $generated = 0
  $skipped = 0
  $failed = 0
  $errors = @()

  foreach ($task in $payload.tasks) {
    $src = [string]$task.src
    $dst = [string]$task.dst
    $maxW = if ($task.maxWidth) { [int]$task.maxWidth } else { 260 }
    $maxH = if ($task.maxHeight) { [int]$task.maxHeight } else { 380 }
    $quality = if ($task.quality) { [int64]$task.quality } else { [int64]72 }

    try {
      if (-not (Test-Path -LiteralPath $src)) {
        $failed++
        $errors += "Missing source: $src"
        continue
      }

      $dstDir = [System.IO.Path]::GetDirectoryName($dst)
      if (-not (Test-Path -LiteralPath $dstDir)) {
        [void][System.IO.Directory]::CreateDirectory($dstDir)
      }

      if (-not $task.force -and (Test-Path -LiteralPath $dst)) {
        $srcTime = (Get-Item -LiteralPath $src).LastWriteTimeUtc
        $dstTime = (Get-Item -LiteralPath $dst).LastWriteTimeUtc
        $dstLen = (Get-Item -LiteralPath $dst).Length
        if ($dstLen -gt 0 -and $dstTime -ge $srcTime) {
          $skipped++
          continue
        }
      }

      $bytes = [System.IO.File]::ReadAllBytes($src)
      $ms = New-Object System.IO.MemoryStream(, $bytes)
      $img = $null
      $bmp = $null
      $gfx = $null
      try {
        $img = [System.Drawing.Image]::FromStream($ms)
        $origW = $img.Width
        $origH = $img.Height
        $ratioW = $maxW / [double]$origW
        $ratioH = $maxH / [double]$origH
        $ratio = [Math]::Min(1.0, [Math]::Min($ratioW, $ratioH))
        $newW = [Math]::Max(1, [int][Math]::Round($origW * $ratio))
        $newH = [Math]::Max(1, [int][Math]::Round($origH * $ratio))

        $bmp = New-Object System.Drawing.Bitmap($newW, $newH)
        $bmp.SetResolution(72, 72)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $gfx.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        # Paint warm white background for PNGs with transparency
        $gfx.Clear([System.Drawing.Color]::White)
        $gfx.DrawImage($img, 0, 0, $newW, $newH)

        $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)
        $bmp.Save($dst, $jpegCodec, $encParams)
        $encParams.Dispose()
        $generated++
      } finally {
        if ($gfx) { $gfx.Dispose() }
        if ($bmp) { $bmp.Dispose() }
        if ($img) { $img.Dispose() }
        if ($ms) { $ms.Dispose() }
      }
    } catch {
      $failed++
      $errors += "Failed ($src): $($_.Exception.Message)"
    }
  }

  Write-Payload $OutputJson @{
    generated = $generated
    skipped   = $skipped
    failed    = $failed
    errors    = $errors
  }
  exit 0
}

if ($Action -eq 'sort') {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class WinLogicalSorter : IComparer<string> {
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  public static extern int StrCmpLogicalW(string psz1, string psz2);

  public int Compare(string x, string y) {
    return StrCmpLogicalW(x ?? "", y ?? "");
  }

  public static string[] SortStrings(string[] input) {
    if (input == null || input.Length <= 1) return input ?? new string[0];
    string[] copy = (string[])input.Clone();
    Array.Sort(copy, new WinLogicalSorter());
    return copy;
  }
}
"@
  $payload = Read-Payload $InputJson
  $rawArr = if ($null -ne $payload.strings) {
    [string[]]@($payload.strings | ForEach-Object { [string]$_ })
  } else {
    [string[]]@()
  }
  $sorted = [WinLogicalSorter]::SortStrings($rawArr)
  Write-Payload $OutputJson @{ sorted = @($sorted) }
  exit 0
}

if ($Action -eq 'reveal-daemon') {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

[ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IServiceProviderCom {
  [PreserveSig]
  int QueryService(ref Guid guidService, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppvObject);
}

[ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellBrowserCom {
  [PreserveSig]
  int GetWindow(out IntPtr phwnd);
}

public static class NativeWindowHelper {
  private static readonly Guid SID_STopLevelBrowser = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
  private static readonly Guid IID_IShellBrowser = new Guid("000214E2-0000-0000-C000-000000000046");

  private const int SW_SHOW = 5;
  private const int SW_RESTORE = 9;
  private const int GWL_STYLE = -16;
  private const int GWL_EXSTYLE = -20;
  private const int WS_VISIBLE = 0x10000000;
  private const int WS_EX_TOPMOST = 0x00000008;
  private const int WS_EX_TOOLWINDOW = 0x00000080;
  private const int WS_EX_APPWINDOW = 0x00040000;
  private const int DWMWA_CLOAKED = 14;
  private const uint GW_HWNDPREV = 3;
  private const uint ASFW_ANY = 0xFFFFFFFF;
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_SHOWWINDOW = 0x0040;
  private const uint INPUT_KEYBOARD = 1;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const ushort VK_UNASSIGNED_UNLOCK = 0xE8;
  private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int pt_x;
    public int pt_y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Explicit)]
  private struct InputUnion {
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public long pad1;
    [FieldOffset(8)] public long pad2;
    [FieldOffset(16)] public long pad3;
    [FieldOffset(24)] public long pad4;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct INPUT {
    public uint type;
    public InputUnion U;
  }

  [DllImport("user32.dll")]
  private static extern bool IsWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern IntPtr SetActiveWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextLength(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr LoadImageW(IntPtr hInst, string lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

  private static readonly System.Collections.Generic.Dictionary<string, IntPtr[]> IconHandleCache =
    new System.Collections.Generic.Dictionary<string, IntPtr[]>(StringComparer.OrdinalIgnoreCase);

  private static IntPtr[] LoadOrGetCachedIcons(string icoPath) {
    if (string.IsNullOrEmpty(icoPath) || !System.IO.File.Exists(icoPath)) return null;
    string key = icoPath + "|" + System.IO.File.GetLastWriteTimeUtc(icoPath).Ticks;
    IntPtr[] pair;
    if (IconHandleCache.TryGetValue(key, out pair)) return pair;
    int bigW = Math.Max(32, GetSystemMetrics(11));   // SM_CXICON (100%=32, 125%=40, 150%=48)
    int bigH = Math.Max(32, GetSystemMetrics(12));   // SM_CYICON
    int smW = Math.Max(16, GetSystemMetrics(49));    // SM_CXSMICON (100%=16, 125%=20, 150%=24)
    int smH = Math.Max(16, GetSystemMetrics(50));    // SM_CYSMICON
    IntPtr hBig = LoadImageW(IntPtr.Zero, icoPath, 1u, bigW, bigH, 0x0010u);
    IntPtr hSmall = LoadImageW(IntPtr.Zero, icoPath, 1u, smW, smH, 0x0010u);
    if (hBig == IntPtr.Zero && hSmall == IntPtr.Zero) return null;
    pair = new IntPtr[] { hBig, hSmall };
    IconHandleCache[key] = pair;
    return pair;
  }

  public static int SetPortableBrowserIcon(string icoPath, string targetExePath, string titleKeyword) {
    IntPtr[] pair = LoadOrGetCachedIcons(icoPath);
    if (pair == null) return 0;
    string normExe = string.IsNullOrEmpty(targetExePath) ? "" : targetExePath.Trim();
    string kw = string.IsNullOrEmpty(titleKeyword) ? "个人图书馆" : titleKeyword.Trim();
    int updated = 0;
    AppWindowInfo[] wins = ListTopAppWindows();
    foreach (AppWindowInfo w in wins) {
      if (!w.IsVisible || w.Hwnd == 0) continue;
      if (!string.Equals(w.ClassName, "Chrome_WidgetWin_1", StringComparison.OrdinalIgnoreCase)) continue;
      string title = w.Title ?? "";
      bool titleMatch = title.IndexOf(kw, StringComparison.OrdinalIgnoreCase) >= 0 ||
                        title.IndexOf("127.0.0.1", StringComparison.OrdinalIgnoreCase) >= 0;
      if (!titleMatch) continue;
      if (!string.IsNullOrEmpty(normExe)) {
        string procPath = "";
        try {
          using (System.Diagnostics.Process p = System.Diagnostics.Process.GetProcessById(w.Pid)) {
            procPath = p.MainModule != null ? (p.MainModule.FileName ?? "") : "";
          }
        } catch {
          procPath = "";
        }
        if (!string.Equals(procPath, normExe, StringComparison.OrdinalIgnoreCase)) continue;
      }
      IntPtr hWnd = new IntPtr(w.Hwnd);
      IntPtr res;
      if (pair[0] != IntPtr.Zero) SendMessageTimeoutW(hWnd, 0x0080u, new IntPtr(1), pair[0], 0x0002u, 300u, out res);
      if (pair[1] != IntPtr.Zero) SendMessageTimeoutW(hWnd, 0x0080u, new IntPtr(0), pair[1], 0x0002u, 300u, out res);
      updated++;
    }
    return updated;
  }

  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint AssocQueryString(uint flags, uint str, string pszAssoc, string pszExtra, StringBuilder pszOut, ref uint pcchOut);

  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  public static extern int StrCmpLogicalW(string psz1, string psz2);

  public static string[] SortLogicalStrings(string[] input) {
    if (input == null || input.Length <= 1) return input ?? new string[0];
    string[] copy = (string[])input.Clone();
    Array.Sort(copy, (a, b) => StrCmpLogicalW(a ?? "", b ?? ""));
    return copy;
  }

  public static System.IO.FileSystemInfo[] SortDirEntries(System.IO.FileSystemInfo[] entries) {
    if (entries == null || entries.Length <= 1) return entries ?? new System.IO.FileSystemInfo[0];
    Array.Sort(entries, (a, b) => {
      bool aDir = (a.Attributes & System.IO.FileAttributes.Directory) != 0;
      bool bDir = (b.Attributes & System.IO.FileAttributes.Directory) != 0;
      if (aDir != bDir) return aDir ? -1 : 1;
      return StrCmpLogicalW(a.Name ?? "", b.Name ?? "");
    });
    return entries;
  }

  public class AppWindowInfo {
    public long Hwnd;
    public int Pid;
    public string ProcName;
    public string ClassName;
    public string Title;
    public bool IsVisible;
    public bool IsMinimized;
    public int Cloaked;
    public bool IsFg;
    public int Width;
    public int Height;
  }

  public class ShellLaunchResult {
    public int Pid;
    public string ProcName;
    public string AssocProcName;
    public string AssocFriendlyName;
    public string AssocAppId;
  }

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("user32.dll")]
  private static extern bool AllowSetForegroundWindow(uint dwProcessId);

  [DllImport("user32.dll")]
  private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  [DllImport("user32.dll")]
  private static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll")]
  private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);

  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  public static void EnsureMessageQueue() {
    MSG msg;
    PeekMessage(out msg, IntPtr.Zero, 0, 0, 0);
  }

  public static long GetForegroundHwnd() {
    return GetForegroundWindow().ToInt64();
  }

  public static string GetWindowClass(long hwndVal) {
    if (hwndVal == 0) return "";
    IntPtr h = new IntPtr(hwndVal);
    if (!IsWindow(h)) return "";
    var sb = new System.Text.StringBuilder(128);
    GetClassName(h, sb, 128);
    return sb.ToString();
  }

  public static int GetCloaked(long hwndVal) {
    if (hwndVal == 0) return -1;
    IntPtr h = new IntPtr(hwndVal);
    if (!IsWindow(h)) return -1;
    int cloaked = 0;
    int hr = DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4);
    return hr == 0 ? cloaked : -1;
  }

  public static int GetWindowWidth(long hwndVal) {
    if (hwndVal == 0) return 0;
    RECT rc;
    if (!GetWindowRect(new IntPtr(hwndVal), out rc)) return 0;
    return rc.Right - rc.Left;
  }

  public static int GetWindowHeight(long hwndVal) {
    if (hwndVal == 0) return 0;
    RECT rc;
    if (!GetWindowRect(new IntPtr(hwndVal), out rc)) return 0;
    return rc.Bottom - rc.Top;
  }

  public static string FindObscuringWindowClass(long hwndVal) {
    if (hwndVal == 0) return "";
    IntPtr target = new IntPtr(hwndVal);
    if (!IsWindow(target)) return "";
    RECT targetRc;
    if (!GetWindowRect(target, out targetRc)) return "";

    IntPtr cur = GetWindow(target, GW_HWNDPREV);
    int guard = 0;
    while (cur != IntPtr.Zero && guard++ < 256) {
      if (IsWindowVisible(cur) && !IsIconic(cur)) {
        int ex = GetWindowLong(cur, GWL_EXSTYLE);
        bool isTopMost = (ex & WS_EX_TOPMOST) != 0;
        bool isTool = (ex & WS_EX_TOOLWINDOW) != 0;
        if (!isTopMost && !isTool) {
          int cloaked = 0;
          bool isCloaked = (DwmGetWindowAttribute(cur, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0);
          if (!isCloaked) {
            RECT rc;
            if (GetWindowRect(cur, out rc)) {
              int w = rc.Right - rc.Left;
              int h = rc.Bottom - rc.Top;
              bool overlaps = (rc.Left < targetRc.Right && rc.Right > targetRc.Left &&
                               rc.Top < targetRc.Bottom && rc.Bottom > targetRc.Top);
              if (w >= 120 && h >= 120 && overlaps) {
                var sb = new System.Text.StringBuilder(128);
                GetClassName(cur, sb, 128);
                string cls = sb.ToString();
                if (cls != "Progman" && cls != "WorkerW" && cls != "Shell_TrayWnd") {
                  return cls;
                }
              }
            }
          }
        }
      }
      cur = GetWindow(cur, GW_HWNDPREV);
    }
    return "";
  }

  public static bool IsWindowValid(long hwndVal) {
    if (hwndVal == 0) return false;
    return IsWindow(new IntPtr(hwndVal));
  }

  public static bool IsWindowShownAndUncloaked(long hwndVal) {
    if (hwndVal == 0) return false;
    IntPtr h = new IntPtr(hwndVal);
    if (!IsWindow(h) || !IsWindowVisible(h)) return false;
    int cloaked = 0;
    if (DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) {
      return false;
    }
    RECT rc;
    if (GetWindowRect(h, out rc)) {
      if ((rc.Right - rc.Left) < 80 || (rc.Bottom - rc.Top) < 80) return false;
    }
    return true;
  }

  public static bool IsWindowMinimized(long hwndVal) {
    if (hwndVal == 0) return false;
    IntPtr h = new IntPtr(hwndVal);
    return IsWindow(h) && IsIconic(h);
  }

  private static void PulseHarmlessInputUnlock() {
    // 向输入流发送一对未分配虚拟键码 (0xE8) 按下+抬起，用于合法解除后台进程 Foreground Lock
    // 对 Chrome、资源管理器等前景应用无菜单激活或快捷键副作用
    INPUT[] inputs = new INPUT[2];
    inputs[0].type = INPUT_KEYBOARD;
    inputs[0].U.ki.wVk = VK_UNASSIGNED_UNLOCK;
    inputs[0].U.ki.dwFlags = 0;
    inputs[1].type = INPUT_KEYBOARD;
    inputs[1].U.ki.wVk = VK_UNASSIGNED_UNLOCK;
    inputs[1].U.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static long GetTabHwnd(object shellWin) {
    if (shellWin == null) return 0;
    try {
      var sp = shellWin as IServiceProviderCom;
      if (sp == null) return 0;
      Guid sid = SID_STopLevelBrowser;
      Guid iid = IID_IShellBrowser;
      object browserObj;
      int hr = sp.QueryService(ref sid, ref iid, out browserObj);
      if (hr != 0 || browserObj == null) return 0;
      var sb = browserObj as IShellBrowserCom;
      if (sb == null) return 0;
      IntPtr tabHwnd;
      int hr2 = sb.GetWindow(out tabHwnd);
      return hr2 == 0 ? tabHwnd.ToInt64() : 0;
    } catch {
      return 0;
    }
  }

  public static bool IsTabActive(long topHwndVal, long tabHwndVal) {
    if (topHwndVal == 0) return false;
    if (tabHwndVal == 0 || tabHwndVal == topHwndVal) return true;
    IntPtr tabHwnd = new IntPtr(tabHwndVal);
    if (!IsWindow(tabHwnd)) return false;
    int style = GetWindowLong(tabHwnd, GWL_STYLE);
    return (style & WS_VISIBLE) != 0;
  }

  private static string QueryAssocStr(string ext, uint strType) {
    try {
      uint len = 0;
      AssocQueryString(0, strType, ext, "open", null, ref len);
      if (len == 0) return "";
      var sb = new StringBuilder((int)len);
      uint hr = AssocQueryString(0, strType, ext, "open", sb, ref len);
      if (hr != 0) return "";
      return (sb.ToString() ?? "").Trim();
    } catch {
      return "";
    }
  }

  public static string GetAssocProcName(string filePath) {
    try {
      string ext = System.IO.Path.GetExtension(filePath);
      if (string.IsNullOrEmpty(ext)) return "";
      string exePath = QueryAssocStr(ext, 2); // ASSOCSTR_EXECUTABLE
      if (!string.IsNullOrEmpty(exePath)) {
        return System.IO.Path.GetFileNameWithoutExtension(exePath) ?? "";
      }
      // UWP / 现代打包应用无传统 exe 关联路径时，回退探测 ASSOCSTR_APPID(23)
      string appId = QueryAssocStr(ext, 23);
      if (!string.IsNullOrEmpty(appId)) {
        string low = appId.ToLowerInvariant();
        if (low.Contains("windows.photos")) return "Photos";
        if (low.Contains("zunemusic") || low.Contains("media.player")) return "Media.Player";
        if (low.Contains("zunevideo")) return "Video.UI";
        if (low.Contains("windowsnotepad")) return "Notepad";
      }
      return "";
    } catch {
      return "";
    }
  }

  public static AppWindowInfo[] ListTopAppWindows() {
    var list = new List<AppWindowInfo>();
    var procCache = new Dictionary<int, string>();
    IntPtr fgHwnd = GetForegroundWindow();

    EnumWindows((hWnd, lParam) => {
      try {
        bool vis = IsWindowVisible(hWnd);
        bool minimized = IsIconic(hWnd);
        if (!vis && !minimized) return true;

        int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
        bool isTool = (ex & WS_EX_TOOLWINDOW) != 0;
        bool isApp = (ex & WS_EX_APPWINDOW) != 0;
        if (isTool && !isApp) return true;

        var clsSb = new StringBuilder(128);
        GetClassName(hWnd, clsSb, 128);
        string cls = clsSb.ToString();
        if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" ||
            cls == "Shell_SecondaryTrayWnd" || cls == "NotifyIconOverflowWindow" ||
            cls == "EdgeUiInputTopWndClass" || cls == "DummyDWMListenerWindow" ||
            cls == "ForegroundStaging" || cls == "MultitaskingViewFrame") {
          return true;
        }

        int cloaked = 0;
        if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, 4) != 0) {
          cloaked = 0;
        }

        int w = 0, h = 0;
        RECT rc;
        if (GetWindowRect(hWnd, out rc)) {
          w = rc.Right - rc.Left;
          h = rc.Bottom - rc.Top;
        }
        if (!minimized && (w < 40 || h < 40)) return true;

        int titleLen = GetWindowTextLength(hWnd);
        string title = "";
        if (titleLen > 0) {
          var tSb = new StringBuilder(Math.Min(titleLen + 1, 512));
          GetWindowText(hWnd, tSb, tSb.Capacity);
          title = tSb.ToString();
        }
        if (string.IsNullOrEmpty(title) && cloaked != 0 && !minimized) return true;

        uint pidU = 0;
        GetWindowThreadProcessId(hWnd, out pidU);
        int pid = (int)pidU;
        string procName = "";
        if (pid > 0) {
          if (!procCache.TryGetValue(pid, out procName)) {
            try {
              using (var p = Process.GetProcessById(pid)) {
                procName = p.ProcessName ?? "";
              }
            } catch {
              procName = "";
            }
            procCache[pid] = procName;
          }
        }

        list.Add(new AppWindowInfo {
          Hwnd = hWnd.ToInt64(),
          Pid = pid,
          ProcName = procName,
          ClassName = cls,
          Title = title,
          IsVisible = vis && cloaked == 0 && (minimized || (w >= 80 && h >= 80)),
          IsMinimized = minimized,
          Cloaked = cloaked,
          IsFg = (hWnd == fgHwnd),
          Width = w,
          Height = h
        });
      } catch {
      }
      return true;
    }, IntPtr.Zero);

    return list.ToArray();
  }

  public static void ShellOpenDirectory(string dirPath) {
    PulseHarmlessInputUnlock();
    AllowSetForegroundWindow(ASFW_ANY);
    var psi = new ProcessStartInfo();
    psi.FileName = dirPath;
    psi.UseShellExecute = true;
    psi.Verb = "open";
    psi.WindowStyle = ProcessWindowStyle.Normal;
    Process.Start(psi);
  }

  public static ShellLaunchResult ShellOpenFile(string filePath) {
    PulseHarmlessInputUnlock();
    AllowSetForegroundWindow(ASFW_ANY);
    string ext = System.IO.Path.GetExtension(filePath) ?? "";
    string assocProc = GetAssocProcName(filePath);
    string assocFriendly = !string.IsNullOrEmpty(ext) ? QueryAssocStr(ext, 4) : "";
    string assocAppId = !string.IsNullOrEmpty(ext) ? QueryAssocStr(ext, 23) : "";
    var psi = new ProcessStartInfo();
    psi.FileName = filePath;
    string dir = System.IO.Path.GetDirectoryName(filePath);
    if (!string.IsNullOrEmpty(dir)) {
      psi.WorkingDirectory = dir;
    }
    psi.UseShellExecute = true;
    psi.Verb = "open";
    psi.WindowStyle = ProcessWindowStyle.Normal;
    int pid = 0;
    string procName = "";
    Process proc = Process.Start(psi);
    if (proc != null) {
      try { pid = proc.Id; } catch {}
      try { procName = proc.ProcessName ?? ""; } catch {}
      try { proc.Dispose(); } catch {}
    }
    return new ShellLaunchResult {
      Pid = pid,
      ProcName = procName,
      AssocProcName = assocProc,
      AssocFriendlyName = assocFriendly,
      AssocAppId = assocAppId
    };
  }

  public static bool ForceForegroundWindow(long hwndVal) {
    return ForceForegroundWindow(hwndVal, false);
  }

  public static bool ForceForegroundWindow(long hwndVal, bool forceZOrder) {
    if (hwndVal == 0) return false;
    IntPtr targetHwnd = new IntPtr(hwndVal);
    if (!IsWindow(targetHwnd)) return false;

    EnsureMessageQueue();

    // 若最小化则按原状态还原（保留原有最大化），否则确保可见
    if (IsIconic(targetHwnd)) {
      ShowWindow(targetHwnd, SW_RESTORE);
    } else {
      ShowWindow(targetHwnd, SW_SHOW);
    }

    AllowSetForegroundWindow(ASFW_ANY);

    // 第 1 梯队：附加前景线程与目标窗口线程输入队列，直接置前
    IntPtr fgHwnd = GetForegroundWindow();
    uint fgTid = fgHwnd != IntPtr.Zero ? GetWindowThreadProcessId(fgHwnd, IntPtr.Zero) : 0;
    uint targetTid = GetWindowThreadProcessId(targetHwnd, IntPtr.Zero);
    uint curTid = GetCurrentThreadId();

    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attachedFg = AttachThreadInput(curTid, fgTid, true);
      }
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = AttachThreadInput(curTid, targetTid, true);
      }
      BringWindowToTop(targetHwnd);
      SetForegroundWindow(targetHwnd);
      SetActiveWindow(targetHwnd);
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }

    bool obscured = FindObscuringWindowClass(hwndVal).Length > 0;
    if (GetForegroundWindow() == targetHwnd && !obscured && !forceZOrder) {
      return true;
    }

    // 第 2 梯队：零副作用输入解锁 Foreground Lock 后再次 SetForegroundWindow
    if (GetForegroundWindow() != targetHwnd) {
      PulseHarmlessInputUnlock();
      BringWindowToTop(targetHwnd);
      SetForegroundWindow(targetHwnd);
      obscured = FindObscuringWindowClass(hwndVal).Length > 0;
      if (GetForegroundWindow() == targetHwnd && !obscured && !forceZOrder) {
        return true;
      }
    }

    // 第 3 梯队兜底 / 强制 Z-Order 抬升：微秒级成对 TOPMOST -> NOTOPMOST（绝不残留置顶属性）+ 焦点补切
        bool wasTop=(GetWindowLong(targetHwnd,GWL_EXSTYLE)&WS_EX_TOPMOST)!=0;
        if(!wasTop){
          SetWindowPos(targetHwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
          SetWindowPos(targetHwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        }
    SwitchToThisWindow(targetHwnd, true);
    BringWindowToTop(targetHwnd);
    SetForegroundWindow(targetHwnd);

    // 二次防线：确保绝对不残留 WS_EX_TOPMOST

    return GetForegroundWindow() == targetHwnd && FindObscuringWindowClass(hwndVal).Length == 0;
  }
}
"@

  $script:ShellApp = $null

  function Get-ShellApp {
    if ($null -eq $script:ShellApp) {
      $script:ShellApp = New-Object -ComObject Shell.Application
    }
    return $script:ShellApp
  }

  function Normalize-DirPath([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return '' }
    $full = [System.IO.Path]::GetFullPath($p)
    if ($full.Length -gt 3) {
      $full = $full.TrimEnd('\', '/')
    }
    return $full
  }

  function Get-ExplorerWindowPath($win) {
    try {
      $doc = $win.Document
      if ($doc -and $doc.Folder -and $doc.Folder.Self -and $doc.Folder.Self.Path) {
        return Normalize-DirPath ([string]$doc.Folder.Self.Path)
      }
    } catch {}
    try {
      $url = [string]$win.LocationURL
      if ($url -and $url.StartsWith('file:///', [System.StringComparison]::OrdinalIgnoreCase)) {
        $raw = $url.Substring(8)
        try {
          $decoded = [System.Uri]::UnescapeDataString($raw)
        } catch {
          $decoded = $raw
        }
        $localPath = $decoded -replace '/', '\'
        if ($localPath) {
          return Normalize-DirPath $localPath
        }
      } elseif ($url -and $url.StartsWith('file:', [System.StringComparison]::OrdinalIgnoreCase)) {
        $uri = New-Object System.Uri($url)
        return Normalize-DirPath $uri.LocalPath
      }
    } catch {}
    return ''
  }

  function Find-MatchingExplorerWindows([string]$targetDirNorm) {
    $shell = Get-ShellApp
    $allEntries = @()
    try {
      $wins = $shell.Windows()
    } catch {
      $script:ShellApp = $null
      $shell = Get-ShellApp
      $wins = $shell.Windows()
    }

    # 统计每个顶层 CabinetWClass 窗口包含的标签页数量
    $tabCounts = @{}
    foreach ($w in $wins) {
      try {
        $topHwnd = [int64]$w.HWND
        if ($topHwnd -eq 0) { continue }
        if ($tabCounts.ContainsKey($topHwnd)) {
          $tabCounts[$topHwnd] = $tabCounts[$topHwnd] + 1
        } else {
          $tabCounts[$topHwnd] = 1
        }
        $fp = Get-ExplorerWindowPath $w
        if (-not $fp) { continue }
        if ($fp -ieq $targetDirNorm) {
          $tabHwnd = [NativeWindowHelper]::GetTabHwnd($w)
          $allEntries += [pscustomobject]@{
            Window   = $w
            TopHwnd  = $topHwnd
            TabHwnd  = $tabHwnd
            TabCount = 1
            IsActive = $false
          }
        }
      } catch {}
    }

    foreach ($entry in $allEntries) {
      $cnt = $tabCounts[$entry.TopHwnd]
      $entry.TabCount = $cnt
      # 若该顶层窗口仅 1 个标签页，则它必然是当前激活标签页；多标签页时按 WS_VISIBLE 精准判定
      if ($cnt -le 1) {
        $entry.IsActive = $true
      } else {
        $entry.IsActive = [NativeWindowHelper]::IsTabActive($entry.TopHwnd, $entry.TabHwnd)
      }
    }
    return $allEntries
  }

  function Pick-BestExplorerWindow($candidates, [bool]$activeOnly) {
    if (-not $candidates) { return $null }
    $arr = @($candidates)
    if ($arr.Count -eq 0) { return $null }
    $pool = if ($activeOnly) { @($arr | Where-Object { $_.IsActive }) } else { $arr }
    if ($pool.Count -eq 0) { return $null }
    # 若存在多个同目录可见窗口，优先选前台或最新创建的（靠后）
    $fg = [NativeWindowHelper]::GetForegroundHwnd()
    foreach ($m in $pool) {
      if ($m.TopHwnd -eq $fg) { return $m }
    }
    return $pool[$pool.Count - 1]
  }

  function Test-ItemIsSelected($doc, [string]$targetFullPath, [string]$fileName) {
    try {
      $sel = $doc.SelectedItems()
      if ($null -eq $sel -or $sel.Count -eq 0) { return $false }
      foreach ($s in $sel) {
        if ($s.Path -and ($s.Path -ieq $targetFullPath)) { return $true }
        if ($s.Name -and ($s.Name -ieq $fileName)) { return $true }
      }
    } catch {}
    return $false
  }

  function Get-SelectedCount($doc) {
    try {
      $sel = $doc.SelectedItems()
      if ($null -eq $sel) { return 0 }
      return [int]$sel.Count
    } catch {
      return 0
    }
  }

  function Handle-RevealRequest($req) {
    $op = if ($req.op) { [string]$req.op } else { 'reveal' }

    # 原子操作 1：瞬时置前指定 HWND（零睡眠、零磁盘 I/O，带 Z-Order 遮挡实测与强制抬升）
    if ($op -eq 'activate') {
      $hwnd = [int64]$req.hwnd
      $forceZ = [bool]$req.forceZOrder
      if ($hwnd -eq 0 -or -not [NativeWindowHelper]::IsWindowValid($hwnd)) {
        return @{ hwnd = $hwnd; valid = $false; visible = $false; cloaked = -1; fgOk = $false; obscuredBy = '' }
      }
      $fgOk = [NativeWindowHelper]::ForceForegroundWindow($hwnd, $forceZ)
      $vis = [NativeWindowHelper]::IsWindowShownAndUncloaked($hwnd)
      $clk = [NativeWindowHelper]::GetCloaked($hwnd)
      $obs = [NativeWindowHelper]::FindObscuringWindowClass($hwnd)
      $curFg = [NativeWindowHelper]::GetForegroundHwnd()
      return @{
        hwnd       = $hwnd
        valid      = $true
        visible    = $vis
        cloaked    = $clk
        width      = [NativeWindowHelper]::GetWindowWidth($hwnd)
        height     = [NativeWindowHelper]::GetWindowHeight($hwnd)
        obscuredBy = $obs
        fgOk       = $fgOk
        isFg       = ($curFg -eq $hwnd)
        curFg      = $curFg
        fgClass    = [NativeWindowHelper]::GetWindowClass($curFg)
      }
    }

    # 原子操作 2：极速前景与 Z-Order 核验（未在前台或被其他窗口遮挡时自动补抬，零睡眠）
    if ($op -eq 'check-fg') {
      $hwnd = [int64]$req.hwnd
      $reassert = [bool]$req.reassert
      if ($hwnd -eq 0 -or -not [NativeWindowHelper]::IsWindowValid($hwnd)) {
        return @{ hwnd = $hwnd; valid = $false; isFg = $false; fgOk = $false; visible = $false; cloaked = -1; obscuredBy = '' }
      }
      $curFg = [NativeWindowHelper]::GetForegroundHwnd()
      $isFg = ($curFg -eq $hwnd)
      $obs = [NativeWindowHelper]::FindObscuringWindowClass($hwnd)
      $vis = [NativeWindowHelper]::IsWindowShownAndUncloaked($hwnd)
      $fgOk = ($isFg -and [string]::IsNullOrEmpty($obs) -and $vis)
      $reasserted = $false
      if ((-not $fgOk) -and $reassert) {
        $reasserted = $true
        $fgOk = [NativeWindowHelper]::ForceForegroundWindow($hwnd, $true)
        $curFg = [NativeWindowHelper]::GetForegroundHwnd()
        $isFg = ($curFg -eq $hwnd)
        $obs = [NativeWindowHelper]::FindObscuringWindowClass($hwnd)
        $vis = [NativeWindowHelper]::IsWindowShownAndUncloaked($hwnd)
      }
      return @{
        hwnd       = $hwnd
        valid      = $true
        visible    = $vis
        cloaked    = [NativeWindowHelper]::GetCloaked($hwnd)
        width      = [NativeWindowHelper]::GetWindowWidth($hwnd)
        height     = [NativeWindowHelper]::GetWindowHeight($hwnd)
        obscuredBy = $obs
        isFg       = $isFg
        fgOk       = $fgOk
        reasserted = $reasserted
        curFg      = $curFg
        fgClass    = [NativeWindowHelper]::GetWindowClass($curFg)
      }
    }

    # 原子操作 3：瞬时枚举匹配指定目录的 Explorer 窗口快照（零睡眠、零磁盘 I/O）
    if ($op -eq 'snapshot') {
      $dirNorm = Normalize-DirPath ([string]$req.dirNorm)
      if (-not $dirNorm) {
        return @{ dirNorm = ''; fgHwnd = [NativeWindowHelper]::GetForegroundHwnd(); matches = @() }
      }
      $fgHwnd = [NativeWindowHelper]::GetForegroundHwnd()
      $entries = @(Find-MatchingExplorerWindows $dirNorm)
      $list = @()
      foreach ($e in $entries) {
        $list += @{
          hwnd        = $e.TopHwnd
          tabHwnd     = $e.TabHwnd
          key         = "$($e.TopHwnd):$($e.TabHwnd)"
          tabCount    = $e.TabCount
          isActive    = [bool]$e.IsActive
          isVisible   = [NativeWindowHelper]::IsWindowShownAndUncloaked($e.TopHwnd)
          isMinimized = [NativeWindowHelper]::IsWindowMinimized($e.TopHwnd)
          isFg        = ($e.TopHwnd -eq $fgHwnd)
        }
      }
      return @{
        dirNorm = $dirNorm
        fgHwnd  = $fgHwnd
        matches = $list
      }
    }

    # 原子操作 4：瞬时单拍高亮并滚动目标文件（零睡眠，所有等待/巩固由 Node.js 非阻塞编排）
    if ($op -eq 'select-once') {
      $dirNorm = Normalize-DirPath ([string]$req.dirNorm)
      $targetFull = [string]$req.fullPath
      $fileName = [string]$req.fileName
      $targetHwnd = if ($req.hwnd) { [int64]$req.hwnd } else { [int64]0 }
      $targetTab = if ($req.tabHwnd) { [int64]$req.tabHwnd } else { [int64]0 }
      $consolidate = [bool]$req.consolidate
      $scanAll = [bool]$req.scanAll

      $entries = @(Find-MatchingExplorerWindows $dirNorm)
      $match = $null
      if ($targetHwnd -ne 0) {
        foreach ($e in $entries) {
          if ($e.TopHwnd -eq $targetHwnd -and ($targetTab -eq 0 -or $e.TabHwnd -eq $targetTab)) {
            $match = $e
            break
          }
        }
        if ($null -eq $match) {
          foreach ($e in $entries) {
            if ($e.TopHwnd -eq $targetHwnd) { $match = $e; break }
          }
        }
      }
      if ($null -eq $match) {
        $match = Pick-BestExplorerWindow $entries $true
      }
      if ($null -eq $match) {
        return @{ foundWindow = $false; ready = $false; selectedOk = $false; userChanged = $false; itemCount = 0 }
      }

      try {
        $doc = $match.Window.Document
        if ($null -eq $doc -or $null -eq $doc.Folder) {
          return @{ foundWindow = $true; ready = $false; selectedOk = $false; userChanged = $false; itemCount = 0 }
        }
        $stillDir = Get-ExplorerWindowPath $match.Window
        if ($stillDir -ine $dirNorm) {
          return @{ foundWindow = $false; ready = $false; selectedOk = $false; userChanged = $true; itemCount = 0 }
        }

        if ($consolidate) {
          $selCount = Get-SelectedCount $doc
          $stillTarget = Test-ItemIsSelected $doc $targetFull $fileName
          if ($selCount -gt 0 -and -not $stillTarget) {
            # 用户已手动改选其他文件，绝不打扰
            return @{ foundWindow = $true; ready = $true; selectedOk = $false; userChanged = $true; itemCount = 0 }
          }
        }

        $folderItem = $doc.Folder.ParseName($fileName)
        if ($null -eq $folderItem -and $scanAll) {
          foreach ($cand in $doc.Folder.Items()) {
            if ($cand.Path -and ($cand.Path -ieq $targetFull)) {
              $folderItem = $cand
              break
            }
          }
        }
        if ($null -eq $folderItem) {
          return @{ foundWindow = $true; ready = $false; selectedOk = $false; userChanged = $false; itemCount = 0 }
        }

        if (-not $consolidate -and (Test-ItemIsSelected $doc $targetFull $fileName)) {
          # 首次定位若已选中则先清选再重选，强制 DirectUI 触发 EnsureVisible 滚动
          $doc.SelectItem($folderItem, 0)
        }
        # 0x1D = SVSI_SELECT(1) | SVSI_DESELECTOTHERS(4) | SVSI_ENSUREVISIBLE(8) | SVSI_FOCUSED(16)
        $doc.SelectItem($folderItem, 0x1D)
        $isSel = Test-ItemIsSelected $doc $targetFull $fileName
        $itemCount = 0
        if (-not $consolidate) {
          try { $itemCount = [int]$doc.Folder.Items().Count } catch {}
        }
        return @{
          foundWindow = $true
          ready       = $true
          selectedOk  = [bool]$isSel
          userChanged = $false
          itemCount   = $itemCount
        }
      } catch {
        return @{ foundWindow = $true; ready = $false; selectedOk = $false; userChanged = $false; itemCount = 0 }
      }
    }

    # 原子操作 5：原生 ShellExecuteW 直开目录（彻底免疫逗号、%、&、^ 与盘符根反斜杠转义陷阱）
    if ($op -eq 'shell-open') {
      $dirNorm = Normalize-DirPath ([string]$req.dirNorm)
      if (-not $dirNorm -or -not [System.IO.Directory]::Exists($dirNorm)) {
        throw "目录不存在或硬盘未连接"
      }
      [NativeWindowHelper]::ShellOpenDirectory($dirNorm)
      return @{ launched = $true; dirNorm = $dirNorm }
    }

    # 原子操作 6：原生 ShellExecuteW 使用系统默认关联程序直接打开文件（返回 PID 与关联进程名供置前跟踪）
    if ($op -eq 'shell-open-file') {
      $filePath = [string]$req.filePath
      if (-not $filePath -or -not [System.IO.File]::Exists($filePath)) {
        throw "目标文件不存在或硬盘未连接"
      }
      $res = [NativeWindowHelper]::ShellOpenFile($filePath)
      return @{
        launched          = $true
        filePath          = $filePath
        launchedPid       = [int]$res.Pid
        launchedProc      = [string]$res.ProcName
        assocProcName     = [string]$res.AssocProcName
        assocFriendlyName = [string]$res.AssocFriendlyName
        assocAppId        = [string]$res.AssocAppId
      }
    }

    # 原子操作 6b：瞬时枚举当前桌面顶层应用窗口快照（用于捕获直接打开的新窗口或复用单实例窗口）
    if ($op -eq 'app-snapshot') {
      $fgHwnd = [NativeWindowHelper]::GetForegroundHwnd()
      $wins = [NativeWindowHelper]::ListTopAppWindows()
      $list = New-Object System.Collections.Generic.List[object]
      foreach ($w in $wins) {
        $list.Add(@{
          hwnd        = [int64]$w.Hwnd
          pid         = [int]$w.Pid
          procName    = [string]$w.ProcName
          className   = [string]$w.ClassName
          title       = [string]$w.Title
          isVisible   = [bool]$w.IsVisible
          isMinimized = [bool]$w.IsMinimized
          cloaked     = [int]$w.Cloaked
          isFg        = [bool]$w.IsFg
          width       = [int]$w.Width
          height      = [int]$w.Height
        })
      }
      return @{
        fgHwnd  = $fgHwnd
        windows = @($list.ToArray())
      }
    }

    # 原子操作 6c：为便携浏览器门户窗口注入点对点高清原生 HICON（破除 Chromium --app 16dip 糊图限制）
    if ($op -eq 'set-window-icon') {
      $icoPath = [string]$req.icoPath
      $targetExe = [string]$req.exePath
      $titleKw = if ($req.titleKeyword) { [string]$req.titleKeyword } else { '个人图书馆' }
      $updated = [NativeWindowHelper]::SetPortableBrowserIcon($icoPath, $targetExe, $titleKw)
      return @{ updated = [int]$updated }
    }

    # 原子操作 7：校验路径及其沿途父目录（至 rootPath 止）是否存在 Hidden/System 属性
    if ($op -eq 'check-attr') {
      $targetPath = [string]$req.targetPath
      $rootPath = Normalize-DirPath ([string]$req.rootPath)
      $skipHidden = if ($null -ne $req.skipHidden) { [bool]$req.skipHidden } else { $true }
      $skipSystem = if ($null -ne $req.skipSystem) { [bool]$req.skipSystem } else { $true }
      $blocked = $false
      if (-not $targetPath) { return @{ exists = $false; blocked = $true } }
      $cur = $targetPath.TrimEnd('\')
      $rootTrimmed = if ($rootPath) { $rootPath.TrimEnd('\') } else { '' }
      $exists = [System.IO.File]::Exists($cur) -or [System.IO.Directory]::Exists($cur)
        if (-not $exists) { return @{ exists = $false; blocked = $true } }
      $guard = 0
        $reached=$false
        while ($cur -and $guard++ -lt 256) {
            if ($cur.Length -le 2) { $reached = ($cur -ieq $rootTrimmed); break }
        try {
          $attr = [System.IO.File]::GetAttributes($cur)
          $isH = (($attr -band [System.IO.FileAttributes]::Hidden) -ne 0)
          $isS = (($attr -band [System.IO.FileAttributes]::System) -ne 0)
          if (($skipHidden -and $isH) -or ($skipSystem -and $isS)) {
            $blocked = $true
            break
          }
        } catch {
          $blocked = $true
          break
        }
            if ($rootTrimmed -and ($cur -ieq $rootTrimmed)) { $reached=$true; break }
        $parent = [System.IO.Path]::GetDirectoryName($cur)
        if (-not $parent -or $parent -ieq $cur) { break }
        $cur = $parent.TrimEnd('\')
      }
        return @{ exists = $true; blocked = ($blocked -or (-not $reached)) }
    }

    # 原子操作 8：极速原生枚举目录直属子项，自动过滤 Hidden / System 并按原生 StrCmpLogicalW 排序
    if ($op -eq 'list-dir') {
      $dirNorm = Normalize-DirPath ([string]$req.dirNorm)
      $skipHidden = if ($null -ne $req.skipHidden) { [bool]$req.skipHidden } else { $true }
      $skipSystem = if ($null -ne $req.skipSystem) { [bool]$req.skipSystem } else { $true }
      $maxItems = if ($req.maxItems) { [int]$req.maxItems } else { 5000 }
      if (-not $dirNorm -or -not [System.IO.Directory]::Exists($dirNorm)) {
        throw "目录不存在或硬盘未连接"
      }
      $di = New-Object System.IO.DirectoryInfo($dirNorm)
      $visibleInfos = New-Object 'System.Collections.Generic.List[System.IO.FileSystemInfo]'
      $hiddenSkipped = 0
      foreach ($entry in $di.EnumerateFileSystemInfos()) {
        try {
          $attr = $entry.Attributes
                    if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
          $isH = (($attr -band [System.IO.FileAttributes]::Hidden) -ne 0)
          $isS = (($attr -band [System.IO.FileAttributes]::System) -ne 0)
          if (($skipHidden -and $isH) -or ($skipSystem -and $isS)) {
            $hiddenSkipped++
            continue
          }
          $visibleInfos.Add($entry)
        } catch {
          continue
        }
      }
      $sortedInfos = [NativeWindowHelper]::SortDirEntries($visibleInfos.ToArray())
      $list = New-Object System.Collections.Generic.List[object]
      $truncated = $false
      $epoch = New-Object DateTime(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
      foreach ($entry in $sortedInfos) {
        if ($list.Count -ge $maxItems) {
          $truncated = $true
          break
        }
        try {
          $isDir = (($entry.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)
          $size = if ($isDir) { [int64]0 } else { [int64]([System.IO.FileInfo]$entry).Length }
          $mtime = [int64](($entry.LastWriteTimeUtc - $epoch).TotalMilliseconds)
          $list.Add(@{
            rawName   = $entry.Name
            fullPath  = $entry.FullName
            isDir     = $isDir
            isFile    = (-not $isDir)
            sizeBytes = $size
            mtimeMs   = $mtime
          })
        } catch {
          continue
        }
      }
      return @{
        dirNorm        = $dirNorm
        entries        = @($list.ToArray())
        hiddenSkipped  = $hiddenSkipped
        truncated      = $truncated
        sortedByNative = $true
      }
    }

    # 原子操作 9：使用系统原生 shlwapi.dll!StrCmpLogicalW 对字符串列表瞬时排序
    if ($op -eq 'sort-strings') {
      $arr = if ($null -ne $req.strings) {
        [string[]]@($req.strings | ForEach-Object { [string]$_ })
      } else {
        [string[]]@()
      }
      $sorted = [NativeWindowHelper]::SortLogicalStrings($arr)
      return @{ sorted = @($sorted) }
    }

    throw "未知原子指令：$op"
  }

  # 常驻行协议模式：stdin 逐行接收 UTF-8 JSON，stdout 逐行返回 UTF-8 JSON
  [NativeWindowHelper]::EnsureMessageQueue()
  [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::Out.WriteLine('{"ready":true}')
  [Console]::Out.Flush()

  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    $req = $null
    try {
      $req = $trimmed | ConvertFrom-Json
      $detail = Handle-RevealRequest $req
      $resp = @{ id = $req.id; ok = $true; detail = $detail } | ConvertTo-Json -Depth 5 -Compress
    } catch {
      $reqId = if ($req -and $req.id) { $req.id } else { '' }
      $resp = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    }
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  }
  exit 0
}

if ($Action -eq 'scan-daemon') {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class ScanFastNative : IComparer<string> {
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  public static extern int StrCmpLogicalW(string psz1, string psz2);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool GetVolumeInformation(
    string lpRootPathName,
    StringBuilder lpVolumeNameBuffer,
    int nVolumeNameSize,
    out uint lpVolumeSerialNumber,
    out uint lpMaximumComponentLength,
    out uint lpFileSystemFlags,
    StringBuilder lpFileSystemNameBuffer,
    int nFileSystemNameSize
  );

  public int Compare(string x, string y) {
    return StrCmpLogicalW(x ?? "", y ?? "");
  }

  public static string[] SortStrings(string[] input) {
    if (input == null || input.Length <= 1) return input ?? new string[0];
    string[] copy = (string[])input.Clone();
    Array.Sort(copy, new ScanFastNative());
    return copy;
  }

  public static string GetSerialHex(string root) {
    uint serial = 0, maxComp = 0, flags = 0;
    var vol = new StringBuilder(261);
    var fs = new StringBuilder(261);
    if (GetVolumeInformation(root, vol, vol.Capacity, out serial, out maxComp, out flags, fs, fs.Capacity)) {
      return serial.ToString("X8");
    }
    return "";
  }
}
"@

  $drawingLoaded = $false
  $jpegCodecCached = $null
  $hiddenAttr = [System.IO.FileAttributes]::Hidden
  $systemAttr = [System.IO.FileAttributes]::System
  $dirAttr = [System.IO.FileAttributes]::Directory
  $reparseAttr = [System.IO.FileAttributes]::ReparsePoint
  $epoch = New-Object System.DateTime(1970, 1, 1, 0, 0, 0, [System.DateTimeKind]::Utc)

  function Handle-ScanRequest($req) {
    $op = [string]$req.op

    if ($op -eq 'drives') {
      $out = @()
      foreach ($di in [System.IO.DriveInfo]::GetDrives()) {
        if (-not $di.IsReady) { continue }
        $dt = [string]$di.DriveType
        if ($dt -ne 'Fixed' -and $dt -ne 'Removable') { continue }
        $root = [string]$di.Name
        $serial = ''
        try { $serial = [ScanFastNative]::GetSerialHex($root) } catch {}
        $out += [ordered]@{
          root         = $root
          driveLetter  = $root.Substring(0, 1).ToUpperInvariant()
          ready        = $true
          driveType    = $dt
          volumeLabel  = [string]$di.VolumeLabel
          volumeSerial = $serial
          driveFormat  = [string]$di.DriveFormat
          totalBytes   = [int64]$di.TotalSize
          freeBytes    = [int64]$di.AvailableFreeSpace
          usedBytes    = [int64]($di.TotalSize - $di.AvailableFreeSpace)
        }
      }
      return @{ drives = @($out) }
    }

    if ($op -eq 'check-paths-hidden') {
      $hiddenPaths = New-Object 'System.Collections.Generic.List[string]'
      foreach ($p in @($req.paths)) {
        $ps = [string]$p
        if (-not $ps) { continue }
        try {
          $attrs = [System.IO.File]::GetAttributes($ps)
          if ((($attrs -band $hiddenAttr) -ne 0) -or (($attrs -band $systemAttr) -ne 0)) {
            $hiddenPaths.Add($ps)
          }
            } catch { throw }
      }
      return @{ hiddenPaths = @($hiddenPaths) }
    }

    if ($op -eq 'dir-hidden') {
      $hiddenPaths = New-Object 'System.Collections.Generic.List[string]'
      foreach ($dirPath in @($req.dirs)) {
        $dp = [string]$dirPath
        if (-not $dp) { continue }
        try {
          $di = New-Object System.IO.DirectoryInfo($dp)
                if (-not $di.Exists) { throw '目录已断开或不可访问' }
          foreach ($entry in $di.EnumerateFileSystemInfos()) {
            $attrs = $entry.Attributes
                    if (($attrs -band ($hiddenAttr -bor $systemAttr -bor $reparseAttr)) -ne 0) {
              if ($entry.Name -ine 'desktop.ini') {
                $hiddenPaths.Add($entry.FullName)
              }
            }
          }
            } catch { throw }
      }
      return @{ hiddenPaths = @($hiddenPaths) }
    }

    if ($op -eq 'stats') {
      $excludeSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
      foreach ($n in @($req.excludeNames)) { if ($n) { [void]$excludeSet.Add([string]$n) } }
      foreach ($ph in @($req.ignorePlaceholderNames)) { if ($ph) { [void]$excludeSet.Add([string]$ph) } }
      $excludePatterns = @()
      foreach ($pat in @($req.excludeNamePatterns)) { if ($pat) { $excludePatterns += ([string]$pat).ToLowerInvariant() } }

      $map = @{}
      foreach ($targetPath in @($req.paths)) {
        $p = [string]$targetPath
        if (-not $p -or -not (Test-Path -LiteralPath $p)) { continue }
        $sizeBytes = [int64]0
        $fileCount = 0
        $dirCount = 0
        $latestTicks = [int64]0
        $stack = New-Object 'System.Collections.Generic.Stack[string]'
        $stack.Push($p)
        while ($stack.Count -gt 0) {
          $cur = $stack.Pop()
          try {
            $di = New-Object System.IO.DirectoryInfo($cur)
            foreach ($entry in $di.EnumerateFileSystemInfos()) {
              $attrs = $entry.Attributes
                            if (($attrs -band ($hiddenAttr -bor $systemAttr -bor $reparseAttr)) -ne 0) { continue }
                            $relativeBlocked=$false
                            foreach($relative in @($req.excludeRelativePaths)) {
                                if ($relative -and $entry.FullName.Substring(3).Replace('/', '\').TrimEnd('\') -ieq ([string]$relative).Replace('/', '\').Trim('\')) { $relativeBlocked=$true;break }
                            }
                            if ($relativeBlocked) {continue}
              if ($excludeSet.Contains($entry.Name)) { continue }
              if ($excludePatterns.Count -gt 0) {
                $lowName = $entry.Name.ToLowerInvariant()
                $hitPat = $false
                foreach ($pat in $excludePatterns) {
                  if ($lowName.Contains($pat)) { $hitPat = $true; break }
                }
                if ($hitPat) { continue }
              }
              $utcTicks = $entry.LastWriteTimeUtc.Ticks
              if ($utcTicks -gt $latestTicks) { $latestTicks = $utcTicks }
              if (($attrs -band $dirAttr) -ne 0) {
                if (($attrs -band $reparseAttr) -ne 0) { continue }
                $dirCount++
                $stack.Push($entry.FullName)
              } else {
                $fileCount++
                $sizeBytes += ([System.IO.FileInfo]$entry).Length
              }
            }
                    } catch { throw }
        }
        $latestMs = if ($latestTicks -gt $epoch.Ticks) { [int64](($latestTicks - $epoch.Ticks) / 10000) } else { 0 }
        $map[$p] = [ordered]@{
          sizeBytes     = $sizeBytes
          fileCount     = $fileCount
          dirCount      = $dirCount
          latestMtimeMs = $latestMs
        }
      }
      return @{ stats = $map }
    }

    if ($op -eq 'thumbs') {
      if (-not $drawingLoaded) {
        Add-Type -AssemblyName System.Drawing
        $script:jpegCodecCached = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
          Where-Object { $_.MimeType -eq 'image/jpeg' } |
          Select-Object -First 1
        $script:drawingLoaded = $true
      }
      $generated = 0; $skipped = 0; $failed = 0; $errors = @()
      foreach ($task in @($req.tasks)) {
        $src = [string]$task.src
        $dst = [string]$task.dst
        $maxW = if ($task.maxWidth) { [int]$task.maxWidth } else { 260 }
        $maxH = if ($task.maxHeight) { [int]$task.maxHeight } else { 380 }
        $quality = if ($task.quality) { [int64]$task.quality } else { [int64]72 }
        try {
          if (-not (Test-Path -LiteralPath $src)) {
            $failed++; $errors += "Missing source: $src"; continue
          }
          $dstDir = [System.IO.Path]::GetDirectoryName($dst)
          if (-not (Test-Path -LiteralPath $dstDir)) {
            [void][System.IO.Directory]::CreateDirectory($dstDir)
          }
          if (-not $task.force -and (Test-Path -LiteralPath $dst)) {
            $srcTime = (Get-Item -LiteralPath $src).LastWriteTimeUtc
            $dstTime = (Get-Item -LiteralPath $dst).LastWriteTimeUtc
            $dstLen = (Get-Item -LiteralPath $dst).Length
            if ($dstLen -gt 0 -and $dstTime -ge $srcTime) {
              $skipped++; continue
            }
          }
          $bytes = [System.IO.File]::ReadAllBytes($src)
          $ms = New-Object System.IO.MemoryStream(, $bytes)
          $img = $null; $bmp = $null; $gfx = $null
          try {
            $img = [System.Drawing.Image]::FromStream($ms)
            try {
              if ($img.PropertyIdList -contains 274) {
                $oriProp = $img.GetPropertyItem(274)
                if ($oriProp -and $oriProp.Value -and $oriProp.Value.Length -ge 2) {
                  $oriVal = [BitConverter]::ToUInt16($oriProp.Value, 0)
                  switch ($oriVal) {
                    2 { $img.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipX) }
                    3 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }
                    4 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipX) }
                    5 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipX) }
                    6 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }
                    7 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipX) }
                    8 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }
                  }
                }
              }
            } catch {}
            $ratio = [Math]::Min(1.0, [Math]::Min($maxW / [double]$img.Width, $maxH / [double]$img.Height))
            $newW = [Math]::Max(1, [int][Math]::Round($img.Width * $ratio))
            $newH = [Math]::Max(1, [int][Math]::Round($img.Height * $ratio))
            $bmp = New-Object System.Drawing.Bitmap($newW, $newH)
            $bmp.SetResolution(72, 72)
            $gfx = [System.Drawing.Graphics]::FromImage($bmp)
            $gfx.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
            $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $gfx.Clear([System.Drawing.Color]::White)
            $gfx.DrawImage($img, 0, 0, $newW, $newH)
            $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
            $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)
            $bmp.Save($dst, $script:jpegCodecCached, $encParams)
            $encParams.Dispose()
            $generated++
          } finally {
            if ($gfx) { $gfx.Dispose() }
            if ($bmp) { $bmp.Dispose() }
            if ($img) { $img.Dispose() }
            if ($ms) { $ms.Dispose() }
          }
        } catch {
          $failed++; $errors += "Failed ($src): $($_.Exception.Message)"
        }
      }
      return @{ generated = $generated; skipped = $skipped; failed = $failed; errors = $errors }
    }

    if ($op -eq 'sort') {
      $rawArr = if ($null -ne $req.strings) {
        [string[]]@($req.strings | ForEach-Object { [string]$_ })
      } else {
        [string[]]@()
      }
      $sorted = [ScanFastNative]::SortStrings($rawArr)
      return @{ sorted = @($sorted) }
    }

    throw "Unknown scan-daemon op: $op"
  }

  [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::Out.WriteLine('{"ready":true}')
  [Console]::Out.Flush()

  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    $req = $null
    try {
      $req = $trimmed | ConvertFrom-Json
      if ($req.op -eq 'quit') {
        [Console]::Out.WriteLine('{"id":"quit","ok":true}')
        [Console]::Out.Flush()
        break
      }
      $detail = Handle-ScanRequest $req
      $resp = @{ id = $req.id; ok = $true; detail = $detail } | ConvertTo-Json -Depth 6 -Compress
    } catch {
      $reqId = if ($req -and $req.id) { $req.id } else { '' }
      $resp = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    }
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
  }
  exit 0
}
