#!/usr/bin/env node
/**
 * Wallpaper Engine 实景动态壁纸 2K 60fps 录制与独立窗口试看引擎（零第三方 npm 依赖）
 * - 纯 ASCII NTFS Directory Junction 零拷贝桥接：根治 WE CLI 中文路径乱码黑屏
 * - GPU Desktop Duplication (ddagrab) + NVENC/AMF/QSV/x264 自动优选编码
 * - 支持：
 *   1) 供 server.mjs 调用的「按需单录 2K 60fps 10 秒实景预览」与「WE 独立窗实时试看（不换桌面）」
 *   2) 独立 CLI 断点续录模式：node scripts/we-capture.mjs --batch [--limit N] [--only workshopId] [--duration 10] [--fps 60]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePortableFfmpegExe, resolvePortableFfprobeExe } from './runtime-paths.mjs';
import { normalizeLocalWinPath } from './lib-utils.mjs';
import { GALLERY_INDEX_SCHEMA, scanGalleryIndex, discoverWorkbenchMounts, resolveGalleryDiskPath } from './gallery.mjs';
import { resolveDiskPath } from './disk-id.mjs';
import { checkWorkbenchCoverage } from './guard.mjs';

export const WE_SCENE_PREVIEW_DIR_REL = '0.个人图书馆门户\\data\\we-scene-previews';
export const WE_SCENE_PREVIEW_NAME_RE = /^we_(?:f_[a-f0-9]{12}|\d{4,16})\.mp4$/i;
export const WE_CAPTURE_WINDOW_TITLE = 'PLP_SceneCap_2K';
export const WE_LIVE_PREVIEW_WINDOW_TITLE = 'PersonalLibrary_WE_LivePreview';

export const DEFAULT_CAPTURE_OPTIONS = Object.freeze({
  durationSec: 10,
  fps: 60,
  width: 2560,
  height: 1440,
  warmupMs: 2600,
  cq: 22,
  maxrate: '18M',
  bufsize: '28M',
  displayMode: 'auto'
});

const SAFE_VDD_TOKEN_RE = /^[A-Z0-9#&_\\-]+$/i;

/**
 * 探测本机是否已安装开源 Virtual Display Driver (MttVDD)，返回用于 CCD 精准匹配的设备路径令牌（如 ROOT#DISPLAY#0002）
 */
export function findVirtualDisplayAdapterToken() {
  const psScript = `
$dev = Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object {
  $_.Status -eq 'OK' -and (
    $_.FriendlyName -eq 'Virtual Display Driver' -or
    ($_.HardwareID -join ',') -match 'MttVDD'
  )
} | Select-Object -First 1
if ($dev -and $dev.InstanceId) { $dev.InstanceId.Replace('\\', '#') }
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 6000
  });
  const tok = String(r.stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
  return SAFE_VDD_TOKEN_RE.test(tok) ? tok : '';
}

/**
 * 零 UAC 精准启/停 Virtual Display Driver 虚拟副屏（Win32 CCD QueryDisplayConfig / SetDisplayConfig，绝不误伤物理显示器）
 */
export function setVirtualDisplayActive(enable, { vddToken = '' } = {}) {
  const tok = String(vddToken || '').trim() || findVirtualDisplayAdapterToken();
  if (!tok || !SAFE_VDD_TOKEN_RE.test(tok)) {
    return { ok: false, error: '未检测到可用的 Virtual Display Driver (MttVDD)', vddToken: '' };
  }
  const enableLiteral = enable ? '$true' : '$false';
  const psScript = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class PlpCcdVdd {
  private const uint QDC_ALL_PATHS = 0x00000001;
  private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001;
  private const uint SDC_APPLY = 0x00000080;
  private const uint SDC_USE_SUPPLIED_DISPLAY_CONFIG = 0x00000020;
  private const uint SDC_ALLOW_CHANGES = 0x00000400;
  private const uint SDC_SAVE_TO_DATABASE = 0x00000200;
  private const int DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME = 4;

  [StructLayout(LayoutKind.Sequential)] public struct LUID { public uint LowPart; public int HighPart; }
  [StructLayout(LayoutKind.Sequential)] public struct DISPLAYCONFIG_RATIONAL { public uint Numerator; public uint Denominator; }
  [StructLayout(LayoutKind.Sequential)] public struct DISPLAYCONFIG_PATH_SOURCE_INFO { public LUID adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct DISPLAYCONFIG_PATH_TARGET_INFO {
    public LUID adapterId; public uint id; public uint modeInfoIdx; public uint outputTechnology; public uint rotation; public uint scaling;
    public DISPLAYCONFIG_RATIONAL refreshRate; public uint scanLineOrdering; [MarshalAs(UnmanagedType.Bool)] public bool targetAvailable; public uint statusFlags;
  }
  [StructLayout(LayoutKind.Sequential)] public struct DISPLAYCONFIG_PATH_INFO { public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo; public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo; public uint flags; }
  [StructLayout(LayoutKind.Sequential)] public struct DISPLAYCONFIG_MODE_INFO { public uint infoType; public uint id; public LUID adapterId; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 48)] public byte[] data; }
  [StructLayout(LayoutKind.Sequential)] public struct DISPLAYCONFIG_DEVICE_INFO_HEADER { public int type; public uint size; public LUID adapterId; public uint id; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct DISPLAYCONFIG_ADAPTER_NAME { public DISPLAYCONFIG_DEVICE_INFO_HEADER header; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string adapterDevicePath; }

  [DllImport("user32.dll")] private static extern int GetDisplayConfigBufferSizes(uint flags, out uint pc, out uint mc);
  [DllImport("user32.dll")] private static extern int QueryDisplayConfig(uint flags, ref uint pc, [Out] DISPLAYCONFIG_PATH_INFO[] p, ref uint mc, [Out] DISPLAYCONFIG_MODE_INFO[] m, IntPtr topo);
  [DllImport("user32.dll")] private static extern int SetDisplayConfig(uint pc, [In] DISPLAYCONFIG_PATH_INFO[] p, uint mc, [In] DISPLAYCONFIG_MODE_INFO[] m, uint flags);
  [DllImport("user32.dll")] private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_ADAPTER_NAME req);

  private static string GetAdapterPath(LUID adapterId) {
    var req = new DISPLAYCONFIG_ADAPTER_NAME();
    req.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME;
    req.header.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_ADAPTER_NAME));
    req.header.adapterId = adapterId;
    return DisplayConfigGetDeviceInfo(ref req) == 0 ? (req.adapterDevicePath ?? "") : "";
  }

  public static string Toggle(string token, bool enable) {
    uint pc, mc;
    GetDisplayConfigBufferSizes(QDC_ALL_PATHS, out pc, out mc);
    var paths = new DISPLAYCONFIG_PATH_INFO[pc];
    var modes = new DISPLAYCONFIG_MODE_INFO[mc];
    int hr = QueryDisplayConfig(QDC_ALL_PATHS, ref pc, paths, ref mc, modes, IntPtr.Zero);
    if (hr != 0) return "ERR:QUERY:" + hr;

    var selected = new List<DISPLAYCONFIG_PATH_INFO>();
    bool found = false;
    bool wasActive = false;
    for (int i = 0; i < pc; i++) {
      var p = paths[i];
      if (!p.targetInfo.targetAvailable) continue;
      string ap = GetAdapterPath(p.targetInfo.adapterId);
      bool isVdd = ap.IndexOf(token, StringComparison.OrdinalIgnoreCase) >= 0;
      bool isActive = (p.flags & DISPLAYCONFIG_PATH_ACTIVE) != 0;
      if (isVdd) {
        if (found) continue;
        found = true;
        wasActive = isActive;
        if (enable) {
          p.flags |= DISPLAYCONFIG_PATH_ACTIVE;
          p.sourceInfo.modeInfoIdx = 0xffffffff;
          p.targetInfo.modeInfoIdx = 0xffffffff;
          selected.Add(p);
        }
      } else if (isActive) {
        p.sourceInfo.modeInfoIdx = 0xffffffff;
        p.targetInfo.modeInfoIdx = 0xffffffff;
        selected.Add(p);
      }
    }
    if (!found) return "ERR:NOT_FOUND";
    if (wasActive == enable) return "NOOP:" + (wasActive ? "1" : "0");
    int sr = SetDisplayConfig((uint)selected.Count, selected.ToArray(), 0, null,
      SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES | SDC_SAVE_TO_DATABASE);
    return (sr == 0 ? "OK:" : ("ERR:SET:" + sr + ":")) + (wasActive ? "1" : "0");
  }
}
"@
[PlpCcdVdd]::Toggle("${tok}", ${enableLiteral})
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  const out = String(r.stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
  if (out.startsWith('OK:') || out.startsWith('NOOP:')) {
    return {
      ok: true,
      changed: out.startsWith('OK:'),
      wasActive: out.endsWith(':1'),
      vddToken: tok
    };
  }
  return { ok: false, error: out || String(r.stderr || '').trim() || 'SetDisplayConfig 失败', vddToken: tok };
}

/**
 * 探测当前已激活的虚拟副屏物理坐标、分辨率，以及对应的 DXGI adapter/output 索引（用于 ddagrab 精确抓屏）
 */
export function probeVirtualDisplayTarget() {
  const psScript = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class PlpVddProbe {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DISPLAY_DEVICE {
    public int cb;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
    public int StateFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
    public int dmFields; public int dmPositionX; public int dmPositionY;
    public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
    public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;
    public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DXGI_OUTPUT_DESC {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
    public RECT DesktopCoordinates;
    public int AttachedToDesktop;
    public int Rotation;
    public IntPtr Monitor;
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern bool EnumDisplaySettings(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);
  [DllImport("dxgi.dll")]
  private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int EnumAdapters1Del(IntPtr factory, uint adapter, out IntPtr ppAdapter);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int EnumOutputsDel(IntPtr adapter, uint output, out IntPtr ppOutput);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int GetOutputDescDel(IntPtr output, out DXGI_OUTPUT_DESC pDesc);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate uint ReleaseDel(IntPtr unk);

  private static T GetVtbl<T>(IntPtr obj, int slot) {
    IntPtr vtbl = Marshal.ReadIntPtr(obj);
    return Marshal.GetDelegateForFunctionPointer<T>(Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size));
  }

  public static string Find() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    string targetDev = null;
    string targetAdapter = null;
    int px = 0, py = 0, pw = 0, ph = 0, hz = 60;
    for (uint i = 0; i < 64; i++) {
      var dd = new DISPLAY_DEVICE(); dd.cb = Marshal.SizeOf(dd);
      if (!EnumDisplayDevices(null, i, ref dd, 0)) break;
      bool active = (dd.StateFlags & 1) != 0;
      bool primary = (dd.StateFlags & 4) != 0;
      if (!active || primary) continue;
      if (string.Equals(dd.DeviceString, "Virtual Display Driver", StringComparison.OrdinalIgnoreCase)) {
        var dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(dm);
        if (EnumDisplaySettings(dd.DeviceName, -1, ref dm)) {
          targetDev = dd.DeviceName;
          targetAdapter = dd.DeviceString;
          px = dm.dmPositionX; py = dm.dmPositionY;
          pw = dm.dmPelsWidth; ph = dm.dmPelsHeight;
          hz = dm.dmDisplayFrequency;
          break;
        }
      }
    }
    if (string.IsNullOrEmpty(targetDev)) return "NONE";

    int dxgiAdapter = -1;
    int dxgiOutput = -1;
    Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    IntPtr factory;
    if (CreateDXGIFactory1(ref iid, out factory) == 0) {
      var enumAdapters1 = GetVtbl<EnumAdapters1Del>(factory, 12);
      for (uint ai = 0; ai < 16 && dxgiOutput < 0; ai++) {
        IntPtr adapter;
        if (enumAdapters1(factory, ai, out adapter) != 0) break;
        var enumOutputs = GetVtbl<EnumOutputsDel>(adapter, 7);
        for (uint oi = 0; oi < 16; oi++) {
          IntPtr output;
          if (enumOutputs(adapter, oi, out output) != 0) break;
          DXGI_OUTPUT_DESC od;
          if (GetVtbl<GetOutputDescDel>(output, 7)(output, out od) == 0) {
            if (od.AttachedToDesktop != 0 && string.Equals(od.DeviceName, targetDev, StringComparison.OrdinalIgnoreCase)) {
              dxgiAdapter = (int)ai;
              dxgiOutput = (int)oi;
            }
          }
          GetVtbl<ReleaseDel>(output, 2)(output);
          if (dxgiOutput >= 0) break;
        }
        GetVtbl<ReleaseDel>(adapter, 2)(adapter);
      }
      GetVtbl<ReleaseDel>(factory, 2)(factory);
    }
    return string.Format("FOUND|{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}|{8}",
      targetDev, targetAdapter, px, py, pw, ph, hz, dxgiAdapter, dxgiOutput);
  }
}
"@
[PlpVddProbe]::Find()
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000
  });
  const line = String(r.stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
  if (!line.startsWith('FOUND|')) return null;
  const parts = line.split('|');
  if (parts.length < 10) return null;
  const x = Number(parts[3]);
  const y = Number(parts[4]);
  const width = Number(parts[5]);
  const height = Number(parts[6]);
  const refreshHz = Number(parts[7]) || 60;
  const dxgiAdapterIdx = Number(parts[8]);
  const ddagrabOutputIdx = Number(parts[9]);
  if (!Number.isFinite(width) || width < 640 || !Number.isFinite(height) || height < 360) return null;
  return {
    available: true,
    deviceName: parts[1],
    adapterName: parts[2],
    x,
    y,
    width,
    height,
    refreshHz,
    dxgiAdapterIdx: Number.isInteger(dxgiAdapterIdx) && dxgiAdapterIdx >= 0 ? dxgiAdapterIdx : 0,
    ddagrabOutputIdx: Number.isInteger(ddagrabOutputIdx) && ddagrabOutputIdx >= 0 ? ddagrabOutputIdx : -1
  };
}

export function isPureAsciiWinPath(p) {
  return typeof p === 'string' && p.length > 0 && /^[\x20-\x7E]+$/.test(p);
}

/**
 * 为动态壁纸条目生成确定性的纯 ASCII 实景预览视频文件名（单一事实来源）
 */
export function buildWeScenePreviewFileName(workshopId, folderRelPath = '') {
  const digits = String(workshopId || '').trim();
  if (/^\d{4,16}$/.test(digits)) {
    return `we_${digits}.mp4`;
  }
  const key = String(folderRelPath || workshopId || 'unknown').trim().toLowerCase();
  const hash12 = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
  return `we_f_${hash12}.mp4`;
}

export function buildWeScenePreviewRelPath(workshopId, folderRelPath = '') {
  return `${WE_SCENE_PREVIEW_DIR_REL}\\${buildWeScenePreviewFileName(workshopId, folderRelPath)}`;
}

export function isSafeWeScenePreviewRelPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const norm = relPath.trim().replace(/\//g, '\\');
  const prefix = `${WE_SCENE_PREVIEW_DIR_REL}\\`;
  if (!norm.toLowerCase().startsWith(prefix.toLowerCase())) return false;
  const fileName = norm.slice(prefix.length);
  if (!fileName || fileName.includes('\\') || fileName.includes('/')) return false;
  return WE_SCENE_PREVIEW_NAME_RE.test(fileName);
}

export function resolveWallpaperEngineExe(cfg) {
  const candidates = [];
  if (cfg && typeof cfg.wallpaperEngineExe === 'string' && cfg.wallpaperEngineExe.trim()) {
    candidates.push(cfg.wallpaperEngineExe.trim());
  }
  const roots = [
    'D:\\Steam',
    'C:\\Program Files (x86)\\Steam',
    'C:\\Steam',
    'E:\\Steam',
    'F:\\Steam',
    'D:\\SteamLibrary',
    'E:\\SteamLibrary',
    'F:\\SteamLibrary'
  ];
  for (const r of roots) {
    candidates.push(path.win32.join(r, 'steamapps', 'common', 'wallpaper_engine', 'wallpaper64.exe'));
    candidates.push(path.win32.join(r, 'steamapps', 'common', 'wallpaper_engine', 'wallpaper32.exe'));
  }
  const seen = new Set();
  for (const raw of candidates) {
    const norm = normalizeLocalWinPath(raw);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const real = normalizeLocalWinPath(fs.realpathSync.native(norm));
      if (!real) continue;
      const base = path.win32.basename(real).toLowerCase();
      const parentName = path.win32.basename(path.win32.dirname(real)).toLowerCase();
      if ((base !== 'wallpaper64.exe' && base !== 'wallpaper32.exe') || parentName !== 'wallpaper_engine') continue;
      const st = fs.statSync(real);
      if (st.isFile()) return real;
    } catch {}
  }
  return '';
}

/**
 * 为含中文/非 ASCII 字符的 Wallpaper Engine 项目目录建立纯 ASCII NTFS Junction 零拷贝桥接。
 * 根因：wallpaper64.exe -control openWallpaper CLI 按系统 ANSI 代码页读取命令行参数，
 * 转发给主进程时却按 UTF-8 解码，导致含中文路径被毁成 U+FFFD 乱码、project.json 打开失败、桌面变纯黑。
 */
export function ensureAsciiWallpaperProjectPath(projectJsonPath, options = {}) {
  const normProj = path.win32.normalize(String(projectJsonPath || ''));
  if (!normProj || path.win32.basename(normProj).toLowerCase() !== 'project.json') {
    throw new Error('无效的 Wallpaper Engine project.json 路径');
  }
  const realProj = normalizeLocalWinPath(fs.realpathSync.native(normProj)) || normProj;
  if (isPureAsciiWinPath(realProj)) {
    return {
      projectPath: realProj,
      originalProjectPath: realProj,
      bridged: false,
      bridgeDir: ''
    };
  }
  const realTargetDir = path.win32.dirname(realProj);
  if (!fs.statSync(realTargetDir).isDirectory()) {
    throw new Error('目标壁纸目录不存在或不可访问');
  }

  const rawCandidates = [];
  if (typeof options.bridgeRoot === 'string' && options.bridgeRoot.trim()) {
    rawCandidates.push(options.bridgeRoot.trim());
  }
  if (typeof options.portalRoot === 'string' && options.portalRoot.trim()) {
    rawCandidates.push(path.win32.join(options.portalRoot.trim(), 'data', 'we-bridge'));
  }
  if (process.env.LOCALAPPDATA) {
    rawCandidates.push(path.win32.join(process.env.LOCALAPPDATA, 'PersonalLibraryPortal', 'we-bridge'));
  }
  if (process.env.ProgramData) {
    rawCandidates.push(path.win32.join(process.env.ProgramData, 'PersonalLibraryPortal', 'we-bridge'));
  }
  const driveRoot = path.win32.parse(realProj).root;
  if (driveRoot) {
    rawCandidates.push(path.win32.join(driveRoot, '.plp-we-bridge'));
  }

  let bridgeRoot = '';
  const seenRoots = new Set();
  for (const candRaw of rawCandidates) {
    const cand = path.win32.normalize(candRaw);
    const key = cand.toLowerCase();
    if (!isPureAsciiWinPath(cand) || seenRoots.has(key)) continue;
    seenRoots.add(key);
    try {
      fs.mkdirSync(cand, { recursive: true });
      const realCand = normalizeLocalWinPath(fs.realpathSync.native(cand)) || cand;
      if (!isPureAsciiWinPath(realCand)) continue;
      bridgeRoot = realCand;
      break;
    } catch {}
  }
  if (!bridgeRoot) {
    throw new Error('无法创建纯 ASCII 壁纸桥接目录，无法安全交由 Wallpaper Engine 加载');
  }

  const digest = crypto.createHash('sha1').update(realTargetDir.toLowerCase()).digest('hex');
  const wsDigits = String(options.workshopId || '').trim();
  const baseLinkName = /^\d{4,16}$/.test(wsDigits)
    ? `ws_${wsDigits}_${digest.slice(0, 8)}`
    : `w_${digest.slice(0, 16)}`;

  let linkDir = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidateLink = path.win32.join(bridgeRoot, attempt === 0 ? baseLinkName : `${baseLinkName}_${attempt}`);
    let exists = false;
    let isSym = false;
    try {
      const lst = fs.lstatSync(candidateLink);
      exists = true;
      isSym = lst.isSymbolicLink();
    } catch {
      exists = false;
    }
    if (exists && !isSym) {
      continue;
    }
    if (exists && isSym) {
      let currentTarget = '';
      try {
        currentTarget = normalizeLocalWinPath(fs.realpathSync.native(candidateLink)) || '';
      } catch {}
      if (currentTarget && currentTarget.toLowerCase() === realTargetDir.toLowerCase()) {
        linkDir = candidateLink;
        break;
      }
      // 仅在确认是重解析点时使用 rmdirSync 安全卸载旧联接，绝不递归触碰目标
      fs.rmdirSync(candidateLink);
    }
    fs.symlinkSync(realTargetDir, candidateLink, 'junction');
    linkDir = candidateLink;
    break;
  }

  if (!linkDir) {
    throw new Error('纯 ASCII 壁纸桥接位点被占用，请清理 we-bridge 目录后重试');
  }
  const bridgedProj = path.win32.join(linkDir, 'project.json');
  if (!isPureAsciiWinPath(bridgedProj) || !fs.existsSync(bridgedProj)) {
    throw new Error('纯 ASCII 壁纸桥接创建成功但 project.json 不可读');
  }
  return {
    projectPath: bridgedProj,
    originalProjectPath: realProj,
    bridged: true,
    bridgeDir: linkDir
  };
}

let cachedTools = null;

export function probeCaptureTools({ force = false } = {}) {
  if (cachedTools && !force) return cachedTools;
  const checkCmd = (cmd) => {
    const r = spawnSync('where.exe', [cmd], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (r.status !== 0 || !r.stdout) return '';
    const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
    return first || '';
  };
  const ffmpegExe = resolvePortableFfmpegExe() || checkCmd('ffmpeg.exe') || checkCmd('ffmpeg');
  const ffprobeExe = resolvePortableFfprobeExe() || checkCmd('ffprobe.exe') || checkCmd('ffprobe');
  let hasDdagrab = false;
  let encoder = 'libx264';
  if (ffmpegExe) {
    const rf = spawnSync(ffmpegExe, ['-hide_banner', '-filters'], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
    hasDdagrab = /\bddagrab\b/.test(String(rf.stdout || ''));
    const re = spawnSync(ffmpegExe, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
    const encOut = String(re.stdout || '');
    if (/\bh264_nvenc\b/.test(encOut)) encoder = 'h264_nvenc';
    else if (/\bh264_amf\b/.test(encOut)) encoder = 'h264_amf';
    else if (/\bh264_qsv\b/.test(encOut)) encoder = 'h264_qsv';
    else encoder = 'libx264';
  }
  cachedTools = { ffmpegExe, ffprobeExe, hasDdagrab, encoder };
  return cachedTools;
}

export function detectPrimaryMonitorSize() {
  const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MonInfo {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  public static string Get() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    return GetSystemMetrics(0) + "x" + GetSystemMetrics(1);
  }
}
"@
[MonInfo]::Get()
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 6000
  });
  const m = String(r.stdout || '').trim().match(/^(\d{3,5})x(\d{3,5})$/);
  if (m) {
    return { width: Number(m[1]), height: Number(m[2]) };
  }
  return { width: 1920, height: 1080 };
}

function makeWindowBorderlessAndTopmost(title, width, height, waitTimeoutMs = 5500, { x = 0, y = 0, noActivate = false } = {}) {
  const safeTitle = String(title || '').replace(/["'`$]/g, '');
  const posX = Math.round(Number(x || 0));
  const posY = Math.round(Number(y || 0));
  const w = Math.max(320, Math.round(Number(width || 1920)));
  const h = Math.max(240, Math.round(Number(height || 1080)));
  const timeout = Math.max(1000, Math.round(Number(waitTimeoutMs || 5500)));
  const noActLiteral = noActivate ? '$true' : '$false';
  const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public class PlpWeBorderless {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static string Run(string title, int x, int y, int w, int h, int timeoutMs, bool noActivate) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    IntPtr found = IntPtr.Zero;
    var sw = System.Diagnostics.Stopwatch.StartNew();
    while (sw.ElapsedMilliseconds < timeoutMs) {
      EnumWindows((hwnd, l) => {
        var sb = new StringBuilder(256);
        GetWindowText(hwnd, sb, 256);
        if (sb.ToString().Equals(title, StringComparison.OrdinalIgnoreCase)) { found = hwnd; return false; }
        return true;
      }, IntPtr.Zero);
      if (found != IntPtr.Zero) break;
      Thread.Sleep(120);
    }
    if (found == IntPtr.Zero) return "NOT_FOUND";
    const int GWL_STYLE = -16;
    const int GWL_EXSTYLE = -20;
    const int WS_CAPTION = 0x00C00000;
    const int WS_THICKFRAME = 0x00040000;
    const int WS_MINIMIZEBOX = 0x00020000;
    const int WS_MAXIMIZEBOX = 0x00010000;
    const int WS_SYSMENU = 0x00080000;
    const int WS_EX_DLGMODALFRAME = 0x00000001;
    const int WS_EX_CLIENTEDGE = 0x00000200;
    const int WS_EX_STATICEDGE = 0x00020000;
    const int WS_EX_TOOLWINDOW = 0x00000080;
    const int WS_EX_NOACTIVATE = 0x08000000;
    int style = GetWindowLong(found, GWL_STYLE);
    style &= ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU);
    SetWindowLong(found, GWL_STYLE, style);
    int ex = GetWindowLong(found, GWL_EXSTYLE);
    ex &= ~(WS_EX_DLGMODALFRAME | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE);
    if (noActivate) {
      ex |= (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
    }
    SetWindowLong(found, GWL_EXSTYLE, ex);
    if (noActivate) {
      // 虚拟副屏后台模式：严禁抢占主屏前台焦点
      ShowWindow(found, 4);
      SetWindowPos(found, new IntPtr(-1), x, y, w, h, 0x0010 | 0x0020 | 0x0040);
    } else {
      ShowWindow(found, 9);
      SetWindowPos(found, new IntPtr(-1), x, y, w, h, 0x0020 | 0x0040);
      SetForegroundWindow(found);
    }
    RECT cr; GetClientRect(found, out cr);
    return "OK:" + (cr.Right - cr.Left) + "x" + (cr.Bottom - cr.Top);
  }
}
"@
[PlpWeBorderless]::Run("${safeTitle}", ${posX}, ${posY}, ${w}, ${h}, ${timeout}, ${noActLiteral})
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeout + 4000
  });
  return String(r.stdout || '').trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function closeWallpaperPreviewWindow(weExe, windowTitle = WE_CAPTURE_WINDOW_TITLE) {
  if (!weExe || !windowTitle) return false;
  return new Promise((resolve) => {
    const child = spawn(path.win32.normalize(weExe), ['-control', 'closeWallpaper', '-playInWindow', String(windowTitle)], {
      windowsHide: true,
      stdio: 'ignore'
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve(false);
    }, 4000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

/**
 * 在 Wallpaper Engine 独立窗口中打开动态壁纸（不修改桌面壁纸）
 */
export async function openWallpaperPreviewWindow({
  weExe,
  projectPath,
  portalRoot = '',
  bridgeRoot = '',
  workshopId = '',
  windowTitle = WE_LIVE_PREVIEW_WINDOW_TITLE,
  width = 0,
  height = 0,
  x = null,
  y = null,
  borderless = false,
  noActivate = false,
  clampToPrimary = true
} = {}) {
  const normExe = path.win32.normalize(String(weExe || ''));
  if (!normExe || !fs.existsSync(normExe)) {
    throw new Error('未找到本机 Wallpaper Engine（wallpaper64.exe）');
  }
  const resolved = ensureAsciiWallpaperProjectPath(projectPath, { portalRoot, bridgeRoot, workshopId });
  const mon = clampToPrimary ? detectPrimaryMonitorSize() : { width: Math.max(640, Math.round(width || 2560)), height: Math.max(360, Math.round(height || 1440)) };
  const targetW = width > 0 ? (clampToPrimary ? Math.min(Math.round(width), mon.width) : Math.round(width)) : Math.min(1600, Math.round(mon.width * 0.72));
  const targetH = height > 0 ? (clampToPrimary ? Math.min(Math.round(height), mon.height) : Math.round(height)) : Math.min(900, Math.round(mon.height * 0.72));
  const posX = Number.isFinite(x) ? Math.round(x) : Math.max(0, Math.round((mon.width - targetW) / 2));
  const posY = Number.isFinite(y) ? Math.round(y) : Math.max(0, Math.round((mon.height - targetH) / 2));

  const args = [
    '-control', 'openWallpaper',
    '-file', resolved.projectPath,
    '-playInWindow', String(windowTitle),
    '-width', String(targetW),
    '-height', String(targetH),
    '-x', String(posX),
    '-y', String(posY)
  ];

  const launchedPid = await new Promise((resolve, reject) => {
    const child = spawn(normExe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    let done = false;
    child.once('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (done) return;
      done = true;
      const pid = Number(child.pid || 0);
      child.unref();
      resolve(pid);
    });
  });

  let borderlessResult = '';
  if (borderless) {
    await sleep(600);
    borderlessResult = makeWindowBorderlessAndTopmost(windowTitle, targetW, targetH, 5500, {
      x: posX,
      y: posY,
      noActivate
    });
  }

  return {
    kind: 'wallpaper-engine-window',
    launched: true,
    windowTitle: String(windowTitle),
    width: targetW,
    height: targetH,
    x: posX,
    y: posY,
    noActivate: Boolean(noActivate),
    borderlessResult,
    exePath: normExe,
    projectPath: resolved.originalProjectPath,
    effectiveProjectPath: resolved.projectPath,
    bridged: resolved.bridged,
    pid: launchedPid
  };
}

export function buildFfmpegCaptureArgs({
  width,
  height,
  fps,
  durationSec,
  encoder,
  hasDdagrab,
  cq,
  maxrate,
  bufsize,
  outputPath,
  outputIdx = 0,
  dxgiAdapterIdx = 0,
  offsetX = 0,
  offsetY = 0
}) {
  const evenW = Math.max(320, width - (width % 2));
  const evenH = Math.max(240, height - (height % 2));
  const safeFps = Math.max(15, Math.min(60, Math.round(fps || 60)));
  const safeDur = Math.max(3, Math.min(30, Number(durationSec || 10)));
  const safeOutIdx = Number.isInteger(outputIdx) && outputIdx >= 0 && outputIdx <= 16 ? outputIdx : 0;
  const safeAdapterIdx = Number.isInteger(dxgiAdapterIdx) && dxgiAdapterIdx >= 0 && dxgiAdapterIdx <= 16 ? dxgiAdapterIdx : 0;
  const safeOffX = Number.isFinite(offsetX) ? Math.round(offsetX) : 0;
  const safeOffY = Number.isFinite(offsetY) ? Math.round(offsetY) : 0;

  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (hasDdagrab) {
    const hwDeviceArg = safeAdapterIdx > 0 ? `d3d11va=vdd:${safeAdapterIdx}` : 'd3d11va';
    const ddaParts = [];
    if (safeOutIdx > 0) ddaParts.push(`output_idx=${safeOutIdx}`);
    ddaParts.push(`framerate=${safeFps}`, `video_size=${evenW}x${evenH}`, 'offset_x=0', 'offset_y=0', 'draw_mouse=0');
    args.push(
      '-init_hw_device', hwDeviceArg,
      '-filter_complex', `ddagrab=${ddaParts.join(':')},hwdownload,format=bgra,format=yuv420p`
    );
  } else {
    args.push(
      '-f', 'gdigrab',
      '-framerate', String(safeFps),
      '-draw_mouse', '0',
      '-offset_x', String(safeOffX),
      '-offset_y', String(safeOffY),
      '-video_size', `${evenW}x${evenH}`,
      '-i', 'desktop'
    );
  }
  args.push('-t', String(safeDur), '-an', '-fps_mode', 'cfr', '-r', String(safeFps));

  if (encoder === 'h264_nvenc') {
    args.push(
      '-c:v', 'h264_nvenc',
      '-preset', 'p4',
      '-rc', 'vbr',
      '-cq', String(cq || 22),
      '-b:v', '0',
      '-maxrate', String(maxrate || '18M'),
      '-bufsize', String(bufsize || '28M')
    );
  } else if (encoder === 'h264_amf') {
    args.push('-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '22');
  } else if (encoder === 'h264_qsv') {
    args.push('-c:v', 'h264_qsv', '-global_quality', '22');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-maxrate', String(maxrate || '18M'), '-bufsize', String(bufsize || '28M'));
  }

  args.push('-pix_fmt', 'yuv420p', '-movflags', '+faststart', outputPath);
  return args;
}

function probeVideoQuality(ffmpegExe, ffprobeExe, mp4Path) {
  const info = { ok: false, width: 0, height: 0, durationSec: 0, fps: 0, sizeBytes: 0, yMax: -1, yAvg: -1 };
  try {
    const st = fs.statSync(mp4Path);
    info.sizeBytes = st.size;
    if (st.size < 32 * 1024) return info;
  } catch {
    return info;
  }
  if (ffprobeExe) {
    const r = spawnSync(ffprobeExe, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,r_frame_rate:format=duration',
      '-of', 'json',
      mp4Path
    ], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
    if (r.status === 0 && r.stdout) {
      try {
        const parsed = JSON.parse(r.stdout);
        const s0 = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
        if (s0) {
          info.width = Number(s0.width || 0);
          info.height = Number(s0.height || 0);
          const frac = String(s0.r_frame_rate || '0/1').split('/');
          info.fps = frac.length === 2 && Number(frac[1]) > 0 ? Math.round(Number(frac[0]) / Number(frac[1])) : Number(frac[0] || 0);
        }
        info.durationSec = Number(parsed.format?.duration || 0);
      } catch {}
    }
  }
  // 抽中间一帧检测亮度，防止 scene.pkg 未加载完录出纯黑坏片
  if (ffmpegExe) {
    const seekSec = Math.max(1, Math.min(4, (info.durationSec || 6) * 0.45)).toFixed(1);
    const rs = spawnSync(ffmpegExe, [
      '-hide_banner',
      '-ss', seekSec,
      '-i', mp4Path,
      '-frames:v', '1',
      '-vf', 'signalstats,metadata=print:file=-',
      '-f', 'null', '-'
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const txt = `${rs.stdout || ''}\n${rs.stderr || ''}`;
    const mMax = txt.match(/lavfi\.signalstats\.YMAX=([\d.]+)/);
    const mAvg = txt.match(/lavfi\.signalstats\.YAVG=([\d.]+)/);
    if (mMax) info.yMax = Number(mMax[1]);
    if (mAvg) info.yAvg = Number(mAvg[1]);
  }
  info.ok = info.sizeBytes >= 32 * 1024 && (info.durationSec === 0 || info.durationSec >= 2.5);
  return info;
}

function runFfmpegAsync(ffmpegExe, args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegExe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`ffmpeg 录制超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 录制退出码 ${code}: ${stderr.trim().slice(0, 300)}`));
    });
  });
}

let captureInFlight = false;
export function isWeCaptureBusy() {
  return captureInFlight;
}

/**
 * 录制单条动态壁纸的 2K 60fps 10 秒完整实景预览视频（原子落盘 + 黑帧自检重试 + 优先虚拟副屏后台无感录制）
 */
export async function captureWallpaperPreview({
  weExe,
  projectPath,
  outputPath,
  portalRoot = '',
  bridgeRoot = '',
  workshopId = '',
  durationSec = DEFAULT_CAPTURE_OPTIONS.durationSec,
  fps = DEFAULT_CAPTURE_OPTIONS.fps,
  width = DEFAULT_CAPTURE_OPTIONS.width,
  height = DEFAULT_CAPTURE_OPTIONS.height,
  warmupMs = DEFAULT_CAPTURE_OPTIONS.warmupMs,
  cq = DEFAULT_CAPTURE_OPTIONS.cq,
  maxrate = DEFAULT_CAPTURE_OPTIONS.maxrate,
  bufsize = DEFAULT_CAPTURE_OPTIONS.bufsize,
  allowBlackRetry = true,
  displayMode = DEFAULT_CAPTURE_OPTIONS.displayMode,
  manageVirtualDisplay = true,
  virtualDisplayTarget = null
} = {}) {
  if (captureInFlight) {
    const err = new Error('当前已有动态壁纸正在录制，请稍候完成后再试');
    err.statusCode = 409;
    throw err;
  }
  const tools = probeCaptureTools();
  if (!tools.ffmpegExe) {
    const err = new Error('未在本机找到 ffmpeg，无法录制实景动态预览');
    err.statusCode = 404;
    throw err;
  }
  const normExe = path.win32.normalize(String(weExe || ''));
  if (!normExe || !fs.existsSync(normExe)) {
    const err = new Error('未在本机找到 Wallpaper Engine（wallpaper64.exe）');
    err.statusCode = 404;
    throw err;
  }
  const normOut = path.win32.normalize(String(outputPath || ''));
  if (!normOut) throw new Error('缺少输出文件路径');

  const reqMode = String(displayMode || 'auto').toLowerCase();
  let vddTarget = virtualDisplayTarget || null;
  let activatedVddToken = '';
  let shouldDeactivateVddOnExit = false;

  fs.mkdirSync(path.win32.dirname(normOut), { recursive: true });
  const tmpOut = `${normOut}.tmp.${process.pid}.${Date.now()}.mp4`;

  captureInFlight = true;
  const startedAt = Date.now();
  try {
    // 1) 解析目标显示面：auto/virtual 优先使用独立虚拟副屏后台无感录制
    if (reqMode !== 'primary') {
      if (!vddTarget) {
        vddTarget = probeVirtualDisplayTarget();
      }
      if (!vddTarget && manageVirtualDisplay) {
        const tok = findVirtualDisplayAdapterToken();
        if (tok) {
          const tog = setVirtualDisplayActive(true, { vddToken: tok });
          if (tog.ok) {
            activatedVddToken = tok;
            shouldDeactivateVddOnExit = !tog.wasActive;
            await sleep(1400);
            vddTarget = probeVirtualDisplayTarget();
          }
        }
      }
      if (reqMode === 'virtual' && (!vddTarget || (tools.hasDdagrab && vddTarget.ddagrabOutputIdx < 0))) {
        throw new Error('未检测到就绪的虚拟副屏（Virtual Display Driver），无法执行虚拟副屏后台录制');
      }
    }

    const useVirtual = Boolean(vddTarget && (!tools.hasDdagrab || vddTarget.ddagrabOutputIdx >= 0));
    const surface = useVirtual
      ? {
          mode: 'virtual',
          deviceName: vddTarget.deviceName,
          x: vddTarget.x,
          y: vddTarget.y,
          width: vddTarget.width,
          height: vddTarget.height,
          outputIdx: vddTarget.ddagrabOutputIdx >= 0 ? vddTarget.ddagrabOutputIdx : 0,
          dxgiAdapterIdx: vddTarget.dxgiAdapterIdx >= 0 ? vddTarget.dxgiAdapterIdx : 0
        }
      : (() => {
          const mon = detectPrimaryMonitorSize();
          return {
            mode: 'primary',
            deviceName: '\\\\.\\DISPLAY1',
            x: 0,
            y: 0,
            width: mon.width,
            height: mon.height,
            outputIdx: 0,
            dxgiAdapterIdx: 0
          };
        })();

    const capW = Math.min(Math.max(640, Math.round(width || surface.width)), surface.width);
    const capH = Math.min(Math.max(360, Math.round(height || surface.height)), surface.height);
    const evenW = capW - (capW % 2);
    const evenH = capH - (capH % 2);

    // 先清理可能残留的同名录制窗
    await closeWallpaperPreviewWindow(normExe, WE_CAPTURE_WINDOW_TITLE);
    await sleep(250);

    const openRes = await openWallpaperPreviewWindow({
      weExe: normExe,
      projectPath,
      portalRoot,
      bridgeRoot,
      workshopId,
      windowTitle: WE_CAPTURE_WINDOW_TITLE,
      width: evenW,
      height: evenH,
      x: surface.x,
      y: surface.y,
      borderless: true,
      noActivate: surface.mode === 'virtual',
      clampToPrimary: surface.mode !== 'virtual'
    });
    if (!String(openRes.borderlessResult || '').startsWith('OK:')) {
      throw new Error(`Wallpaper Engine 预览窗未就绪（${openRes.borderlessResult || 'unknown'}），请确认 Wallpaper Engine 已在后台运行`);
    }

    const doRecordOnce = async (waitMs) => {
      if (waitMs > 0) await sleep(waitMs);
      try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
      const ffArgs = buildFfmpegCaptureArgs({
        width: evenW,
        height: evenH,
        fps,
        durationSec,
        encoder: tools.encoder,
        hasDdagrab: tools.hasDdagrab,
        cq,
        maxrate,
        bufsize,
        outputPath: tmpOut,
        outputIdx: surface.outputIdx,
        dxgiAdapterIdx: surface.dxgiAdapterIdx,
        offsetX: surface.x,
        offsetY: surface.y
      });
      await runFfmpegAsync(tools.ffmpegExe, ffArgs, Math.max(30000, Math.round(durationSec * 3000) + 15000));
      return probeVideoQuality(tools.ffmpegExe, tools.ffprobeExe, tmpOut);
    };

    let quality = await doRecordOnce(warmupMs);
    if ((!quality.ok || (quality.yMax >= 0 && quality.yMax <= 18)) && allowBlackRetry) {
      // 部分大体积 scene.pkg 加载较慢，多等 3 秒重试一次
      quality = await doRecordOnce(3000);
    }
    if (!quality.ok) {
      throw new Error('录制的实景预览文件异常或过小，已放弃保存');
    }
    if (quality.yMax >= 0 && quality.yMax <= 18) {
      throw new Error('检测到录制画面持续纯黑（可能该 scene.pkg 依赖特殊渲染或桌面被锁屏/遮挡），已跳过保存');
    }

    // 原子替换目标文件
    try { if (fs.existsSync(normOut)) fs.unlinkSync(normOut); } catch {}
    fs.renameSync(tmpOut, normOut);

    return {
      ok: true,
      outputPath: normOut,
      width: quality.width || evenW,
      height: quality.height || evenH,
      fps: quality.fps || fps,
      durationSec: Number((quality.durationSec || durationSec).toFixed(2)),
      sizeBytes: quality.sizeBytes,
      encoder: tools.encoder,
      captureMethod: tools.hasDdagrab ? 'ddagrab' : 'gdigrab',
      displayMode: surface.mode,
      displayDevice: surface.deviceName,
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    await closeWallpaperPreviewWindow(normExe, WE_CAPTURE_WINDOW_TITLE);
    if (shouldDeactivateVddOnExit && activatedVddToken) {
      setVirtualDisplayActive(false, { vddToken: activatedVddToken });
    }
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
    captureInFlight = false;
  }
}

// ============================================================
// 独立 CLI：断点批量预录 2K 60fps 实景预览视频（默认优先虚拟副屏后台无感录制）
// 用法：node scripts/we-capture.mjs --batch [--limit 5] [--only 2025206419] [--duration 10] [--fps 60] [--display auto|virtual|primary] [--keep-display] [--no-refresh-index] [--force] [--dry-run]
// ============================================================
export function resolveBatchWallpaperRoot(config, we, mountedDrives = null) {
  const mounts = discoverWorkbenchMounts(config, mountedDrives);
  const root = resolveGalleryDiskPath(we?.diskUid, '', config, mounts);
  if (!root) throw new Error('动态壁纸所在硬盘未连接或身份未确认，请重新挂载后刷新。');
  return root;
}

async function runBatchCli(argv) {
  const args = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq > 0) {
      args.set(tok.slice(2, eq), tok.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args.set(tok.slice(2), argv[++i]);
    } else {
      flags.add(tok.slice(2));
    }
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const portalRoot = path.resolve(__dirname, '..');
  const configPath = path.join(portalRoot, 'config.json');
  const galleryIndexPath = path.join(portalRoot, 'data', 'gallery-index.json');

  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  const refreshGallery = () => scanGalleryIndex({
    config: cfg, portalRoot, mounts: discoverWorkbenchMounts(cfg), writeToDisk: true
  });
  const weExe = resolveWallpaperEngineExe(cfg);
  if (!weExe) {
    console.error('[错误] 未找到本机 Wallpaper Engine（wallpaper64.exe）');
    process.exit(1);
  }
  const tools = probeCaptureTools();
  if (!tools.ffmpegExe) {
    console.error('[错误] 未找到本机 ffmpeg');
    process.exit(1);
  }
  let gIndex = null;
  if (fs.existsSync(galleryIndexPath)) {
    try { gIndex = JSON.parse(fs.readFileSync(galleryIndexPath, 'utf8')); } catch {}
  }
  const needRescan = !gIndex ||
    gIndex.schemaVersion !== GALLERY_INDEX_SCHEMA ||
    !['complete','partial'].includes(checkWorkbenchCoverage('gallery',gIndex,cfg)) ||
    !gIndex.wallpaperEngine ||
    !Array.isArray(gIndex.wallpaperEngine.items) ||
    !gIndex.wallpaperEngine.items.some((x) => x && x.projectRelPath);
  if (needRescan) {
    console.log('[提示] 正在同步刷新最新画廊与动态壁纸索引...');
    gIndex = await refreshGallery();
  }
  const we = gIndex?.wallpaperEngine;
  if (!we || !Array.isArray(we.items)) {
    console.error('[错误] 画廊索引中未包含动态壁纸目录');
    process.exit(1);
  }

  const driveRoot = resolveBatchWallpaperRoot(cfg, we);
  const liveRoot = new Map([[we.diskUid, driveRoot]]);
  const durationSec = Number(args.get('duration') || DEFAULT_CAPTURE_OPTIONS.durationSec);
  const fps = Number(args.get('fps') || DEFAULT_CAPTURE_OPTIONS.fps);
  const width = Number(args.get('width') || DEFAULT_CAPTURE_OPTIONS.width);
  const height = Number(args.get('height') || DEFAULT_CAPTURE_OPTIONS.height);
  const warmupMs = Number(args.get('warmup') || DEFAULT_CAPTURE_OPTIONS.warmupMs);
  const displayMode = String(args.get('display') || 'auto').toLowerCase();
  const limit = Number(args.get('limit') || 0);
  const onlyId = String(args.get('only') || '').trim();
  const force = flags.has('force');
  const dryRun = flags.has('dry-run');
  const keepDisplay = flags.has('keep-display');
  const noRefreshIndex = flags.has('no-refresh-index');

  const candidates = we.items.filter((it) => {
    if (!it || it.type === 'application' || it.videoRelPath || !it.projectRelPath) return false;
    if (onlyId) {
      return String(it.workshopId) === onlyId || String(it.id) === onlyId;
    }
    return it.type === 'scene';
  });

  const todo = [];
  let alreadyDone = 0;
  for (const it of candidates) {
    const outRel = buildWeScenePreviewRelPath(it.workshopId, it.folderRelPath);
    const outAbs = resolveDiskPath(we.diskUid, outRel, liveRoot);
    const projAbs = resolveDiskPath(we.diskUid, it.projectRelPath, liveRoot);
    if (!outAbs || !projAbs) throw new Error('动态壁纸索引路径无效，请刷新画廊。');
    if (!force && fs.existsSync(outAbs) && fs.statSync(outAbs).size > 32 * 1024) {
      alreadyDone++;
      continue;
    }
    todo.push({ item: it, outRel, outAbs, projAbs });
  }

  const batchList = limit > 0 ? todo.slice(0, limit) : todo;
  console.log('====================================================');
  console.log(`  个人图书馆 · 动态壁纸 2K 实景批量录制器`);
  console.log(`  规格：${width}x${height} @ ${fps}fps × ${durationSec}s（编码器：${tools.encoder} / ${tools.hasDdagrab ? 'ddagrab' : 'gdigrab'} | 显示模式：${displayMode}）`);
  console.log(`  总候选：${candidates.length} 条 | 已缓存：${alreadyDone} 条 | 待录制：${todo.length} 条 | 本次计划：${batchList.length} 条`);
  console.log(`  输出目录：${path.win32.join(driveRoot, WE_SCENE_PREVIEW_DIR_REL)}`);
  console.log('====================================================');

  if (dryRun || batchList.length === 0) {
    if (batchList.length === 0) console.log('全部条目均已录制完成，无需重复操作！');
    else {
      console.log('预演前 10 条待录：');
      batchList.slice(0, 10).forEach((x, idx) => console.log(`  ${idx + 1}. [${x.item.workshopId}] ${x.item.title}`));
    }
    return;
  }

  // 批录开始前统一唤出一次虚拟副屏，避免每条重复切屏闪烁
  let batchVddToken = '';
  let batchShouldDisconnectVdd = false;
  let batchVddTarget = null;
  if (displayMode !== 'primary') {
    batchVddToken = findVirtualDisplayAdapterToken();
    if (batchVddToken) {
      const tog = setVirtualDisplayActive(true, { vddToken: batchVddToken });
      if (tog.ok) {
        batchShouldDisconnectVdd = !tog.wasActive && !keepDisplay;
        if (tog.changed) await sleep(1500);
        batchVddTarget = probeVirtualDisplayTarget();
      }
    }
    if (batchVddTarget && (!tools.hasDdagrab || batchVddTarget.ddagrabOutputIdx >= 0)) {
      console.log(`[虚拟副屏就绪] ${batchVddTarget.deviceName} (${batchVddTarget.width}x${batchVddTarget.height}@${batchVddTarget.refreshHz}Hz, Pos=${batchVddTarget.x},${batchVddTarget.y}, ddagrab output_idx=${batchVddTarget.ddagrabOutputIdx}) — 主屏零打扰后台录制！`);
    } else if (displayMode === 'virtual') {
      console.error('[错误] 已指定 --display virtual，但未能检测到就绪的虚拟副屏');
      if (batchShouldDisconnectVdd && batchVddToken) setVirtualDisplayActive(false, { vddToken: batchVddToken });
      process.exit(1);
    } else {
      console.log('[提示] 未检测到可用虚拟副屏，自动回退主屏录制模式。');
    }
  }

  let aborted = false;
  let cleanupDone = false;
  const safeCleanupDisplay = async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    await closeWallpaperPreviewWindow(weExe, WE_CAPTURE_WINDOW_TITLE);
    if (batchShouldDisconnectVdd && batchVddToken) {
      const res = setVirtualDisplayActive(false, { vddToken: batchVddToken });
      console.log(`[虚拟副屏收起] ${res.ok ? '已恢复纯净单屏桌面' : `恢复异常：${res.error}`}`);
    }
  };

  process.on('SIGINT', async () => {
    if (aborted) return;
    aborted = true;
    console.log('\n[收到中断信号] 正在安全收尾并关闭预览窗口与虚拟副屏...');
    await safeCleanupDisplay();
  });

  let okCount = 0;
  let failCount = 0;
  const failures = [];
  try {
    for (let i = 0; i < batchList.length; i++) {
      if (aborted) break;
      const entry = batchList[i];
      if (cfg.libraryId && resolveBatchWallpaperRoot(cfg, we) !== driveRoot) {
        throw new Error('动态壁纸所在硬盘的挂载位置已变化，请重新刷新。');
      }
      const tag = `[${i + 1}/${batchList.length}]`;
      console.log(`${tag} 开始录制：${entry.item.title} (${entry.item.workshopId}) ...`);
      try {
        const res = await captureWallpaperPreview({
          weExe,
          projectPath: entry.projAbs,
          outputPath: entry.outAbs,
          portalRoot,
          workshopId: entry.item.workshopId,
          durationSec,
          fps,
          width,
          height,
          warmupMs,
          displayMode: batchVddTarget ? 'virtual' : displayMode,
          manageVirtualDisplay: false,
          virtualDisplayTarget: batchVddTarget
        });
        okCount++;
        const mb = (res.sizeBytes / (1024 * 1024)).toFixed(2);
        console.log(`  ✔ 完成 [${res.displayMode}]: ${res.width}x${res.height}@${res.fps}fps ${res.durationSec}s (${mb} MB, 耗时 ${(res.elapsedMs / 1000).toFixed(1)}s)`);
        if (!noRefreshIndex && okCount % 10 === 0) {
          try {
            await refreshGallery();
            console.log(`  ↻ 已增量刷新门户画廊索引（累计本次成功 ${okCount} 条）`);
          } catch (e) {
            console.warn(`  ⚠ 增量刷新索引跳过：${e.message}`);
          }
        }
      } catch (err) {
        failCount++;
        failures.push({ id: entry.item.workshopId, title: entry.item.title, error: err.message });
        console.error(`  ✘ 失败：${err.message}`);
      }
    }
  } finally {
    await safeCleanupDisplay();
  }

  if (!noRefreshIndex && okCount > 0) {
    try {
      await refreshGallery();
      console.log('[同步] 已刷新门户画廊索引（gallery-index.json），打开门户即可直接预览！');
    } catch (e) {
      console.warn(`[提示] 终末刷新索引失败（可稍后在门户点刷新）：${e.message}`);
    }
  }

  console.log('----------------------------------------------------');
  console.log(`本次批录结束：成功 ${okCount} 条，失败 ${failCount} 条，累计已缓存 ${alreadyDone + okCount}/${candidates.length} 条。`);
  if (failures.length > 0) {
    console.log('失败清单：');
    failures.forEach((f) => console.log(`  - [${f.id}] ${f.title}: ${f.error}`));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runBatchCli(process.argv.slice(2)).catch((err) => {
    console.error('[致命错误]', err);
    process.exit(1);
  });
}
