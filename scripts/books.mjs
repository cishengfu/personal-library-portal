#!/usr/bin/env node
/**
 * 个人图书馆门户 — 文学工作台与网页小说阅读器后端引擎（零第三方依赖）
 * - 按 config.json 的 literature 分类 sources 与可选 literature 配置节点扫描文学馆藏
 * - 生成独立轻量索引 data/books-index.json (Schema 1.0.0)，绝不内联入离线 HTML（维持 < 12 MB 硬预算）
 * - 支持多编码精准探测（UTF-8-BOM / UTF-8 / UTF-16LE / UTF-16BE / GB18030 / Big5）
 * - 支持 127 MB+ 超大 TXT 流式 256 KB 分块字节偏移分章、章节按需切片（含巨段切块）与全书流式搜词
 * - 支持零依赖 EPUB 解析（container.xml -> OPF -> nav/ncx -> spine）、SHA-1 去重封面缓存及严格 XHTML/CSS XSS 净化
 * - 支持本地自藏字体库（TTF/OTF/WOFF2）name 表解析与流式分发
 * - 严格分级无痕隔离：命中 matureVault 配置的私密目录内容永不写入磁盘索引/封面缓存/TOC 缓存/SQLite user_marks
 */

import {
  trackWorkbenchSources,
  tryReadWorkbenchSnapshot,
  resolveSourceDiskUid,
  resolveWorkbenchSourceRoot,
  canonicalJson,
  hash
} from './guard.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isPrivacyPath,
  normalizeLocalWinPath,
  stripOrderPrefix,
  winNaturalCompare,
  writeFileAtomic
} from './lib-utils.mjs';
import {
  buildFallbackMountMap,
  normalizeGalleryTags,
  resolveGalleryDiskPath
} from './gallery.mjs';
import {
  isMatureVaultPath,
  normalizeMatureVaultConfig
} from './vault.mjs';
import {
  listZipEntries,
  readZipEntryBuffer,
  sanitizeZipEntryName
} from './zip-reader.mjs';
import { VALID_MARK_STATUSES } from './db.mjs';

export const BOOKS_INDEX_SCHEMA = '1.0.0';

export const BOOK_READABLE_EXTS = new Set(['.txt', '.epub']);
export const BOOK_ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.docx', '.doc', '.pdf', '.mobi', '.azw3', '.db']);
export const FONT_EXTS = new Set(['.ttf', '.otf', '.woff2', '.woff']);

export const FONT_MIME_MAP = Object.freeze({
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff'
});

export const EPUB_IMAGE_MIME_MAP = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml'
});

export const EPUB_ASSET_MIME_MAP = Object.freeze({
  ...EPUB_IMAGE_MIME_MAP,
  '.css': 'text/css; charset=utf-8',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
});

export const VALID_BOOK_ENCODINGS = new Set([
  'auto',
  'utf-8',
  'utf-8-bom',
  'gb18030',
  'utf-16le',
  'utf-16be',
  'big5'
]);

export const DEFAULT_LITERATURE_CONFIG = Object.freeze({
  novelSubdir: '1.小说',
  fontsSubdir: '4.字体',
  draftSubdirs: ['5.高中时候留下来的周记，那时候的我写的东西还挺有文采的', '6.小说备份'],
  backupFolderNames: ['6.网文 - 修改编码为UTF-8的备份', '5.知轩藏书备份'],
  coldArchiveNames: ['知轩藏书备份.zip'],
  auxFolderNames: ['2.阅读背景（主题）', '3.书源', '7.使用说明', '_重复与替换备份', '8.重复与替换备份', '7.小说封面简介等信息'],
  metadataRelDir: '',
  maxSearchMatches: 120,
  epubMaxAssetBytes: 32 * 1024 * 1024
});

const TXT_SCAN_CHUNK_BYTES = 256 * 1024;
const TXT_MAX_HEADER_LINE_BYTES = 512;
const TXT_CHAPTER_CHUNK_BYTES = 512 * 1024;
const TXT_FALLBACK_SEGMENT_BYTES = 32 * 1024;
const TXT_FALLBACK_MIN_BYTES = 48 * 1024;
const MATURE_TOC_LRU_MAX = 8;

const matureTocLru = new Map();

export function clearMatureBookTocCache() {
  matureTocLru.clear();
}

export function getLiteratureConfig(config = {}) {
  const raw = config && typeof config.literature === 'object' && config.literature ? config.literature : {};
  const strArr = (val, def) => (Array.isArray(val) ? val.map((s) => String(s || '').trim()).filter(Boolean) : def.slice());
  return {
    novelSubdir: String(raw.novelSubdir || DEFAULT_LITERATURE_CONFIG.novelSubdir).trim() || DEFAULT_LITERATURE_CONFIG.novelSubdir,
    fontsSubdir: String(raw.fontsSubdir || DEFAULT_LITERATURE_CONFIG.fontsSubdir).trim() || DEFAULT_LITERATURE_CONFIG.fontsSubdir,
    draftSubdirs: strArr(raw.draftSubdirs, DEFAULT_LITERATURE_CONFIG.draftSubdirs),
    backupFolderNames: strArr(raw.backupFolderNames, DEFAULT_LITERATURE_CONFIG.backupFolderNames),
    coldArchiveNames: strArr(raw.coldArchiveNames, DEFAULT_LITERATURE_CONFIG.coldArchiveNames),
    auxFolderNames: strArr(raw.auxFolderNames, DEFAULT_LITERATURE_CONFIG.auxFolderNames),
    metadataRelDir: typeof raw.metadataRelDir === 'string' ? raw.metadataRelDir.trim() : DEFAULT_LITERATURE_CONFIG.metadataRelDir,
    maxSearchMatches: Math.max(10, Math.min(500, Number(raw.maxSearchMatches || DEFAULT_LITERATURE_CONFIG.maxSearchMatches))),
    epubMaxAssetBytes: Math.max(1024 * 1024, Math.min(64 * 1024 * 1024, Number(raw.epubMaxAssetBytes || DEFAULT_LITERATURE_CONFIG.epubMaxAssetBytes)))
  };
}

export function normalizeRelPathKey(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

export function makeBookId(diskUid, relPath) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|bk|${normalizeRelPathKey(relPath)}`).digest('hex').slice(0, 16);
  return `bk-${hash}`;
}

export function makeBookFontId(diskUid, relPath) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|font|${normalizeRelPathKey(relPath)}`).digest('hex').slice(0, 12);
  return `font-${hash}`;
}

export function buildBookWorkKey(relPath) {
  return `book::${normalizeRelPathKey(relPath)}`;
}

export const BOOK_METADATA_SCHEMA = '1.0.0';
export const MAX_BOOK_COVER_UPLOAD_BYTES = 8 * 1024 * 1024;
const SIDECAR_COVER_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

export function detectImageFormatFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  const gifHdr = buf.toString('ascii', 0, 6);
  if (gifHdr === 'GIF87a' || gifHdr === 'GIF89a') {
    return { ext: '.gif', mime: 'image/gif' };
  }
  return null;
}

export function normalizeBookGenres(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item || '').trim().replace(/[\x00-\x1f]/g, '').slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * 解析书籍外挂封面与元数据存放路径（支持移动主盘通过 literature.metadataRelDir 外置至文学目录，
 * 本机 SSD 常驻主场自动保留在 data/book-covers 与 data/book-metadata.json 不受影响）
 */
export function resolveBookMetaStoragePaths(portalRoot, config = null) {
  if (!portalRoot) {
    return { baseDir: '', coversDir: '', metadataFile: '', external: false };
  }
  const resolvedPortal = path.resolve(portalRoot);
  const defaultBase = path.join(resolvedPortal, 'data');
  const fallback = {
    baseDir: defaultBase,
    coversDir: path.join(defaultBase, 'book-covers'),
    metadataFile: path.join(defaultBase, 'book-metadata.json'),
    external: false
  };

  let cfg = config;
  if (!cfg) {
    const cfgPath = path.join(resolvedPortal, 'config.json');
    if (fs.existsSync(cfgPath)) {
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch {
        cfg = null;
      }
    }
  }

  const rawRel = typeof cfg?.literature?.metadataRelDir === 'string'
    ? cfg.literature.metadataRelDir.trim()
    : '';
  if (!rawRel || /^[a-zA-Z]:/.test(rawRel) || /^[\\/]/.test(rawRel)) {
    return fallback;
  }
  const segs = rawRel.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..' || /[\x00-\x1f<>:"|?*]/.test(s))) {
    return fallback;
  }

  // 仅当 portalRoot 位于移动主盘（父目录存在 .library-disk.json 硬盘身份证）时启用外置目录；
  // 本机 C 盘常驻主场（如 AppData\Local\PersonalLibraryPortal）父目录无此标识，始终走本地 SSD data/ 缓存
  const diskRoot = path.dirname(resolvedPortal);
  if (!diskRoot || diskRoot === resolvedPortal || !fs.existsSync(path.join(diskRoot, '.library-disk.json'))) {
    return fallback;
  }

  const baseDir = path.resolve(diskRoot, ...segs);
  const normDisk = normalizeLocalWinPath(diskRoot).replace(/\\+$/, '').toLowerCase();
  const normBase = normalizeLocalWinPath(baseDir).replace(/\\+$/, '').toLowerCase();
  if (!normBase.startsWith(`${normDisk}\\`)) {
    return fallback;
  }

  return {
    baseDir,
    coversDir: path.join(baseDir, 'book-covers'),
    metadataFile: path.join(baseDir, 'book-metadata.json'),
    external: true
  };
}

function metadataError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code: 'BOOK_METADATA_' + code, statusCode });
}

function emptyMetadata() {
  return { schemaVersion: BOOK_METADATA_SCHEMA, updatedAtMs: 0, entries: {} };
}

function metadataRevision(store, hasBytes) {
  return hasBytes ? hash(canonicalJson(store.entries)) : '';
}

function normalizeOptionalTimestamp(val, invalid) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) invalid();
  const rounded = Math.round(val);
  if (!Number.isSafeInteger(rounded) || rounded < 0) invalid();
  return rounded;
}

function validateMetadata(store) {
  const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const fields = ['title', 'author', 'description', 'coverHash', 'coverExt', 'coverSource', 'coverUrl', 'sourceSiteUrl', 'confidence'];
  const invalid = () => {
    throw metadataError('INVALID', '书籍资料文件结构异常，已停止写入。请保留原件并检查备份。');
  };
  if (record(store) && store.schemaVersion !== undefined && store.schemaVersion !== null && store.schemaVersion !== BOOK_METADATA_SCHEMA) {
    throw metadataError('VERSION', '书籍资料版本不兼容，已停止操作。请使用支持该版本的程序。');
  }
  if (!record(store) || !record(store.entries)) invalid();
  if (store.schemaVersion === null) delete store.schemaVersion;
  const rootTs = normalizeOptionalTimestamp(store.updatedAtMs, invalid);
  if (rootTs !== undefined) store.updatedAtMs = rootTs;
  else if (store.updatedAtMs === null) store.updatedAtMs = 0;

  for (const [key, entry] of Object.entries(store.entries)) {
    if (!isBookWorkKey(key) || !record(entry)) invalid();
    const entryTs = normalizeOptionalTimestamp(entry.updatedAtMs, invalid);
    if (entryTs !== undefined) entry.updatedAtMs = entryTs;
    else if (entry.updatedAtMs === null) delete entry.updatedAtMs;

    if (entry.deleted === false || entry.deleted === null) {
      delete entry.deleted;
    } else if (entry.deleted !== undefined) {
      if (entry.deleted !== true || !entry.updatedAtMs) invalid();
    }

    for (const k of fields) {
      if (entry[k] === null) delete entry[k];
      else if (entry[k] !== undefined && typeof entry[k] !== 'string') invalid();
    }

    if (entry.genres === null) {
      delete entry.genres;
    } else if (entry.genres !== undefined) {
      if (!Array.isArray(entry.genres) || entry.genres.some(g => typeof g !== 'string')) invalid();
    }

    if (entry.manualLocked === null) {
      delete entry.manualLocked;
    } else if (entry.manualLocked !== undefined && typeof entry.manualLocked !== 'boolean') {
      invalid();
    }

    const scrapedTs = normalizeOptionalTimestamp(entry.scrapedAfterReset, invalid);
    if (entry.manualLocked === true || entry.deleted === true || entry.scrapedAfterReset === null) {
      // 锁定官封或重置条目绝不保留 scrapedAfterReset，自愈历史遗留脏标记
      delete entry.scrapedAfterReset;
    } else if (scrapedTs !== undefined) {
      entry.scrapedAfterReset = scrapedTs;
    }
  }
}

function metadataFileExists(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) {
    throw metadataError('IO', '书籍资料路径不是普通文件，已停止操作。', 503);
  }
  return Boolean(st);
}

// 只有首次缺少文件可以建空库。文件确认存在之后的任何读取失败都不能降级成空库。
function readMetadataFile(file, { allowMissing = false } = {}) {
  let bytes;
  try {
    if (!metadataFileExists(file)) {
      if (!allowMissing && metadataFileExists(file + '.bak')) {
        throw metadataError('MISSING', '书籍资料文件缺失，但备份仍在。请先检查备份再恢复。');
      }
      return { bytes: null, store: emptyMetadata() };
    }
    bytes = fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'BOOK_METADATA_MISSING') throw err;
    throw metadataError('IO', '暂时无法读取书籍资料，请检查磁盘和文件权限后重试。', 503);
  }
  let store;
  try {
    store = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw metadataError('INVALID', '书籍资料文件无法解析，原件已保留。请使用 --check-backup 检查备份。');
  }
  validateMetadata(store);
  return { bytes, store };
}

// 不复用 portal-task.db，整馆同步时外层已经持有该锁。使用同目录独立的 SQLite
// 事务锁，进程意外退出后由系统释放。锁只跨越本地读改写，不跨越网络请求。
// 兼容 NTFS Junction 与 8.3 短路径：不再强检祖先目录 realpath 相等，仅通过 lstat 保护目标文件自身非软链。
function withMetadataLocks(files, run) {
  const locks = [];
  const paths = new Map();
  for (const file of files) {
    const abs = path.resolve(file);
    const dir = path.dirname(abs);
    fs.mkdirSync(dir, { recursive: true });
    let canonDir = dir;
    try { canonDir = fs.realpathSync(dir); } catch {}
    const canonFile = path.join(canonDir, path.basename(abs));
    const key = process.platform === 'win32' ? canonFile.toLowerCase() : canonFile;
    if (!paths.has(key)) paths.set(key, abs);
  }
  try {
    try {
      for (const k of [...paths.keys()].sort()) {
        const file = paths.get(k);
        metadataFileExists(file);
        const lockPath = file + '.lock';
        metadataFileExists(lockPath);
        const lock = new DatabaseSync(lockPath);
        locks.push(lock);
        lock.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
      }
    } catch (err) {
      if (err.code === 'BOOK_METADATA_IO') throw err;
      throw metadataError('LOCKED', '书籍资料正在更新或目录不可写，请稍后重试。', 503);
    }
    return run();
  } finally {
    for (const lock of locks.reverse()) lock.close();
  }
}

function nextMetadataTime(store, previous = null) {
  const t = Math.max(Date.now(), (store.updatedAtMs || 0) + 1, (previous?.updatedAtMs || 0) + 1);
  if (!Number.isSafeInteger(t)) throw metadataError('INVALID', '书籍资料的版本时间异常，已停止写入。');
  return t;
}

function checkMetadataVersion(file, previous, { createdBackup = false } = {}) {
  const current = readMetadataFile(file, { allowMissing: createdBackup && previous === null }).bytes;
  if (previous === null ? current !== null : !current?.equals(previous)) {
    throw metadataError('CONFLICT', '书籍资料已被其他操作更新，请重新读取后再保存。');
  }
}

function commitMetadata(file, before, store) {
  validateMetadata(store);
  const bytes = Buffer.from(JSON.stringify(store, null, 2));
  try {
    checkMetadataVersion(file, before.bytes);
    metadataFileExists(file + '.bak');
    if (before.bytes === null) {
      // 首次建库：先写主文件再建 .bak，避免主文件写失败残留孤立 .bak 导致永久 BOOK_METADATA_MISSING
      writeFileAtomic(file, bytes, null);
      writeFileAtomic(file + '.bak', bytes, null);
    } else {
      // 覆盖已有文件：先备份旧版再原子替换主文件
      writeFileAtomic(file + '.bak', before.bytes, null);
      writeFileAtomic(file, bytes, null);
    }
  } catch (err) {
    if (String(err.code || '').startsWith('BOOK_METADATA_')) throw err;
    throw metadataError('IO', '书籍资料或备份写入失败，请检查磁盘空间和权限。', 503);
  }
  return bytes;
}

function metadataView(file, { bytes, store }) {
  const entries = {}, resets = {};
  for (const [key, entry] of Object.entries(store.entries)) {
    if (entry.deleted) resets[key] = entry.updatedAtMs;
    else entries[key] = entry;
  }
  const view = { schemaVersion: BOOK_METADATA_SCHEMA, updatedAtMs: store.updatedAtMs || 0, entries, resets };
  view.revision = metadataRevision(store, Boolean(bytes));
  return view;
}

export function readBookMetadataStore(portalRoot, config = null) {
  if (!portalRoot) return { ...emptyMetadata(), resets: {}, revision: '' };
  const file = resolveBookMetaStoragePaths(portalRoot, config).metadataFile;
  return metadataView(file, readMetadataFile(file));
}

// 兼容整库调用者，通过显式 expectedRevision / store.revision 防止过期或来源不明快照覆盖现存文件（支持 structuredClone）。
export function writeBookMetadataStore(portalRoot, store, config = null, { expectedRevision } = {}) {
  if (!portalRoot) throw new Error('portalRoot 缺失，无法写入书籍元数据');
  const file = resolveBookMetaStoragePaths(portalRoot, config).metadataFile;
  return withMetadataLocks([file], () => {
    const before = readMetadataFile(file);
    const currentRev = metadataRevision(before.store, Boolean(before.bytes));
    const expectedRev = expectedRevision !== undefined ? expectedRevision : store?.revision;
    if (before.bytes !== null) {
      if (typeof expectedRev !== 'string' || expectedRev !== currentRev) {
        throw metadataError('CONFLICT', '书籍资料快照已变化，请重新读取后再保存。');
      }
    } else if (expectedRev !== undefined && expectedRev !== '') {
      throw metadataError('CONFLICT', '书籍资料快照已变化，请重新读取后再保存。');
    }
    const candidate = store && typeof store === 'object' ? structuredClone(store) : store;
    validateMetadata(candidate);
    const next = before.store;
    for (const key of new Set([...Object.keys(next.entries), ...Object.keys(candidate.entries)])) {
      const prev = next.entries[key], value = candidate.entries[key];
      if ((!value && prev?.deleted) || canonicalJson(prev) === canonicalJson(value)) continue;
      next.updatedAtMs = nextMetadataTime(next, prev);
      const entry = { ...(value || { deleted: true }), updatedAtMs: next.updatedAtMs };
      if (entry.manualLocked === true || entry.deleted === true) delete entry.scrapedAfterReset;
      next.entries[key] = entry;
    }
    next.schemaVersion = BOOK_METADATA_SCHEMA;
    const bytes = commitMetadata(file, before, next);
    return metadataView(file, { bytes, store: next });
  });
}

function patchBookMetadata(prev, patch) {
  const next = { ...prev };
  if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
    next.description = String(patch.description || '').replace(/\r\n?/g, '\n').trim().slice(0, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'genres')) {
    next.genres = normalizeBookGenres(patch.genres);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'author')) {
    next.author = String(patch.author || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 120);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
    next.title = String(patch.title || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 200);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverHash')) {
    next.coverHash = /^[a-f0-9]{12,40}$/i.test(String(patch.coverHash || '')) ? String(patch.coverHash).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverExt')) {
    next.coverExt = /^\.(jpg|jpeg|png|webp|gif)$/i.test(String(patch.coverExt || '')) ? String(patch.coverExt).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverSource')) {
    next.coverSource = String(patch.coverSource || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverUrl')) {
    next.coverUrl = String(patch.coverUrl || '').trim().slice(0, 600);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sourceSiteUrl')) {
    next.sourceSiteUrl = String(patch.sourceSiteUrl || '').trim().slice(0, 600);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'confidence')) {
    next.confidence = String(patch.confidence || '').trim().slice(0, 24);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'manualLocked')) {
    next.manualLocked = Boolean(patch.manualLocked);
  }
  return next;
}

export function writeBookMetadataEntry(portalRoot, workKey, patch = {}, { reset = false, config = null, scrapedFrom, expectedRevision } = {}) {
  if (!portalRoot || !isBookWorkKey(workKey)) throw new Error('书籍资料缺少有效的门户或作品标识');
  const file = resolveBookMetaStoragePaths(portalRoot, config).metadataFile;
  return withMetadataLocks([file], () => {
    const before = readMetadataFile(file);
    const store = before.store;
    if (expectedRevision !== undefined && expectedRevision !== metadataRevision(store, Boolean(before.bytes))) {
      throw metadataError('CONFLICT', '书籍资料快照已变化，请重新读取后再保存。');
    }
    const prev = store.entries[workKey];
    if (scrapedFrom !== undefined) {
      // 支持经 structuredClone 克隆的快照：以显式 revision 字段校验快照结构，仅比对目标书防止并发覆盖。
      const validSnapshot = Boolean(
        scrapedFrom && typeof scrapedFrom === 'object' &&
        typeof scrapedFrom.revision === 'string' &&
        scrapedFrom.entries && typeof scrapedFrom.entries === 'object'
      );
      if (!validSnapshot) return null;
      const seen = scrapedFrom.entries[workKey] || (scrapedFrom.resets?.[workKey]
        ? { deleted: true, updatedAtMs: scrapedFrom.resets[workKey] } : undefined);
      if (reset || prev?.manualLocked || canonicalJson(prev) !== canonicalJson(seen)) return null;
    }
    const ts = nextMetadataTime(store, prev);
    const update = typeof patch === 'function' ? patch() : patch;
    const next = reset ? { deleted: true } : patchBookMetadata(prev?.deleted ? {} : (prev || {}), update);
    // manualLocked: true 与重置条目绝不写入 scrapedAfterReset，避免锁定官封被旧重置反杀或破坏同步交换律。
    if (scrapedFrom !== undefined && !reset && !next.manualLocked) {
      next.scrapedAfterReset = prev?.deleted ? prev.updatedAtMs : (prev?.scrapedAfterReset || 0);
    } else {
      delete next.scrapedAfterReset;
    }
    next.updatedAtMs = ts;
    store.entries[workKey] = next;
    store.schemaVersion = BOOK_METADATA_SCHEMA;
    store.updatedAtMs = ts;
    commitMetadata(file, before, store);
    return reset ? null : next;
  });
}

// 在磁盘上沿用旧版按条目更新时间合并的结构。重置只留下版本，不保留旧书名、简介或封面。
// 严格保证交换律：chooseMetadataEntry(a, b) 与 chooseMetadataEntry(b, a) 恒收敛至同一条目。
export function chooseMetadataEntry(a, b) {
  if (!a || !b) return a || b;
  const ta = a.updatedAtMs || 0, tb = b.updatedAtMs || 0;
  const aProtected = Boolean(a.manualLocked || a.deleted);
  const bProtected = Boolean(b.manualLocked || b.deleted);
  const aScraped = !aProtected && a.scrapedAfterReset !== undefined;
  const bScraped = !bProtected && b.scrapedAfterReset !== undefined;
  // 异机自动识别即使较晚完成，也不能覆盖未见过的手工锁定或重置操作（互斥判定确保对称性）。
  if (aProtected && bScraped && b.scrapedAfterReset < ta) return a;
  if (bProtected && aScraped && a.scrapedAfterReset < tb) return b;
  if (ta !== tb) return ta > tb ? a : b;
  if (!!a.deleted !== !!b.deleted) return a.deleted ? a : b;
  if (!!a.manualLocked !== !!b.manualLocked) return a.manualLocked ? a : b;
  if (aScraped !== bScraped) return aScraped ? b : a;
  return canonicalJson(a) >= canonicalJson(b) ? a : b;
}

export function syncBookMetadataFiles(fileA, fileB) {
  if (![fileA, fileB, fileA + '.bak', fileB + '.bak'].some(metadataFileExists)) {
    return { merged: 0, wroteA: false, wroteB: false };
  }
  return withMetadataLocks([fileA, fileB], () => {
    // 双端都必须读取、校验成功，才允许写入任一端。
    const a = readMetadataFile(fileA), b = readMetadataFile(fileB);
    const left = a.store.entries, right = b.store.entries;
    const entries = {};
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    let time = Math.max(a.store.updatedAtMs || 0, b.store.updatedAtMs || 0);
    for (const key of [...keys].sort()) {
      const winner = chooseMetadataEntry(left[key], right[key]);
      entries[key] = winner;
      time = Math.max(time, winner.updatedAtMs || 0);
    }
    const merged = canonicalJson(entries);
    const write = (file, original) => {
      if (original.bytes && canonicalJson(original.store.entries) === merged) return false;
      commitMetadata(file, original, { ...original.store, schemaVersion: BOOK_METADATA_SCHEMA, updatedAtMs: time, entries });
      return true;
    };
    const wroteA = write(fileA, a), wroteB = write(fileB, b);
    return { merged: keys.size, wroteA, wroteB };
  });
}

// 恢复只接受同目录的已校验备份。正常资料不能通过此命令回滚。
export function recoverBookMetadata(portalRoot, config, { restore = false } = {}) {
  if (!portalRoot) throw new Error('缺少门户目录');
  const file = resolveBookMetaStoragePaths(portalRoot, config).metadataFile;
  const check = () => {
    let state = 'missing';
    try {
      if (readMetadataFile(file, { allowMissing: true }).bytes) state = 'healthy';
    } catch (err) {
      if (err.code !== 'BOOK_METADATA_INVALID') throw err;
      state = 'invalid';
    }
    const backup = readMetadataFile(file + '.bak', { allowMissing: true });
    if (!backup.bytes) throw metadataError('BACKUP', '没有可用的书籍资料备份，原件未修改。');
    const info = { state, updatedAtMs: backup.store.updatedAtMs || 0, restored: false };
    if (!restore) return info;
    if (state === 'healthy') throw metadataError('CONFLICT', '现有资料完整，拒绝覆盖。');
    if (state === 'invalid') {
      fs.copyFileSync(file, file + '.damaged-' + crypto.randomUUID(), fs.constants.COPYFILE_EXCL);
    }
    writeFileAtomic(file, backup.bytes, null);
    return { ...info, restored: true };
  };
  return restore ? withMetadataLocks([file], check) : check();
}

export function saveBookCoverToCache(portalRoot, buffer, config = null) {
  if (!portalRoot) throw new Error('portalRoot 缺失');
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
    throw new Error('封面图片数据无效或体积过小');
  }
  if (buffer.length > MAX_BOOK_COVER_UPLOAD_BYTES) {
    throw new Error('封面图片超过 8 MB 体积上限');
  }
  const fmt = detectImageFormatFromBuffer(buffer);
  if (!fmt) {
    throw new Error('仅支持有效的 JPG / PNG / WebP / GIF 图片文件');
  }
  const hash = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 20);
  const { coversDir: coverDir } = resolveBookMetaStoragePaths(portalRoot, config);
  fs.mkdirSync(coverDir, { recursive: true });
  const dstPath = path.join(coverDir, `${hash}${fmt.ext}`);
  if (!fs.existsSync(dstPath)) {
    writeFileAtomic(dstPath, buffer, null);
  }
  return { hash, ext: fmt.ext, mime: fmt.mime, filePath: dstPath, sizeBytes: buffer.length };
}

function tryIngestSidecarCover(absBookPath, portalRoot, writeCoversToDisk, config = null, blocked = () => false) {
  if (!absBookPath || !portalRoot || !writeCoversToDisk) return null;
  const dir = path.dirname(absBookPath);
  const ext = path.extname(absBookPath);
  const stem = ext ? path.basename(absBookPath, ext) : path.basename(absBookPath);
  for (const cExt of SIDECAR_COVER_EXTS) {
    const cand = path.join(dir, `${stem}${cExt}`);
    if (blocked(cand)) continue;
    if (!fs.existsSync(cand)) continue;
    try {
      const st = fs.statSync(cand);
      if (!st.isFile() || st.size < 64 || st.size > MAX_BOOK_COVER_UPLOAD_BYTES) continue;
      const buf = fs.readFileSync(cand);
      const saved = saveBookCoverToCache(portalRoot, buf, config);
      return { coverHash: saved.hash, coverExt: saved.ext, coverSource: 'local' };
    } catch {}
  }
  return null;
}

// 索引内只记下被外部资料覆盖前的书籍字段。重扫时不能把合并过的 EPUB 当成原书。
const bookMetadataFields = ['title', 'author', 'description', 'genres', 'hasCover', 'coverHash', 'coverExt',
  'coverSource', 'sourceSiteUrl', 'manualLocked'];

function originalBookFields(book) {
  if (!book?.metadataBase) return book;
  const original = { ...book };
  for (const field of bookMetadataFields) delete original[field];
  for (const field of bookMetadataFields) {
    if (Object.hasOwn(book.metadataBase, field)) original[field] = book.metadataBase[field];
  }
  delete original.metadataBase;
  return original;
}

export function mergeBookExternalMetadata(book, metaEntry, sidecarCover = null) {
  if (!book || book.isMature) return book;
  const out = { ...book };
  const baseGenres = normalizeBookGenres(out.genres || []);
  const m = metaEntry && typeof metaEntry === 'object' ? metaEntry : null;

  if (m) {
    out.metadataBase = Object.fromEntries(bookMetadataFields.filter(k => Object.hasOwn(book, k)).map(k => [k, book[k]]));
    const locked = Boolean(m.manualLocked);
    if (m.coverHash && m.coverExt && (locked || !out.hasCover || out.coverSource === 'local')) {
      out.hasCover = true;
      out.coverHash = m.coverHash;
      out.coverExt = m.coverExt;
      out.coverSource = m.coverSource || (locked ? 'manual' : 'scraped');
    }
    if (m.description && (locked || !out.description)) {
      out.description = m.description;
    }
    if (m.author && (locked || !out.author)) {
      out.author = m.author;
    }
    if (m.title && locked) {
      out.title = m.title;
    }
    const metaGenres = normalizeBookGenres(m.genres || []);
    if (metaGenres.length > 0) {
      out.genres = normalizeBookGenres([...metaGenres, ...baseGenres]);
    } else if (baseGenres.length > 0) {
      out.genres = baseGenres;
    }
    if (m.sourceSiteUrl) out.sourceSiteUrl = m.sourceSiteUrl;
    if (locked) out.manualLocked = true;
  } else if (baseGenres.length > 0) {
    out.genres = baseGenres;
  }

  if (!out.hasCover && sidecarCover && sidecarCover.coverHash && sidecarCover.coverExt) {
    out.hasCover = true;
    out.coverHash = sidecarCover.coverHash;
    out.coverExt = sidecarCover.coverExt;
    out.coverSource = sidecarCover.coverSource || 'local';
  }
  if (!Array.isArray(out.genres)) out.genres = [];
  if (!out.coverSource) out.coverSource = out.hasCover ? (out.format === 'epub' ? 'epub' : 'external') : '';
  return out;
}

export function extractSeriesContext(relSegments = [], cls = {}) {
  if (!Array.isArray(relSegments) || !cls || !cls.isMainShelf) return null;
  // 1.小说/2.轻小说/<系列文件夹>/... 或 1.小说/3.世界文学/<系列文件夹>/...
  if (cls.shelf === 'lightnovel' || cls.shelf === 'world' || cls.shelf === 'other') {
    if (relSegments.length >= 3) {
      const seriesFolder = String(relSegments[2] || '').trim();
      if (seriesFolder) {
        return {
          seriesName: stripOrderPrefix(seriesFolder) || seriesFolder,
          seriesKey: `series::${normalizeRelPathKey(relSegments.slice(0, 3).join('/'))}`
        };
      }
    }
  }
  // 1.小说/1.网文/1.网文-起点/<系列文件夹>/...
  if (cls.shelf === 'webnovel' && relSegments.length >= 4) {
    const seriesFolder = String(relSegments[3] || '').trim();
    if (seriesFolder) {
      return {
        seriesName: stripOrderPrefix(seriesFolder) || seriesFolder,
        seriesKey: `series::${normalizeRelPathKey(relSegments.slice(0, 4).join('/'))}`
      };
    }
  }
  return null;
}

export function assignBookSeriesMetadata(books = []) {
  const groups = new Map();
  for (const bk of books) {
    if (!bk || bk.isMature || !bk.seriesKey) continue;
    if (!groups.has(bk.seriesKey)) groups.set(bk.seriesKey, []);
    groups.get(bk.seriesKey).push(bk);
  }
  for (const [, list] of groups.entries()) {
    list.sort((a, b) => winNaturalCompare(a.fileName || a.title || '', b.fileName || b.title || ''));
    const total = list.length;
    for (let i = 0; i < total; i++) {
      list[i].volumeIndex = i + 1;
      list[i].volumeTotal = total;
    }
  }
  return books;
}

export function isBookWorkKey(workKey) {
  return typeof workKey === 'string' && workKey.startsWith('book::');
}

function normalizeBookRating(rating) {
  if (rating === undefined || rating === null || rating === '') return null;
  const n = Number(rating);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  return r >= 1 && r <= 5 ? r : null;
}

export function normalizeBookmarksList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const bm of raw) {
    if (!bm || typeof bm !== 'object') continue;
    const chIdx = Number(bm.chapterIndex);
    if (!Number.isInteger(chIdx) || chIdx < 0) continue;
    const id = String(bm.id || `bm-${chIdx}-${Number(bm.paraIndex || 0)}`).replace(/[\x00-\x1f]/g, '').slice(0, 64);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      chapterIndex: chIdx,
      chapterTitle: String(bm.chapterTitle || '').replace(/[\x00-\x1f]/g, '').slice(0, 160),
      paraIndex: Math.max(0, Math.round(Number(bm.paraIndex || 0))),
      scrollRatio: Math.max(0, Math.min(1, Number(bm.scrollRatio || 0))),
      excerpt: String(bm.excerpt || '').replace(/[\x00-\x1f]/g, '').slice(0, 240),
      note: String(bm.note || '').replace(/[\x00-\x1f]/g, '').slice(0, 400),
      createdAtMs: Number(bm.createdAtMs || Date.now())
    });
    if (out.length >= 200) break;
  }
  return out;
}

// 目录下标从 0 开始。没有可靠的总章数时，保留章节位置供续读。
export function hasValidBookChapterTotal(pos) {
  const index = pos?.chapterIndex;
  const n = typeof index === 'string' && /^\d+$/.test(index) ? Number(index) : index;
  return Number.isSafeInteger(n) && n >= 0 &&
    Number.isSafeInteger(pos.totalChapters) && pos.totalChapters > n;
}

export function extractBookMarkView(rawMark) {
  if (!rawMark || typeof rawMark !== 'object') {
    return {
      status: 'unwatched',
      starred: false,
      rating: null,
      note: '',
      tags: [],
      lastTargetRel: null,
      lastTargetLabel: null,
      lastPosition: null,
      bookmarks: [],
      openCount: 0,
      lastOpenedAtMs: null,
      updatedAtMs: 0
    };
  }
  const pos = rawMark.lastPosition && typeof rawMark.lastPosition === 'object' ? rawMark.lastPosition : {};
  const tags = normalizeGalleryTags(pos.tags || pos.galleryTags);
  const bookmarks = normalizeBookmarksList(pos.bookmarks);
  const status = VALID_MARK_STATUSES.has(String(rawMark.status || '').toLowerCase())
    ? String(rawMark.status).toLowerCase()
    : 'unwatched';

  const progressPos = Number.isInteger(Number(pos.chapterIndex)) && Number(pos.chapterIndex) >= 0
    ? {
        chapterIndex: Number(pos.chapterIndex),
        ...(hasValidBookChapterTotal(pos) ? { totalChapters: pos.totalChapters } : {}),
        chapterTitle: String(pos.chapterTitle || '').slice(0, 160),
        scrollRatio: Math.max(0, Math.min(1, Number(pos.scrollRatio || 0))),
        pageInChapter: Math.max(0, Math.round(Number(pos.pageInChapter || 0))),
        encoding: typeof pos.encoding === 'string' && VALID_BOOK_ENCODINGS.has(pos.encoding.toLowerCase())
          ? pos.encoding.toLowerCase()
          : 'auto'
      }
    : (pos.encoding && VALID_BOOK_ENCODINGS.has(String(pos.encoding).toLowerCase())
        ? { encoding: String(pos.encoding).toLowerCase() }
        : null);

  return {
    status,
    starred: Boolean(rawMark.starred),
    rating: normalizeBookRating(rawMark.rating),
    note: typeof rawMark.note === 'string' ? rawMark.note : '',
    tags,
    lastTargetRel: rawMark.lastTargetRel || null,
    lastTargetLabel: rawMark.lastTargetLabel || null,
    lastPosition: progressPos,
    bookmarks,
    openCount: Number(rawMark.openCount || 0),
    lastOpenedAtMs: rawMark.lastOpenedAtMs == null ? null : Number(rawMark.lastOpenedAtMs),
    updatedAtMs: Number(rawMark.updatedAtMs || 0)
  };
}

export function isEffectiveBookMark(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(
    (view.status && view.status !== 'unwatched') ||
    view.starred ||
    normalizeBookRating(view.rating) != null ||
    (view.note && String(view.note).trim()) ||
    (Array.isArray(view.tags) && view.tags.length > 0) ||
    (Array.isArray(view.bookmarks) && view.bookmarks.length > 0) ||
    view.lastTargetRel ||
    view.lastPosition ||
    (view.openCount && view.openCount > 0)
  );
}

// ============================================================================
// 书名 / 作者 / 版本状态智能提取 & 馆藏书架分类
// ============================================================================

const STATUS_TAG_HINT_RE = /(连载|完结|全本|外传|番外|至.*?(?:章|卷|节)|^\d{1,5}\s*[-—~至]\s*\d{1,5}|精校|校对|无错|未删|正版|断更|停更|剧本小说|简体|繁体|图文|插图|txt|epub)/i;

function extractTrailingTagsFromSegment(str, tagsOut) {
  let cur = String(str || '').trim();
  const trailingRe = /\s*([\[【［（(])([^\]】］）)]+)([\]】］）)])\s*$/;
  while (cur) {
    const m = cur.match(trailingRe);
    if (!m) break;
    const inner = m[2].trim();
    // 只有包含状态/版本提示、或带有前置空格的方括号标注、或长于特定描述才当作状态标签剥出；
    // 紧贴名字后的短英文/译名别名（如 "变化无穷(三十二变)" 或 "(86- Eighty Six -)"）酌情保留
    const open = m[1];
    const hasLeadingSpace = m[0].startsWith(' ') || m[0].startsWith('　');
    const isBracket = open === '[' || open === '【' || open === '［';
    if (isBracket || STATUS_TAG_HINT_RE.test(inner) || (hasLeadingSpace && inner.length <= 28 && !/^\d+$/.test(inner))) {
      tagsOut.unshift(inner);
      cur = cur.slice(0, cur.length - m[0].length).trim();
    } else {
      break;
    }
  }
  return cur;
}

export function parseBookFileNameMeta(fileName) {
  const ext = path.extname(String(fileName || ''));
  let stem = (ext ? String(fileName).slice(0, -ext.length) : String(fileName || '')).trim();
  if (!stem) return { title: String(fileName || ''), author: '', tags: [] };

  const tags = [];
  let title = stem;
  let author = '';

  const authorMatch = stem.match(/^(.*?)\s*作者\s*[:：_]\s*(.+)$/);
  if (authorMatch) {
    let leftPart = authorMatch[1].trim();
    let rightPart = authorMatch[2].trim();

    rightPart = extractTrailingTagsFromSegment(rightPart, tags);
    leftPart = leftPart.replace(/\s*[-—]+\s*$/, '').trim();
    leftPart = extractTrailingTagsFromSegment(leftPart, tags);
    leftPart = leftPart.replace(/\s*[-—]+\s*$/, '').trim();

    author = rightPart;
    title = leftPart || stem;
  } else {
    const bracketAuthor = stem.match(/^[\[【]([^\]】]{1,24})[\]】]\s*(.+)$/);
    if (bracketAuthor && !/^\d+$/.test(bracketAuthor[1]) && !STATUS_TAG_HINT_RE.test(bracketAuthor[1])) {
      author = bracketAuthor[1].trim();
      title = extractTrailingTagsFromSegment(bracketAuthor[2].trim(), tags);
    } else {
      const bookMarkAuthor = stem.match(/^《([^》]+)》\s*[-—]\s*(.+)$/);
      if (bookMarkAuthor) {
        title = bookMarkAuthor[1].trim();
        author = extractTrailingTagsFromSegment(bookMarkAuthor[2].trim(), tags);
      } else {
        title = extractTrailingTagsFromSegment(stem, tags);
      }
    }
  }

  // 剥掉整串最外层《》
  if (/^《[^》]+》$/.test(title)) {
    title = title.slice(1, -1).trim();
  }
  title = title.replace(/\s{2,}/g, ' ').trim() || stem;

  const uniqueTags = [];
  const seenTags = new Set();
  for (const t of tags) {
    const clean = String(t || '').trim().replace(/[\x00-\x1f]/g, '').slice(0, 48);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seenTags.has(key)) continue;
    seenTags.add(key);
    uniqueTags.push(clean);
  }

  return { title, author, tags: uniqueTags };
}

function folderMatchesNameList(folderName, nameList = []) {
  const rawLower = String(folderName || '').trim().toLowerCase();
  const strippedLower = stripOrderPrefix(folderName).trim().toLowerCase();
  for (const pat of nameList) {
    const pRaw = String(pat || '').trim().toLowerCase();
    const pStrip = stripOrderPrefix(pat).trim().toLowerCase();
    if (!pRaw) continue;
    if (rawLower === pRaw || strippedLower === pStrip || rawLower === pStrip) return true;
  }
  return false;
}

export function classifyLiteratureSegments(relSegments = [], fileName = '', litCfg = DEFAULT_LITERATURE_CONFIG) {
  const segs = Array.isArray(relSegments) ? relSegments.filter(Boolean) : [];
  const top = segs[0] || '';

  if (segs.some((s) => folderMatchesNameList(s, litCfg.auxFolderNames))) {
    return { skip: true, reason: 'aux' };
  }
  if (folderMatchesNameList(top, [litCfg.fontsSubdir])) {
    return { skip: true, reason: 'fonts' };
  }
  if (segs.some((s) => folderMatchesNameList(s, litCfg.draftSubdirs))) {
    return {
      skip: false,
      shelf: 'drafts',
      shelfLabel: '原创与手记',
      sourceSite: '',
      isMainShelf: false,
      isBackup: false,
      isDraft: true
    };
  }
  if (folderMatchesNameList(top, [litCfg.novelSubdir])) {
    const sub = segs[1] || '';
    // 1.小说 根目录说明文件归入备份与归档
    if (!sub) {
      return {
        skip: false,
        shelf: 'backup',
        shelfLabel: '备份与归档',
        sourceSite: '',
        isMainShelf: false,
        isBackup: true,
        isDraft: false
      };
    }
    if (segs.slice(1).some((s) => folderMatchesNameList(s, litCfg.backupFolderNames))) {
      return {
        skip: false,
        shelf: 'backup',
        shelfLabel: '备份与归档',
        sourceSite: '',
        isMainShelf: false,
        isBackup: true,
        isDraft: false
      };
    }
    const cleanSub = stripOrderPrefix(sub);
    if (cleanSub === '网文' || /网文/.test(cleanSub)) {
      let sourceSite = '';
      if (segs[2]) {
        const cleanSite = stripOrderPrefix(segs[2]).replace(/^网文[-—_\s]*/i, '').trim();
        sourceSite = cleanSite || stripOrderPrefix(segs[2]);
      }
      return {
        skip: false,
        shelf: 'webnovel',
        shelfLabel: '网文',
        sourceSite: sourceSite || '其他',
        isMainShelf: true,
        isBackup: false,
        isDraft: false
      };
    }
    if (cleanSub === '轻小说' || /轻小说/.test(cleanSub)) {
      return {
        skip: false,
        shelf: 'lightnovel',
        shelfLabel: '轻小说',
        sourceSite: '',
        isMainShelf: true,
        isBackup: false,
        isDraft: false
      };
    }
    if (cleanSub === '世界文学' || /世界文学|名著|文学/.test(cleanSub)) {
      return {
        skip: false,
        shelf: 'world',
        shelfLabel: '世界文学',
        sourceSite: '',
        isMainShelf: true,
        isBackup: false,
        isDraft: false
      };
    }
    return {
      skip: false,
      shelf: 'other',
      shelfLabel: cleanSub || '其他',
      sourceSite: '',
      isMainShelf: true,
      isBackup: false,
      isDraft: false
    };
  }

  return {
    skip: false,
    shelf: 'other',
    shelfLabel: stripOrderPrefix(top) || '其他',
    sourceSite: '',
    isMainShelf: true,
    isBackup: false,
    isDraft: false
  };
}

// ============================================================================
// 多编码精确识别（UTF-8-BOM / UTF-8 / UTF-16LE / UTF-16BE / GB18030 / Big5）
// ============================================================================

function trimIncompleteUtf8Tail(buf) {
  const len = buf.length;
  if (len === 0) return buf;
  // 最多回看最后 3 个字节判断是否在多字节 UTF-8 字符中间被截断
  let checkStart = Math.max(0, len - 3);
  for (let i = len - 1; i >= checkStart; i--) {
    const b = buf[i];
    if ((b & 0x80) === 0) {
      // ASCII，后面不会有未完结多字节（除非后面有独立续字节错误，交给 fatal 解码判断）
      return buf;
    }
    if ((b & 0xc0) === 0xc0) {
      // 多字节起始字节
      let expectedLen = 1;
      if ((b & 0xe0) === 0xc0) expectedLen = 2;
      else if ((b & 0xf0) === 0xe0) expectedLen = 3;
      else if ((b & 0xf8) === 0xf0) expectedLen = 4;
      const available = len - i;
      if (available < expectedLen) {
        return buf.subarray(0, i);
      }
      return buf;
    }
  }
  return buf;
}

export function detectEncodingFromBuffer(probeBuf, totalSize = null) {
  if (!probeBuf || probeBuf.length === 0) return 'utf-8';
  if (probeBuf.length >= 3 && probeBuf[0] === 0xef && probeBuf[1] === 0xbb && probeBuf[2] === 0xbf) {
    return 'utf-8-bom';
  }
  if (probeBuf.length >= 2 && probeBuf[0] === 0xff && probeBuf[1] === 0xfe) {
    return 'utf-16le';
  }
  if (probeBuf.length >= 2 && probeBuf[0] === 0xfe && probeBuf[1] === 0xff) {
    return 'utf-16be';
  }

  // 无 BOM UTF-16 启发式检测（统计前 8KB 奇偶位 0x00 占比）
  const sampleLen = Math.min(probeBuf.length, 8192);
  if (sampleLen >= 16) {
    let evenZeros = 0;
    let oddZeros = 0;
    const pairs = Math.floor(sampleLen / 2);
    for (let i = 0; i < pairs * 2; i += 2) {
      if (probeBuf[i] === 0x00) evenZeros++;
      if (probeBuf[i + 1] === 0x00) oddZeros++;
    }
    const evenRatio = evenZeros / pairs;
    const oddRatio = oddZeros / pairs;
    if (oddRatio > 0.25 && evenRatio < 0.05) return 'utf-16le';
    if (evenRatio > 0.25 && oddRatio < 0.05) return 'utf-16be';
  }

  const isTruncated = totalSize != null && totalSize > probeBuf.length;
  const checkSlice = isTruncated ? trimIncompleteUtf8Tail(probeBuf) : probeBuf;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(checkSlice);
    return 'utf-8';
  } catch {
    return 'gb18030';
  }
}

export async function detectFileEncoding(filePath, probeLimit = 65536) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const totalSize = Number(st.size || 0);
    if (totalSize <= 0) return { encoding: 'utf-8', totalSize: 0, sampleText: '' };
    const toRead = Math.min(totalSize, probeLimit);
    const buf = Buffer.allocUnsafe(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const { bytesRead } = await fh.read(buf, readTotal, toRead - readTotal, readTotal);
      if (bytesRead <= 0) break;
      readTotal += bytesRead;
    }
    const slice = buf.subarray(0, readTotal);
    const encoding = detectEncodingFromBuffer(slice, totalSize);
    const sampleText = decodeBufferWithEncoding(slice, encoding, { truncated: totalSize > readTotal });
    return { encoding, totalSize, sampleText };
  } finally {
    await fh.close();
  }
}

export function detectFileEncodingSync(filePath, probeLimit = 65536) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const totalSize = Number(st.size || 0);
    if (totalSize <= 0) return { encoding: 'utf-8', totalSize: 0, sampleText: '' };
    const toRead = Math.min(totalSize, probeLimit);
    const buf = Buffer.allocUnsafe(toRead);
    let readTotal = 0;
    while (readTotal < toRead) {
      const bytesRead = fs.readSync(fd, buf, readTotal, toRead - readTotal, readTotal);
      if (bytesRead <= 0) break;
      readTotal += bytesRead;
    }
    const slice = buf.subarray(0, readTotal);
    const encoding = detectEncodingFromBuffer(slice, totalSize);
    const sampleText = decodeBufferWithEncoding(slice, encoding, { truncated: totalSize > readTotal });
    return { encoding, totalSize, sampleText };
  } finally {
    fs.closeSync(fd);
  }
}

export function decodeBufferWithEncoding(buf, encoding = 'utf-8', { stripBom = true, truncated = false } = {}) {
  if (!buf || buf.length === 0) return '';
  const enc = String(encoding || 'utf-8').toLowerCase();
  let work = buf;

  if (stripBom) {
    if ((enc === 'utf-8' || enc === 'utf-8-bom') && work.length >= 3 && work[0] === 0xef && work[1] === 0xbb && work[2] === 0xbf) {
      work = work.subarray(3);
    } else if (enc === 'utf-16le' && work.length >= 2 && work[0] === 0xff && work[1] === 0xfe) {
      work = work.subarray(2);
    } else if (enc === 'utf-16be' && work.length >= 2 && work[0] === 0xfe && work[1] === 0xff) {
      work = work.subarray(2);
    }
  }

  if (enc === 'utf-16le' || enc === 'utf-16be') {
    if (truncated && work.length % 2 === 1) work = work.subarray(0, work.length - 1);
    return new TextDecoder(enc, { fatal: false }).decode(work);
  }

  const decoderName = enc === 'utf-8-bom' ? 'utf-8' : (VALID_BOOK_ENCODINGS.has(enc) && enc !== 'auto' ? enc : 'utf-8');
  if (truncated && decoderName === 'utf-8') {
    work = trimIncompleteUtf8Tail(work);
  }
  return new TextDecoder(decoderName, { fatal: false }).decode(work);
}

/**
 * 仅对安全可打印字符数字实体做轻度还原（如 &#8231; ·、&#12288; 全角空格），跳过 < > & " ' 与控制字符防注入
 */
export function restoreSafeNumericEntities(text) {
  if (typeof text !== 'string' || !text.includes('&#')) return String(text || '');
  return text.replace(/&#(x[0-9a-fA-F]{1,6}|\d{1,7});/g, (raw, body) => {
    const cp = body.startsWith('x') || body.startsWith('X')
      ? parseInt(body.slice(1), 16)
      : parseInt(body, 10);
    if (!Number.isInteger(cp) || cp < 0x20 || cp === 0x7f || cp > 0x10ffff) return raw;
    // 保留敏感 HTML 符号本身（防止数字实体还原出新尖括号在后续被误当标签）
    if (cp === 0x3c || cp === 0x3e || cp === 0x26 || cp === 0x22 || cp === 0x27) return raw;
    if (cp >= 0xd800 && cp <= 0xdfff) return raw;
    try {
      return String.fromCodePoint(cp);
    } catch {
      return raw;
    }
  });
}

function estimateChineseBookWordCount(totalSize, encoding, sampleText) {
  if (totalSize <= 0) return 0;
  const nonSpaceChars = String(sampleText || '').replace(/\s+/g, '').length;
  const sampleBytes = Buffer.byteLength(sampleText || '', 'utf8');
  if (sampleBytes >= 1024 && nonSpaceChars > 0) {
    const factor = encoding === 'utf-16le' || encoding === 'utf-16be'
      ? 2
      : (encoding === 'gb18030' || encoding === 'big5' ? 2 : 2.8);
    // 依据首页实际空白比例温和估算
    return Math.max(1, Math.round((totalSize / factor) * 0.92));
  }
  if (encoding === 'utf-16le' || encoding === 'utf-16be') return Math.max(1, Math.round(totalSize / 2));
  if (encoding === 'gb18030' || encoding === 'big5') return Math.max(1, Math.round(totalSize / 2));
  return Math.max(1, Math.round(totalSize / 3));
}

// ============================================================================
// 127 MB 超大 TXT 流式 256 KB 字节偏移分章、切片读取与全书流式搜词
// ============================================================================

const DECORATIVE_LINE_RE = /^[\s=\-*_~—─≡·•.。…★☆]+$/;
const VOL_HEADING_RE = /^(?:卷[零一二两三四五六七八九十百千万0-9０-９①-⑳]+|第[零一二两三四五六七八九十百千万0-9０-９]+卷|[上中下全]卷|Volume\s*\d+|Vol\.?\s*\d+)(?:[\s：:·、.\-—]+.*)?$/i;
const MAIN_SPECIAL_HEADING_RE = /^(?:序章?|序言|前言|引子|楔子|开篇|尾声|终章|后记|番外[零一二三四五六七八九十0-9]*|外传[零一二三四五六七八九十0-9]*|完本感言|出版后记|(?:内容|文章)?简介|作品相关)(?:[\s：:·、.\-—]+.*)?$/;
const MAIN_SPECIAL_COMPACT_RE = /^(?:序章?|楔子|尾声|终章|后记|番外[零一二三四五六七八九十0-9]*|外传[零一二三四五六七八九十0-9]*)([^\s：:·、.\-—的了着过是在里中内上下前后完，。；！？].{0,26})$/;
const MAIN_CN_CHAPTER_RE = /^第\s*[零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟〇0-9]+\s*(?:章|节(?!课)|回(?![合来事去])|话|幕|部(?![分赛游])|篇(?!张)|集(?![合和]))(?:[\s：:·、.\-—]+.*)?$/;
const MAIN_CN_CHAPTER_COMPACT_RE = /^第\s*[零一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟〇0-9]+\s*(?:章|回(?![合来事去])|话|幕)(?:[【\[（(].{0,42}|([^\s：:·、.\-—的了着过是在里中内上下前后完].{0,34}))$/;
const MAIN_CN_CUSTOM_UNIT_RE = /^第\s*[零一二两三四五六七八九十百千万〇0-9]+\s*[萌袭](?:[\s：:·、.\-—]+.{0,40})?$/;
const OMIT_DI_CHAPTER_RE = /^(?:[零一二两三四五六七八九十百千万〇]+|\d{1,4})章(?:[\s：:·、.\-—【\[（(].{0,44})?$/;
const MAIN_EN_CHAPTER_RE = /^(?:Chapter|Section|Part|Episode|Prologue|Epilogue)\s+[0-9IVXLC]+(?:[\s：:.\-—]+.*)?$/i;
const ENGLISH_WORD_CODE_RE = /^[A-Z][A-Za-z]{1,15}\s+(?:0\d{1,3}|\d{3,4})(?:[\s：:.\-—]+.{0,38})?$/;
const LIGHT_NOVEL_MIX_RE = /^.{1,18}\s+(?:序章?|序|第[零一二两三四五六七八九十0-9]+[章节话回]|SS\s*第[一二三四五六七八九十0-9]+[章节话]).{0,40}$/;
const SERIAL_CODE_RE = /^(?:\d{3,4}(?:[·、.\-—:：\s]+.{0,40})?|OO?\d{1,3})$/;
const SERIAL_PUNCT_RE = /^\d{1,4}(?:[、.．:：]\s*\S.{0,36}|,[^\d\s，。；].{0,32})$/;
const PREFIX_COLON_NUM_RE = /^([^\s:：]{1,14})\s*[:：]\s*\d{1,4}[、.．]\s*\S.{0,36}$/;
const BRACKET_CHAPTER_RE = /^[【\[](?:第[零一二两三四五六七八九十百千万0-9]+[章节卷话回]|番外|序章?|内容简介).{0,36}[】\]]$/;
const STAR_CHAPTER_RE = /^[☆★✦✧]、?\s*\S.{0,36}$/;
const PURE_NUMERIC_LINE_RE = /^\d{1,3}$/;

function stripSymmetricalHeadingDecorators(line) {
  const m = line.match(/^([=\-*~─━★☆]{2,})\s*(.+?)\s*\1$/);
  return m && m[2] ? m[2].trim() : line;
}

export function matchTxtChapterHeading(rawLine) {
  let line = restoreSafeNumericEntities(String(rawLine || '')).trim();
  if (!line || line.length > 76) return null;
  if (DECORATIVE_LINE_RE.test(line)) return null;

  line = stripSymmetricalHeadingDecorators(line);
  if (!line || line.length > 68) return null;
  if (DECORATIVE_LINE_RE.test(line)) return null;

  if (VOL_HEADING_RE.test(line)) {
    return { title: line, level: 1 };
  }
  if (
    MAIN_SPECIAL_HEADING_RE.test(line) ||
    MAIN_CN_CHAPTER_RE.test(line) ||
    MAIN_CN_CUSTOM_UNIT_RE.test(line) ||
    OMIT_DI_CHAPTER_RE.test(line) ||
    MAIN_EN_CHAPTER_RE.test(line) ||
    ENGLISH_WORD_CODE_RE.test(line) ||
    LIGHT_NOVEL_MIX_RE.test(line) ||
    SERIAL_PUNCT_RE.test(line) ||
    BRACKET_CHAPTER_RE.test(line) ||
    STAR_CHAPTER_RE.test(line)
  ) {
    return { title: line, level: 2 };
  }

  // 无空格紧跟标题（如 `第1章李胜利` / `第92章【与我何干】`）：排除长句及逗号/句号正文误伤
  const mc = line.match(MAIN_CN_CHAPTER_COMPACT_RE);
  if (mc) {
    const tail = mc[1];
    if (!tail || (!/[。；]/.test(tail) && (!/[，,]/.test(tail) || tail.length <= 16))) {
      return { title: line, level: 2 };
    }
  }
  const ms = line.match(MAIN_SPECIAL_COMPACT_RE);
  if (ms && !/[。；，,]/.test(ms[1])) {
    return { title: line, level: 2 };
  }

  const pc = line.match(PREFIX_COLON_NUM_RE);
  if (pc && !/^(?:http|https|ps|作者|简介|非正文|备注|说明|群)$/i.test(pc[1])) {
    return { title: line, level: 2 };
  }

  if (SERIAL_CODE_RE.test(line)) {
    // 排除纯四位年份（如正文中单独成行的 1998、2024）误判为章节号
    if (/^\d{4}$/.test(line)) {
      const yr = Number(line);
      if (yr >= 1900 && yr <= 2100) return null;
    }
    return { title: line, level: 2 };
  }
  return null;
}

function areNumericCandidatesSequential(candidates) {
  if (!Array.isArray(candidates) || candidates.length < 2) return false;
  if (candidates[0].num > 10) return false;
  let stepOk = 0;
  for (let i = 1; i < candidates.length; i++) {
    const diff = candidates[i].num - candidates[i - 1].num;
    if (diff >= 1 && diff <= 5) stepOk++;
    else if (diff < 0) return false;
  }
  return stepOk >= Math.max(1, Math.floor((candidates.length - 1) * 0.7));
}

function getBomByteLength(buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if ((enc === 'utf-8' || enc === 'utf-8-bom') && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return 3;
  }
  if (enc === 'utf-16le' && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return 2;
  }
  if (enc === 'utf-16be' && buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return 2;
  }
  return 0;
}

export async function parseTxtTocStream(filePath, {
  encoding = 'auto',
  bookTitle = ''
} = {}) {
  let effectiveEncoding = String(encoding || 'auto').toLowerCase();
  if (!VALID_BOOK_ENCODINGS.has(effectiveEncoding)) effectiveEncoding = 'auto';

  const probe = await detectFileEncoding(filePath);
  const detectedEncoding = probe.encoding;
  if (effectiveEncoding === 'auto') {
    effectiveEncoding = detectedEncoding;
  }
  const totalBytes = probe.totalSize;

  if (totalBytes <= 0) {
    return {
      encoding: effectiveEncoding,
      detectedEncoding,
      totalBytes: 0,
      autoSegmented: false,
      chapters: [{
        index: 0,
        title: bookTitle || '正文',
        level: 2,
        startByte: 0,
        endByte: 0
      }]
    };
  }

  const fh = await fs.promises.open(filePath, 'r');
  try {
    const bomProbe = Buffer.allocUnsafe(Math.min(4, totalBytes));
    await fh.read(bomProbe, 0, bomProbe.length, 0);
    const contentStartByte = getBomByteLength(bomProbe, effectiveEncoding);

    const isUtf16 = effectiveEncoding === 'utf-16le' || effectiveEncoding === 'utf-16be';
    const isUtf16LE = effectiveEncoding === 'utf-16le';

    const chapters = [];
    const pureNumericCandidates = [];
    const fallbackBreaks = [];
    let nextFallbackTarget = contentStartByte + TXT_FALLBACK_SEGMENT_BYTES;

    const readBuf = Buffer.allocUnsafe(TXT_SCAN_CHUNK_BYTES);
    let filePos = contentStartByte;
    let carry = Buffer.alloc(0);
    let curLineStart = contentStartByte;
    let tooLong = false;
    let lineCollect = Buffer.alloc(0);

    const processLine = (lineBuf, lineStartByte) => {
      if (lineBuf && lineBuf.length > 0 && lineBuf.length <= TXT_MAX_HEADER_LINE_BYTES) {
        const text = decodeBufferWithEncoding(lineBuf, effectiveEncoding, { stripBom: false, truncated: false }).trim();
        if (text) {
          const hit = matchTxtChapterHeading(text);
          if (hit) {
            chapters.push({
              title: hit.title,
              level: hit.level,
              startByte: lineStartByte
            });
          } else if (PURE_NUMERIC_LINE_RE.test(text)) {
            const num = Number(text);
            if (num >= 1 && num <= 500) {
              pureNumericCandidates.push({
                title: text,
                level: 2,
                startByte: lineStartByte,
                num
              });
            }
          }
        }
      }
    };

    if (!isUtf16) {
      while (filePos < totalBytes) {
        const { bytesRead } = await fh.read(readBuf, 0, TXT_SCAN_CHUNK_BYTES, filePos);
        if (bytesRead <= 0) break;

        let lineSegStart = 0;
        for (let i = 0; i < bytesRead; i++) {
          if (readBuf[i] === 0x0a) {
            const endAbs = filePos + i + 1;
            if (!tooLong) {
              const part = readBuf.subarray(lineSegStart, i);
              const fullLine = lineCollect.length > 0 ? Buffer.concat([lineCollect, part]) : part;
              if (fullLine.length <= TXT_MAX_HEADER_LINE_BYTES) {
                processLine(fullLine, curLineStart);
              }
            }
            if (endAbs >= nextFallbackTarget && endAbs < totalBytes - 1024) {
              fallbackBreaks.push(endAbs);
              nextFallbackTarget = endAbs + TXT_FALLBACK_SEGMENT_BYTES;
            }
            curLineStart = endAbs;
            lineSegStart = i + 1;
            lineCollect = Buffer.alloc(0);
            tooLong = false;
          }
        }

        if (lineSegStart < bytesRead && !tooLong) {
          const tailLen = bytesRead - lineSegStart;
          if (lineCollect.length + tailLen > TXT_MAX_HEADER_LINE_BYTES) {
            tooLong = true;
            lineCollect = Buffer.alloc(0);
          } else {
            lineCollect = lineCollect.length > 0
              ? Buffer.concat([lineCollect, readBuf.subarray(lineSegStart, bytesRead)])
              : Buffer.from(readBuf.subarray(lineSegStart, bytesRead));
          }
        }

        filePos += bytesRead;
      }
      if (!tooLong && lineCollect.length > 0 && curLineStart < totalBytes) {
        processLine(lineCollect, curLineStart);
      }
    } else {
      // UTF-16LE / UTF-16BE：严格保持双字节偶数对齐扫描 0x0A 0x00 / 0x00 0x0A
      while (filePos < totalBytes) {
        const { bytesRead } = await fh.read(readBuf, 0, TXT_SCAN_CHUNK_BYTES, filePos);
        if (bytesRead <= 0) break;

        const blockStartAbs = filePos - carry.length;
        const work = carry.length > 0
          ? Buffer.concat([carry, readBuf.subarray(0, bytesRead)])
          : readBuf.subarray(0, bytesRead);
        const evenLen = work.length - (work.length % 2);
        carry = work.length > evenLen ? Buffer.from(work.subarray(evenLen)) : Buffer.alloc(0);

        let lineSegStart = 0;
        for (let i = 0; i < evenLen; i += 2) {
          const isNewline = isUtf16LE
            ? (work[i] === 0x0a && work[i + 1] === 0x00)
            : (work[i] === 0x00 && work[i + 1] === 0x0a);
          if (isNewline) {
            const endAbs = blockStartAbs + i + 2;
            if (!tooLong) {
              const part = work.subarray(lineSegStart, i);
              const fullLine = lineCollect.length > 0 ? Buffer.concat([lineCollect, part]) : part;
              if (fullLine.length <= TXT_MAX_HEADER_LINE_BYTES) {
                processLine(fullLine, curLineStart);
              }
            }
            if (endAbs >= nextFallbackTarget && endAbs < totalBytes - 1024) {
              fallbackBreaks.push(endAbs);
              nextFallbackTarget = endAbs + TXT_FALLBACK_SEGMENT_BYTES;
            }
            curLineStart = endAbs;
            lineSegStart = i + 2;
            lineCollect = Buffer.alloc(0);
            tooLong = false;
          }
        }

        if (lineSegStart < evenLen && !tooLong) {
          const tailLen = evenLen - lineSegStart;
          if (lineCollect.length + tailLen > TXT_MAX_HEADER_LINE_BYTES) {
            tooLong = true;
            lineCollect = Buffer.alloc(0);
          } else {
            lineCollect = lineCollect.length > 0
              ? Buffer.concat([lineCollect, work.subarray(lineSegStart, evenLen)])
              : Buffer.from(work.subarray(lineSegStart, evenLen));
          }
        }

        filePos += bytesRead;
      }
      if (!tooLong && lineCollect.length > 0 && curLineStart < totalBytes) {
        processLine(lineCollect, curLineStart);
      }
    }

    let finalRaw = [];
    for (const ch of chapters) {
      const prev = finalRaw[finalRaw.length - 1];
      if (
        prev &&
        ch.startByte - prev.startByte <= 128 &&
        ch.title.replace(/\s+/g, '') === prev.title.replace(/\s+/g, '')
      ) {
        continue; // 折叠紧邻重复标题行（如 ===第一章 穿了=== 后紧跟 第一章 穿了）
      }
      finalRaw.push(ch);
    }
    let autoSegmented = false;

    if (finalRaw.length < 2 && pureNumericCandidates.length >= 2 && areNumericCandidatesSequential(pureNumericCandidates)) {
      finalRaw = pureNumericCandidates.map(({ title, level, startByte }) => ({ title, level, startByte }));
    }

    if (finalRaw.length >= 1 && finalRaw[0].startByte > contentStartByte) {
      const prefaceLen = Math.min(8192, finalRaw[0].startByte - contentStartByte);
      if (prefaceLen > 32) {
        const preBuf = Buffer.allocUnsafe(prefaceLen);
        const { bytesRead } = await fh.read(preBuf, 0, prefaceLen, contentStartByte);
        const preText = decodeBufferWithEncoding(preBuf.subarray(0, bytesRead), effectiveEncoding, { stripBom: false, truncated: true })
          .replace(/[\s=\-*_~—─≡]+/g, '');
        if (Buffer.byteLength(preText, 'utf8') > 32) {
          finalRaw.unshift({
            title: '序 / 卷首简介',
            level: 2,
            startByte: contentStartByte
          });
        }
      }
    }

    if (finalRaw.length < 2) {
      const contentLen = totalBytes - contentStartByte;
      if (contentLen > TXT_FALLBACK_MIN_BYTES && fallbackBreaks.length >= 1) {
        autoSegmented = true;
        const pts = [contentStartByte, ...fallbackBreaks];
        finalRaw = pts.map((sb, i) => ({
          title: `第 ${i + 1} 段`,
          level: 2,
          startByte: sb
        }));
      } else {
        finalRaw = [{
          title: bookTitle || '正文',
          level: 2,
          startByte: contentStartByte
        }];
      }
    }

    const finalChapters = finalRaw.map((ch, idx) => ({
      index: idx,
      title: ch.title,
      level: ch.level,
      startByte: ch.startByte,
      endByte: idx + 1 < finalRaw.length ? finalRaw[idx + 1].startByte : totalBytes
    }));

    return {
      encoding: effectiveEncoding,
      detectedEncoding,
      totalBytes,
      autoSegmented,
      chapters: finalChapters
    };
  } finally {
    await fh.close();
  }
}

export async function getOrBuildTxtToc({
  portalRoot = '',
  book,
  realPath,
  encoding = 'auto',
  isMature = false
} = {}) {
  const st = await fs.promises.stat(realPath);
  const sizeBytes = Number(st.size || 0);
  const mtimeMs = Math.round(Number(st.mtimeMs || 0));
  const reqEnc = VALID_BOOK_ENCODINGS.has(String(encoding || 'auto').toLowerCase())
    ? String(encoding || 'auto').toLowerCase()
    : 'auto';

  const matureFlag = Boolean(isMature || book?.isMature);

  // 分级文学严禁落盘任何 TOC 文件，仅使用内存短 LRU（容量 8）
  if (matureFlag) {
    const cacheKey = `${book.id}::${reqEnc}`;
    const hit = matureTocLru.get(cacheKey);
    if (hit && hit.mtimeMs === mtimeMs && hit.sizeBytes === sizeBytes) {
      matureTocLru.delete(cacheKey);
      matureTocLru.set(cacheKey, hit);
      return hit;
    }
    const built = await parseTxtTocStream(realPath, {
      encoding: reqEnc,
      bookTitle: book?.title || ''
    });
    const record = {
      schemaVersion: BOOKS_INDEX_SCHEMA,
      bookId: book.id,
      mtimeMs,
      sizeBytes,
      ...built
    };
    if (matureTocLru.size >= MATURE_TOC_LRU_MAX) {
      const oldest = matureTocLru.keys().next().value;
      if (oldest !== undefined) matureTocLru.delete(oldest);
    }
    matureTocLru.set(cacheKey, record);
    return record;
  }

  const tocFile = portalRoot ? path.join(portalRoot, 'data', 'book-tocs', `${book.id}.json`) : '';
  if (tocFile && fs.existsSync(tocFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(tocFile, 'utf8'));
      const encMatch = reqEnc === 'auto'
        ? (cached.encoding === cached.detectedEncoding)
        : (cached.encoding === reqEnc);
      if (
        cached &&
        cached.schemaVersion === BOOKS_INDEX_SCHEMA &&
        cached.mtimeMs === mtimeMs &&
        cached.sizeBytes === sizeBytes &&
        encMatch &&
        Array.isArray(cached.chapters)
      ) {
        return cached;
      }
    } catch {}
  }

  const built = await parseTxtTocStream(realPath, {
    encoding: reqEnc,
    bookTitle: book?.title || ''
  });
  const record = {
    schemaVersion: BOOKS_INDEX_SCHEMA,
    bookId: book.id,
    mtimeMs,
    sizeBytes,
    ...built
  };

  if (tocFile) {
    try {
      fs.mkdirSync(path.dirname(tocFile), { recursive: true });
      writeFileAtomic(tocFile, JSON.stringify(record), 'utf8');
    } catch {}
  }
  return record;
}

function findSafeNewlineBoundary(buf, maxLen, encoding) {
  if (buf.length <= maxLen) return buf.length;
  const isUtf16 = encoding === 'utf-16le' || encoding === 'utf-16be';
  const isLE = encoding === 'utf-16le';
  const searchFloor = Math.max(0, maxLen - 8192);
  if (!isUtf16) {
    for (let i = maxLen - 1; i >= searchFloor; i--) {
      if (buf[i] === 0x0a) return i + 1;
    }
    return maxLen;
  }
  const evenEnd = maxLen - (maxLen % 2);
  for (let i = evenEnd - 2; i >= searchFloor; i -= 2) {
    const isNl = isLE ? (buf[i] === 0x0a && buf[i + 1] === 0x00) : (buf[i] === 0x00 && buf[i + 1] === 0x0a);
    if (isNl) return i + 2;
  }
  return evenEnd;
}

export async function readTxtChapterContent({
  realPath,
  toc,
  chapterIndex = 0,
  chunkIndex = 0
} = {}) {
  const chIdx = Number(chapterIndex);
  const chapters = toc?.chapters || [];
  if (!Number.isInteger(chIdx) || chIdx < 0 || chIdx >= chapters.length) {
    throw Object.assign(new Error('章节序号越界'), { statusCode: 404 });
  }
  const ch = chapters[chIdx];
  const enc = toc.encoding || 'utf-8';
  const rawSpan = Math.max(0, ch.endByte - ch.startByte);

  let readStart = ch.startByte;
  let readLen = rawSpan;
  let totalChunks = 1;
  let activeChunk = Math.max(0, Number(chunkIndex || 0));
  let truncatedLargeChapter = false;

  if (rawSpan > TXT_CHAPTER_CHUNK_BYTES) {
    totalChunks = Math.ceil(rawSpan / TXT_CHAPTER_CHUNK_BYTES);
    activeChunk = Math.min(activeChunk, totalChunks - 1);
    readStart = ch.startByte + activeChunk * TXT_CHAPTER_CHUNK_BYTES;
    if (enc === 'utf-16le' || enc === 'utf-16be') {
      readStart -= (readStart - ch.startByte) % 2;
    }
    readLen = Math.min(TXT_CHAPTER_CHUNK_BYTES, ch.endByte - readStart);
    truncatedLargeChapter = true;
  }

  let text = '';
  if (readLen > 0) {
    const fh = await fs.promises.open(realPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readLen);
      let got = 0;
      while (got < readLen) {
        const { bytesRead } = await fh.read(buf, got, readLen - got, readStart + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      const validSlice = truncatedLargeChapter && activeChunk < totalChunks - 1
        ? buf.subarray(0, findSafeNewlineBoundary(buf.subarray(0, got), got, enc))
        : buf.subarray(0, got);
      text = decodeBufferWithEncoding(validSlice, enc, { stripBom: readStart === 0, truncated: truncatedLargeChapter });
    } finally {
      await fh.close();
    }
  }

  text = restoreSafeNumericEntities(text).replace(/\r\n?/g, '\n');
  const paragraphs = text
    .split('\n')
    .map((p) => p.replace(/^[\u3000\s]+/, '').replace(/\s+$/, ''))
    .filter(Boolean);

  return {
    format: 'txt',
    encoding: enc,
    chapterIndex: chIdx,
    title: ch.title,
    level: ch.level,
    totalChapters: chapters.length,
    contentText: paragraphs.join('\n'),
    paragraphs,
    wordCount: paragraphs.join('').length,
    totalChunks,
    chunkIndex: activeChunk,
    truncatedLargeChapter
  };
}

export async function searchTxtBookStream({
  realPath,
  toc,
  query,
  maxMatches = DEFAULT_LITERATURE_CONFIG.maxSearchMatches
} = {}) {
  const q = String(query || '').trim();
  if (!q || q.length > 128) {
    throw Object.assign(new Error('搜索关键词不能为空且不得超过 128 字符'), { statusCode: 400 });
  }
  const needleLower = q.toLowerCase();
  const limit = Math.max(1, Math.min(500, Number(maxMatches || DEFAULT_LITERATURE_CONFIG.maxSearchMatches)));
  const chapters = toc?.chapters || [];
  const enc = toc.encoding || 'utf-8';

  const matches = [];
  let truncated = false;
  const fh = await fs.promises.open(realPath, 'r');
  try {
    for (const ch of chapters) {
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      const chLen = Math.max(0, ch.endByte - ch.startByte);
      if (chLen <= 0) continue;

      let pos = ch.startByte;
      let totalInChapter = 0;
      let paraIdx = 0;
      let leftover = '';

      while (pos < ch.endByte) {
        const toRead = Math.min(TXT_CHAPTER_CHUNK_BYTES, ch.endByte - pos);
        const buf = Buffer.allocUnsafe(toRead);
        let got = 0;
        while (got < toRead) {
          const { bytesRead } = await fh.read(buf, got, toRead - got, pos + got);
          if (bytesRead <= 0) break;
          got += bytesRead;
        }
        if (got <= 0) break;

        let sliceLen = got;
        if (pos + got < ch.endByte) {
          sliceLen = findSafeNewlineBoundary(buf.subarray(0, got), got, enc);
          if (sliceLen <= 0) sliceLen = got;
        }

        const chunkStr = restoreSafeNumericEntities(
          decodeBufferWithEncoding(buf.subarray(0, sliceLen), enc, {
            stripBom: pos === 0,
            truncated: pos + sliceLen < ch.endByte
          })
        ).replace(/\r\n?/g, '\n');

        const combined = leftover + chunkStr;
        const lines = combined.split('\n');
        leftover = (pos + sliceLen < ch.endByte) ? (lines.pop() || '') : '';

        for (const rawLine of lines) {
          const para = rawLine.trim();
          if (!para) continue;
          const lowerPara = para.toLowerCase();
          let searchFrom = 0;
          while (true) {
            const hitIdx = lowerPara.indexOf(needleLower, searchFrom);
            if (hitIdx < 0) break;
            totalInChapter++;
            if (matches.length < limit) {
              const ctxStart = Math.max(0, hitIdx - 28);
              const ctxEnd = Math.min(para.length, hitIdx + q.length + 44);
              const prefix = ctxStart > 0 ? '…' : '';
              const suffix = ctxEnd < para.length ? '…' : '';
              matches.push({
                chapterIndex: ch.index,
                chapterTitle: ch.title,
                paraIndex: paraIdx,
                matchStartInPara: hitIdx,
                matchLength: q.length,
                snippet: `${prefix}${para.slice(ctxStart, ctxEnd)}${suffix}`,
                totalInChapter: 0
              });
            } else {
              truncated = true;
            }
            searchFrom = hitIdx + Math.max(1, q.length);
          }
          paraIdx++;
        }
        pos += sliceLen;
        if (matches.length >= limit && truncated) break;
      }

      if (leftover && !truncated) {
        const para = leftover.trim();
        if (para) {
          const lowerPara = para.toLowerCase();
          let searchFrom = 0;
          while (true) {
            const hitIdx = lowerPara.indexOf(needleLower, searchFrom);
            if (hitIdx < 0) break;
            totalInChapter++;
            if (matches.length < limit) {
              const ctxStart = Math.max(0, hitIdx - 28);
              const ctxEnd = Math.min(para.length, hitIdx + q.length + 44);
              matches.push({
                chapterIndex: ch.index,
                chapterTitle: ch.title,
                paraIndex: paraIdx,
                matchStartInPara: hitIdx,
                matchLength: q.length,
                snippet: `${ctxStart > 0 ? '…' : ''}${para.slice(ctxStart, ctxEnd)}${ctxEnd < para.length ? '…' : ''}`,
                totalInChapter: 0
              });
            } else {
              truncated = true;
            }
            searchFrom = hitIdx + Math.max(1, q.length);
          }
        }
      }

      for (let i = matches.length - 1; i >= 0 && matches[i].chapterIndex === ch.index; i--) {
        matches[i].totalInChapter = totalInChapter;
      }
      if (truncated) break;
    }
  } finally {
    await fh.close();
  }

  return {
    query: q,
    totalMatches: matches.length,
    truncated,
    matches
  };
}

// ============================================================================
// EPUB 零依赖解析器 + XHTML/CSS 严格 XSS 净化引擎
// ============================================================================

const XML_NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®'
});

export function decodeXmlEntities(str) {
  if (typeof str !== 'string' || !str.includes('&')) return String(str || '');
  return str.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,10});/g, (raw, body) => {
    if (body[0] === '#') {
      const cp = (body[1] === 'x' || body[1] === 'X')
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return raw;
      try { return String.fromCodePoint(cp); } catch { return raw; }
    }
    return XML_NAMED_ENTITIES[body.toLowerCase()] ?? raw;
  });
}

function escapeHtmlText(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(str) {
  return escapeHtmlText(str)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseXmlAttrs(attrText) {
  const attrs = Object.create(null);
  if (!attrText) return attrs;
  const re = /([a-zA-Z_:][\w:.\-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

function resolveEpubRelativeTarget(baseEntryPath, rawHref) {
  const s = String(rawHref || '').trim();
  if (!s) return null;
  const hashIdx = s.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? s.slice(0, hashIdx) : s;
  const fragment = hashIdx >= 0 ? s.slice(hashIdx + 1).trim() : '';

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(rawPathPart) || rawPathPart.startsWith('//')) {
    return { external: true, rawHref: s, fragment };
  }

  let decodedPath = rawPathPart;
  try {
    decodedPath = decodeURIComponent(rawPathPart);
  } catch {}
  decodedPath = decodedPath.split('?')[0];

  if (!decodedPath) {
    return { external: false, entryPath: baseEntryPath, fragment };
  }

  const baseDir = baseEntryPath && baseEntryPath.includes('/')
    ? path.posix.dirname(baseEntryPath)
    : '';
  const joined = decodedPath.startsWith('/')
    ? decodedPath.slice(1)
    : (baseDir ? path.posix.normalize(`${baseDir}/${decodedPath}`) : path.posix.normalize(decodedPath));

  const safe = sanitizeZipEntryName(joined);
  if (!safe) return null;
  return { external: false, entryPath: safe.name, fragment };
}

function stripXmlCommentsAndPi(xml) {
  return String(xml || '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

function extractXmlTagInnerText(xml, tagRegexStr) {
  const re = new RegExp(`<${tagRegexStr}\\b[^>]*>([\\s\\S]*?)</${tagRegexStr}>`, 'i');
  const m = xml.match(re);
  if (!m) return '';
  return decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim();
}

export function parseNcxNavMap(ncxXml, ncxPath) {
  const clean = stripXmlCommentsAndPi(ncxXml);
  const mapMatch = clean.match(/<(?:[a-z0-9_-]+:)?navMap\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?navMap>/i);
  if (!mapMatch) return [];
  const body = mapMatch[1];
  const tokenRe = /<(\/?)(?:[a-z0-9_-]+:)?navPoint\b[^>]*>|<(?:[a-z0-9_-]+:)?navLabel\b[^>]*>[\s\S]*?<(?:[a-z0-9_-]+:)?text\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?text>[\s\S]*?<\/(?:[a-z0-9_-]+:)?navLabel>|<(?:[a-z0-9_-]+:)?content\b([^>]*?)\/?>/gi;
  const stack = [];
  const flatItems = [];
  let m;
  while ((m = tokenRe.exec(body)) !== null) {
    if (m[1] === '' && m[2] === undefined && m[3] === undefined) {
      // <navPoint>（起始标签捕获组 m[1] 为空串 ''）
      const node = {
        title: '',
        src: '',
        level: Math.min(3, stack.length + 1),
        children: []
      };
      stack.push(node);
      flatItems.push(node);
    } else if (m[1] === '/') {
      stack.pop();
    } else if (m[2] !== undefined) {
      const top = stack[stack.length - 1];
      if (top && !top.title) {
        top.title = decodeXmlEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      }
    } else if (m[3] !== undefined) {
      const top = stack[stack.length - 1];
      if (top && !top.src) {
        const attrs = parseXmlAttrs(m[3]);
        if (attrs.src) top.src = attrs.src;
      }
    }
  }
  return flatItems
    .filter((item) => item.title || item.src)
    .map((item) => ({
      title: item.title || '章节',
      level: item.level,
      resolved: resolveEpubRelativeTarget(ncxPath, item.src)
    }));
}

function parseNavXhtmlToc(navXhtml, navPath) {
  const clean = stripXmlCommentsAndPi(navXhtml);
  // 匹配 <nav ... epub:type="toc"> 或第一个包含 <ol> 的 <nav>
  const navRe = /<nav\b([^>]*)>([\s\S]*?)<\/nav>/gi;
  let tocHtml = '';
  let m;
  while ((m = navRe.exec(clean)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const epubType = String(attrs['epub:type'] || attrs.type || '').toLowerCase();
    if (epubType.split(/\s+/).includes('toc')) {
      tocHtml = m[2];
      break;
    }
    if (!tocHtml) tocHtml = m[2];
  }
  if (!tocHtml) return [];

  const tokenRe = /<(\/?)(ol|li|a)\b([^>]*)>/gi;
  let depth = 0;
  let activeLink = null;
  let lastPos = 0;
  const items = [];
  let tm;
  while ((tm = tokenRe.exec(tocHtml)) !== null) {
    if (activeLink && tm.index > lastPos) {
      activeLink.textBuf += tocHtml.slice(lastPos, tm.index);
    }
    const isClose = tm[1] === '/';
    const tag = tm[2].toLowerCase();
    const attrs = !isClose ? parseXmlAttrs(tm[3]) : {};
    if (tag === 'ol') {
      depth = isClose ? Math.max(0, depth - 1) : depth + 1;
    } else if (tag === 'a') {
      if (!isClose) {
        activeLink = { href: attrs.href || '', textBuf: '', level: Math.max(1, Math.min(3, depth)) };
      } else if (activeLink) {
        const title = decodeXmlEntities(activeLink.textBuf.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
        if (title || activeLink.href) {
          items.push({
            title: title || '章节',
            level: activeLink.level,
            resolved: resolveEpubRelativeTarget(navPath, activeLink.href)
          });
        }
        activeLink = null;
      }
    }
    lastPos = tokenRe.lastIndex;
  }
  return items;
}

export async function parseEpubPackage(epubPath, { maxAssetBytes = DEFAULT_LITERATURE_CONFIG.epubMaxAssetBytes } = {}) {
  const tocInfo = await listZipEntries(epubPath, { sortByPath: false });
  const entryMap = new Map();
  const entryLowerMap = new Map();
  for (const e of tocInfo.entries) {
    entryMap.set(e.name, e);
    entryLowerMap.set(e.name.toLowerCase(), e);
  }
  const findEntry = (name) => entryMap.get(name) || entryLowerMap.get(String(name || '').toLowerCase()) || null;

  // 1. 定位 OPF
  let opfPath = '';
  const containerEntry = findEntry('META-INF/container.xml');
  if (containerEntry) {
    const cBuf = await readZipEntryBuffer(epubPath, containerEntry.name, { maxUncompressedBytes: 2 * 1024 * 1024 });
    const cXml = stripXmlCommentsAndPi(cBuf.buffer.toString('utf8'));
    const rfMatch = cXml.match(/<rootfile\b([^>]*)\/?>/i);
    if (rfMatch) {
      const attrs = parseXmlAttrs(rfMatch[1]);
      if (attrs['full-path']) {
        const safe = sanitizeZipEntryName(attrs['full-path']);
        if (safe) opfPath = safe.name;
      }
    }
  }
  if (!opfPath || !findEntry(opfPath)) {
    const firstOpf = tocInfo.entries.find((e) => e.ext === '.opf');
    if (!firstOpf) {
      throw Object.assign(new Error('EPUB 缺少有效的 OPF 包清单'), { statusCode: 422 });
    }
    opfPath = firstOpf.name;
  }

  const opfBuf = await readZipEntryBuffer(epubPath, opfPath, { maxUncompressedBytes: Math.min(maxAssetBytes, 8 * 1024 * 1024) });
  const opfXml = stripXmlCommentsAndPi(opfBuf.buffer.toString('utf8'));

  // 2. 解析 metadata
  const metaSection = (opfXml.match(/<metadata\b[^>]*>([\s\S]*?)<\/metadata>/i) || [])[1] || '';
  const title = extractXmlTagInnerText(metaSection, '(?:[\\w-]+:)?title');
  const creator = extractXmlTagInnerText(metaSection, '(?:[\\w-]+:)?creator');
  const language = extractXmlTagInnerText(metaSection, '(?:[\\w-]+:)?language');
  const description = extractXmlTagInnerText(metaSection, '(?:[\\w-]+:)?description');
  const publisher = extractXmlTagInnerText(metaSection, '(?:[\\w-]+:)?publisher');

  let coverMetaId = '';
  const metaTagRe = /<meta\b([^>]*?)(?:\/>|>([\s\S]*?)<\/meta>)/gi;
  let mm;
  while ((mm = metaTagRe.exec(metaSection)) !== null) {
    const attrs = parseXmlAttrs(mm[1]);
    if (String(attrs.name || '').toLowerCase() === 'cover' && attrs.content) {
      coverMetaId = attrs.content.trim();
      break;
    }
  }

  // 3. 解析 manifest
  const manifestSection = (opfXml.match(/<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i) || [])[1] || '';
  const manifestById = new Map();
  const manifestByPath = new Map();
  const itemRe = /<item\b([^>]*?)\/?>/gi;
  let im;
  while ((im = itemRe.exec(manifestSection)) !== null) {
    const attrs = parseXmlAttrs(im[1]);
    if (!attrs.id || !attrs.href) continue;
    const resTarget = resolveEpubRelativeTarget(opfPath, attrs.href);
    if (!resTarget || resTarget.external) continue;
    const zipEnt = findEntry(resTarget.entryPath);
    const actualEntryPath = zipEnt ? zipEnt.name : resTarget.entryPath;
    const item = {
      id: attrs.id,
      href: attrs.href,
      entryPath: actualEntryPath,
      mediaType: String(attrs['media-type'] || '').toLowerCase(),
      properties: String(attrs.properties || '').toLowerCase().split(/\s+/).filter(Boolean)
    };
    manifestById.set(item.id, item);
    manifestByPath.set(actualEntryPath.toLowerCase(), item);
  }

  // 4. 解析 spine
  const spineMatch = opfXml.match(/<spine\b([^>]*)>([\s\S]*?)<\/spine>/i);
  const spineAttrs = spineMatch ? parseXmlAttrs(spineMatch[1]) : {};
  const spineSection = spineMatch ? spineMatch[2] : '';
  const spineItems = [];
  const spinePathToIndex = new Map();
  const itemrefRe = /<itemref\b([^>]*?)\/?>/gi;
  let sm;
  while ((sm = itemrefRe.exec(spineSection)) !== null) {
    const attrs = parseXmlAttrs(sm[1]);
    if (!attrs.idref) continue;
    const man = manifestById.get(attrs.idref);
    if (!man || !findEntry(man.entryPath)) continue;
    const idx = spineItems.length;
    spineItems.push({
      spineIndex: idx,
      idref: attrs.idref,
      entryPath: man.entryPath,
      mediaType: man.mediaType,
      linear: attrs.linear !== 'no'
    });
    if (!spinePathToIndex.has(man.entryPath.toLowerCase())) {
      spinePathToIndex.set(man.entryPath.toLowerCase(), idx);
    }
  }

  // 5. 定位封面（meta[cover] -> properties~="cover-image" -> id/href 含 cover 图片 -> guide[cover]）
  let coverEntry = null;
  const isImageManifest = (item) => {
    if (!item) return false;
    const ext = path.posix.extname(item.entryPath).toLowerCase();
    return Boolean(EPUB_IMAGE_MIME_MAP[ext] && ext !== '.svg') || /^image\/(jpeg|jpg|png|webp|gif|bmp)/i.test(item.mediaType);
  };
  if (coverMetaId && manifestById.has(coverMetaId)) {
    const cand = manifestById.get(coverMetaId);
    if (isImageManifest(cand) && findEntry(cand.entryPath)) coverEntry = findEntry(cand.entryPath);
  }
  if (!coverEntry) {
    for (const item of manifestById.values()) {
      if (item.properties.includes('cover-image') && isImageManifest(item)) {
        const ze = findEntry(item.entryPath);
        if (ze) { coverEntry = ze; break; }
      }
    }
  }
  if (!coverEntry) {
    for (const item of manifestById.values()) {
      if (isImageManifest(item) && (/cover/i.test(item.id) || /cover/i.test(item.entryPath))) {
        const ze = findEntry(item.entryPath);
        if (ze) { coverEntry = ze; break; }
      }
    }
  }
  if (!coverEntry) {
    const guideRefRe = /<reference\b([^>]*?)\/?>/gi;
    let gm;
    while ((gm = guideRefRe.exec(opfXml)) !== null) {
      const attrs = parseXmlAttrs(gm[1]);
      if (String(attrs.type || '').toLowerCase() === 'cover' && attrs.href) {
        const res = resolveEpubRelativeTarget(opfPath, attrs.href);
        if (res && !res.external) {
          const ze = findEntry(res.entryPath);
          if (ze && EPUB_IMAGE_MIME_MAP[ze.ext] && ze.ext !== '.svg') {
            coverEntry = ze;
            break;
          }
        }
      }
    }
  }

  // 6. 解析 TOC（EPUB 3 nav.xhtml > EPUB 2 toc.ncx > spine 兜底）
  let rawTocItems = [];
  const navManifest = Array.from(manifestById.values()).find((it) => it.properties.includes('nav'));
  if (navManifest && findEntry(navManifest.entryPath)) {
    const navBuf = await readZipEntryBuffer(epubPath, findEntry(navManifest.entryPath).name, { maxUncompressedBytes: 4 * 1024 * 1024 });
    rawTocItems = parseNavXhtmlToc(navBuf.buffer.toString('utf8'), navManifest.entryPath);
  }
  if (rawTocItems.length === 0) {
    const ncxId = spineAttrs.toc || '';
    const ncxItem = (ncxId && manifestById.get(ncxId))
      || Array.from(manifestById.values()).find((it) => it.mediaType === 'application/x-dtbncx+xml' || it.entryPath.toLowerCase().endsWith('.ncx'))
      || null;
    const ncxZipEntry = ncxItem ? findEntry(ncxItem.entryPath) : tocInfo.entries.find((e) => e.ext === '.ncx');
    if (ncxZipEntry) {
      const ncxBuf = await readZipEntryBuffer(epubPath, ncxZipEntry.name, { maxUncompressedBytes: 4 * 1024 * 1024 });
      rawTocItems = parseNcxNavMap(ncxBuf.buffer.toString('utf8'), ncxZipEntry.name);
    }
  }

  const navTree = [];
  const firstTitleBySpine = new Map();
  for (const item of rawTocItems) {
    if (!item.resolved || item.resolved.external) continue;
    const sIdx = spinePathToIndex.get(item.resolved.entryPath.toLowerCase());
    if (sIdx === undefined) continue;
    if (!firstTitleBySpine.has(sIdx)) {
      firstTitleBySpine.set(sIdx, { title: item.title, level: item.level });
    }
    navTree.push({
      index: navTree.length,
      title: item.title,
      level: item.level,
      spineIndex: sIdx,
      entryPath: spineItems[sIdx].entryPath,
      fragment: item.resolved.fragment || ''
    });
  }

  const chapters = spineItems.map((sp, i) => {
    const hit = firstTitleBySpine.get(i);
    const fallbackTitle = path.posix.basename(sp.entryPath, path.posix.extname(sp.entryPath)) || `第 ${i + 1} 节`;
    return {
      index: i,
      spineIndex: i,
      title: hit ? hit.title : (i === 0 && /cover/i.test(sp.entryPath) ? '封面' : fallbackTitle),
      level: hit ? hit.level : 2,
      entryPath: sp.entryPath
    };
  });

  if (navTree.length === 0) {
    for (const ch of chapters) {
      navTree.push({
        index: navTree.length,
        title: ch.title,
        level: ch.level,
        spineIndex: ch.spineIndex,
        entryPath: ch.entryPath,
        fragment: ''
      });
    }
  }

  return {
    metadata: {
      title,
      creator,
      language,
      description,
      publisher
    },
    opfPath,
    coverEntry,
    manifestByPath,
    spineItems,
    spinePathToIndex,
    chapters,
    navTree
  };
}

// ---------- CSS & XHTML 严格 XSS 净化引擎 ----------

function decodeCssEscapes(cssText) {
  return String(cssText || '').replace(/\\([0-9a-fA-F]{1,6})\s?|\\([^\n\r])/g, (m, hex, ch) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      if (cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        try { return String.fromCodePoint(cp); } catch { return ''; }
      }
      return '';
    }
    return ch || '';
  });
}

function sanitizeCssUrlValue(rawUrl, { bookId = '', entryPath = '' } = {}) {
  let clean = decodeXmlEntities(String(rawUrl || '')).trim().replace(/^["']|["']$/g, '').trim();
  const decoded = decodeCssEscapes(clean).replace(/[\x00-\x20]/g, '');
  if (!decoded) return null;

  const lower = decoded.toLowerCase();
  if (lower.startsWith('data:')) {
    if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(decoded)) {
      return decoded;
    }
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded) || decoded.startsWith('//')) {
    return null;
  }
  const resolved = resolveEpubRelativeTarget(entryPath, decoded);
  if (!resolved || resolved.external) return null;
  const ext = path.posix.extname(resolved.entryPath).toLowerCase();
  // CSS 内仅允许安全位图或字体（绝不允许 .svg/.html/.js）
  if (
    ext === '.jpg' || ext === '.jpeg' || ext === '.jfif' || ext === '.png' ||
    ext === '.webp' || ext === '.gif' || ext === '.bmp' || ext === '.avif' ||
    FONT_EXTS.has(ext)
  ) {
    return `/api/books/epub/asset?id=${encodeURIComponent(bookId)}&entry=${encodeURIComponent(resolved.entryPath)}`;
  }
  return null;
}

function sanitizeCssDeclarations(declsStr, ctx) {
  const parts = String(declsStr || '').split(';');
  const safeParts = [];
  for (const rawDecl of parts) {
    const colonIdx = rawDecl.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = rawDecl.slice(0, colonIdx).trim().toLowerCase();
    let val = rawDecl.slice(colonIdx + 1).trim();
    if (!prop || !val || !/^[a-z\-]+$/i.test(prop)) continue;

    // 拦截 CSS 行为属性与脚本注入向量
    if (prop === 'behavior' || prop === '-moz-binding' || prop === 'pointer-events') continue;
    const normVal = decodeCssEscapes(val).replace(/[\x00-\x1f]/g, '');
    if (/(?:expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding)/i.test(normVal)) continue;

    // 检查 url(...)
    let blockedUrl = false;
    val = val.replace(/url\s*\(\s*([^)]*?)\s*\)/gi, (_, inner) => {
      const safeUrl = sanitizeCssUrlValue(inner, ctx);
      if (!safeUrl) {
        blockedUrl = true;
        return '';
      }
      return `url("${safeUrl}")`;
    });
    if (blockedUrl && (prop === 'src' || !val.replace(/,/g, '').trim())) continue;
    if (blockedUrl && prop.includes('background')) continue;

    if (prop === 'position' && /^(?:fixed|sticky)\b/i.test(normVal)) {
      val = 'static';
    } else if (prop === 'z-index') {
      const zi = parseInt(normVal, 10);
      if (!Number.isFinite(zi) || zi > 10) val = '10';
    }

    safeParts.push(`${prop}: ${val}`);
  }
  return safeParts.join('; ');
}

export function sanitizeInlineStyle(rawStyle, ctx = {}) {
  const noComments = String(rawStyle || '').replace(/\/\*[\s\S]*?\*\//g, '');
  return sanitizeCssDeclarations(noComments, ctx);
}

export function sanitizeEpubCss(rawCss, ctx = {}) {
  let css = String(rawCss || '').replace(/\/\*[\s\S]*?\*\//g, '');
  // 剥除 @import / @charset / @namespace
  css = css.replace(/@(?:import|charset|namespace)\b[^;]*(?:;|$)/gi, '');

  const outRules = [];
  // 简单安全状态机扫描块级规则与 @media/@font-face
  let i = 0;
  const len = css.length;
  while (i < len) {
    const openIdx = css.indexOf('{', i);
    if (openIdx < 0) break;
    const prelude = css.slice(i, openIdx).trim();

    // 匹配成对括号（支持一层 @media 嵌套）
    let depth = 1;
    let j = openIdx + 1;
    while (j < len && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const body = css.slice(openIdx + 1, j - 1);
    i = j;

    if (!prelude) continue;
    if (/^@(?:font-face|page)\b/i.test(prelude)) {
      const safeDecls = sanitizeCssDeclarations(body, ctx);
      if (safeDecls && (!/^@font-face/i.test(prelude) || /src\s*:/i.test(safeDecls))) {
        outRules.push(`${prelude} { ${safeDecls} }`);
      }
    } else if (/^@media\b/i.test(prelude)) {
      const inner = sanitizeEpubCss(body, ctx);
      if (inner.trim()) {
        outRules.push(`${prelude} { ${inner} }`);
      }
    } else if (prelude.startsWith('@')) {
      continue;
    } else {
      const safeDecls = sanitizeCssDeclarations(body, ctx);
      if (!safeDecls) continue;
      const scopedSelectors = prelude
        .split(',')
        .map((sel) => {
          const s = sel.trim().replace(/[\x00-\x1f<>]/g, '');
          if (!s) return '';
          if (/^(?:html|body|:root)(?=[\s.:#\[,>~+]|$)/i.test(s)) {
            return `.bk-epub-scope ${s.replace(/^(?:html|body|:root)/i, '.bk-epub-body')}`;
          }
          return `.bk-epub-scope ${s}`;
        })
        .filter(Boolean);
      if (scopedSelectors.length > 0) {
        outRules.push(`${scopedSelectors.join(', ')} { ${safeDecls} }`);
      }
    }
  }
  return outRules.join('\n');
}

export function sanitizeEpubSvgAsset(rawSvg) {
  let svg = String(rawSvg || '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  // 移除高危节点整棵子树
  for (const dangerous of ['script', 'foreignobject', 'iframe', 'frame', 'object', 'embed', 'animate', 'animatetransform', 'animatemotion', 'set', 'handler', 'listener']) {
    const re = new RegExp(`<\\s*(?:[\\w-]+:)?${dangerous}\\b[^>]*>[\\s\\S]*?<\\/\\s*(?:[\\w-]+:)?${dangerous}\\s*>|<\\s*(?:[\\w-]+:)?${dangerous}\\b[^>]*\\/\\s*>`, 'gi');
    svg = svg.replace(re, '');
  }
  // 剥除所有事件属性与 javascript:/vbscript:/data:text 链接
  svg = svg
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (m, attr, q1, q2) => {
      const val = decodeXmlEntities(q1 !== undefined ? q1 : q2).replace(/[\x00-\x20]/g, '').toLowerCase();
      if (val.startsWith('javascript:') || val.startsWith('vbscript:') || val.startsWith('data:text') || val.startsWith('http:') || val.startsWith('https:')) {
        return '';
      }
      return m;
    });
  return svg;
}

const XHTML_VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr']);
const XHTML_RAW_BLACKLIST_TAGS = new Set(['script', 'style', 'noscript', 'iframe', 'textarea', 'title', 'xmp']);
const XHTML_TREE_BLACKLIST_TAGS = new Set([
  'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button',
  'select', 'option', 'textarea', 'base', 'meta', 'link', 'template', 'audio',
  'video', 'canvas', 'math', 'foreignobject', 'animate', 'animatetransform',
  'animatemotion', 'set', 'use', 'handler', 'listener', 'head'
]);
const XHTML_ALLOWED_TAGS = new Set([
  'div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'hr', 'br',
  'section', 'article', 'header', 'footer', 'aside', 'main', 'figure', 'figcaption',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'span', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'sub', 'sup', 'small', 'mark',
  'ruby', 'rt', 'rp', 'cite', 'q', 'abbr', 'time', 'wbr', 'a', 'img', 'svg', 'image'
]);
const XHTML_SAFE_GLOBAL_ATTRS = new Set(['class', 'title', 'alt', 'colspan', 'rowspan', 'dir', 'lang', 'xml:lang']);

function isUnsafeUriAfterNormalize(rawUri) {
  const decoded = decodeXmlEntities(String(rawUri || '')).replace(/[\x00-\x20]/g, '').toLowerCase();
  if (!decoded) return false;
  if (decoded.startsWith('javascript:') || decoded.startsWith('vbscript:') || decoded.startsWith('file:')) return true;
  if (decoded.startsWith('data:')) {
    return !/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(decoded);
  }
  return false;
}

function findTagCloseIndex(src, startIdx) {
  let quote = '';
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function* iterateHtmlTags(src) {
  const len = src.length;
  let pos = 0;
  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt < 0) break;
    const afterLt = src.slice(lt + 1);
    const nameMatch = afterLt.match(/^(\/?)([a-zA-Z][a-zA-Z0-9:_-]*)(?=[\s\/>]|$)/);
    if (!nameMatch) {
      pos = lt + 1;
      continue;
    }
    const afterNameStart = lt + 1 + nameMatch[0].length;
    const gt = findTagCloseIndex(src, afterNameStart);
    if (gt < 0) break;

    let rawAttrs = src.slice(afterNameStart, gt);
    let isSelfClose = false;
    // 判断引号外最后一个非空白字符是否为 '/'
    let trimEnd = rawAttrs.length - 1;
    while (trimEnd >= 0 && /\s/.test(rawAttrs[trimEnd])) trimEnd--;
    if (trimEnd >= 0 && rawAttrs[trimEnd] === '/') {
      isSelfClose = true;
      rawAttrs = rawAttrs.slice(0, trimEnd);
    }

    yield {
      start: lt,
      end: gt + 1,
      raw: src.slice(lt, gt + 1),
      isClose: nameMatch[1] === '/',
      rawTag: nameMatch[2].toLowerCase(),
      attrStr: rawAttrs,
      isSelfClose
    };
    pos = gt + 1;
  }
}

export function sanitizeEpubXhtml(rawXhtml, {
  bookId = '',
  entryPath = '',
  spinePathToIndex = new Map()
} = {}) {
  const cleanSrc = stripXmlCommentsAndPi(rawXhtml);
  const inlineStyles = [];
  const linkedCssPaths = [];
  let pageTitle = '';

  const outHtml = [];
  const plainChunks = [];

  let cursor = 0;
  let treeSkipDepth = 0;
  let treeSkipTag = '';
  let rawSkipEndTag = '';
  let rawCollectBuf = '';

  for (const tok of iterateHtmlTags(cleanSrc)) {
    const textChunk = cleanSrc.slice(cursor, tok.start);
    cursor = tok.end;

    const isClose = tok.isClose;
    const rawTag = tok.rawTag;
    const localName = rawTag.includes(':') ? rawTag.split(':').pop() : rawTag;
    const attrStr = tok.attrStr;
    const isSelfClose = tok.isSelfClose;

    if (rawSkipEndTag) {
      if (isClose && localName === rawSkipEndTag) {
        rawCollectBuf += textChunk;
        if (rawSkipEndTag === 'style') {
          inlineStyles.push(sanitizeEpubCss(rawCollectBuf, { bookId, entryPath }));
        } else if (rawSkipEndTag === 'title' && !pageTitle) {
          pageTitle = decodeXmlEntities(rawCollectBuf).replace(/\s+/g, ' ').trim();
        }
        rawSkipEndTag = '';
        rawCollectBuf = '';
      } else {
        rawCollectBuf += textChunk + tok.raw;
      }
      continue;
    }

    if (treeSkipDepth > 0) {
      // 在 head 中遇到 <link rel="stylesheet" href="..."> 时提取同包 CSS 路径
      if (treeSkipTag === 'head' && !isClose && localName === 'link') {
        const lAttrs = parseXmlAttrs(attrStr);
        if (String(lAttrs.rel || '').toLowerCase().split(/\s+/).includes('stylesheet') && lAttrs.href) {
          const resCss = resolveEpubRelativeTarget(entryPath, lAttrs.href);
          if (resCss && !resCss.external && resCss.entryPath.toLowerCase().endsWith('.css')) {
            linkedCssPaths.push(resCss.entryPath);
          }
        }
      }
      if (localName === treeSkipTag) {
        if (isClose) treeSkipDepth = Math.max(0, treeSkipDepth - 1);
        else if (!isSelfClose) treeSkipDepth++;
      } else if (!isClose && !isSelfClose && XHTML_RAW_BLACKLIST_TAGS.has(localName)) {
        rawSkipEndTag = localName;
        rawCollectBuf = '';
      }
      if (treeSkipDepth === 0) treeSkipTag = '';
      continue;
    }

    if (textChunk) {
      const decodedText = decodeXmlEntities(textChunk);
      outHtml.push(escapeHtmlText(decodedText));
      plainChunks.push(decodedText);
    }

    // 处理黑名单元素
    if (XHTML_RAW_BLACKLIST_TAGS.has(localName)) {
      if (!isClose && !isSelfClose) {
        rawSkipEndTag = localName;
        rawCollectBuf = '';
      }
      continue;
    }
    if (XHTML_TREE_BLACKLIST_TAGS.has(localName)) {
      if (!isClose && !isSelfClose) {
        treeSkipDepth = 1;
        treeSkipTag = localName;
      }
      continue;
    }

    if (!XHTML_ALLOWED_TAGS.has(localName)) {
      // 非白名单未知标签：剥除标签自身，保留安全内部文本
      continue;
    }

    if (localName === 'svg') {
      // <svg> 仅作插图包裹容器处理（内部的 <image> 会被直接降级为安全 <img>）
      continue;
    }

    if (localName === 'image') {
      if (isClose) continue;
      const attrs = parseXmlAttrs(attrStr);
      const rawRef = attrs['xlink:href'] || attrs.href || attrs.src || '';
      if (!rawRef || isUnsafeUriAfterNormalize(rawRef)) continue;
      const res = resolveEpubRelativeTarget(entryPath, rawRef);
      if (!res || res.external) continue;
      const ext = path.posix.extname(res.entryPath).toLowerCase();
      if (!EPUB_IMAGE_MIME_MAP[ext]) continue;
      const assetUrl = `/api/books/epub/asset?id=${encodeURIComponent(bookId)}&entry=${encodeURIComponent(res.entryPath)}`;
      outHtml.push(`<img class="bk-epub-svg-img" src="${escapeHtmlAttr(assetUrl)}" data-epub-asset="${escapeHtmlAttr(res.entryPath)}" alt="插图"/>`);
      continue;
    }

    if (isClose) {
      if (!XHTML_VOID_TAGS.has(localName)) {
        outHtml.push(`</${localName}>`);
      }
      continue;
    }

    const attrs = parseXmlAttrs(attrStr);
    const outAttrs = [];

    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) continue; // 严禁任何 on* 事件属性
      if (k === 'id') {
        const safeId = String(v || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
        if (safeId) outAttrs.push(`id="bk-id-${safeId}"`);
      } else if (k === 'style') {
        const safeStyle = sanitizeInlineStyle(v, { bookId, entryPath });
        if (safeStyle) outAttrs.push(`style="${escapeHtmlAttr(safeStyle)}"`);
      } else if (XHTML_SAFE_GLOBAL_ATTRS.has(k)) {
        outAttrs.push(`${k}="${escapeHtmlAttr(v)}"`);
      }
    }

    if (localName === 'img') {
      const rawSrc = attrs.src || '';
      if (!rawSrc || isUnsafeUriAfterNormalize(rawSrc)) {
        continue;
      }
      const normRaw = decodeXmlEntities(rawSrc).replace(/[\x00-\x20]/g, '');
      if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(normRaw)) {
        outAttrs.push(`src="${escapeHtmlAttr(normRaw)}"`);
      } else {
        const res = resolveEpubRelativeTarget(entryPath, rawSrc);
        if (!res || res.external) continue;
        const ext = path.posix.extname(res.entryPath).toLowerCase();
        if (!EPUB_IMAGE_MIME_MAP[ext]) continue;
        const assetUrl = `/api/books/epub/asset?id=${encodeURIComponent(bookId)}&entry=${encodeURIComponent(res.entryPath)}`;
        outAttrs.push(`src="${escapeHtmlAttr(assetUrl)}"`);
        outAttrs.push(`data-epub-asset="${escapeHtmlAttr(res.entryPath)}"`);
      }
      outHtml.push(`<img${outAttrs.length ? ' ' + outAttrs.join(' ') : ''}/>`);
      continue;
    }

    if (localName === 'a') {
      const rawHref = attrs.href || '';
      if (rawHref && !isUnsafeUriAfterNormalize(rawHref)) {
        const res = resolveEpubRelativeTarget(entryPath, rawHref);
        if (res && res.external) {
          // 剥除外链跳转 href，保留无害文本标记
          outAttrs.push(`data-epub-ext="1"`);
        } else if (res && !res.external) {
          const targetIdx = spinePathToIndex.get(res.entryPath.toLowerCase());
          const cleanFrag = res.fragment ? res.fragment.replace(/[^A-Za-z0-9_-]/g, '') : '';
          if (res.entryPath.toLowerCase() === entryPath.toLowerCase() && cleanFrag) {
            outAttrs.push(`href="#bk-id-${cleanFrag}"`);
            outAttrs.push(`data-epub-href="${escapeHtmlAttr('#' + res.fragment)}"`);
          } else if (targetIdx !== undefined) {
            outAttrs.push(`href="#epub-jump"`);
            outAttrs.push(`data-epub-spine="${targetIdx}"`);
            if (cleanFrag) outAttrs.push(`data-epub-fragment="${escapeHtmlAttr(cleanFrag)}"`);
          }
        }
      }
    }

    if (XHTML_VOID_TAGS.has(localName)) {
      outHtml.push(`<${localName}${outAttrs.length ? ' ' + outAttrs.join(' ') : ''}/>`);
    } else if (isSelfClose) {
      // 将 <p/> / <div/> 展开为完整开闭标签，防 HTML5 DOM 错吞后续兄弟元素
      outHtml.push(`<${localName}${outAttrs.length ? ' ' + outAttrs.join(' ') : ''}></${localName}>`);
    } else {
      outHtml.push(`<${localName}${outAttrs.length ? ' ' + outAttrs.join(' ') : ''}>`);
    }
  }

  if (!rawSkipEndTag && treeSkipDepth === 0 && cursor < cleanSrc.length) {
    const tailText = decodeXmlEntities(cleanSrc.slice(cursor));
    outHtml.push(escapeHtmlText(tailText));
    plainChunks.push(tailText);
  }

  const plainText = plainChunks
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    title: pageTitle,
    html: outHtml.join(''),
    inlineStyles: inlineStyles.filter(Boolean).join('\n'),
    linkedCssPaths: Array.from(new Set(linkedCssPaths)),
    plainText
  };
}

export async function readEpubChapterContent({
  epubPath,
  bookId,
  pkg = null,
  chapterIndex = 0,
  maxAssetBytes = DEFAULT_LITERATURE_CONFIG.epubMaxAssetBytes
} = {}) {
  const epub = pkg || await parseEpubPackage(epubPath, { maxAssetBytes });
  const chIdx = Number(chapterIndex);
  if (!Number.isInteger(chIdx) || chIdx < 0 || chIdx >= epub.chapters.length) {
    throw Object.assign(new Error('EPUB 章节序号越界'), { statusCode: 404 });
  }
  const ch = epub.chapters[chIdx];
  const rawBuf = await readZipEntryBuffer(epubPath, ch.entryPath, { maxUncompressedBytes: maxAssetBytes });
  const sanitized = sanitizeEpubXhtml(rawBuf.buffer.toString('utf8'), {
    bookId,
    entryPath: ch.entryPath,
    spinePathToIndex: epub.spinePathToIndex
  });

  const cssParts = [];
  for (const cssPath of sanitized.linkedCssPaths) {
    try {
      const cBuf = await readZipEntryBuffer(epubPath, cssPath, {
        maxUncompressedBytes: Math.min(maxAssetBytes, 4 * 1024 * 1024),
        caseInsensitive: true
      });
      const safeCss = sanitizeEpubCss(cBuf.buffer.toString('utf8'), { bookId, entryPath: cssPath });
      if (safeCss) cssParts.push(safeCss);
    } catch {}
  }
  if (sanitized.inlineStyles) cssParts.push(sanitized.inlineStyles);

  return {
    format: 'epub',
    bookId,
    chapterIndex: chIdx,
    title: ch.title || sanitized.title || `第 ${chIdx + 1} 节`,
    level: ch.level,
    totalChapters: epub.chapters.length,
    entryPath: ch.entryPath,
    html: sanitized.html,
    styles: cssParts.join('\n'),
    plainText: sanitized.plainText,
    wordCount: sanitized.plainText.replace(/\s+/g, '').length
  };
}

export async function searchEpubBook({
  epubPath,
  bookId,
  pkg = null,
  query,
  maxMatches = DEFAULT_LITERATURE_CONFIG.maxSearchMatches,
  maxAssetBytes = DEFAULT_LITERATURE_CONFIG.epubMaxAssetBytes
} = {}) {
  const q = String(query || '').trim();
  if (!q || q.length > 128) {
    throw Object.assign(new Error('搜索关键词不能为空且不得超过 128 字符'), { statusCode: 400 });
  }
  const needleLower = q.toLowerCase();
  const limit = Math.max(1, Math.min(500, Number(maxMatches || DEFAULT_LITERATURE_CONFIG.maxSearchMatches)));
  const epub = pkg || await parseEpubPackage(epubPath, { maxAssetBytes });

  const matches = [];
  let truncated = false;

  for (const ch of epub.chapters) {
    if (matches.length >= limit) {
      truncated = true;
      break;
    }
    let chRes;
    try {
      chRes = await readEpubChapterContent({
        epubPath,
        bookId,
        pkg: epub,
        chapterIndex: ch.spineIndex,
        maxAssetBytes
      });
    } catch {
      continue;
    }
    const paras = String(chRes.plainText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    let totalInChapter = 0;
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      const para = paras[pIdx];
      const lowerPara = para.toLowerCase();
      let from = 0;
      while (true) {
        const hitIdx = lowerPara.indexOf(needleLower, from);
        if (hitIdx < 0) break;
        totalInChapter++;
        if (matches.length < limit) {
          const ctxStart = Math.max(0, hitIdx - 28);
          const ctxEnd = Math.min(para.length, hitIdx + q.length + 44);
          matches.push({
            chapterIndex: ch.spineIndex,
            chapterTitle: ch.title,
            paraIndex: pIdx,
            matchStartInPara: hitIdx,
            matchLength: q.length,
            snippet: `${ctxStart > 0 ? '…' : ''}${para.slice(ctxStart, ctxEnd)}${ctxEnd < para.length ? '…' : ''}`,
            totalInChapter: 0
          });
        } else {
          truncated = true;
        }
        from = hitIdx + Math.max(1, q.length);
      }
    }
    for (let i = matches.length - 1; i >= 0 && matches[i].chapterIndex === ch.spineIndex; i--) {
      matches[i].totalInChapter = totalInChapter;
    }
    if (truncated) break;
  }

  return {
    query: q,
    totalMatches: matches.length,
    truncated,
    matches
  };
}

export async function extractEpubCoverBuffer(epubPath, { maxAssetBytes = DEFAULT_LITERATURE_CONFIG.epubMaxAssetBytes } = {}) {
  const pkg = await parseEpubPackage(epubPath, { maxAssetBytes });
  if (!pkg.coverEntry) return null;
  const res = await readZipEntryBuffer(epubPath, pkg.coverEntry.name, { maxUncompressedBytes: maxAssetBytes });
  const ext = pkg.coverEntry.ext || '.jpg';
  const mime = EPUB_IMAGE_MIME_MAP[ext] || 'image/jpeg';
  const hash = crypto.createHash('sha1').update(res.buffer).digest('hex').slice(0, 20);
  return { buffer: res.buffer, ext, mime, hash };
}

export async function resolveBookCoverCacheFile({ portalRoot, book, realBookPath, config = null }) {
  if (!book || !book.hasCover) return null;
  // 分级文学严禁写盘 data/book-covers/，永远纯内存直出且仅限 EPUB 内置封
  if (book.isMature) {
    if (book.format !== 'epub' || !realBookPath) return null;
    return extractEpubCoverBuffer(realBookPath);
  }
  const { coversDir: coverDir } = resolveBookMetaStoragePaths(portalRoot, config);
  const safeHash = /^[a-f0-9]{12,40}$/i.test(book.coverHash || '') ? book.coverHash.toLowerCase() : '';
  const safeExt = /^\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i.test(book.coverExt || '') ? book.coverExt.toLowerCase() : '.jpg';

  if (safeHash) {
    for (const candidateExt of [safeExt, '.jpg', '.png', '.webp', '.gif']) {
      const p = path.join(coverDir, `${safeHash}${candidateExt}`);
      if (fs.existsSync(p)) {
        return {
          filePath: p,
          mime: EPUB_IMAGE_MIME_MAP[candidateExt] || 'image/jpeg'
        };
      }
    }
  }

  if (book.format !== 'epub' || !realBookPath) return null;
  const extracted = await extractEpubCoverBuffer(realBookPath);
  if (!extracted || !extracted.buffer) return null;
  const dstPath = path.join(coverDir, `${extracted.hash}${extracted.ext}`);
  await fs.promises.mkdir(coverDir, { recursive: true });
  if (!fs.existsSync(dstPath)) {
    writeFileAtomic(dstPath, extracted.buffer, null);
  }
  return { filePath: dstPath, mime: extracted.mime };
}

// ============================================================================
// 本地自藏字体库解析（纯 Node 读取 TTF/OTF name 表）
// ============================================================================

export function parseOpenTypeFontMeta(filePath) {
  const fileName = path.basename(filePath);
  const ext = path.extname(fileName).toLowerCase();
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  const fallback = { name: stem, family: stem };

  if (ext !== '.ttf' && ext !== '.otf') return fallback;

  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.allocUnsafe(12);
    if (fs.readSync(fd, hdr, 0, 12, 0) < 12) return fallback;
    const numTables = hdr.readUInt16BE(4);
    if (numTables <= 0 || numTables > 128) return fallback;
    const dirBuf = Buffer.allocUnsafe(numTables * 16);
    if (fs.readSync(fd, dirBuf, 0, dirBuf.length, 12) < dirBuf.length) return fallback;

    for (let i = 0; i < numTables; i++) {
      const tag = dirBuf.toString('ascii', i * 16, i * 16 + 4);
      if (tag !== 'name') continue;
      const off = dirBuf.readUInt32BE(i * 16 + 8);
      const len = dirBuf.readUInt32BE(i * 16 + 12);
      const readLen = Math.min(len, 512 * 1024);
      if (readLen < 6) break;
      const nb = Buffer.allocUnsafe(readLen);
      const got = fs.readSync(fd, nb, 0, readLen, off);
      if (got < 6) break;

      const count = nb.readUInt16BE(2);
      const strOff = nb.readUInt16BE(4);
      let zhFamily = '';
      let enFamily = '';

      for (let j = 0; j < count; j++) {
        const p = 6 + j * 12;
        if (p + 12 > got) break;
        const pid = nb.readUInt16BE(p);
        const lid = nb.readUInt16BE(p + 4);
        const nid = nb.readUInt16BE(p + 6);
        const slen = nb.readUInt16BE(p + 8);
        const soff = nb.readUInt16BE(p + 10);
        if (nid !== 1 && nid !== 16) continue;
        const start = strOff + soff;
        if (start < 0 || start + slen > got || slen <= 0) continue;
        const slice = nb.subarray(start, start + slen);
        let val = '';
        if (pid === 3 || pid === 0) {
          const even = slice.length - (slice.length % 2);
          val = Buffer.from(slice.subarray(0, even)).swap16().toString('utf16le').replace(/\0/g, '').trim();
        } else if (pid === 1 && nb.readUInt16BE(p + 2) === 0) {
          val = slice.toString('latin1').replace(/\0/g, '').trim();
        }
        if (!val) continue;
        if (pid === 3 && (lid === 2052 || lid === 1028 || lid === 3076)) {
          if (!zhFamily || nid === 16) zhFamily = val;
        } else if ((pid === 3 && lid === 1033) || pid === 1 || pid === 0) {
          if (!enFamily || nid === 16) enFamily = val;
        }
      }

      const cleanCommercialSuffix = (s) => s.replace(/\s*[（(]\s*(?:非商业使用|Non-Commercial Use)\s*[）)]\s*/gi, '').trim();
      const displayName = cleanCommercialSuffix(stem) || cleanCommercialSuffix(zhFamily) || cleanCommercialSuffix(enFamily) || stem;
      const family = enFamily || zhFamily || stem;
      return { name: displayName, family };
    }
  } catch {
    return fallback;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return fallback;
}

// ============================================================================
// 全量/增量文学扫描与分级内存实时扫描
// ============================================================================

export function getLiteratureSourcesFromConfig(config = {}) {
  const cat = (config?.categories || []).find((c) => c && c.id === 'literature');
  if (!cat || !Array.isArray(cat.sources)) return [];
  return cat.sources.map((src) => ({
    ...src,
    diskUid: resolveSourceDiskUid(src, config)
  }));
}

function isColdArchiveName(fileName, litCfg) {
  const low = String(fileName || '').toLowerCase();
  return (litCfg.coldArchiveNames || []).some((n) => String(n || '').toLowerCase() === low);
}

async function buildBookEntryRecord({
  absPath,
  fileName,
  ext,
  sizeBytes,
  mtimeMs,
  diskUid,
  drive,
  relPath,
  cls,
  isMature = false,
  litCfg,
  prev = null,
  portalRoot = '',
  config = null,
  writeCoversToDisk = true
}) {
  const metaFromName = parseBookFileNameMeta(fileName);
  const id = makeBookId(diskUid, relPath);
  const workKey = buildBookWorkKey(relPath);

  const canReuse = prev && prev.sizeBytes === sizeBytes && prev.mtimeMs === mtimeMs && !isMature;

  if (BOOK_ARCHIVE_EXTS.has(ext) || isColdArchiveName(fileName, litCfg)) {
    const isProtectedZip = ext === '.zip' && (isColdArchiveName(fileName, litCfg) || cls.shelf === 'backup');
    return {
      id,
      workKey,
      diskUid,
      drive,
      relPath,
      fileName,
      ext,
      format: isProtectedZip ? 'archive' : ext.slice(1),
      shelf: cls.shelf,
      shelfLabel: cls.shelfLabel,
      sourceSite: cls.sourceSite,
      title: metaFromName.title,
      author: metaFromName.author,
      tags: metaFromName.tags,
      encoding: '',
      sizeBytes,
      mtimeMs,
      wordCountEst: 0,
      hasCover: false,
      coverHash: '',
      coverExt: '',
      description: isProtectedZip ? '大型冷备归档包（严禁解压，仅支持元信息展示与资源管理器定位）' : '',
      readable: false,
      isArchiveProtected: isProtectedZip,
      isMature,
      offline: false
    };
  }

  if (ext === '.txt') {
    let encoding = '';
    let wordCountEst = 0;
    if (canReuse && prev.encoding) {
      encoding = prev.encoding;
      wordCountEst = Number(prev.wordCountEst || 0);
    } else {
      const probed = detectFileEncodingSync(absPath);
      encoding = probed.encoding;
      wordCountEst = estimateChineseBookWordCount(sizeBytes, encoding, probed.sampleText);
    }
    const tags = [...metaFromName.tags];
    if (encoding) tags.push(encoding.toUpperCase());
    return {
      id,
      workKey,
      diskUid,
      drive,
      relPath,
      fileName,
      ext,
      format: 'txt',
      shelf: cls.shelf,
      shelfLabel: cls.shelfLabel,
      sourceSite: cls.sourceSite,
      title: metaFromName.title,
      author: metaFromName.author,
      tags,
      encoding,
      sizeBytes,
      mtimeMs,
      wordCountEst,
      hasCover: false,
      coverHash: '',
      coverExt: '',
      description: '',
      readable: true,
      isArchiveProtected: false,
      isMature,
      offline: false
    };
  }

  if (ext === '.epub') {
    if (canReuse && prev.format === 'epub' && !prev.manualLocked && !prev.needsMetadataReload) {
      return {
        ...prev,
        id,
        workKey,
        diskUid,
        drive,
        relPath,
        fileName,
        shelf: cls.shelf,
        shelfLabel: cls.shelfLabel,
        sourceSite: cls.sourceSite,
        isMature,
        offline: false
      };
    }

    let title = metaFromName.title;
    let author = metaFromName.author;
    let description = '';
    let hasCover = false;
    let coverHash = '';
    let coverExt = '';
    let chapterCount = 0;
    const tags = [...metaFromName.tags, 'EPUB'];

    try {
      const pkg = await parseEpubPackage(absPath, { maxAssetBytes: litCfg.epubMaxAssetBytes });
      if (!author && pkg.metadata.creator) author = pkg.metadata.creator;
      if (pkg.metadata.title && (!title || title === fileName)) title = pkg.metadata.title;
      description = String(pkg.metadata.description || '').slice(0, 600);
      chapterCount = pkg.chapters.length;
      if (pkg.coverEntry) {
        const covRes = await readZipEntryBuffer(absPath, pkg.coverEntry.name, { maxUncompressedBytes: litCfg.epubMaxAssetBytes });
        coverExt = pkg.coverEntry.ext || '.jpg';
        coverHash = crypto.createHash('sha1').update(covRes.buffer).digest('hex').slice(0, 20);
        hasCover = true;
        if (!isMature && writeCoversToDisk && portalRoot) {
          const { coversDir: coverDir } = resolveBookMetaStoragePaths(portalRoot, config);
          const dstPath = path.join(coverDir, `${coverHash}${coverExt}`);
          if (!fs.existsSync(dstPath)) {
            fs.mkdirSync(coverDir, { recursive: true });
            writeFileAtomic(dstPath, covRes.buffer, null);
          }
        }
      }
    } catch {}

    return {
      id,
      workKey,
      diskUid,
      drive,
      relPath,
      fileName,
      ext,
      format: 'epub',
      shelf: cls.shelf,
      shelfLabel: cls.shelfLabel,
      sourceSite: cls.sourceSite,
      title,
      author,
      tags: Array.from(new Set(tags)),
      encoding: 'utf-8',
      sizeBytes,
      mtimeMs,
      wordCountEst: Math.round(sizeBytes / 3),
      chapterCount,
      hasCover,
      coverHash,
      coverExt,
      description,
      readable: true,
      isArchiveProtected: false,
      isMature,
      offline: false
    };
  }

  return null;
}

export async function scanBooksIndex({
  config,
  portalRoot,
  mounts = null,
  previousIndex = null,
  forceReprobe = false,
  readCurrentConfig = null,
  writeToDisk = true,
  allowDamagedMetadata = false
} = {}) {
  const startedAt = Date.now();
  const litCfg = getLiteratureConfig(config);
  const mountMap = mounts instanceof Map ? mounts : buildFallbackMountMap(config, mounts);
  const sources = getLiteratureSourcesFromConfig(config);

  const scan = trackWorkbenchSources(config, 'books', sources);
  const { data: prevData, error: prevReadError } = tryReadWorkbenchSnapshot(
    portalRoot,
    'books',
    BOOKS_INDEX_SCHEMA,
    'books',
    previousIndex
  );

  const prevBookByKey = new Map();
  const prevFontByKey = new Map();
  let extMetaStore;
  let metadataWarning = '';
  try {
    extMetaStore = readBookMetadataStore(portalRoot, config);
  } catch (err) {
    if (
      allowDamagedMetadata &&
      ['BOOK_METADATA_INVALID', 'BOOK_METADATA_IO', 'BOOK_METADATA_MISSING', 'BOOK_METADATA_VERSION'].includes(err?.code)
    ) {
      metadataWarning = err.message;
      extMetaStore = { ...emptyMetadata(), resets: {}, revision: '' };
    } else {
      throw err;
    }
  }
  const extMetaEntries = extMetaStore.entries || {};
  if (!forceReprobe && scan.trusted(prevData) && prevData && prevData.schemaVersion === BOOKS_INDEX_SCHEMA) {
    for (const bk of prevData.books || []) {
      if (bk?.diskUid && bk?.relPath) {
        prevBookByKey.set(`${bk.diskUid}|${normalizeRelPathKey(bk.relPath)}`, bk);
      }
    }
    for (const ft of prevData.fonts || []) {
      if (ft?.diskUid && ft?.relPath) {
        prevFontByKey.set(`${ft.diskUid}|${normalizeRelPathKey(ft.relPath)}`, ft);
      }
    }
  }

  const books = [];
  const fonts = [];

  for (const src of sources) {
    const resolved = resolveWorkbenchSourceRoot(src, config, mountMap);
    if (!scan.start(src, resolved?.absRoot)) continue;
    const startAt = books.length, fontsAt = fonts.length;

    const scanFontsDir = (fontAbsDir, relSegs) => {
      if (scan.blocked(fontAbsDir)) return;
      let fEntries;
      try {
        fEntries = fs.readdirSync(fontAbsDir, { withFileTypes: true });
      } catch {
        scan.fail();
        return;
      }
      fEntries.sort((a, b) => winNaturalCompare(a.name, b.name));
      for (const ent of fEntries) {
        if (ent.isSymbolicLink() || !ent.isFile()) continue;
        const childAbs = path.win32.join(fontAbsDir, ent.name);
        if (scan.blocked(childAbs)) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!FONT_EXTS.has(ext)) continue; // 自动跳过 .zip 字体打包备份
        let st;
        try { st = fs.statSync(childAbs); } catch { scan.fail(); continue; }
        if (!st.isFile() || st.size <= 0) continue;

        const mtimeMs = Math.round(st.mtimeMs || 0);
        const relPath = [resolved.relBase, ...relSegs, ent.name].filter(Boolean).join('/');
        const cacheKey = `${resolved.diskUid}|${normalizeRelPathKey(relPath)}`;
        const prevFont = prevFontByKey.get(cacheKey);
        const meta = (prevFont && prevFont.sizeBytes === st.size && prevFont.mtimeMs === mtimeMs)
          ? { name: prevFont.name, family: prevFont.family }
          : parseOpenTypeFontMeta(childAbs);

        fonts.push({
          id: makeBookFontId(resolved.diskUid, relPath),
          name: meta.name,
          family: meta.family,
          fileName: ent.name,
          relPath,
          diskUid: resolved.diskUid,
          drive: resolved.drive,
          sizeBytes: st.size,
          mtimeMs,
          ext,
          mime: FONT_MIME_MAP[ext] || 'font/ttf'
        });
      }
    };

    const walkLitDir = async (absDir, relSegments) => {
      if (scan.blocked(absDir)) return;
      // 核心隔离铁律：命中 matureVault 配置的分级私密目录绝对跳过，绝不写入公开 books-index.json

      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        scan.fail();
        return;
      }
      entries.sort((a, b) => winNaturalCompare(a.name, b.name));

      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        if (ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
        const childAbs = path.win32.join(absDir, ent.name);
        if (scan.blocked(childAbs)) continue;

        if (ent.isDirectory()) {
          const nextSegs = [...relSegments, ent.name];
          if (relSegments.length === 0 && folderMatchesNameList(ent.name, [litCfg.fontsSubdir])) {
            scanFontsDir(childAbs, nextSegs);
            continue;
          }
          if (folderMatchesNameList(ent.name, litCfg.auxFolderNames)) {
            continue;
          }
          await walkLitDir(childAbs, nextSegs);
          continue;
        }
        if (!ent.isFile()) continue;

        const ext = path.extname(ent.name).toLowerCase();
        if (!BOOK_READABLE_EXTS.has(ext) && !BOOK_ARCHIVE_EXTS.has(ext)) continue;

        let st;
        try { st = fs.statSync(childAbs); } catch { scan.fail(); continue; }
        if (!st.isFile()) continue;
        // 过滤橙瓜草稿等 0 字节占位空文件
        if (st.size <= 0) continue;

        const cls = classifyLiteratureSegments(relSegments, ent.name, litCfg);
        if (cls.skip) continue;

        const mtimeMs = Math.round(st.mtimeMs || 0);
        const relPath = [resolved.relBase, ...relSegments, ent.name].filter(Boolean).join('/');
        const cacheKey = `${resolved.diskUid}|${normalizeRelPathKey(relPath)}`;
        const cached = prevBookByKey.get(cacheKey);
        // 旧索引尚无原始字段时，资料变化后仅重读受影响的 EPUB。
        const legacyOverlay = cached?.format === 'epub' && !cached.metadataBase &&
          (extMetaStore.resets[cached.workKey] || extMetaEntries[cached.workKey]) &&
          prevData.metadataRevision !== extMetaStore.revision;
        const prev = legacyOverlay ? null : originalBookFields(cached);

        const rec = await buildBookEntryRecord({
          absPath: childAbs,
          fileName: ent.name,
          ext,
          sizeBytes: st.size,
          mtimeMs,
          diskUid: resolved.diskUid,
          drive: resolved.drive,
          relPath,
          cls,
          isMature: false,
          litCfg,
          prev,
          portalRoot,
          config,
          writeCoversToDisk: writeToDisk
        });
        if (rec) {
          const metaEntry = extMetaEntries[rec.workKey] || null;
          // 有外部封面时也要记住本地原图，保证拔盘后重置可以恢复。
          const sidecarCover = !rec.hasCover
            ? tryIngestSidecarCover(childAbs, portalRoot, writeToDisk, config, scan.blocked)
            : null;
          const base = sidecarCover ? mergeBookExternalMetadata(rec, null, sidecarCover) : rec;
          const merged = mergeBookExternalMetadata(base, metaEntry);
          const seriesCtx = extractSeriesContext(relSegments, cls);
          if (seriesCtx) {
            merged.seriesKey = seriesCtx.seriesKey;
            merged.seriesName = seriesCtx.seriesName;
          } else {
            delete merged.seriesKey;
            delete merged.seriesName;
            delete merged.volumeIndex;
            delete merged.volumeTotal;
          }
          books.push(merged);
        }
      }
    };

    await walkLitDir(resolved.absRoot, []);
    if (scan.failed) {
      books.length = startAt;
      fonts.length = fontsAt;
    }
  }

  // 拔盘离线保护：仅在 scan.partial 时依赖历史快照并保护损坏原件；全盘在线直接覆盖重建自愈
  if (scan.partial) {
    if (prevReadError) throw prevReadError;
    if (prevData) {
      scan.checkPrevious(prevData);
      for (const prevBk of prevData.books || []) {
        if (!scan.retain(prevBk)) continue;
        let original = originalBookFields(prevBk);
        const entry = extMetaEntries[prevBk.workKey];
        if (!prevBk.metadataBase && extMetaStore.resets[prevBk.workKey] && prevData.metadataRevision !== extMetaStore.revision) {
          // 旧数据离线且无原书可读，先退回文件名，待磁盘上线再重读书内资料。
          const parsed = parseBookFileNameMeta(prevBk.fileName || '');
          original = { ...prevBk, title: parsed.title, author: parsed.author, description: '', genres: [],
            hasCover: false, coverHash: '', coverExt: '', coverSource: '', needsMetadataReload: true };
          delete original.manualLocked;
          delete original.sourceSiteUrl;
        }
        const current = prevBk.metadataBase || entry ? mergeBookExternalMetadata(original, entry) : original;
        books.push({ ...current, offline: true });
      }
      for (const prevFt of prevData.fonts || []) {
        if (!scan.retain(prevFt)) continue;
        fonts.push({ ...prevFt, offline: true });
      }
    }
  }

  // 同目录系列多卷聚合打标（自然序排列）
  assignBookSeriesMetadata(books);

  // 统计汇总
  const shelfCounts = new Map();
  const shelfLabels = new Map([
    ['webnovel', '网文'],
    ['lightnovel', '轻小说'],
    ['world', '世界文学'],
    ['drafts', '原创与手记'],
    ['backup', '备份与归档'],
    ['other', '其他']
  ]);
  const siteCounts = new Map();
  let mainBooks = 0;
  let draftBooks = 0;
  let backupBooks = 0;
  let epubCount = 0;
  let txtCount = 0;
  let archiveCount = 0;
  let totalSizeBytes = 0;

  for (const bk of books) {
    totalSizeBytes += Number(bk.sizeBytes || 0);
    if (bk.format === 'epub') epubCount++;
    else if (bk.format === 'txt') txtCount++;
    else archiveCount++;

    if (bk.shelf === 'drafts') draftBooks++;
    else if (bk.shelf === 'backup') backupBooks++;
    else mainBooks++;

    shelfCounts.set(bk.shelf, (shelfCounts.get(bk.shelf) || 0) + 1);
    if (bk.shelfLabel && !shelfLabels.has(bk.shelf)) shelfLabels.set(bk.shelf, bk.shelfLabel);
    if (bk.shelf === 'webnovel' && bk.sourceSite) {
      siteCounts.set(bk.sourceSite, (siteCounts.get(bk.sourceSite) || 0) + 1);
    }
  }

  const shelfOrder = ['webnovel', 'lightnovel', 'world', 'drafts', 'backup', 'other'];
  const shelves = [];
  for (const sid of shelfOrder) {
    if (shelfCounts.has(sid)) {
      shelves.push({ id: sid, label: shelfLabels.get(sid) || sid, count: shelfCounts.get(sid) });
    }
  }
  const sourceSites = Array.from(siteCounts.entries())
    .sort((a, b) => (b[1] - a[1]) || winNaturalCompare(a[0], b[0]))
    .map(([name, count]) => ({ name, count }));

  const indexData = {
    schemaVersion: BOOKS_INDEX_SCHEMA,
    metadataRevision: extMetaStore.revision,
    ...(metadataWarning ? { metadataWarning } : {}),
    generatedAtMs: Date.now(),
    scanDurationMs: Date.now() - startedAt,
    stats: {
      totalBooks: books.length,
      mainBooks,
      draftBooks,
      backupBooks,
      epubCount,
      txtCount,
      archiveCount,
      totalSizeBytes,
      shelves,
      sourceSites
    },
    fonts,
    books
  };
  scan.finish(indexData);
  if (readCurrentConfig) scan.verifyConfig(readCurrentConfig());

  if (writeToDisk && portalRoot && !metadataWarning) {
    const outPath = path.join(portalRoot, 'data', 'books-index.json');
    if (readBookMetadataStore(portalRoot, config).revision !== extMetaStore.revision) {
      throw metadataError('CONFLICT', '扫描时书籍资料已变化，已保留上次索引，请重新刷新。');
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, JSON.stringify(indexData), 'utf8');
  }

  return indexData;
}

/**
 * 仅在有效 X-Vault-Token 解锁状态下于服务端内存实时扫描命中 matureVault 的分级文学条目，
 * 全程零磁盘索引、零封面缓存落盘、零 TOC 缓存落盘。
 */
export async function buildMatureBooksCatalog({ config = {}, disks = [], mounts = null } = {}) {
  const vault = normalizeMatureVaultConfig(config);
  const matureBookById = new Map();
  const books = [];
  if (!vault.enabled) return { books, bookById: matureBookById };

  const privacyConfig = config?.privacy || {};
  const litCfg = getLiteratureConfig(config);
  const effectiveMounts = buildFallbackMountMap(config, mounts);
  if (mounts == null) {
    for (const d of disks || []) {
      if (!d?.diskUid) continue;
      if (d.isOnline === false) effectiveMounts.delete(d.diskUid);
      else if (d.isOnline === true && d.currentRoot) effectiveMounts.set(d.diskUid, d.currentRoot);
      else if (!config.libraryId && (d.currentRoot || d.root)) effectiveMounts.set(d.diskUid, d.currentRoot || d.root);
    }
  }
  const sources = getLiteratureSourcesFromConfig(config);

  for (const src of sources) {
    const resolved = resolveWorkbenchSourceRoot(src, config, effectiveMounts);
    if (!resolved || !fs.existsSync(resolved.absRoot)) continue;

    const driveRoot = effectiveMounts.get(resolved.diskUid);
    const walkForMature = async (absDir, relSegments, insideMature) => {
      if (isPrivacyPath(absDir, privacyConfig, driveRoot)) return;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => winNaturalCompare(a.name, b.name));

      for (const ent of entries) {
        if (ent.isSymbolicLink() || ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
        const childAbs = path.win32.join(absDir, ent.name);
        if (isPrivacyPath(childAbs, privacyConfig, driveRoot)) continue;
        const childRel = [resolved.relBase, ...relSegments, ent.name].filter(Boolean).join('/');
        const isSelfMature = insideMature || isMatureVaultPath(childAbs, config, disks, { diskUid: resolved.diskUid, relPath: childRel });

        if (ent.isDirectory()) {
          if (relSegments.length === 0 && (folderMatchesNameList(ent.name, [litCfg.fontsSubdir]) || folderMatchesNameList(ent.name, litCfg.auxFolderNames))) {
            continue;
          }
          await walkForMature(childAbs, [...relSegments, ent.name], isSelfMature);
          continue;
        }
        if (!ent.isFile() || !isSelfMature) continue;

        const ext = path.extname(ent.name).toLowerCase();
        if (!BOOK_READABLE_EXTS.has(ext) && !BOOK_ARCHIVE_EXTS.has(ext)) continue;
        let st;
        try { st = fs.statSync(childAbs); } catch { continue; }
        if (!st.isFile() || st.size <= 0) continue;

        const relPath = [resolved.relBase, ...relSegments, ent.name].filter(Boolean).join('/');
        const rec = await buildBookEntryRecord({
          absPath: childAbs,
          fileName: ent.name,
          ext,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs || 0),
          diskUid: resolved.diskUid,
          drive: resolved.drive,
          relPath,
          cls: {
            shelf: 'mature',
            shelfLabel: '分级私密',
            sourceSite: '',
            isMainShelf: false,
            isBackup: false,
            isDraft: false
          },
          isMature: true,
          litCfg,
          prev: null,
          portalRoot: '',
          writeCoversToDisk: false
        });
        if (rec) {
          books.push(rec);
          matureBookById.set(rec.id, rec);
        }
      }
    };

    await walkForMature(
      resolved.absRoot,
      [],
      isMatureVaultPath(resolved.absRoot, config, disks, { diskUid: resolved.diskUid, relPath: resolved.relBase })
    );
  }

  return { books, bookById: matureBookById };
}

export function buildBooksLookup(indexData) {
  const bookById = new Map();
  const fontById = new Map();
  const visibleWorkKeys = new Set();

  for (const bk of indexData?.books || []) {
    if (!bk?.id) continue;
    bookById.set(bk.id, bk);
    if (bk.workKey && !bk.isMature) {
      visibleWorkKeys.add(bk.workKey);
    }
  }
  for (const ft of indexData?.fonts || []) {
    if (!ft?.id) continue;
    fontById.set(ft.id, ft);
  }

  return { bookById, fontById, visibleWorkKeys };
}

export { resolveGalleryDiskPath };
