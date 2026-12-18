/**
 * 零第三方依赖 ZIP / CBZ / EPUB（含 ZIP64）通用中央目录与流式单条目读取引擎
 * - 仅依赖 Node.js 内置 node:fs + node:zlib，全程零磁盘临时解压文件
 * - 读取末尾 EOCD / ZIP64 EOCD 中央目录表，支持 UTF-8 与中文 Windows GB18030 文件名解码
 * - LRU 缓存最近 8 卷已解析中央目录（绑定 mtimeMs + size + dev + ino + ctimeMs 自动失效）
 * - 严格路径清洗与安全过滤（阻断 ZIP Slip、__MACOSX 与隐藏项，支持可选扩展名白名单）
 * - 双重防 ZIP 炸弹硬上限（头部声明预检 + 流式解压实时字节计费熔断 + CRC32 完整性校验）
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PassThrough, Transform } from 'node:stream';
import { winNaturalCompare } from './lib-utils.mjs';

export const DEFAULT_MAX_PAGE_BYTES = 64 * 1024 * 1024; // 单条目解压硬上限 64 MB
export const DEFAULT_LRU_CAPACITY = 8;
export const MAX_CENTRAL_DIR_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 50000;

const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_FILE_HEADER_SIG = 0x02014b50;
const LOCAL_FILE_HEADER_SIG = 0x04034b50;

export const IMAGE_MIME_MAP = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif'
});

export const MANGA_IMAGE_EXTS = new Set(Object.keys(IMAGE_MIME_MAP));

const tocLruCache = new Map();

function createZipError(message, code = 'ZIP_ERROR', statusCode = 422) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function readSafeUInt64LE(buf, offset) {
  const v = buf.readBigUInt64LE(offset);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw createZipError('ZIP64 偏移或尺寸超出安全整数范围', 'ZIP_INVALID', 422);
  }
  return Number(v);
}

async function readExact(fh, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead <= 0) {
      throw createZipError('压缩包文件被截断，无法读取完整结构', 'ZIP_TRUNCATED', 422);
    }
    totalRead += bytesRead;
  }
  return buf;
}

function decodeZipEntryName(rawBytes, flags) {
  if ((flags & 0x0800) !== 0) {
    return rawBytes.toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(rawBytes);
    } catch {
      return rawBytes.toString('latin1');
    }
  }
}

function normalizeExtSet(allowedExts) {
  if (!allowedExts) return null;
  if (allowedExts instanceof Set) return allowedExts.size > 0 ? allowedExts : null;
  if (Array.isArray(allowedExts)) {
    const s = new Set(allowedExts.map((x) => String(x || '').toLowerCase()).filter(Boolean));
    return s.size > 0 ? s : null;
  }
  return null;
}

/**
 * 通用规范化并校验 ZIP 内条目路径，防 ZIP Slip、__MACOSX 与隐藏项，可选扩展名白名单
 */
export function sanitizeZipEntryName(rawName, { allowedExts = null } = {}) {
  if (typeof rawName !== 'string' || !rawName || rawName.includes('\0')) return null;
  let norm = rawName.replace(/\\/g, '/').trim();
  while (norm.startsWith('./')) norm = norm.slice(2);
  if (!norm || norm.endsWith('/') || norm.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(norm)) return null;

  const segments = norm.split('/');
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg === '__MACOSX') return null;
    if (seg.startsWith('._') || seg.startsWith('.')) return null;
  }

  const fileName = segments[segments.length - 1];
  const ext = path.posix.extname(fileName).toLowerCase();
  const extSet = normalizeExtSet(allowedExts);
  if (extSet && !extSet.has(ext)) return null;

  return {
    name: segments.join('/'),
    fileName,
    ext
  };
}

/**
 * 规范化并校验 ZIP 内图片条目路径，防 ZIP Slip、隐藏垃圾与非图片扩展名
 */
export function sanitizeZipImageEntryName(rawName) {
  const safe = sanitizeZipEntryName(rawName, { allowedExts: MANGA_IMAGE_EXTS });
  if (!safe) return null;
  return {
    ...safe,
    mime: IMAGE_MIME_MAP[safe.ext]
  };
}

function parseZip64Extra(extraBuf, { uncompressedSize, compressedSize, localHeaderOffset }) {
  let uSize = uncompressedSize;
  let cSize = compressedSize;
  let lOff = localHeaderOffset;
  const needU = uSize === 0xffffffff;
  const needC = cSize === 0xffffffff;
  const needO = lOff === 0xffffffff;
  const neededCount = (needU ? 1 : 0) + (needC ? 1 : 0) + (needO ? 1 : 0);
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extraBuf.length) break;
    if (headerId === 0x0001) {
      // 兼容部分非严格打包器无论字段是否为 0xFFFFFFFF 均固定写满 24/28 字节 [uSize64, cSize64, lOff64]
      if (neededCount < 3 && (dataSize === 24 || dataSize === 28)) {
        if (needU) uSize = readSafeUInt64LE(extraBuf, pos);
        if (needC) cSize = readSafeUInt64LE(extraBuf, pos + 8);
        if (needO) lOff = readSafeUInt64LE(extraBuf, pos + 16);
        break;
      }
      let cur = pos;
      const end = pos + dataSize;
      if (needU && cur + 8 <= end) {
        uSize = readSafeUInt64LE(extraBuf, cur);
        cur += 8;
      }
      if (needC && cur + 8 <= end) {
        cSize = readSafeUInt64LE(extraBuf, cur);
        cur += 8;
      }
      if (needO && cur + 8 <= end) {
        lOff = readSafeUInt64LE(extraBuf, cur);
        cur += 8;
      }
      break;
    }
    pos += dataSize;
  }
  return { uncompressedSize: uSize, compressedSize: cSize, localHeaderOffset: lOff };
}

/**
 * 按路径分段执行 Windows 自然排序，防止 'Vol.1.5/01.jpg' 或 '第1话 (番外)/01.jpg' 因 '/' 标点序靠后而抢跑到 'Vol.1/01.jpg' 前面
 */
export function compareZipEntryPaths(aPath, bPath) {
  if (aPath === bPath) return 0;
  const sa = String(aPath || '').split('/');
  const sb = String(bPath || '').split('/');
  const minLen = Math.min(sa.length, sb.length);
  for (let i = 0; i < minLen; i++) {
    if (sa[i] === sb[i]) continue;
    const cmp = winNaturalCompare(sa[i], sb[i]);
    if (cmp !== 0) return cmp;
  }
  return sa.length - sb.length;
}

async function parseZipCentralDirectory(zipPath, stat) {
  const fileSize = Number(stat.size || 0);
  if (fileSize < 22) {
    throw createZipError('文件过小，不是有效的 ZIP/CBZ 压缩包', 'ZIP_INVALID', 422);
  }

  const fh = await fs.promises.open(zipPath, 'r');
  try {
    const tailLen = Math.min(fileSize, 65535 + 22);
    const tailPos = fileSize - tailLen;
    const tailBuf = await readExact(fh, tailLen, tailPos);

    let eocdRel = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdRel = i;
          break;
        }
      }
    }
    if (eocdRel < 0) {
      throw createZipError('未找到 ZIP 中央目录结束标记（EOCD）', 'ZIP_INVALID', 422);
    }

    const eocdAbs = tailPos + eocdRel;
    let diskNumber = tailBuf.readUInt16LE(eocdRel + 4);
    let cdStartDisk = tailBuf.readUInt16LE(eocdRel + 6);
    let totalEntries = tailBuf.readUInt16LE(eocdRel + 10);
    let cdSize = tailBuf.readUInt32LE(eocdRel + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdRel + 16);

    const needsZip64 =
      diskNumber === 0xffff ||
      cdStartDisk === 0xffff ||
      totalEntries === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff;

    // 检查是否存在 ZIP64 EOCD Locator（位于 EOCD 前 20 字节）
    let isZip64 = false;
    if (eocdAbs >= 20) {
      const locBuf = eocdRel >= 20
        ? tailBuf.subarray(eocdRel - 20, eocdRel)
        : await readExact(fh, 20, eocdAbs - 20);
      if (locBuf.readUInt32LE(0) === ZIP64_EOCD_LOCATOR_SIG) {
        const zip64EocdOffset = readSafeUInt64LE(locBuf, 8);
        const totalDisks = locBuf.readUInt32LE(16);
        if (totalDisks > 1) {
          throw createZipError('暂不支持分卷跨盘 ZIP64 压缩包', 'ZIP_UNSUPPORTED', 422);
        }
        if (zip64EocdOffset + 56 > fileSize) {
          throw createZipError('ZIP64 EOCD 记录偏移越界', 'ZIP_INVALID', 422);
        }
        const z64Rec = await readExact(fh, 56, zip64EocdOffset);
        if (z64Rec.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
          throw createZipError('ZIP64 EOCD 签名校验失败', 'ZIP_INVALID', 422);
        }
        diskNumber = z64Rec.readUInt32LE(16);
        cdStartDisk = z64Rec.readUInt32LE(20);
        totalEntries = readSafeUInt64LE(z64Rec, 32);
        cdSize = readSafeUInt64LE(z64Rec, 40);
        cdOffset = readSafeUInt64LE(z64Rec, 48);
        isZip64 = true;
      } else if (needsZip64) {
        throw createZipError('缺少 ZIP64 定位器记录，压缩包结构损坏', 'ZIP_INVALID', 422);
      }
    } else if (needsZip64) {
      throw createZipError('ZIP64 压缩包结构损坏', 'ZIP_INVALID', 422);
    }

    if (diskNumber !== 0 || cdStartDisk !== 0) {
      throw createZipError('暂不支持多分卷 ZIP 压缩包', 'ZIP_UNSUPPORTED', 422);
    }
    if (totalEntries > MAX_ZIP_ENTRIES) {
      throw createZipError(`压缩包条目数过多（>${MAX_ZIP_ENTRIES}），已触发安全上限`, 'ZIP_LIMIT', 413);
    }
    if (cdSize > MAX_CENTRAL_DIR_BYTES) {
      throw createZipError('压缩包中央目录体积超过安全上限', 'ZIP_LIMIT', 413);
    }
    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
      throw createZipError('压缩包中央目录偏移越界', 'ZIP_INVALID', 422);
    }

    const cdBuf = await readExact(fh, cdSize, cdOffset);
    const allEntries = [];
    const entryByName = new Map();
    const entryByLower = new Map();
    let pos = 0;
    let parsedCount = 0;

    while (pos + 46 <= cdBuf.length && parsedCount < totalEntries) {
      if (cdBuf.readUInt32LE(pos) !== CD_FILE_HEADER_SIG) {
        throw createZipError('中央目录条目签名损坏', 'ZIP_INVALID', 422);
      }
      const flags = cdBuf.readUInt16LE(pos + 8);
      const compressionMethod = cdBuf.readUInt16LE(pos + 10);
      const crc32 = cdBuf.readUInt32LE(pos + 16);
      let compressedSize = cdBuf.readUInt32LE(pos + 20);
      let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const fileNameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      const entryEnd = pos + 46 + fileNameLen + extraLen + commentLen;
      if (entryEnd > cdBuf.length) {
        throw createZipError('中央目录条目长度越界', 'ZIP_INVALID', 422);
      }

      const nameBytes = cdBuf.subarray(pos + 46, pos + 46 + fileNameLen);
      const extraBytes = cdBuf.subarray(pos + 46 + fileNameLen, pos + 46 + fileNameLen + extraLen);

      if (
        uncompressedSize === 0xffffffff ||
        compressedSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        const z64 = parseZip64Extra(extraBytes, { uncompressedSize, compressedSize, localHeaderOffset });
        uncompressedSize = z64.uncompressedSize;
        compressedSize = z64.compressedSize;
        localHeaderOffset = z64.localHeaderOffset;
      }

      const decodedName = decodeZipEntryName(nameBytes, flags);
      const safe = sanitizeZipEntryName(decodedName, { allowedExts: null });
      if (safe) {
        const entry = {
          name: safe.name,
          fileName: safe.fileName,
          rawZipName: Buffer.from(nameBytes),
          flags,
          ext: safe.ext,
          compressionMethod,
          encrypted: Boolean(flags & 0x0001),
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
          crc32
        };
        allEntries.push(entry);
        if (!entryByName.has(entry.name)) {
          entryByName.set(entry.name, entry);
        }
        const lower = entry.name.toLowerCase();
        if (!entryByLower.has(lower)) {
          entryByLower.set(lower, entry);
        }
      }

      pos = entryEnd;
      parsedCount++;
    }

    if (parsedCount !== totalEntries) {
      throw createZipError('中央目录数量不符', 'ZIP_INVALID', 422);
    }

    return {
      path: zipPath,
      fileSize,
      mtimeMs: Number(stat.mtimeMs || 0),
      isZip64,
      cdOffset,
      device: stat.dev,
      inode: stat.ino,
      ctimeMs: stat.ctimeMs,
      totalEntries: parsedCount,
      allEntries,
      entryByName,
      entryByLower
    };
  } finally {
    await fh.close();
  }
}

async function getOrParseZipToc(zipPath, { bypassCache = false } = {}) {
  const absPath = path.resolve(zipPath);
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile()) {
    throw createZipError('目标不是有效的压缩包文件', 'ZIP_NOT_FILE', 400);
  }

  const cacheKey = absPath.toLowerCase();
  if (!bypassCache && tocLruCache.has(cacheKey)) {
    const cached = tocLruCache.get(cacheKey);
    if (
      cached.fileSize === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.device === stat.dev &&
      cached.inode === stat.ino &&
      cached.ctimeMs === stat.ctimeMs
    ) {
      tocLruCache.delete(cacheKey);
      tocLruCache.set(cacheKey, cached);
      return { ...cached, cacheHit: true };
    }
    tocLruCache.delete(cacheKey);
  }

  const parsed = await parseZipCentralDirectory(absPath, stat);
  if (!bypassCache) {
    if (tocLruCache.size >= DEFAULT_LRU_CAPACITY) {
      const oldestKey = tocLruCache.keys().next().value;
      if (oldestKey !== undefined) tocLruCache.delete(oldestKey);
    }
    tocLruCache.set(cacheKey, parsed);
  }
  return { ...parsed, cacheHit: false };
}

export function clearZipCache() {
  tocLruCache.clear();
}

export function getZipCacheStats() {
  return {
    size: tocLruCache.size,
    capacity: DEFAULT_LRU_CAPACITY,
    keys: Array.from(tocLruCache.keys())
  };
}

/**
 * 通用读取 ZIP 压缩包内安全条目目录（内置 8 卷 LRU 缓存，支持扩展名白名单与路径排序）
 */
export async function listZipEntries(zipPath, {
  bypassCache = false,
  allowedExts = null,
  sortByPath = true
} = {}) {
  const toc = await getOrParseZipToc(zipPath, { bypassCache });
  const extSet = normalizeExtSet(allowedExts);
  let filtered = extSet
    ? toc.allEntries.filter((e) => extSet.has(e.ext))
    : toc.allEntries.slice();

  if (sortByPath) {
    filtered.sort((a, b) => compareZipEntryPaths(a.name, b.name));
  }
  const entries = filtered.map((e, index) => ({ index, ...e }));

  return {
    path: toc.path,
    fileSize: toc.fileSize,
    mtimeMs: toc.mtimeMs,
    isZip64: toc.isZip64,
    cdOffset: toc.cdOffset,
    device: toc.device,
    inode: toc.inode,
    ctimeMs: toc.ctimeMs,
    totalEntries: toc.totalEntries,
    entryCount: entries.length,
    entries,
    cacheHit: toc.cacheHit
  };
}

/**
 * 读取 ZIP/CBZ 压缩包内已过滤并自然排序的图片页目录（内置 8 卷 LRU 缓存）
 */
export async function listZipImagePages(zipPath, { bypassCache = false } = {}) {
  const toc = await getOrParseZipToc(zipPath, { bypassCache });
  const rawPages = toc.allEntries.filter((e) => MANGA_IMAGE_EXTS.has(e.ext));
  rawPages.sort((a, b) => compareZipEntryPaths(a.name, b.name));
  const pages = rawPages.map((p, index) => ({
    index,
    ...p,
    mime: IMAGE_MIME_MAP[p.ext]
  }));

  return {
    path: toc.path,
    fileSize: toc.fileSize,
    mtimeMs: toc.mtimeMs,
    isZip64: toc.isZip64,
    cdOffset: toc.cdOffset,
    device: toc.device,
    inode: toc.inode,
    ctimeMs: toc.ctimeMs,
    totalEntries: toc.totalEntries,
    pageCount: pages.length,
    pages,
    cacheHit: toc.cacheHit
  };
}

async function openParsedZipEntryStream(toc, entry, {
  maxUncompressedBytes = DEFAULT_MAX_PAGE_BYTES,
  extraResult = {}
} = {}) {
  const limit = Math.max(1024, Number(maxUncompressedBytes || DEFAULT_MAX_PAGE_BYTES));

  if (entry.encrypted) {
    throw createZipError('该压缩包条目已加密，无法在内置阅读器中读取', 'ZIP_ENCRYPTED', 422);
  }
  if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
    throw createZipError(`不支持的 ZIP 压缩算法（method=${entry.compressionMethod}）`, 'ZIP_UNSUPPORTED_METHOD', 422);
  }

  // 防炸弹第 1 关：中央目录声明尺寸静态预检
  if (entry.uncompressedSize > limit) {
    throw createZipError(
      `条目解压体积（${entry.uncompressedSize} B）超过安全上限（${limit} B），已拦截`,
      'ZIP_BOMB_LIMIT',
      413
    );
  }
  if (entry.compressionMethod === 0 && entry.compressedSize > limit) {
    throw createZipError(
      `条目原始体积（${entry.compressedSize} B）超过安全上限（${limit} B），已拦截`,
      'ZIP_BOMB_LIMIT',
      413
    );
  }
  if (entry.compressedSize > limit * 2) {
    throw createZipError('条目压缩数据体积异常超限，已拦截', 'ZIP_BOMB_LIMIT', 413);
  }

  // 读取 Local File Header 精确定位压缩数据起点，并复核 LFH 声明尺寸与一致性
  const fh = await fs.promises.open(toc.path, 'r');
  let dataStart = 0;
  try {
    if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > toc.fileSize) {
      throw createZipError('本地文件头偏移越界', 'ZIP_INVALID', 422);
    }
    const lfh = await readExact(fh, 30, entry.localHeaderOffset);
    if (lfh.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIG) {
      throw createZipError('本地文件头签名损坏', 'ZIP_INVALID', 422);
    }
    const lfhUncomp = lfh.readUInt32LE(22);
    if (lfhUncomp !== 0 && lfhUncomp !== 0xffffffff && lfhUncomp > limit) {
      throw createZipError(
        `本地文件头声明解压体积（${lfhUncomp} B）超过安全上限（${limit} B），已拦截`,
        'ZIP_BOMB_LIMIT',
        413
      );
    }
    const lfhNameLen = lfh.readUInt16LE(26);
    const lfhExtraLen = lfh.readUInt16LE(28);
    const localName = await readExact(fh, lfhNameLen, entry.localHeaderOffset + 30);
    if (
      !localName.equals(entry.rawZipName) ||
      lfh.readUInt16LE(8) !== entry.compressionMethod ||
      lfh.readUInt16LE(6) !== entry.flags
    ) {
      throw createZipError('ZIP 局部头不一致', 'ZIP_INVALID', 422);
    }
    if (!(entry.flags & 8) && lfh.readUInt32LE(14) !== entry.crc32) {
      throw createZipError('CRC 头部记录不一致', 'ZIP_INVALID', 422);
    }
    dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart < 0 || dataStart + entry.compressedSize > toc.cdOffset) {
      throw createZipError('条目压缩数据区超出压缩包边界', 'ZIP_INVALID', 422);
    }
  } finally {
    await fh.close();
  }

  if (entry.compressedSize === 0) {
    if (entry.compressionMethod === 8 || entry.uncompressedSize !== 0 || entry.crc32 !== 0) {
      throw createZipError('压缩包条目 Deflate 数据为空，结构损坏', 'ZIP_CORRUPT_DATA', 422);
    }
    const empty = new PassThrough();
    empty.end();
    return {
      entry,
      toc,
      ...extraResult,
      stream: empty,
      destroy: () => {
        if (!empty.destroyed) empty.destroy();
      }
    };
  }

  const readStream = fs.createReadStream(toc.path, {
    start: dataStart,
    end: dataStart + entry.compressedSize - 1,
    highWaterMark: 64 * 1024
  });

  const inflateStream = entry.compressionMethod === 8
    ? zlib.createInflateRaw({ chunkSize: 64 * 1024 })
    : null;

  // 防炸弹第 2 关：流式实时字节计数 + CRC32 校验，彻底阻断伪造 header 声明小尺寸的真实 deflate 炸弹
  let emittedBytes = 0;
  let actualCrc = 0;
  let tornDown = false;
  let limiterStream = null;

  const destroyUpstream = () => {
    if (tornDown) return;
    tornDown = true;
    try { readStream.unpipe(); } catch {}
    if (inflateStream) {
      try { inflateStream.unpipe(); } catch {}
    }
    if (!readStream.destroyed) readStream.destroy();
    if (inflateStream && !inflateStream.destroyed) inflateStream.destroy();
  };

  const destroyAll = (err = null) => {
    destroyUpstream();
    if (limiterStream && !limiterStream.destroyed) {
      if (err) limiterStream.destroy(err);
      else limiterStream.destroy();
    }
  };

  limiterStream = new Transform({
    transform(chunk, _enc, cb) {
      emittedBytes += chunk.length;
      if (emittedBytes > limit) {
        const bombErr = createZipError(
          `条目解压流实时字节超过安全上限（${limit} B），已熔断拦截`,
          'ZIP_BOMB_LIMIT',
          413
        );
        destroyUpstream();
        cb(bombErr);
        return;
      }
      actualCrc = zlib.crc32(chunk, actualCrc);
      cb(null, chunk);
    },
    flush(cb) {
      if (entry.uncompressedSize !== emittedBytes || entry.crc32 !== actualCrc) {
        return cb(createZipError('条目长度或 CRC 校验失败', 'ZIP_CORRUPT_DATA', 422));
      }
      cb();
    }
  });

  readStream.on('error', (err) => {
    if (tornDown) return;
    destroyAll(createZipError(`读取压缩包数据失败：${err.message}`, 'ZIP_READ_ERROR', 500));
  });

  if (inflateStream) {
    inflateStream.on('error', (err) => {
      if (tornDown) return;
      destroyAll(createZipError(`压缩包条目解压失败：${err.message}`, 'ZIP_CORRUPT_DATA', 422));
    });
    readStream.pipe(inflateStream).pipe(limiterStream);
  } else {
    readStream.pipe(limiterStream);
  }

  limiterStream.on('close', () => {
    destroyUpstream();
  });

  return {
    entry,
    toc,
    ...extraResult,
    stream: limiterStream,
    destroy: () => destroyAll()
  };
}

function collectStreamToBuffer(handle, signal = null) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      handle.destroy();
      reject(err);
    };

    const onAbort = () => {
      finishErr(createZipError('请求已取消', 'ZIP_ABORTED', 499));
    };

    const cleanupSignal = () => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    handle.stream.on('data', (chunk) => {
      chunks.push(chunk);
    });
    handle.stream.on('error', finishErr);
    handle.stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(Buffer.concat(chunks));
    });
  });
}

/**
 * 零落盘打开单条目流（支持传入安全条目名或已解析条目对象，严格执行防炸弹与路径白名单熔断）
 */
export async function openZipEntryStream(zipPath, entryOrName, {
  maxUncompressedBytes = DEFAULT_MAX_PAGE_BYTES,
  allowedExts = null,
  caseInsensitive = false
} = {}) {
  const toc = await getOrParseZipToc(zipPath);
  const extSet = normalizeExtSet(allowedExts);

  let rawTargetName = '';
  if (typeof entryOrName === 'string') {
    rawTargetName = entryOrName;
  } else if (entryOrName && typeof entryOrName === 'object' && typeof entryOrName.name === 'string') {
    rawTargetName = entryOrName.name;
  } else {
    throw createZipError('非法压缩包条目参数', 'ZIP_BAD_ENTRY', 400);
  }

  const safe = sanitizeZipEntryName(rawTargetName, { allowedExts: extSet });
  if (!safe) {
    throw createZipError('非法的压缩包条目路径或扩展名受限', 'ZIP_BAD_ENTRY', 403);
  }

  let matched = toc.entryByName.get(safe.name) || null;
  if (!matched && caseInsensitive) {
    matched = toc.entryByLower.get(safe.name.toLowerCase()) || null;
  }
  if (!matched) {
    throw createZipError(`未找到压缩包条目：${safe.name}`, 'ZIP_ENTRY_NOT_FOUND', 404);
  }
  if (extSet && !extSet.has(matched.ext)) {
    throw createZipError('压缩包条目扩展名不在允许白名单内', 'ZIP_BAD_ENTRY', 403);
  }

  return openParsedZipEntryStream(toc, matched, { maxUncompressedBytes });
}

/**
 * 零落盘提取单条目完整字节（基于 openZipEntryStream 实时熔断与 CRC 校验）
 */
export async function readZipEntryBuffer(zipPath, entryOrName, {
  maxUncompressedBytes = DEFAULT_MAX_PAGE_BYTES,
  allowedExts = null,
  caseInsensitive = false,
  signal = null
} = {}) {
  const handle = await openZipEntryStream(zipPath, entryOrName, {
    maxUncompressedBytes,
    allowedExts,
    caseInsensitive
  });
  const buffer = await collectStreamToBuffer(handle, signal);
  return {
    entry: handle.entry,
    toc: handle.toc,
    buffer
  };
}

/**
 * 零落盘打开单页图片流（严格执行 64 MB 头部预检 + 解压实时字节计费熔断防 ZIP 炸弹）
 */
export async function openZipPageStream(zipPath, pageIndex, {
  maxUncompressedBytes = DEFAULT_MAX_PAGE_BYTES
} = {}) {
  const idx = Number(pageIndex);
  if (!Number.isInteger(idx) || idx < 0) {
    throw createZipError('非法页码参数', 'ZIP_BAD_PAGE', 400);
  }
  const toc = await getOrParseZipToc(zipPath);
  const rawPages = toc.allEntries.filter((e) => MANGA_IMAGE_EXTS.has(e.ext));
  rawPages.sort((a, b) => compareZipEntryPaths(a.name, b.name));

  if (idx >= rawPages.length) {
    throw createZipError(`页码越界（共 ${rawPages.length} 页）`, 'ZIP_PAGE_OUT_OF_RANGE', 404);
  }
  const page = {
    index: idx,
    ...rawPages[idx],
    mime: IMAGE_MIME_MAP[rawPages[idx].ext]
  };
  const publicToc = {
    path: toc.path,
    fileSize: toc.fileSize,
    mtimeMs: toc.mtimeMs,
    isZip64: toc.isZip64,
    cdOffset: toc.cdOffset,
    device: toc.device,
    inode: toc.inode,
    ctimeMs: toc.ctimeMs,
    totalEntries: toc.totalEntries,
    pageCount: rawPages.length,
    pages: rawPages.map((p, index) => ({ index, ...p, mime: IMAGE_MIME_MAP[p.ext] })),
    cacheHit: toc.cacheHit
  };

  return openParsedZipEntryStream(toc, rawPages[idx], {
    maxUncompressedBytes,
    extraResult: {
      page,
      toc: publicToc,
      mime: page.mime
    }
  });
}

/**
 * 零落盘提取单页完整图片字节（内部基于 openZipPageStream 实时流式熔断，支持外部中断信号）
 */
export async function readZipPageBuffer(zipPath, pageIndex, {
  maxUncompressedBytes = DEFAULT_MAX_PAGE_BYTES,
  signal = null
} = {}) {
  const handle = await openZipPageStream(zipPath, pageIndex, { maxUncompressedBytes });
  const buffer = await collectStreamToBuffer(handle, signal);
  return {
    page: handle.page,
    toc: handle.toc,
    mime: handle.mime,
    buffer
  };
}
