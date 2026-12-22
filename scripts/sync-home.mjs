#!/usr/bin/env node
/**
 * 个人图书馆双栖主从部署与无损双向同步工具（零第三方依赖）
 * - 本机常驻运行主场：默认 %LOCALAPPDATA%\PersonalLibraryPortal（支持 LIBRARY_PORTAL_LOCAL_HOME / config.localHomeDir 覆盖）
 * - 移动主盘母本：按 role === 'primary' 的硬盘身份证动态定位，绝不写死 F: 盘符
 * - 代码/模板/索引/缩略图按需增量原子部署至本机 SSD，使常驻 node.exe 与 win-helper.ps1 对移动硬盘零句柄占用
 * - SQLite 双端事务级 LWW 双向无损合并 + 单文件 DELETE 模式原子热备回写，严禁覆盖丢失任一端笔记
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic, stripOrderPrefix, isPathWithinRoot } from './lib-utils.mjs';
import { discoverDrives, normalizeMountRoot } from './disk-id.mjs';
import { openLibraryDb } from './db.mjs';
import {
  computeServerCodeFingerprint,
  CORE_RUNTIME_EXCLUDED_SCRIPTS,
  listCoreRuntimeFiles,
  inspectProgramDifferenceDetailed,
  checkWorkbenchCoverage,
  policyKey,
  lockHomes,
  hash,
  verifyMount,
  safeDirectory,
  safeThumb,
  tieLibrary,
  canonicalJson,
  configSyncHash,
  legacyConfigSyncHash,
  validatePortableConfig,
  upgradeDiskPolicyCanonicalIfEquivalent
} from './guard.mjs';
import { publish, publishDetailed, readJson, findPolicyOutdatedDisks } from './projection.mjs';
import { checkPortalTemplateFile } from './build-portal.mjs';
import { normalizeMatureVaultConfig, resolveSourceDiskUid } from './vault.mjs';
import {BOOKS_INDEX_SCHEMA,resolveBookMetaStoragePaths, syncBookMetadataFiles as syncBookMetadataBidirectional} from './books.mjs';
import {
  VIDEOS_INDEX_SCHEMA,
  MAX_VIDEO_COVER_UPLOAD_BYTES,
  resolveVideoMetaStoragePaths,
  syncVideoMetadataFiles as syncVideoMetadataBidirectional
} from './videos.mjs';
import {
  GALLERY_INDEX_SCHEMA,
  MAX_GALLERY_COVER_BYTES,
  GALLERY_COVER_EXTS,
  GALLERY_COVER_FILENAME_RE,
  resolveGalleryMetaStoragePaths,
  syncGalleryMetadataFiles as syncGalleryMetadataBidirectional
} from './gallery.mjs';
import { PHOTOS_INDEX_SCHEMA } from './photos.mjs';
import { MUSIC_INDEX_SCHEMA } from './music.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORTAL_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_LOCAL_HOME_DIR_NAME = 'PersonalLibraryPortal';
export const DEFAULT_DESKTOP_SHORTCUT_PATH =
  path.join(os.homedir(), 'Desktop', '1.【点我打开】个人图书馆（本机常驻）.lnk');

const SCRIPT_COPY_EXTS = new Set(['.mjs', '.ps1', '.vbs', '.bat', '.cmd', '.json', '.cs']);
const THUMB_COPY_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const VENDOR_PDFJS_COPY_EXTS = new Set(['.mjs', '.js', '.wasm', '.bcmap', '.pfb', '.ttf', '.otf', '.icc', '.json']);
const VENDOR_PDFJS_EXACT_NAMES = new Set(['LICENSE']);
const MAX_WORKBENCH_INDEX_BYTES = 64 * 1024 * 1024;

export const WORKBENCH_INDEX_SPECS = Object.freeze([
  Object.freeze({
    file: 'gallery-index.json',
    key: 'gallery',
    arrayField: 'assets',
    schema: GALLERY_INDEX_SCHEMA,
    legacySchemas: Object.freeze(['2.3.2', '2.3.1', '2.3.0', '2.2.0', '2.1.0', '2.0.0']),
    total: 'totalAssets'
  }),
  Object.freeze({ file: 'photos-index.json', key: 'photos', arrayField: 'items', schema: PHOTOS_INDEX_SCHEMA, total: 'totalItems' }),
  Object.freeze({ file: 'music-index.json', key: 'music', arrayField: 'tracks', schema: MUSIC_INDEX_SCHEMA, total: 'totalTracks' }),
  Object.freeze({ file: 'books-index.json', key: 'books', arrayField: 'books', schema: BOOKS_INDEX_SCHEMA, total: 'totalBooks' }),
  Object.freeze({ file: 'videos-index.json', key: 'videos', arrayField: 'works', schema: VIDEOS_INDEX_SCHEMA, total: 'totalWorks' })
]);

function sameDirPath(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a).toLowerCase();
  const rb = path.resolve(b).toLowerCase();
  if (ra === rb) return true;
  try {
    if (fs.existsSync(ra) && fs.existsSync(rb)) {
      return fs.realpathSync(ra).toLowerCase() === fs.realpathSync(rb).toLowerCase();
    }
  } catch {}
  return false;
}

/**
 * 解析本机常驻运行主场目录（环境变量 > config.localHomeDir > %LOCALAPPDATA%\PersonalLibraryPortal）
 */
export function resolveLocalHomeDir({ config = {}, env = process.env } = {}) {
  const fromEnv = env && typeof env.LIBRARY_PORTAL_LOCAL_HOME === 'string'
    ? env.LIBRARY_PORTAL_LOCAL_HOME.trim()
    : '';
  if (fromEnv) return path.resolve(fromEnv);

  const fromCfg = config && typeof config.localHomeDir === 'string'
    ? config.localHomeDir.trim()
    : '';
  if (fromCfg) return path.resolve(fromCfg);

  const localAppData = (env && env.LOCALAPPDATA) || path.join(os.homedir(), 'AppData', 'Local');
  return path.resolve(path.join(localAppData, DEFAULT_LOCAL_HOME_DIR_NAME));
}

/**
 * 按硬盘身份证动态定位在线的移动主盘母本目录（<PrimaryRoot>\0.个人图书馆门户）
 */
export function findPrimaryPortalDir({ config = {}, knownDisks = [], mountedDrives = null } = {}) {
  const discovery = discoverDrives({
    paired:!!config.libraryId,
    configDrives: config.drives || [],
    knownDisks,
    mountedDrives,
    autoIssueIdentity: false
  });
  const primary = discovery.primaryDisk;
  if(!primary?.isOnline||primary.identitySource!=='file')return null;
  const pinned=(config.drives||[]).filter(d=>d.role==='primary');
  if(pinned.length!==1||pinned[0].diskUid!==primary.diskUid || !pinned[0].volumeSerial || pinned[0].volumeSerial!==primary.volumeSerial)return null;
  if(!mountedDrives)verifyMount(primary);
  const root = normalizeMountRoot(primary.currentRoot);
  if (!root) return null;
  const candidate = path.win32.join(root, '0.个人图书馆门户');
  if(!fs.existsSync(path.join(candidate,'config.json')))return null;
  safeDirectory(root,candidate);
  if(!config.libraryId || readJson(path.join(candidate,'config.json')).libraryId!==config.libraryId)throw Error('主盘库标识不匹配');
  return candidate;
}

function copyFileAtomicWithMtime(srcPath, dstPath, srcStat = null) {
  const st = srcStat || fs.statSync(srcPath);
  const buf = fs.readFileSync(srcPath);
  writeFileAtomic(dstPath, buf, null);
  try {
    fs.utimesSync(dstPath, st.atime, st.mtime);
  } catch {}
  return true;
}

function copyFileAtomicIfChanged(src,dst){
  if(fs.existsSync(dst)&&hash(fs.readFileSync(src))===hash(fs.readFileSync(dst)))return false;
  return copyFileAtomicWithMtime(src,dst);
}

function syncDirFiles(srcDir, dstDir, { allowedExts = null, force = false, onlyIfNewer = false } = {}) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  let copied = 0;
  for (const dirent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!dirent.isFile()) continue;
    if (dirent.name.endsWith('.tmp')) continue;
    if (allowedExts) {
      const ext = path.extname(dirent.name).toLowerCase();
      if (!allowedExts.has(ext)) continue;
    }
    if (copyFileAtomicIfChanged(path.join(srcDir, dirent.name), path.join(dstDir, dirent.name), { force, onlyIfNewer })) {
      copied++;
    }
  }
  return copied;
}

function syncDirTree(srcDir, dstDir, { allowedExts = null, exactNames = null, force = false, onlyIfNewer = false } = {}) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  let copied = 0;
  for (const dirent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (dirent.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, dirent.name);
    const dstPath = path.join(dstDir, dirent.name);
    if (dirent.isDirectory()) {
      copied += syncDirTree(srcPath, dstPath, { allowedExts, exactNames, force, onlyIfNewer });
      continue;
    }
    if (!dirent.isFile()) continue;
    if (dirent.name.endsWith('.tmp')) continue;
    if (allowedExts || exactNames) {
      const ext = path.extname(dirent.name).toLowerCase();
      const allowedByExt = allowedExts ? allowedExts.has(ext) : false;
      const allowedByName = exactNames ? exactNames.has(dirent.name) : false;
      if (!allowedByExt && !allowedByName) continue;
    }
    if (copyFileAtomicIfChanged(srcPath, dstPath, { force, onlyIfNewer })) {
      copied++;
    }
  }
  return copied;
}

export function syncBookCoversBidirectional(dirA, dirB) {
  const SAFE_BOOK_COVER_NAME = /^[a-f0-9]{12,40}\.(jpg|jpeg|png|webp|gif)$/i;
  const copy = (src, dst) => {
    if (!fs.existsSync(src)) return 0;
    fs.mkdirSync(dst, { recursive: true });
    let count = 0;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!SAFE_BOOK_COVER_NAME.test(entry.name)) continue;
      const from = path.join(src, entry.name);
      const to = path.join(dst, entry.name);
      if (copyFileAtomicIfChanged(from, to)) count++;
    }
    return count;
  };
  return { aToB: copy(dirA, dirB), bToA: copy(dirB, dirA) };
}

export { syncBookMetadataBidirectional, syncVideoMetadataBidirectional, syncGalleryMetadataBidirectional };

/**
 * 双向增量同步影视封面缓存目录（data/video-covers/）：
 * - 严格文件名白名单 /^[a-f0-9]{12,40}\.(jpg|jpeg|png|webp)$/i
 * - 防软链、防目录联接与路径穿越，单张上限 10 MB，内容哈希变更才原子落盘
 */
export function syncVideoCoversBidirectional(dirA, dirB) {
  const SAFE_VIDEO_COVER_NAME = /^[a-f0-9]{12,40}\.(jpg|jpeg|png|webp)$/i;
  const copy = (src, dst) => {
    if (!src || !dst || sameDirPath(src, dst)) return 0;
    const absSrc = path.resolve(src);
    const absDst = path.resolve(dst);
    const srcDirSt = fs.lstatSync(absSrc, { throwIfNoEntry: false });
    if (!srcDirSt || srcDirSt.isSymbolicLink() || !srcDirSt.isDirectory()) return 0;
    const validEntries = fs.readdirSync(absSrc, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && SAFE_VIDEO_COVER_NAME.test(entry.name));
    if (validEntries.length === 0) return 0;
    const dstDirSt = fs.lstatSync(absDst, { throwIfNoEntry: false });
    if (dstDirSt && (dstDirSt.isSymbolicLink() || !dstDirSt.isDirectory())) {
      throw new Error('影视封面缓存目录为符号链接或非目录，已拒绝同步');
    }
    fs.mkdirSync(absDst, { recursive: true });
    let realSrcDir;
    let realDstDir;
    try {
      realSrcDir = fs.realpathSync.native(absSrc);
      realDstDir = fs.realpathSync.native(absDst);
    } catch {
      return 0;
    }
    let count = 0;
    for (const entry of validEntries) {
      const from = path.resolve(absSrc, entry.name);
      const to = path.resolve(absDst, entry.name);
      if (!isPathWithinRoot(from, absSrc) || !isPathWithinRoot(to, absDst)) continue;
      const fromSt = fs.lstatSync(from, { throwIfNoEntry: false });
      if (!fromSt || fromSt.isSymbolicLink() || !fromSt.isFile() || fromSt.size <= 0 || fromSt.size > MAX_VIDEO_COVER_UPLOAD_BYTES) {
        continue;
      }
      try {
        if (!isPathWithinRoot(fs.realpathSync.native(from), realSrcDir)) continue;
      } catch {
        continue;
      }
      const toSt = fs.lstatSync(to, { throwIfNoEntry: false });
      if (toSt) {
        if (toSt.isSymbolicLink() || !toSt.isFile()) continue;
        try {
          if (!isPathWithinRoot(fs.realpathSync.native(to), realDstDir)) continue;
        } catch {
          continue;
        }
      }
      if (copyFileAtomicIfChanged(from, to)) count++;
    }
    return count;
  };
  return { aToB: copy(dirA, dirB), bToA: copy(dirB, dirA) };
}

/**
 * 双向增量同步画集封面缓存目录（gallery-covers/）：
 * - 严格文件名白名单 GALLERY_COVER_FILENAME_RE + 扩展名白名单 GALLERY_COVER_EXTS
 * - 防软链、防目录联接与路径穿越，单张上限 MAX_GALLERY_COVER_BYTES，内容哈希变更才原子落盘
 */
export function syncGalleryCoversBidirectional(dirA, dirB) {
  const isAllowedGalleryCoverName = (name) =>
    GALLERY_COVER_FILENAME_RE.test(name) && GALLERY_COVER_EXTS.has(path.extname(name).toLowerCase());
  const copy = (src, dst) => {
    if (!src || !dst || sameDirPath(src, dst)) return 0;
    const absSrc = path.resolve(src);
    const absDst = path.resolve(dst);
    const srcDirSt = fs.lstatSync(absSrc, { throwIfNoEntry: false });
    if (!srcDirSt || srcDirSt.isSymbolicLink() || !srcDirSt.isDirectory()) return 0;
    const validEntries = fs.readdirSync(absSrc, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && isAllowedGalleryCoverName(entry.name));
    if (validEntries.length === 0) return 0;
    const dstDirSt = fs.lstatSync(absDst, { throwIfNoEntry: false });
    if (dstDirSt && (dstDirSt.isSymbolicLink() || !dstDirSt.isDirectory())) {
      throw new Error('画集封面缓存目录为符号链接或非目录，已拒绝同步');
    }
    fs.mkdirSync(absDst, { recursive: true });
    let realSrcDir;
    let realDstDir;
    try {
      realSrcDir = fs.realpathSync.native(absSrc);
      realDstDir = fs.realpathSync.native(absDst);
    } catch {
      return 0;
    }
    let count = 0;
    for (const entry of validEntries) {
      const from = path.resolve(absSrc, entry.name);
      const to = path.resolve(absDst, entry.name);
      if (!isPathWithinRoot(from, absSrc) || !isPathWithinRoot(to, absDst)) continue;
      const fromSt = fs.lstatSync(from, { throwIfNoEntry: false });
      if (!fromSt || fromSt.isSymbolicLink() || !fromSt.isFile() || fromSt.size <= 0 || fromSt.size > MAX_GALLERY_COVER_BYTES) {
        continue;
      }
      try {
        if (!isPathWithinRoot(fs.realpathSync.native(from), realSrcDir)) continue;
      } catch {
        continue;
      }
      const toSt = fs.lstatSync(to, { throwIfNoEntry: false });
      if (toSt) {
        if (toSt.isSymbolicLink() || !toSt.isFile()) continue;
        try {
          if (!isPathWithinRoot(fs.realpathSync.native(to), realDstDir)) continue;
        } catch {
          continue;
        }
      }
      if (copyFileAtomicIfChanged(from, to)) count++;
    }
    return count;
  };
  return { aToB: copy(dirA, dirB), bToA: copy(dirB, dirA) };
}

function extractWorkbenchTimestampMs(parsed, lstat) {
  let timestampMs = 0;
  const genMs = Number(parsed?.generatedAtMs);
  if (Number.isFinite(genMs) && genMs > 0) {
    timestampMs = genMs;
  } else if (typeof parsed?.generatedAt === 'string' && parsed.generatedAt.trim()) {
    const parsedTs = Date.parse(parsed.generatedAt);
    if (Number.isFinite(parsedTs) && parsedTs > 0) {
      timestampMs = parsedTs;
    }
  }
  if (!timestampMs) {
    timestampMs = Number.isFinite(lstat?.mtimeMs) ? lstat.mtimeMs : 0;
  }
  return timestampMs;
}

const OUTDATED_WORKBENCH_COVERAGES = new Set(['policy', 'sources', 'rescan-required']);

function inspectWorkbenchIndexFile(filePath, spec, config) {
  const unsafe = reason => ({ exists: true, valid: false, unsafe: true, outdated: false, reason });
  let lstat;
  try {
    lstat = fs.lstatSync(filePath, {throwIfNoEntry:false});
    if (!lstat) return { exists: false, valid: false, unsafe: false, outdated: false, reason: 'missing' };
  } catch { return unsafe('stat-failed'); }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { exists: true, valid: false, unsafe: true, outdated: false, reason: 'symlink-or-nonfile' };
  }
  if (lstat.size > MAX_WORKBENCH_INDEX_BYTES) return unsafe('oversized');
  let buf;
  try { buf = fs.readFileSync(filePath); }
  catch { return unsafe('read-failed'); }
  if (buf.length !== lstat.size) return unsafe('changed');
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf)); }
  catch {
    // 旧版支持从完整的另一端修复截断 JSON，读文件失败与格式损坏必须分开。
    return { exists:true, valid:false, unsafe:false, outdated:false, reason:'invalid-json', sha256:hash(buf) };
  }
  if (parsed?.schemaVersion !== spec.schema) {
    if (Array.isArray(spec.legacySchemas) && spec.legacySchemas.includes(parsed?.schemaVersion)) {
      const timestampMs = extractWorkbenchTimestampMs(parsed, lstat);
      const mtimeMs = Number.isFinite(lstat.mtimeMs) ? lstat.mtimeMs : 0;
      return {
        exists: true,
        valid: false,
        unsafe: false,
        outdated: true,
        reason: 'rescan-required',
        coverage: 'rescan-required',
        schemaVersion: parsed.schemaVersion,
        sha256: hash(buf),
        timestampMs,
        mtimeMs,
        stat: lstat
      };
    }
    return unsafe('unknown-schema');
  }
  const rows = parsed[spec.arrayField];
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id)) {
    return unsafe('invalid-items');
  }
  const total = parsed.stats?.[spec.total];
  if (total !== undefined && total !== rows.length) return unsafe('count-mismatch');
  const timestampMs = extractWorkbenchTimestampMs(parsed, lstat);
  const mtimeMs = Number.isFinite(lstat.mtimeMs) ? lstat.mtimeMs : 0;
  const coverage = checkWorkbenchCoverage(spec.key,parsed,config);
  // 严格分离「文件安全/IO/结构危险（unsafe:true）」与「规则/来源/版本过期（outdated:true, unsafe:false）」
  if (OUTDATED_WORKBENCH_COVERAGES.has(coverage)) {
    return {
      exists: true,
      valid: false,
      unsafe: false,
      outdated: true,
      reason: coverage,
      coverage,
      scanCoverageVersion: parsed.scanCoverage?.version,
      policy: parsed.scanCoverage?.policy,
      sha256: hash(buf),
      timestampMs,
      mtimeMs,
      stat: lstat
    };
  }
  if (!['legacy','complete','partial'].includes(coverage)) return unsafe(coverage);
  if (coverage !== 'legacy' && total !== rows.length) return unsafe('missing-total');
  const policy = parsed.scanCoverage?.policy;
  const roots = parsed.scanCoverage?.sources.map(s => [s.diskUid,s.root]);
  const legacyOffline = coverage === 'legacy' && rows.some(r => r.offline);
  const configured = config?.categories?.some(c =>
    c.id === (spec.key === 'books' ? 'literature' : (spec.key === 'videos' ? 'video' : spec.key)) && c.sources?.length);
  return {
    buf, coverage, policy, roots, count:rows.length, legacyOffline, configured,
    exists: true,
    valid: true,
    unsafe: false,
    outdated: false,
    sha256: hash(buf),
    timestampMs,
    mtimeMs,
    stat: lstat
  };
}

function rejectWorkbenchCopy(src, dst) {
  if (src.coverage === 'partial' || src.legacyOffline) return 'incomplete';
  if (src.coverage === 'legacy' && (!src.count || dst.policy || src.configured)) return 'rescan-required';
  // 当目标端是已识别为过期的旧索引（dst.outdated && !dst.valid）时，允许符合当前配置且完整的 src 覆盖它
  if (dst.valid && src.policy && dst.policy && (src.policy !== dst.policy || canonicalJson(src.roots) !== canonicalJson(dst.roots))) {
    return 'different-sources';
  }
  return '';
}

function unchangedWorkbenchFile(file, checked) {
  try {
    const st = fs.lstatSync(file,{throwIfNoEntry:false});
    if (!st) return !checked.exists;
    return checked.exists && st.isFile() && !st.isSymbolicLink() && st.size <= MAX_WORKBENCH_INDEX_BYTES &&
      hash(fs.readFileSync(file)) === checked.sha256;
  } catch { return false; }
}

// 先验证快照和来源，再择新。只有确认完整的扫描可以传播空目录或覆写对端过期旧索引。
export function syncWorkbenchIndexesBidirectional(peerDataDir, localDataDir, { writeBackToPrimary = true, config = null } = {}) {
  const result = {
    peerToLocal: [],
    localToPeer: [],
    unchanged: [],
    skipped: [],
    skippedReasons: {}
  };
  if (!peerDataDir || !localDataDir || sameDirPath(peerDataDir, localDataDir)) {
    return result;
  }
  for (const spec of WORKBENCH_INDEX_SPECS) {
    const peerPath = path.join(peerDataDir, spec.file);
    const localPath = path.join(localDataDir, spec.file);
    const peerInfo = inspectWorkbenchIndexFile(peerPath, spec, config);
    const localInfo = inspectWorkbenchIndexFile(localPath, spec, config);
    const skip = reason => {
      result.skipped.push(spec.key);
      result.skippedReasons[spec.key] = reason;
    };
    if (peerInfo.unsafe || localInfo.unsafe) {
      skip(peerInfo.unsafe ? peerInfo.reason : localInfo.reason);
      continue;
    }
    if (!peerInfo.valid && !localInfo.valid) {
      if (peerInfo.outdated || localInfo.outdated) {
        skip(peerInfo.outdated ? peerInfo.reason : localInfo.reason);
      } else if (peerInfo.exists || localInfo.exists) {
        skip('no-valid-source');
      }
      continue;
    }
    if (peerInfo.valid && localInfo.valid && peerInfo.sha256 === localInfo.sha256) {
      result.unchanged.push(spec.key);
      continue;
    }

    let direction = 'none';
    if (peerInfo.valid && !localInfo.valid) {
      direction = 'peer-to-local';
    } else if (!peerInfo.valid && localInfo.valid) {
      direction = writeBackToPrimary ? 'local-to-peer' : 'none';
    } else if (
      peerInfo.timestampMs > localInfo.timestampMs ||
      (peerInfo.timestampMs === localInfo.timestampMs && peerInfo.mtimeMs > localInfo.mtimeMs)
    ) {
      direction = 'peer-to-local';
    } else {
      direction = writeBackToPrimary ? 'local-to-peer' : 'none';
    }

    if (direction === 'none') { skip('read-only'); continue; }
    const toLocal = direction === 'peer-to-local';
    const [src,dst] = toLocal ? [peerInfo,localInfo] : [localInfo,peerInfo];
    // 优先核验源端是否完整（如 partial 断盘残缺始终先报可延期的 incomplete），再处理目标过期保护
    const reason = rejectWorkbenchCopy(src,dst);
    if (reason) { skip(reason); continue; }
    // 允许完整合规的新索引覆盖对端 outdated 旧索引，但禁止用更旧的索引反向覆盖更新的异策略快照或同刻篡改来源快照
    if (dst.outdated) {
      if (dst.reason === 'policy' && dst.timestampMs > src.timestampMs) {
        skip('policy');
        continue;
      }
      if (dst.reason === 'sources' && src.timestampMs <= dst.timestampMs) {
        skip('sources');
        continue;
      }
    }
    const [source,target] = toLocal ? [peerPath,localPath] : [localPath,peerPath];
    if (!unchangedWorkbenchFile(source,src) || !unchangedWorkbenchFile(target,dst)) {
      skip('changed');
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive:true });
    writeFileAtomic(target,src.buf,null);
    try { fs.utimesSync(target,src.stat.atime,src.stat.mtime); } catch {}
    (toLocal ? result.peerToLocal : result.localToPeer).push(spec.key);
  }
  return result;
}

/**
 * 双向增量补齐缩略图目录（仅补齐缺失或变更的合法图片文件，绝不误删）
 */
export function syncThumbsBidirectional(dirA,dirB){
  const copy=(src,dst)=>{
    if(!fs.existsSync(src))return 0;
    fs.mkdirSync(dst,{recursive:true});
    let count=0;
    for(const entry of fs.readdirSync(src,{withFileTypes:true})){
      if(!entry.isFile()||!/^manga-[\da-f]{12}\.(jpg|jpeg|png|webp)$/i.test(entry.name))continue;
      const a=path.join(src,entry.name),b=path.join(dst,entry.name);
      const stat=fs.statSync(a);
      if(stat.size>4*1024*1024)throw Error('封面过大');
      if(fs.existsSync(b)&&fs.statSync(b).mtimeMs>=stat.mtimeMs)continue;
      if(copyFileAtomicIfChanged(a,b))count++;
    }
    return count;
  };
  return {aToB:copy(dirA,dirB),bToA:copy(dirB,dirA)};
}
// Explicit installation only. Normal synchronization never imports application files.
export function deployCodeToLocalHome({
  sourcePortalDir,
  localHomeDir,
  force = false,
  writeBackToPrimary = false,
  onlyIfNewerCode = false
} = {}) {
  if (!sourcePortalDir || !localHomeDir) {
    throw new Error('sourcePortalDir and localHomeDir are required');
  }
  if (sameDirPath(sourcePortalDir, localHomeDir)) {
    return {
      skipped: true,
      reason: 'same-dir',
      copiedFiles: 0,
      writtenBackFiles: 0,
      thumbsSynced: { aToB: 0, bToA: 0 }
    };
  }

  if(fs.existsSync(path.join(localHomeDir,'config.json')) || fs.existsSync(path.join(localHomeDir,'data/library.db')))throw Error('本机已有门户，拒绝覆盖程序和配置');
  fs.mkdirSync(localHomeDir,{recursive:true});
  const cfg=readJson(path.join(sourcePortalDir,'config.json'));
  // Only an explicit first installation imports application files.
  cfg.offlineMirrorPaths=[];
  cfg.portalDir=localHomeDir;
  writeFileAtomic(path.join(localHomeDir,'config.json'),JSON.stringify(cfg,null,2),'utf8');
  let copiedFiles=1,writtenBackFiles=0;
  // 2. scripts/ 与 template/（源码母本 -> 本机主场）
  copiedFiles += syncDirFiles(path.join(sourcePortalDir, 'scripts'), path.join(localHomeDir, 'scripts'), {
    allowedExts: SCRIPT_COPY_EXTS,
    force,
    onlyIfNewer: onlyIfNewerCode
  });
  copiedFiles += syncDirFiles(path.join(sourcePortalDir, 'template'), path.join(localHomeDir, 'template'), {
    force,
    onlyIfNewer: onlyIfNewerCode
  });
  const srcVendorPdfJs = path.join(sourcePortalDir, 'vendor', 'pdfjs');
  if (fs.existsSync(srcVendorPdfJs)) {
    copiedFiles += syncDirTree(srcVendorPdfJs, path.join(localHomeDir, 'vendor', 'pdfjs'), {
      allowedExts: VENDOR_PDFJS_COPY_EXTS,
      exactNames: VENDOR_PDFJS_EXACT_NAMES,
      force,
      onlyIfNewer: onlyIfNewerCode
    });
  }

  // 3. data/ 核心资产（静态图标单向同步；通信口令与兼容索引双向 mtime 择新）
  const srcDataDir = path.join(sourcePortalDir, 'data');
  const dstDataDir = path.join(localHomeDir, 'data');
  fs.mkdirSync(dstDataDir, { recursive: true });
  for (const iconFile of ['library-seal.ico', 'portable-seal.ico', 'refresh-seal.ico']) {
    if(!fs.existsSync(path.join(srcDataDir,iconFile)))continue;
    if (copyFileAtomicIfChanged(path.join(srcDataDir, iconFile), path.join(dstDataDir, iconFile), {
      force,
      onlyIfNewer: onlyIfNewerCode
    })) {
      copiedFiles++;
    }
  }

  // 4. data/thumbs/ 与书籍封面/元数据双向增量补齐 + LWW 合并（主盘支持 literature.metadataRelDir 外置至文学目录）
  const thumbsSynced = syncThumbsBidirectional(
    path.join(srcDataDir, 'thumbs'),
    path.join(dstDataDir, 'thumbs')
  );
  const srcBookMeta = resolveBookMetaStoragePaths(sourcePortalDir, cfg);
  const dstBookMeta = resolveBookMetaStoragePaths(localHomeDir, cfg);
  syncBookCoversBidirectional(
    srcBookMeta.coversDir,
    dstBookMeta.coversDir
  );
  let bookMetadataWarning = '';
  try {
    syncBookMetadataBidirectional(
      srcBookMeta.metadataFile,
      dstBookMeta.metadataFile
    );
  } catch (metaErr) {
    bookMetadataWarning = `书籍元数据同步已跳过（请检查 book-metadata.json 完整性）：${metaErr?.message || String(metaErr)}`;
  }
  const srcVideoMeta = resolveVideoMetaStoragePaths(sourcePortalDir, cfg);
  const dstVideoMeta = resolveVideoMetaStoragePaths(localHomeDir, cfg);
  const videoCoversSynced = syncVideoCoversBidirectional(
    srcVideoMeta.coversDir,
    dstVideoMeta.coversDir
  );
  const videoAvatarsSynced = syncVideoCoversBidirectional(
    srcVideoMeta.avatarsDir,
    dstVideoMeta.avatarsDir
  );
  let videoMetadataWarning = '';
  try {
    syncVideoMetadataBidirectional(
      srcVideoMeta.metadataFile,
      dstVideoMeta.metadataFile
    );
  } catch (metaErr) {
    videoMetadataWarning = `影视元数据同步已跳过（请检查 video-metadata.json 完整性）：${metaErr?.message || String(metaErr)}`;
  }
  const srcGalleryMeta = resolveGalleryMetaStoragePaths(sourcePortalDir, cfg);
  const dstGalleryMeta = resolveGalleryMetaStoragePaths(localHomeDir, cfg);
  let galleryCoversSynced = { aToB: 0, bToA: 0 };
  let galleryMetadataWarning = '';
  try {
    galleryCoversSynced = syncGalleryCoversBidirectional(
      srcGalleryMeta.coversDir,
      dstGalleryMeta.coversDir
    );
  } catch (coverErr) {
    galleryMetadataWarning = `画集封面缓存同步已跳过：${coverErr?.message || String(coverErr)}`;
  }
  try {
    syncGalleryMetadataBidirectional(
      srcGalleryMeta.metadataFile,
      dstGalleryMeta.metadataFile
    );
  } catch (metaErr) {
    const msg = `画集元数据同步已跳过（请检查 gallery-metadata.json 完整性）：${metaErr?.message || String(metaErr)}`;
    galleryMetadataWarning = galleryMetadataWarning ? `${galleryMetadataWarning}；${msg}` : msg;
  }
  const workbenchIndexesSynced = syncWorkbenchIndexesBidirectional(
    srcDataDir,
    dstDataDir,
    { writeBackToPrimary: false, config: cfg }
  );

  return {
    skipped: false,
    sourcePortalDir: path.resolve(sourcePortalDir),
    localHomeDir: path.resolve(localHomeDir),
    copiedFiles,
    writtenBackFiles,
    thumbsSynced,
    videoCoversSynced,
    videoAvatarsSynced,
    galleryCoversSynced,
    workbenchIndexesSynced,
    ...(bookMetadataWarning ? { bookMetadataWarning } : {}),
    ...(videoMetadataWarning ? { videoMetadataWarning } : {}),
    ...(galleryMetadataWarning ? { galleryMetadataWarning } : {})
  };
}

/**
 * 双栖 SQLite 双向无损合并（本机主库 <-> 移动主盘母本库）
 * 合并结束后立即关闭所有连接，确保绝不持有移动主盘句柄
 */
export async function syncDatabasesBidirectional({
  primaryPortalDir,
  localHomeDir,
  writeBackToPrimary = true
} = {}) {
  if (!primaryPortalDir || !localHomeDir) {
    return { skipped: true, reason: 'missing-dir' };
  }
  if (sameDirPath(primaryPortalDir, localHomeDir)) {
    return { skipped: true, reason: 'same-dir' };
  }

  const localDbPath = path.join(localHomeDir, 'data', 'library.db');
  const primaryDbPath = path.join(primaryPortalDir, 'data', 'library.db');
  const hasLocal = fs.existsSync(localDbPath);
  const hasPrimary = fs.existsSync(primaryDbPath);

  if (!hasLocal && !hasPrimary) {
    return { skipped: true, reason: 'no-database' };
  }

  const localDb = openLibraryDb(localDbPath);
  try {
    const res = await localDb.syncBidirectional(primaryDbPath, { writeBack: writeBackToPrimary });
    return {
      skipped: false,
      localDbPath,
      primaryDbPath,
      ...res
    };
  } finally {
    localDb.close();
  }
}

/**
 * 创建/更新 Windows 本机常驻快捷方式（WorkingDirectory 严格指向本机 SSD，拔盘可直开）
 */
export function createLocalHomeShortcut({
  localHomeDir,
  shortcutPath = DEFAULT_DESKTOP_SHORTCUT_PATH,
  description = '个人图书馆（本机常驻版 · 拔掉硬盘亦可秒开与记笔记）'
} = {}) {
  if (!localHomeDir || !shortcutPath) {
    throw new Error('localHomeDir and shortcutPath are required');
  }
  const absLocal = path.resolve(localHomeDir);
  const absShortcut = path.resolve(shortcutPath);
  fs.mkdirSync(path.dirname(absShortcut), { recursive: true });

  const vbsPath = path.join(absLocal, 'scripts', 'launch-silent.vbs');
  const iconFile = path.join(absLocal, 'data', 'library-seal.ico');
  const iconLocation = fs.existsSync(iconFile) ? `${iconFile},0` : 'shell32.dll,4';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-lnk-'));
  const payloadFile = path.join(tmpDir, 'shortcut.json');
  try {
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        shortcutPath: absShortcut,
        targetPath: 'C:\\Windows\\System32\\wscript.exe',
        arguments: `"${vbsPath}"`,
        workingDirectory: absLocal,
        iconLocation,
        description
      }),
      'utf8'
    );
    const psScript = `
$ErrorActionPreference = 'Stop'
$cfg = [System.IO.File]::ReadAllText($env:LIB_PORTAL_SHORTCUT_JSON, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut([string]$cfg.shortcutPath)
$lnk.TargetPath = [string]$cfg.targetPath
$lnk.Arguments = [string]$cfg.arguments
$lnk.WorkingDirectory = [string]$cfg.workingDirectory
$lnk.IconLocation = [string]$cfg.iconLocation
$lnk.Description = [string]$cfg.description
$lnk.Save()
`.trim();
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, LIB_PORTAL_SHORTCUT_JSON: payloadFile }
      }
    );
    return { ok: true, shortcutPath: absShortcut, workingDirectory: absLocal, targetVbs: vbsPath };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

const PORTABLE_CONFIG_KEYS = ['drives', 'categories', 'privacy', 'companions', 'thumbnails', 'manga', 'matureVault'];
const OPTIONAL_PORTABLE_KEYS = ['companions', 'thumbnails', 'manga', 'matureVault'];

function normalizeSerial(val) {
  return String(val || '').replace(/-/g, '').trim().toUpperCase();
}

function mergePortableConfig(baseCfg, srcCfg) {
  const next = {
    ...baseCfg,
    drives: srcCfg.drives,
    categories: srcCfg.categories,
    privacy: srcCfg.privacy
  };
  for (const key of OPTIONAL_PORTABLE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(srcCfg, key) && srcCfg[key] !== undefined) {
      next[key] = srcCfg[key];
    } else {
      delete next[key];
    }
  }
  return next;
}

function diffPortableFields(a, b) {
  const changed = [];
  for (const key of PORTABLE_CONFIG_KEYS) {
    if (canonicalJson(a?.[key]) !== canonicalJson(b?.[key])) {
      changed.push(key);
    }
  }
  return changed;
}

function toNormalizedStringSet(arr) {
  return new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
}

function toNormalizedTreeNameSet(arr) {
  return new Set((Array.isArray(arr) ? arr : []).map((x) => stripOrderPrefix(String(x || '').trim()).toLowerCase()).filter(Boolean));
}

function normalizeSourceRel(p) {
  return String(p || '').trim().replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

const NON_SCOPE_SOURCE_KEYS = new Set([
  'drive',
  'diskUid',
  'path',
  'strategy',
  'subCategory',
  'folderPath',
  'optional',
  'pinnedPattern',
  'pinnedPatternsByFolder'
]);

const STRATEGY_SCOPE_KEYS = {
  selected_folders: new Set(['onlyNames']),
  tree: new Set(['minShelfDepth', 'skipRootFiles', 'expandChildrenOf', 'expandSubtreeOf', 'stopNames']),
  children: new Set(),
  grouped_children: new Set(),
  files_only: new Set(),
  music: new Set(),
  manga: new Set()
};

function isSourceScopeExpanded(oldS, nextS) {
  const strategy = String(nextS?.strategy || '');
  const knownScopeKeys = STRATEGY_SCOPE_KEYS[strategy];
  if (!knownScopeKeys) return true;

  if (strategy === 'selected_folders') {
    const oldAllow = toNormalizedStringSet(oldS.onlyNames);
    const nextAllow = toNormalizedStringSet(nextS.onlyNames);
    for (const name of nextAllow) {
      if (!oldAllow.has(name)) return true;
    }
  } else if (strategy === 'tree') {
    const oldDepth = oldS.minShelfDepth != null ? Number(oldS.minShelfDepth) : 1;
    const nextDepth = nextS.minShelfDepth != null ? Number(nextS.minShelfDepth) : 1;
    if (nextDepth > oldDepth) return true;
    if (Boolean(oldS.skipRootFiles) && !Boolean(nextS.skipRootFiles)) return true;
    for (const field of ['expandChildrenOf', 'expandSubtreeOf']) {
      const oldSet = toNormalizedTreeNameSet(oldS[field]);
      const nextSet = toNormalizedTreeNameSet(nextS[field]);
      for (const name of nextSet) {
        if (!oldSet.has(name)) return true;
      }
    }
    const oldStop = toNormalizedStringSet(oldS.stopNames);
    const nextStop = toNormalizedStringSet(nextS.stopNames);
    for (const name of oldStop) {
      if (!nextStop.has(name)) return true;
    }
  }

  const allKeys = new Set([...Object.keys(oldS || {}), ...Object.keys(nextS || {})]);
  for (const key of allKeys) {
    if (NON_SCOPE_SOURCE_KEYS.has(key) || knownScopeKeys.has(key)) continue;
    if (canonicalJson(oldS?.[key]) !== canonicalJson(nextS?.[key])) return true;
  }
  return false;
}

function assertPrimaryBindingPreserved(currentCfg, candidateCfg) {
  const curPrimaries = (Array.isArray(currentCfg?.drives) ? currentCfg.drives : []).filter((d) => d && d.role === 'primary');
  if (curPrimaries.length !== 1) return;
  const curP = curPrimaries[0];
  if (!curP.diskUid || !normalizeSerial(curP.volumeSerial)) return;
  const nextPrimaries = (Array.isArray(candidateCfg?.drives) ? candidateCfg.drives : []).filter((d) => d && d.role === 'primary');
  if (nextPrimaries.length !== 1) {
    throw Error('普通同步禁止变更主盘登记数量，请先离线核对后单独迁移');
  }
  const nextP = nextPrimaries[0];
  if (
    nextP.diskUid !== curP.diskUid ||
    normalizeSerial(nextP.volumeSerial) !== normalizeSerial(curP.volumeSerial) ||
    Boolean(nextP.identityReadOnly) !== Boolean(curP.identityReadOnly)
  ) {
    throw Error('普通同步禁止变更当前主盘身份或卷号绑定，请先离线核对后单独迁移');
  }
}

function detectSensitiveConfigChanges(targetCurCfg, candidateCfg, { allowAdoptExpansion = false } = {}) {
  const reasons = [];
  const curPriv = targetCurCfg?.privacy || {};
  const nextPriv = candidateCfg?.privacy || {};
  if (curPriv.skipHidden !== false && nextPriv.skipHidden === false) {
    reasons.push('关闭隐藏文件跳过（privacy.skipHidden）');
  }
  if (curPriv.skipSystem !== false && nextPriv.skipSystem === false) {
    reasons.push('关闭系统文件跳过（privacy.skipSystem）');
  }
  for (const field of ['excludeNames', 'excludeNamePatterns', 'excludeRelativePaths']) {
    const oldSet = toNormalizedStringSet(curPriv[field]);
    const newSet = toNormalizedStringSet(nextPriv[field]);
    const removed = [...oldSet].filter((v) => !newSet.has(v));
    if (removed.length > 0) {
      reasons.push(`减少了隐私排除项 privacy.${field}（共 ${removed.length} 项）`);
    }
  }

  // NEW-18：纳入分级私密区（matureVault）关闭/禁用与 folderNames/sources 缩减拦截，防对端静默放宽分级区覆写本机
  const curVault = normalizeMatureVaultConfig(targetCurCfg);
  const nextVault = normalizeMatureVaultConfig(candidateCfg);
  if (curVault.enabled) {
    if (!nextVault.enabled) {
      reasons.push('禁用或移除了分级私密区（matureVault）');
    } else {
      const removedFolderNames = [];
      for (const name of curVault.folderNames) {
        const lower = name.toLowerCase();
        const stripped = stripOrderPrefix(name).toLowerCase();
        if (!nextVault.folderNameLowerSet.has(lower) && (!stripped || !nextVault.folderNameLowerSet.has(stripped))) {
          removedFolderNames.push(name);
        }
      }
      if (removedFolderNames.length > 0) {
        reasons.push(`减少了分级私密区目录名 matureVault.folderNames（共 ${removedFolderNames.length} 项）`);
      }

      const nextVaultSources = nextVault.sources.map((s) => ({
        diskUid: resolveSourceDiskUid(s, candidateCfg),
        rel: normalizeSourceRel(s.path)
      }));
      let removedVaultSources = 0;
      for (const oldSrc of curVault.sources) {
        const oldUid = resolveSourceDiskUid(oldSrc, targetCurCfg);
        const oldRel = normalizeSourceRel(oldSrc.path);
        const stillCovered = nextVaultSources.some((ns) =>
          ns.diskUid === oldUid && (ns.rel === oldRel || ns.rel === '' || oldRel.startsWith(`${ns.rel}/`))
        );
        if (!stillCovered) removedVaultSources++;
      }
      if (removedVaultSources > 0) {
        reasons.push(`减少了分级私密区来源 matureVault.sources（共 ${removedVaultSources} 条）`);
      }
    }
  }

  const curDrives = new Map((Array.isArray(targetCurCfg?.drives) ? targetCurCfg.drives : []).filter((d) => d?.diskUid).map((d) => [d.diskUid, d]));
  const nextDrives = new Map((Array.isArray(candidateCfg?.drives) ? candidateCfg.drives : []).filter((d) => d?.diskUid).map((d) => [d.diskUid, d]));
  const addedNonPrimaryUids = new Set();

  for (const [uid, oldD] of curDrives.entries()) {
    const newD = nextDrives.get(uid);
    if (!newD) {
      reasons.push(`移除了已登记硬盘 ${uid}`);
      continue;
    }
    if (
      normalizeSerial(oldD.volumeSerial) !== normalizeSerial(newD.volumeSerial) ||
      String(oldD.role || '') !== String(newD.role || '') ||
      Boolean(oldD.identityReadOnly) !== Boolean(newD.identityReadOnly)
    ) {
      reasons.push(`变更了硬盘 ${uid} 的身份/卷号/角色绑定`);
    }
  }
  for (const [uid, newD] of nextDrives.entries()) {
    if (curDrives.has(uid)) continue;
    if (allowAdoptExpansion && newD.role !== 'primary') {
      addedNonPrimaryUids.add(uid);
    } else {
      reasons.push(`新增了硬盘登记 ${uid}`);
    }
  }

  const oldSourcesByKey = new Map();
  for (const cat of Array.isArray(targetCurCfg?.categories) ? targetCurCfg.categories : []) {
    if (!cat?.id || !Array.isArray(cat.sources)) continue;
    for (const s of cat.sources) {
      if (!s) continue;
      const key = [cat.id, s.diskUid || '', normalizeSourceRel(s.path), s.strategy || ''].join('|');
      if (!oldSourcesByKey.has(key)) oldSourcesByKey.set(key, []);
      oldSourcesByKey.get(key).push(s);
    }
  }
  const nextSourcesByKey = new Map();
  for (const cat of Array.isArray(candidateCfg?.categories) ? candidateCfg.categories : []) {
    if (!cat?.id || !Array.isArray(cat.sources)) continue;
    for (const s of cat.sources) {
      if (!s) continue;
      const key = [cat.id, s.diskUid || '', normalizeSourceRel(s.path), s.strategy || ''].join('|');
      if (!nextSourcesByKey.has(key)) nextSourcesByKey.set(key, []);
      nextSourcesByKey.get(key).push(s);
    }
  }
  let expandedSources = 0;
  for (const [key, nextList] of nextSourcesByKey.entries()) {
    const oldList = oldSourcesByKey.get(key);
    if (!oldList) {
      for (const s of nextList) {
        if (allowAdoptExpansion && s.diskUid && addedNonPrimaryUids.has(s.diskUid)) continue;
        expandedSources++;
      }
      continue;
    }
    if (oldList.length === 1 && nextList.length === 1) {
      if (isSourceScopeExpanded(oldList[0], nextList[0])) {
        expandedSources++;
      }
      continue;
    }
    const oldCanonSet = new Set(oldList.map((item) => canonicalJson(item)));
    for (const nextS of nextList) {
      if (oldCanonSet.has(canonicalJson(nextS))) continue;
      if (oldList.some((oldS) => !isSourceScopeExpanded(oldS, nextS))) continue;
      expandedSources++;
    }
  }
  if (expandedSources > 0) {
    reasons.push(`新增或扩大了 ${expandedSources} 条扫描来源范围`);
  }
  return reasons;
}

function upgradeDbDiskPoliciesIfEquivalent(dbPath, cfg) {
  if (!fs.existsSync(dbPath)) return;
  const db = openLibraryDb(dbPath);
  try {
    upgradeDiskPolicyCanonicalIfEquivalent(db, cfg);
  } finally {
    db.close();
  }
}

function readSyncedConfigHash(dbPath) {
  if (!fs.existsSync(dbPath)) return '';
  const db = openLibraryDb(dbPath, { readonly: true });
  try { return db.getMeta('synced_config_hash') || ''; } finally { db.close(); }
}

function writeSyncedConfigHash(dbPath, value) {
  if (!fs.existsSync(dbPath) || !value) return;
  const db = openLibraryDb(dbPath);
  try {
    if (db.getMeta('synced_config_hash') !== value) db.setMeta('synced_config_hash', value);
  } finally { db.close(); }
}

function markPendingSync(dbPath) {
  if (!fs.existsSync(dbPath)) return;
  try {
    const db = openLibraryDb(dbPath);
    try { db.setMeta('pending_sync', '1'); } finally { db.close(); }
  } catch {}
}

function readConfigRawAndParsed(cfgPath) {
  const raw = fs.readFileSync(cfgPath, 'utf8');
  return { raw, parsed: JSON.parse(raw.replace(/^\uFEFF/, '')) };
}

function assertFileUnchangedBeforeWrite(cfgPath, expectedRaw, label) {
  const currentRaw = fs.readFileSync(cfgPath, 'utf8');
  if (currentRaw !== expectedRaw) {
    throw Error(`${label}在同步期间被外部修改，已中止覆盖，请重试`);
  }
}

/**
 * 一键完整双栖部署与无损同步
 */
export async function syncAndDeploy({sourcePortalDir=DEFAULT_PORTAL_ROOT,localHomeDir=null,createShortcut=false,shortcutPath,writeBackToPrimary=true,quiet=false,firstInstall=false,mounts=null,rawMountedDrives=null,verifyPrimary=null,acceptConfig='',publishMode='full'}={}){
  if(acceptConfig && acceptConfig!=='local' && acceptConfig!=='primary'){
    throw Error(`不支持的配置选择参数：${acceptConfig}`);
  }
  if(publishMode!=='full' && publishMode!=='light'){
    throw Error(`不支持的发布模式参数：${publishMode}`);
  }
  const source=path.resolve(sourcePortalDir);
  const local=path.resolve(localHomeDir||resolveLocalHomeDir());
  if(sameDirPath(source,local))return {skippedSameDir:true};
  const peerCfgPath=path.join(source,'config.json');
  const localCfgPath=path.join(local,'config.json');
  if(!fs.existsSync(localCfgPath) && !firstInstall){
    throw Error('未确认的本机安装请求');
  }
  const release=lockHomes([source,local]);
  try{
    if(!fs.existsSync(localCfgPath)){
      const initialPeer=readJson(peerCfgPath);
      if(!firstInstall||!initialPeer.libraryId)throw Error('未确认的本机安装请求');
      validatePortableConfig(initialPeer,{requirePairedDrives:true});
      const peer=openLibraryDb(path.join(source,'data/library.db'),{readonly:true});
      try{tieLibrary(peer,initialPeer)}finally{peer.close()}
      deployCodeToLocalHome({sourcePortalDir:source,localHomeDir:local});
      const fresh=openLibraryDb(path.join(local,'data/library.db'));
      try{tieLibrary(fresh,initialPeer,true)}finally{fresh.close()}
    }
    const {raw:peerRaw,parsed:peerCfg}=readConfigRawAndParsed(peerCfgPath);
    const {raw:localRaw,parsed:config}=readConfigRawAndParsed(localCfgPath);
    if(!config.libraryId||peerCfg.libraryId!==config.libraryId)throw Error('两端并非同一馆藏，未同步');
    verifyPrimary?.();
    for(const [root,cfg] of [[source,peerCfg],[local,config]]){
      const file=path.join(root,'data/library.db');
      if(!fs.existsSync(file)||fs.lstatSync(file).isSymbolicLink())throw Error('数据库缺失或重定向，请恢复后重试');
      const check=openLibraryDb(file,{readonly:true});
      try{tieLibrary(check,cfg)}finally{check.close()}
      for(const dir of ['data/thumbs','template','vendor/pdfjs'])if(fs.existsSync(path.join(root,dir)))safeDirectory(root,path.join(root,dir));
    }
    const localDbFile=path.join(local,'data/library.db');
    const peerDbFile=path.join(source,'data/library.db');
    const localHash=configSyncHash(config);
    const peerHash=configSyncHash(peerCfg);
    const localLegacyHash=legacyConfigSyncHash(config);
    const peerLegacyHash=legacyConfigSyncHash(peerCfg);
    const localBase=readSyncedConfigHash(localDbFile);
    const peerBase=readSyncedConfigHash(peerDbFile);
    const diffFields=diffPortableFields(config,peerCfg);
    const diffHint=diffFields.length?`差异字段：${diffFields.join(', ')}；`:'';

    let configSyncDir='none';
    let allowAdoptExpansion=false;
    if(localHash!==peerHash){
      if(acceptConfig==='local'){
        configSyncDir='local-to-peer';
      }else if(acceptConfig==='primary'){
        configSyncDir='peer-to-local';
      }else{
        if(!localBase || !peerBase){
          throw Error(`共同基线无法确认（缺少同步基线），已保留两份原件（${diffHint}可用 --accept-local-config 或 --accept-primary-config 选择保留一端）`);
        }
        if(localBase!==peerBase){
          throw Error(`共同基线无法确认（两端同步基线已分叉，曾在其他设备同步或发生过回退），已保留两份原件（${diffHint}可用 --accept-local-config 或 --accept-primary-config 选择保留一端）`);
        }
        const baseHash=localBase;
        const peerUnchanged=(peerHash===baseHash || peerLegacyHash===baseHash);
        const localUnchanged=(localHash===baseHash || localLegacyHash===baseHash);
        if(peerUnchanged && !localUnchanged){
          configSyncDir='local-to-peer';
          const hasPrevMark=Boolean(config.previousConfigHash);
          if(hasPrevMark){
            const prevMatchesPeer=(config.previousConfigHash===peerHash || config.previousConfigHash===peerLegacyHash);
            if(!prevMatchesPeer){
              throw Error(`共同基线无法确认（纳管标记与当前主盘配置不一致），已保留两份原件（${diffHint}可用 --accept-local-config 或 --accept-primary-config 选择保留一端）`);
            }
            allowAdoptExpansion=true;
          }
        }else if(localUnchanged && !peerUnchanged){
          configSyncDir='peer-to-local';
        }else{
          throw Error(`两端配置有独立变化，请核对后合并，已保留两份原件（${diffHint}可用 --accept-local-config 或 --accept-primary-config 选择保留一端）`);
        }
      }
    }

    let candidatePeer=null;
    let candidateLocal=null;
    let effectiveMounts=mounts;
    if(configSyncDir==='local-to-peer'){
      candidatePeer=mergePortableConfig(peerCfg,config);
      validatePortableConfig(candidatePeer,{requirePairedDrives:true});
      assertPrimaryBindingPreserved(config,candidatePeer);
      assertPrimaryBindingPreserved(peerCfg,candidatePeer);
      if(!acceptConfig){
        const sensitive=detectSensitiveConfigChanges(peerCfg,candidatePeer,{allowAdoptExpansion});
        if(sensitive.length>0){
          throw Error(`配置变更涉及高风险项（${sensitive.join('；')}），已暂停自动同步并保留两份原件（可用 --accept-local-config 或 --accept-primary-config 显式确认）`);
        }
      }
    }else if(configSyncDir==='peer-to-local'){
      candidateLocal=mergePortableConfig(config,peerCfg);
      delete candidateLocal.previousConfigHash;
      validatePortableConfig(candidateLocal,{requirePairedDrives:true});
      assertPrimaryBindingPreserved(config,candidateLocal);
      assertPrimaryBindingPreserved(peerCfg,candidateLocal);
      if(!acceptConfig){
        const sensitive=detectSensitiveConfigChanges(config,candidateLocal,{allowAdoptExpansion:false});
        if(sensitive.length>0){
          throw Error(`配置变更涉及高风险项（${sensitive.join('；')}），已暂停自动同步并保留两份原件（可用 --accept-local-config 或 --accept-primary-config 显式确认）`);
        }
      }
    }else{
      validatePortableConfig(config,{requirePairedDrives:true});
      validatePortableConfig(peerCfg,{requirePairedDrives:true});
    }

    // 写前按候选配置重算挂载映射并复验主盘仍在线可达
    const effectiveCfg=candidateLocal||candidatePeer||config;
    if(configSyncDir!=='none' && Array.isArray(rawMountedDrives)){
      const recheck=discoverDrives({
        paired:true,
        configDrives:effectiveCfg.drives||[],
        mountedDrives:rawMountedDrives,
        autoIssueIdentity:false
      });
      const expectedPrimary=effectiveCfg.drives.find(d=>d.role==='primary');
      if(!recheck.primaryDisk?.isOnline || recheck.primaryDisk.identitySource!=='file' || !expectedPrimary || recheck.primaryDisk.diskUid!==expectedPrimary.diskUid || normalizeSerial(recheck.primaryDisk.volumeSerial)!==normalizeSerial(expectedPrimary.volumeSerial)){
        throw Error('候选配置无法通过当前主盘挂载复验，已中止同步并保留两份原件');
      }
      effectiveMounts=recheck.mountMap;
    }

    const dbRes=await syncDatabasesBidirectional({primaryPortalDir:source,localHomeDir:local,writeBackToPrimary});
    // 编辑器不会取得门户任务锁。只认可锁内读取的原文和本轮自己写出的版本。
    let expectedLocal=localRaw,expectedPeer=peerRaw;
    const checkConfigs=()=>{
      assertFileUnchangedBeforeWrite(localCfgPath,expectedLocal,'本机配置');
      assertFileUnchangedBeforeWrite(peerCfgPath,expectedPeer,'主盘配置');
    };
    let finalConfigHash=localHash;
    try{
      verifyPrimary?.();
      checkConfigs();
      if(configSyncDir==='local-to-peer'){
        if(writeBackToPrimary){
          expectedPeer=JSON.stringify(candidatePeer,null,2);
          writeFileAtomic(peerCfgPath,expectedPeer,'utf8');
        }
        finalConfigHash=localHash;
      }else if(configSyncDir==='peer-to-local'){
        assertFileUnchangedBeforeWrite(localCfgPath,localRaw,'本机配置');
        expectedLocal=JSON.stringify(candidateLocal,null,2);
        writeFileAtomic(localCfgPath,expectedLocal,'utf8');
        finalConfigHash=peerHash;
      }
      if(configSyncDir!=='peer-to-local' && writeBackToPrimary && config.previousConfigHash){
        assertFileUnchangedBeforeWrite(localCfgPath,localRaw,'本机配置');
        const cleanedLocal={...config};
        delete cleanedLocal.previousConfigHash;
        expectedLocal=JSON.stringify(cleanedLocal,null,2);
        writeFileAtomic(localCfgPath,expectedLocal,'utf8');
      }
      let thumbsSynced={aToB:0,bToA:0};
      let videoCoversSynced={aToB:0,bToA:0};
      let videoAvatarsSynced={aToB:0,bToA:0};
      let galleryCoversSynced={aToB:0,bToA:0};
      let bookMetadataWarning='';
      let videoMetadataWarning='';
      let galleryMetadataWarning='';
      if(writeBackToPrimary){
        thumbsSynced=syncThumbsBidirectional(path.join(source,'data/thumbs'),path.join(local,'data/thumbs'));
        const peerMetaCfg=candidatePeer||peerCfg||effectiveCfg;
        const peerBookMeta=resolveBookMetaStoragePaths(source,peerMetaCfg);
        const localBookMeta=resolveBookMetaStoragePaths(local,effectiveCfg);
        syncBookCoversBidirectional(peerBookMeta.coversDir,localBookMeta.coversDir);
        try {
          syncBookMetadataBidirectional(peerBookMeta.metadataFile,localBookMeta.metadataFile);
        } catch (metaErr) {
          bookMetadataWarning = `书籍元数据同步已跳过（请检查 book-metadata.json 完整性）：${metaErr?.message || String(metaErr)}`;
          if (!quiet) console.warn(`[同步告警] ${bookMetadataWarning}`);
        }
        const peerVideoMeta=resolveVideoMetaStoragePaths(source,peerMetaCfg);
        const localVideoMeta=resolveVideoMetaStoragePaths(local,effectiveCfg);
        videoCoversSynced=syncVideoCoversBidirectional(peerVideoMeta.coversDir,localVideoMeta.coversDir);
        videoAvatarsSynced=syncVideoCoversBidirectional(peerVideoMeta.avatarsDir,localVideoMeta.avatarsDir);
        try {
          syncVideoMetadataBidirectional(peerVideoMeta.metadataFile,localVideoMeta.metadataFile);
        } catch (metaErr) {
          videoMetadataWarning = `影视元数据同步已跳过（请检查 video-metadata.json 完整性）：${metaErr?.message || String(metaErr)}`;
          if (!quiet) console.warn(`[同步告警] ${videoMetadataWarning}`);
        }
        const peerGalleryMeta=resolveGalleryMetaStoragePaths(source,peerMetaCfg);
        const localGalleryMeta=resolveGalleryMetaStoragePaths(local,effectiveCfg);
        try {
          galleryCoversSynced=syncGalleryCoversBidirectional(peerGalleryMeta.coversDir,localGalleryMeta.coversDir);
        } catch (coverErr) {
          galleryMetadataWarning = `画集封面缓存同步已跳过：${coverErr?.message || String(coverErr)}`;
          if (!quiet) console.warn(`[同步告警] ${galleryMetadataWarning}`);
        }
        try {
          syncGalleryMetadataBidirectional(peerGalleryMeta.metadataFile,localGalleryMeta.metadataFile);
        } catch (metaErr) {
          const msg = `画集元数据同步已跳过（请检查 gallery-metadata.json 完整性）：${metaErr?.message || String(metaErr)}`;
          galleryMetadataWarning = galleryMetadataWarning ? `${galleryMetadataWarning}；${msg}` : msg;
          if (!quiet) console.warn(`[同步告警] ${msg}`);
        }
      }
      const workbenchIndexesSynced=syncWorkbenchIndexesBidirectional(
        path.join(source,'data'),
        path.join(local,'data'),
        {writeBackToPrimary, config:effectiveCfg}
      );
      upgradeDbDiskPoliciesIfEquivalent(localDbFile,effectiveCfg);
      if(writeBackToPrimary)upgradeDbDiskPoliciesIfEquivalent(peerDbFile,effectiveCfg);
      const mergeStats=dbRes?.mergeStats||{};
      const catalogOrConfigChanged=
        configSyncDir!=='none'||
        (Array.isArray(mergeStats.disksSynced)&&mergeStats.disksSynced.length>0)||
        Number(mergeStats.disksWrittenBack||0)>0||
        Number(mergeStats.introsMerged||0)>0||
        (thumbsSynced.aToB+thumbsSynced.bToA)>0;
      const localReceiptPath=path.join(local,'data','published.json');
      const localReceiptMissing=!fs.existsSync(localReceiptPath);
      let localReceiptHasFailedMirror=false;
      if(!localReceiptMissing){
        try{
          const rec=readJson(localReceiptPath);
          if(Array.isArray(rec?.mirrors)&&rec.mirrors.some(m=>m&&m.ok===false)){
            localReceiptHasFailedMirror=true;
          }
        }catch{localReceiptHasFailedMirror=true;}
      }
      const peerReceiptMissing=writeBackToPrimary&&!fs.existsSync(path.join(source,'data','published.json'));
      const rescanRequiredBeforePublish=findPolicyOutdatedDisks(local);
      const shouldPublishArtifacts=
        publishMode!=='light'||
        catalogOrConfigChanged||
        localReceiptMissing||
        localReceiptHasFailedMirror||
        peerReceiptMissing||
        rescanRequiredBeforePublish.length>0;

      // 决策 #3 & NEW-29 & NEW-30：基于单一事实核心运行时白名单 + 主盘模板契约检查生成详细差异诊断（不再因 pdf-viewer.html 软链误拦同步）
      const programDifference=inspectProgramDifferenceDetailed(local,source);
      if(!quiet && programDifference.different) {
        console.warn(`${programDifference.summary}。${programDifference.recommendation}`);
      }
      let localPublished=false;
      let peerPublished=false;
      let peerPublishSkippedReason='';
      let artifactsDeferred=false;
      let mirrorResults=[];
      let mirrorWarnings=[];
      let mirrorError='';
      if(shouldPublishArtifacts){
        checkConfigs();
        const localPub=publishDetailed(local,{mirror:true,mounts:effectiveMounts});
        localPublished=Boolean(localPub.published);
        mirrorResults=Array.isArray(localPub.mirrorResults)?localPub.mirrorResults:[];
        const failedMirrors=mirrorResults.filter(r=>!r.ok);
        if(failedMirrors.length>0){
          mirrorWarnings=failedMirrors.map(r=>({path:r.path,error:r.error||'离线镜像写入失败'}));
          mirrorError=failedMirrors.map(r=>`${r.error||'离线镜像写入失败'}（${path.basename(String(r.path||''))||'镜像'}）`).join('；');
          // 主馆已安全提交不回滚，仅保留 pending_sync='1' 待下轮补发失败的外部镜像
          markPendingSync(localDbFile);
          if(!quiet)console.warn(`[离线镜像告警] 主馆已安全更新，但部分外部镜像未写入：${mirrorError}`);
        }
        if(writeBackToPrimary){
          verifyPrimary?.();
          checkConfigs();
          const peerTplCheck=programDifference.templateCompatibility||checkPortalTemplateFile(source);
          if(!peerTplCheck.exists || !peerTplCheck.compatible){
            peerPublished=false;
            peerPublishSkippedReason=peerTplCheck.reason||'template-incompatible';
            if(!quiet)console.warn(`[主盘快照跳过] ${programDifference.reasonText||'主盘模板缺失或契约版本高于本机支持，已跳过回写主盘 HTML，请核对升级。'}`);
          }else{
            const peerPub=publishDetailed(source,{mounts:effectiveMounts});
            peerPublished=Boolean(peerPub.published);
          }
        }
      }else{
        artifactsDeferred=true;
      }
      checkConfigs();
      if(writeBackToPrimary || configSyncDir!=='local-to-peer'){
        writeSyncedConfigHash(localDbFile,finalConfigHash);
        if(writeBackToPrimary)writeSyncedConfigHash(peerDbFile,finalConfigHash);
      }
      const rescanRequiredDisks=findPolicyOutdatedDisks(local);
      if(!quiet){
        if(configSyncDir!=='none'){
          const srcLabel=configSyncDir==='local-to-peer'?'本机配置':'主盘配置';
          const dstLabel=configSyncDir==='local-to-peer'?'主盘配置':'本机配置';
          console.log(`配置同步方向：${srcLabel} -> ${dstLabel}（字段：${diffFields.join(', ')||'无'}）`);
        }
        console.log(artifactsDeferred?'双栖数据库轻同步已完成（离线快照将延后异步刷新）':'双栖事务已完成，已核对目录和快照');
      }
      if(createShortcut)createLocalHomeShortcut({localHomeDir:local,shortcutPath});
      return {
        dbRes,
        programDifference,
        configSyncDir,
        appliedFields:configSyncDir==='none'?[]:diffFields,
        localPublished,
        peerPublished,
        ...(peerPublishSkippedReason?{peerPublishSkippedReason}:{}),
        artifactsDeferred,
        publishMode,
        mirrorResults,
        ...(mirrorWarnings.length>0?{mirrorWarnings,mirrorError}:{}),
        ...(bookMetadataWarning?{bookMetadataWarning}:{}),
        ...(videoMetadataWarning?{videoMetadataWarning}:{}),
        ...(galleryMetadataWarning?{galleryMetadataWarning}:{}),
        rescanRequiredDisks,
        localHomeDir:local,
        sourcePortalDir:source,
        workbenchIndexesSynced,
        deployRes:{thumbsSynced,videoCoversSynced,videoAvatarsSynced,galleryCoversSynced,workbenchIndexesSynced}
      };
    }catch(postErr){
      markPendingSync(localDbFile);
      throw postErr;
    }
  }finally{release()}
}

/**
 * 从本机常驻主场启动前执行的轻量检测：若主馆藏盘在线则快速双向同步，不在线则瞬间跳过
 */
export async function syncIfPrimaryOnline({
  localHomeDir = null,
  mountedDrives = null,
  quiet = false,
  acceptConfig = '',
  publishMode = 'full'
} = {}) {
  if (acceptConfig && acceptConfig !== 'local' && acceptConfig !== 'primary') {
    throw Error(`不支持的配置选择参数：${acceptConfig}`);
  }
  if (publishMode !== 'full' && publishMode !== 'light') {
    throw Error(`不支持的发布模式参数：${publishMode}`);
  }
  const baseCfgDir = localHomeDir ? path.resolve(localHomeDir) : DEFAULT_PORTAL_ROOT;
  const cfgPath = path.join(baseCfgDir, 'config.json');
  const config = fs.existsSync(cfgPath) ? readJson(cfgPath) : {};
  const absLocal = path.resolve(localHomeDir || resolveLocalHomeDir({ config }));

  if(!config.libraryId)return {primaryOnline:false,localHomeDir:absLocal};
  const mounts=discoverDrives({paired:true,configDrives:config.drives,mountedDrives,autoIssueIdentity:false});
  const effectiveMounted=mountedDrives||mounts.disks.filter(d=>d.isOnline).map(d=>({...d,root:d.currentRoot,driveLetter:d.displayCode}));
  const primaryDir=findPrimaryPortalDir({config,mountedDrives:effectiveMounted});
  if(!primaryDir||sameDirPath(primaryDir,absLocal)){
    const outdated=findPolicyOutdatedDisks(absLocal);
    const receiptExists=fs.existsSync(path.join(absLocal,'data','published.json'));
    if(publishMode==='light' && receiptExists && outdated.length===0){
      return {primaryOnline:!!primaryDir,skippedSameDir:!!primaryDir,localHomeDir:absLocal,localPublished:false,peerPublished:false,artifactsDeferred:true,publishMode,rescanRequiredDisks:outdated};
    }
    const unlock=lockHomes([absLocal]);
    let localPublished=false;
    let mirrorResults=[];
    let mirrorWarnings=[];
    let mirrorError='';
    try{
      const pub=publishDetailed(absLocal,{mirror:true,mounts:mounts.mountMap});
      localPublished=Boolean(pub.published);
      mirrorResults=Array.isArray(pub.mirrorResults)?pub.mirrorResults:[];
      const failedMirrors=mirrorResults.filter(r=>!r.ok);
      if(failedMirrors.length>0){
        mirrorWarnings=failedMirrors.map(r=>({path:r.path,error:r.error||'离线镜像写入失败'}));
        mirrorError=failedMirrors.map(r=>`${r.error||'离线镜像写入失败'}（${path.basename(String(r.path||''))||'镜像'}）`).join('；');
        markPendingSync(path.join(absLocal,'data','library.db'));
      }
    }finally{unlock()}
    return {
      primaryOnline:!!primaryDir,
      skippedSameDir:!!primaryDir,
      localHomeDir:absLocal,
      localPublished,
      peerPublished:false,
      artifactsDeferred:false,
      publishMode,
      mirrorResults,
      ...(mirrorWarnings.length>0?{mirrorWarnings,mirrorError}:{}),
      rescanRequiredDisks:findPolicyOutdatedDisks(absLocal)
    };
  }
  const res=await syncAndDeploy({sourcePortalDir:primaryDir,localHomeDir:absLocal,quiet,mounts:mounts.mountMap,rawMountedDrives:effectiveMounted,acceptConfig,publishMode,verifyPrimary:mountedDrives?null:()=>verifyMount(mounts.primaryDisk,primaryDir)});
  return {primaryOnline:true,primaryDir,...res};
}

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function assertSafeRuntimeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw Error('核心运行时相对路径为空');
  }
  if (/[\0\r\n:]/.test(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw Error(`非法核心运行时路径：${relPath}`);
  }
  const segs = relPath.split(/[\\/]/);
  if (segs.length < 2 || segs.some((s) => !s || s === '.' || s === '..')) {
    throw Error(`核心运行时路径存在越界段：${relPath}`);
  }
  if (!['scripts', 'template', 'vendor'].includes(segs[0])) {
    throw Error(`路径不在核心运行时白名单目录内：${relPath}`);
  }
  if (segs[0] === 'scripts') {
    const base = segs[segs.length - 1];
    if (segs.length !== 2 || /\.test\.mjs$/i.test(base) || CORE_RUNTIME_EXCLUDED_SCRIPTS.has(base.toLowerCase())) {
      throw Error(`拒绝触碰受保护或排除脚本：${relPath}`);
    }
  }
  return segs.join('/');
}

function assertNoSymlinkInRuntimeTrees(rootDir, label) {
  const absRoot = path.resolve(rootDir);
  const checkTree = (relDir, recursive) => {
    const absDir = path.resolve(absRoot, relDir);
    if (!isPathWithinRoot(absDir, absRoot)) {
      throw Error(`${label}目录超出安全边界：${relDir}`);
    }
    const dirStat = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (!dirStat) return;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw Error(`${label}核心目录为符号链接或非目录，已拒绝覆写：${relDir}`);
    }
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const childAbs = path.join(absDir, ent.name);
      if (!isPathWithinRoot(childAbs, absRoot)) {
        throw Error(`${label}子路径超出安全边界：${relDir}/${ent.name}`);
      }
      const st = fs.lstatSync(childAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) {
        // 排除清单内的维护脚本/测试脚本不受覆写引擎触碰，但白名单内任何路径严禁软链
        const isExcludedScript = relDir === 'scripts' &&
          (/\.test\.mjs$/i.test(ent.name) || CORE_RUNTIME_EXCLUDED_SCRIPTS.has(ent.name.toLowerCase()));
        if (!isExcludedScript) {
          throw Error(`${label}存在符号链接，已拒绝安全覆写：${relDir}/${ent.name}`);
        }
        continue;
      }
      if (st.isDirectory() && recursive && !ent.name.startsWith('.')) {
        checkTree(`${relDir}/${ent.name}`, true);
      }
    }
  };
  checkTree('scripts', false);
  checkTree('template', true);
  checkTree('vendor', true);
}

function assertSafeTargetPath(targetRoot, relPath) {
  const cleanRel = assertSafeRuntimeRelPath(relPath);
  const absTargetRoot = path.resolve(targetRoot);
  const absFile = path.resolve(absTargetRoot, cleanRel);
  if (!isPathWithinRoot(absFile, absTargetRoot)) {
    throw Error(`目标路径越界：${cleanRel}`);
  }
  const segs = cleanRel.split('/');
  let cur = absTargetRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw Error(`目标父目录不是普通目录或为符号链接：${segs.slice(0, i + 1).join('/')}`);
    }
  }
  const leaf = fs.lstatSync(absFile, { throwIfNoEntry: false });
  if (leaf && (leaf.isSymbolicLink() || !leaf.isFile())) {
    throw Error(`目标文件为符号链接或非普通文件，已拒绝覆写：${cleanRel}`);
  }
  return absFile;
}

function cleanupEmptyVendorSubdirs(vendorDir) {
  if (!fs.existsSync(vendorDir)) return;
  const walk = (dir, isRoot) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const child = path.join(dir, ent.name);
      const st = fs.lstatSync(child, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        walk(child, false);
      }
    }
    if (!isRoot) {
      try {
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch {}
    }
  };
  walk(vendorDir, true);
}

/**
 * 决策 #3 一键安全覆写核心运行时白名单文件（scripts/ 核心运行时 + template/ + vendor/）。
 * - 支持 direction: 'peer_to_local'（以主盘覆盖本机，推荐）与 'local_to_peer'（以本机覆盖主盘）；
 * - 严格复用 listCoreRuntimeFiles 单一事实白名单，绝不触碰 config.json、data/、runtime/、维护者脚本或 *.test.mjs；
 * - 覆写前在目标端 backups/program-overwrite-<YYYYMMDD-HHmmss>-<rand4>/ 按原相对路径完整备份所有将被修改或清理的既有文件；
 * - 逐文件经 writeFileAtomic 原子落盘并比对 SHA-256，防软链与路径越界。
 */
export function overwriteProgramRuntimeFiles(localRoot, peerRoot, { direction = 'peer_to_local' } = {}) {
  if (direction !== 'peer_to_local' && direction !== 'local_to_peer') {
    throw Error(`不支持的程序覆写方向：${direction}`);
  }
  if (!localRoot || !peerRoot) {
    throw Error('必须同时提供本机常驻目录与移动主盘目录');
  }
  const absLocal = path.resolve(localRoot);
  const absPeer = path.resolve(peerRoot);
  if (sameDirPath(absLocal, absPeer)) {
    throw Error('本机目录与主盘目录相同，无需覆写');
  }
  const sourceRoot = direction === 'peer_to_local' ? absPeer : absLocal;
  const targetRoot = direction === 'peer_to_local' ? absLocal : absPeer;
  if (!fs.existsSync(sourceRoot) || !fs.statSync(sourceRoot).isDirectory()) {
    throw Error('覆写源端门户目录不存在或不可访问');
  }
  if (!fs.existsSync(targetRoot) || !fs.statSync(targetRoot).isDirectory()) {
    throw Error('覆写目标端门户目录不存在或不可访问');
  }

  const release = lockHomes([sourceRoot, targetRoot]);
  try {
    // 1. 零盘改前置安全预检：严禁源端或目标端核心白名单目录/文件存在软链或越界
    assertNoSymlinkInRuntimeTrees(sourceRoot, '源端');
    assertNoSymlinkInRuntimeTrees(targetRoot, '目标端');

    const srcFiles = listCoreRuntimeFiles(sourceRoot, { includeHash: true });
    const dstFiles = listCoreRuntimeFiles(targetRoot, { includeHash: true });
    if (!srcFiles.some((f) => f.category === 'script')) {
      throw Error('源端缺少核心程序脚本（scripts/），已中止覆写以防破坏目标端');
    }

    const srcMap = new Map(srcFiles.map((f) => [f.relPath.toLowerCase(), f]));
    const dstMap = new Map(dstFiles.map((f) => [f.relPath.toLowerCase(), f]));

    const toWrite = [];
    const toRemove = [];
    let unchangedCount = 0;

    for (const [key, srcEntry] of srcMap.entries()) {
      const dstEntry = dstMap.get(key) || null;
      if (dstEntry && dstEntry.sha256 === srcEntry.sha256) {
        unchangedCount++;
        continue;
      }
      toWrite.push({ srcEntry, dstEntry });
    }
    for (const [key, dstEntry] of dstMap.entries()) {
      if (!srcMap.has(key)) {
        toRemove.push(dstEntry);
      }
    }

    // 预校验所有计划写入和清理的目标路径合法性（零盘改）
    for (const { srcEntry } of toWrite) {
      assertSafeTargetPath(targetRoot, srcEntry.relPath);
    }
    for (const dstEntry of toRemove) {
      assertSafeTargetPath(targetRoot, dstEntry.relPath);
    }

    // 2. 自动备份兜底：在目标端 backups/program-overwrite-<YYYYMMDD-HHmmss>-<rand4>/ 按原相对路径完整备份所有将被修改或清理的既有核心文件
    let backupDir = null;
    const backedUpFiles = [];
    if (toWrite.length > 0 || toRemove.length > 0) {
      const backupsParent = path.join(targetRoot, 'backups');
      const bpStat = fs.lstatSync(backupsParent, { throwIfNoEntry: false });
      if (bpStat && (bpStat.isSymbolicLink() || !bpStat.isDirectory())) {
        throw Error('目标端 backups 路径异常（符号链接或非目录），已拒绝覆写');
      }
      const stamp = `${formatBackupStamp()}-${crypto.randomBytes(2).toString('hex')}`;
      backupDir = path.join(backupsParent, `program-overwrite-${stamp}`);
      fs.mkdirSync(backupDir, { recursive: true });

      const existingToBackup = [
        ...toWrite.filter((w) => w.dstEntry).map((w) => w.dstEntry),
        ...toRemove
      ];
      for (const oldEntry of existingToBackup) {
        const cleanRel = assertSafeRuntimeRelPath(oldEntry.relPath);
        const backupAbs = path.resolve(backupDir, cleanRel);
        if (!isPathWithinRoot(backupAbs, backupDir)) {
          throw Error(`备份目标路径越界：${cleanRel}`);
        }
        const oldBuf = fs.readFileSync(oldEntry.absPath);
        fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
        writeFileAtomic(backupAbs, oldBuf, null);
        if (hash(fs.readFileSync(backupAbs)) !== hash(oldBuf)) {
          throw Error(`备份文件校验失败，已中止覆写：${cleanRel}`);
        }
        backedUpFiles.push(cleanRel);
      }

      const manifest = {
        createdAt: new Date().toISOString(),
        direction,
        sourceRoot,
        targetRoot,
        backedUpFiles,
        plannedUpdates: toWrite.map((w) => w.srcEntry.relPath),
        plannedRemovals: toRemove.map((r) => r.relPath)
      };
      writeFileAtomic(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    }

    // 3. 逐文件原子覆写并校验 SHA-256
    const updatedFiles = [];
    for (const { srcEntry } of toWrite) {
      const cleanRel = assertSafeRuntimeRelPath(srcEntry.relPath);
      const dstAbs = assertSafeTargetPath(targetRoot, cleanRel);
      const srcBuf = fs.readFileSync(srcEntry.absPath);
      const srcHash = hash(srcBuf);
      if (srcHash !== srcEntry.sha256) {
        throw Error(`源端文件在覆写期间发生变化，已中止：${cleanRel}`);
      }
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      writeFileAtomic(dstAbs, srcBuf, null);
      try {
        const st = fs.statSync(srcEntry.absPath);
        fs.utimesSync(dstAbs, st.atime, st.mtime);
      } catch {}
      const writtenHash = hash(fs.readFileSync(dstAbs));
      if (writtenHash !== srcHash) {
        throw Error(`目标文件落盘 SHA-256 校验不一致：${cleanRel}`);
      }
      updatedFiles.push(cleanRel);
    }

    // 4. 清理仅存在于目标端白名单内的冗余旧核心文件（均已先备份）
    const removedFiles = [];
    for (const dstEntry of toRemove) {
      const cleanRel = assertSafeRuntimeRelPath(dstEntry.relPath);
      const dstAbs = assertSafeTargetPath(targetRoot, cleanRel);
      if (fs.existsSync(dstAbs)) {
        fs.unlinkSync(dstAbs);
        removedFiles.push(cleanRel);
      }
    }
    if (removedFiles.some((p) => p.startsWith('vendor/'))) {
      cleanupEmptyVendorSubdirs(path.join(targetRoot, 'vendor'));
    }

    return {
      ok: true,
      direction,
      sourceRoot,
      targetRoot,
      backupDir,
      updatedFiles,
      removedFiles,
      unchangedCount,
      requiresRestart: true
    };
  } finally {
    release();
  }
}

/**
 * 在独立子进程中异步执行双栖主从同步与快照发布，避免阻塞常驻 HTTP 服务主线程
 */
export function syncIfPrimaryOnlineAsync({
  localHomeDir = null,
  acceptConfig = '',
  publishMode = 'full',
  timeoutMs = 300000
} = {}) {
  const args = [__filename, '--sync-if-primary-online', '--quiet', '--json', '--publish-mode', publishMode];
  if (localHomeDir) args.push('--local-home', path.resolve(localHomeDir));
  if (acceptConfig === 'local') args.push('--accept-local-config');
  else if (acceptConfig === 'primary') args.push('--accept-primary-config');
  const cwd = localHomeDir ? path.resolve(localHomeDir) : DEFAULT_PORTAL_ROOT;
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
        let parsed = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith('{')) {
            try { parsed = JSON.parse(lines[i]); break; } catch {}
          }
        }
        if (err) {
          const msg = parsed?.error || String(stderr || '').trim() || err.message;
          const outErr = new Error(msg);
          if (parsed?.statusCode) outErr.statusCode = parsed.statusCode;
          reject(outErr);
          return;
        }
        if (parsed && parsed.ok) {
          resolve(parsed.result || {});
          return;
        }
        reject(new Error(parsed?.error || '异步双栖同步子进程未返回有效结果'));
      }
    );
  });
}

// ---------- CLI 入口 ----------

export function parseArgs(argv) {
  const opts = {
    deploy: false,
    syncIfOnline: false,
    status: false,
    createShortcut: false,
    force: false,
    quiet: false,
    json: false,
    publishMode: 'full',
    source: '',
    localHome: '',
    shortcutPath: '',
    acceptConfig: ''
  };
  let acceptLocal = false;
  let acceptPrimary = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--deploy') opts.deploy = true;
    else if (a === '--sync-if-primary-online') opts.syncIfOnline = true;
    else if (a === '--status') opts.status = true;
    else if (a === '--create-shortcut') opts.createShortcut = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--json') { opts.json = true; opts.quiet = true; }
    else if (a === '--publish-mode' && argv[i + 1]) opts.publishMode = String(argv[++i]).trim().toLowerCase();
    else if (a === '--accept-local-config') acceptLocal = true;
    else if (a === '--accept-primary-config') acceptPrimary = true;
    else if (a === '--source' && argv[i + 1]) opts.source = argv[++i];
    else if (a === '--local-home' && argv[i + 1]) opts.localHome = argv[++i];
    else if (a === '--shortcut-path' && argv[i + 1]) opts.shortcutPath = argv[++i];
  }
  if (acceptLocal && acceptPrimary) {
    throw Error('参数冲突：不能同时指定 --accept-local-config 和 --accept-primary-config');
  }
  if (opts.publishMode !== 'full' && opts.publishMode !== 'light') {
    throw Error(`不支持的发布模式参数：${opts.publishMode}`);
  }
  if (acceptLocal) opts.acceptConfig = 'local';
  else if (acceptPrimary) opts.acceptConfig = 'primary';
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.status) {
    const cfgPath = path.join(DEFAULT_PORTAL_ROOT, 'config.json');
    const config = fs.existsSync(cfgPath) ? readJson(cfgPath) : {};
    const localHomeDir = opts.localHome ? path.resolve(opts.localHome) : resolveLocalHomeDir({ config });
    const primaryDir = findPrimaryPortalDir({ config });
    console.log(JSON.stringify({
      localHomeDir,
      localHomeExists: fs.existsSync(localHomeDir),
      localDbExists: fs.existsSync(path.join(localHomeDir, 'data', 'library.db')),
      primaryDir,
      primaryOnline: Boolean(primaryDir)
    }, null, 2));
    return;
  }

  if (opts.syncIfOnline) {
    const result = await syncIfPrimaryOnline({
      localHomeDir: opts.localHome || null,
      quiet: opts.quiet,
      acceptConfig: opts.acceptConfig,
      publishMode: opts.publishMode
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
    }
    return;
  }

  // 默认或 --deploy：从源码母本同步部署到本机常驻主场
  const local=opts.localHome||resolveLocalHomeDir();
  let result;
  if(!fs.existsSync(path.join(local,'config.json'))){
    if(!opts.deploy)throw Error('首次安装请从受信任的主盘启动');
    result = await syncAndDeploy({sourcePortalDir:opts.source||DEFAULT_PORTAL_ROOT,localHomeDir:local,firstInstall:true,createShortcut:opts.createShortcut,shortcutPath:opts.shortcutPath||undefined,quiet:opts.quiet,publishMode:opts.publishMode});
  }else{
    result = await syncIfPrimaryOnline({localHomeDir:local,quiet:opts.quiet,acceptConfig:opts.acceptConfig,publishMode:opts.publishMode});
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  const jsonOut = process.argv.includes('--json');
  main().catch((err) => {
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err), statusCode: err?.statusCode || 0 })}\n`);
    } else {
      console.error('[错误] 双栖同步失败：', err?.stack || err);
    }
    process.exit(1);
  });
}
