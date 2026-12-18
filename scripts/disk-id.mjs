/**
 * 个人图书馆多硬盘身份证与双层稳定 ID 模块（零第三方依赖）
 * - 每块纳管硬盘根目录读写 .library-disk.json，彻底抵抗 USB 盘符漂移（如 G:\ -> J:\）
 * - 支持首次升级平滑签发身份证、写保护盘按 (volume_serial, volume_label) 兜底绑定
 * - 支持动态路径解析与相对路径安全校验（防御路径穿越与绝对路径注入）
 * - 提供双层稳定 ID：
 *   1) item_id（物理条目主键）：${categoryId}-${shortHash(diskUid + ':' + normRelPath)}
 *   2) work_key（作品逻辑主键）：work:${categoryId}:${normShelfChain}:${canonicalWorkTitle}
 *      支持跨盘搬家与连载/完结状态后缀变化时自动继承个人标注
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  stripOrderPrefix,
  writeFileAtomic,
  normalizeLocalWinPath,
  isPathWithinRoot
} from './lib-utils.mjs';

export const DISK_IDENTITY_FILENAME = '.library-disk.json';
export const DISK_IDENTITY_SCHEMA_VERSION = 1;

export const DEFAULT_LEGACY_DISK_UIDS = Object.freeze({
  F: 'disk-f-primary',
  G: 'disk-g-overflow'
});

const VALID_DISK_UID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,12}$/;
const BILIBILI_BV_SUFFIX_RE = /\.BV[0-9A-Za-z]{10,12}(?:\.\d{5,})?$/i;
const BILIBILI_AV_SUFFIX_RE = /\.av\d{5,}(?:\.\d{5,})?$/i;
const DYNAMIC_STATUS_SUFFIX_RE = /\s*[-—–]\s*\[(?:连载中|已完结|完结|正在施工中|停更|作者[^\]]*)\]\s*$/i;

/**
 * 与 V1 保持一致的 12 位 SHA-1 短哈希（兼容漫画缩略图命名校验正则）
 */
export function shortHash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

/**
 * 规范化磁盘挂载根目录：
 * - 标准盘符（如 "F"、"F:"、"f:/"、"F:\\"）统一输出 "F:\\"
 * - 测试用本地模拟根目录（如临时目录路径）输出无末尾斜杠的规范绝对路径
 * - 拒绝空字节、UNC 路径与非法输入
 */
export function normalizeMountRoot(rawRoot) {
  if (typeof rawRoot !== 'string') return '';
  const trimmed = rawRoot.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  if (trimmed.startsWith('\\\\')) return '';

  const driveOnly = trimmed.match(/^([A-Za-z]):?[\\/]?$/);
  if (driveOnly) {
    return `${driveOnly[1].toUpperCase()}:\\`;
  }
  return normalizeLocalWinPath(trimmed);
}

/**
 * 提取标准盘符字母（如 "J:\\" -> "J"）；非标准盘根（如模拟子目录）返回 ""
 */
export function extractDriveLetter(mountRoot) {
  const norm = normalizeMountRoot(mountRoot);
  const m = norm.match(/^([A-Za-z]):\\$/);
  return m ? m[1].toUpperCase() : '';
}

/**
 * 规范化盘内相对路径（保留原大小写用于展示与路径拼装），严防路径穿越与绝对路径注入
 * 空字符串表示磁盘根目录自身；非法路径返回 null
 */
export function normalizeRelPath(rawRelPath) {
  if (rawRelPath == null || rawRelPath === '') return '';
  if (typeof rawRelPath !== 'string') return null;
  if (rawRelPath.includes('\0')) return null;

  const replaced = rawRelPath.trim().replace(/\//g, '\\');
  if (!replaced) return '';
  // 拒绝盘符绝对路径与 UNC 路径
  if (/^[A-Za-z]:/.test(replaced) || replaced.startsWith('\\\\')) return null;

  const rawSegments = replaced.replace(/^\\+|\\+$/g, '').split('\\');
  const cleanSegments = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    cleanSegments.push(seg);
  }
  return cleanSegments.join('\\');
}

/**
 * 盘内相对路径小写标准键（用于 item_id 哈希与 dir_fingerprints 主键）
 */
export function normalizeRelPathKey(rawRelPath) {
  const clean = normalizeRelPath(rawRelPath);
  if (clean === null) return null;
  return clean.toLowerCase();
}

/**
 * 将绝对路径转为相对指定挂载根的盘内相对路径（不在根内返回 null）
 */
export function toDiskRelativePath(fullPath, mountRoot) {
  const root = normalizeMountRoot(mountRoot);
  const normFull = normalizeLocalWinPath(fullPath);
  if (!root || !normFull) return null;
  if (!isPathWithinRoot(normFull, root)) return null;
  const rel = path.win32.relative(root, normFull);
  return normalizeRelPath(rel);
}

/**
 * 根据实时 diskUid -> currentRoot 映射还原当前物理绝对路径（抗盘符漂移）
 * - 若 diskUid 未在线或 relPath 含越界穿越，返回 null
 */
export function resolveDiskPath(diskUid, relPath, mountMap) {
  if (!diskUid || !mountMap) return null;
  const rawRoot = mountMap instanceof Map ? mountMap.get(diskUid) : mountMap[diskUid];
  const root = normalizeMountRoot(rawRoot);
  if (!root) return null;

  const cleanRel = normalizeRelPath(relPath);
  if (cleanRel === null) return null;
  if (!cleanRel) return root;

  const joined = path.win32.join(root, cleanRel);
  const normJoined = normalizeLocalWinPath(joined);
  if (!normJoined || !isPathWithinRoot(normJoined, root)) return null;
  return normJoined;
}

/**
 * 物理条目主键（与盘符解耦，仅绑定 diskUid + 相对路径小写标准键）
 */
export function buildItemId(categoryId, diskUid, relPath) {
  const cat = String(categoryId || '').trim().toLowerCase();
  const uid = String(diskUid || '').trim();
  const normRel = normalizeRelPathKey(relPath);
  if (!cat || !uid || normRel === null) {
    throw new Error(`Invalid arguments for buildItemId: categoryId=${categoryId}, diskUid=${diskUid}, relPath=${relPath}`);
  }
  return `${cat}-${shortHash(`${uid}:${normRel}`)}`;
}

/**
 * 兼容 V1 的旧条目 ID（基于完整物理路径哈希，用于首次升级平滑复用已有缩略图）
 */
export function buildLegacyV1ItemId(categoryId, fullPath) {
  const cat = String(categoryId || '').trim().toLowerCase();
  return `${cat}-${shortHash(String(fullPath || ''))}`;
}

/**
 * 规范化作品标题：
 * 1) 文件级条目剥离扩展名，并额外剥离 B 站 .BVxxxxxxxxxx.cid / .cid 机器尾缀
 * 2) 剥离开头序号前缀（stripOrderPrefix，不误伤 3DS 等名称）
 * 3) 剥离末尾动态状态后缀（- [连载中] / - [已完结] / - [作者...] 等）
 * 4) 空白折叠、去首尾空白并转小写
 */
export function canonicalWorkTitle(rawTitle, { isFile = false, categoryId = '' } = {}) {
  const original = String(rawTitle || '').trim();
  if (!original) return '';

  let s = original;
  if (isFile) {
    const extStripped = s.replace(FILE_EXT_RE, '');
    if (extStripped.trim()) {
      s = extStripped.trim();
    }
    // 剥离 B 站下载视频末尾机器标识（仅剥离明确带 .BVxxx[.cid] 或 .avxxx[.cid] 的后缀，不误伤 .20261211 等日期/版本号）
    let prev = '';
    while (prev !== s) {
      prev = s;
      s = s.replace(BILIBILI_BV_SUFFIX_RE, '');
      s = s.replace(BILIBILI_AV_SUFFIX_RE, '');
      s = s.trim();
    }
  }

  s = stripOrderPrefix(s);

  let prevStatus = '';
  while (prevStatus !== s) {
    prevStatus = s;
    s = s.replace(DYNAMIC_STATUS_SUFFIX_RE, '').trim();
  }

  s = s.replace(/\s+/g, ' ').trim().toLowerCase();
  return s || original.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 规范化书架层级链（逐段去序号前缀、去空白、转小写后以 '/' 连接）
 */
export function normalizeShelfChain(folderPath) {
  if (!Array.isArray(folderPath)) return '';
  return folderPath
    .map((seg) => stripOrderPrefix(String(seg || '')).replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean)
    .join('/');
}

/**
 * 生成作品逻辑主键 work_key（个人标注唯一锚点，与盘符、盘序号、动态连载后缀解耦）
 * 格式：work:${categoryId}:${normShelfChain}:${canonicalWorkTitle}
 */
export function buildWorkKey({
  categoryId = '',
  folderPath = [],
  rawName = '',
  name = '',
  isFile = false
} = {}) {
  const cat = String(categoryId || '').trim().toLowerCase();
  const shelfChain = normalizeShelfChain(folderPath);
  const titleSource = rawName || name;
  const canonTitle = canonicalWorkTitle(titleSource, { isFile, categoryId: cat });
  return `work:${cat}:${shelfChain}:${canonTitle}`;
}

/**
 * 校验硬盘身份证结构合法性
 */
export function validateDiskIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: '身份证内容不是合法 JSON 对象' };
  }
  const diskUid = typeof raw.diskUid === 'string' ? raw.diskUid.trim() : '';
  if (!VALID_DISK_UID_RE.test(diskUid)) {
    return { valid: false, error: `非法 diskUid: ${String(raw.diskUid || '')}` };
  }
  const schemaVersion = Number(raw.schemaVersion || DISK_IDENTITY_SCHEMA_VERSION);
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    return { valid: false, error: `非法 schemaVersion: ${raw.schemaVersion}` };
  }
  const normalized = {
    schemaVersion,
    diskUid,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : diskUid,
    role: typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : 'media-overflow',
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.trim()
      ? raw.createdAt.trim()
      : new Date().toISOString()
  };
  // 预留扩展位：自定义门类声明（供未来第 N 块扩展盘挂载新分类）
  if (Array.isArray(raw.customCategories)) {
    normalized.customCategories = raw.customCategories;
  }
  return { valid: true, identity: normalized };
}

/**
 * 读取硬盘根目录下的 .library-disk.json（详细结果）
 */
export function readDiskIdentityDetailed(mountRoot) {
  const root = normalizeMountRoot(mountRoot);
  if (!root) return { exists: false, identity: null, error: '无效挂载目录' };
  const idPath = path.win32.join(root, DISK_IDENTITY_FILENAME);
  if (!fs.existsSync(idPath)) {
    return { exists: false, identity: null, error: null };
  }
  try {
    const rawText = fs.readFileSync(idPath, 'utf8');
    const parsed = JSON.parse(rawText);
    const checked = validateDiskIdentity(parsed);
    if (!checked.valid) {
      return { exists: true, identity: null, error: checked.error };
    }
    return { exists: true, identity: checked.identity, error: null };
  } catch (err) {
    return { exists: true, identity: null, error: err?.message || String(err) };
  }
}

/**
 * 读取硬盘根目录下的 .library-disk.json；不存在或格式损坏返回 null
 */
export function readDiskIdentity(mountRoot) {
  return readDiskIdentityDetailed(mountRoot).identity;
}

/**
 * 原子写入硬盘根目录 .library-disk.json；若磁盘只读/写保护则返回降级状态而不抛异常
 */
export function writeDiskIdentity(mountRoot, identity) {
  const root = normalizeMountRoot(mountRoot);
  if (!root) {
    return { ok: false, readOnly: false, error: '无效挂载目录' };
  }
  const checked = validateDiskIdentity(identity);
  if (!checked.valid) {
    return { ok: false, readOnly: false, error: checked.error };
  }
  const idPath = path.win32.join(root, DISK_IDENTITY_FILENAME);
  try {
    writeFileAtomic(idPath, `${JSON.stringify(checked.identity, null, 2)}\n`, 'utf8');
    return { ok: true, readOnly: false, path: idPath, identity: checked.identity };
  } catch (err) {
    const code = err?.code || '';
    const isReadOnly = code === 'EROFS' || code === 'EACCES' || code === 'EPERM';
    return { ok: false, readOnly: isReadOnly, code, error: err?.message || String(err) };
  }
}

/**
 * 推断老配置项（仅含 id 如 "F"/"G"）的稳定默认 diskUid
 */
export function inferLegacyDiskUid(configDrive) {
  if (!configDrive) return '';
  if (typeof configDrive.diskUid === 'string' && VALID_DISK_UID_RE.test(configDrive.diskUid.trim())) {
    return configDrive.diskUid.trim();
  }
  const code = String(configDrive.id || extractDriveLetter(configDrive.root) || '').trim().toUpperCase();
  if (DEFAULT_LEGACY_DISK_UIDS[code]) return DEFAULT_LEGACY_DISK_UIDS[code];
  if (code) return `disk-${code.toLowerCase()}`;
  return '';
}

/**
 * 为新纳管硬盘签发唯一身份证对象（预留 customCategories 扩展位）
 */
export function createNewDiskIdentity({
  label = '馆藏扩展盘',
  role = 'media-overflow',
  diskUid = '',
  seq = 3,
  customCategories = null,
  nowIso = new Date().toISOString()
} = {}) {
  const finalUid = diskUid && VALID_DISK_UID_RE.test(diskUid.trim())
    ? diskUid.trim()
    : `disk-ext-${Math.max(1, Number(seq) || 3)}-${crypto.randomBytes(3).toString('hex')}`;
  const obj = {
    schemaVersion: DISK_IDENTITY_SCHEMA_VERSION,
    diskUid: finalUid,
    label: String(label || finalUid).trim(),
    role: String(role || 'media-overflow').trim(),
    createdAt: nowIso
  };
  if (Array.isArray(customCategories) && customCategories.length > 0) {
    obj.customCategories = customCategories;
  }
  return obj;
}

/**
 * 按扩展盘预设角色生成扫描源配置（供 V2-3A 一键纳管向导复用）
 */
export function buildAdoptedDiskPreset({
  diskUid,
  preset = 'media-overflow'
} = {}) {
  if (!diskUid) throw new Error('diskUid is required');
  if (preset === 'comprehensive') {
    return [
      { categoryId: 'games', diskUid, path: '1.游戏', strategy: 'tree', minShelfDepth: 1, expandChildrenOf: ['游戏本体', '电脑', '掌机'] },
      {
        categoryId: 'video',
        diskUid,
        path: '2.影视',
        strategy: 'tree',
        minShelfDepth: 1,
        skipRootFiles: true,
        expandChildrenOf: ['收藏的视频（大多是B站扒下来的）', '演唱会、live等', '技术知识类视频'],
        expandSubtreeOf: ['收藏的视频（大多是B站扒下来的）']
      },
      { categoryId: 'music', diskUid, path: '3.音乐', strategy: 'music' },
      { categoryId: 'literature', diskUid, path: '4.文学', strategy: 'tree', minShelfDepth: 1, expandChildrenOf: ['小说', '网文'] },
      { categoryId: 'manga', diskUid, path: '5.漫画', subCategory: '漫画', strategy: 'manga' },
      { categoryId: 'gallery', diskUid, path: '6.画廊', strategy: 'tree', minShelfDepth: 1 },
      { categoryId: 'photos', diskUid, path: '7.照片', strategy: 'tree', minShelfDepth: 1 },
      { categoryId: 'knowledge', diskUid, path: '9.知识', strategy: 'tree', minShelfDepth: 1 },
      { categoryId: 'toolkit', diskUid, path: '10.工具包', strategy: 'tree', minShelfDepth: 1, expandChildrenOf: ['电脑', '手机（安卓）'] },
      { categoryId: 'backup', diskUid, path: '11.备份', strategy: 'tree', minShelfDepth: 1 },
      { categoryId: 'legacy', diskUid, path: '12.以前的一些遗留，不太好分类', strategy: 'tree', minShelfDepth: 1 }
    ];
  }
  if (preset === 'manga-overflow') {
    return [
      { categoryId: 'manga', diskUid, path: '', subCategory: '漫画', strategy: 'manga' }
    ];
  }
  // 默认：影视平铺扩展盘（兼容当前 G 盘目录形态）
  return [
    {
      categoryId: 'video',
      diskUid,
      path: '',
      strategy: 'tree',
      minShelfDepth: 1,
      skipRootFiles: true,
      expandChildrenOf: ['收藏的视频（大多是B站扒下来的）', '演唱会、live等', '技术知识类视频'],
      expandSubtreeOf: ['收藏的视频（大多是B站扒下来的）']
    },
    {
      categoryId: 'docs',
      diskUid,
      path: '',
      folderPath: ['扩展盘根目录文档'],
      strategy: 'files_only'
    }
  ];
}

/**
 * 探测 Windows 本机所有就绪文件系统盘符（含 volumeSerial / volumeLabel / 容量）
 * 优先一次轻量 PowerShell 枚举；若异常则退化为纯 Node statfsSync 扫描 A:\~Z:\
 */
export function probeWindowsDrives() {
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LibPortalVolInfo {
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
$out = @()
foreach ($di in [System.IO.DriveInfo]::GetDrives()) {
  if (-not $di.IsReady) { continue }
  $dt = [string]$di.DriveType
  if ($dt -ne 'Fixed' -and $dt -ne 'Removable') { continue }
  $root = [string]$di.Name
  $serial = ''
  try { $serial = [LibPortalVolInfo]::GetSerialHex($root) } catch {}
  $out += [ordered]@{
    root = $root
    driveLetter = $root.Substring(0, 1).ToUpperInvariant()
    ready = $true
    driveType = $dt
    volumeLabel = [string]$di.VolumeLabel
    volumeSerial = $serial
    driveFormat = [string]$di.DriveFormat
    totalBytes = [int64]$di.TotalSize
    freeBytes = [int64]$di.AvailableFreeSpace
    usedBytes = [int64]($di.TotalSize - $di.AvailableFreeSpace)
  }
}
ConvertTo-Json -InputObject @($out) -Depth 4 -Compress
`.trim();

  try {
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }
    ).trim();
    if (stdout) {
      const parsed = JSON.parse(stdout);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return arr
        .filter((d) => d && d.root)
        .map((d) => ({
          root: normalizeMountRoot(d.root),
          driveLetter: extractDriveLetter(d.root),
          ready: Boolean(d.ready),
          driveType: String(d.driveType || ''),
          volumeLabel: String(d.volumeLabel || ''),
          volumeSerial: String(d.volumeSerial || '').trim().toUpperCase(),
          driveFormat: String(d.driveFormat || ''),
          totalBytes: Number(d.totalBytes || 0),
          freeBytes: Number(d.freeBytes || 0),
          usedBytes: Number(d.usedBytes || 0)
        }));
    }
  } catch (err) {
    throw new Error('无法确认本机卷信息，保留已有目录并中止刷新', {cause:err});
  }
  throw new Error('未收到本机卷信息');
}

function normalizeSerial(serial) {
  return String(serial || '').replace(/-/g, '').trim().toUpperCase();
}

function normalizeMountedEntry(entry) {
  const root = normalizeMountRoot(entry?.root || '');
  if (!root) return null;
  const driveLetter = String(entry.driveLetter || extractDriveLetter(root) || '').trim().toUpperCase();
  const totalBytes = Number(entry.totalBytes || 0);
  const freeBytes = Number(entry.freeBytes || 0);
  const usedBytes = entry.usedBytes != null ? Number(entry.usedBytes) : Math.max(0, totalBytes - freeBytes);
  return {
    root,
    driveLetter,
    ready: entry.ready !== false,
    driveType: String(entry.driveType || 'Fixed'),
    volumeLabel: String(entry.volumeLabel || ''),
    volumeSerial: normalizeSerial(entry.volumeSerial),
    driveFormat: String(entry.driveFormat || ''),
    totalBytes,
    freeBytes,
    usedBytes
  };
}

/**
 * 动态寻盘总控：
 * 1) 优先扫描所有在线挂载盘的 .library-disk.json，直接建立 diskUid -> currentRoot 映射（抗盘符漂移）
 * 2) 无身份证的在线盘，按 (volumeSerial, volumeLabel) 兜底绑定（支持只读盘抗漂移）
 * 3) 首次升级尚无身份证时，按 configDrives 盘符与卷标匹配，自动签发 .library-disk.json（写保护静默降级）
 * 4) 未连接的已登记盘保留离线元数据（isOnline: false），供离线快照展示
 * 5) 未纳管盘收集至 unmanagedDrives，供一键纳管向导使用
 */
export function discoverDrives({
  paired = false,
  includeCandidates = false,
  configDrives = [],
  knownDisks = [],
  mountedDrives = null,
  autoIssueIdentity = true,
  nowMs = Date.now(),
  readIdentityFn = readDiskIdentityDetailed,
  writeIdentityFn = writeDiskIdentity
} = {}) {
  const warnings = [];
  const registeredByUid = new Map();

  // 合并 config.json 与 SQLite 已知硬盘登记表
  for (const cfg of configDrives || []) {
    const uid = inferLegacyDiskUid(cfg);
    if (!uid) continue;
    const cfgRoot = normalizeMountRoot(cfg.root || (cfg.id ? `${cfg.id}:\\` : ''));
    const cfgLetter = String(cfg.id || extractDriveLetter(cfgRoot) || '').trim().toUpperCase();
    registeredByUid.set(uid, {
      diskUid: uid,
      displayCode: cfg.displayCode || cfgLetter || uid,
      legacyDriveId: cfgLetter,
      configuredRoot: cfgRoot,
      label: cfg.label || uid,
      role: cfg.role || 'media-overflow',
      volumeLabel: String(cfg.volumeLabel || ''),
      volumeSerial: normalizeSerial(cfg.volumeSerial),
      identityReadOnly: cfg.identityReadOnly===true,
      lastMountRoot: cfgRoot,
      driveFormat: '',
      totalBytes: 0,
      freeBytes: 0,
      usedBytes: 0,
      lastScanAtMs: null,
      sources: cfg.sources || null
    });
  }

  for (const kd of knownDisks || []) {
    const uid = String(kd.diskUid || kd.disk_uid || '').trim();
    if (!uid) continue;
    const existing = registeredByUid.get(uid);
    if(paired&&!existing)continue;
    const kdRoot = normalizeMountRoot(kd.lastMountRoot || kd.last_mount_root || '');
    const kdDisplay = String(kd.displayCode || kd.display_code || extractDriveLetter(kdRoot) || '').trim();
    const merged = {
      diskUid: uid,
      displayCode: kdDisplay || existing?.displayCode || uid,
      legacyDriveId: existing?.legacyDriveId || extractDriveLetter(kdRoot),
      configuredRoot: existing?.configuredRoot || kdRoot,
      label: kd.label || existing?.label || uid,
      role:existing?.role || kd.role || 'media-overflow',
      volumeLabel: String(kd.volumeLabel ?? kd.volume_label ?? existing?.volumeLabel ?? ''),
      volumeSerial:existing?.volumeSerial || normalizeSerial(kd.volumeSerial ?? kd.volume_serial),
      identityReadOnly: existing?.identityReadOnly===true,
      lastMountRoot: kdRoot || existing?.lastMountRoot || '',
      driveFormat: String(kd.driveFormat ?? kd.drive_format ?? existing?.driveFormat ?? ''),
      totalBytes: Number(kd.totalBytes ?? kd.total_bytes ?? existing?.totalBytes ?? 0),
      freeBytes: Number(kd.freeBytes ?? kd.free_bytes ?? existing?.freeBytes ?? 0),
      usedBytes: Number(kd.usedBytes ?? kd.used_bytes ?? existing?.usedBytes ?? 0),
      lastScanAtMs: kd.lastScanAtMs ?? kd.last_scan_at_ms ?? existing?.lastScanAtMs ?? null,
      sources: kd.sources ?? existing?.sources ?? null
    };
    registeredByUid.set(uid, merged);
  }

  const rawMounted = Array.isArray(mountedDrives) ? mountedDrives : probeWindowsDrives();
  const serials=new Set(configDrives.map(c=>normalizeSerial(c.volumeSerial)).filter(Boolean));
  const mounted = rawMounted.map(normalizeMountedEntry).filter(m=>m?.ready&&(!paired||includeCandidates||serials.has(m.volumeSerial)));
  if(paired)autoIssueIdentity=false;

  const boundByUid = new Map();
  const matchedRoots = new Set();
  const pendingMounted = [];

  // 第一轮：优先读取每块在线盘根目录的 .library-disk.json
  const detected=mounted.map(m=>[m,readIdentityFn(m.root)]);
  const counts=new Map();
  for(const [,r] of detected)if(r?.identity)counts.set(r.identity.diskUid,(counts.get(r.identity.diskUid)||0)+1);
  for(const [m,res] of detected){
    if (res && res.identity) {
      const idObj = res.identity;
      const reg=registeredByUid.get(idObj.diskUid);
      if(!reg||counts.get(idObj.diskUid)!==1 || m.driveType==='Unknown' || (reg.volumeSerial&&reg.volumeSerial!==m.volumeSerial) || (paired&&!reg.volumeSerial)){
        warnings.push('未登记、重复或卷信息不匹配的硬盘，未启用 '+idObj.diskUid);
        continue;
      }
      const displayCode = m.driveLetter || reg?.displayCode || idObj.diskUid;
      boundByUid.set(idObj.diskUid, {
        diskUid: idObj.diskUid,
        displayCode,
        legacyDriveId: reg?.legacyDriveId || m.driveLetter,
        label: idObj.label || reg?.label || idObj.diskUid,
        role:reg.role,
        currentRoot: m.root,
        lastMountRoot: m.root,
        volumeLabel: m.volumeLabel || reg?.volumeLabel || '',
        volumeSerial: m.volumeSerial || reg?.volumeSerial || '',
        driveFormat: m.driveFormat || reg?.driveFormat || '',
        totalBytes: m.totalBytes,
        freeBytes: m.freeBytes,
        usedBytes: m.usedBytes,
        isOnline: true,
        ready: true,
        identitySource: 'file',
        identityReadOnly: false,
        identityIssued: false,
        customCategories: idObj.customCategories || null,
        lastScanAtMs: reg?.lastScanAtMs ?? null,
        sources: reg?.sources ?? null,
        updatedAtMs: nowMs
      });
      matchedRoots.add(m.root.toLowerCase());
    } else {
      if (res && res.exists && res.error) {
        warnings.push('硬盘身份证损坏，未自动认领');continue;
      }
      if(m.driveType!=='Unknown')pendingMounted.push(m);
    }
  }

  // 第二轮：对尚未携带身份证的在线盘，先用 (volumeSerial, volumeLabel) 匹配，再用配置盘符平滑迁移
  const unmatchedAfterSecondPass = [];
  for (const m of pendingMounted) {
    let matchedReg = null;
    let matchReason = '';

    // 2a: 优先通过卷序列号精确匹配（支持无身份证/写保护盘抗盘符漂移）
    if (m.volumeSerial) {
      const candidates = [];
      for (const reg of registeredByUid.values()) {
        if(boundByUid.has(reg.diskUid)||counts.has(reg.diskUid))continue;
        if (reg.volumeSerial && reg.volumeSerial === m.volumeSerial) {
          const labelExact = Boolean(reg.volumeLabel && m.volumeLabel && reg.volumeLabel.toLowerCase() === m.volumeLabel.toLowerCase());
          candidates.push({ reg, score: labelExact ? 2 : 1 });
        }
      }
      if(paired&&candidates.length){
        if(candidates.length!==1||!candidates[0].reg.identityReadOnly||mounted.filter(v=>v.volumeSerial===m.volumeSerial).length!==1){
          warnings.push('登记硬盘的身份文件缺失或卷号重复，已保留离线快照');
          continue;
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        matchedReg = candidates[0].reg;
        matchReason = 'volume-serial';
      }
    }

    // 2b: 按配置盘符（及可选卷标）匹配，实现首次升级自动发证
    if (!paired&&!matchedReg) {
      for (const reg of registeredByUid.values()) {
        if(boundByUid.has(reg.diskUid)||counts.has(reg.diskUid)||!m.volumeSerial)continue;
        const regRootLower = (reg.configuredRoot || reg.lastMountRoot || '').toLowerCase();
        const letterMatch = Boolean(reg.legacyDriveId && m.driveLetter && reg.legacyDriveId === m.driveLetter);
        const rootMatch = Boolean(regRootLower && regRootLower === m.root.toLowerCase());
        if (!letterMatch && !rootMatch) continue;
        // 若已知该盘真实卷序列号且当前盘序列号不匹配（含正常探测下缺失序列号），说明是另一块物理盘，绝不误认发证
        if (reg.volumeSerial && m.volumeSerial && reg.volumeSerial !== m.volumeSerial) {
          continue;
        }
        if (reg.volumeSerial && !m.volumeSerial && m.driveType !== 'Unknown') {
          continue;
        }
        // 若已知期望卷标，则空卷标 "" 或不同卷标的陌生盘一律拦截（仅 Unknown 退化探测无法读取卷标时例外）
        if (
          reg.volumeLabel &&
          m.driveType !== 'Unknown' &&
          reg.volumeLabel.toLowerCase() !== String(m.volumeLabel || '').toLowerCase()
        ) {
          continue;
        }
        matchedReg = reg;
        matchReason = 'config-root';
        break;
      }
    }

    if (!matchedReg) {
      unmatchedAfterSecondPass.push(m);
      continue;
    }

    let identitySource = matchReason === 'volume-serial' ? 'volume-fallback' : 'migrated';
    let identityReadOnly=Boolean(matchedReg.volumeSerial&&matchReason==='volume-serial');
    let identityIssued = false;

    if (autoIssueIdentity) {
      const newIdentity = {
        schemaVersion: DISK_IDENTITY_SCHEMA_VERSION,
        diskUid: matchedReg.diskUid,
        label: matchedReg.label,
        role: matchedReg.role,
        createdAt: new Date(nowMs).toISOString()
      };
      const writeRes = writeIdentityFn(m.root, newIdentity);
      if (writeRes && writeRes.ok) {
        identitySource = 'issued';
        identityIssued = true;
      } else {
        identityReadOnly = Boolean(writeRes?.readOnly);
        identitySource = 'volume-fallback';
        if (writeRes?.error) {
          warnings.push(`无法在 ${m.root} 写入 ${DISK_IDENTITY_FILENAME}（已退回卷序列号兜底绑定）：${writeRes.error}`);
        }
      }
    }

    boundByUid.set(matchedReg.diskUid, {
      diskUid: matchedReg.diskUid,
      displayCode: m.driveLetter || matchedReg.displayCode || matchedReg.diskUid,
      legacyDriveId: matchedReg.legacyDriveId || m.driveLetter,
      label: matchedReg.label,
      role: matchedReg.role,
      currentRoot: m.root,
      lastMountRoot: m.root,
      volumeLabel: m.volumeLabel || matchedReg.volumeLabel || '',
      volumeSerial: m.volumeSerial || matchedReg.volumeSerial || '',
      driveFormat: m.driveFormat || matchedReg.driveFormat || '',
      totalBytes: m.totalBytes,
      freeBytes: m.freeBytes,
      usedBytes: m.usedBytes,
      isOnline: true,
      ready: true,
      identitySource,
      identityReadOnly,
      identityIssued,
      customCategories: null,
      lastScanAtMs: matchedReg.lastScanAtMs ?? null,
      sources: matchedReg.sources ?? null,
      updatedAtMs: nowMs
    });
    matchedRoots.add(m.root.toLowerCase());
  }

  // 第三轮：汇总所有未连接的已登记盘（离线快照保留）
  const disks = Array.from(boundByUid.values());
  for (const reg of registeredByUid.values()) {
    if (boundByUid.has(reg.diskUid)) continue;
    disks.push({
      diskUid: reg.diskUid,
      displayCode: reg.displayCode || reg.legacyDriveId || reg.diskUid,
      legacyDriveId: reg.legacyDriveId || '',
      label: reg.label,
      role: reg.role,
      currentRoot: '',
      lastMountRoot: reg.lastMountRoot || reg.configuredRoot || '',
      volumeLabel: reg.volumeLabel || '',
      volumeSerial: reg.volumeSerial || '',
      driveFormat: reg.driveFormat || '',
      totalBytes: reg.totalBytes || 0,
      freeBytes: reg.freeBytes || 0,
      usedBytes: reg.usedBytes || 0,
      isOnline: false,
      ready: false,
      identitySource: 'offline-known',
      identityReadOnly: false,
      identityIssued: false,
      customCategories: null,
      lastScanAtMs: reg.lastScanAtMs ?? null,
      sources: reg.sources ?? null,
      updatedAtMs: nowMs
    });
  }

  // 排序：primary 主盘最前，其次在线盘，再按 displayCode / diskUid 稳定排序
  disks.sort((a, b) => {
    const pa = a.role === 'primary' ? 0 : 1;
    const pb = b.role === 'primary' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    return String(a.displayCode || a.diskUid).localeCompare(String(b.displayCode || b.diskUid));
  });

  const mountMap = new Map();
  for (const d of disks) {
    if (d.isOnline && d.currentRoot) {
      mountMap.set(d.diskUid, d.currentRoot);
    }
  }

  const primaryDisk = disks.find((d) => d.role === 'primary') || null;
  const sysDrive = String(process.env.SystemDrive || 'C:').slice(0, 1).toUpperCase();
  const unmanagedDrives = unmatchedAfterSecondPass.map((m) => ({
    ...m,
    isSystemDrive: Boolean(m.driveLetter && m.driveLetter === sysDrive)
  }));

  return {
    disks,
    mountMap,
    primaryDisk,
    unmanagedDrives,
    warnings
  };
}
