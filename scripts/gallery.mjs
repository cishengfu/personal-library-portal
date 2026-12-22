/**
 * 个人图书馆 V3.3 画廊专精索引与元数据/封面仓储引擎（零第三方依赖）
 * - 完全解耦主 items 表与离线 HTML 体积预算：生成独立轻量 data/gallery-index.json (Schema 2.4.0)
 * - Schema 2.4.0 剥离画集内联 pages[]，扫描期预存轻量安全摘要（hasMaturePages / publicPageCount / publicCoverPageIndex / publicSubFolders），
 *   按需只读解析 ZIP 中央目录读页，延续 NEW-02 / NEW-19 上锁零泄露契约
 * - 毫秒级纯 Node 图片头尺寸探测（JPEG/JFIF + EXIF Orientation、PNG、WebP、GIF、BMP、HEIC/AVIF）
 * - 画师与作品集一等展区：
 *   1) 直接含图的 ZIP 画集：零解压流式读页与封面
 *   2) 内嵌多卷压缩包 / 单份 PDF 合集（archive-bundle）：读取 ZIP/ZIP64 中央目录列出全部子卷，兼容出版元数据与安全摘要
 *   3) 未来新增普通画师子文件夹：自动识别为独立画册
 * - 动态壁纸 Wallpaper Engine 仅提取 wallpaper_catalog.json 摘要卡片，绝不把 7,000+ 零碎素材混入静图流
 * - 外置元数据与封面仓储（支持 config.gallery.metadataRelDir 与 auxFolderNames 驱动、SQLite 事务锁、.bak 原子备份自愈、
 *   交换律 LWW 合并、manualLocked 锁定保护、严格魔数校验与 480px JPG 封面抽图）
 * - 严格复用门户隐私防线（isPrivacyPath）与跨盘抗漂移相对路径（gallery-asset::*）
 */

import {
  canonicalJson,
  hash,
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
import { execFile, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  isPathWithinRoot,
  normalizeLocalWinPath,
  stripOrderPrefix,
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
  listZipImagePages,
  readZipPageBuffer
} from './zip-reader.mjs';
import {
  resolvePortableFfmpegExe
} from './runtime-paths.mjs';

import {
  WE_SCENE_PREVIEW_DIR_REL,
  buildWeScenePreviewFileName,
  buildWeScenePreviewRelPath
} from './we-capture.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HELPER_PS1 = path.join(__dirname, 'win-helper.ps1');

export const GALLERY_INDEX_SCHEMA = '2.4.0';
export const GALLERY_METADATA_SCHEMA = '1.0.0';
export const MAX_GALLERY_COVER_BYTES = 10 * 1024 * 1024;
export const GALLERY_COVER_MIME_MAP = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
});
export const GALLERY_COVER_EXTS = new Set(Object.keys(GALLERY_COVER_MIME_MAP));
export const GALLERY_COVER_FILENAME_RE = /^(?:ac-)?[a-f0-9]{12,40}\.(jpg|jpeg|png|webp)$/i;
export const GALLERY_CATEGORY_LABELS = Object.freeze({
  artwork: '画集',
  game: '游戏设定集',
  movie: '影视与动画设定集',
  other: '其他画册'
});
export const DEFAULT_GALLERY_CONFIG = Object.freeze({
  metadataRelDir: '',
  auxFolderNames: Object.freeze([])
});

const GALLERY_MATURE_RE = /福利向|mature|nsfw/i;
const SAFE_GALLERY_COVER_STEM_RE = /^(?:ac-)?[a-f0-9]{12,40}$/i;
const SAFE_GALLERY_COVER_EXT_RE = /^\.(jpg|jpeg|png|webp)$/i;

/**
 * 读取规范化的 config.gallery 配置（零私有默认值，全靠配置驱动以安全跨机复用）
 */
export function getGalleryConfig(config = {}) {
  const raw = config && typeof config.gallery === 'object' && config.gallery ? config.gallery : {};
  const auxFolderNames = Array.isArray(raw.auxFolderNames)
    ? raw.auxFolderNames.map((s) => String(s || '').trim()).filter(Boolean)
    : DEFAULT_GALLERY_CONFIG.auxFolderNames.slice();
  const metadataRelDir = typeof raw.metadataRelDir === 'string'
    ? raw.metadataRelDir.trim()
    : DEFAULT_GALLERY_CONFIG.metadataRelDir;
  return { metadataRelDir, auxFolderNames };
}

function parseSafeGalleryMetaRelSegments(rawRel) {
  const trimmed = typeof rawRel === 'string' ? rawRel.trim() : '';
  if (!trimmed || /^[a-zA-Z]:/.test(trimmed) || /^[\\/]/.test(trimmed)) return null;
  const segs = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..' || /[\x00-\x1f<>:"|?*]/.test(s))) {
    return null;
  }
  return segs;
}

/**
 * 判定文件夹名是否命中 config.gallery.auxFolderNames（兼容带/不带序号前缀）
 */
export function folderMatchesGalleryAuxNames(folderName, auxFolderNames = []) {
  if (!Array.isArray(auxFolderNames) || auxFolderNames.length === 0) return false;
  const rawLower = String(folderName || '').trim().toLowerCase();
  if (!rawLower) return false;
  const strippedLower = stripOrderPrefix(folderName).trim().toLowerCase();
  for (const pat of auxFolderNames) {
    const pRaw = String(pat || '').trim().toLowerCase();
    if (!pRaw) continue;
    const pStrip = stripOrderPrefix(pat).trim().toLowerCase();
    if (rawLower === pRaw || (strippedLower && strippedLower === pStrip) || rawLower === pStrip) {
      return true;
    }
  }
  return false;
}

/**
 * 判定盘内相对路径是否命中画廊辅助目录（auxFolderNames 或合法相对 metadataRelDir 子树）
 */
export function isGalleryAuxRelPath(relPath, config = null) {
  if (!relPath || !config) return false;
  const galleryCfg = getGalleryConfig(config);
  const relKey = normalizeRelPathKey(relPath);
  if (!relKey) return false;
  if (galleryCfg.auxFolderNames.length > 0) {
    const segs = relKey.split('\\').filter(Boolean);
    if (segs.some((seg) => folderMatchesGalleryAuxNames(seg, galleryCfg.auxFolderNames))) {
      return true;
    }
  }
  const metaSegs = parseSafeGalleryMetaRelSegments(galleryCfg.metadataRelDir);
  if (metaSegs) {
    const metaKey = metaSegs.join('\\').toLowerCase();
    if (relKey === metaKey || relKey.startsWith(`${metaKey}\\`)) {
      return true;
    }
  }
  return false;
}

export function isMatureGalleryPath(rawPath) {
  return GALLERY_MATURE_RE.test(String(rawPath || ''));
}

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

/**
 * 解析三段式画集内页 workKey（gallery-asset::<zipRelPathKey>::<entryNameLower>）
 * 供上锁态 O(1) 鉴权与「红心精选」画集回显复用
 */
export function parseArtistPageWorkKey(workKey) {
  if (!isGalleryAssetWorkKey(workKey)) return null;
  const rest = workKey.slice('gallery-asset::'.length);
  const sepIdx = rest.indexOf('::');
  if (sepIdx <= 0) return null;
  const rawColRel = rest.slice(0, sepIdx);
  const rawEntry = rest.slice(sepIdx + 2).replace(/\\/g, '/').trim();
  if (!rawColRel || !rawEntry || rawColRel.toLowerCase() === 'we') return null;
  const collectionRelKey = normalizeRelPathKey(rawColRel);
  if (!collectionRelKey) return null;
  return {
    isPage: true,
    workKey,
    collectionRelKey,
    collectionWorkKey: `gallery-asset::${collectionRelKey}`,
    entryName: rawEntry.toLowerCase(),
    mature: isMatureGalleryPath(collectionRelKey) || isMatureGalleryPath(rawEntry)
  };
}

/**
 * 基于 buildGalleryLookup() 结果 O(1) 定位画集对象
 * 支持传入规范化/非规范化 relPath、画集 workKey 或三段式画集内页 workKey
 */
export function lookupArtistCollectionByKey(lookup, rawKey) {
  if (!lookup || !lookup.collectionByRelKey || typeof rawKey !== 'string') return null;
  const s = rawKey.trim();
  if (!s) return null;
  const pageInfo = parseArtistPageWorkKey(s);
  if (pageInfo) {
    return lookup.collectionByRelKey.get(pageInfo.collectionRelKey)
      || lookup.collectionByRelKey.get(pageInfo.collectionWorkKey)
      || null;
  }
  const low = s.toLowerCase();
  const direct = lookup.collectionByRelKey.get(low);
  if (direct) return direct;
  if (low.startsWith('gallery-asset::')) {
    const inner = normalizeRelPathKey(low.slice('gallery-asset::'.length));
    return lookup.collectionByRelKey.get(inner)
      || lookup.collectionByRelKey.get(`gallery-asset::${inner}`)
      || null;
  }
  const normRel = normalizeRelPathKey(s);
  return normRel ? (lookup.collectionByRelKey.get(normRel) || null) : null;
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

function summarizeSubFolderCounts(entries, getFolderLabel) {
  const counts = new Map();
  for (const item of entries) {
    const label = getFolderLabel(item) || '(根目录)';
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return Array.from(counts.entries()).map(([name, count]) => ({ name, count }));
}

function normalizeSafePublicSubFolders(rawSubFolders, fallbackSubFolders = []) {
  const source = Array.isArray(rawSubFolders)
    ? rawSubFolders
    : (Array.isArray(fallbackSubFolders) ? fallbackSubFolders : []);
  const out = [];
  for (const item of source) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (!name || isMatureGalleryPath(name)) continue;
      out.push({ name, count: 0 });
    } else if (item && typeof item === 'object') {
      const name = String(item.name || '').trim();
      if (!name || isMatureGalleryPath(name)) continue;
      const cnt = Number(item.count || 0);
      out.push({ name, count: Number.isFinite(cnt) && cnt >= 0 ? Math.round(cnt) : 0 });
    }
  }
  return out;
}

/**
 * 按需只读解析画集 ZIP 中央目录并返回分页视图（零解压、绝不修改原件）：
 * - 默认 unlocked = false：严格过滤敏感子目录与敏感页，且不通过 totalPages / hasMaturePages 泄露隐藏页数；
 * - 为每页生成标准三段式 workKey、稳定 pageIndex（原始自然序页码）、id、entryName、subFolder、folder、mature 等字段；
 * - 兼容内嵌 PDF / 7z / RAR 的 archive-bundle（无图片页时平稳返回空 pages 与 nestedArchives，不抛异常）。
 */
export async function readArtistCollectionPages(zipAbsPath, {
  unlocked = false,
  relPath = '',
  diskUid = '',
  collectionId = '',
  bypassCache = false,
  collectionMature = false
} = {}) {
  if (!zipAbsPath || typeof zipAbsPath !== 'string') {
    throw Object.assign(new Error('缺少有效的画集压缩包路径'), { code: 'ZIP_BAD_PATH', statusCode: 400 });
  }
  const absPath = path.resolve(zipAbsPath);
  const st = await fs.promises.stat(absPath).catch(() => null);
  if (!st || !st.isFile()) {
    throw Object.assign(new Error('画集压缩包不存在或不是普通文件'), { code: 'ZIP_NOT_FOUND', statusCode: 404 });
  }

  const normRelPath = relPath
    ? (normalizeRelPath(relPath) || String(relPath).trim())
    : path.basename(absPath);
  const effectiveColId = collectionId
    || makeArtistCollectionId(diskUid || 'local', normRelPath);
  const isZipPathMature = Boolean(collectionMature) || isMatureGalleryPath(normRelPath);

  const info = await listZipImagePages(absPath, { bypassCache });
  const directPages = Array.isArray(info.pages) ? info.pages : [];

  // 内嵌 PDF / 7z / RAR 等无直出图片的 archive-bundle 形态：平稳返回，绝不抛异常
  if (directPages.length === 0) {
    const rawArchives = await listZipContainedArchives(absPath);
    const hasMatureArchive = isZipPathMature
      || rawArchives.some((a) => isMatureGalleryPath(a.relName || a.name));
    const safeArchives = isZipPathMature
      ? []
      : rawArchives.filter((a) => !isMatureGalleryPath(a.relName || a.name));
    const allArchivesMature = isZipPathMature
      || (rawArchives.length > 0 && safeArchives.length === 0);
    const visibleArchives = unlocked ? rawArchives : safeArchives;

    return {
      mode: 'archive-bundle',
      archiveBundle: true,
      collectionId: effectiveColId,
      relPath: normRelPath,
      unlocked: Boolean(unlocked),
      locked: !unlocked && allArchivesMature,
      totalPages: 0,
      pageCount: 0,
      coverPageIndex: -1,
      hasMaturePages: unlocked ? hasMatureArchive : false,
      subFolders: [],
      ...(unlocked ? {
        publicPageCount: 0,
        publicCoverPageIndex: -1,
        publicSubFolders: []
      } : {}),
      pages: [],
      nestedArchives: visibleArchives,
      cacheHit: Boolean(info.cacheHit)
    };
  }

  const allPages = [];
  const publicPages = [];
  let hasMaturePages = isZipPathMature;

  for (let idx = 0; idx < directPages.length; idx++) {
    const pg = directPages[idx];
    const folderRaw = pg.name.includes('/') ? pg.name.slice(0, pg.name.lastIndexOf('/')) : '';
    const subFolder = folderRaw || '(根目录)';
    const mature = isZipPathMature || isMatureGalleryPath(pg.name);
    if (mature) hasMaturePages = true;
    const ext = String(pg.ext || path.extname(pg.name)).toLowerCase();
    const mapped = {
      index: idx,
      pageIndex: idx,
      id: makeArtistPageAssetId(effectiveColId, idx),
      workKey: buildArtistPageWorkKey(normRelPath, pg.name),
      name: path.basename(pg.name),
      entryName: pg.name,
      folder: folderRaw,
      subFolder,
      ext,
      mime: pg.mime || GALLERY_MIME_MAP[ext] || 'image/jpeg',
      sizeBytes: Number(pg.uncompressedSize || 0),
      mature
    };
    allPages.push(mapped);
    if (!mature) publicPages.push(mapped);
  }

  const visiblePages = unlocked ? allPages : publicPages;
  const visibleSubFolders = summarizeSubFolderCounts(visiblePages, (p) => p.subFolder);
  const publicSubFolders = unlocked
    ? summarizeSubFolderCounts(publicPages, (p) => p.subFolder)
    : visibleSubFolders;
  const publicCoverPageIndex = publicPages.length > 0 ? publicPages[0].pageIndex : -1;

  return {
    mode: 'streamable-zip',
    archiveBundle: false,
    collectionId: effectiveColId,
    relPath: normRelPath,
    unlocked: Boolean(unlocked),
    locked: !unlocked && allPages.length > 0 && publicPages.length === 0,
    totalPages: unlocked ? allPages.length : publicPages.length,
    pageCount: visiblePages.length,
    coverPageIndex: visiblePages.length > 0 ? visiblePages[0].pageIndex : -1,
    hasMaturePages: unlocked ? hasMaturePages : false,
    subFolders: visibleSubFolders,
    ...(unlocked ? {
      publicPageCount: publicPages.length,
      publicCoverPageIndex,
      publicSubFolders
    } : {}),
    pages: visiblePages,
    nestedArchives: [],
    cacheHit: Boolean(info.cacheHit)
  };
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
        if (isGalleryAuxRelPath(relPathFromDisk, config)) continue;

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
            if (
              cached &&
              cached.kind === 'zip' &&
              cached.mtimeMs === mtimeMs &&
              cached.sizeBytes === st.size &&
              typeof cached.hasMaturePages === 'boolean' &&
              typeof cached.publicPageCount === 'number' &&
              typeof cached.publicCoverPageIndex === 'number' &&
              Array.isArray(cached.publicSubFolders)
            ) {
              const { pages: _dropPages, ...cleanCached } = cached;
              artistCollections.push({ ...cleanCached, drive, offline: false });
              reusedCount++;
              continue;
            }
            const colId = makeArtistCollectionId(src.diskUid, relPathFromDisk);
            let directPages = [];
            try {
              const info = await listZipImagePages(fullPath);
              directPages = info.pages || [];
            } catch {
              directPages = [];
            }

            const isArchiveBundle = directPages.length === 0;
            const nestedArchives = isArchiveBundle
              ? await listZipContainedArchives(fullPath)
              : [];

            const title = ent.name.replace(/\.(zip|cbz)$/i, '').replace(/_/g, ' ').trim();
            const isZipPathMature = isMatureGalleryPath(nextSegs.join('/'));
            const folderCounts = new Map();
            const publicFolderCounts = new Map();
            let hasMaturePages = isZipPathMature;
            let publicPageCount = 0;
            let publicCoverPageIndex = -1;

            for (let idx = 0; idx < directPages.length; idx++) {
              const pg = directPages[idx];
              const folderLabel = pg.name.includes('/') ? pg.name.slice(0, pg.name.lastIndexOf('/')) : '(根目录)';
              folderCounts.set(folderLabel, (folderCounts.get(folderLabel) || 0) + 1);
              const pgMature = isZipPathMature || isMatureGalleryPath(pg.name);
              if (pgMature) {
                hasMaturePages = true;
              } else {
                if (publicCoverPageIndex === -1) publicCoverPageIndex = idx;
                publicPageCount++;
                publicFolderCounts.set(folderLabel, (publicFolderCounts.get(folderLabel) || 0) + 1);
              }
            }

            if (isArchiveBundle && nestedArchives.length > 0) {
              if (nestedArchives.some((a) => isMatureGalleryPath(a.relName || a.name))) {
                hasMaturePages = true;
              }
            }

            const subFolders = Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count }));
            const publicSubFolders = Array.from(publicFolderCounts.entries()).map(([name, count]) => ({ name, count }));
            const isZipMature = isZipPathMature
              || (directPages.length > 0 && publicPageCount === 0)
              || (isArchiveBundle && nestedArchives.length > 0 && nestedArchives.every((a) => isMatureGalleryPath(a.relName || a.name)));

            artistCollections.push({
              id: colId,
              workKey: buildGalleryAssetWorkKey(relPathFromDisk),
              kind: 'zip',
              mode: isArchiveBundle ? 'archive-bundle' : 'streamable-zip',
              archiveBundle: isArchiveBundle,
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
              hasMaturePages,
              publicPageCount,
              publicCoverPageIndex,
              subFolders,
              publicSubFolders,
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
            const publicFolderCounts = new Map();
            const walkArtistFolder = async (subAbs, subRelSegs) => {
              if (scan.blocked(subAbs)) return;
              let subEnts;
              try { subEnts = await fs.promises.readdir(subAbs, { withFileTypes: true }); } catch { scan.fail(); return; }
              subEnts.sort((a, b) => winNaturalCompare(a.name, b.name));
              for (const se of subEnts) {
                const sf = path.join(subAbs, se.name);
                if (scan.blocked(sf)) continue;
                const sRel = [...subRelSegs, se.name];
                const fileRelCandidate = normalizeRelPath(baseRel ? `${baseRel}/${sRel.join('/')}` : sRel.join('/'));
                if (fileRelCandidate && isGalleryAuxRelPath(fileRelCandidate, config)) continue;
                if (se.isDirectory()) {
                  await walkArtistFolder(sf, sRel);
                } else if (se.isFile() && GALLERY_IMAGE_EXTS.has(path.extname(se.name).toLowerCase())) {
                  let sst;
                  try { sst = await fs.promises.stat(sf); } catch { scan.fail(); continue; }
                  const fileRel = fileRelCandidate;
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
                  const imgMature = isMatureGalleryPath(sRel.join('/'));
                  folderCounts.set(folderLabel, (folderCounts.get(folderLabel) || 0) + 1);
                  if (!imgMature) {
                    publicFolderCounts.set(folderLabel, (publicFolderCounts.get(folderLabel) || 0) + 1);
                  }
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
                    mature: imgMature,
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
            const publicSubFolders = Array.from(publicFolderCounts.entries()).map(([name, count]) => ({ name, count }));
            const publicDirImages = dirImages.filter((x) => !x.mature);
            const publicCoverPageIndex = dirImages.findIndex((x) => !x.mature);
            const isFolderPathMature = isMatureGalleryPath(nextSegs.join('/'));
            const hasMaturePages = isFolderPathMature || publicDirImages.length < dirImages.length;
            const isFolderMature = isFolderPathMature ||
              (dirImages.length > 0 && publicDirImages.length === 0);
            artistCollections.push({
              id: colId,
              workKey: buildGalleryAssetWorkKey(relPathFromDisk),
              kind: 'dir',
              mode: 'folder',
              archiveBundle: false,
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
              hasMaturePages,
              publicPageCount: publicDirImages.length,
              publicCoverPageIndex,
              publicCoverAssetId: publicDirImages[0]?.id || null,
              subFolders,
              publicSubFolders,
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
          const { pages: _dropPages, ...cleanCol } = c;
          artistCollections.push({ ...cleanCol, offline: true });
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
      const nextSubFolders = Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count }));
      const { pages: _dropFolderPages, ...restFolder } = c;
      safeCollections.push({
        ...restFolder,
        sizeBytes: totalSize,
        pageCount: pubAssets.length,
        coverAssetId: pubAssets[0]?.id || null,
        hasMaturePages: false,
        publicPageCount: pubAssets.length,
        publicCoverPageIndex: 0,
        publicCoverAssetId: pubAssets[0]?.id || null,
        subFolders: nextSubFolders,
        publicSubFolders: nextSubFolders
      });
      continue;
    }
    if (c.mode === 'streamable-zip') {
      // 兼容旧测试/旧索引仍携带内联 pages[] 的情形
      if (Array.isArray(c.pages) && c.pages.length > 0) {
        const safePages = [];
        let hadMaturePage = false;
        for (const pg of c.pages) {
          const isPgMature = Boolean(pg?.mature) || isMatureGalleryPath(pg?.entryName || pg?.folder || '');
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
          const nextSubFolders = summarizeSubFolderCounts(safePages, (pg) => pg.folder || pg.subFolder || '(根目录)');
          const nextCoverIdx = safePages[0]?.pageIndex ?? safePages[0]?.index ?? 0;
          safeCollections.push({
            ...c,
            pageCount: safePages.length,
            coverPageIndex: nextCoverIdx,
            hasMaturePages: false,
            publicPageCount: safePages.length,
            publicCoverPageIndex: nextCoverIdx,
            subFolders: nextSubFolders,
            publicSubFolders: nextSubFolders,
            pages: safePages
          });
          continue;
        }
        safeCollections.push({
          ...c,
          hasMaturePages: false,
          publicPageCount: safePages.length,
          publicCoverPageIndex: safePages[0]?.pageIndex ?? safePages[0]?.index ?? 0,
          publicSubFolders: normalizeSafePublicSubFolders(c.publicSubFolders, c.subFolders)
        });
        continue;
      }

      // Schema 2.4.0 无内联 pages[] 路径：依赖扫描期预存轻量安全摘要完成零泄露投影
      const totalPages = Math.max(0, Math.round(Number(c.pageCount || 0)));
      const hasExplicitPubCount = typeof c.publicPageCount === 'number' && Number.isFinite(c.publicPageCount);
      const hasMatureSummary = Boolean(c.hasMaturePages)
        || (hasExplicitPubCount && c.publicPageCount < totalPages)
        || (Array.isArray(c.subFolders) && c.subFolders.some((sf) => isMatureGalleryPath(typeof sf === 'string' ? sf : sf?.name)));
      const pubPageCount = hasExplicitPubCount
        ? Math.max(0, Math.round(c.publicPageCount))
        : (hasMatureSummary ? 0 : totalPages);

      if (totalPages > 0 && pubPageCount <= 0) {
        if (c.workKey) hiddenMatureWorkKeys.add(c.workKey);
        continue;
      }
      const safePubSubs = normalizeSafePublicSubFolders(c.publicSubFolders, c.subFolders);
      const pubCoverIdx = Number.isInteger(c.publicCoverPageIndex) && c.publicCoverPageIndex >= 0
        ? c.publicCoverPageIndex
        : (hasMatureSummary ? -1 : (Number.isInteger(c.coverPageIndex) ? c.coverPageIndex : (pubPageCount > 0 ? 0 : -1)));
      const { pages: _dropZipPages, ...restZip } = c;
      safeCollections.push({
        ...restZip,
        pageCount: pubPageCount,
        coverPageIndex: pubCoverIdx,
        hasMaturePages: false,
        publicPageCount: pubPageCount,
        publicCoverPageIndex: pubCoverIdx,
        subFolders: safePubSubs,
        publicSubFolders: safePubSubs
      });
      continue;
    }
    if (c.mode === 'archive-bundle' || c.archiveBundle) {
      const rawArchives = Array.isArray(c.nestedArchives) ? c.nestedArchives : [];
      const safeArchives = rawArchives.filter((a) => !isMatureGalleryPath(a?.relName || a?.name || ''));
      if (rawArchives.length > 0 && safeArchives.length === 0) {
        if (c.workKey) hiddenMatureWorkKeys.add(c.workKey);
        continue;
      }
      const { pages: _dropBundlePages, ...restBundle } = c;
      safeCollections.push({
        ...restBundle,
        archiveBundle: true,
        hasMaturePages: false,
        publicPageCount: 0,
        publicCoverPageIndex: -1,
        subFolders: [],
        publicSubFolders: [],
        nestedArchives: safeArchives
      });
      continue;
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
  const collectionByRelKey = new Map();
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
    if (c.relPath) {
      const relKey = normalizeRelPathKey(c.relPath);
      if (relKey) {
        const posixRelKey = relKey.replace(/\\/g, '/');
        const stdWorkKey = buildGalleryAssetWorkKey(c.relPath);
        collectionByRelKey.set(relKey, c);
        collectionByRelKey.set(posixRelKey, c);
        collectionByRelKey.set(stdWorkKey, c);
        collectionByRelKey.set(`gallery-asset::${posixRelKey}`, c);
      }
    }
    if (c.workKey) {
      const wkLower = String(c.workKey).trim().toLowerCase();
      if (wkLower) {
        collectionByRelKey.set(wkLower, c);
        collectionByRelKey.set(wkLower.replace(/\\/g, '/'), c);
        collectionByRelKey.set(wkLower.replace(/\//g, '\\'), c);
        if (wkLower.startsWith('gallery-asset::')) {
          const innerKey = normalizeRelPathKey(wkLower.slice('gallery-asset::'.length));
          if (innerKey) {
            collectionByRelKey.set(innerKey, c);
            collectionByRelKey.set(innerKey.replace(/\\/g, '/'), c);
          }
        }
      }
    }

    const colAllMature = Boolean(c.mature) || (
      (c.mode === 'folder' || c.kind === 'dir') &&
      (folderColTotalCount.get(c.id) || 0) > 0 &&
      (folderColPublicCount.get(c.id) || 0) === 0
    ) || (
      c.mode === 'streamable-zip' &&
      Number(c.pageCount || 0) > 0 &&
      typeof c.publicPageCount === 'number' &&
      c.publicPageCount === 0
    );
    if (c.workKey) {
      visibleWorkKeys.add(c.workKey);
      if (colAllMature) matureWorkKeys.add(c.workKey);
      if (c.relPath) workKeyByRelKey.set(normalizeRelPathKey(c.relPath), c.workKey);
    }
    for (const pg of c.pages || []) {
      if (pg && pg.workKey) {
        visibleWorkKeys.add(pg.workKey);
        if (colAllMature || pg.mature || isMatureGalleryPath(pg.entryName || pg.folder || '')) {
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
    collectionByRelKey,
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

// =========================================================================
// V3.3 画廊外置元数据存储、SQLite 并发锁、.bak 容错、LWW 合并与封面仓储
// （对标 videos.mjs V3.2 范式，零第三方依赖、零私有路径硬编码）
// =========================================================================

/**
 * 解析画廊外置元数据与封面缓存路径：
 * - 当 portalRoot 父目录存在 .library-disk.json 且 config.gallery.metadataRelDir 合法无穿越时，
 *   定位到外置磁盘目录 <diskRoot>/<metadataRelDir>/gallery-metadata.json 与 gallery-covers/；
 * - 否则回退到本机常驻目录 <portalRoot>/data/gallery-metadata.json 与 gallery-covers/。
 */
export function resolveGalleryMetaStoragePaths(portalRoot, config = null) {
  if (!portalRoot || typeof portalRoot !== 'string') {
    return {
      baseDir: '',
      coversDir: '',
      metadataFile: '',
      metadataPath: '',
      metadataBakPath: '',
      external: false,
      isExternal: false,
      diskRoot: ''
    };
  }
  const resolvedPortal = path.resolve(portalRoot);
  const defaultBase = path.join(resolvedPortal, 'data');
  const defaultMeta = path.join(defaultBase, 'gallery-metadata.json');
  const fallback = {
    baseDir: defaultBase,
    coversDir: path.join(defaultBase, 'gallery-covers'),
    metadataFile: defaultMeta,
    metadataPath: defaultMeta,
    metadataBakPath: `${defaultMeta}.bak`,
    external: false,
    isExternal: false,
    diskRoot: ''
  };

  let cfg = config;
  if (!cfg) {
    const cfgPath = path.join(resolvedPortal, 'config.json');
    if (fs.existsSync(cfgPath)) {
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        cfg = null;
      }
    }
  }

  const segs = parseSafeGalleryMetaRelSegments(cfg?.gallery?.metadataRelDir);
  if (!segs) return fallback;

  const diskRoot = path.dirname(resolvedPortal);
  if (!diskRoot || diskRoot === resolvedPortal) return fallback;
  const idFile = path.join(diskRoot, '.library-disk.json');
  const idSt = fs.lstatSync(idFile, { throwIfNoEntry: false });
  if (!idSt || !idSt.isFile() || idSt.isSymbolicLink()) return fallback;

  const baseDir = path.resolve(diskRoot, ...segs);
  const normDisk = normalizeLocalWinPath(diskRoot).replace(/\\+$/, '').toLowerCase();
  const normBase = normalizeLocalWinPath(baseDir).replace(/\\+$/, '').toLowerCase();
  if (!normDisk || !normBase || !normBase.startsWith(`${normDisk}\\`)) {
    return fallback;
  }

  // 若外置目录已存在，校验其并非符号链接/文件且真实物理路径仍在 diskRoot 内
  const existingSt = fs.lstatSync(baseDir, { throwIfNoEntry: false });
  if (existingSt) {
    if (existingSt.isSymbolicLink() || !existingSt.isDirectory()) return fallback;
    try {
      const realDisk = normalizeLocalWinPath(fs.realpathSync.native(diskRoot));
      const realBase = normalizeLocalWinPath(fs.realpathSync.native(baseDir));
      if (!realDisk || !realBase || !isPathWithinRoot(realBase, realDisk)) {
        return fallback;
      }
    } catch {
      return fallback;
    }
  }

  const extMeta = path.join(baseDir, 'gallery-metadata.json');
  return {
    baseDir,
    coversDir: path.join(baseDir, 'gallery-covers'),
    metadataFile: extMeta,
    metadataPath: extMeta,
    metadataBakPath: `${extMeta}.bak`,
    external: true,
    isExternal: true,
    diskRoot: path.resolve(diskRoot)
  };
}

function galleryMetaError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code: `GALLERY_METADATA_${code}`, statusCode });
}

function emptyGalleryMetadataStore() {
  return { schemaVersion: GALLERY_METADATA_SCHEMA, updatedAtMs: 0, entries: {} };
}

function galleryMetaRevision(store, hasBytes) {
  return hasBytes ? hash(canonicalJson(store.entries)) : '';
}

function resolveMetaFileArg(metaPathOrStorage) {
  if (!metaPathOrStorage) return '';
  if (typeof metaPathOrStorage === 'string') return path.resolve(metaPathOrStorage);
  if (typeof metaPathOrStorage === 'object') {
    const p = metaPathOrStorage.metadataFile || metaPathOrStorage.metadataPath;
    if (typeof p === 'string' && p.trim()) return path.resolve(p);
  }
  return '';
}

function isValidGalleryMetadataKey(key) {
  return (
    typeof key === 'string' &&
    isGalleryAssetWorkKey(key) &&
    key.length > 'gallery-asset::'.length &&
    key.length <= 512 &&
    !/[\x00-\x1f]/.test(key)
  );
}

function normalizeMetaString(raw, { maxLen = 240, preserveNewlines = false } = {}) {
  let s = String(raw ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  if (preserveNewlines) {
    s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
  } else {
    s = s.replace(/\s+/g, ' ').trim();
  }
  return s.slice(0, maxLen);
}

function normalizeMetaStringList(raw, { maxItems = 32, maxLen = 160 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = normalizeMetaString(item, { maxLen });
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeSafeHttpUrl(raw, maxLen = 600) {
  const s = String(raw ?? '').replace(/[\x00-\x1f]/g, '').trim();
  if (!s || s.length > maxLen || /\s/.test(s)) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

function normalizeOptionalTimestamp(val, invalid) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) invalid();
  const rounded = Math.round(val);
  if (!Number.isSafeInteger(rounded) || rounded < 0) invalid();
  return rounded;
}

function resolveGalleryCategoryLabel(category, rawLabel) {
  const cleanLabel = normalizeMetaString(rawLabel, { maxLen: 48 });
  if (cleanLabel) return cleanLabel;
  return GALLERY_CATEGORY_LABELS[category] || GALLERY_CATEGORY_LABELS.other;
}

/**
 * 归一化单条画集元数据（对齐 gallery-metadata.json Schema 1.0.0 全字段，兼容无外部元数据老画集兜底）
 */
export function normalizeGalleryMetadataEntry(raw, fallback = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fb = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {};

  if (src.deleted === true) {
    const tsNum = Number(src.updatedAtMs || 0);
    return {
      deleted: true,
      updatedAtMs: Number.isFinite(tsNum) && tsNum > 0 ? Math.round(tsNum) : 0
    };
  }

  const rawCat = normalizeMetaString(src.category !== undefined ? src.category : fb.category, { maxLen: 32 }).toLowerCase();
  const category = rawCat || 'other';
  const categoryLabel = resolveGalleryCategoryLabel(
    category,
    src.categoryLabel !== undefined ? src.categoryLabel : fb.categoryLabel
  );

  const rawYear = src.year !== undefined ? src.year : fb.year;
  const yearNum = Math.round(Number(rawYear || 0));
  const year = Number.isFinite(yearNum) && yearNum >= 1900 && yearNum <= 2100 ? yearNum : 0;

  const rawOfficialPages = src.officialPageCount !== undefined ? src.officialPageCount : fb.officialPageCount;
  const pageNum = Math.round(Number(rawOfficialPages || 0));
  const officialPageCount = Number.isFinite(pageNum) && pageNum > 0 && pageNum <= 100000 ? pageNum : 0;

  const rawTs = src.updatedAtMs !== undefined ? src.updatedAtMs : fb.updatedAtMs;
  const tsNum = Math.round(Number(rawTs || 0));
  const updatedAtMs = Number.isSafeInteger(tsNum) && tsNum > 0 ? tsNum : 0;

  const entry = {
    title: normalizeMetaString(src.title !== undefined ? src.title : fb.title, { maxLen: 240 }),
    originalTitle: normalizeMetaString(src.originalTitle !== undefined ? src.originalTitle : fb.originalTitle, { maxLen: 240 }),
    aliases: normalizeMetaStringList(src.aliases !== undefined ? src.aliases : fb.aliases, { maxItems: 32, maxLen: 160 }),
    category,
    categoryLabel,
    year,
    relatedWork: normalizeMetaString(src.relatedWork !== undefined ? src.relatedWork : fb.relatedWork, { maxLen: 200 }),
    studio: normalizeMetaString(src.studio !== undefined ? src.studio : fb.studio, { maxLen: 200 }),
    creators: normalizeMetaStringList(src.creators !== undefined ? src.creators : fb.creators, { maxItems: 32, maxLen: 120 }),
    publisher: normalizeMetaString(src.publisher !== undefined ? src.publisher : fb.publisher, { maxLen: 160 }),
    isbn: normalizeMetaString(src.isbn !== undefined ? src.isbn : fb.isbn, { maxLen: 32 }),
    languages: normalizeMetaStringList(src.languages !== undefined ? src.languages : fb.languages, { maxItems: 12, maxLen: 32 }),
    genres: normalizeMetaStringList(src.genres !== undefined ? src.genres : fb.genres, { maxItems: 16, maxLen: 48 }),
    styles: normalizeMetaStringList(src.styles !== undefined ? src.styles : fb.styles, { maxItems: 16, maxLen: 48 }),
    officialPageCount,
    description: normalizeMetaString(
      src.description !== undefined ? src.description : fb.description,
      { maxLen: 4000, preserveNewlines: true }
    ),
    source: normalizeMetaString(src.source !== undefined ? src.source : fb.source, { maxLen: 48 }).toLowerCase(),
    sourceId: normalizeMetaString(src.sourceId !== undefined ? src.sourceId : fb.sourceId, { maxLen: 64 }),
    sourceUrl: normalizeSafeHttpUrl(src.sourceUrl !== undefined ? src.sourceUrl : fb.sourceUrl, 600),
    manualLocked: Boolean(src.manualLocked !== undefined ? src.manualLocked : fb.manualLocked),
    updatedAtMs
  };

  // 可选自定义封面与同步辅助字段（稀疏挂载，不干扰既有 728 条纯文本结构）
  if (typeof src.coverFile === 'string' && GALLERY_COVER_FILENAME_RE.test(src.coverFile.trim())) {
    entry.coverFile = src.coverFile.trim().toLowerCase();
  }
  if (typeof src.coverHash === 'string' && SAFE_GALLERY_COVER_STEM_RE.test(src.coverHash.trim())) {
    entry.coverHash = src.coverHash.trim().toLowerCase();
  }
  if (typeof src.coverExt === 'string' && SAFE_GALLERY_COVER_EXT_RE.test(src.coverExt.trim())) {
    entry.coverExt = src.coverExt.trim().toLowerCase();
  }
  if (typeof src.coverSource === 'string' && src.coverSource.trim()) {
    entry.coverSource = normalizeMetaString(src.coverSource, { maxLen: 40 });
  }
  const cw = Math.round(Number(src.coverWidth || 0));
  const ch = Math.round(Number(src.coverHeight || 0));
  if (Number.isFinite(cw) && cw > 0 && cw <= 20000) entry.coverWidth = cw;
  if (Number.isFinite(ch) && ch > 0 && ch <= 20000) entry.coverHeight = ch;

  if (src.scrapedAfterReset !== undefined && src.scrapedAfterReset !== null && !entry.manualLocked) {
    const srt = Math.round(Number(src.scrapedAfterReset));
    if (Number.isSafeInteger(srt) && srt >= 0) {
      entry.scrapedAfterReset = srt;
    }
  }

  return entry;
}

function validateGalleryMetadataStore(store) {
  const isRec = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const strFields = [
    'title', 'originalTitle', 'category', 'categoryLabel',
    'relatedWork', 'studio', 'publisher', 'isbn', 'description',
    'source', 'sourceId', 'sourceUrl',
    'coverFile', 'coverHash', 'coverExt', 'coverSource'
  ];
  const arrFields = ['aliases', 'creators', 'languages', 'genres', 'styles'];
  const numFields = ['year', 'officialPageCount', 'coverWidth', 'coverHeight'];
  const invalid = () => {
    throw galleryMetaError('INVALID', '画廊元数据文件结构异常，已停止操作。请保留原件并检查备份。');
  };

  if (isRec(store) && store.schemaVersion !== undefined && store.schemaVersion !== null && store.schemaVersion !== GALLERY_METADATA_SCHEMA) {
    throw galleryMetaError('VERSION', '画廊元数据版本不兼容，已停止操作。请使用支持该版本的程序。');
  }
  if (!isRec(store) || !isRec(store.entries)) invalid();
  if (store.schemaVersion === null) delete store.schemaVersion;

  const rootTs = normalizeOptionalTimestamp(store.updatedAtMs, invalid);
  if (rootTs !== undefined) store.updatedAtMs = rootTs;
  else if (store.updatedAtMs === null) store.updatedAtMs = 0;

  for (const [key, entry] of Object.entries(store.entries)) {
    if (!isValidGalleryMetadataKey(key) || !isRec(entry)) invalid();
    const entryTs = normalizeOptionalTimestamp(entry.updatedAtMs, invalid);
    if (entryTs !== undefined) entry.updatedAtMs = entryTs;
    else if (entry.updatedAtMs === null) delete entry.updatedAtMs;

    if (entry.deleted === false || entry.deleted === null) {
      delete entry.deleted;
    } else if (entry.deleted !== undefined) {
      if (entry.deleted !== true || !entry.updatedAtMs) invalid();
    }

    for (const k of strFields) {
      if (entry[k] === null) delete entry[k];
      else if (entry[k] !== undefined && typeof entry[k] !== 'string') invalid();
    }

    for (const k of numFields) {
      if (entry[k] === null) delete entry[k];
      else if (entry[k] !== undefined) {
        if (typeof entry[k] !== 'number' || !Number.isFinite(entry[k]) || entry[k] < 0) invalid();
      }
    }

    for (const k of arrFields) {
      if (entry[k] === null) delete entry[k];
      else if (entry[k] !== undefined) {
        if (!Array.isArray(entry[k]) || entry[k].some((v) => typeof v !== 'string')) invalid();
      }
    }

    if (entry.manualLocked === null) {
      delete entry.manualLocked;
    } else if (entry.manualLocked !== undefined && typeof entry.manualLocked !== 'boolean') {
      invalid();
    }

    const scrapedTs = normalizeOptionalTimestamp(entry.scrapedAfterReset, invalid);
    if (entry.manualLocked === true || entry.deleted === true || entry.scrapedAfterReset === null) {
      delete entry.scrapedAfterReset;
    } else if (scrapedTs !== undefined) {
      entry.scrapedAfterReset = scrapedTs;
    }
  }
}

function galleryMetadataFileExists(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) {
    throw galleryMetaError('IO', '画廊元数据路径不是普通文件或存在符号链接，已停止操作。', 503);
  }
  return Boolean(st);
}

function readGalleryMetadataFileStrict(file, { allowMissing = false } = {}) {
  let bytes;
  try {
    if (!galleryMetadataFileExists(file)) {
      if (!allowMissing && galleryMetadataFileExists(`${file}.bak`)) {
        throw galleryMetaError('MISSING', '画廊元数据文件缺失，但备份仍在。请先检查备份再恢复。');
      }
      return { bytes: null, store: emptyGalleryMetadataStore() };
    }
    bytes = fs.readFileSync(file);
  } catch (err) {
    if (String(err.code || '').startsWith('GALLERY_METADATA_')) throw err;
    throw galleryMetaError('IO', '暂时无法读取画廊元数据，请检查磁盘和文件权限后重试。', 503);
  }
  let store;
  try {
    store = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, ''));
  } catch {
    throw galleryMetaError('INVALID', '画廊元数据文件无法解析，原件已保留。请检查同目录 .bak 备份恢复。');
  }
  validateGalleryMetadataStore(store);
  return { bytes, store };
}

function withGalleryMetadataLocks(files, run) {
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
        galleryMetadataFileExists(file);
        const lockPath = `${file}.lock`;
        galleryMetadataFileExists(lockPath);
        const lock = new DatabaseSync(lockPath);
        locks.push(lock);
        lock.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
      }
    } catch (err) {
      if (err.code === 'GALLERY_METADATA_IO') throw err;
      throw galleryMetaError('LOCKED', '画廊元数据正在更新或目录不可写，请稍后重试。', 503);
    }
    return run();
  } finally {
    for (const lock of locks.reverse()) {
      try { lock.close(); } catch {}
    }
  }
}

function nextGalleryMetaTime(store, previous = null, nowMs = Date.now()) {
  const baseNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.round(nowMs) : Date.now();
  const t = Math.max(baseNow, (store.updatedAtMs || 0) + 1, (previous?.updatedAtMs || 0) + 1);
  if (!Number.isSafeInteger(t)) throw galleryMetaError('INVALID', '画廊元数据的版本时间异常，已停止写入。');
  return t;
}

function checkGalleryMetaVersion(file, previous, { allowMissing = false } = {}) {
  const current = readGalleryMetadataFileStrict(file, { allowMissing }).bytes;
  if (previous === null ? current !== null : !current?.equals(previous)) {
    throw galleryMetaError('CONFLICT', '画廊元数据已被其他操作更新，请重新读取后再保存。');
  }
}

function commitGalleryMetadata(file, before, store, { forceOverwrite = false } = {}) {
  validateGalleryMetadataStore(store);
  const bytes = Buffer.from(JSON.stringify(store, null, 2), 'utf8');
  try {
    if (!forceOverwrite) {
      checkGalleryMetaVersion(file, before.bytes, { allowMissing: before.bytes === null });
    }
    galleryMetadataFileExists(`${file}.bak`);
    if (before.bytes === null) {
      writeFileAtomic(file, bytes, null);
      writeFileAtomic(`${file}.bak`, bytes, null);
    } else {
      writeFileAtomic(`${file}.bak`, before.bytes, null);
      writeFileAtomic(file, bytes, null);
    }
  } catch (err) {
    if (String(err.code || '').startsWith('GALLERY_METADATA_')) throw err;
    throw galleryMetaError('IO', '画廊元数据或备份写入失败，请检查磁盘空间和权限。', 503);
  }
  return bytes;
}

function buildGalleryMetadataView({ bytes, store, filePath, recoveredFromBak = false, warning = '', corrupted = false }) {
  const entries = {};
  const resets = {};
  for (const [key, entry] of Object.entries(store.entries || {})) {
    if (entry?.deleted) resets[key] = entry.updatedAtMs || 0;
    else entries[key] = entry;
  }
  return {
    schemaVersion: GALLERY_METADATA_SCHEMA,
    updatedAtMs: store.updatedAtMs || 0,
    entries,
    resets,
    revision: galleryMetaRevision(store, Boolean(bytes)),
    recoveredFromBak,
    warning,
    corrupted,
    exists: Boolean(bytes),
    filePath: filePath || ''
  };
}

/**
 * 读取画廊元数据文件（主文件损坏或缺失时自动尝试 .bak 备份回退并给出告警信息，绝不改动原件）
 */
export function loadGalleryMetadata(metaPath, { strict = false, allowBakFallback = true } = {}) {
  const file = resolveMetaFileArg(metaPath);
  if (!file) {
    return buildGalleryMetadataView({
      bytes: null,
      store: emptyGalleryMetadataStore(),
      filePath: ''
    });
  }
  const bakFile = `${file}.bak`;
  try {
    const loaded = readGalleryMetadataFileStrict(file, { allowMissing: true });
    if (loaded.bytes !== null) {
      return buildGalleryMetadataView({ ...loaded, filePath: file });
    }
    // 主文件缺失但 .bak 存在时尝试回退
    if (allowBakFallback && galleryMetadataFileExists(bakFile)) {
      try {
        const bakLoaded = readGalleryMetadataFileStrict(bakFile, { allowMissing: true });
        if (bakLoaded.bytes !== null) {
          return buildGalleryMetadataView({
            ...bakLoaded,
            filePath: file,
            recoveredFromBak: true,
            warning: '画廊元数据主文件缺失，已自动从 .bak 备份回退读取（请检查并恢复主文件）'
          });
        }
      } catch (bakErr) {
        if (strict) throw bakErr;
        return buildGalleryMetadataView({
          bytes: null,
          store: emptyGalleryMetadataStore(),
          filePath: file,
          corrupted: true,
          warning: `画廊元数据主文件缺失且 .bak 备份损坏：${bakErr?.message || String(bakErr)}`
        });
      }
    }
    return buildGalleryMetadataView({ bytes: null, store: emptyGalleryMetadataStore(), filePath: file });
  } catch (err) {
    if (allowBakFallback) {
      try {
        if (galleryMetadataFileExists(bakFile)) {
          const bakLoaded = readGalleryMetadataFileStrict(bakFile, { allowMissing: true });
          if (bakLoaded.bytes !== null) {
            return buildGalleryMetadataView({
              ...bakLoaded,
              filePath: file,
              recoveredFromBak: true,
              warning: `画廊元数据主文件损坏（${err?.message || '解析失败'}），已自动从 .bak 备份回退读取（原件已保留）`
            });
          }
        }
      } catch (bakErr) {
        if (strict) throw err;
        return buildGalleryMetadataView({
          bytes: null,
          store: emptyGalleryMetadataStore(),
          filePath: file,
          corrupted: true,
          warning: `画廊元数据主文件与 .bak 备份均损坏：${bakErr?.message || String(bakErr)}`
        });
      }
    }
    if (strict) throw err;
    return buildGalleryMetadataView({
      bytes: null,
      store: emptyGalleryMetadataStore(),
      filePath: file,
      corrupted: true,
      warning: `画廊元数据读取失败（无可用 .bak 备份）：${err?.message || String(err)}`
    });
  }
}

export function readGalleryMetadataStore(portalRoot, config = null, options = {}) {
  if (!portalRoot) {
    return buildGalleryMetadataView({ bytes: null, store: emptyGalleryMetadataStore(), filePath: '' });
  }
  const storage = resolveGalleryMetaStoragePaths(portalRoot, config);
  return loadGalleryMetadata(storage.metadataFile, options);
}

/**
 * 并发安全原子保存画廊元数据（SQLite BEGIN IMMEDIATE 事务锁 + .bak 上一版备份 + 临时文件原子替换）
 */
export function saveGalleryMetadata(metaPath, payload, {
  expectedRevision,
  forceOverwrite = false,
  nowMs
} = {}) {
  const file = resolveMetaFileArg(metaPath);
  if (!file) throw galleryMetaError('IO', '缺少有效的画廊元数据保存路径', 400);

  return withGalleryMetadataLocks([file], () => {
    let before;
    try {
      before = readGalleryMetadataFileStrict(file, { allowMissing: forceOverwrite });
    } catch (err) {
      if (!forceOverwrite) throw err;
      let rawBytes = null;
      try {
        if (galleryMetadataFileExists(file)) rawBytes = fs.readFileSync(file);
      } catch {}
      before = { bytes: rawBytes, store: emptyGalleryMetadataStore() };
    }

    const currentRev = galleryMetaRevision(before.store, Boolean(before.bytes));
    if (expectedRevision !== undefined) {
      if (before.bytes !== null) {
        if (typeof expectedRevision !== 'string' || expectedRevision !== currentRev) {
          throw galleryMetaError('CONFLICT', '画廊元数据快照已变化，请重新读取后再保存。');
        }
      } else if (expectedRevision !== '') {
        throw galleryMetaError('CONFLICT', '画廊元数据快照已变化，请重新读取后再保存。');
      }
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.entries || typeof payload.entries !== 'object' || Array.isArray(payload.entries)) {
      throw galleryMetaError('INVALID', '待写入的画廊元数据负载结构无效', 400);
    }

    const nextEntries = {};
    let maxTs = Number.isFinite(payload.updatedAtMs) && payload.updatedAtMs > 0 ? Math.round(payload.updatedAtMs) : 0;
    for (const [key, rawEntry] of Object.entries(payload.entries)) {
      if (!isValidGalleryMetadataKey(key)) {
        throw galleryMetaError('INVALID', `非法的画廊元数据主键：${key}`, 400);
      }
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw galleryMetaError('INVALID', `非法的画廊元数据条目：${key}`, 400);
      }
      const norm = normalizeGalleryMetadataEntry(rawEntry);
      if (norm.deleted && !norm.updatedAtMs) {
        norm.updatedAtMs = nextGalleryMetaTime(before.store, before.store.entries[key], nowMs);
      }
      if (norm.updatedAtMs > maxTs) maxTs = norm.updatedAtMs;
      nextEntries[key] = norm;
    }

    const nextStore = {
      schemaVersion: GALLERY_METADATA_SCHEMA,
      updatedAtMs: maxTs || nextGalleryMetaTime(before.store, null, nowMs),
      entries: nextEntries
    };

    const bytes = commitGalleryMetadata(file, before, nextStore, { forceOverwrite });
    return {
      ...buildGalleryMetadataView({ bytes, store: nextStore, filePath: file }),
      bakPath: `${file}.bak`
    };
  });
}

/**
 * 并发安全更新单条画集元数据（内置 manualLocked 锁定保护）：
 * - 自动抓取/批量写入（manual: false 或 auto: true）严禁覆盖 manualLocked: true 的条目；
 * - 手动编辑（默认 manual: true）可显式改写并单调递增刷新 updatedAtMs。
 */
export function updateGalleryMetadataEntry(storagePaths, workKey, patch = {}, {
  manual = true,
  auto = false,
  reset = false,
  expectedRevision,
  nowMs
} = {}) {
  const file = resolveMetaFileArg(storagePaths);
  if (!file || !isValidGalleryMetadataKey(workKey)) {
    throw galleryMetaError('INVALID', '画廊元数据缺少有效的存储路径或作品主键', 400);
  }
  const isAutoWrite = auto === true || manual === false;

  return withGalleryMetadataLocks([file], () => {
    const before = readGalleryMetadataFileStrict(file);
    const store = before.store;
    const currentRev = galleryMetaRevision(store, Boolean(before.bytes));
    if (expectedRevision !== undefined && expectedRevision !== currentRev) {
      throw galleryMetaError('CONFLICT', '画廊元数据快照已变化，请重新读取后再保存。');
    }

    const prev = store.entries[workKey];
    if (isAutoWrite && prev && !prev.deleted && prev.manualLocked === true) {
      return {
        updated: false,
        skippedLocked: true,
        entry: prev,
        revision: currentRev,
        updatedAtMs: prev.updatedAtMs || 0
      };
    }

    const ts = nextGalleryMetaTime(store, prev, nowMs);
    let next;
    if (reset) {
      if (isAutoWrite) {
        return {
          updated: false,
          skippedLocked: Boolean(prev?.manualLocked),
          entry: prev || null,
          revision: currentRev,
          updatedAtMs: prev?.updatedAtMs || 0
        };
      }
      next = { deleted: true, updatedAtMs: ts };
    } else {
      const update = typeof patch === 'function' ? patch(prev?.deleted ? null : (prev || null)) : (patch || {});
      const baseEntry = prev && !prev.deleted ? prev : {};
      const mergedRaw = {
        ...baseEntry,
        ...update,
        updatedAtMs: ts
      };
      // 手动编辑若未显式传入 manualLocked，保持原有锁定态；自动写入默认不锁定
      if (!Object.prototype.hasOwnProperty.call(update, 'manualLocked')) {
        mergedRaw.manualLocked = isAutoWrite ? false : Boolean(baseEntry.manualLocked);
      }
      next = normalizeGalleryMetadataEntry(mergedRaw);
      next.updatedAtMs = ts;
      if (isAutoWrite && !next.manualLocked) {
        next.scrapedAfterReset = prev?.deleted ? prev.updatedAtMs : (prev?.scrapedAfterReset || 0);
      } else {
        delete next.scrapedAfterReset;
      }
    }

    store.entries[workKey] = next;
    store.schemaVersion = GALLERY_METADATA_SCHEMA;
    store.updatedAtMs = ts;
    const bytes = commitGalleryMetadata(file, before, store);
    return {
      updated: true,
      skippedLocked: false,
      entry: reset ? null : next,
      revision: galleryMetaRevision(store, Boolean(bytes)),
      updatedAtMs: ts
    };
  });
}

/**
 * 双向 LWW 条目择优（严格满足交换律：chooseGalleryMetadataEntry(a, b) 恒等于 chooseGalleryMetadataEntry(b, a)）：
 * 1) 保护 manualLocked：人工锁定条目不可被未锁定/自动抓取条目覆盖（无论自动条目时间戳多新）；
 * 2) 墓碑与重抓保护：deleted 墓碑压制更早 reset 周期的自动抓取条目；
 * 3) Last-Write-Wins：其余情形按 updatedAtMs 较大者胜出；
 * 4) 同时间戳确定性平局裁决：deleted > manualLocked > 非自动重抓 > canonicalJson 字典序。
 */
export function chooseGalleryMetadataEntry(a, b) {
  if (!a || !b) return a || b;
  const ta = Number(a.updatedAtMs || 0);
  const tb = Number(b.updatedAtMs || 0);
  const aDeleted = Boolean(a.deleted);
  const bDeleted = Boolean(b.deleted);
  const aLocked = Boolean(a.manualLocked && !aDeleted);
  const bLocked = Boolean(b.manualLocked && !bDeleted);

  // 人工锁定 vs 未锁定非删除条目：人工锁定绝对受保护（严格对称）
  if (aLocked && !bLocked && !bDeleted) return a;
  if (bLocked && !aLocked && !aDeleted) return b;

  // 删除墓碑 vs 旧 reset 周期自动重抓条目（严格对称）
  const aScraped = !aLocked && !aDeleted && a.scrapedAfterReset !== undefined;
  const bScraped = !bLocked && !bDeleted && b.scrapedAfterReset !== undefined;
  if (aDeleted && bScraped && Number(b.scrapedAfterReset) < ta) return a;
  if (bDeleted && aScraped && Number(a.scrapedAfterReset) < tb) return b;

  if (ta !== tb) return ta > tb ? a : b;
  if (aDeleted !== bDeleted) return aDeleted ? a : b;
  if (aLocked !== bLocked) return aLocked ? a : b;
  if (aScraped !== bScraped) return aScraped ? b : a;
  return canonicalJson(a) >= canonicalJson(b) ? a : b;
}

/**
 * 纯函数交换律 Last-Write-Wins 合并两份画廊元数据文档
 */
export function mergeGalleryMetadataLWW(localDoc, remoteDoc) {
  const left = (localDoc && typeof localDoc.entries === 'object' && !Array.isArray(localDoc.entries))
    ? localDoc.entries
    : {};
  const right = (remoteDoc && typeof remoteDoc.entries === 'object' && !Array.isArray(remoteDoc.entries))
    ? remoteDoc.entries
    : {};
  const entries = {};
  const keys = Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort();
  let updatedAtMs = Math.max(
    Number(localDoc?.updatedAtMs || 0),
    Number(remoteDoc?.updatedAtMs || 0)
  );
  for (const key of keys) {
    const winner = chooseGalleryMetadataEntry(left[key], right[key]);
    if (!winner) continue;
    entries[key] = structuredClone(winner);
    const wt = Number(winner.updatedAtMs || 0);
    if (wt > updatedAtMs) updatedAtMs = wt;
  }
  return {
    schemaVersion: GALLERY_METADATA_SCHEMA,
    updatedAtMs,
    entries
  };
}

/**
 * 双端画廊元数据文件双向并发安全 LWW 同步（供 sync-home.mjs 复用）
 */
export function syncGalleryMetadataFiles(fileA, fileB) {
  if (!fileA || !fileB) return { merged: 0, wroteA: false, wroteB: false };
  if (![fileA, fileB, `${fileA}.bak`, `${fileB}.bak`].some(galleryMetadataFileExists)) {
    return { merged: 0, wroteA: false, wroteB: false };
  }
  return withGalleryMetadataLocks([fileA, fileB], () => {
    const a = readGalleryMetadataFileStrict(fileA);
    const b = readGalleryMetadataFileStrict(fileB);
    const mergedDoc = mergeGalleryMetadataLWW(a.store, b.store);
    const mergedCanon = canonicalJson(mergedDoc.entries);
    const writeIfChanged = (file, original) => {
      if (original.bytes && canonicalJson(original.store.entries) === mergedCanon) return false;
      commitGalleryMetadata(file, original, mergedDoc);
      return true;
    };
    const wroteA = writeIfChanged(fileA, a);
    const wroteB = writeIfChanged(fileB, b);
    return {
      merged: Object.keys(mergedDoc.entries).length,
      wroteA,
      wroteB
    };
  });
}

/**
 * 探测或从 .bak 恢复损坏/缺失的画廊元数据主文件（恢复前自动留存 .damaged-<uuid> 备份）
 */
export function recoverGalleryMetadata(portalRootOrMetaPath, config = null, { restore = false } = {}) {
  if (!portalRootOrMetaPath) throw new Error('缺少门户目录或元数据路径');
  const file = String(portalRootOrMetaPath).toLowerCase().endsWith('.json')
    ? path.resolve(portalRootOrMetaPath)
    : resolveGalleryMetaStoragePaths(portalRootOrMetaPath, config).metadataFile;
  const check = () => {
    let state = 'missing';
    try {
      if (readGalleryMetadataFileStrict(file, { allowMissing: true }).bytes) state = 'healthy';
    } catch (err) {
      if (err.code !== 'GALLERY_METADATA_INVALID') throw err;
      state = 'invalid';
    }
    const backup = readGalleryMetadataFileStrict(`${file}.bak`, { allowMissing: true });
    if (!backup.bytes) throw galleryMetaError('BACKUP', '没有可用的画廊元数据备份，原件未修改。');
    const info = { state, updatedAtMs: backup.store.updatedAtMs || 0, restored: false };
    if (!restore) return info;
    if (state === 'healthy') throw galleryMetaError('CONFLICT', '现有画廊元数据完整，拒绝覆盖。');
    if (state === 'invalid') {
      fs.copyFileSync(file, `${file}.damaged-${crypto.randomUUID()}`, fs.constants.COPYFILE_EXCL);
    }
    writeFileAtomic(file, backup.bytes, null);
    return { ...info, restored: true };
  };
  return restore ? withGalleryMetadataLocks([file], check) : check();
}

/**
 * 将外部画廊元数据条目标注融合至画集卡片对象（兼容无外部元数据的老画集兜底与 archive-bundle 官方页数）
 */
export function mergeGalleryExternalMetadata(collection, metaEntry = null) {
  if (!collection || typeof collection !== 'object') return collection;
  const validMeta = metaEntry && typeof metaEntry === 'object' && !metaEntry.deleted
    ? normalizeGalleryMetadataEntry(metaEntry, { title: collection.title, year: collection.year })
    : null;
  if (!validMeta) {
    return {
      ...collection,
      hasMetadata: false,
      metadata: normalizeGalleryMetadataEntry(null, {
        title: collection.title || '',
        year: collection.year || 0,
        category: 'other',
        categoryLabel: GALLERY_CATEGORY_LABELS.other
      })
    };
  }
  return {
    ...collection,
    title: validMeta.title || collection.title,
    year: validMeta.year || collection.year || 0,
    officialPageCount: validMeta.officialPageCount || 0,
    category: validMeta.category,
    categoryLabel: validMeta.categoryLabel,
    hasMetadata: true,
    metadata: validMeta
  };
}

// =========================================================================
// 画廊封面魔数校验、安全路径解析、原子读写与 480px JPG 封面抽图
// =========================================================================

/**
 * 严格按二进制魔数校验画廊封面图片格式（仅允许 JPEG / PNG / WebP，拒绝伪造后缀、SVG/HTML 等）
 */
export function detectGalleryCoverFormat(buf) {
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
    buf.length >= 16 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' || chunk === 'VP8L' || chunk === 'VP8X') {
      return { ext: '.webp', mime: 'image/webp' };
    }
  }
  return null;
}

function normalizeCoverExt(ext) {
  const s = String(ext || '').trim().toLowerCase();
  if (!s) return '';
  const withDot = s.startsWith('.') ? s : `.${s}`;
  return SAFE_GALLERY_COVER_EXT_RE.test(withDot) ? withDot : '';
}

function normalizeCoverStemFromKey(collectionIdOrKey) {
  if (typeof collectionIdOrKey !== 'string') return '';
  const trimmed = collectionIdOrKey.trim();
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f]/.test(trimmed)) return '';

  // 1) 安全的既有画集 ID（ac-<hex>）或内容哈希（<hex>）
  if (SAFE_GALLERY_COVER_STEM_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  // 2) 若传入已带白名单扩展名的安全文件名，剥离后返回安全 stem
  if (GALLERY_COVER_FILENAME_RE.test(trimmed)) {
    return trimmed.slice(0, trimmed.lastIndexOf('.')).toLowerCase();
  }

  // 3) 合法 gallery-asset:: workKey（防路径穿越段与盘符）
  if (isGalleryAssetWorkKey(trimmed)) {
    const inner = trimmed.slice('gallery-asset::'.length);
    if (!inner || /^[a-zA-Z]:/.test(inner) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(inner)) {
      return '';
    }
    const canonical = `gallery-asset::${normalizeRelPathKey(inner)}`;
    return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 20);
  }

  return '';
}

/**
 * 将画集 ID / workKey / 哈希转换为严格符合白名单的安全封面文件名（防路径穿越与非法扩展名）
 */
export function getGalleryCoverFileName(collectionIdOrKey, ext = '.jpg') {
  const safeExt = normalizeCoverExt(ext);
  if (!safeExt) {
    throw Object.assign(new Error('仅允许 .jpg / .jpeg / .png / .webp 封面扩展名'), { statusCode: 400 });
  }
  const stem = normalizeCoverStemFromKey(collectionIdOrKey);
  if (!stem) {
    throw Object.assign(new Error('非法的画廊封面标识键，已拒绝生成文件名'), { statusCode: 400 });
  }
  const fileName = `${stem}${safeExt}`;
  if (!GALLERY_COVER_FILENAME_RE.test(fileName)) {
    throw Object.assign(new Error('生成的画廊封面文件名未通过白名单校验'), { statusCode: 400 });
  }
  return fileName;
}

/**
 * 安全解析受管画廊封面文件路径（防路径穿越、严格白名单扩展名、拒绝符号链接与目录联接）
 */
export function resolveGalleryCoverPath(coversDir, keyOrFileName, {
  ext = '',
  mustExist = false
} = {}) {
  if (!coversDir || typeof coversDir !== 'string' || !keyOrFileName || typeof keyOrFileName !== 'string') {
    return null;
  }
  const trimmedKey = keyOrFileName.trim();
  if (!trimmedKey || /[\x00-\x1f]/.test(trimmedKey)) return null;

  const absDir = path.resolve(coversDir);
  const dirSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    return null;
  }
  if (mustExist && !dirSt) return null;

  const candidateNames = [];
  if (GALLERY_COVER_FILENAME_RE.test(trimmedKey) && !ext) {
    candidateNames.push(trimmedKey.toLowerCase());
  } else {
    const stem = normalizeCoverStemFromKey(trimmedKey);
    if (!stem) return null;
    if (ext) {
      const safeExt = normalizeCoverExt(ext);
      if (!safeExt) return null;
      candidateNames.push(`${stem}${safeExt}`);
    } else if (mustExist) {
      for (const e of ['.jpg', '.webp', '.png', '.jpeg']) {
        candidateNames.push(`${stem}${e}`);
      }
    } else {
      candidateNames.push(`${stem}.jpg`);
    }
  }

  const normDir = normalizeLocalWinPath(absDir) || absDir;
  let realDir = '';
  if (dirSt) {
    try {
      realDir = normalizeLocalWinPath(fs.realpathSync.native(absDir));
    } catch {
      return null;
    }
  }

  for (const fileName of candidateNames) {
    if (!GALLERY_COVER_FILENAME_RE.test(fileName)) continue;
    const filePath = path.resolve(absDir, fileName);
    const normFile = normalizeLocalWinPath(filePath) || filePath;
    if (!isPathWithinRoot(normFile, normDir)) continue;

    const fileExt = path.extname(fileName).toLowerCase();
    const mime = GALLERY_COVER_MIME_MAP[fileExt] || 'image/jpeg';
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });

    if (mustExist) {
      if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_GALLERY_COVER_BYTES) {
        continue;
      }
      try {
        const realFile = normalizeLocalWinPath(fs.realpathSync.native(filePath));
        if (!realDir || !realFile || !isPathWithinRoot(realFile, realDir)) continue;
        return {
          filePath: realFile,
          fileName,
          ext: fileExt,
          mime,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs || 0),
          exists: true
        };
      } catch {
        continue;
      }
    }

    if (st && (st.isSymbolicLink() || !st.isFile())) {
      return null;
    }
    return {
      filePath,
      fileName,
      ext: fileExt,
      mime,
      sizeBytes: st ? st.size : 0,
      mtimeMs: st ? Math.round(st.mtimeMs || 0) : 0,
      exists: Boolean(st)
    };
  }
  return null;
}

/**
 * 魔数校验 + 字节上限校验 + 原子落盘写入画廊封面文件
 */
export function writeGalleryCoverFile(coversDir, key, buf, {
  maxBytes = MAX_GALLERY_COVER_BYTES
} = {}) {
  const dir = typeof coversDir === 'object' && coversDir ? coversDir.coversDir : coversDir;
  if (!dir || typeof dir !== 'string') {
    throw Object.assign(new Error('缺少有效的画廊封面目录'), { statusCode: 400 });
  }
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    throw Object.assign(new Error('封面图片数据无效或体积过小'), { statusCode: 400 });
  }
  const limit = Math.max(1024, Math.min(MAX_GALLERY_COVER_BYTES, Number(maxBytes || MAX_GALLERY_COVER_BYTES)));
  if (buf.length > limit) {
    throw Object.assign(new Error(`封面图片超过 ${Math.round(limit / (1024 * 1024))} MB 体积上限`), { statusCode: 413 });
  }
  const fmt = detectGalleryCoverFormat(buf);
  if (!fmt) {
    throw Object.assign(new Error('仅支持有效的 JPEG / PNG / WebP 图片（魔数校验未通过）'), { statusCode: 400 });
  }

  const sha1 = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20);
  const effectiveKey = (!key || key === 'auto') ? sha1 : key;
  const fileName = getGalleryCoverFileName(effectiveKey, fmt.ext);

  const absDir = path.resolve(dir);
  const dirSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    throw Object.assign(new Error('封面缓存目录异常（符号链接或非目录），已拒绝写入'), { statusCode: 409 });
  }
  fs.mkdirSync(absDir, { recursive: true });

  const resolved = resolveGalleryCoverPath(absDir, fileName, { mustExist: false });
  if (!resolved) {
    throw Object.assign(new Error('封面目标路径校验未通过或存在符号链接'), { statusCode: 400 });
  }

  writeFileAtomic(resolved.filePath, buf, null);

  const realDir = normalizeLocalWinPath(fs.realpathSync.native(absDir));
  const realFile = normalizeLocalWinPath(fs.realpathSync.native(resolved.filePath));
  if (!realDir || !realFile || !isPathWithinRoot(realFile, realDir)) {
    throw Object.assign(new Error('封面文件真实归属校验失败'), { statusCode: 409 });
  }

  const dims = probeImageDimensionsFromBuffer(buf) || { width: 0, height: 0 };
  return {
    fileName,
    filePath: realFile,
    ext: fmt.ext,
    mime: fmt.mime,
    sizeBytes: buf.length,
    width: Number(dims.width) || 0,
    height: Number(dims.height) || 0,
    sha1
  };
}

/**
 * 安全读取受管画廊封面文件（校验路径边界、无软链与魔数一致性）
 */
export function readGalleryCoverFile(coversDir, key, {
  ext = '',
  includeBuffer = true
} = {}) {
  const dir = typeof coversDir === 'object' && coversDir ? coversDir.coversDir : coversDir;
  const resolved = resolveGalleryCoverPath(dir, key, { ext, mustExist: true });
  if (!resolved) return null;
  try {
    const buf = includeBuffer
      ? fs.readFileSync(resolved.filePath)
      : (() => {
          const fd = fs.openSync(resolved.filePath, 'r');
          try {
            const head = Buffer.allocUnsafe(32);
            const n = fs.readSync(fd, head, 0, head.length, 0);
            return head.subarray(0, n);
          } finally {
            fs.closeSync(fd);
          }
        })();
    const fmt = detectGalleryCoverFormat(buf);
    if (!fmt) return null;
    return {
      ...resolved,
      mime: fmt.mime,
      ...(includeBuffer ? { buffer: buf } : {})
    };
  } catch {
    return null;
  }
}

let cachedGalleryFfmpegPath = undefined;

function findGalleryFfmpegInEnv(exeName) {
  const candidates = [];
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, exeName));
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const wingetRoot = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    try {
      if (fs.existsSync(wingetRoot)) {
        for (const pkg of fs.readdirSync(wingetRoot)) {
          if (!pkg.toLowerCase().includes('ffmpeg')) continue;
          const pkgDir = path.join(wingetRoot, pkg);
          candidates.push(path.join(pkgDir, exeName));
          try {
            for (const sub of fs.readdirSync(pkgDir)) {
              candidates.push(path.join(pkgDir, sub, 'bin', exeName));
            }
          } catch {}
        }
      }
    } catch {}
  }
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return '';
}

/**
 * 探测可用于画廊封面缩图的 ffmpeg 路径（优先门户自带 runtime/ffmpeg/ffmpeg.exe，其次系统 PATH / WinGet）
 */
export function resolveGalleryFfmpegExe(opts = {}) {
  if (opts && typeof opts.ffmpegExe === 'string' && opts.ffmpegExe.trim()) {
    try {
      if (fs.statSync(opts.ffmpegExe.trim()).isFile()) return opts.ffmpegExe.trim();
    } catch {}
  }
  const portable = resolvePortableFfmpegExe(opts);
  if (portable) return portable;
  if (cachedGalleryFfmpegPath !== undefined) return cachedGalleryFfmpegPath;
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  cachedGalleryFfmpegPath = findGalleryFfmpegInEnv(exeName);
  return cachedGalleryFfmpegPath;
}

function qualityToFfmpegQscale(quality = 82) {
  const q = Math.max(40, Math.min(98, Number(quality || 82)));
  // 质量 95 -> q:v 2，82 -> q:v 4，70 -> q:v 6
  const qv = Math.round(2 + ((96 - q) / 56) * 8);
  return String(Math.max(2, Math.min(12, qv)));
}

function execFileAsync(exe, args, options) {
  return new Promise((resolve) => {
    execFile(exe, args, options, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * 将内存图片字节缩放并编码为标准 JPEG（宽度 <= maxWidth、高度 <= maxHeight，不放大原图）：
 * - 首选 ffmpeg（支持 WebP / JPEG / PNG / GIF / BMP / AVIF，严格数组传参防注入）；
 * - 备选 Windows System.Drawing（win-helper.ps1 -Action thumbs，兼容无 ffmpeg 环境的常见格式）。
 */
export async function resizeImageBufferToJpeg(buf, {
  srcExt = '.jpg',
  maxWidth = 480,
  maxHeight = 960,
  quality = 82,
  ffmpegExe = '',
  portalRoot = '',
  primaryPortalDir = '',
  timeoutMs = 20000
} = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { ok: false, tool: 'none', error: '源图片字节为空或过短' };
  }
  const safeMaxW = Math.max(64, Math.min(2048, Math.round(Number(maxWidth || 480))));
  const safeMaxH = Math.max(64, Math.min(4096, Math.round(Number(maxHeight || 960))));
  const safeExt = /^\.[a-z0-9]{2,5}$/i.test(String(srcExt || '')) ? String(srcExt).toLowerCase() : '.img';

  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plp-gal-cov-'));
  const tmpIn = path.join(workDir, `in${safeExt}`);
  const tmpOut = path.join(workDir, 'out.jpg');
  try {
    await fs.promises.writeFile(tmpIn, buf);

    const ff = resolveGalleryFfmpegExe({ ffmpegExe, portalRoot, primaryPortalDir });
    let ffmpegErrMsg = '';
    if (ff) {
      const vf = `scale='min(${safeMaxW},iw)':'min(${safeMaxH},ih)':force_original_aspect_ratio=decrease:flags=lanczos`;
      const args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-nostdin',
        '-y',
        '-i', tmpIn,
        '-frames:v', '1',
        '-vf', vf,
        '-pix_fmt', 'yuvj420p',
        '-q:v', qualityToFfmpegQscale(quality),
        '-f', 'image2',
        '-vcodec', 'mjpeg',
        tmpOut
      ];
      const res = await execFileAsync(ff, args, {
        timeout: Number(timeoutMs) || 20000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      });
      if (!res.err && fs.existsSync(tmpOut)) {
        const outBuf = await fs.promises.readFile(tmpOut);
        const fmt = detectGalleryCoverFormat(outBuf);
        const dims = probeImageDimensionsFromBuffer(outBuf);
        if (fmt && fmt.ext === '.jpg' && dims && dims.width > 0 && dims.width <= safeMaxW) {
          return {
            ok: true,
            tool: 'ffmpeg',
            buffer: outBuf,
            width: dims.width,
            height: dims.height,
            sizeBytes: outBuf.length
          };
        }
        ffmpegErrMsg = 'ffmpeg 输出未通过 JPEG 魔数或尺寸校验';
      } else {
        ffmpegErrMsg = (res.stderr || res.err?.message || 'ffmpeg 执行失败').trim().slice(0, 200);
      }
    }

    // 备选回退：仅当 ffmpeg 不可用或失败且输入为 System.Drawing 原生支持的格式时尝试 win-helper.ps1
    const gdiSupported = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.jfif']);
    if (process.platform === 'win32' && gdiSupported.has(safeExt) && fs.existsSync(HELPER_PS1)) {
      const inJson = path.join(workDir, 'req.json');
      const outJson = path.join(workDir, 'res.json');
      await fs.promises.writeFile(inJson, JSON.stringify({
        tasks: [{
          src: tmpIn,
          dst: tmpOut,
          maxWidth: safeMaxW,
          maxHeight: safeMaxH,
          quality: Math.max(40, Math.min(98, Math.round(Number(quality || 82)))),
          force: true
        }]
      }), 'utf8');
      const psRes = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy', 'Bypass',
          '-File', HELPER_PS1,
          '-Action', 'thumbs',
          '-InputJson', inJson,
          '-OutputJson', outJson
        ],
        { timeout: Number(timeoutMs) || 20000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }
      );
      if (!psRes.err && fs.existsSync(tmpOut)) {
        const outBuf = await fs.promises.readFile(tmpOut);
        const fmt = detectGalleryCoverFormat(outBuf);
        const dims = probeImageDimensionsFromBuffer(outBuf);
        if (fmt && fmt.ext === '.jpg' && dims && dims.width > 0 && dims.width <= safeMaxW) {
          return {
            ok: true,
            tool: 'win-helper',
            buffer: outBuf,
            width: dims.width,
            height: dims.height,
            sizeBytes: outBuf.length
          };
        }
      }
    }

    return {
      ok: false,
      tool: ff ? 'ffmpeg' : 'none',
      error: ff
        ? `封面缩放失败（${ffmpegErrMsg || '未知错误'}）`
        : '未检测到可用的 ffmpeg 或兼容的图片缩放工具'
    };
  } finally {
    try { await fs.promises.rm(workDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * 单本画集首页 480px JPG 封面抽图写入 helper（严格只读源 ZIP，绝不修改原件）：
 * - 自动兼容 WebP / JPEG / PNG / GIF / BMP / AVIF 内页；
 * - 默认上锁安全策略（unlocked = false），只从公开可见页抽取封面；
 * - 遇到 archive-bundle（如内嵌 PDF）平稳返回 skipped，不抛异常；
 * - 最终经魔数校验 + 边界校验 + 原子落盘写入 coversDir。
 */
export async function extractArtistCollectionCoverToFile(zipAbsPath, coversDir, coverKey, {
  pageIndex = null,
  unlocked = false,
  maxWidth = 480,
  maxHeight = 960,
  quality = 82,
  overwrite = false,
  ffmpegExe = '',
  portalRoot = '',
  primaryPortalDir = '',
  maxSourceBytes = 64 * 1024 * 1024,
  timeoutMs = 20000
} = {}) {
  const dir = typeof coversDir === 'object' && coversDir ? coversDir.coversDir : coversDir;
  const target = resolveGalleryCoverPath(dir, coverKey, { ext: '.jpg', mustExist: false });
  if (!target) {
    return {
      ok: false,
      skipped: false,
      code: 'INVALID_COVER_KEY',
      error: '非法的封面键或目标封面目录越界'
    };
  }

  if (!overwrite && target.exists) {
    const existing = readGalleryCoverFile(dir, target.fileName, { includeBuffer: false });
    if (existing && existing.ext === '.jpg') {
      return {
        ok: true,
        skipped: true,
        reused: true,
        tool: 'cache',
        fileName: existing.fileName,
        filePath: existing.filePath,
        ext: existing.ext,
        mime: existing.mime,
        sizeBytes: existing.sizeBytes
      };
    }
  }

  let listing;
  try {
    listing = await readArtistCollectionPages(zipAbsPath, { unlocked });
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      code: err?.code || 'ZIP_READ_ERROR',
      error: err?.message || '读取画集压缩包失败'
    };
  }

  if (listing.archiveBundle || listing.mode === 'archive-bundle' || listing.pages.length === 0) {
    return {
      ok: false,
      skipped: true,
      reused: false,
      reason: listing.locked ? 'locked' : 'archive-bundle',
      error: listing.locked ? '画集处于锁定状态且无公开封面页' : '该画集为内嵌归档包，无直接可抽取图片页'
    };
  }

  const targetPage = (pageIndex !== null && pageIndex !== undefined)
    ? listing.pages.find((p) => p.pageIndex === Number(pageIndex))
    : listing.pages[0];
  if (!targetPage) {
    return {
      ok: false,
      skipped: true,
      reused: false,
      reason: 'page-not-found',
      error: '未找到允许抽取的指定封面页'
    };
  }

  let pageData;
  try {
    pageData = await readZipPageBuffer(zipAbsPath, targetPage.pageIndex, {
      maxUncompressedBytes: maxSourceBytes
    });
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      code: err?.code || 'ZIP_PAGE_READ_ERROR',
      error: err?.message || '读取画集封面页数据失败'
    };
  }

  const resized = await resizeImageBufferToJpeg(pageData.buffer, {
    srcExt: targetPage.ext,
    maxWidth,
    maxHeight,
    quality,
    ffmpegExe,
    portalRoot,
    primaryPortalDir,
    timeoutMs
  });
  if (!resized.ok) {
    return {
      ok: false,
      skipped: false,
      tool: resized.tool,
      code: 'RESIZE_FAILED',
      error: resized.error
    };
  }

  const saved = writeGalleryCoverFile(dir, coverKey, resized.buffer);
  return {
    ok: true,
    skipped: false,
    reused: false,
    tool: resized.tool,
    fileName: saved.fileName,
    filePath: saved.filePath,
    ext: saved.ext,
    mime: saved.mime,
    sizeBytes: saved.sizeBytes,
    width: saved.width,
    height: saved.height,
    sourcePageIndex: targetPage.pageIndex,
    sourceEntryName: targetPage.entryName
  };
}
