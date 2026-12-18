#!/usr/bin/env node
/**
 * 个人图书馆门户 V2.3 — 照片工作台引擎（零第三方依赖）
 * - 按 config.json 的 photos 分类 sources 扫描照片、RAW 底片与实拍视频，生成独立缓存 data/photos-index.json
 * - 不写入离线单文件 HTML，确保离线快照零膨胀
 * - 自动过滤旧设备垃圾缓存（iPod Photo Cache / .ithmb / .thm / .thumbdata3-* / 非媒体文档），绝不修改硬盘原件
 * - 纯 Node.js 轻量解析 JPEG/TIFF EXIF（拍摄时间 DateTimeOriginal、相机型号、旋转方向）与 RAW 内嵌高清 JPEG 预览
 * - 复用画廊 GalleryThumbDaemon（本地 480px JPG 磁盘缓存）+ 可选 ffmpeg 按需抽取视频封面帧
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  isPrivacyPath,
  normalizeLocalWinPath,
  winNaturalCompare,
  writeFileAtomic
} from './lib-utils.mjs';
import { resolvePortableFfmpegExe } from './runtime-paths.mjs';
import {
  buildFallbackMountMap,
  computeOrientation,
  probeImageDimensionsFromBuffer,
  resolveGalleryDiskPath,
  stripLeadingNumber
} from './gallery.mjs';

export const PHOTOS_INDEX_SCHEMA = '1.1.0';

export const PHOTO_IMAGE_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif', '.heic'
]);

export const PHOTO_BROWSER_DIRECT_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif'
]);

export const PHOTO_RAW_EXTS = new Set([
  '.nef', '.dng', '.cr2', '.cr3', '.arw', '.orf', '.raf', '.rw2'
]);

export const PHOTO_VIDEO_EXTS = new Set([
  '.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.mpg', '.mpeg', '.3gp'
]);

export const PHOTO_BROWSER_VIDEO_EXTS = new Set([
  '.mp4', '.mov', '.m4v', '.webm'
]);

export const PHOTO_IGNORED_DIR_NAMES = new Set([
  'ipod photo cache',
  '.thumbnails',
  'thumbnails',
  '__macosx',
  '$recycle.bin',
  'system volume information'
]);

export const PHOTO_IGNORED_EXTS = new Set([
  '.ithmb', '.thm', '.db', '.ini', '.txt', '.log', '.aae', '.xmp', '.json', '.xml'
]);

export const PHOTO_MIME_MAP = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.3gp': 'video/3gpp'
});

function normalizeRelPathKey(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

export function makePhotoAssetId(diskUid, relPath) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|${normalizeRelPathKey(relPath)}`).digest('hex').slice(0, 16);
  return `ph-${hash}`;
}

export function makePhotoVolumeId(diskUid, volumeName) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|vol|${String(volumeName || '').toLowerCase()}`).digest('hex').slice(0, 12);
  return `pv-${hash}`;
}

export function makePhotoAlbumId(diskUid, volumeName, albumName) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|alb|${String(volumeName || '').toLowerCase()}|${String(albumName || '').toLowerCase()}`).digest('hex').slice(0, 12);
  return `pa-${hash}`;
}

export function buildPhotoAssetWorkKey(relPath) {
  return `photo-asset::${normalizeRelPathKey(relPath)}`;
}

export function isPhotoAssetWorkKey(workKey) {
  return typeof workKey === 'string' && workKey.startsWith('photo-asset::');
}

export function buildPhotoAlbumCoverWorkKey(albumId) {
  return `photo-album-cover::${String(albumId || '').trim()}`;
}

export function isPhotoAlbumCoverWorkKey(workKey) {
  return typeof workKey === 'string' && workKey.startsWith('photo-album-cover::');
}

const LOW_COVER_NAME_RE = /(?:^|[\s_\-/\\])(screenshot|screen_?shot|截图|屏幕截图|wx_?camera|mmexport|scan|doc|invoice|receipt|idcard|身份证|证件|表格|轮转表|课表|发票|合同|笔记)(?:$|[\s_\-./\\0-9])/i;

/**
 * 计算相册默认封面候选分（零依赖启发式：优先实拍高清、信息量丰富的照片，自动将截图/白纸表格/低清裁切图降权）
 */
export function computePhotoCoverScore(asset) {
  if (!asset) return -1e9;
  const kind = asset.kind || 'image';
  let score = kind === 'image' ? 100 : (kind === 'raw' ? 60 : 20);

  const w = Number(asset.width) || 0;
  const h = Number(asset.height) || 0;
  const sizeBytes = Number(asset.sizeBytes) || 0;

  if (w > 0 && h > 0) {
    const ratio = Math.max(w / h, h / w);
    if (ratio > 2.2) {
      // 细长裁剪条/手机长截图显著降权
      score -= 25;
    } else if (asset.orientation === 'landscape') {
      score += 30;
    } else {
      score += 12;
    }
  } else if (asset.orientation === 'landscape') {
    score += 24;
  }

  const hasCam = Boolean(asset.camera);
  const hasExif = Boolean(asset.hasExifDate);
  if (hasCam && hasExif) score += 25;
  else if (hasCam || hasExif) score += 10;

  if (kind === 'image') {
    if (sizeBytes > 0 && sizeBytes < 300 * 1024) {
      score -= 40;
    } else if (sizeBytes > 0 && sizeBytes < 800 * 1024) {
      score -= 22;
    } else if (sizeBytes >= 1.5 * 1024 * 1024) {
      score += Math.min(26, Math.log2(sizeBytes / (1024 * 1024)) * 9);
    }

    if (w > 0 && h > 0 && sizeBytes > 0) {
      const bpp = sizeBytes / (w * h);
      if (bpp >= 0.35) {
        score += Math.min(18, (bpp - 0.25) * 36);
      } else if (bpp < 0.20) {
        // 白底纸质表格/纯色文档压缩率极高、信息熵极低，主动降权
        score -= 18;
      }
    }
  }

  const nameHint = `${asset.name || ''} ${asset.subFolder || ''}`;
  if (LOW_COVER_NAME_RE.test(nameHint)) {
    score -= 45;
  }

  return Math.round(score * 100) / 100;
}

export function isIgnoredPhotoFileName(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower) return true;
  if (lower.startsWith('.thumbdata')) return true;
  if (lower === 'photo database' || lower === 'thumbs.db' || lower === 'desktop.ini' || lower === '.ds_store') {
    return true;
  }
  const ext = path.extname(lower);
  if (!ext) return true;
  if (PHOTO_IGNORED_EXTS.has(ext)) return true;
  return false;
}

export function classifyPhotoExt(ext) {
  const lower = String(ext || '').toLowerCase();
  if (PHOTO_IMAGE_EXTS.has(lower)) return 'image';
  if (PHOTO_RAW_EXTS.has(lower)) return 'raw';
  if (PHOTO_VIDEO_EXTS.has(lower)) return 'video';
  return '';
}

function parseExifDateString(str) {
  if (typeof str !== 'string') return 0;
  const m = str.trim().match(/^(\d{4})[:\-/](\d{2})[:\-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return 0;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return 0;
  const dt = new Date(year, month - 1, day, hour, min, sec);
  const ms = dt.getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function readAsciiTagFromTiff(buf, tiffStart, entryOffset, count, readU32, limitEnd) {
  if (count <= 0 || count > 256) return '';
  let strStart;
  if (count <= 4) {
    strStart = entryOffset + 8;
  } else {
    const valOff = readU32(entryOffset + 8);
    strStart = tiffStart + valOff;
  }
  if (strStart < tiffStart || strStart >= limitEnd) return '';
  const end = Math.min(limitEnd, strStart + count);
  return buf.toString('latin1', strStart, end).replace(/\x00+$/g, '').trim();
}

function parseTiffExifHeader(buf, tiffStart, limitEnd) {
  const out = { orientation: 1, make: '', model: '', takenMs: 0, width: 0, height: 0 };
  if (tiffStart + 8 > limitEnd) return out;
  const endian = buf.toString('ascii', tiffStart, tiffStart + 2);
  const little = endian === 'II';
  if (!little && endian !== 'MM') return out;
  const readU16 = (off) => (little ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
  const readU32 = (off) => (little ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
  if (readU16(tiffStart + 2) !== 42) return out;

  const ifd0Off = readU32(tiffStart + 4);
  const ifd0 = tiffStart + ifd0Off;
  if (ifd0 + 2 > limitEnd) return out;
  const count0 = Math.min(readU16(ifd0), 256);
  let exifSubIfdOff = 0;
  let fallbackDateStr = '';

  for (let i = 0; i < count0; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > limitEnd) break;
    const tag = readU16(entry);
    const type = readU16(entry + 2);
    const cnt = readU32(entry + 4);
    if (tag === 0x0112) {
      const val = readU16(entry + 8);
      if (val >= 1 && val <= 8) out.orientation = val;
    } else if (tag === 0x010F && type === 2) {
      out.make = readAsciiTagFromTiff(buf, tiffStart, entry, cnt, readU32, limitEnd);
    } else if (tag === 0x0110 && type === 2) {
      out.model = readAsciiTagFromTiff(buf, tiffStart, entry, cnt, readU32, limitEnd);
    } else if (tag === 0x0132 && type === 2) {
      fallbackDateStr = readAsciiTagFromTiff(buf, tiffStart, entry, cnt, readU32, limitEnd);
    } else if (tag === 0x8769) {
      exifSubIfdOff = readU32(entry + 8);
    } else if (tag === 0x0100 && !out.width) {
      out.width = type === 3 ? readU16(entry + 8) : readU32(entry + 8);
    } else if (tag === 0x0101 && !out.height) {
      out.height = type === 3 ? readU16(entry + 8) : readU32(entry + 8);
    }
  }

  let origDateStr = '';
  if (exifSubIfdOff > 0) {
    const sub = tiffStart + exifSubIfdOff;
    if (sub + 2 <= limitEnd) {
      const subCnt = Math.min(readU16(sub), 256);
      for (let i = 0; i < subCnt; i++) {
        const entry = sub + 2 + i * 12;
        if (entry + 12 > limitEnd) break;
        const tag = readU16(entry);
        const type = readU16(entry + 2);
        const cnt = readU32(entry + 4);
        if (tag === 0x9003 && type === 2) {
          origDateStr = readAsciiTagFromTiff(buf, tiffStart, entry, cnt, readU32, limitEnd);
        } else if (tag === 0x9004 && type === 2 && !origDateStr) {
          origDateStr = readAsciiTagFromTiff(buf, tiffStart, entry, cnt, readU32, limitEnd);
        } else if (tag === 0xA002 && !out.width) {
          out.width = type === 3 ? readU16(entry + 8) : readU32(entry + 8);
        } else if (tag === 0xA003 && !out.height) {
          out.height = type === 3 ? readU16(entry + 8) : readU32(entry + 8);
        }
      }
    }
  }

  out.takenMs = parseExifDateString(origDateStr) || parseExifDateString(fallbackDateStr) || 0;
  return out;
}

function formatCameraLabel(make, model) {
  const cleanMake = String(make || '').replace(/\s+/g, ' ').trim();
  const cleanModel = String(model || '').replace(/\s+/g, ' ').trim();
  if (!cleanModel && !cleanMake) return '';
  if (!cleanModel) return cleanMake.slice(0, 48);
  if (!cleanMake) return cleanModel.slice(0, 48);
  if (cleanModel.toLowerCase().includes(cleanMake.toLowerCase().split(' ')[0])) {
    return cleanModel.slice(0, 48);
  }
  return `${cleanMake} ${cleanModel}`.slice(0, 48);
}

/**
 * 轻量读取单张照片或 RAW 的元数据（尺寸、EXIF 拍摄时间、相机型号、方向），只读文件头 64 KB
 */
export function probePhotoMetaFromBuffer(buf, kind = 'image') {
  const meta = { width: 0, height: 0, takenMs: 0, camera: '' };
  if (!buf || buf.length < 16) return meta;

  // JPEG（含直接为 JPEG 的 .dng）
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    const dims = probeImageDimensionsFromBuffer(buf);
    if (dims) {
      meta.width = dims.width || 0;
      meta.height = dims.height || 0;
    }
    let off = 2;
    while (off + 4 < buf.length) {
      if (buf[off] !== 0xFF) { off++; continue; }
      while (off < buf.length && buf[off] === 0xFF) off++;
      if (off >= buf.length) break;
      const marker = buf[off++];
      if (marker === 0xD9 || marker === 0xDA) break;
      if (off + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(off);
      if (segLen < 2) break;
      if (marker === 0xE1 && off + 8 < buf.length && buf.toString('ascii', off + 2, off + 8) === 'Exif\0\0') {
        const tiffStart = off + 8;
        const limitEnd = Math.min(buf.length, off + segLen);
        const exif = parseTiffExifHeader(buf, tiffStart, limitEnd);
        meta.takenMs = exif.takenMs || 0;
        meta.camera = formatCameraLabel(exif.make, exif.model);
        if ((!meta.width || !meta.height) && exif.width > 0 && exif.height > 0) {
          if (exif.orientation >= 5 && exif.orientation <= 8) {
            meta.width = exif.height;
            meta.height = exif.width;
          } else {
            meta.width = exif.width;
            meta.height = exif.height;
          }
        }
        break;
      }
      off += segLen;
    }
    return meta;
  }

  // TIFF / NEF / DNG / CR2 / ARW
  const magic2 = buf.toString('ascii', 0, 2);
  if (magic2 === 'II' || magic2 === 'MM') {
    const exif = parseTiffExifHeader(buf, 0, buf.length);
    meta.takenMs = exif.takenMs || 0;
    meta.camera = formatCameraLabel(exif.make, exif.model);
    if (exif.width > 0 && exif.height > 0) {
      if (exif.orientation >= 5 && exif.orientation <= 8) {
        meta.width = exif.height;
        meta.height = exif.width;
      } else {
        meta.width = exif.width;
        meta.height = exif.height;
      }
    }
    return meta;
  }

  // 其他图片（PNG / GIF / WEBP / BMP / AVIF / HEIC）
  if (kind === 'image') {
    const dims = probeImageDimensionsFromBuffer(buf);
    if (dims) {
      meta.width = dims.width || 0;
      meta.height = dims.height || 0;
    }
  }
  return meta;
}

export function probePhotoMetaSync(filePath, kind = 'image') {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return { width: 0, height: 0, takenMs: 0, camera: '' };
    return probePhotoMetaFromBuffer(buf.subarray(0, bytesRead), kind);
  } catch {
    return { width: 0, height: 0, takenMs: 0, camera: '' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * 纯 Node.js 从 RAW（NEF / DNG / CR2 / ARW 等）提取最大合法内嵌 JPEG 预览图
 * - 若文件本身就是 JPEG（如部分手机 DNG），直接返回原 Buffer
 * - 否则在文件二进制中扫描 JPEG SOI(FF D8 FF) -> EOI(FF D9)，择取体积最大且包含有效图像的预览
 */
export async function extractEmbeddedJpegFromRaw(filePath, { maxFileBytes = 128 * 1024 * 1024 } = {}) {
  const st = await fs.promises.stat(filePath);
  if (!st.isFile() || st.size <= 0 || st.size > maxFileBytes) return null;
  const buf = await fs.promises.readFile(filePath);
  if (buf.length < 32) return null;

  // 文件自身就是标准 JPEG
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return buf;
  }

  let bestStart = -1;
  let bestEnd = -1;
  let bestLen = 0;

  // 扫描前 16 MB（NEF / DNG / CR2 的全尺寸内嵌预览均位于文件前部元数据区，无需扫描后端巨量 Bayer 原始传感器数据）
  const scanLimit = Math.min(buf.length - 4, 16 * 1024 * 1024);
  let i = 0;
  while (i < scanLimit) {
    if (buf[i] === 0xFF && buf[i + 1] === 0xD8 && buf[i + 2] === 0xFF && (buf[i + 3] >= 0xC0 && buf[i + 3] <= 0xFE)) {
      // 顺着 JPEG marker 找真正的 SOS(FF DA) 与其后的 EOI(FF D9)
      let pos = i + 2;
      let valid = false;
      let sawSof = false;
      while (pos + 4 < buf.length) {
        if (buf[pos] !== 0xFF) break;
        while (pos < buf.length && buf[pos] === 0xFF) pos++;
        if (pos >= buf.length) break;
        const marker = buf[pos++];
        if (marker === 0xD9) {
          valid = sawSof;
          break;
        }
        if (marker === 0xDA) {
          // 进入熵编码图像数据区，向后查找合法 EOI (FF D9)
          if (pos + 2 > buf.length) break;
          const hdrLen = buf.readUInt16BE(pos);
          pos += hdrLen;
          while (pos + 1 < buf.length) {
            const idx = buf.indexOf(0xFF, pos);
            if (idx < 0 || idx + 1 >= buf.length) { pos = buf.length; break; }
            const nextByte = buf[idx + 1];
            if (nextByte === 0xD9) {
              pos = idx + 2;
              valid = sawSof;
              break;
            }
            // FF 00 是字节填充，FF D0..D7 是 RST 重启标记，均继续扫描
            pos = idx + 2;
          }
          break;
        }
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          sawSof = true;
        }
        if (pos + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(pos);
        if (segLen < 2 || pos + segLen > buf.length) break;
        pos += segLen;
      }

      if (valid && pos > i) {
        const len = pos - i;
        if (len > bestLen && len >= 4096) {
          bestStart = i;
          bestEnd = pos;
          bestLen = len;
        }
        i = pos;
        continue;
      }
    }
    i++;
  }

  if (bestStart >= 0 && bestEnd > bestStart) {
    return buf.subarray(bestStart, bestEnd);
  }
  return null;
}

function extractPhotoYear(takenMs, albumName, fileName, mtimeMs) {
  if (takenMs && takenMs > 0) {
    const y = new Date(takenMs).getFullYear();
    if (y >= 1990 && y <= 2100) return y;
  }
  const fromName = String(fileName || '').match(/(?:^|[^0-9])(20[0-3]\d|199\d)(?:[^0-9]|$)/);
  if (fromName) return Number(fromName[1]);
  const fromAlbum = String(albumName || '').match(/(?:^|[^0-9])(20[0-3]\d|199\d)(?:[^0-9]|$)/);
  if (fromAlbum) return Number(fromAlbum[1]);
  if (mtimeMs && mtimeMs > 0) {
    const y = new Date(mtimeMs).getFullYear();
    if (y >= 1990 && y <= 2100) return y;
  }
  return 0;
}

function getPhotosSourcesFromConfig(config) {
  const photosCat = (config?.categories || []).find((c) => c && c.id === 'photos');
  if (!photosCat || !Array.isArray(photosCat.sources)) return [];
  return photosCat.sources.filter((s) => s && typeof s.path === 'string' && s.path.trim());
}

function resolvePhotoSourceRoot(src, config, mounts) {
  const effectiveMounts = buildFallbackMountMap(config, mounts);
  const diskUid = String(
    src.diskUid ||
    (config?.drives || []).find((d) => d.id === src.drive)?.diskUid ||
    `disk-${String(src.drive || 'f').toLowerCase()}`
  ).trim();
  const rawRoot = effectiveMounts.get(diskUid) || (src.drive ? `${src.drive}:\\` : '');
  if (!rawRoot) return null;
  const rel = String(src.path || '').replace(/^[/\\]+|[/\\]+$/g, '');
  const absRoot = normalizeLocalWinPath(path.win32.join(rawRoot, rel));
  if (!absRoot) return null;
  return {
    diskUid,
    drive: rawRoot.slice(0, 1).toUpperCase(),
    relBase: rel.replace(/\\/g, '/'),
    absRoot
  };
}

/**
 * 扫描照片分类目录，生成独立索引（data/photos-index.json）
 */
export async function scanPhotosIndex({
  config,
  portalRoot,
  mounts = null,
  previousIndex = null,
  writeToDisk = true
} = {}) {
  const startedAt = Date.now();
  const privacyConfig = config?.privacy || {};
  const mountMap = mounts instanceof Map ? mounts : buildFallbackMountMap(config, mounts);
  const sources = getPhotosSourcesFromConfig(config);

  const prevByKey = new Map();
  if (previousIndex && Array.isArray(previousIndex.items)) {
    for (const item of previousIndex.items) {
      if (item && item.diskUid && item.relPath) {
        prevByKey.set(`${item.diskUid}|${normalizeRelPathKey(item.relPath)}`, item);
      }
    }
  }

  const items = [];
  const volumeMap = new Map();
  const albumMap = new Map();
  const onlineDiskUids = new Set();
  const offlineDiskUids = new Set();
  let skippedCacheCount = 0;

  function ensureVolume(diskUid, drive, rawVolName, volRelPath) {
    const volId = makePhotoVolumeId(diskUid, rawVolName);
    if (!volumeMap.has(volId)) {
      volumeMap.set(volId, {
        id: volId,
        diskUid,
        drive,
        name: rawVolName,
        displayName: stripLeadingNumber(rawVolName) || rawVolName,
        relPath: volRelPath,
        totalCount: 0,
        imageCount: 0,
        rawCount: 0,
        videoCount: 0,
        albumCount: 0,
        coverAssetId: '',
        coverScore: -Infinity
      });
    }
    return volumeMap.get(volId);
  }

  function ensureAlbum(diskUid, drive, vol, rawAlbumName, albumRelPath) {
    const albId = makePhotoAlbumId(diskUid, vol.name, rawAlbumName);
    if (!albumMap.has(albId)) {
      albumMap.set(albId, {
        id: albId,
        volumeId: vol.id,
        volumeName: vol.displayName,
        diskUid,
        drive,
        name: rawAlbumName,
        displayName: stripLeadingNumber(rawAlbumName) || rawAlbumName,
        relPath: albumRelPath,
        totalCount: 0,
        imageCount: 0,
        rawCount: 0,
        videoCount: 0,
        subFoldersMap: new Map(),
        coverAssetId: '',
        coverScore: -Infinity,
        minTimeMs: 0,
        maxTimeMs: 0,
        year: 0
      });
    }
    return albumMap.get(albId);
  }

  for (const src of sources) {
    const resolved = resolvePhotoSourceRoot(src, config, mountMap);
    if (!resolved || !fs.existsSync(resolved.absRoot)) {
      if (src.diskUid) offlineDiskUids.add(String(src.diskUid));
      continue;
    }
    onlineDiskUids.add(resolved.diskUid);

    const walk = (absDir, relSegments) => {
      if (isPrivacyPath(absDir, privacyConfig)) return;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => winNaturalCompare(a.name, b.name));

      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const childAbs = path.win32.join(absDir, ent.name);
        if (isPrivacyPath(childAbs, privacyConfig)) continue;

        if (ent.isDirectory()) {
          if (PHOTO_IGNORED_DIR_NAMES.has(ent.name.toLowerCase())) {
            skippedCacheCount++;
            continue;
          }
          walk(childAbs, [...relSegments, ent.name]);
          continue;
        }
        if (!ent.isFile()) continue;

        if (isIgnoredPhotoFileName(ent.name)) {
          skippedCacheCount++;
          continue;
        }
        const ext = path.extname(ent.name).toLowerCase();
        const kind = classifyPhotoExt(ext);
        if (!kind) {
          skippedCacheCount++;
          continue;
        }

        let st;
        try {
          st = fs.statSync(childAbs);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size <= 0) continue;

        const mtimeMs = Math.round(st.mtimeMs || 0);
        const relPath = [resolved.relBase, ...relSegments, ent.name].filter(Boolean).join('/');
        const cacheKey = `${resolved.diskUid}|${normalizeRelPathKey(relPath)}`;
        const prev = prevByKey.get(cacheKey);

        // 确定时代卷与相册层级
        // relSegments[0] = 时代卷（如 0.2024年之前的所有照片 / 1.2024年，我开始了自己的摄影，照片记录）
        // relSegments[1] = 事件/旅行相册（如 4.长白山、延吉旅行 - 2026.9.9）
        // relSegments[2+] = 相册内子目录（如 朝鲜族服装拍摄/原片）
        const rawVolName = relSegments[0] || '未分组照片';
        const rawAlbumName = relSegments[1] || rawVolName;
        const subFolder = relSegments.length >= 3 ? relSegments.slice(2).join(' / ') : '';

        const volRelPath = [resolved.relBase, relSegments[0]].filter(Boolean).join('/');
        const albumRelPath = [resolved.relBase, relSegments[0], relSegments[1]].filter(Boolean).join('/');

        const vol = ensureVolume(resolved.diskUid, resolved.drive, rawVolName, volRelPath);
        const album = ensureAlbum(resolved.diskUid, resolved.drive, vol, rawAlbumName, albumRelPath);

        let width = 0;
        let height = 0;
        let takenMs = 0;
        let camera = '';

        const canReusePrev = Boolean(
          prev &&
          prev.sizeBytes === st.size &&
          prev.mtimeMs === mtimeMs &&
          (kind === 'video' || (prev.width > 0 && prev.height > 0) || previousIndex?.schema === PHOTOS_INDEX_SCHEMA)
        );
        if (canReusePrev) {
          width = prev.width || 0;
          height = prev.height || 0;
          takenMs = prev.takenMs || 0;
          camera = prev.camera || '';
        } else if (kind === 'image' || kind === 'raw') {
          const meta = probePhotoMetaSync(childAbs, kind);
          width = meta.width || 0;
          height = meta.height || 0;
          takenMs = meta.takenMs || 0;
          camera = meta.camera || '';
        }

        const effectiveTimeMs = takenMs || mtimeMs;
        const year = extractPhotoYear(takenMs, rawAlbumName, ent.name, mtimeMs);
        const orientation = kind === 'video' ? 'video' : computeOrientation(width, height);
        const id = makePhotoAssetId(resolved.diskUid, relPath);

        const asset = {
          id,
          workKey: buildPhotoAssetWorkKey(relPath),
          diskUid: resolved.diskUid,
          drive: resolved.drive,
          relPath,
          name: ent.name,
          ext,
          kind,
          browserPlayable: kind === 'video' ? PHOTO_BROWSER_VIDEO_EXTS.has(ext) : true,
          volumeId: vol.id,
          volumeName: vol.displayName,
          albumId: album.id,
          albumName: album.displayName,
          subFolder,
          width,
          height,
          orientation,
          sizeBytes: st.size,
          mtimeMs,
          takenMs: effectiveTimeMs,
          hasExifDate: takenMs > 0,
          year,
          camera,
          offline: false
        };
        items.push(asset);

        vol.totalCount++;
        album.totalCount++;
        if (kind === 'image') { vol.imageCount++; album.imageCount++; }
        else if (kind === 'raw') { vol.rawCount++; album.rawCount++; }
        else if (kind === 'video') { vol.videoCount++; album.videoCount++; }

        if (subFolder) {
          album.subFoldersMap.set(subFolder, (album.subFoldersMap.get(subFolder) || 0) + 1);
        }

        if (effectiveTimeMs > 0) {
          if (!album.minTimeMs || effectiveTimeMs < album.minTimeMs) album.minTimeMs = effectiveTimeMs;
          if (!album.maxTimeMs || effectiveTimeMs > album.maxTimeMs) album.maxTimeMs = effectiveTimeMs;
        }
        if (year > 0 && (!album.year || year > album.year)) {
          album.year = year;
        }

        // 智能挑选默认封面：优先高信息量实拍横/竖图，自动将文档表格/低清裁切/截图降权
        const coverScore = computePhotoCoverScore(asset);
        if (coverScore > album.coverScore) {
          album.coverScore = coverScore;
          album.coverAssetId = id;
        }
        if (coverScore > vol.coverScore) {
          vol.coverScore = coverScore;
          vol.coverAssetId = id;
        }
      }
    };

    walk(resolved.absRoot, []);
  }

  // 离线盘保留上次缓存快照（只读展示，不丢失）
  if (offlineDiskUids.size > 0 && previousIndex && Array.isArray(previousIndex.items)) {
    for (const prevItem of previousIndex.items) {
      if (!prevItem || !offlineDiskUids.has(prevItem.diskUid) || onlineDiskUids.has(prevItem.diskUid)) continue;
      const cloned = { ...prevItem, offline: true };
      items.push(cloned);
      const vol = ensureVolume(cloned.diskUid, cloned.drive, cloned.volumeName || '离线相册', '');
      const album = ensureAlbum(cloned.diskUid, cloned.drive, vol, cloned.albumName || '离线相册', '');
      vol.totalCount++;
      album.totalCount++;
      if (cloned.kind === 'image') { vol.imageCount++; album.imageCount++; }
      else if (cloned.kind === 'raw') { vol.rawCount++; album.rawCount++; }
      else if (cloned.kind === 'video') { vol.videoCount++; album.videoCount++; }
      if (cloned.subFolder) {
        album.subFoldersMap.set(cloned.subFolder, (album.subFoldersMap.get(cloned.subFolder) || 0) + 1);
      }
      if (!album.coverAssetId) album.coverAssetId = cloned.id;
      if (!vol.coverAssetId) vol.coverAssetId = cloned.id;
    }
  }

  // 整理 volumes 与 albums 排序
  const albums = Array.from(albumMap.values()).map((alb) => {
    const subFolders = Array.from(alb.subFoldersMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => winNaturalCompare(a.name, b.name));
    const vol = volumeMap.get(alb.volumeId);
    if (vol) vol.albumCount++;
    return {
      id: alb.id,
      volumeId: alb.volumeId,
      volumeName: alb.volumeName,
      diskUid: alb.diskUid,
      drive: alb.drive,
      name: alb.name,
      displayName: alb.displayName,
      relPath: alb.relPath,
      totalCount: alb.totalCount,
      imageCount: alb.imageCount,
      rawCount: alb.rawCount,
      videoCount: alb.videoCount,
      subFolders,
      coverAssetId: alb.coverAssetId,
      minTimeMs: alb.minTimeMs,
      maxTimeMs: alb.maxTimeMs,
      year: alb.year
    };
  });

  albums.sort((a, b) => {
    if (a.volumeId !== b.volumeId) {
      const va = volumeMap.get(a.volumeId);
      const vb = volumeMap.get(b.volumeId);
      // 时代卷按新在前、旧回忆在后倒序排列（如 1.2024+ 排在 0.旧回忆 之前）
      return winNaturalCompare(vb?.name || '', va?.name || '');
    }
    return winNaturalCompare(a.name, b.name);
  });

  const volumes = Array.from(volumeMap.values())
    .map(({ coverScore, ...rest }) => rest)
    .sort((a, b) => winNaturalCompare(b.name, a.name));

  // 默认列表按时间倒序（最新拍摄在前），同时间戳按自然文件名排序
  items.sort((a, b) => (b.takenMs - a.takenMs) || winNaturalCompare(a.name, b.name));

  const yearCounts = {};
  let imageCount = 0;
  let rawCount = 0;
  let videoCount = 0;
  for (const it of items) {
    if (it.kind === 'image') imageCount++;
    else if (it.kind === 'raw') rawCount++;
    else if (it.kind === 'video') videoCount++;
    if (it.year > 0) yearCounts[it.year] = (yearCounts[it.year] || 0) + 1;
  }

  const indexData = {
    schemaVersion: PHOTOS_INDEX_SCHEMA,
    generatedAtMs: Date.now(),
    scanDurationMs: Date.now() - startedAt,
    stats: {
      totalItems: items.length,
      imageCount,
      rawCount,
      videoCount,
      volumeCount: volumes.length,
      albumCount: albums.length,
      skippedCacheCount,
      years: Object.keys(yearCounts).map(Number).sort((a, b) => b - a)
    },
    volumes,
    albums,
    items
  };

  if (writeToDisk && portalRoot) {
    const outPath = path.join(portalRoot, 'data', 'photos-index.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, JSON.stringify(indexData));
  }

  return indexData;
}

export function buildPhotosLookup(indexData) {
  const itemById = new Map();
  const albumById = new Map();
  const volumeById = new Map();
  const visibleWorkKeys = new Set();

  for (const vol of (indexData?.volumes || [])) {
    if (vol?.id) volumeById.set(vol.id, vol);
  }
  for (const alb of (indexData?.albums || [])) {
    if (alb?.id) albumById.set(alb.id, alb);
  }
  for (const item of (indexData?.items || [])) {
    if (!item?.id) continue;
    itemById.set(item.id, item);
    if (item.workKey) visibleWorkKeys.add(item.workKey);
  }

  return { itemById, albumById, volumeById, visibleWorkKeys };
}

/**
 * 探测本机可用的 ffmpeg 可执行文件（用于按需抽取视频封面帧；异机缺失时优雅降级）
 */
let cachedFfmpegPath = undefined;
export function resolveFfmpegExe(opts = {}) {
  const portable = resolvePortableFfmpegExe(opts);
  if (portable) return portable;
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;
  const candidates = [];
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'ffmpeg.exe'));
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const wingetRoot = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  try {
    if (fs.existsSync(wingetRoot)) {
      for (const pkg of fs.readdirSync(wingetRoot)) {
        if (!pkg.toLowerCase().includes('ffmpeg')) continue;
        const pkgDir = path.join(wingetRoot, pkg);
        candidates.push(path.join(pkgDir, 'ffmpeg.exe'));
        try {
          for (const sub of fs.readdirSync(pkgDir)) {
            candidates.push(path.join(pkgDir, sub, 'bin', 'ffmpeg.exe'));
          }
        } catch {}
      }
    }
  } catch {}

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        cachedFfmpegPath = c;
        return cachedFfmpegPath;
      }
    } catch {}
  }
  cachedFfmpegPath = '';
  return cachedFfmpegPath;
}

const videoThumbInFlight = new Map();

function runFfmpegFrame(ffmpegExe, srcPath, tmpDst, seekSec, maxWidth, maxHeight) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-ss', String(seekSec),
      '-i', srcPath,
      '-frames:v', '1',
      '-vf', `scale='min(${maxWidth},iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease`,
      '-q:v', '4',
      tmpDst
    ];
    execFile(ffmpegExe, args, { timeout: 15000, windowsHide: true }, (err) => {
      resolve(!err && fs.existsSync(tmpDst) && fs.statSync(tmpDst).size > 0);
    });
  });
}

export async function generatePhotoVideoThumb({
  cacheKey,
  srcPath,
  dstPath,
  maxWidth = 480,
  maxHeight = 480
}) {
  if (fs.existsSync(dstPath)) return true;
  const ffmpegExe = resolveFfmpegExe();
  if (!ffmpegExe) return false;

  const inflight = videoThumbInFlight.get(cacheKey);
  if (inflight) return inflight;

  const run = (async () => {
    await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });
    const tmpDst = `${dstPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.jpg`;
    try {
      let ok = await runFfmpegFrame(ffmpegExe, srcPath, tmpDst, 1, maxWidth, maxHeight);
      if (!ok) {
        ok = await runFfmpegFrame(ffmpegExe, srcPath, tmpDst, 0, maxWidth, maxHeight);
      }
      if (ok && fs.existsSync(tmpDst)) {
        try {
          await fs.promises.rename(tmpDst, dstPath);
        } catch {
          await fs.promises.copyFile(tmpDst, dstPath);
          await fs.promises.unlink(tmpDst).catch(() => {});
        }
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (fs.existsSync(tmpDst)) {
        await fs.promises.unlink(tmpDst).catch(() => {});
      }
    }
  })();

  videoThumbInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    videoThumbInFlight.delete(cacheKey);
  }
}

export { resolveGalleryDiskPath };
