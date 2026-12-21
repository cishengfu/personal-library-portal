#!/usr/bin/env node
/**
 * 个人图书馆多盘配置化增量扫描引擎 V2（零第三方 npm 依赖）
 * - 接入 disk-id.mjs 多盘身份证寻盘（抗 USB 盘符漂移，首次自动签发 .library-disk.json）
 * - 接入 db.mjs（Node 24 原生 node:sqlite）实现基于 dir_fingerprints (mtime_ms, child_count) 的秒级增量快扫
 * - 支持 --full 深度校准重扫；在线盘原子更新，未插盘历史快照/指纹/封面/介绍严格保留
 * - 实时检查所有访问目录及其祖先链的 Windows Hidden / System 属性，零隐私妥协
 * - 支持旧 V1 漫画缩略图平滑复用、视频同名 .txt 考据伴随归并
 * - 同步落盘 data/library.db、data/library-index.json、data/manga-intros.json 与 4.全馆目录清单.md
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {canonicalPolicyKey,legacyPolicyKey,isDiskPolicyValid,upgradeDiskPolicyCanonicalIfEquivalent,verifyMount,tieLibrary,lockHomes,publishable,safeDirectory,safeThumb,hash} from './guard.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  winNaturalCompare,
  stripOrderPrefix,
  writeFileAtomic, commitPublication,
  groupCompanionFiles,
  DEFAULT_COMPANION_RULES,
  isSafeThumbForCleanup,
  readTextSmart,
  resolveDesktopIniDisplayName
} from './lib-utils.mjs';
import {
  shortHash,
  normalizeMountRoot,
  normalizeRelPathKey,
  toDiskRelativePath,
  buildItemId,
  buildLegacyV1ItemId,
  buildWorkKey,
  inferLegacyDiskUid,
  discoverDrives
} from './disk-id.mjs';
import { openLibraryDb } from './db.mjs';
import { isMatureFolderName, isMatureVaultPath, normalizeMatureVaultConfig } from './vault.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORTAL_ROOT = path.resolve(__dirname, '..');
const HELPER_PS1 = path.join(__dirname, 'win-helper.ps1');

const AUDIO_EXTS = new Set([
  '.flac', '.mp3', '.wav', '.aiff', '.aif', '.m4a', '.aac', '.ogg', '.ape', '.dsf', '.dff', '.opus', '.wma', '.alac'
]);
const MUSIC_ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);
const ARCHIVE_EXTS = new Set(['.zip', '.cbz', '.cbr', '.rar', '.7z']);

// ---------- 通用工具函数 ----------

function normPathKey(p) {
  if (!p) return '';
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function extractYear(name) {
  const m = name.match(/[（(](\d{4})[)）]/);
  if (m) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= 2099) return y;
  }
  return null;
}

function cleanVideoTitle(rawName, isFile) {
  let name = rawName;
  if (isFile) {
    name = name.replace(/\.[^.]+$/, '');
    name = name.replace(/\.\d{7,}$/, '');
  }
  return name.trim() || rawName;
}

function extractNovelAuthor(rawName) {
  const base = rawName.replace(/\.[^.]+$/, '');
  const m = base.match(/作者[：:]\s*([^\s（(\[]+)/);
  return m ? m[1].trim() : null;
}

function parseMusicFileName(rawName) {
  const ext = path.extname(rawName);
  const base = rawName.slice(0, rawName.length - ext.length).trim();
  const format = ext ? ext.slice(1).toUpperCase() : '';
  const sepIdx = base.indexOf(' - ');
  if (sepIdx > 0) {
    const artist = base.slice(0, sepIdx).trim();
    const title = base.slice(sepIdx + 3).trim();
    if (artist && title) {
      return { artist, title, format };
    }
  }
  return { artist: null, title: base, format };
}

function normalizeIntroText(rawText, maxChars = 0) {
  let text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (maxChars > 0 && text.length > maxChars) {
    text = text.slice(0, maxChars).trimEnd() + '\n\n……（已按配置截断）';
  }
  return text;
}

function buildIntroPreview(introText, maxLen = 140) {
  if (!introText) return '';
  const flat = introText.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return flat.slice(0, maxLen).trimEnd() + '…';
}

function getDirShallowSignature(dirPath) {
  try {
    const st = fs.statSync(dirPath);
    const children = fs.readdirSync(dirPath);
    return {
      mtimeMs: Math.round(st.mtimeMs),
      childCount: children.length
    };
  } catch(error) { throw new Error('目录指纹读取失败 '+error.code,{cause:error}); }
}

function collectAncestorPaths(targetDir, driveRoot) {
  const rootNorm = normPathKey(driveRoot);
  const paths = [];
  let cur = path.win32.resolve(targetDir);
  let guard = 0;
  while(cur && guard < 256){
    if (normPathKey(cur) === rootNorm) break;
    paths.push(cur);
    const parent = path.win32.dirname(cur);
    if (!parent || normPathKey(parent) === normPathKey(cur)) break;
    cur = parent;
    guard++;
  }
  if(normPathKey(cur)!==rootNorm) throw Error('扫描入口不在预期卷内');
  return paths;
}

/**
 * 单次扫盘复用的轻量 PowerShell scan-daemon 客户端（全程只启动 1 个短命进程，扫完立即退出）
 */
class ScanHelperClient {
  constructor(helperScript = HELPER_PS1) {
    this.helperScript = helperScript;
    this.proc = null;
    this.rl = null;
    this.pending = new Map();
    this.seq = 0;
    this.readyPromise = null;
  }

  async start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise((resolve, reject) => {
      const proc = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy', 'Bypass',
          '-File', this.helperScript,
          '-Action', 'scan-daemon'
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = proc;
      let ready = false;
      let stderrBuf = '';

      const boot=setTimeout(()=>{if(!ready){reject(Error('扫描助手启动超时'));proc.kill();}},15000);
      proc.once('exit',()=>clearTimeout(boot));
      proc.stdin.on('error',err=>{for(const p of this.pending.values())p.reject(err);this.pending.clear();proc.kill()});
      proc.stderr.on('data', (chunk) => {
        stderrBuf=(stderrBuf+chunk.toString('utf8')).slice(-2048);
      });

      const rl = readline.createInterface({ input: proc.stdout });
      this.rl = rl;
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!ready && msg.ready) {
          ready = true;clearTimeout(boot);
          resolve();
          return;
        }
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.detail || {});
          else entry.reject(new Error(msg.error || 'scan-daemon error'));
        }
      });

      proc.on('error', (err) => {
        if (!ready) reject(err);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
      });

      proc.on('exit', (code) => {
        const err = new Error(`scan-daemon exited unexpectedly (code=${code}): ${stderrBuf.trim()}`);
        if (!ready) reject(err);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
      });
    });
    return this.readyPromise;
  }

  async call(op, payload = {}) {
    await this.start();
    const id = `req-${++this.seq}`;
    const line = JSON.stringify({ id, op, ...payload });
    return new Promise((resolve, reject) => {
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('扫描助手超时 '+op));this.proc?.kill();},['stats','thumbs'].includes(op)?300000:30000);
      const fail=err=>{clearTimeout(timer);this.pending.delete(id);reject(err);};
      this.pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v)},reject:fail});
      try{this.proc.stdin.write(line+'\n','utf8',err=>{if(err)fail(err)})}catch(err){fail(err)}
    });
  }

  async close() {
    if (!this.proc) return;
    if (this.proc.exitCode !== null || this.proc.killed) {
      this.proc = null;
      if (this.rl) {
        try { this.rl.close(); } catch {}
        this.rl = null;
      }
      return;
    }
    const proc = this.proc;
    this.proc = null;
    try {
      proc.stdin.write('{"id":"quit","op":"quit"}\n', 'utf8');
      proc.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try { proc.kill(); } catch {}
        finish();
      }, 1000);
      proc.once('exit', () => {
        clearTimeout(timer);
        finish();
      });
    });
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
  }
}

/**
 * 合并未连接（离线）硬盘的上次扫描快照（保留导出以兼容既有回归测试与平滑迁移）
 */
export function mergeOfflineDriveSnapshots({
  drives = [],
  onlineItems = [],
  onlineIntros = {},
  prevIndex = null,
  prevIntros = {},
  nowLocal = ''
} = {}) {
  const prevDrivesById = new Map(((prevIndex && prevIndex.drives) || []).map((d) => [d.id, d]));
  const prevItemsByDrive = new Map();
  for (const oldIt of (prevIndex && prevIndex.items) || []) {
    if (!oldIt || !oldIt.drive) continue;
    let arr = prevItemsByDrive.get(oldIt.drive);
    if (!arr) {
      arr = [];
      prevItemsByDrive.set(oldIt.drive, arr);
    }
    arr.push(oldIt);
  }

  const retainedItems = [];
  const retainedIntros = {};
  const retainedThumbFiles = new Set();

  const enrichedDrives = drives.map((d) => {
    if (d.ready) {
      return {
        ...d,
        offlineSnapshot: false,
        retainedItemCount: 0,
        snapshotAtLocal: nowLocal
      };
    }
    const prevDrive = prevDrivesById.get(d.id);
    const prevList = prevItemsByDrive.get(d.id) || [];
    const snapTime = (prevDrive && prevDrive.snapshotAtLocal) || (prevIndex && prevIndex.generatedAtLocal) || '';
    for (const oldItem of prevList) {
      const copy = {
        ...oldItem,
        offlineSnapshot: true,
        snapshotAtLocal: oldItem.snapshotAtLocal || snapTime
      };
      retainedItems.push(copy);
      if (copy.id && prevIntros && typeof prevIntros[copy.id] === 'string' && !(copy.id in onlineIntros)) {
        retainedIntros[copy.id] = prevIntros[copy.id];
      }
      if (copy.meta && copy.meta.thumbRelPath) {
        retainedThumbFiles.add(path.basename(copy.meta.thumbRelPath).toLowerCase());
      }
    }
    const hasPrevCap = !(d.totalBytes > 0) && prevDrive && prevDrive.totalBytes > 0;
    return {
      ...d,
      volumeLabel: d.volumeLabel || (prevDrive && prevDrive.volumeLabel) || '',
      driveFormat: d.driveFormat || (prevDrive && prevDrive.driveFormat) || '',
      totalBytes: hasPrevCap ? Number(prevDrive.totalBytes || 0) : d.totalBytes,
      usedBytes: hasPrevCap ? Number(prevDrive.usedBytes || 0) : d.usedBytes,
      freeBytes: hasPrevCap ? Number(prevDrive.freeBytes || 0) : d.freeBytes,
      offlineSnapshot: prevList.length > 0,
      retainedItemCount: prevList.length,
      snapshotAtLocal: prevList.length > 0 ? snapTime : ''
    };
  });

  return {
    drives: enrichedDrives,
    items: [...onlineItems, ...retainedItems],
    mangaIntros: { ...retainedIntros, ...onlineIntros },
    retainedThumbFiles,
    retainedOfflineItemCount: retainedItems.length
  };
}

// ---------- 核心增量扫描器 ----------

export class LibraryScanner {
  constructor(config, options = {}) {
    this.config = config;
    this.portalRoot = path.resolve(options.portalRoot || DEFAULT_PORTAL_ROOT);
    this.dbPath = options.dbPath || path.join(this.portalRoot, 'data', 'library.db');
    this.fullMode = Boolean(options.fullMode);
    this.deferPublication = Boolean(options.deferPublication);
    this.autoIssueIdentity = options.autoIssueIdentity !== false;
    this.mountedDrivesOverride = Array.isArray(options.mountedDrives) ? options.mountedDrives : null;
    this.quiet = Boolean(options.quiet);

    this.driveByUid = new Map();
    this.driveByLegacyId = new Map();
    this.hiddenSet = new Set();
    this.checkedHiddenDirs = new Set();
    this.desktopIniCache = new Map();

    this.excludeNameSet = new Set(
      (config.privacy?.excludeNames || []).map((s) => s.toLowerCase())
    );
    this.excludePatterns = (config.privacy?.excludeNamePatterns || []).map((s) => s.toLowerCase());
    this.excludeRelSet = new Set(
      (config.privacy?.excludeRelativePaths || []).map((s) => normPathKey(s))
    );
    this.placeholderSet = new Set(
      (config.privacy?.ignorePlaceholderNames || []).map((s) => s.toLowerCase())
    );
    this.pinnedMangaSet = new Set(config.manga?.pinnedNames || []);
    this.videoAuxFolderNames = (Array.isArray(config.video?.auxFolderNames) ? config.video.auxFolderNames : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    const rawVideoMetaRel = typeof config.video?.metadataRelDir === 'string'
      ? config.video.metadataRelDir.trim()
      : '';
    const videoMetaSegs = (rawVideoMetaRel && !/^[a-zA-Z]:/.test(rawVideoMetaRel) && !/^[\\/]/.test(rawVideoMetaRel))
      ? rawVideoMetaRel.split(/[\\/]+/).filter(Boolean)
      : [];
    this.videoMetaRelKey = (videoMetaSegs.length > 0 && !videoMetaSegs.some((s) => s === '.' || s === '..' || /[\x00-\x1f<>:"|?*]/.test(s)))
      ? videoMetaSegs.join('\\').toLowerCase()
      : '';

    this.items = [];
    this.mangaIntrosByItemId = {};
    this.mangaIntroRecords = []; // { workKey, itemId, introText, sourceMtimeMs, updatedAtMs }
    this.thumbTasks = [];
    this.activeOnlineThumbNames = new Set();
    this.reusedLegacyThumbCount = 0;

    // 增量指纹缓存与待测脏目录
    this.cachedFpByDisk = new Map();
    this.cachedItemById = new Map();
    this.cachedIntrosByWorkKey = new Map();
    this.dirtyDirTasks = new Map(); // fullPath -> { item, diskUid, relDirPath, mtimeMs, childCount, thumbRelPath, introMtimeMs }
    this.activeFpByDisk = new Map(); // diskUid -> Map<relDirPathKey, fpRecord>
    this.fingerprintHits = 0;
    this.fingerprintMisses = 0;

    this.privacySkippedCount = 0;
    this.desktopIniHits = [];
    this.desktopIniHitKeys = new Set();
    this.companionsEnabled = config.companions?.enabled !== false;
    this.companionRules = Array.isArray(config.companions?.rules) && config.companions.rules.length > 0
      ? config.companions.rules
      : DEFAULT_COMPANION_RULES;
    this.companionMergedCount = 0;
    this.mangaScanned = false;
    this.subCategoryOrderByCat = new Map();
    this.helper = null;
  }

  log(...args) {
    if (!this.quiet) console.log(...args);
  }

  resolveDisplayNameCached(dirPath, rawName) {
    const key = normPathKey(dirPath);
    if (this.desktopIniCache.has(key)) {
      return this.desktopIniCache.get(key) || { displayName: rawName, localized: false };
    }
    const res = resolveDesktopIniDisplayName(dirPath, rawName);
    this.desktopIniCache.set(key, res);
    return res;
  }

  applyCompanionMerge(entries) {
    if (!this.companionsEnabled || !entries || entries.length === 0) {
      return { entries: entries || [], companionsByPath: new Map() };
    }
    const res = groupCompanionFiles(entries, this.companionRules);
    this.companionMergedCount += (entries.length - res.entries.length);
    return res;
  }

  registerSubCategory(categoryId, subCategory) {
    if (!categoryId || !subCategory) return;
    let map = this.subCategoryOrderByCat.get(categoryId);
    if (!map) {
      map = new Map();
      this.subCategoryOrderByCat.set(categoryId, map);
    }
    if (!map.has(subCategory)) {
      map.set(subCategory, map.size);
    }
  }

  getSubCategoryOrder(categoryId, subCategory) {
    const map = this.subCategoryOrderByCat.get(categoryId);
    if (map && map.has(subCategory)) return map.get(subCategory);
    return Number.MAX_SAFE_INTEGER;
  }

  matchesVideoAuxFolderName(entryName) {
    if (this.videoAuxFolderNames.length === 0 || !entryName) return false;
    const rawLower = String(entryName).trim().toLowerCase();
    if (!rawLower) return false;
    const strippedLower = stripOrderPrefix(entryName).trim().toLowerCase();
    for (const pat of this.videoAuxFolderNames) {
      const pRaw = pat.toLowerCase();
      const pStrip = stripOrderPrefix(pat).trim().toLowerCase();
      if (rawLower === pRaw || (strippedLower && strippedLower === pStrip) || rawLower === pStrip) {
        return true;
      }
    }
    return false;
  }

  isVideoAuxRelExcluded(relPath) {
    if (!relPath) return false;
    const relKey = normPathKey(relPath);
    if (!relKey) return false;
    if (this.videoAuxFolderNames.length > 0) {
      const segs = relKey.split('\\').filter(Boolean);
      if (segs.some((seg) => this.matchesVideoAuxFolderName(seg))) return true;
    }
    if (this.videoMetaRelKey && (relKey === this.videoMetaRelKey || relKey.startsWith(`${this.videoMetaRelKey}\\`))) {
      return true;
    }
    return false;
  }

  isVideoAuxExcluded(fullPath, entryName, driveRoot = '') {
    if (this.matchesVideoAuxFolderName(entryName)) return true;
    if (driveRoot && this.videoMetaRelKey && fullPath) {
      const rel = normPathKey(path.relative(driveRoot, fullPath));
      if (rel === this.videoMetaRelKey || rel.startsWith(`${this.videoMetaRelKey}\\`)) {
        return true;
      }
    }
    return false;
  }

  isExcluded(fullPath, entryName, driveRoot = '', categoryId = '') {
    const lowerName = (entryName || '').toLowerCase();
    if (this.excludeNameSet.has(lowerName)) {
      this.privacySkippedCount++;
      return true;
    }
    if (categoryId === 'video' && this.isVideoAuxExcluded(fullPath, entryName, driveRoot)) {
      return true;
    }
    if (isMatureFolderName(entryName, this.config) || isMatureVaultPath(fullPath, this.config, this.liveVaultDisks)) {
      this.privacySkippedCount++;
      return true;
    }
    for (const pat of this.excludePatterns) {
      if (pat && lowerName.includes(pat)) {
        this.privacySkippedCount++;
        return true;
      }
    }
    const key = normPathKey(fullPath);
    if (this.hiddenSet.has(key)) {
      this.privacySkippedCount++;
      return true;
    }
    if (driveRoot && this.excludeRelSet.size > 0) {
      const rel = normPathKey(path.relative(driveRoot, fullPath));
      if (this.excludeRelSet.has(rel)) {
        this.privacySkippedCount++;
        return true;
      }
    }
    return false;
  }

  isPlaceholder(entryName) {
    return this.placeholderSet.has((entryName || '').toLowerCase());
  }

  async ensureDirHiddenChecked(dirs) {
    const unchecked = [];
    for (const d of dirs) {
      if (!d) continue;
      const k = normPathKey(d);
      if (!this.checkedHiddenDirs.has(k)) {
        unchecked.push(d);
      }
    }
    if (unchecked.length === 0) return;
    const res = await this.helper.call('dir-hidden', { dirs: unchecked });
    for(const d of unchecked)this.checkedHiddenDirs.add(normPathKey(d));
    for (const hp of res.hiddenPaths || []) {
      this.hiddenSet.add(normPathKey(hp));
    }
  }

  async readDirSafe(dirPath, driveRoot = '', categoryId = '') {
    if(driveRoot)safeDirectory(driveRoot,dirPath);
    await this.ensureDirHiddenChecked([dirPath]);

    const entries=fs.readdirSync(dirPath,{withFileTypes:true});
    const out = [];
    for (const dirent of entries) {
      const fullPath = path.join(dirPath, dirent.name);
      if (this.isExcluded(fullPath, dirent.name, driveRoot, categoryId)) continue;
      if (this.isPlaceholder(dirent.name)) continue;
      const isDir = dirent.isDirectory();
      const isFile = dirent.isFile();
      if (!isDir && !isFile) continue;

      let displayName = dirent.name;
      let localized = false;
      if (isDir) {
        const resolved = this.resolveDisplayNameCached(fullPath, dirent.name);
        displayName = resolved.displayName;
        localized = resolved.localized;
        if (localized) {
          const hitKey = normPathKey(fullPath);
          if (!this.desktopIniHitKeys.has(hitKey)) {
            this.desktopIniHitKeys.add(hitKey);
            this.desktopIniHits.push({ path: fullPath, rawName: dirent.name, displayName });
          }
        }
      }
      out.push({
        rawName: dirent.name,
        displayName,
        localized,
        fullPath,
        isDir,
        isFile
      });
    }
    out.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return winNaturalCompare(a.displayName, b.displayName);
    });
    return out;
  }

  recordActiveFingerprint(diskUid, fpRecord) {
    let map = this.activeFpByDisk.get(diskUid);
    if (!map) {
      map = new Map();
      this.activeFpByDisk.set(diskUid, map);
    }
    map.set(fpRecord.relDirPath, fpRecord);
  }

  createItemBase({
    categoryId,
    driveInfo,
    fullPath,
    type,
    name,
    rawName,
    folderPath,
    subCategory,
    group,
    localizedFromDesktopIni = false,
    pinned = false,
    ext = '',
    meta = {}
  }) {
    const relPath = toDiskRelativePath(fullPath, driveInfo.currentRoot) || '';
    const id = buildItemId(categoryId, driveInfo.diskUid, relPath);
    const workKey = buildWorkKey({
      categoryId,
      folderPath,
      rawName,
      name,
      isFile: type === 'file'
    });
    return {
      id,
      workKey,
      diskUid: driveInfo.diskUid,
      relPath,
      categoryId,
      subCategory,
      group,
      folderPath,
      drive: driveInfo.displayCode,
      type,
      name,
      rawName,
      localizedFromDesktopIni,
      path: fullPath,
      sizeBytes: null,
      fileCount: type === 'file' ? 1 : null,
      mtimeMs: null,
      pinned,
      ext,
      meta
    };
  }

  /**
   * 入库单条目：文件直接 stat，叶子目录先匹配 SQLite dir_fingerprints 命中则秒级复用，未命中进入脏目录队列
   */
  addItem(item, { skipDirStatsCheck = false, precomputedSig = null, thumbRelPath = null, introMtimeMs = null } = {}) {
    if (item.type === 'dir') {
      const relKey = normalizeRelPathKey(item.relPath);
      if (!skipDirStatsCheck && relKey !== null) {
        const sig = precomputedSig || getDirShallowSignature(item.path);
        const cachedFp = this.cachedFpByDisk.get(item.diskUid)?.get(relKey);
        const cachedItem = this.cachedItemById.get(item.id);
        if (
          !this.fullMode &&
          sig &&
          cachedFp &&
          cachedFp.mtimeMs === sig.mtimeMs &&
          cachedFp.childCount === sig.childCount
        ) {
          item.sizeBytes = cachedFp.cachedSizeBytes;
          item.fileCount = cachedFp.cachedFileCount;
          item.mtimeMs = cachedItem?.mtimeMs || sig.mtimeMs;
          this.fingerprintHits++;
          this.recordActiveFingerprint(item.diskUid, {
            relDirPath: relKey,
            mtimeMs: sig.mtimeMs,
            childCount: sig.childCount,
            cachedSizeBytes: cachedFp.cachedSizeBytes,
            cachedFileCount: cachedFp.cachedFileCount,
            thumbRelPath: thumbRelPath ?? cachedFp.thumbRelPath ?? null,
            introMtimeMs: introMtimeMs ?? cachedFp.introMtimeMs ?? null
          });
        } else {
          this.fingerprintMisses++;
          this.dirtyDirTasks.set(item.path, {
            item,
            diskUid: item.diskUid,
            relDirPath: relKey,
            mtimeMs: sig ? sig.mtimeMs : 0,
            childCount: sig ? sig.childCount : 0,
            thumbRelPath: thumbRelPath ?? null,
            introMtimeMs: introMtimeMs ?? null
          });
        }
      }
    } else if (item.sizeBytes == null || item.mtimeMs == null) {
      try {
        const st = fs.statSync(item.path);
        item.sizeBytes = st.size;
        item.mtimeMs = Math.round(st.mtimeMs);
        item.fileCount = 1;
      } catch(error){throw new Error('条目读取失败，已保留上版索引',{cause:error});}
    }
    this.items.push(item);
  }

  buildFolderFields(source, extraSegments = []) {
    const base = Array.isArray(source.folderPath)
      ? source.folderPath
      : (source.subCategory ? [source.subCategory] : []);
    const folderPath = [...base, ...extraSegments].filter(Boolean);
    const subCategory = folderPath.length > 0 ? stripOrderPrefix(folderPath[0]) : '';
    const group = folderPath.length > 1 ? folderPath.slice(1).map(stripOrderPrefix).join(' / ') : '';
    return { folderPath, subCategory, group };
  }

  async scanChildren(categoryId, source, driveInfo, targetDir) {
    const rawEntries = await this.readDirSafe(targetDir, driveInfo.currentRoot, categoryId);
    const { entries, companionsByPath } = this.applyCompanionMerge(rawEntries);
    const pinnedRe = source.pinnedPattern ? new RegExp(source.pinnedPattern) : null;
    const { folderPath, subCategory, group } = this.buildFolderFields(source);
    for (const entry of entries) {
      const pinned = pinnedRe ? pinnedRe.test(entry.rawName) : false;
      const ext = entry.isFile ? path.extname(entry.rawName).toLowerCase() : '';
      const meta = {};
      const comps = entry.isFile ? companionsByPath.get(entry.fullPath) : null;
      if (comps && comps.length > 0) meta.companions = comps;
      if (categoryId === 'video') {
        const year = extractYear(entry.displayName);
        if (year) meta.year = year;
      } else if (categoryId === 'literature' && entry.isFile) {
        const author = extractNovelAuthor(entry.rawName);
        if (author) meta.author = author;
      }
      this.addItem(this.createItemBase({
        categoryId,
        driveInfo,
        fullPath: entry.fullPath,
        type: entry.isDir ? 'dir' : 'file',
        name: entry.displayName,
        rawName: entry.rawName,
        folderPath,
        subCategory,
        group,
        localizedFromDesktopIni: entry.localized,
        pinned,
        ext,
        meta
      }));
    }
  }

  async scanFilesOnly(categoryId, source, driveInfo, targetDir) {
    const entries = await this.readDirSafe(targetDir, driveInfo.currentRoot, categoryId);
    const { folderPath, subCategory, group } = this.buildFolderFields(source);
    for (const entry of entries) {
      if (!entry.isFile) continue;
      this.addItem(this.createItemBase({
        categoryId,
        driveInfo,
        fullPath: entry.fullPath,
        type: 'file',
        name: entry.displayName,
        rawName: entry.rawName,
        folderPath,
        subCategory,
        group,
        localizedFromDesktopIni: entry.localized,
        pinned: false,
        ext: path.extname(entry.rawName).toLowerCase(),
        meta: {}
      }));
    }
  }

  async scanSelectedFolders(categoryId, source, driveInfo, targetDir) {
    const allow = new Set((source.onlyNames || []).map((s) => s.toLowerCase()));
    const entries = await this.readDirSafe(targetDir, driveInfo.currentRoot, categoryId);
    const { folderPath, subCategory, group } = this.buildFolderFields(source);
    for (const entry of entries) {
      if (!allow.has(entry.rawName.toLowerCase())) continue;
      this.addItem(this.createItemBase({
        categoryId,
        driveInfo,
        fullPath: entry.fullPath,
        type: entry.isDir ? 'dir' : 'file',
        name: entry.displayName,
        rawName: entry.rawName,
        folderPath,
        subCategory,
        group,
        localizedFromDesktopIni: entry.localized,
        pinned: false,
        ext: entry.isFile ? path.extname(entry.rawName).toLowerCase() : '',
        meta: {}
      }));
    }
  }

  async scanGroupedChildren(categoryId, source, driveInfo, targetDir) {
    const level1 = await this.readDirSafe(targetDir, driveInfo.currentRoot, categoryId);
    const baseMeta = this.buildFolderFields(source);
    const isCollectedVideo = categoryId === 'video' && (baseMeta.folderPath[0] || '').includes('收藏的视频');

    // 批量预检子目录隐藏属性以减少 IPC 往返
    await this.ensureDirHiddenChecked(level1.filter((g) => g.isDir).map((g) => g.fullPath));

    for (const grp of level1) {
      if (grp.isFile) {
        const fileMeta = baseMeta.folderPath.length > 0
          ? baseMeta
          : this.buildFolderFields(source, [grp.displayName]);
        this.addItem(this.createItemBase({
          categoryId,
          driveInfo,
          fullPath: grp.fullPath,
          type: 'file',
          name: grp.displayName,
          rawName: grp.rawName,
          folderPath: fileMeta.folderPath,
          subCategory: fileMeta.subCategory,
          group: fileMeta.group,
          localizedFromDesktopIni: false,
          pinned: false,
          ext: path.extname(grp.rawName).toLowerCase(),
          meta: {}
        }));
        continue;
      }

      const grpMeta = this.buildFolderFields(source, [grp.displayName]);
      const rawChildren = await this.readDirSafe(grp.fullPath, driveInfo.currentRoot, categoryId);
      const { entries: children, companionsByPath } = this.applyCompanionMerge(rawChildren);

      if (children.length === 0) {
        this.addItem(this.createItemBase({
          categoryId,
          driveInfo,
          fullPath: grp.fullPath,
          type: 'dir',
          name: grp.displayName,
          rawName: grp.rawName,
          folderPath: grpMeta.folderPath,
          subCategory: grpMeta.subCategory,
          group: grpMeta.group,
          localizedFromDesktopIni: grp.localized,
          pinned: false,
          ext: '',
          meta: {}
        }));
        continue;
      }

      for (const child of children) {
        const ext = child.isFile ? path.extname(child.rawName).toLowerCase() : '';
        const meta = {};
        const comps = child.isFile ? companionsByPath.get(child.fullPath) : null;
        if (comps && comps.length > 0) meta.companions = comps;
        let displayName = child.displayName;
        if (isCollectedVideo && child.isFile) {
          displayName = cleanVideoTitle(child.rawName, true);
        } else if (categoryId === 'literature' && child.isFile) {
          const author = extractNovelAuthor(child.rawName);
          if (author) meta.author = author;
        }
        this.addItem(this.createItemBase({
          categoryId,
          driveInfo,
          fullPath: child.fullPath,
          type: child.isDir ? 'dir' : 'file',
          name: displayName,
          rawName: child.rawName,
          folderPath: grpMeta.folderPath,
          subCategory: grpMeta.subCategory,
          group: grpMeta.group,
          localizedFromDesktopIni: child.localized,
          pinned: false,
          ext,
          meta
        }));
      }
    }
  }

  async scanTree(categoryId, source, driveInfo, targetDir) {
    const baseFolderPath = Array.isArray(source.folderPath)
      ? source.folderPath.slice()
      : (source.subCategory ? [source.subCategory] : []);
    const minShelfDepth = source.minShelfDepth != null ? Number(source.minShelfDepth) : 1;
    const expandSet = new Set((source.expandChildrenOf || []).map((s) => stripOrderPrefix(s).toLowerCase()));
    const expandSubtreeSet = new Set((source.expandSubtreeOf || []).map((s) => stripOrderPrefix(s).toLowerCase()));
    const stopSet = new Set((source.stopNames || []).map((s) => s.toLowerCase()));
    const skipRootFiles = Boolean(source.skipRootFiles);
    const pinnedMap = source.pinnedPatternsByFolder || {};

    const hasOnlyPlaceholders = (dirPath) => {
      try {
        const raw = fs.readdirSync(dirPath, { withFileTypes: true });
        return raw.length > 0 && raw.every((d) => this.isPlaceholder(d.name) || this.isExcluded(path.join(dirPath, d.name), d.name, driveInfo.currentRoot, categoryId));
      } catch {
        return false;
      }
    };

    const walk = async (curDir, relPath, depth, preloadedEntries = null, inExpandedSubtree = false) => {
      const rawEntries = preloadedEntries || await this.readDirSafe(curDir, driveInfo.currentRoot, categoryId);
      const { entries, companionsByPath } = this.applyCompanionMerge(rawEntries);
      const curFolderName = relPath.length > 0 ? stripOrderPrefix(relPath[relPath.length - 1]) : '';
      const curFolderLower = curFolderName.toLowerCase();
      const subtreeActive = inExpandedSubtree || Boolean(curFolderLower && expandSubtreeSet.has(curFolderLower));
      const shouldExpandChildDirs = subtreeActive || depth < minShelfDepth || (curFolderLower && expandSet.has(curFolderLower));
      const pinnedPatternStr = curFolderName && pinnedMap[curFolderName];
      const pinnedRe = pinnedPatternStr ? new RegExp(pinnedPatternStr) : null;
      const isCollectedVideo = categoryId === 'video' && relPath.length > 0 && relPath[0].includes('收藏的视频');

      // 同层待展开目录一次性批量检查 Hidden/System，显著减少 IPC 往返
      if (shouldExpandChildDirs) {
        const toPrefetch = [];
        for (const entry of entries) {
          if (!entry.isDir) continue;
          const cleanDirName = stripOrderPrefix(entry.displayName).toLowerCase();
          if (stopSet.has(entry.rawName.toLowerCase()) || stopSet.has(cleanDirName)) continue;
          toPrefetch.push(entry.fullPath);
        }
        if (toPrefetch.length > 0) {
          await this.ensureDirHiddenChecked(toPrefetch);
        }
      }

      for (const entry of entries) {
        if (entry.isFile) {
          if (depth === 0 && skipRootFiles) continue;
          const folderPath = [...baseFolderPath, ...relPath];
          const subCategory = folderPath.length > 0 ? stripOrderPrefix(folderPath[0]) : '';
          const group = folderPath.length > 1 ? folderPath.slice(1).map(stripOrderPrefix).join(' / ') : '';
          const ext = path.extname(entry.rawName).toLowerCase();
          const meta = {};
          const comps = companionsByPath.get(entry.fullPath);
          if (comps && comps.length > 0) meta.companions = comps;
          let displayName = entry.displayName;
          if (isCollectedVideo) {
            displayName = cleanVideoTitle(entry.rawName, true);
          } else if (categoryId === 'literature') {
            const author = extractNovelAuthor(entry.rawName);
            if (author) meta.author = author;
          }
          this.addItem(this.createItemBase({
            categoryId,
            driveInfo,
            fullPath: entry.fullPath,
            type: 'file',
            name: displayName,
            rawName: entry.rawName,
            folderPath,
            subCategory,
            group,
            localizedFromDesktopIni: false,
            pinned: pinnedRe ? pinnedRe.test(entry.rawName) : false,
            ext,
            meta
          }));
          continue;
        }

        const cleanDirName = stripOrderPrefix(entry.displayName).toLowerCase();
        const isStopped = stopSet.has(entry.rawName.toLowerCase()) || stopSet.has(cleanDirName);

        if (shouldExpandChildDirs && !isStopped) {
          const nextRel = [...relPath, entry.displayName];
          const subEntries = await this.readDirSafe(entry.fullPath, driveInfo.currentRoot, categoryId);
          if (subEntries.length === 0) {
            if (hasOnlyPlaceholders(entry.fullPath)) continue;
            const folderPath = [...baseFolderPath, ...nextRel];
            this.addItem(this.createItemBase({
              categoryId,
              driveInfo,
              fullPath: entry.fullPath,
              type: 'dir',
              name: entry.displayName,
              rawName: entry.rawName,
              folderPath,
              subCategory: folderPath.length > 0 ? stripOrderPrefix(folderPath[0]) : '',
              group: folderPath.length > 1 ? folderPath.slice(1).map(stripOrderPrefix).join(' / ') : '',
              localizedFromDesktopIni: entry.localized,
              pinned: false,
              ext: '',
              meta: {}
            }));
            continue;
          }
          await walk(entry.fullPath, nextRel, depth + 1, subEntries, subtreeActive);
        } else {
          const folderPath = [...baseFolderPath, ...relPath];
          const subCategory = folderPath.length > 0 ? stripOrderPrefix(folderPath[0]) : '';
          const group = folderPath.length > 1 ? folderPath.slice(1).map(stripOrderPrefix).join(' / ') : '';
          const meta = {};
          if (categoryId === 'video') {
            const year = extractYear(entry.displayName);
            if (year) meta.year = year;
          }
          this.addItem(this.createItemBase({
            categoryId,
            driveInfo,
            fullPath: entry.fullPath,
            type: 'dir',
            name: entry.displayName,
            rawName: entry.rawName,
            folderPath,
            subCategory,
            group,
            localizedFromDesktopIni: entry.localized,
            pinned: pinnedRe ? pinnedRe.test(entry.rawName) : false,
            ext: '',
            meta
          }));
        }
      }
    };

    await walk(targetDir, [], 0);
  }

  async scanMusic(categoryId, source, driveInfo, targetDir) {
    const langDirs = await this.readDirSafe(targetDir, driveInfo.currentRoot);
    await this.ensureDirHiddenChecked(langDirs.filter((l) => l.isDir).map((l) => l.fullPath));

    const walkAudio = async (dirPath, langName, relAlbum) => {
      const rawEntries = await this.readDirSafe(dirPath, driveInfo.currentRoot);
      const { entries, companionsByPath } = this.applyCompanionMerge(rawEntries);
      const subDirs = entries.filter((e) => e.isDir).map((e) => e.fullPath);
      if (subDirs.length > 0) await this.ensureDirHiddenChecked(subDirs);

      for (const entry of entries) {
        if (entry.isDir) {
          const nextAlbum = relAlbum ? `${relAlbum} / ${entry.displayName}` : entry.displayName;
          await walkAudio(entry.fullPath, langName, nextAlbum);
        } else {
          const ext = path.extname(entry.rawName).toLowerCase();
          const isAudio = AUDIO_EXTS.has(ext);
          const isAlbumArchive = MUSIC_ARCHIVE_EXTS.has(ext);
          if (!isAudio && !isAlbumArchive) continue;
          const parsed = parseMusicFileName(entry.rawName);
          const comps = companionsByPath.get(entry.fullPath);
          const meta = {
            artist: parsed.artist,
            format: isAlbumArchive ? `专辑包 (${parsed.format})` : parsed.format,
            album: relAlbum || null,
            isAlbumArchive
          };
          if (comps && comps.length > 0) meta.companions = comps;
          this.addItem(this.createItemBase({
            categoryId,
            driveInfo,
            fullPath: entry.fullPath,
            type: 'file',
            name: parsed.title,
            rawName: entry.rawName,
            folderPath: [langName],
            subCategory: stripOrderPrefix(langName),
            group: relAlbum,
            localizedFromDesktopIni: false,
            pinned: false,
            ext,
            meta
          }));
        }
      }
    };

    for (const lang of langDirs) {
      if (lang.isDir) {
        await walkAudio(lang.fullPath, lang.displayName, '');
      }
    }
  }

  async scanManga(categoryId, source, driveInfo, targetDir) {
    this.mangaScanned = true;
    const mangaDirs = await this.readDirSafe(targetDir, driveInfo.currentRoot);
    const thumbsCfg = this.config.thumbnails || {};
    const thumbRelDir = (thumbsCfg.dir || 'data/thumbs').replace(/\\/g, '/');
    if(thumbRelDir!=='data/thumbs')throw Error('封面目录必须为 data/thumbs');
    const thumbAbsDir = path.join(this.portalRoot, thumbRelDir);
    const thumbExt = thumbsCfg.format || 'jpg';
    if(!/^(jpg|jpeg|png|webp)$/i.test(thumbExt))throw Error('封面扩展名不正确');
    const thumbSpecKey = JSON.stringify({
      maxWidth: Number(thumbsCfg.maxWidth || 720),
      maxHeight: Number(thumbsCfg.maxHeight || 720),
      quality: Number(thumbsCfg.quality || 88),
      format: String(thumbExt).toLowerCase()
    });
    const thumbSpecPath = path.join(this.portalRoot, 'data', 'thumb-spec.json');
    let thumbSpecChanged = false;
    try {
      const prevSpec = fs.existsSync(thumbSpecPath) ? fs.readFileSync(thumbSpecPath, 'utf8').trim() : '';
      if (prevSpec !== thumbSpecKey) thumbSpecChanged = true;
    } catch {
      thumbSpecChanged = true;
    }
    this.pendingThumbSpec = { path: thumbSpecPath, key: thumbSpecKey };
    const introMaxChars = Number(this.config.manga?.introMaxChars || 0);

    for (const entry of mangaDirs) {
      if (!entry.isDir) continue;
      const relPath = toDiskRelativePath(entry.fullPath, driveInfo.currentRoot) || '';
      const relKey = normalizeRelPathKey(relPath);
      const itemId = buildItemId('manga', driveInfo.diskUid, relPath);
      const isPinned = this.pinnedMangaSet.has(entry.rawName);

      if (isPinned) {
        this.addItem(this.createItemBase({
          categoryId,
          driveInfo,
          fullPath: entry.fullPath,
          type: 'dir',
          name: entry.displayName,
          rawName: entry.rawName,
          folderPath: ['置顶与特藏'],
          subCategory: '置顶与特藏',
          group: '',
          localizedFromDesktopIni: entry.localized,
          pinned: true,
          ext: '',
          meta: { isSpecial: true }
        }));
        continue;
      }

      const workKey = buildWorkKey({
        categoryId,
        folderPath: ['漫画正篇'],
        rawName: entry.rawName,
        name: entry.displayName,
        isFile: false
      });

      const sig = getDirShallowSignature(entry.fullPath);
      // Metadata may change without changing the parent directory timestamp.
      // Recheck the bounded manga tree, still reuse directory stats and unchanged covers.

      // 未命中指纹：深度遍历最多 3 层，提取作者/版本/画质、卷压缩包、封面图、介绍.txt
      let author = null;
      let quality = null;
      const editions = [];
      let volumeCount = 0;
      const coverCandidates = [];
      const introCandidates = [];

      const inspectMangaTree = async (curDir, depth) => {
        if (depth > 3) return;
        const children = await this.readDirSafe(curDir, driveInfo.currentRoot);
        if (depth < 3) {
          const subDirs = children.filter((c) => c.isDir).map((c) => c.fullPath);
          if (subDirs.length > 0) await this.ensureDirHiddenChecked(subDirs);
        }
        for (const ch of children) {
          if (ch.isDir) {
            const m = ch.rawName.match(/^\[([^\]]+)\]\s*(.+?)(?:_([^_]+))?$/);
            if (m) {
              if (!author) author = m[1].trim();
              if (m[3] && !quality) quality = m[3].trim();
              editions.push(ch.rawName);
            } else if (depth === 1 && !ch.rawName.startsWith('[')) {
              editions.push(ch.displayName);
            }
            await inspectMangaTree(ch.fullPath, depth + 1);
          } else {
            const ext = path.extname(ch.rawName).toLowerCase();
          if (ARCHIVE_EXTS.has(ext)||ext==='.pdf') {
              volumeCount++;
            } else if (depth <= 3 && IMAGE_EXTS.has(ext)) {
              coverCandidates.push({ path: ch.fullPath, depth, name: ch.rawName });
            } else if (depth <= 3 && /介绍.*\.txt$/i.test(ch.rawName)) {
              const priority = ch.rawName.toLowerCase() === '介绍.txt' ? 0 : 1;
              introCandidates.push({ path: ch.fullPath, depth, priority });
            }
          }
        }
      };

      await inspectMangaTree(entry.fullPath, 1);

      // 优选最浅层封面图 + 平滑复用旧 V1 按 fullPath 算出的缩略图
      coverCandidates.sort((a, b) => a.depth - b.depth || winNaturalCompare(a.name, b.name));
      const cover = coverCandidates[0] || null;
      let thumbRelPath = null;
      if (cover && thumbsCfg.enabled !== false) {
        const thumbFileName = `${itemId}.${thumbExt}`;
        const thumbAbsPath=safeThumb(this.portalRoot,thumbRelDir+'/'+thumbFileName);
        thumbRelPath = `${thumbRelDir}/${thumbFileName}`;
        this.activeOnlineThumbNames.add(thumbFileName.toLowerCase());

        // 平滑迁移复用旧 V1 缩略图，避免首次升级重抽 150 张封面

        let needGenerateThumb = true;
        if (!this.fullMode && !thumbSpecChanged && fs.existsSync(thumbAbsPath)) {
          try {
            const dstStat = fs.statSync(thumbAbsPath);
            const srcStat = fs.statSync(cover.path);
            if (dstStat.size > 0 && dstStat.mtimeMs >= srcStat.mtimeMs) {
              needGenerateThumb = false;
            }
          } catch {}
        }

        if (needGenerateThumb) {
          this.thumbTasks.push({
            src: cover.path,
            dst: thumbAbsPath,
            maxWidth: thumbsCfg.maxWidth || 720,
            maxHeight: thumbsCfg.maxHeight || 720,
            quality: thumbsCfg.quality || 88,
            force: Boolean(this.fullMode || thumbSpecChanged)
          });
        }
      }

      // 优选最浅层 介绍.txt
      let introPreview = '';
      let hasIntro = false;
      let introLength = 0;
      let introMtimeMs = null;
      if (introCandidates.length > 0) {
        introCandidates.sort((a, b) => {
          if (a.priority !== b.priority) return a.priority - b.priority;
          if (a.depth !== b.depth) return a.depth - b.depth;
          try {
            return fs.statSync(b.path).size - fs.statSync(a.path).size;
          } catch {
            return 0;
          }
        });
        try {
          const introStat = fs.statSync(introCandidates[0].path);
          introMtimeMs = Math.round(introStat.mtimeMs);
          const rawIntro = readTextSmart(introCandidates[0].path);
          const cleaned = normalizeIntroText(rawIntro, introMaxChars);
          if (cleaned) {
            this.mangaIntrosByItemId[itemId] = cleaned;
            this.mangaIntroRecords.push({
              workKey,
              itemId,
              introText: cleaned,
              sourceMtimeMs: introMtimeMs,
              updatedAtMs: Date.now()
            });
            introPreview = buildIntroPreview(cleaned, 140);
            hasIntro = true;
            introLength = cleaned.length;
          }
        } catch(err){throw Error('读取漫画介绍失败',{cause:err})}
      }

      const uniqueEditions = Array.from(new Set(editions));
      const item = this.createItemBase({
        categoryId,
        driveInfo,
        fullPath: entry.fullPath,
        type: 'dir',
        name: entry.displayName,
        rawName: entry.rawName,
        folderPath: ['漫画正篇'],
        subCategory: '漫画正篇',
        group: '',
        localizedFromDesktopIni: entry.localized,
        pinned: false,
        ext: '',
        meta: {
          author: author || null,
          quality: quality || null,
          editions: uniqueEditions,
          volumeCount,
          hasCover: Boolean(cover),
          coverSourcePath: cover ? cover.path : null,
          introSourceRel: hasIntro ? toDiskRelativePath(introCandidates[0].path,driveInfo.currentRoot) : null,
          thumbRelPath,
          hasIntro,
          introLength,
          introPreview
        }
      });

      this.addItem(item, { precomputedSig: sig, thumbRelPath, introMtimeMs });
    }
  }

  resolveSourceDrive(src) {
    if(src.diskUid)return this.driveByUid.get(src.diskUid)||null;
    const matches=(this.config.drives||[]).filter(d=>d.id?.toUpperCase()===src.drive?.toUpperCase());
    if(matches.length!==1)throw Error('旧盘符来源存在歧义，请指定 diskUid');
    return this.driveByUid.get(inferLegacyDiskUid(matches[0]))||null;
  }

  async run() {
    const t0 = Date.now();
    this.log(`=== 个人图书馆多盘增量扫描引擎启动（模式：${this.fullMode ? '全量深度校准 --full' : 'SQLite 指纹增量快扫'}）===`);

    const dataDir = path.join(this.portalRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const indexPath = path.join(dataDir, 'library-index.json');
    const introsPath = path.join(dataDir, 'manga-intros.json');

    const db = openLibraryDb(this.dbPath);
    const helper = new ScanHelperClient();
    this.helper = helper;

    try {
      // 1. 多盘身份证动态寻盘 + 预加载 SQLite 指纹与离线快照基础
      this.log('[1/6] 多盘身份证寻盘与 SQLite 指纹预载...');
      tieLibrary(db,this.config,!db.listDisks().length);
      const policy=canonicalPolicyKey(this.config);
      const legacyPolicy=legacyPolicyKey(this.config);
      const prevScanPolicy=db.getMeta('scan_policy');
      this.fullMode ||= !!prevScanPolicy&&prevScanPolicy!==policy&&prevScanPolicy!==legacyPolicy;
      const knownDisks = db.listDisks();
      const mountedDrives = this.mountedDrivesOverride || (await helper.call('drives', {})).drives || [];
      const discovery = discoverDrives({
        paired:!!this.config.libraryId,
        configDrives: this.config.drives || [],
        knownDisks,
        mountedDrives,
        autoIssueIdentity:this.autoIssueIdentity && !this.config.libraryId
      });

      for (const w of discovery.warnings || []) {
        if (!this.quiet) console.warn(`  [寻盘提醒] ${w}`);
      }

      const disks = discovery.disks;
      this.liveVaultDisks = disks.filter(d => d.isOnline);
      const onlineDiskUids = [];
      for (const d of disks) {
        this.driveByUid.set(d.diskUid, d);
        if (d.legacyDriveId) this.driveByLegacyId.set(d.legacyDriveId.toUpperCase(), d);
        if (d.displayCode && d.displayCode.length === 1) {
          const code = d.displayCode.toUpperCase();
          if (!this.driveByLegacyId.has(code)) this.driveByLegacyId.set(code, d);
        }
        if (d.isOnline) {
          onlineDiskUids.push(d.diskUid);
          this.cachedFpByDisk.set(d.diskUid, db.getDirFingerprintsByDisk(d.diskUid));
          for (const oldItem of db.queryItems({ diskUid: d.diskUid, mountMap: discovery.mountMap })) {
            this.cachedItemById.set(oldItem.itemId, oldItem);
          }
        }
        const status = d.isOnline
          ? `在线(${d.currentRoot})｜已用 ${formatBytes(d.usedBytes)} / 总计 ${formatBytes(d.totalBytes)}（可用 ${formatBytes(d.freeBytes)}）${d.identityIssued ? ' [已自动签发身份证]' : ''}`
          : '未连接（离线，保留 SQLite 历史快照与指纹）';
        this.log(`  - ${d.displayCode || d.diskUid} [${d.diskUid}]: ${d.label} [${status}]`);
      }

      const allCachedIntros = db.getAllMangaIntros();
      for (const [wk, rec] of Object.entries(allCachedIntros)) {
        this.cachedIntrosByWorkKey.set(wk, rec);
      }

      // 2. 实时检查各入口及祖先目录的 Windows Hidden/System 属性
      this.log('[2/6] 建立实时 Windows Hidden / System 防线...');
      const sortedCats = [...(this.config.categories || [])].sort((a, b) => a.order - b.order);
      const ancestorCheckSet = new Set();
      const entryRootDirs = new Set();
      for (const cat of sortedCats) {
        for (const src of cat.sources || []) {
          const d = this.resolveSourceDrive(src);
          if (!d || !d.isOnline || !d.currentRoot) continue;
          const targetDir = src.path ? path.join(d.currentRoot, src.path) : d.currentRoot;
          if(src.optional&&!fs.existsSync(targetDir))continue;
          safeDirectory(d.currentRoot,targetDir);
          entryRootDirs.add(targetDir);
          for (const anc of collectAncestorPaths(targetDir, d.currentRoot)) {
            ancestorCheckSet.add(anc);
          }
        }
      }
      if (ancestorCheckSet.size > 0) {
        const ancRes = await helper.call('check-paths-hidden', { paths: Array.from(ancestorCheckSet) });
        for (const hp of ancRes.hiddenPaths || []) {
          this.hiddenSet.add(normPathKey(hp));
        }
      }
      if (entryRootDirs.size > 0) {
        await this.ensureDirHiddenChecked(Array.from(entryRootDirs));
      }

      // 3. 按声明式配置扫描所有在线盘大类
      this.log('[3/6] 扫描全馆分类与增量目录指纹比对...');
      for (const cat of sortedCats) {
        for (const src of cat.sources || []) {
          if (src.strategy === 'manga') {
            this.registerSubCategory(cat.id, '置顶与特藏');
            this.registerSubCategory(cat.id, '漫画正篇');
          } else if (Array.isArray(src.folderPath) && src.folderPath.length > 0) {
            this.registerSubCategory(cat.id, stripOrderPrefix(src.folderPath[0]));
          } else if (src.subCategory) {
            this.registerSubCategory(cat.id, stripOrderPrefix(src.subCategory));
          }
        }
        for (const src of cat.sources || []) {
          const driveInfo = this.resolveSourceDrive(src);
          if (!driveInfo || !driveInfo.isOnline || !driveInfo.currentRoot) continue;
          const targetDir = src.path ? path.join(driveInfo.currentRoot, src.path) : driveInfo.currentRoot;
          if(src.optional&&!fs.existsSync(targetDir))continue;
          safeDirectory(driveInfo.currentRoot,targetDir);

          // 检查入口目录及其祖先链是否命中隐藏/系统/隐私规则
          const ancestors = collectAncestorPaths(targetDir, driveInfo.currentRoot);
          if (ancestors.some((p) => this.isExcluded(p, path.basename(p), driveInfo.currentRoot, cat.id))) continue;

          switch (src.strategy) {
            case 'children':
              await this.scanChildren(cat.id, src, driveInfo, targetDir);
              break;
            case 'grouped_children':
              await this.scanGroupedChildren(cat.id, src, driveInfo, targetDir);
              break;
            case 'tree':
              await this.scanTree(cat.id, src, driveInfo, targetDir);
              break;
            case 'selected_folders':
              await this.scanSelectedFolders(cat.id, src, driveInfo, targetDir);
              break;
            case 'files_only':
              await this.scanFilesOnly(cat.id, src, driveInfo, targetDir);
              break;
            case 'music':
              await this.scanMusic(cat.id, src, driveInfo, targetDir);
              break;
            case 'manga':
              await this.scanManga(cat.id, src, driveInfo, targetDir);
              break;
            default:
              throw Error('未知扫描策略 '+src.strategy);
          }
        }
      }

      // 4. 仅对未命中指纹的脏目录执行原生 .NET 递归体积统计
      const dirtyPaths = Array.from(this.dirtyDirTasks.keys());
      this.log(
        `[4/6] 目录指纹汇总：命中复用 ${this.fingerprintHits} 个｜待深度测算 ${dirtyPaths.length} 个`
      );
      if (dirtyPaths.length > 0) {
        const vaultCfg = normalizeMatureVaultConfig(this.config);
        const statsExcludeNames = [
          ...(this.config.privacy?.excludeNames || []),
          ...(vaultCfg.enabled ? vaultCfg.folderNames : [])
        ];
        const statsRes = await helper.call('stats', {
          paths: dirtyPaths,
          excludeRelativePaths:this.config.privacy?.excludeRelativePaths||[],
          excludeNames: statsExcludeNames,
          excludeNamePatterns: this.config.privacy?.excludeNamePatterns || [],
          ignorePlaceholderNames: this.config.privacy?.ignorePlaceholderNames || []
        });
        const statsMap = statsRes.stats || {};
        for (const [dirPath, task] of this.dirtyDirTasks.entries()) {
          const st = statsMap[dirPath];
          if(!st)throw Error('统计未完成，已保留上版索引');
          const sizeBytes = st ? Number(st.sizeBytes || 0) : 0;
          const fileCount = st ? Number(st.fileCount || 0) : 0;
          const latestMtimeMs = st ? Number(st.latestMtimeMs || 0) : task.mtimeMs;
          task.item.sizeBytes = sizeBytes;
          task.item.fileCount = fileCount;
          task.item.mtimeMs = latestMtimeMs || task.mtimeMs;
          this.recordActiveFingerprint(task.diskUid, {
            relDirPath: task.relDirPath,
            mtimeMs: task.mtimeMs,
            childCount: task.childCount,
            cachedSizeBytes: sizeBytes,
            cachedFileCount: fileCount,
            thumbRelPath: task.thumbRelPath,
            introMtimeMs: task.introMtimeMs
          });
        }
      }

      // 5. 生成新增/变更漫画缩略图
      let thumbReport = { generated: 0, skipped: 0, failed: 0, errors: [] };
      if (this.thumbTasks.length > 0) {
        this.log(`[5/6] 生成漫画封面缩略图（待处理 ${this.thumbTasks.length} 张）...`);
        thumbReport = await helper.call('thumbs', { tasks: this.thumbTasks });
        if(thumbReport.failed)throw Error('封面生成失败，未发布不完整索引');
        this.log(`  - 新增 ${thumbReport.generated} 张，跳过 ${thumbReport.skipped} 张，失败 ${thumbReport.failed} 张`);
      } else {
        this.log(
          `[5/6] 漫画封面全部命中缓存（平滑复用旧封面 ${this.reusedLegacyThumbCount} 张，无需重新解码）`
        );
      }
      if (this.pendingThumbSpec && this.pendingThumbSpec.path) {
        try { writeFileAtomic(this.pendingThumbSpec.path, this.pendingThumbSpec.key); } catch {}
      }

      // 6. 合并 SQLite 离线盘快照 -> 原生 StrCmpLogicalW 排序 -> 落库 SQLite 与兼容导出
      this.log('[6/6] 原生 StrCmpLogicalW 排序、写入 SQLite 并同步导出视图...');
      const now = new Date();
      const nowMs = now.getTime();
      const nowLocal = formatLocalTimestamp(now);

      // 读取 SQLite 中所有离线盘条目与漫画介绍（严禁清空离线盘）
      const onlineUidSet = new Set(onlineDiskUids);
      const offlineItems = [];
      const retainedThumbFiles = new Set();
      const retainedIntrosByItemId = {};
      const offlineCountByUid = new Map();

      for (const d of disks) {
        if (d.isOnline) continue;
        const offRows = db.queryItems({ diskUid: d.diskUid, mountMap: discovery.mountMap });
        if(!isDiskPolicyValid(db,d.diskUid,this.config))continue;
        offlineCountByUid.set(d.diskUid, offRows.length);
        const snapTime = d.lastScanAtMs ? formatLocalTimestamp(new Date(d.lastScanAtMs)) : '';
        for (const row of offRows) {
          if(!publishable(row,this.config))continue;
          if (row.categoryId === 'video' && row.relPath && this.isVideoAuxRelExcluded(row.relPath)) continue;
          const metaObj = row.meta || {};
          const itemObj = {
            id: row.itemId,
            workKey: row.workKey,
            diskUid: row.diskUid,
            relPath: row.relPath,
            categoryId: row.categoryId,
            subCategory: row.subCategory || '',
            group: metaObj.group || (row.folderPath.length > 1 ? row.folderPath.slice(1).map(stripOrderPrefix).join(' / ') : ''),
            folderPath: row.folderPath,
            drive: d.displayCode || row.drive,
            type: row.type,
            name: row.name,
            rawName: row.rawName,
            localizedFromDesktopIni: Boolean(metaObj.localizedFromDesktopIni),
            path: row.path,
            sizeBytes: row.sizeBytes,
            fileCount: metaObj.fileCount != null ? Number(metaObj.fileCount) : (row.type === 'file' ? 1 : 0),
            mtimeMs: row.mtimeMs,
            pinned: row.pinned,
            ext: row.ext || '',
            meta: metaObj,
            offlineSnapshot: true,
            snapshotAtLocal: snapTime
          };
          offlineItems.push(itemObj);
          if (row.thumbRelPath) {
            retainedThumbFiles.add(path.basename(row.thumbRelPath).toLowerCase());
          } else if (metaObj.thumbRelPath) {
            retainedThumbFiles.add(path.basename(metaObj.thumbRelPath).toLowerCase());
          }
          if (row.hasIntro) {
            const introRec = this.cachedIntrosByWorkKey.get(row.workKey);
            if (introRec && introRec.introText) {
              retainedIntrosByItemId[row.itemId] = introRec.introText;
            }
          }
        }
      }

      // 若本次刚从 V1 升级且 SQLite 尚无离线盘历史记录，回退兼容旧 library-index.json 的离线快照

      const allItems = [...this.items, ...offlineItems];
      // Keep stable identities for already split works. Never reassign an ambiguous annotation.
      const groups=new Map();
      for(const it of allItems){
        const prior=this.cachedItemById.get(it.id)?.workKey;
  if(prior?.startsWith(it.workKey+'#')){
    it.workKey=prior;
    for(const rec of this.mangaIntroRecords)if(rec.itemId===it.id)rec.workKey=prior;
  }
        const g=groups.get(it.workKey)||[];g.push(it);groups.set(it.workKey,g);
      }
      for(const [k,g] of groups)if(g.length>1){
        if(db.getUserMark(k))throw Error('同名作品已有标注，请先确认归属。原记录已保留。');
        for(const it of g){
          if(it.offlineSnapshot)continue;
          it.workKey=k+'#'+hash(it.diskUid+'|'+it.relPath).slice(0,16);
          for(const rec of this.mangaIntroRecords)if(rec.itemId===it.id)rec.workKey=it.workKey;
        }
      }
      const allMangaIntros = { ...retainedIntrosByItemId, ...this.mangaIntrosByItemId };

      // 清理失效孤儿漫画缩略图（严禁删除离线盘引用的缩略图）
      let cleanedOrphanThumbs = 0;

      // 原生 StrCmpLogicalW 排序
      const uniqueSortStrings = new Set(['']);
      for (const it of allItems) {
        if (it.subCategory) uniqueSortStrings.add(it.subCategory);
        if (it.group) uniqueSortStrings.add(it.group);
        if (it.name) uniqueSortStrings.add(it.name);
        if (it.rawName) uniqueSortStrings.add(it.rawName);
        for (const seg of it.folderPath || []) {
          if (seg) {
            uniqueSortStrings.add(seg);
            uniqueSortStrings.add(stripOrderPrefix(seg));
          }
        }
      }
      const nativeSortRes = await helper.call('sort', { strings: Array.from(uniqueSortStrings) });
      const nativeRankMap = new Map((nativeSortRes.sorted || []).map((s, idx) => [s, idx]));
      const cmpNative = (a, b) => {
        const sa = String(a || '');
        const sb = String(b || '');
        if (sa === sb) return 0;
        const ra = nativeRankMap.get(sa);
        const rb = nativeRankMap.get(sb);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        return winNaturalCompare(sa, sb);
      };

      const catOrderMap = new Map(sortedCats.map((c) => [c.id, c.order]));
      for (const cat of sortedCats) {
        const topRawByClean = new Map();
        for (const it of allItems) {
          if (it.categoryId !== cat.id) continue;
          const clean = it.subCategory;
          if (!clean) continue;
          const rawTop = (it.folderPath && it.folderPath[0]) || clean;
          if (!topRawByClean.has(clean) || cmpNative(rawTop, topRawByClean.get(clean)) < 0) {
            topRawByClean.set(clean, rawTop);
          }
        }
        const orderedCleanNames = Array.from(topRawByClean.entries())
          .sort(([, ra], [, rb]) => cmpNative(ra, rb))
          .map(([clean]) => clean);
        for (const subName of orderedCleanNames) {
          this.registerSubCategory(cat.id, subName);
        }
      }

      const shelfRepMap = new Map();
      for (const it of allItems) {
        const fp = it.folderPath || [];
        let prefix = it.categoryId;
        for (let d = 0; d < fp.length; d++) {
          const rawSeg = fp[d];
          const cleanSeg = stripOrderPrefix(rawSeg);
          const slotKey = `${prefix}||${cleanSeg}`;
          const prevRaw = shelfRepMap.get(slotKey);
          if (prevRaw === undefined || cmpNative(rawSeg, prevRaw) < 0) {
            shelfRepMap.set(slotKey, rawSeg);
          }
          prefix = slotKey;
        }
      }
      const compareCanonicalPaths = (catId, pa, pb) => {
        const a = Array.isArray(pa) ? pa : [];
        const b = Array.isArray(pb) ? pb : [];
        const len = Math.min(a.length, b.length);
        let prefix = catId;
        for (let d = 0; d < len; d++) {
          const cleanA = stripOrderPrefix(a[d]);
          const cleanB = stripOrderPrefix(b[d]);
          if (cleanA !== cleanB) {
            const repA = shelfRepMap.get(`${prefix}||${cleanA}`) || a[d];
            const repB = shelfRepMap.get(`${prefix}||${cleanB}`) || b[d];
            const c = cmpNative(repA, repB);
            if (c !== 0) return c;
          }
          prefix = `${prefix}||${cleanA}`;
        }
        return a.length - b.length;
      };

      allItems.sort((a, b) => {
        const ca = catOrderMap.get(a.categoryId) ?? 999;
        const cb = catOrderMap.get(b.categoryId) ?? 999;
        if (ca !== cb) return ca - cb;
        const sa = this.getSubCategoryOrder(a.categoryId, a.subCategory);
        const sb = this.getSubCategoryOrder(b.categoryId, b.subCategory);
        if (sa !== sb) return sa - sb;
        const fp = compareCanonicalPaths(a.categoryId, a.folderPath, b.folderPath);
        if (fp !== 0) return fp;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const gc = cmpNative(a.group || '', b.group || '');
        if (gc !== 0) return gc;
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        const keyA = a.localizedFromDesktopIni ? (a.name || a.rawName || '') : (a.rawName || a.name || '');
        const keyB = b.localizedFromDesktopIni ? (b.name || b.rawName || '') : (b.rawName || b.name || '');
        return cmpNative(keyA, keyB) || cmpNative(a.rawName || '', b.rawName || '');
      });

      // 排序落定后原子写入 SQLite（仅更新在线盘，离线盘只置 is_online = 0 严禁清空）
      const onlineItemsByDisk = new Map();
      for (const uid of onlineDiskUids) onlineItemsByDisk.set(uid, []);
      for (let idx = 0; idx < allItems.length; idx++) {
        const it = allItems[idx];
        it.sortOrder = idx;
        if (it.diskUid && onlineUidSet.has(it.diskUid) && !it.offlineSnapshot) {
          onlineItemsByDisk.get(it.diskUid).push(it);
        }
      }

      for(const d of disks.filter(d=>d.isOnline)){
        if(this.config.libraryId&&!this.mountedDrivesOverride)verifyMount(d);
        if(!(this.config.categories||[]).some(c=>c.sources?.some(src=>this.resolveSourceDrive(src)===d))&&db.queryItems({diskUid:d.diskUid}).length)throw Error('已登记硬盘缺少来源，停止发布空快照');
      }
      db.transaction(() => {
        for (const d of disks) {
          if (d.isOnline) {
            db.setMeta('policy:'+d.diskUid,policy);
            db.setMeta('policy_canonical:'+d.diskUid,policy);
            db.db.prepare("DELETE FROM manga_intros WHERE item_id IN (SELECT item_id FROM items WHERE disk_uid=?)").run(d.diskUid);
            db.upsertDisk({ ...d, isOnline: true, lastScanAtMs: nowMs, updatedAtMs: nowMs }, nowMs);
            const diskItems = onlineItemsByDisk.get(d.diskUid) || [];
            const fpMap = this.activeFpByDisk.get(d.diskUid) || new Map();
            const fpList = Array.from(fpMap.values());
            const activeRelDirs = fpList.map((f) => f.relDirPath);
            db.replaceDiskItems(
              d.diskUid,
              diskItems.map((it) => ({
                itemId: it.id,
                workKey: it.workKey,
                categoryId: it.categoryId,
                subCategory: it.subCategory,
                folderPath: it.folderPath,
                name: it.name,
                rawName: it.rawName,
                relPath: it.relPath,
                type: it.type,
                ext: it.ext,
                sizeBytes: it.sizeBytes,
                mtimeMs: it.mtimeMs,
                pinned: it.pinned,
                sortOrder: it.sortOrder,
                thumbRelPath: it.meta?.thumbRelPath || null,
                hasIntro: Boolean(it.meta?.hasIntro),
                companions: it.meta?.companions || null,
                meta: {
                  ...(it.meta || {}),
                  group: it.group || '',
                  fileCount: it.fileCount,
                  localizedFromDesktopIni: Boolean(it.localizedFromDesktopIni)
                },
                updatedAtMs: nowMs
              })),
              { scanAtMs: nowMs, fingerprints: fpList, activeRelDirPaths: activeRelDirs }
            );
          } else {
            // 确保未连接的新配置盘也入库登记，但不覆盖已有历史扫描时间与快照
            if (!db.getDisk(d.diskUid)) {
              db.upsertDisk({ ...d, isOnline: false, updatedAtMs: nowMs }, nowMs);
            }
          }
        }
        db.markOfflineDisks(onlineDiskUids, nowMs);

        for (const rec of this.mangaIntroRecords) {
          db.upsertMangaIntro(rec);
        }
        db.setMeta('scan_policy',policy);db.setMeta('pending_sync','1');
        db.setMeta('last_scan_at_ms', String(nowMs));
        upgradeDiskPolicyCanonicalIfEquivalent(db,this.config);
        if (this.fullMode) db.setMeta('last_full_scan_ms', String(nowMs));
      });

      // 构建导出视图统计摘要
      const categorySummaries = sortedCats.map((cat) => {
        const catItems = allItems.filter((it) => it.categoryId === cat.id);
        const subMap = new Map();
        let totalSize = 0;
        const driveCounts = {};
        for (const it of catItems) {
          totalSize += it.sizeBytes || 0;
          driveCounts[it.drive] = (driveCounts[it.drive] || 0) + 1;
          const sk = it.subCategory || '其他';
          subMap.set(sk, (subMap.get(sk) || 0) + 1);
        }
        const subCategories = Array.from(subMap.entries())
          .sort(([na], [nb]) => {
            const oa = this.getSubCategoryOrder(cat.id, na);
            const ob = this.getSubCategoryOrder(cat.id, nb);
            if (oa !== ob) return oa - ob;
            return winNaturalCompare(na, nb);
          })
          .map(([name, count]) => ({ name, count }));
        return {
          id: cat.id,
          order: cat.order,
          title: cat.title,
          subtitle: cat.subtitle,
          icon: cat.icon,
          browseMode: cat.browseMode || 'tree',
          itemCount: catItems.length,
          totalSizeBytes: totalSize,
          driveCounts,
          subCategories
        };
      });

      const videoItems = allItems.filter((i) => i.categoryId === 'video');
      const mangaRegular = allItems.filter((i) => i.categoryId === 'manga' && !i.pinned);
      const musicItems = allItems.filter((i) => i.categoryId === 'music');
      const animeItems = videoItems.filter((i) => i.subCategory === '动漫' && !i.pinned);
      const animeByDrive = {};
      for (const a of animeItems) {
        animeByDrive[a.drive] = (animeByDrive[a.drive] || 0) + 1;
      }

      const durationMs = Date.now() - t0;
      const localizedItemCount = allItems.filter((i) => i.localizedFromDesktopIni).length;
      const exportedDrives = disks.map((d) => {
        const retainedCount = d.isOnline ? 0 : (offlineCountByUid.get(d.diskUid) || 0);
        const snapLocal = d.isOnline
          ? nowLocal
          : (d.lastScanAtMs ? formatLocalTimestamp(new Date(d.lastScanAtMs)) : '');
        return {
          id: d.displayCode || d.legacyDriveId || d.diskUid,
          diskUid: d.diskUid,
          root: d.isOnline ? d.currentRoot : d.lastMountRoot,
          label: d.label,
          role: d.role,
          ready: d.isOnline,
          volumeLabel: d.volumeLabel,
          volumeSerial: d.volumeSerial,
          driveFormat: d.driveFormat,
          totalBytes: d.totalBytes,
          freeBytes: d.freeBytes,
          usedBytes: d.usedBytes,
          usedPercent: d.totalBytes > 0 ? Number(((d.usedBytes / d.totalBytes) * 100).toFixed(2)) : 0,
          offlineSnapshot: !d.isOnline && retainedCount > 0,
          retainedItemCount: retainedCount,
          snapshotAtLocal: snapLocal
        };
      });
      const offlineDriveIds = exportedDrives.filter((d) => !d.ready).map((d) => d.id);

      const indexPayload = {
        schemaVersion:'2.1.0',policy,generationId:hash(JSON.stringify([policy,nowMs,allItems.map(i=>i.id)])),
        generatedAt: now.toISOString(),
        generatedAtLocal: nowLocal,
        scanDurationMs: durationMs,
        scanMode: this.fullMode ? 'full' : 'incremental',
        libraryTitle: this.config.libraryTitle || '个人图书馆',
        portalDir: this.portalRoot,
        drives: exportedDrives,
        summary: {
          totalItems: allItems.length,
          totalCategories: categorySummaries.length,
          totalUsedBytes: exportedDrives.reduce((s, d) => s + (d.usedBytes || 0), 0),
          totalFreeBytes: exportedDrives.reduce((s, d) => s + (d.freeBytes || 0), 0),
          totalCapacityBytes: exportedDrives.reduce((s, d) => s + (d.totalBytes || 0), 0),
          offlineDriveIds,
          retainedOfflineItemCount: offlineItems.length,
          fingerprintHits: this.fingerprintHits,
          fingerprintMisses: this.fingerprintMisses,
          highlights: {
            movies: videoItems.filter((i) => i.subCategory === '电影').length,
            tvShows: videoItems.filter((i) => i.subCategory === '电视剧').length,
            animeTotal: animeItems.length,
            animeByDrive,
            collectedVideos: videoItems.filter((i) => (i.subCategory || '').startsWith('收藏的视频')).length,
            mangaWorks: mangaRegular.length,
            mangaWithCover: mangaRegular.filter((i) => i.meta?.hasCover).length,
            mangaWithIntro: mangaRegular.filter((i) => i.meta?.hasIntro).length,
            musicTracks: musicItems.length
          },
          desktopIniLocalizedCount: localizedItemCount,
          desktopIniLocalizedDirsTotal: this.desktopIniHits.length,
          companionMergedCount: this.companionMergedCount,
          privacyGuardedNodes: this.hiddenSet.size,
          thumbnails: {
            total: this.activeOnlineThumbNames.size + retainedThumbFiles.size,
            generated: thumbReport.generated,
            skipped: thumbReport.skipped,
            reusedLegacy: this.reusedLegacyThumbCount,
            failed: thumbReport.failed,
            cleanedOrphans: cleanedOrphanThumbs
          }
        },
        categories: categorySummaries,
        items: allItems
      };

      const markdownPath = path.join(this.portalRoot, '4.全馆目录清单.md');
      if (!this.deferPublication) commitPublication(this.portalRoot,[
        [indexPath,JSON.stringify(indexPayload,null,2)],[introsPath,JSON.stringify(allMangaIntros)],
        [markdownPath,this.renderMarkdown(indexPayload)]
      ]);

      // 短命扫盘落定后尝试切回单文件 DELETE 模式，防止后续 build-portal 只读打开时在移动盘生成 -wal/-shm 侧车
      db.trySwitchToSingleFileMode();

      this.log('');
      this.log(`=== 扫描完成（耗时 ${(durationMs / 1000).toFixed(2)} 秒｜指纹命中 ${this.fingerprintHits}/${this.fingerprintHits + this.fingerprintMisses}）===`);
      this.log(`  - 总索引条目：${indexPayload.summary.totalItems}（伴随弹幕/字幕/考据/歌词归并：${this.companionMergedCount} 份）`);
      this.log(
        `  - 影视核心：电影 ${indexPayload.summary.highlights.movies}｜剧集 ${indexPayload.summary.highlights.tvShows}｜动漫 ${indexPayload.summary.highlights.animeTotal} (${JSON.stringify(animeByDrive)})｜收藏视频 ${indexPayload.summary.highlights.collectedVideos}`
      );
      this.log(
        `  - 漫画正篇：${indexPayload.summary.highlights.mangaWorks} 部（封面 ${indexPayload.summary.highlights.mangaWithCover}｜维基介绍 ${indexPayload.summary.highlights.mangaWithIntro}）`
      );
      this.log(`  - 音乐单曲：${indexPayload.summary.highlights.musicTracks} 首`);
      this.log(`  - SQLite 主库：${this.dbPath} (${formatBytes(fs.statSync(this.dbPath).size)})`);
      if (!this.deferPublication) this.log(`  - 兼容索引：${indexPath} (${formatBytes(fs.statSync(indexPath).size)})`);

      return {
        indexPayload,
        durationMs,
        fingerprintHits: this.fingerprintHits,
        fingerprintMisses: this.fingerprintMisses,
        reusedLegacyThumbCount: this.reusedLegacyThumbCount,
        cleanedOrphanThumbs
      };
    } finally {
      try { await helper.close(); } catch {}
      try { db.close(); } catch {}
    }
  }

  renderMarkdown(data) {
    const lines = [];
    lines.push(`# ${data.libraryTitle} · 全馆目录清单`);
    lines.push('');
    lines.push('> 生成时间 '+data.generatedAtLocal+' ｜ 条目 '+data.summary.totalItems+' ｜ 离线内容沿用最近一次可用的快照');
    lines.push('');

    lines.push('## 一、多盘空间总览');
    lines.push('');
    lines.push('| 盘符 | 分区定位 | 状态 | 已用空间 | 可用空间 | 总容量 | 占用率 |');
    lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: |');
    for (const d of data.drives) {
      const st = d.ready
        ? '在线'
        : (d.retainedItemCount > 0 ? `未连接（仅展示上次记录 ${d.retainedItemCount} 项）` : '未连接');
      const escCell = (s) => String(s == null ? '' : s).replace(/\|/g, '\\|');
      lines.push(
        `| **${escCell(d.id)}:\\** | ${escCell(d.label)} | ${st} | ${formatBytes(d.usedBytes)} | ${formatBytes(d.freeBytes)} | ${formatBytes(d.totalBytes)} | ${d.usedPercent}% |`
      );
    }
    lines.push('');

    lines.push('## 二、全馆分类总览');
    lines.push('');
    lines.push('| 序号 | 门类 | 条目数 | 统计体积 | 盘符分布 | 主要子分类 |');
    lines.push('| ---: | :--- | ---: | ---: | :--- | :--- |');
    for (const c of data.categories) {
      const driveText = Object.entries(c.driveCounts)
        .map(([k, v]) => `${k}盘(${v})`)
        .join(' + ') || '-';
      const subText = c.subCategories
        .slice(0, 6)
        .map((s) => `${s.name}(${s.count})`)
        .join('、') + (c.subCategories.length > 6 ? '…' : '');
      const escCell = (s) => String(s == null ? '' : s).replace(/\|/g, '\\|');
      lines.push(
        `| ${c.order} | **${escCell(c.title)}** | ${c.itemCount} | ${formatBytes(c.totalSizeBytes)} | ${escCell(driveText)} | ${escCell(subText)} |`
      );
    }
    lines.push('');

    const h = data.summary.highlights;
    const animeDist = Object.entries(h.animeByDrive || {})
      .map(([k, v]) => `${k}盘 ${v}`)
      .join(' + ');
    lines.push('### 核心馆藏速报');
    lines.push('');
    lines.push(`- **电影**：${h.movies} 部 ｜ **电视剧**：${h.tvShows} 部 ｜ **动漫**：${h.animeTotal} 部（${animeDist}）｜ **收藏视频**：${h.collectedVideos} 项`);
    lines.push(`- **漫画正篇**：${h.mangaWorks} 部（封面覆盖 ${h.mangaWithCover}/${h.mangaWorks}，维基介绍覆盖 ${h.mangaWithIntro}/${h.mangaWorks}）`);
    lines.push(`- **音乐单曲**：${h.musicTracks} 首`);
    lines.push(`- **desktop.ini 本地化显示名兼容**：已自动解析 ${data.summary.desktopIniLocalizedCount} 处`);
    lines.push('');

    lines.push('## 三、分门类完整目录');
    lines.push('');
    for (const cat of data.categories) {
      lines.push(`### ${cat.order}. ${cat.title}（${cat.itemCount} 项｜${formatBytes(cat.totalSizeBytes)}）`);
      lines.push('');
      const catItems = data.items.filter((it) => it.categoryId === cat.id);
      if (catItems.length === 0) {
        lines.push('_暂无条目_');
        lines.push('');
        continue;
      }

      const subGroups = new Map();
      for (const it of catItems) {
        const key = it.subCategory || '未分组';
        if (!subGroups.has(key)) subGroups.set(key, []);
        subGroups.get(key).push(it);
      }

      for (const [subName, list] of subGroups.entries()) {
        lines.push(`#### ${subName}（${list.length}）`);
        lines.push('');
        for (const it of list) {
          const badges = [`[${it.drive}]`];
          if (it.offlineSnapshot) badges.push('[未连接·仅作展示]');
          if (it.pinned) badges.push('[置顶]');
          if (it.group) badges.push(`[${it.group}]`);

          const extras = [];
          if (it.localizedFromDesktopIni && it.rawName !== it.name) {
            extras.push(`原目录名: ${it.rawName}`);
          }
          if (it.meta?.year) extras.push(`${it.meta.year}`);
          if (it.meta?.author) extras.push(`作者: ${it.meta.author}`);
          if (it.meta?.quality) extras.push(it.meta.quality);
          if (it.meta?.volumeCount) extras.push(`${it.meta.volumeCount} 卷`);
          if (it.meta?.artist) extras.push(it.meta.artist);
          if (it.meta?.format) extras.push(it.meta.format);
          if (Array.isArray(it.meta?.companions) && it.meta.companions.length > 0) {
            extras.push(`含${it.meta.companions.join('/')}`);
          }
          if (it.sizeBytes > 0) extras.push(formatBytes(it.sizeBytes));
          if (it.type === 'dir' && it.fileCount > 0) extras.push(`${it.fileCount} 文件`);

          const extraStr = extras.length > 0 ? ` — ${extras.join(' · ')}` : '';
          lines.push(`- ${badges.join(' ')} **${it.name}**${extraStr}`);
        }
        lines.push('');
      }
    }

    return lines.join('\n');
  }
}

export async function runScan(options = {}) {
  const portalRoot = path.resolve(options.portalRoot || DEFAULT_PORTAL_ROOT);
  const configPath = options.configPath || path.join(portalRoot, 'config.json');
  const config = options.config || JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  const scanner = new LibraryScanner(config, { ...options, portalRoot });
  const unlock=lockHomes([portalRoot]);
  try{return await scanner.run()}finally{unlock()}
}

// ---------- CLI 入口 ----------

function parseCliArgs(argv) {
  const opts = { fullMode: false, autoIssueIdentity: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--full') opts.fullMode = true;
    else if (a === '--defer-publication') opts.deferPublication=true;
    else if (a === '--no-issue-id') opts.autoIssueIdentity = false;
    else if (a === '--portal-root' && argv[i + 1]) opts.portalRoot = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.dbPath = argv[++i];
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const portalRoot = path.resolve(opts.portalRoot || DEFAULT_PORTAL_ROOT);
  const configPath = path.join(portalRoot, 'config.json');
  if (!fs.existsSync(configPath)) {
    const examplePath = path.join(portalRoot, 'config.example.json');
    console.error(`[错误] 找不到配置文件：${configPath}`);
    if (fs.existsSync(examplePath)) {
      console.error(`[提示] 请先将 ${examplePath} 复制为 config.json 并按实际馆藏盘符修改后再运行扫描。`);
    }
    process.exit(1);
  }
  await runScan(opts);
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  main().catch((err) => {
    console.error('[错误] 扫描失败：', err?.stack || err);
    process.exit(1);
  });
}
