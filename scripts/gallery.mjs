/**
 * 个人图书馆 V2.2 画廊专精索引引擎（零第三方依赖）
 * - 完全解耦主 items 表与离线 HTML 体积预算：生成独立轻量 data/gallery-index.json
 * - 毫秒级纯 Node 图片头尺寸探测（JPEG/JFIF + EXIF Orientation、PNG、WebP、GIF、BMP、HEIC/AVIF）
 * - 画师与作品集一等展区：
 *   1) 直接含图的 ZIP 画集（如 Karl_Johnson_画集.zip、轻音少女_官方、同人素材.zip）：零解压流式读页与封面
 *   2) 内嵌多卷压缩包合集（如 村田莲尔_原画插画等作品.zip）：读取 ZIP/ZIP64 中央目录列出全部子卷并支持唤起 NeeView
 *   3) 未来新增普通画师子文件夹：自动识别为独立画册
 * - 动态壁纸 Wallpaper Engine 仅提取 wallpaper_catalog.json 摘要卡片，绝不把 7,000+ 零碎素材混入静图流
 * - 严格复用门户隐私防线（isPrivacyPath）与跨盘抗漂移相对路径（gallery-asset::*）
 */

import {
  trackWorkbenchSources,
  tryReadWorkbenchSnapshot,
  resolveSourceDiskUid,
  buildWorkbenchFallbackMountMap,
  resolveWorkbenchSourceRoot
} from './guard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import {
  winNaturalCompare,
  writeFileAtomic
} from './lib-utils.mjs';
import {
  discoverDrives,
  normalizeRelPath,
  normalizeRelPathKey,
  resolveDiskPath
} from './disk-id.mjs';
import {
  listZipImagePages
} from './zip-reader.mjs';

import {
  WE_SCENE_PREVIEW_DIR_REL,
  buildWeScenePreviewFileName,
  buildWeScenePreviewRelPath
} from './we-capture.mjs';

export const GALLERY_INDEX_SCHEMA = '2.3.2';

export const GALLERY_IMAGE_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.jfif', '.avif', '.heic'
]);

export const GALLERY_BROWSER_DIRECT_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.jfif', '.avif'
]);

export const GALLERY_MIME_MAP = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic'
});

export const GALLERY_VIDEO_MIME_MAP = Object.freeze({
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska'
});

const GALLERY_WE_VIDEO_EXTS = new Set(Object.keys(GALLERY_VIDEO_MIME_MAP));
const GALLERY_WE_BLOCKED_ENTRY_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.ps1', '.vbs', '.vbe', '.scr', '.lnk', '.pif', '.jar', '.msix'
]);

export const GALLERY_WE_WEB_MIME_MAP = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8'
});

export const GALLERY_PRESET_TAGS = Object.freeze([
  { id: 'Fantasy', label: 'Fantasy 奇幻' },
  { id: 'Sci-Fi', label: 'Sci-Fi 科幻' },
  { id: 'Cyberpunk', label: 'Cyberpunk 赛博朋克' },
  { id: 'Horror', label: 'Horror 暗黑恐怖' },
  { id: 'Fan Art', label: 'Fan Art 同人二创' },
  { id: 'Stylized', label: 'Stylized 风格化' },
  { id: 'Realism', label: 'Realism 写实' },
  { id: 'Concept', label: 'Concept 概念设定' },
  { id: 'Landscape', label: 'Landscape 风景绘景' },
  { id: 'Character', label: 'Character 角色立绘' }
]);

export const GALLERY_HALL_DEFS = Object.freeze([
  { id: 'artists', label: '作品集、设定集', desc: '整本画册、设定集、原画集与专题合集（一等展区）' },
  { id: 'art', label: '视觉艺术', desc: 'ArtStation 8 大馆 × 28 商业频道精分典藏' },
  { id: 'wallpapers', label: '壁纸库', desc: '电脑多档壁纸、手机竖屏壁纸' },
  { id: 'wallpaper-engine', label: '动态壁纸', desc: 'Wallpaper Engine 离线防下架冷备（场景 / 视频 / 网页）' },
  { id: 'daily', label: '日常与实用', desc: '头像、梗图表情包、游戏相关与纪念归档' },
  { id: 'ai', label: 'AI 生成', desc: 'Generative AI 视觉实验与作品存档' },
  { id: 'staging', label: '暂存区', desc: '待归入照片库与待确认清理（默认隐藏）' }
]);

const ARCHIVE_EXTS = new Set(['.zip', '.cbz', '.7z', '.rar', '.pdf']);
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_FILE_HEADER_SIG = 0x02014b50;

export function makeGalleryAssetId(diskUid, relPath) {
  const key = `${String(diskUid || '').toLowerCase()}::${normalizeRelPathKey(relPath)}`;
  return 'ga-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 14);
}

export function makeArtistCollectionId(diskUid, relPath) {
  const key = `${String(diskUid || '').toLowerCase()}::${normalizeRelPathKey(relPath)}`;
  return 'ac-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 14);
}

export function makeArtistPageAssetId(collectionId, pageIndex) {
  return `${collectionId}-p${pageIndex}`;
}

export function buildGalleryAssetWorkKey(relPath) {
  return `gallery-asset::${normalizeRelPathKey(relPath)}`;
}

export function buildArtistPageWorkKey(zipRelPath, entryName) {
  const cleanEntry = String(entryName || '').replace(/\\/g, '/').trim().toLowerCase();
  return `gallery-asset::${normalizeRelPathKey(zipRelPath)}::${cleanEntry}`;
}

export function isGalleryAssetWorkKey(workKey) {
  return typeof workKey === 'string' && workKey.startsWith('gallery-asset::');
}

export function stripLeadingNumber(name) {
  const s = String(name || '').trim();
  // 保护四位年份开头的日期名称（如 2009.10.01、2010.08.03贵州旅游、2015.04），避免误当成排序编号裁掉
  if (/^(?:19|20)\d{2}\./.test(s)) return s;
  return s.replace(/^\d+\./, '').trim();
}

export function normalizeGalleryTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawTags) {
    const clean = String(item || '').trim().replace(/[\x00-\x1f]/g, '').slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 24) break;
  }
  return out;
}

export function extractGalleryMarkView(rawMark) {
  if (!rawMark || typeof rawMark !== 'object') {
    return { starred: false, tags: [], note: '', updatedAtMs: 0 };
  }
  const pos = rawMark.lastPosition && typeof rawMark.lastPosition === 'object' ? rawMark.lastPosition : {};
  const tags = normalizeGalleryTags(pos.galleryTags);
  return {
    starred: Boolean(rawMark.starred),
    tags,
    note: typeof rawMark.note === 'string' ? rawMark.note : '',
    updatedAtMs: Number(rawMark.updatedAtMs || 0)
  };
}

export function isEffectiveGalleryMark(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(view.starred || (Array.isArray(view.tags) && view.tags.length > 0) || (view.note && view.note.trim()));
}

export function computeResolutionTier(width, height) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (w <= 0 || h <= 0) return 'unknown';
  const maxSide = Math.max(w, h);
  const pixels = w * h;
  if (maxSide >= 3840 || pixels >= 7800000) return '4k+';
  if (maxSide >= 2560 || pixels >= 3400000) return '2k';
  if (maxSide >= 1920 || pixels >= 1750000) return '1080p';
  return 'sd';
}

export function computeOrientation(width, height) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (w <= 0 || h <= 0) return 'unknown';
  const ratio = w / h;
  if (ratio >= 2.05) return 'ultrawide';
  if (ratio >= 1.15) return 'landscape';
  if (ratio <= 1 / 1.15) return 'portrait';
  return 'square';
}

export function extractAssetYear(name, mtimeMs) {
  const currentMax = new Date().getFullYear() + 1;
  if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
    const y = new Date(mtimeMs).getFullYear();
    if (y >= 1995 && y <= currentMax) return y;
  }
  const m = String(name || '').match(/(?:^|[^0-9])(20[0-2][0-9])(?:[^0-9]|$)/);
  if (m) {
    const y = Number(m[1]);
    if (y >= 2000 && y <= currentMax) return y;
  }
  return 0;
}

/**
 * 判定画廊顶层子目录是否为「作品集 / 画师 / 设定集」一等展区：
 * - 优先按 2. 编号前缀识别（兼容 2.画师与作品集、2.作品集、设定集等用户自定义中文后缀）
 * - 亦兼容无其他编号前缀时的常见中文命名
 */
export function isArtistsCollectionTopDir(dirName) {
  const s = String(dirName || '').trim();
  if (!s) return false;
  if (/^2\./.test(s)) return true;
  if (/^(?:[01345]\.|_)/.test(s)) return false;
  return /画师与作品集|作品集|设定集/.test(s);
}

export function classifyGalleryRelSegments(segments = []) {
  const segs = segments.filter(Boolean);
  const top = segs[0] || '';
  const topLower = top.toLowerCase();
  const joined = segs.join('/');
  const joinedLower = joined.toLowerCase();

  const mature =
    segs.some((s) => /福利向|mature\s*content|nsfw/i.test(s));
  const frozenArchive =
    segs.some((s) => s.includes('以前的一些') && s.includes('不想分类'));
  const staging =
    top.startsWith('_待归入照片库') || top.startsWith('_待确认清理') || top.startsWith('0.');

  let hall = 'other';
  let artHall = '';
  let artChannel = '';
  let subGroup = segs[1] || '';

  if (staging) {
    hall = 'staging';
    subGroup = top;
  } else if (top.startsWith('1.') || topLower.includes('artstation')) {
    hall = 'art';
    artHall = segs[1] || '';
    artChannel = segs[2] || '';
    subGroup = artHall || top;
  } else if (isArtistsCollectionTopDir(top)) {
    hall = 'artists';
    subGroup = segs[1] || '';
  } else if (top.startsWith('3.') || top.includes('壁纸库')) {
    hall = 'wallpapers';
    subGroup = segs[1] || '';
    if (segs[2] && segs[1] && segs[1].includes('电脑壁纸')) {
      subGroup = `${stripLeadingNumber(segs[1])} · ${stripLeadingNumber(segs[2])}`;
    }
  } else if (top.startsWith('4.')) {
    hall = 'daily';
    subGroup = segs[1] || '';
  } else if (top.startsWith('5.') || topLower.includes('generative ai')) {
    hall = 'ai';
    subGroup = segs[1] || 'AI 生成';
  }

  return {
    hall,
    topHall: top,
    subGroup,
    artHall,
    artChannel,
    mature,
    frozenArchive,
    staging
  };
}

// =========================================================================
// 纯 Node 零依赖图片头尺寸探测器（毫秒级，不解码像素）
// =========================================================================

function readExifOrientationFromApp1(buf, start, length) {
  try {
    if (start + 14 > buf.length || length < 14) return 1;
    if (buf.toString('ascii', start, start + 6) !== 'Exif\0\0') return 1;
    const tiffStart = start + 6;
    const endian = buf.toString('ascii', tiffStart, tiffStart + 2);
    const le = endian === 'II';
    if (!le && endian !== 'MM') return 1;
    const u16 = (off) => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
    const u32 = (off) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
    if (u16(tiffStart + 2) !== 42) return 1;
    const ifd0Offset = u32(tiffStart + 4);
    const ifd0 = tiffStart + ifd0Offset;
    if (ifd0 + 2 > buf.length) return 1;
    const count = u16(ifd0);
    for (let i = 0; i < count; i++) {
      const entry = ifd0 + 2 + i * 12;
      if (entry + 12 > buf.length) break;
      if (u16(entry) === 0x0112) {
        return u16(entry + 8);
      }
    }
  } catch {}
  return 1;
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let orientation = 1;
  while (offset + 4 <= buf.length) {
    while (offset < buf.length && buf[offset] !== 0xff) offset++;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) break;
    if (marker === 0xe1 && offset + segLen <= buf.length) {
      const ori = readExifOrientationFromApp1(buf, offset + 2, segLen - 2);
      if (ori >= 1 && ori <= 8) orientation = ori;
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 7 > buf.length) break;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) {
        const swap = orientation >= 5 && orientation <= 8;
        return { width: swap ? height : width, height: swap ? width : height };
      }
      break;
    }
    offset += segLen;
  }
  return null;
}

function parsePngDimensions(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function parseGifDimensions(buf) {
  if (buf.length < 10) return null;
  const sig = buf.toString('ascii', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function parseBmpDimensions(buf) {
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const width = Math.abs(buf.readInt32LE(18));
  const height = Math.abs(buf.readInt32LE(22));
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function parseWebpDimensions(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && buf.length >= 30) {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function parseIsoBmffDimensions(buf) {
  // HEIC / AVIF: 扫描 ispe (Image Spatial Extents) box
  if (buf.length < 24 || buf.toString('ascii', 4, 8) !== 'ftyp') return null;
  const needle = Buffer.from('ispe', 'ascii');
  let pos = 0;
  let best = null;
  while (pos < buf.length - 16) {
    const idx = buf.indexOf(needle, pos);
    if (idx < 4 || idx + 16 > buf.length) break;
    const boxSize = buf.readUInt32BE(idx - 4);
    if (boxSize >= 20 && boxSize <= 64) {
      const w = buf.readUInt32BE(idx + 8);
      const h = buf.readUInt32BE(idx + 12);
      if (w > 0 && h > 0 && w <= 65536 && h <= 65536) {
        if (!best || w * h > best.width * best.height) {
          best = { width: w, height: h };
        }
      }
    }
    pos = idx + 4;
  }
  return best;
}

export function probeImageDimensionsFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
  return (
    parsePngDimensions(buf) ||
    parseJpegDimensions(buf) ||
    parseWebpDimensions(buf) ||
    parseGifDimensions(buf) ||
    parseBmpDimensions(buf) ||
    parseIsoBmffDimensions(buf) ||
    null
  );
}

export function probeImageDimensionsSync(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const first = Buffer.allocUnsafe(65536);
    const n1 = fs.readSync(fd, first, 0, first.length, 0);
    if (n1 <= 0) return null;
    const slice1 = first.subarray(0, n1);
    const dim1 = probeImageDimensionsFromBuffer(slice1);
    if (dim1) return dim1;
    // 部分带超大 ICC/XMP 头的 JPEG 或 HEIC 需要再多读一点
    if (n1 === first.length) {
      const bigger = Buffer.allocUnsafe(262144);
      slice1.copy(bigger, 0);
      const n2 = fs.readSync(fd, bigger, n1, bigger.length - n1, n1);
      if (n2 > 0) {
        return probeImageDimensionsFromBuffer(bigger.subarray(0, n1 + n2));
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// =========================================================================
// 画师 ZIP 中央目录只读扫描（用于识别内嵌 .7z/.rar/.pdf 多卷画册合集）
// =========================================================================

function decodeZipName(rawBytes, flags) {
  if ((flags & 0x0800) !== 0) return rawBytes.toString('utf8');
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

async function readExactAt(fh, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, position + off);
    if (bytesRead <= 0) break;
    off += bytesRead;
  }
  return buf.subarray(0, off);
}

export async function listZipContainedArchives(zipPath, maxItems = 200) {
  let fh = null;
  try {
    fh = await fs.promises.open(zipPath, 'r');
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 22) return [];
    const tailLen = Math.min(fileSize, 65557);
    const tail = await readExactAt(fh, tailLen, fileSize - tailLen);
    let eocdOff = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tail.length) {
          eocdOff = i;
          break;
        }
      }
    }
    if (eocdOff < 0) return [];

    let cdSize = tail.readUInt32LE(eocdOff + 12);
    let cdOffset = tail.readUInt32LE(eocdOff + 16);
    let totalEntries = tail.readUInt16LE(eocdOff + 10);

    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || totalEntries === 0xffff) {
      const locOff = eocdOff - 20;
      if (locOff >= 0 && tail.readUInt32LE(locOff) === ZIP64_EOCD_LOCATOR_SIG) {
        const z64Off = Number(tail.readBigUInt64LE(locOff + 8));
        const z64 = await readExactAt(fh, 56, z64Off);
        if (z64.length >= 56 && z64.readUInt32LE(0) === ZIP64_EOCD_SIG) {
          totalEntries = Number(z64.readBigUInt64LE(32));
          cdSize = Number(z64.readBigUInt64LE(40));
          cdOffset = Number(z64.readBigUInt64LE(48));
        }
      }
    }

    if (cdSize <= 0 || cdSize > 32 * 1024 * 1024 || cdOffset + cdSize > fileSize) return [];
    const cdBuf = await readExactAt(fh, cdSize, cdOffset);
    const out = [];
    let p = 0;
    for (let i = 0; i < totalEntries && p + 46 <= cdBuf.length; i++) {
      if (cdBuf.readUInt32LE(p) !== CD_FILE_HEADER_SIG) break;
      const flags = cdBuf.readUInt16LE(p + 8);
      let uncompSize = cdBuf.readUInt32LE(p + 24);
      const nameLen = cdBuf.readUInt16LE(p + 28);
      const extraLen = cdBuf.readUInt16LE(p + 30);
      const commentLen = cdBuf.readUInt16LE(p + 32);
      const nameStart = p + 46;
      const extraStart = nameStart + nameLen;
      const nextP = extraStart + extraLen + commentLen;
      if (nextP > cdBuf.length) break;

      if (uncompSize === 0xffffffff && extraLen >= 12) {
        let ep = extraStart;
        const epEnd = extraStart + extraLen;
        while (ep + 4 <= epEnd) {
          const eid = cdBuf.readUInt16LE(ep);
          const esz = cdBuf.readUInt16LE(ep + 2);
          if (eid === 0x0001 && esz >= 8 && ep + 4 + 8 <= epEnd) {
            uncompSize = Number(cdBuf.readBigUInt64LE(ep + 4));
            break;
          }
          ep += 4 + esz;
        }
      }

      const rawName = decodeZipName(cdBuf.subarray(nameStart, extraStart), flags).replace(/\\/g, '/').trim();
      if (rawName && !rawName.endsWith('/') && !rawName.includes('__MACOSX')) {
        const ext = path.extname(rawName).toLowerCase();
        if (ARCHIVE_EXTS.has(ext)) {
          out.push({
            name: path.basename(rawName),
            relName: rawName,
            ext,
            sizeBytes: uncompSize
          });
        }
      }
      p = nextP;
    }
    out.sort((a, b) => winNaturalCompare(a.relName, b.relName));
    return out.slice(0, maxItems);
  } catch {
    return [];
  } finally {
    if (fh) {
      try { await fh.close(); } catch {}
    }
  }
}

// =========================================================================
// 核心画廊扫描器（增量复用缓存、跨盘无关、隐私隔离）
// =========================================================================

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function isSafeRelativeSubPath(sub) {
  if (typeof sub !== 'string') return false;
  const s = sub.trim();
  if (!s || /[\x00-\x1f:]/.test(s) || /^[\\/]/.test(s)) return false;
  const segs = s.split(/[\\/]+/);
  if (segs.length === 0) return false;
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

function joinSafeRelPath(baseRel, ...parts) {
  const segs = [];
  for (const part of [baseRel, ...parts]) {
    if (!part) continue;
    for (const s of String(part).split(/[\\/]+/)) {
      if (s) segs.push(s);
    }
  }
  return segs.join('\\');
}

function readWallpaperEngineSummary(weDirAbs, weRelPath, diskUid, driveCode, diskRoot = '', blocked = () => false) {
  const catalogPath = path.join(weDirAbs, 'wallpaper_catalog.json');
  const htmlPath = path.join(weDirAbs, '0.动态壁纸离线索引.html');
  const catalog = blocked(catalogPath) ? null : readJsonSafe(catalogPath, null);
  const rawItems = Array.isArray(catalog)
    ? catalog
    : (Array.isArray(catalog?.items) ? catalog.items : []);
  const normalizedItems = [];

  // 一次轻量 readdir 探测已缓存的 2K 实景预览视频（位于 <diskRoot>\0.个人图书馆门户\data\we-scene-previews）
  const scenePreviewSizes = new Map();
  if (diskRoot) {
    const previewDirAbs = path.join(diskRoot, ...WE_SCENE_PREVIEW_DIR_REL.split(/[\\/]+/));
    try {
      if (fs.existsSync(previewDirAbs)) {
        for (const ent of fs.readdirSync(previewDirAbs, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.mp4')) continue;
          try {
            const st = fs.statSync(path.join(previewDirAbs, ent.name));
            if (st.size >= 32 * 1024) {
              scenePreviewSizes.set(ent.name.toLowerCase(), st.size);
            }
          } catch {}
        }
      }
    } catch {}
  }

  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    if (!it || typeof it !== 'object') continue;
    const workshopId = String(it.workshop_id || it.workshopId || it.id || `item-${i}`).trim();
    const folderName = String(it.folder_name || it.folderName || '').trim();
    if (!isSafeRelativeSubPath(folderName)) continue;
    const itemRoot = path.join(weDirAbs,folderName);
    if (blocked(itemRoot)) continue;
    const related = [it.preview_rel || it.previewRel, it.entry_file || it.entryFile, 'project.json'];
    if (related.some(p => p && isSafeRelativeSubPath(String(p)) && blocked(path.join(itemRoot,String(p))))) continue;

    const t = String(it.display_type || it.raw_type || it.type || 'other').toLowerCase();

    const rating = String(it.content_rating || it.contentrating || 'Unrated').trim() || 'Unrated';
    const mature = Boolean(it.mature) || /mature|adult|nsfw|questionable/i.test(rating);

    const sizeBytes = Number(it.total_bytes || it.sizeBytes || 0);

    const tags = Array.isArray(it.tags)
      ? it.tags.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12)
      : [];

    const playlists = Array.isArray(it.playlists)
      ? it.playlists.map((x) => String(x || '').trim()).filter(Boolean)
      : [];

    const folderRelPath = joinSafeRelPath(weRelPath, folderName);

    let previewRelPath = null;
    let previewExt = '';
    const rawPreview = String(it.preview_rel || it.previewRel || '').trim();
    if (rawPreview && isSafeRelativeSubPath(rawPreview)) {
      const pExt = path.extname(rawPreview).toLowerCase();
      if (GALLERY_IMAGE_EXTS.has(pExt)) {
        const candidateAbs = path.join(weDirAbs, folderName, ...rawPreview.split(/[\\/]+/));
        if (fs.existsSync(candidateAbs)) {
          previewRelPath = joinSafeRelPath(folderRelPath, rawPreview);
          previewExt = pExt;
        }
      }
    }

    let videoRelPath = null;
    let videoExt = '';
    let webEntryRelPath = null;
    let projectRelPath = null;
    const rawEntry = String(it.entry_file || it.entryFile || '').trim();
    if (t === 'video' && rawEntry && isSafeRelativeSubPath(rawEntry)) {
      const vExt = path.extname(rawEntry).toLowerCase();
      if (GALLERY_WE_VIDEO_EXTS.has(vExt)) {
        const candidateAbs = path.join(weDirAbs, folderName, ...rawEntry.split(/[\\/]+/));
        if (fs.existsSync(candidateAbs)) {
          videoRelPath = joinSafeRelPath(folderRelPath, rawEntry);
          videoExt = vExt;
        }
      }
    }
    if (t === 'web' && rawEntry && isSafeRelativeSubPath(rawEntry)) {
      const wExt = path.extname(rawEntry).toLowerCase();
      if (wExt === '.html' || wExt === '.htm') {
        const candidateAbs = path.join(weDirAbs, folderName, ...rawEntry.split(/[\\/]+/));
        if (fs.existsSync(candidateAbs)) {
          webEntryRelPath = joinSafeRelPath(folderRelPath, rawEntry);
        }
      }
    }
    if (t !== 'application') {
      const projectAbs = path.join(weDirAbs, folderName, 'project.json');
      if (fs.existsSync(projectAbs)) {
        const projMeta = readJsonSafe(projectAbs, null);
        const projFile = String(projMeta?.file || rawEntry || '').trim();
        const projFileExt = projFile ? path.extname(projFile).toLowerCase() : '';
        if (!GALLERY_WE_BLOCKED_ENTRY_EXTS.has(projFileExt)) {
          projectRelPath = joinSafeRelPath(folderRelPath, 'project.json');
        }
      }
    }

    const latestSec = Number(it.latest_mtime || 0);
    const mtimeMs = Number.isFinite(latestSec) && latestSec > 0
      ? (latestSec > 1e12 ? Math.round(latestSec) : Math.round(latestSec * 1000))
      : 0;

    const descRaw = String(it.description || '').replace(/\r\n/g, '\n').trim();
    const description = descRaw.length > 600 ? (descRaw.slice(0, 600) + '…') : descRaw;

    let scenePreviewRelPath = null;
    let scenePreviewSizeBytes = 0;
    if (!videoRelPath && t !== 'application') {
      const expectedName = buildWeScenePreviewFileName(workshopId, folderRelPath);
      const cachedSz = scenePreviewSizes.get(expectedName.toLowerCase()) || 0;
      if (cachedSz > 0) {
        scenePreviewRelPath = buildWeScenePreviewRelPath(workshopId, folderRelPath);
        scenePreviewSizeBytes = cachedSz;
      }
    }

    normalizedItems.push({
      id: `we-${workshopId}`,
      workshopId,
      workKey: `gallery-asset::we::${workshopId.toLowerCase()}`,
      diskUid,
      drive: driveCode,
      title: String(it.title || folderName).trim() || workshopId,
      folderName,
      folderRelPath,
      type: t,
      rating,
      mature,
      tags,
      playlists,
      description,
      previewRelPath,
      previewExt,
      videoRelPath,
      videoExt,
      scenePreviewRelPath,
      scenePreviewSizeBytes,
      hasScenePreview: Boolean(scenePreviewRelPath),
      webEntryRelPath,
      projectRelPath,
      sizeBytes,
      fileCount: Number(it.file_count || 0),
      mtimeMs,
      hasExecutable: Boolean(it.has_executable),
      steamUrl: typeof it.steam_url === 'string' && /^https:\/\/steamcommunity\.com\//i.test(it.steam_url)
        ? it.steam_url
        : ''
    });
  }

  normalizedItems.sort((a, b) => winNaturalCompare(a.title, b.title));
  return summarizeWallpapers({
    diskUid,
    drive: driveCode,
    relPath: weRelPath,
    indexHtmlRelPath: !blocked(htmlPath) && fs.existsSync(htmlPath) ? `${weRelPath}\\0.动态壁纸离线索引.html` : null,
    items: normalizedItems
  });
}

// 锁定时按实际可见条目重算，避免沿用包含隐藏作品的标签和播放列表。
export function summarizeWallpapers(view) {
  const byType = Object.create(null);
  const playlistsSet = new Set();
  const tagsCount = Object.create(null);
  let matureCount = 0, totalBytes = 0, sceneCount = 0, scenePreviewCount = 0;
  for (const item of view.items) {
    const t = item.type || 'other';
    byType[t] = (byType[t] || 0) + 1;
    if (item.mature) matureCount++;
    if (Number.isFinite(item.sizeBytes) && item.sizeBytes > 0) totalBytes += item.sizeBytes;
    if (t === 'scene') {
      sceneCount++;
      if (item.scenePreviewRelPath) scenePreviewCount++;
    }
    for (const tag of item.tags || []) tagsCount[tag] = (tagsCount[tag] || 0) + 1;
    for (const list of item.playlists || []) playlistsSet.add(list);
  }
  const topTags = Object.entries(tagsCount)
    .sort((a, b) => b[1] - a[1] || winNaturalCompare(a[0], b[0]))
    .slice(0, 24)
    .map(([name, count]) => ({ name, count }));

  return {
    ...view,
    totalCount: view.items.length,
    totalBytes,
    matureCount,
    sceneCount,
    scenePreviewCount,
    byType,
    playlists: Array.from(playlistsSet).sort(winNaturalCompare),
    topTags
  };
}

function getGallerySourcesFromConfig(config) {
  const cat = (config?.categories || []).find((c) => c && c.id === 'gallery');
  if (!cat || !Array.isArray(cat.sources)) return [];
  return cat.sources.map((src) => ({
    ...src,
    diskUid: resolveSourceDiskUid(src, config)
  }));
}

// 无主扫描结果的独立命令须自行确认配对盘，不能为此创建身份文件。
export function discoverWorkbenchMounts(config, mountedDrives = null) {
  if (!config?.libraryId && mountedDrives == null) return null;
  return discoverDrives({
    paired: Boolean(config?.libraryId), configDrives: config?.drives || [], mountedDrives, autoIssueIdentity: false
  }).mountMap;
}

export function buildFallbackMountMap(config, mounts = null) {
  return buildWorkbenchFallbackMountMap(config, mounts);
}

export function resolveGalleryDiskPath(diskUid, relPath, config, mounts = null) {
  const effectiveMounts = buildWorkbenchFallbackMountMap(config, mounts);
  return resolveDiskPath(diskUid, relPath, effectiveMounts);
}

function resolveSourceRoot(src, config, mounts) {
  const resolved = resolveWorkbenchSourceRoot(src, config, mounts);
  if (!resolved) return { online: false, drive: String(src.drive || '').toUpperCase(), rootDir: null };
  const online = Boolean(resolved.absRoot && fs.existsSync(resolved.absRoot));
  return {
    online,
    drive: resolved.drive,
    diskRoot: resolved.diskRoot,
    rootDir: resolved.absRoot
  };
}

export async function scanGalleryIndex({
  config,
  portalRoot,
  mounts = null,
  previousIndex = null,
  forceReprobe = false,
  readCurrentConfig = null,
  writeToDisk = true
} = {}) {
  const t0 = Date.now();
  const sources = getGallerySourcesFromConfig(config);
  const scan = trackWorkbenchSources(config, 'gallery', sources);
  const { data: prev, error: prevReadError } = tryReadWorkbenchSnapshot(
    portalRoot,
    'gallery',
    GALLERY_INDEX_SCHEMA,
    'assets',
    previousIndex
  );

  // 全量扫描不复用在线解析结果。prev 仍供离线盘保留目录。
  const reusable = forceReprobe || !scan.trusted(prev) ? null : prev;
  const prevAssetByKey = new Map();
  for (const a of reusable?.assets || []) {
    if (a && a.diskUid && a.relPath) {
      prevAssetByKey.set(`${a.diskUid}::${normalizeRelPathKey(a.relPath)}`, a);
    }
  }
  const prevArtistByKey = new Map();
  for (const c of reusable?.artistCollections || []) {
    if (c && c.diskUid && c.relPath) {
      prevArtistByKey.set(`${c.diskUid}::${normalizeRelPathKey(c.relPath)}`, c);
    }
  }

  const assets = [];
  const artistCollections = [];
  let wallpaperEngine = null;
  let reusedCount = 0;
  let probedCount = 0;

  for (const src of sources) {
    const { drive, diskRoot, rootDir } = resolveSourceRoot(src, config, mounts);
    if (!scan.start(src, rootDir)) continue;
    const startAt = assets.length, collectionsAt = artistCollections.length, priorWallpaper = wallpaperEngine;
    const baseRel = normalizeRelPath(src.path || '') || '';

    const walkDir = async (absDir, relSegments) => {
      if (scan.blocked(absDir)) return;
      let entries;
      try {
        entries = await fs.promises.readdir(absDir, { withFileTypes: true });
      } catch {
        scan.fail();
        return;
      }

      entries.sort((a, b) => winNaturalCompare(a.name, b.name));

      for (const ent of entries) {
        if (ent.name.startsWith('.') && ent.name !== '.nomedia') continue;
        const fullPath = path.join(absDir, ent.name);
        if (scan.blocked(fullPath)) continue;

        const nextSegs = [...relSegments, ent.name];
        const relPathFromDisk = normalizeRelPath(baseRel ? `${baseRel}/${nextSegs.join('/')}` : nextSegs.join('/'));
        if (!relPathFromDisk) continue;

        // 1) 动态壁纸目录：只读摘要卡片，不递归 7,000+ 零碎素材
        if (ent.isDirectory() && ent.name.includes('动态壁纸_WallpaperEngine')) {
          wallpaperEngine = readWallpaperEngineSummary(fullPath, relPathFromDisk, src.diskUid, drive, diskRoot, scan.blocked);
          continue;
        }

        // 2) 画师与作品集/设定集一等展区：顶层子目录 / ZIP 画册独立纳管（兼容 2.画师与作品集 / 2.作品集、设定集等改名）
        if (relSegments.length === 1 && isArtistsCollectionTopDir(relSegments[0])) {
          let st;
          try { st = await fs.promises.stat(fullPath); } catch { scan.fail(); continue; }
          const mtimeMs = Math.round(st.mtimeMs);
          const cacheKey = `${src.diskUid}::${normalizeRelPathKey(relPathFromDisk)}`;
          const ext = path.extname(ent.name).toLowerCase();

          if (ent.isFile() && (ext === '.zip' || ext === '.cbz')) {
            const cached = prevArtistByKey.get(cacheKey);
            if (cached && cached.kind === 'zip' && cached.mtimeMs === mtimeMs && cached.sizeBytes === st.size) {
              artistCollections.push({ ...cached, drive, offline: false });
              reusedCount++;
              continue;
            }
            const colId = makeArtistCollectionId(src.diskUid, relPathFromDisk);
            let directPages = [];
            let subFolders = [];
            try {
              const info = await listZipImagePages(fullPath);
              directPages = info.pages || [];
              const folderCounts = new Map();
              for (const pg of directPages) {
                const folder = pg.name.includes('/') ? pg.name.slice(0, pg.name.lastIndexOf('/')) : '(根目录)';
                folderCounts.set(folder, (folderCounts.get(folder) || 0) + 1);
              }
              subFolders = Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count }));
            } catch {
              directPages = [];
            }

            const nestedArchives = directPages.length === 0
              ? await listZipContainedArchives(fullPath)
              : [];

            const title = ent.name.replace(/\.(zip|cbz)$/i, '').replace(/_/g, ' ').trim();
            const isZipPathMature = /福利向|mature|nsfw/i.test(nextSegs.join('/'));
            const mappedPages = directPages.map((pg, idx) => ({
              index: idx,
              id: makeArtistPageAssetId(colId, idx),
              workKey: buildArtistPageWorkKey(relPathFromDisk, pg.name),
              name: path.basename(pg.name),
              entryName: pg.name,
              folder: pg.name.includes('/') ? pg.name.slice(0, pg.name.lastIndexOf('/')) : '',
              sizeBytes: Number(pg.uncompressedSize || 0),
              mature: isZipPathMature || /福利向|mature|nsfw/i.test(pg.name)
            }));
            const isZipMature = isZipPathMature || (mappedPages.length > 0 && mappedPages.every((pg) => pg.mature));
            artistCollections.push({
              id: colId,
              workKey: buildGalleryAssetWorkKey(relPathFromDisk),
              kind: 'zip',
              mode: directPages.length > 0 ? 'streamable-zip' : 'archive-bundle',
              diskUid: src.diskUid,
              drive,
              name: ent.name,
              title,
              relPath: relPathFromDisk,
              sizeBytes: st.size,
              mtimeMs,
              year: extractAssetYear(ent.name, mtimeMs),
              pageCount: directPages.length,
              coverPageIndex: directPages.length > 0 ? 0 : -1,
              subFolders,
              pages: mappedPages,
              nestedArchives,
              mature: isZipMature
            });
            probedCount++;
            continue;
          }

          if (ent.isDirectory()) {
            // 支持用户把画师画集/设定集以文件夹形式放入 2.作品集、设定集\，并完整统计内部子文件夹标签分类
            const colId = makeArtistCollectionId(src.diskUid, relPathFromDisk);
            const dirImages = [];
            const folderCounts = new Map();
            const walkArtistFolder = async (subAbs, subRelSegs) => {
              if (scan.blocked(subAbs)) return;
              let subEnts;
              try { subEnts = await fs.promises.readdir(subAbs, { withFileTypes: true }); } catch { scan.fail(); return; }
              subEnts.sort((a, b) => winNaturalCompare(a.name, b.name));
              for (const se of subEnts) {
                const sf = path.join(subAbs, se.name);
                if (scan.blocked(sf)) continue;
                const sRel = [...subRelSegs, se.name];
                if (se.isDirectory()) {
                  await walkArtistFolder(sf, sRel);
                } else if (se.isFile() && GALLERY_IMAGE_EXTS.has(path.extname(se.name).toLowerCase())) {
                  let sst;
                  try { sst = await fs.promises.stat(sf); } catch { scan.fail(); continue; }
                  const fileRel = normalizeRelPath(baseRel ? `${baseRel}/${sRel.join('/')}` : sRel.join('/'));
                  if (!fileRel) continue;
                  const aid = makeGalleryAssetId(src.diskUid, fileRel);
                  const aKey = `${src.diskUid}::${normalizeRelPathKey(fileRel)}`;
                  const prevA = prevAssetByKey.get(aKey);
                  let width = 0;
                  let height = 0;
                  if (prevA && prevA.mtimeMs === Math.round(sst.mtimeMs) && prevA.sizeBytes === sst.size && prevA.width > 0) {
                    width = prevA.width;
                    height = prevA.height;
                    reusedCount++;
                  } else {
                    const dim = probeImageDimensionsSync(sf);
                    width = dim?.width || 0;
                    height = dim?.height || 0;
                    probedCount++;
                  }
                  const innerDirSegs = subRelSegs.slice(nextSegs.length);
                  const folderLabel = innerDirSegs.length > 0 ? innerDirSegs.join('/') : '(根目录)';
                  folderCounts.set(folderLabel, (folderCounts.get(folderLabel) || 0) + 1);
                  const rec = {
                    id: aid,
                    workKey: buildGalleryAssetWorkKey(fileRel),
                    diskUid: src.diskUid,
                    drive,
                    name: se.name,
                    relPath: fileRel,
                    ext: path.extname(se.name).toLowerCase(),
                    sizeBytes: sst.size,
                    mtimeMs: Math.round(sst.mtimeMs),
                    width,
                    height,
                    tier: computeResolutionTier(width, height),
                    orientation: computeOrientation(width, height),
                    year: extractAssetYear(se.name, sst.mtimeMs),
                    hall: 'artists',
                    topHall: relSegments[0],
                    artistCollectionId: colId,
                    subGroup: folderLabel,
                    artHall: '',
                    artChannel: '',
                    mature: /福利向|mature|nsfw/i.test(sRel.join('/')),
                    frozenArchive: false,
                    staging: false
                  };
                  assets.push(rec);
                  dirImages.push(rec);
                }
              }
            };
            await walkArtistFolder(fullPath, nextSegs);
            const subFolders = Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count }));
            const isFolderMature = /福利向|mature|nsfw/i.test(nextSegs.join('/')) ||
              (dirImages.length > 0 && dirImages.every((x) => x.mature));
            artistCollections.push({
              id: colId,
              workKey: buildGalleryAssetWorkKey(relPathFromDisk),
              kind: 'dir',
              mode: 'folder',
              diskUid: src.diskUid,
              drive,
              name: ent.name,
              title: stripLeadingNumber(ent.name),
              relPath: relPathFromDisk,
              sizeBytes: dirImages.reduce((s, x) => s + x.sizeBytes, 0),
              mtimeMs,
              year: extractAssetYear(ent.name, mtimeMs),
              pageCount: dirImages.length,
              coverAssetId: dirImages[0]?.id || null,
              subFolders,
              pages: [],
              nestedArchives: [],
              mature: isFolderMature
            });
            continue;
          }
          continue;
        }

        if (ent.isDirectory()) {
          await walkDir(fullPath, nextSegs);
          continue;
        }

        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!GALLERY_IMAGE_EXTS.has(ext)) continue;

        let st;
        try { st = await fs.promises.stat(fullPath); } catch { scan.fail(); continue; }
        const mtimeMs = Math.round(st.mtimeMs);
        const cacheKey = `${src.diskUid}::${normalizeRelPathKey(relPathFromDisk)}`;
        const prevAsset = prevAssetByKey.get(cacheKey);

        let width = 0;
        let height = 0;
        if (prevAsset && prevAsset.mtimeMs === mtimeMs && prevAsset.sizeBytes === st.size && prevAsset.width > 0 && prevAsset.height > 0) {
          width = prevAsset.width;
          height = prevAsset.height;
          reusedCount++;
        } else {
          const dim = probeImageDimensionsSync(fullPath);
          width = dim?.width || 0;
          height = dim?.height || 0;
          probedCount++;
        }

        const cls = classifyGalleryRelSegments(nextSegs);
        assets.push({
          id: makeGalleryAssetId(src.diskUid, relPathFromDisk),
          workKey: buildGalleryAssetWorkKey(relPathFromDisk),
          diskUid: src.diskUid,
          drive,
          name: ent.name,
          relPath: relPathFromDisk,
          ext,
          sizeBytes: st.size,
          mtimeMs,
          width,
          height,
          tier: computeResolutionTier(width, height),
          orientation: computeOrientation(width, height),
          year: extractAssetYear(ent.name, mtimeMs),
          ...cls
        });
      }
    };

    await walkDir(rootDir, []);
    if (scan.failed) {
      assets.length = startAt;
      artistCollections.length = collectionsAt;
      wallpaperEngine = priorWallpaper;
    }
  }

  // 拔盘保护：仅在存在离线/失败来源（scan.partial）时依赖历史快照并保护损坏原件；全盘在线直接覆盖自愈
  if (scan.partial) {
    if (prevReadError) throw prevReadError;
    if (prev) {
      scan.checkPrevious(prev);
      for (const a of prev.assets || []) {
        if (scan.retain(a)) {
          assets.push({ ...a, offline: true });
        }
      }
      for (const c of prev.artistCollections || []) {
        if (scan.retain(c) && scan.trusted(prev)) {
          artistCollections.push({ ...c, offline: true });
        }
      }
      if (scan.trusted(prev) && !wallpaperEngine && scan.retain(prev.wallpaperEngine)) {
        wallpaperEngine = { ...prev.wallpaperEngine, offline: true };
      }
    }
  }

  // 汇总统计与筛选词典（排除默认隐藏统计在前端动态算，这里提供全盘统计参考）
  const hallCounts = Object.create(null);
  const artTree = Object.create(null);
  const yearsSet = new Set();
  let matureCount = 0;
  let frozenCount = 0;
  let stagingCount = 0;

  for (const a of assets) {
    hallCounts[a.hall] = (hallCounts[a.hall] || 0) + 1;
    if (a.mature) matureCount++;
    if (a.frozenArchive) frozenCount++;
    if (a.staging) stagingCount++;
    if (a.year > 0) yearsSet.add(a.year);
    if (a.hall === 'art' && a.artHall) {
      if (!artTree[a.artHall]) artTree[a.artHall] = Object.create(null);
      const ch = a.artChannel || '(直属)';
      artTree[a.artHall][ch] = (artTree[a.artHall][ch] || 0) + 1;
    }
  }

  const artChannels = Object.keys(artTree)
    .sort(winNaturalCompare)
    .map((hName) => ({
      hall: hName,
      shortName: stripLeadingNumber(hName),
      total: Object.values(artTree[hName]).reduce((s, n) => s + n, 0),
      channels: Object.keys(artTree[hName])
        .sort(winNaturalCompare)
        .map((cName) => ({
          channel: cName,
          shortName: stripLeadingNumber(cName),
          count: artTree[hName][cName],
          mature: /福利向|mature\s*content/i.test(cName)
        }))
    }));

  const now = new Date();
  const payload = {
    schemaVersion: GALLERY_INDEX_SCHEMA,
    generatedAt: now.toISOString(),
    generatedAtLocal: now.toLocaleString('sv-SE'),
    durationMs: Date.now() - t0,
    reusedCount,
    probedCount,
    presetTags: GALLERY_PRESET_TAGS,
    halls: GALLERY_HALL_DEFS,
    stats: {
      totalAssets: assets.length,
      artistCollectionsCount: artistCollections.length,
      artistStreamablePages: artistCollections.reduce((s, c) => s + ((c.mode === 'streamable-zip' || c.mode === 'folder') ? c.pageCount : 0), 0),
      matureCount,
      frozenCount,
      stagingCount,
      hallCounts
    },
    years: Array.from(yearsSet).sort((a, b) => b - a),
    artChannels,
    artistCollections,
    wallpaperEngine,
    assets
  };
  scan.finish(payload);
  if (readCurrentConfig) scan.verifyConfig(readCurrentConfig());

  if (writeToDisk && portalRoot) {
    const outPath = path.join(portalRoot, 'data', 'gallery-index.json');
    writeFileAtomic(outPath, JSON.stringify(payload), 'utf8');
  }

  return payload;
}

/**
 * 构造画廊上锁态视图：
 * - 过滤全部 mature 资产与动态壁纸并汇总 hiddenMatureWorkKeys；
 * - 对文件夹形态画集（以及混含限制级子目录的流式 ZIP 画集）基于过滤后的公开资产重算 subFolders、pageCount、sizeBytes 与 coverAssetId，
 *   若过滤后无公开页则隐藏该画集，绝不泄露限制级子目录名与页数。
 */
export function filterGalleryIndexForLockedView(indexData) {
  const hiddenMatureWorkKeys = new Set();
  if (!indexData || typeof indexData !== 'object') {
    return { galleryView: indexData, hiddenMatureWorkKeys };
  }

  const safeAssets = [];
  const safeAssetsByCollectionId = new Map();
  for (const a of indexData.assets || []) {
    if (!a) continue;
    if (a.mature) {
      if (a.workKey) hiddenMatureWorkKeys.add(a.workKey);
      continue;
    }
    safeAssets.push(a);
    if (a.artistCollectionId) {
      let list = safeAssetsByCollectionId.get(a.artistCollectionId);
      if (!list) {
        list = [];
        safeAssetsByCollectionId.set(a.artistCollectionId, list);
      }
      list.push(a);
    }
  }

  const safeCollections = [];
  for (const c of indexData.artistCollections || []) {
    if (!c) continue;
    if (c.mature) {
      if (c.workKey) hiddenMatureWorkKeys.add(c.workKey);
      for (const pg of c.pages || []) {
        if (pg?.workKey) hiddenMatureWorkKeys.add(pg.workKey);
      }
      continue;
    }
    if (c.mode === 'folder' || c.kind === 'dir') {
      const pubAssets = safeAssetsByCollectionId.get(c.id) || [];
      if (pubAssets.length === 0) {
        if (c.workKey) hiddenMatureWorkKeys.add(c.workKey);
        continue;
      }
      const folderCounts = new Map();
      let totalSize = 0;
      for (const a of pubAssets) {
        const label = a.subGroup || '(根目录)';
        folderCounts.set(label, (folderCounts.get(label) || 0) + 1);
        totalSize += Number(a.sizeBytes || 0);
      }
      safeCollections.push({
        ...c,
        sizeBytes: totalSize,
        pageCount: pubAssets.length,
        coverAssetId: pubAssets[0]?.id || null,
        subFolders: Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count }))
      });
      continue;
    }
    if (c.mode === 'streamable-zip' && Array.isArray(c.pages) && c.pages.length > 0) {
      const safePages = [];
      let hadMaturePage = false;
      for (const pg of c.pages) {
        const isPgMature = Boolean(pg?.mature) || /福利向|mature|nsfw/i.test(String(pg?.entryName || pg?.folder || ''));
        if (isPgMature) {
          hadMaturePage = true;
          if (pg?.workKey) hiddenMatureWorkKeys.add(pg.workKey);
          continue;
        }
        safePages.push(pg);
      }
      if (hadMaturePage) {
        if (safePages.length === 0) {
          if (c.workKey) hiddenMatureWorkKeys.add(c.workKey);
          continue;
        }
        const folderCounts = new Map();
        for (const pg of safePages) {
          const label = pg.folder || '(根目录)';
          folderCounts.set(label, (folderCounts.get(label) || 0) + 1);
        }
        safeCollections.push({
          ...c,
          pageCount: safePages.length,
          coverPageIndex: safePages[0]?.index ?? 0,
          subFolders: Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count })),
          pages: safePages
        });
        continue;
      }
    }
    safeCollections.push(c);
  }

  const safeArtChannels = (indexData.artChannels || []).map((ah) => {
    const safeChs = (ah.channels || []).filter((ch) => !ch.mature);
    const total = safeChs.reduce((s, ch) => s + Number(ch.count || 0), 0);
    return {
      ...ah,
      total,
      count: total,
      channels: safeChs
    };
  }).filter((ah) => ah.total > 0 || (ah.channels && ah.channels.length > 0));

  const safeWe = indexData.wallpaperEngine
    ? summarizeWallpapers({
        ...indexData.wallpaperEngine,
        items: (indexData.wallpaperEngine.items || []).filter((w) => {
          if (w && w.mature) {
            if (w.workKey) hiddenMatureWorkKeys.add(w.workKey);
            return false;
          }
          return true;
        })
      })
    : null;

  const hallCounts = Object.create(null);
  for (const a of safeAssets) {
    hallCounts[a.hall] = (hallCounts[a.hall] || 0) + 1;
  }

  const galleryView = {
    ...indexData,
    stats: {
      ...(indexData.stats || {}),
      totalAssets: safeAssets.length,
      artistCollectionsCount: safeCollections.length,
      artistStreamablePages: safeCollections.reduce(
        (s, c) => s + ((c.mode === 'streamable-zip' || c.mode === 'folder') ? Number(c.pageCount || 0) : 0),
        0
      ),
      matureCount: 0,
      matureLocked: true,
      hallCounts
    },
    artChannels: safeArtChannels,
    artistCollections: safeCollections,
    wallpaperEngine: safeWe,
    assets: safeAssets
  };

  return {
    galleryView,
    hiddenMatureWorkKeys
  };
}

export function buildGalleryLookup(indexData) {
  const assetById = new Map();
  const collectionById = new Map();
  const weById = new Map();
  const visibleWorkKeys = new Set();
  const matureWorkKeys = new Set();
  const workKeyByRelKey = new Map();
  const folderColTotalCount = new Map();
  const folderColPublicCount = new Map();

  for (const a of indexData?.assets || []) {
    if (!a || !a.id) continue;
    assetById.set(a.id, a);
    if (a.artistCollectionId) {
      folderColTotalCount.set(a.artistCollectionId, (folderColTotalCount.get(a.artistCollectionId) || 0) + 1);
      if (!a.mature) {
        folderColPublicCount.set(a.artistCollectionId, (folderColPublicCount.get(a.artistCollectionId) || 0) + 1);
      }
    }
    if (a.workKey) {
      visibleWorkKeys.add(a.workKey);
      if (a.mature) matureWorkKeys.add(a.workKey);
      if (a.relPath) workKeyByRelKey.set(normalizeRelPathKey(a.relPath), a.workKey);
    }
  }
  for (const c of indexData?.artistCollections || []) {
    if (!c || !c.id) continue;
    collectionById.set(c.id, c);
    const colAllMature = Boolean(c.mature) || (
      (c.mode === 'folder' || c.kind === 'dir') &&
      (folderColTotalCount.get(c.id) || 0) > 0 &&
      (folderColPublicCount.get(c.id) || 0) === 0
    );
    if (c.workKey) {
      visibleWorkKeys.add(c.workKey);
      if (colAllMature) matureWorkKeys.add(c.workKey);
      if (c.relPath) workKeyByRelKey.set(normalizeRelPathKey(c.relPath), c.workKey);
    }
    for (const pg of c.pages || []) {
      if (pg && pg.workKey) {
        visibleWorkKeys.add(pg.workKey);
        if (colAllMature || pg.mature || /福利向|mature|nsfw/i.test(String(pg.entryName || pg.folder || ''))) {
          matureWorkKeys.add(pg.workKey);
        }
      }
    }
  }
  for (const w of indexData?.wallpaperEngine?.items || []) {
    if (!w || !w.id) continue;
    weById.set(w.id, w);
    if (w.workKey) {
      visibleWorkKeys.add(w.workKey);
      if (w.mature) matureWorkKeys.add(w.workKey);
      if (w.folderRelPath) workKeyByRelKey.set(normalizeRelPathKey(w.folderRelPath), w.workKey);
    }
  }

  return {
    assetById,
    collectionById,
    weById,
    visibleWorkKeys,
    matureWorkKeys,
    workKeyByRelKey
  };
}

/**
 * 懒启动常驻缩略图生成守护进程（复用 win-helper.ps1 -Action scan-daemon）
 * - 支持并发请求合并（inFlight Map）与微批节流，避免首屏滚动打爆 CPU
 * - 空闲 45 秒自动退出释放内存，服务关闭时 dispose() 立即清理
 */
export class GalleryThumbDaemon {
  constructor(helperPs1Path, { idleTimeoutMs = 45000 } = {}) {
    this.helperPs1Path = helperPs1Path;
    this.idleTimeoutMs = idleTimeoutMs;
    this.proc = null;
    this.rl = null;
    this.readyPromise = null;
    this.seq = 0;
    this.pending = new Map();
    this.inFlightKeys = new Map();
    this.idleTimer = null;
    this.disposed = false;
  }

  touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.disposed) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.stop();
      }
    }, this.idleTimeoutMs);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  stop() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      this.readyPromise = null;
      try { p.kill(); } catch {}
    }
    for (const [, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('缩略图守护进程已停止'));
    }
    this.pending.clear();
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }

  async ensureStarted() {
    if (this.disposed) throw new Error('缩略图守护进程已销毁');
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = new Promise((resolve, reject) => {
      const proc = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy', 'Bypass',
          '-File', this.helperPs1Path,
          '-Action', 'scan-daemon'
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        }
      );
      this.proc = proc;
      let settled = false;
      const startTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error('缩略图守护进程启动超时'));
        }
      }, 20000);
      if (typeof startTimer.unref === 'function') startTimer.unref();

      const rl = readline.createInterface({ input: proc.stdout });
      this.rl = rl;
      rl.on('line', (line) => {
        const trimmed = String(line || '').trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (!settled && msg && msg.ready) {
          settled = true;
          clearTimeout(startTimer);
          this.touchIdle();
          resolve(true);
          return;
        }
        if (msg && msg.id && this.pending.has(msg.id)) {
          const waiter = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          this.touchIdle();
          if (msg.ok === false) {
            waiter.reject(new Error(msg.error || '缩略图生成失败'));
          } else {
            waiter.resolve(msg.detail || msg.result || msg);
          }
        }
      });

      proc.on('exit', () => {
        clearTimeout(startTimer);
        if (!settled) {
          settled = true;
          reject(new Error('缩略图守护进程异常退出'));
        }
        if (this.proc === proc) {
          this.proc = null;
          this.readyPromise = null;
          for (const [, waiter] of this.pending.entries()) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error('缩略图守护进程已退出'));
          }
          this.pending.clear();
        }
      });
    });
    return this.readyPromise;
  }

  async generateThumb({ cacheKey, srcPath, dstPath, maxWidth = 480, maxHeight = 480, quality = 78 }) {
    if (fs.existsSync(dstPath)) return true;
    const inflight = this.inFlightKeys.get(cacheKey);
    if (inflight) return inflight;

    const run = (async () => {
      await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });
      const tmpDst = `${dstPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.jpg`;
      try {
        await this.ensureStarted();
        const id = `gt-${++this.seq}`;
        const res = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error('缩略图生成超时'));
          }, 25000);
          if (typeof timer.unref === 'function') timer.unref();
          this.pending.set(id, { resolve, reject, timer });
          const reqObj = {
            id,
            op: 'thumbs',
            tasks: [{
              src: srcPath,
              dst: tmpDst,
              maxWidth,
              maxHeight,
              quality,
              force: true
            }]
          };
          try {
            this.proc.stdin.write(`${JSON.stringify(reqObj)}\n`, 'utf8');
          } catch (err) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        });
        if (res && res.generated > 0 && fs.existsSync(tmpDst)) {
          try {
            await fs.promises.rename(tmpDst, dstPath);
          } catch {
            // 若并发落盘已生成则容忍
            try { await fs.promises.unlink(tmpDst); } catch {}
          }
          return fs.existsSync(dstPath);
        }
        return false;
      } catch {
        return false;
      } finally {
        try { if (fs.existsSync(tmpDst)) await fs.promises.unlink(tmpDst); } catch {}
      }
    })();

    this.inFlightKeys.set(cacheKey, run);
    try {
      return await run;
    } finally {
      this.inFlightKeys.delete(cacheKey);
    }
  }

  async generateThumbFromBuffer({ cacheKey, buf, ext = '.jpg', dstPath, maxWidth = 480, maxHeight = 480, quality = 78 }) {
    if (fs.existsSync(dstPath)) return true;
    const inflight = this.inFlightKeys.get(cacheKey);
    if (inflight) return inflight;

    const run = (async () => {
      const safeExt = /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.jpg';
      const tmpSrc = path.join(os.tmpdir(), `plp-gal-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${safeExt}`);
      try {
        await fs.promises.writeFile(tmpSrc, buf);
        return await this.generateThumb({
          cacheKey: `${cacheKey}::buf`,
          srcPath: tmpSrc,
          dstPath,
          maxWidth,
          maxHeight,
          quality
        });
      } finally {
        try { await fs.promises.unlink(tmpSrc); } catch {}
      }
    })();

    this.inFlightKeys.set(cacheKey, run);
    try {
      return await run;
    } finally {
      this.inFlightKeys.delete(cacheKey);
    }
  }
}
