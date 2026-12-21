#!/usr/bin/env node
/**
 * 个人图书馆门户 V3.1 — 影视工作台与双画幅高清封面墙核心引擎（零第三方依赖）
 *
 * 职责与红线：
 * 1) 按 config.json 的 video 分类多盘 sources 执行跨盘增量扫描，产出独立轻量索引 data/videos-index.json (Schema 1.0.0)；
 * 2) 严格只读原盘与原视频目录，绝不向视频源目录写入、重命名或删除任何文件；
 * 3) 自动识别 6 大子分区并归入双画幅：
 *    - 2:3 竖版海报墙 (poster)：电影 (movie) / 电视剧 (series) / 动漫 (anime)
 *    - 16:9 横版封面墙 (landscape)：收藏视频 (collection) / 演唱会与演出 (live) / 技术知识 (tech)
 * 4) 零依赖安全解析 Kodi/Emby .nfo XML（线性扫描防 ReDoS，拒绝外部实体防 XXE）、识别盘内现成海报、
 *    按需展开目录内分集（自然序、按季/子目录分组、正片与 SPs/EXTRA/Menu/PV 特典分离、BDMV 原盘识别、
 *    精准配对 .ass/.srt/.vtt 字幕与 .xml 弹幕及 .txt 考据伴随件）；
 * 5) 精准提取 B 站 BV 号（保留大小写敏感）与 cid、解析多级 UP 主与合集分组路径；
 * 6) 外挂封面与元数据融合层（data/video-metadata.json + data/video-covers/，预留 config.video.metadataRelDir 便携扩展位）：
 *    支持 SQLite 事务并发锁、.bak 原子备份与恢复、交换律 LWW 合并、manualLocked 锁定、魔数校验与本机 ffmpeg 智能避黑帧抽帧；
 * 7) 离线盘快照保留不清空、100% 复用 library-index.json 的 work:video:* 逻辑键兼容个人标注与续播、
 *    严格服从隐私黑名单与 matureVault 分级私密区零泄露防线。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  canonicalJson,
  hash,
  buildWorkbenchFallbackMountMap,
  resolveSourceDiskUid,
  resolveWorkbenchSourceRoot,
  workbenchPathFilter
} from './guard.mjs';
import {
  DEFAULT_COMPANION_RULES,
  decodeTextBufferSmart,
  isPathWithinRoot,
  isPrivacyPath,
  normalizeLocalWinPath,
  resolveDesktopIniDisplayName,
  stripOrderPrefix,
  winNaturalCompare,
  writeFileAtomic
} from './lib-utils.mjs';
import {
  buildItemId,
  buildWorkKey,
  discoverDrives,
  normalizeRelPath,
  normalizeRelPathKey,
  resolveDiskPath
} from './disk-id.mjs';
import {
  resolvePortableFfmpegExe,
  resolvePortableFfprobeExe
} from './runtime-paths.mjs';
import {
  normalizeGalleryTags,
  probeImageDimensionsFromBuffer
} from './gallery.mjs';
import { VALID_MARK_STATUSES } from './db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORTAL_ROOT = path.resolve(__dirname, '..');
const HELPER_PS1 = path.join(__dirname, 'win-helper.ps1');

export const VIDEOS_INDEX_SCHEMA = '1.0.0';
export const VIDEO_METADATA_SCHEMA = '1.0.0';
export const MAX_VIDEO_COVER_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_AVATAR_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_NFO_READ_BYTES = 256 * 1024;
const MAX_LOCAL_POSTER_BYTES = 10 * 1024 * 1024;
const MAX_DETAIL_DEPTH = 7;

export const VIDEO_SECTION_DEFS = Object.freeze([
  Object.freeze({ id: 'movie', label: '电影', aspect: 'poster', order: 1 }),
  Object.freeze({ id: 'series', label: '电视剧', aspect: 'poster', order: 2 }),
  Object.freeze({ id: 'anime', label: '动漫', aspect: 'poster', order: 3 }),
  Object.freeze({ id: 'collection', label: '收藏视频', aspect: 'landscape', order: 4 }),
  Object.freeze({ id: 'live', label: '演唱会 / Live', aspect: 'landscape', order: 5 }),
  Object.freeze({ id: 'tech', label: '技术知识', aspect: 'landscape', order: 6 }),
  Object.freeze({ id: 'other', label: '其他影视', aspect: 'landscape', order: 7 })
]);

const VIDEO_SECTION_BY_ID = new Map(VIDEO_SECTION_DEFS.map((s) => [s.id, s]));

export const VIDEO_MIME_MAP = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.wmv': 'video/x-ms-wmv',
  '.rmvb': 'application/vnd.rn-realmedia-vbr',
  '.rm': 'application/vnd.rn-realmedia',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.vob': 'video/mpeg',
  '.3gp': 'video/3gpp',
  '.ogv': 'video/ogg'
});

export const VIDEO_FILE_EXTS = new Set(Object.keys(VIDEO_MIME_MAP));
export const VIDEO_DISC_EXTS = new Set(['.iso', '.mdf', '.nrg']);
export const VIDEO_ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz']);
export const VIDEO_NOTE_EXTS = new Set(['.txt', '.md', '.nfo', '.docx', '.doc', '.pdf']);
export const VIDEO_BROWSER_PLAYABLE_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov']);
export const VIDEO_SUBTITLE_EXTS = new Set(['.ass', '.srt', '.vtt', '.sub', '.ssa', '.sup', '.idx']);
export const VIDEO_DANMAKU_EXTS = new Set(['.xml']);
export const VIDEO_COVER_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

export const VIDEO_COVER_MIME_MAP = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
});

// 递归统计目录内分集时跳过的纯非视频伴随素材目录（绝不误当作正片或特典视频）
const VIDEO_NON_MEDIA_DIR_NAMES = new Set([
  'cds', 'cd', 'ost', 'music', 'soundtrack', 'soundtracks', '特典cd', 'drama', 'dramacd',
  'scans', 'scan', 'bk', 'booklet', 'booklets', 'artwork', 'artworks', 'gallery', 'images', 'image',
  'screenshot', 'screenshots', 'fonts', 'font', 'logs', 'log', 'riplog', 'cue',
  '__macosx', '$recycle.bin', 'system volume information', '.thumbnails'
]);

// 字幕独立存放目录（不含视频，但标记作品含字幕）
const VIDEO_SUBTITLE_DIR_NAMES = new Set([
  'sub', 'subs', 'subtitle', 'subtitles', '字幕', '外挂字幕', '简体字幕', '繁体字幕'
]);

// 特典 / 附加内容目录名精确集（归类为 extra，绝不抢占正片首集）
const VIDEO_EXTRA_DIR_EXACT_NAMES = new Set([
  'sp', 'sps', 'extra', 'extras', 'bonus', 'bonuses', 'featurette', 'featurettes',
  'menu', 'menus', 'pv', 'pvs', 'cm', 'cms', 'ncop', 'nced', 'oped', 'ncoped',
  'trailer', 'trailers', 'preview', 'previews', 'teaser', 'teasers',
  'making', 'interview', 'interviews', 'behind the scenes', 'deleted scenes',
  '映像特典', '特典', '花絮', '预告', '番外特典', '菜单', 'specials', 'special'
]);

// 特典目录名边界词正则（匹配如 "Movie Extras Group" / "BD Extras" 等，避免误伤正片名）
const VIDEO_EXTRA_DIR_HINT_RE = /(?:^|[\s._\-\[\(【（])(extras?|sps|bonus|featurettes?|menus?|ncop|nced|trailers?|making|behind\s+the\s+scenes|映像特典|特典映像|花絮)(?:$|[\s._\-\]\)】）])/i;

// 特典文件名识别（严格匹配方括号标签或独立词边界，不把常规 OVA 正片作品误判成无正片）
const VIDEO_EXTRA_FILE_TAG_RE = /\[(?:SP\d*|NCOP\d*|NCED\d*|OP\d*|ED\d*|PV\d*|CM\d*|Menu\d*|Menus?|IV\d*|Preview\d*|Trailer\d*|Teaser\d*|Making|Bonus|Extra\d*|Creditless[^\]]*|Web\s*Preview\d*|Live\s*&\s*Making|Focus\s*on\s*[^\]]*|Daily\s*Songs?\s*\d*)\]/i;
const VIDEO_EXTRA_FILE_WORD_RE = /(?:^|[\s._\-\(\[])(NCOP\d*|NCED\d*|PV\d*|CM\d*|Menu\d*|BDMenu\d*|Trailer\d*|Teaser\d*|Preview\d*|Creditless)(?:$|[\s._\-\)\]])/i;

// 伴随文件名称后缀剥离（对齐 lib-utils.mjs 并增强常见动漫双语字幕后缀）
const VIDEO_COMPANION_SUFFIX_RE = /\.(danmaku|弹幕|zh|zh-cn|zh-tw|zh-hans|zh-hant|chs|cht|sc|tc|cn|jp|ja|en|eng|chs&jpn|cht&jpn|jpn&chs|jpn&cht|scjp|tcjp|jpsc|jptc|chsjp|chtjp|简日|繁日|简体|繁体|双语|default|forced|sdh)$/i;

// 忽略的纯系统垃圾文件
const SYSTEM_NOISE_FILES = new Set(['desktop.ini', 'thumbs.db', '.ds_store', '.library-disk.json']);

export const DEFAULT_VIDEO_CONFIG = Object.freeze({
  metadataRelDir: '',
  auxFolderNames: Object.freeze([])
});

/**
 * 读取规范化的 config.video 配置（零私有默认值，安全跨机复用）
 */
export function getVideoConfig(config = {}) {
  const raw = config && typeof config.video === 'object' && config.video ? config.video : {};
  const auxFolderNames = Array.isArray(raw.auxFolderNames)
    ? raw.auxFolderNames.map((s) => String(s || '').trim()).filter(Boolean)
    : DEFAULT_VIDEO_CONFIG.auxFolderNames.slice();
  const metadataRelDir = typeof raw.metadataRelDir === 'string'
    ? raw.metadataRelDir.trim()
    : DEFAULT_VIDEO_CONFIG.metadataRelDir;
  return { metadataRelDir, auxFolderNames };
}

function parseSafeVideoMetaRelSegments(rawRel) {
  const trimmed = typeof rawRel === 'string' ? rawRel.trim() : '';
  if (!trimmed || /^[a-zA-Z]:/.test(trimmed) || /^[\\/]/.test(trimmed)) return null;
  const segs = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..' || /[\x00-\x1f<>:"|?*]/.test(s))) {
    return null;
  }
  return segs;
}

/**
 * 判定文件夹名是否命中 config.video.auxFolderNames（兼容带/不带序号前缀，对标 books.mjs）
 */
export function folderMatchesVideoAuxNames(folderName, auxFolderNames = []) {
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
 * 判定盘内相对路径是否命中影视辅助目录（auxFolderNames 或合法相对 metadataRelDir 子树）
 */
export function isVideoAuxRelPath(relPath, config = null) {
  if (!relPath || !config) return false;
  const videoCfg = getVideoConfig(config);
  const relKey = normalizeRelPathKey(relPath);
  if (!relKey) return false;
  if (videoCfg.auxFolderNames.length > 0) {
    const segs = relKey.split('\\').filter(Boolean);
    if (segs.some((seg) => folderMatchesVideoAuxNames(seg, videoCfg.auxFolderNames))) {
      return true;
    }
  }
  const metaSegs = parseSafeVideoMetaRelSegments(videoCfg.metadataRelDir);
  if (metaSegs) {
    const metaKey = metaSegs.join('\\').toLowerCase();
    if (relKey === metaKey || relKey.startsWith(`${metaKey}\\`)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// 工具函数：路径、标识、分类、BV 号与标题解析
// ============================================================================

function toPosixRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function normPosixLower(relPath) {
  return toPosixRelPath(relPath).toLowerCase();
}

function normalizeWinKey(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * 将顶层子分区文件夹名归类到 6 大影视子分区之一（跨中文实盘与英文通用目录结构）
 */
export function classifyVideoSection(topFolderName) {
  const clean = stripOrderPrefix(String(topFolderName || '')).trim();
  const low = clean.toLowerCase();
  if (!low) return 'other';

  if (low === '电影' || low.includes('电影') || /\b(movies?|films?)\b/.test(low)) return 'movie';
  if (low === '电视剧' || low.includes('电视剧') || low.includes('剧集') || low.includes('美剧') || low.includes('日剧') || low.includes('韩剧') || /\b(series|tv|tvshows?|dramas?)\b/.test(low)) return 'series';
  if (low === '动漫' || low.includes('动漫') || low.includes('番剧') || low.includes('动画') || /\b(anime|bangumi|animation)\b/.test(low)) return 'anime';
  if (low.includes('收藏的视频') || low.includes('收藏') || low.includes('b站') || low.includes('bilibili') || /\b(collections?|favorites?|clips?)\b/.test(low)) return 'collection';
  if (low.includes('演唱会') || low.includes('音乐会') || low.includes('演出') || /\b(live|concerts?|mv|music\s*videos?)\b/.test(low)) return 'live';
  if (low.includes('技术') || low.includes('知识') || low.includes('教程') || low.includes('课程') || /\b(tech|tutorials?|courses?|education|knowledge)\b/.test(low)) return 'tech';
  return 'other';
}

export function isPosterSection(section) {
  return section === 'movie' || section === 'series' || section === 'anime';
}

export function getSectionAspect(section) {
  return isPosterSection(section) ? 'poster' : 'landscape';
}

export function getSectionLabel(section) {
  return VIDEO_SECTION_BY_ID.get(section)?.label || '其他影视';
}

export function makeVideoWorkId(diskUid, relPath) {
  const key = `${String(diskUid || '').trim()}|vid|${normPosixLower(relPath)}`;
  return `vid-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
}

export function makeVideoEpisodeId(diskUid, relPath) {
  const key = `${String(diskUid || '').trim()}|vep|${normPosixLower(relPath)}`;
  return `vep-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
}

export function makeVideoGroupId(section, groupPath) {
  const key = `${String(section || 'other').toLowerCase()}|grp|${String(groupPath || '').toLowerCase()}`;
  return `vg-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`;
}

/**
 * 校验是否为合法的影视 workKey（严格复用 library-index.json 与 user_marks 的 work:video:* 格式）
 */
export function isVideoWorkKey(workKey) {
  return (
    typeof workKey === 'string' &&
    workKey.startsWith('work:video:') &&
    workKey.length > 'work:video:'.length &&
    workKey.length <= 512 &&
    !/[\x00-\x1f]/.test(workKey)
  );
}

/**
 * 从文件名提取 B 站 BV 号（严格保留后 10 位原始大小写！）、可选 cid 与 av 号
 */
export function extractBilibiliIds(rawName) {
  const name = String(rawName || '');
  let bvId = '';
  let cid = '';
  let avId = '';

  const bvMatch = name.match(/(?:^|[^0-9A-Za-z])(BV[0-9A-Za-z]{10})(?:[._-](\d{5,15}))?(?:$|[^0-9A-Za-z])/i);
  if (bvMatch) {
    // B 站 BV 号大小写敏感，仅规范前缀 BV 为大写，后 10 位保持原样
    bvId = `BV${bvMatch[1].slice(2)}`;
    if (bvMatch[2]) cid = bvMatch[2];
  } else {
    const avMatch = name.match(/(?:^|[^0-9A-Za-z])(av\d{5,12})(?:[._-](\d{5,15}))?(?:$|[^0-9A-Za-z])/i);
    if (avMatch) {
      avId = avMatch[1].toLowerCase();
      if (avMatch[2]) cid = avMatch[2];
    }
  }

  if (!cid) {
    // 无 BV 号但文件名末尾带独立数字 cid（如 xxx.30174546610.mp4，长度 7..15 位）
    const extStripped = name.replace(/\.[^.]+$/, '');
    const cidOnly = extStripped.match(/\.(\d{7,15})$/);
    if (cidOnly) {
      cid = cidOnly[1];
    }
  }

  return { bvId, cid, avId };
}

/**
 * 清理视频文件名用于界面卡片标题展示：剥离扩展名、.BVxxxxxxxxxx.cid 与孤立长数字 cid 尾缀
 */
export function cleanVideoDisplayTitle(rawName, { isFile = true } = {}) {
  let s = String(rawName || '').trim();
  if (!s) return '';
  if (isFile) {
    const ext = path.extname(s);
    if (ext && ext.length <= 12) {
      s = s.slice(0, -ext.length).trim();
    }
    let prev = '';
    while (prev !== s) {
      prev = s;
      s = s.replace(/[._-]BV[0-9A-Za-z]{10}(?:[._-]\d{5,15})?$/i, '');
      s = s.replace(/[._-]av\d{5,12}(?:[._-]\d{5,15})?$/i, '');
      s = s.replace(/\.\d{7,15}$/, '');
      s = s.trim();
    }
  }
  return s || String(rawName || '').trim();
}

/**
 * 从电影/剧集/动漫目录名解析年份、尾注（如 - 「...」 / - [...]）与干净片名（供刮削与副标使用）
 */
export function parseVideoFolderMeta(rawName) {
  const original = String(rawName || '').trim();
  if (!original) {
    return { cleanTitle: '', year: 0, editionNote: '' };
  }

  let s = stripOrderPrefix(original);
  const notes = [];

  // 提取末尾带分隔符的备注块（如 " - 「一个原盘画质，一个60fps的」" 或 " - [未完成]"）
  let prev = '';
  while (prev !== s) {
    prev = s;
    const m = s.match(/\s*[-—–]\s*(?:「([^」]+)」|\[([^\]]+)\]|【([^】]+)】)\s*$/);
    if (m) {
      const note = (m[1] || m[2] || m[3] || '').trim();
      if (note) notes.unshift(note);
      s = s.slice(0, m.index).trim();
    }
  }

  // 提取年份（优先末尾括号 (1994) / （2016） / [1998]）
  let year = 0;
  const trailingYear = s.match(/\s*[(（\[]((?:19|20)\d{2})[)）\]]\s*$/);
  if (trailingYear) {
    const y = Number(trailingYear[1]);
    if (y >= 1900 && y <= 2100) {
      year = y;
      s = s.slice(0, trailingYear.index).trim();
    }
  } else {
    const leadingYear = s.match(/^[(（\[]((?:19|20)\d{2})[)）\]]\s*/);
    if (leadingYear) {
      const y = Number(leadingYear[1]);
      if (y >= 1900 && y <= 2100) {
        year = y;
        s = s.slice(leadingYear[0].length).trim();
      }
    } else {
      const anyYear = s.match(/(?:^|[^0-9])((?:19|20)\d{2})(?:$|[^0-9])/);
      if (anyYear) {
        const y = Number(anyYear[1]);
        if (y >= 1920 && y <= 2100) year = y;
      }
    }
  }

  return {
    cleanTitle: s || original,
    year,
    editionNote: notes.join(' · ').slice(0, 160)
  };
}

/**
 * 解析收藏视频/演出/教程的多级分组路径，提取来源类型、UP 主名与合集系列名
 */
export function parseVideoGroupHierarchy(section, folderPath = []) {
  const cleanSegs = (Array.isArray(folderPath) ? folderPath : [])
    .slice(1)
    .map((seg) => stripOrderPrefix(String(seg || '')).trim())
    .filter(Boolean);

  const groupPath = cleanSegs.join(' / ');
  let collectionSource = '';
  let uploader = '';
  let seriesGroup = '';

  if (cleanSegs.length > 0) {
    collectionSource = cleanSegs[0];
    if (section === 'collection') {
      const firstLow = cleanSegs[0].toLowerCase();
      if (firstLow.includes('up主') || firstLow.includes('up ') || firstLow.includes('作者') || firstLow.includes('合集')) {
        if (cleanSegs.length >= 2) uploader = cleanSegs[1];
        if (cleanSegs.length >= 3) seriesGroup = cleanSegs[2];
      } else if (cleanSegs.length >= 2) {
        seriesGroup = cleanSegs[1];
      }
    } else {
      if (cleanSegs.length >= 2) seriesGroup = cleanSegs[1];
    }
  }

  return {
    groupSegments: cleanSegs,
    groupPath,
    collectionSource,
    uploader,
    seriesGroup
  };
}

// ============================================================================
// 零依赖安全 Kodi / Emby .nfo XML 解析（线性扫描防 ReDoS，防 XXE）
// ============================================================================

function decodeBasicXmlEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d{1,7});/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 线性时间剥离 XML 注释与 DOCTYPE/ENTITY 声明（彻底杜绝 XXE 与嵌套正则回溯）
 */
function sanitizeXmlForParsing(rawXml) {
  let text = String(rawXml || '').replace(/^\uFEFF/, '');
  if (text.length > MAX_NFO_READ_BYTES) {
    text = text.slice(0, MAX_NFO_READ_BYTES);
  }
  // 线性移除 <!-- ... --> 注释
  let out = '';
  let i = 0;
  while (i < text.length) {
    const cStart = text.indexOf('<!--', i);
    if (cStart < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, cStart);
    const cEnd = text.indexOf('-->', cStart + 4);
    if (cEnd < 0) break;
    i = cEnd + 3;
  }
  text = out;

  // 线性移除 <!DOCTYPE ...> 与 <!ENTITY ...>（拒绝任何实体定义与外部 DTD）
  out = '';
  i = 0;
  const low = text.toLowerCase();
  while (i < text.length) {
    const d1 = low.indexOf('<!doctype', i);
    const d2 = low.indexOf('<!entity', i);
    let hit = -1;
    if (d1 >= 0 && d2 >= 0) hit = Math.min(d1, d2);
    else hit = d1 >= 0 ? d1 : d2;
    if (hit < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, hit);
    let depth = 0;
    let j = hit;
    let inQuote = '';
    while (j < text.length) {
      const ch = text[j];
      if (inQuote) {
        if (ch === inQuote) inQuote = '';
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '<' || ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth = Math.max(0, depth - 1);
      } else if (ch === '>') {
        depth--;
        if (depth <= 0) {
          j++;
          break;
        }
      }
      j++;
    }
    i = j;
  }
  return out;
}

/**
 * O(N) 线性提取指定 XML 标签的原始节点（attrs + inner），绝不发生正则回溯
 */
function findXmlElementsLinear(xmlText, tagName, maxMatches = 64) {
  const results = [];
  const lowerTag = String(tagName || '').toLowerCase();
  if (!lowerTag) return results;

  const low = xmlText.toLowerCase();
  const openToken = `<${lowerTag}`;
  const closeToken = `</${lowerTag}>`;
  let cursor = 0;

  while (cursor < xmlText.length && results.length < maxMatches) {
    const start = low.indexOf(openToken, cursor);
    if (start < 0) break;

    const afterNameIdx = start + openToken.length;
    const boundary = xmlText[afterNameIdx];
    if (boundary && !/[\s/>]/.test(boundary)) {
      cursor = afterNameIdx;
      continue;
    }

    const openEnd = xmlText.indexOf('>', afterNameIdx);
    if (openEnd < 0) break;

    // 自闭合标签 <plot />
    if (xmlText[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }

    const attrs = xmlText.slice(afterNameIdx, openEnd).trim();
    const closeIdx = low.indexOf(closeToken, openEnd + 1);
    if (closeIdx < 0) break;

    const inner = xmlText.slice(openEnd + 1, closeIdx);
    results.push({ attrs, inner });
    cursor = closeIdx + closeToken.length;
  }
  return results;
}

function cleanXmlTextValue(inner, { preserveNewlines = false, maxLen = 400 } = {}) {
  let s = decodeBasicXmlEntities(inner);
  // 若内部仍残留零星标签，线性移除
  if (s.includes('<')) {
    s = s.replace(/<[^>]{1,120}>/g, '');
  }
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  if (preserveNewlines) {
    s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  } else {
    s = s.replace(/\s+/g, ' ').trim();
  }
  return s.slice(0, maxLen);
}

function parseXmlAttr(attrs, attrName) {
  const lowAttrs = String(attrs || '').toLowerCase();
  const key = `${String(attrName || '').toLowerCase()}=`;
  const idx = lowAttrs.indexOf(key);
  if (idx < 0) return '';
  let pos = idx + key.length;
  while (pos < attrs.length && /\s/.test(attrs[pos])) pos++;
  const quote = attrs[pos];
  if (quote === '"' || quote === "'") {
    const end = attrs.indexOf(quote, pos + 1);
    if (end > pos) return decodeBasicXmlEntities(attrs.slice(pos + 1, end)).trim();
  }
  return '';
}

export function normalizeVideoStringList(raw, { maxItems = 12, maxLen = 64 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

const VIDEO_GENRE_ZH_MAP = Object.freeze({
  comedy: '喜剧',
  drama: '剧情',
  romance: '爱情',
  action: '动作',
  adventure: '冒险',
  'action & adventure': '动作冒险',
  'action and adventure': '动作冒险',
  animation: '动画',
  anime: '动画',
  'sci-fi': '科幻',
  scifi: '科幻',
  'science fiction': '科幻',
  'sci-fi & fantasy': '科幻奇幻',
  'sci-fi and fantasy': '科幻奇幻',
  fantasy: '奇幻',
  thriller: '惊悚',
  crime: '犯罪',
  mystery: '悬疑',
  suspense: '悬疑',
  horror: '恐怖',
  war: '战争',
  'war & politics': '战争政治',
  'war and politics': '战争政治',
  history: '历史',
  biography: '传记',
  family: '家庭',
  documentary: '纪录片',
  music: '音乐',
  musical: '歌舞',
  western: '西部',
  sport: '运动',
  sports: '运动',
  kids: '儿童',
  soap: '肥皂剧',
  talk: '脱口秀',
  reality: '真人秀',
  news: '新闻',
  'tv movie': '电视电影',
  short: '短片',
  'film-noir': '黑色电影',
  'slice of life': '日常',
  mecha: '机甲',
  psychological: '心理',
  supernatural: '超自然'
});

export function normalizeVideoGenres(raw) {
  if (!Array.isArray(raw)) return [];
  const mapped = raw.map((item) => {
    const clean = String(item || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const zh = VIDEO_GENRE_ZH_MAP[clean.toLowerCase()];
    return zh || clean;
  });
  return normalizeVideoStringList(mapped, { maxItems: 8, maxLen: 32 });
}

function normalizeScore10(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0 || n > 10) return null;
  return Math.round(n * 10) / 10;
}

function normalizePremieredDate(rawVal) {
  const s = String(rawVal || '').replace(/[\x00-\x1f]/g, '').trim();
  const m = s.match(/^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (!m) return '';
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  return `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function normalizeMpaaRating(rawVal) {
  const raw = String(rawVal || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const parts = raw.split(/\s*\/\s*/).filter(Boolean);
  for (const part of parts) {
    let cleaned = part
      .replace(/^[A-Za-z]{2,3}\s*:\s*/, '')
      .replace(/^Rated\s+/i, '')
      .replace(/\s+for\s+.+$/i, '')
      .trim();
    if (cleaned) return cleaned.slice(0, 24);
  }
  return raw.slice(0, 24);
}

function normalizeSafeHttpUrl(rawVal, maxLen = 400) {
  const s = String(rawVal || '').replace(/[\x00-\x1f]/g, '').trim();
  if (!s || s.length > maxLen || /\s/.test(s)) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

function inferVideoResolutionTag(width, height) {
  if (width >= 7600 || height >= 4300) return '8K';
  if (width >= 3800 || height >= 2000) return '4K';
  if (width >= 2500 || height >= 1400) return '2K';
  if (width >= 1800 || height >= 1000) return '1080p';
  if (width >= 1200 || height >= 700) return '720p';
  if (width >= 700 || height >= 480) return '480p';
  if (height > 0) return `${height}p`;
  return '';
}

function normalizeVideoCodecLabel(raw) {
  const s = String(raw || '').replace(/[\x00-\x1f]/g, '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'hevc' || low === 'h265' || low === 'h.265' || low === 'x265' || low === 'hvc1' || low === 'hev1') return 'HEVC';
  if (low === 'h264' || low === 'h.264' || low === 'avc' || low === 'avc1' || low === 'x264') return 'H.264';
  if (low === 'av1' || low === 'av01') return 'AV1';
  if (low === 'vp9' || low === 'vp09') return 'VP9';
  if (low === 'mpeg2video' || low === 'mpeg2' || low === 'mpeg-2') return 'MPEG-2';
  if (low === 'vc1' || low === 'vc-1') return 'VC-1';
  return s.toUpperCase().slice(0, 24);
}

function normalizeAudioCodecLabel(raw) {
  const s = String(raw || '').replace(/[\x00-\x1f]/g, '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if ((low.includes('truehd') || low === 'mlp') && low.includes('atmos')) return 'TrueHD Atmos';
  if (low.includes('truehd') || low === 'mlp') return 'TrueHD';
  if (low.includes('dts-hd') || low.includes('dtshd') || low === 'dts_hd_ma') return 'DTS-HD MA';
  if (low.startsWith('dts')) return 'DTS';
  if (low === 'eac3' || low === 'e-ac-3' || low === 'dd+' || low === 'ec-3') return 'EAC3';
  if (low === 'ac3' || low === 'ac-3' || low === 'a52') return 'AC3';
  if (low === 'aac' || low === 'mp4a') return 'AAC';
  if (low === 'flac') return 'FLAC';
  if (low === 'opus') return 'Opus';
  if (low.startsWith('pcm') || low === 'lpcm') return 'PCM';
  if (low === 'mp3') return 'MP3';
  return s.toUpperCase().slice(0, 24);
}

function normalizeHdrLabel(rawHdr, rawTransfer = '') {
  const combined = `${rawHdr || ''} ${rawTransfer || ''}`.toLowerCase();
  if (!combined.trim()) return '';
  if (combined.includes('dolby') || combined.includes('dovi') || /\bdv\b/.test(combined)) return 'Dolby Vision';
  if (combined.includes('hdr10+') || combined.includes('hdr10plus')) return 'HDR10+';
  if (combined.includes('hdr10')) return 'HDR10';
  if (combined.includes('hlg') || combined.includes('arib-std-b67')) return 'HLG';
  if (combined.includes('hdr') || combined.includes('smpte2084') || /\bpq\b/.test(combined)) return 'HDR';
  return String(rawHdr || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 24);
}

function normalizeSourceTypeLabel(raw) {
  const s = String(raw || '').replace(/[\x00-\x1f]/g, '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'bluray' || low === 'blu-ray' || low === 'bd') return 'BluRay';
  if (low === 'remux') return 'REMUX';
  if (low === 'web-dl' || low === 'webdl') return 'WEB-DL';
  if (low === 'webrip') return 'WEBRip';
  if (low === 'bdrip') return 'BDRip';
  if (low === 'hdtv') return 'HDTV';
  if (low === 'dvd' || low === 'dvdrip') return 'DVD';
  return s.slice(0, 32);
}

function parseNfoMediaInfo(sanitized) {
  const sourceType = normalizeSourceTypeLabel(
    findXmlElementsLinear(sanitized, 'source', 4)
      .map((e) => cleanXmlTextValue(e.inner, { maxLen: 40 }))
      .find(Boolean) || ''
  );
  const fileInfoBlocks = findXmlElementsLinear(sanitized, 'fileinfo', 2);
  const streamScope = fileInfoBlocks.length > 0 ? fileInfoBlocks[0].inner : sanitized;
  const streamBlocks = findXmlElementsLinear(streamScope, 'streamdetails', 2);
  if (streamBlocks.length === 0) {
    if (!sourceType) return null;
    return {
      resolution: '',
      width: 0,
      height: 0,
      videoCodec: '',
      hdr: '',
      fps: 0,
      audioTracks: [],
      subtitleLangs: [],
      sourceType
    };
  }
  const sdInner = streamBlocks[0].inner;
  const subText = (scope, tag, maxLen = 64) => {
    const els = findXmlElementsLinear(scope, tag, 2);
    return els.length > 0 ? cleanXmlTextValue(els[0].inner, { maxLen }) : '';
  };

  let width = 0;
  let height = 0;
  let videoCodec = '';
  let hdr = '';
  let fps = 0;
  const videoEls = findXmlElementsLinear(sdInner, 'video', 4);
  if (videoEls.length > 0) {
    const vInner = videoEls[0].inner;
    const w = Math.round(Number(subText(vInner, 'width', 16)));
    const h = Math.round(Number(subText(vInner, 'height', 16)));
    if (Number.isFinite(w) && w > 0 && w <= 16384) width = w;
    if (Number.isFinite(h) && h > 0 && h <= 16384) height = h;
    videoCodec = normalizeVideoCodecLabel(subText(vInner, 'codec', 32));
    hdr = normalizeHdrLabel(
      subText(vInner, 'hdrtype', 32) || subText(vInner, 'hdr', 32),
      subText(vInner, 'transfercharacteristics', 32)
    );
    const rawFps = Number(subText(vInner, 'framerate', 24));
    if (Number.isFinite(rawFps) && rawFps > 0 && rawFps <= 240) {
      fps = Math.round(rawFps * 1000) / 1000;
    }
  }
  const resolution = inferVideoResolutionTag(width, height);

  const audioTracks = [];
  for (const aEl of findXmlElementsLinear(sdInner, 'audio', 12)) {
    if (audioTracks.length >= 6) break;
    const codec = normalizeAudioCodecLabel(subText(aEl.inner, 'codec', 32));
    const rawCh = subText(aEl.inner, 'channels', 16);
    const chNum = Number(rawCh);
    const channels = Number.isFinite(chNum) && chNum > 0 && chNum <= 32 ? Math.round(chNum * 10) / 10 : 0;
    const language = subText(aEl.inner, 'language', 24).toLowerCase().slice(0, 16);
    if (!codec && !channels && !language) continue;
    audioTracks.push({ codec, channels, language });
  }

  const subtitleLangs = normalizeVideoStringList(
    findXmlElementsLinear(sdInner, 'subtitle', 24).map((sEl) => subText(sEl.inner, 'language', 24).toLowerCase()),
    { maxItems: 10, maxLen: 16 }
  );

  if (!resolution && !width && !height && !videoCodec && !hdr && !fps && audioTracks.length === 0 && subtitleLangs.length === 0 && !sourceType) {
    return null;
  }
  return {
    resolution,
    width,
    height,
    videoCodec,
    hdr,
    fps,
    audioTracks,
    subtitleLangs,
    sourceType
  };
}

/**
 * 纯 Node 轻量安全解析 Kodi / Emby / tinyMediaManager .nfo XML
 */
export function parseNfoXml(rawXml) {
  const sanitized = sanitizeXmlForParsing(rawXml);
  const low = sanitized.toLowerCase();
  let rootType = '';
  if (low.includes('<tvshow')) rootType = 'tvshow';
  else if (low.includes('<movie')) rootType = 'movie';
  else if (low.includes('<episodedetails')) rootType = 'episode';

  const firstText = (tag, opts) => {
    const els = findXmlElementsLinear(sanitized, tag, 4);
    for (const el of els) {
      const val = cleanXmlTextValue(el.inner, opts);
      if (val) return val;
    }
    return '';
  };

  const title = firstText('title', { maxLen: 200 });
  const originalTitle = firstText('originaltitle', { maxLen: 200 });
  const tagline = firstText('tagline', { maxLen: 240 });
  const plot = firstText('plot', { preserveNewlines: true, maxLen: 2000 });
  const outline = firstText('outline', { preserveNewlines: true, maxLen: 2000 });
  const description = plot || outline || '';

  let premiered = '';
  for (const dateTag of ['premiered', 'aired', 'releasedate']) {
    const p = normalizePremieredDate(firstText(dateTag, { maxLen: 32 }));
    if (p) {
      premiered = p;
      break;
    }
  }

  let year = 0;
  const rawYear = firstText('year', { maxLen: 16 });
  if (/^\d{4}$/.test(rawYear)) {
    const y = Number(rawYear);
    if (y >= 1900 && y <= 2100) year = y;
  }
  if (!year && premiered) {
    year = Number(premiered.slice(0, 4));
  }
  if (!year) {
    for (const dateTag of ['premiered', 'aired', 'releasedate']) {
      const dv = firstText(dateTag, { maxLen: 32 });
      const ym = dv.match(/^((?:19|20)\d{2})\b/);
      if (ym) {
        year = Number(ym[1]);
        break;
      }
    }
  }

  // 解析多源评分 ratings（最多 5 条）及兼容顶层 rating
  let rating = null;
  const ratings = [];
  const seenRatingSource = new Map();
  const ratingsBlocks = findXmlElementsLinear(sanitized, 'ratings', 2);
  if (ratingsBlocks.length > 0) {
    const ratingEls = findXmlElementsLinear(ratingsBlocks[0].inner, 'rating', 12);
    let fallbackScore = null;
    for (const rel of ratingEls) {
      const valEls = findXmlElementsLinear(rel.inner, 'value', 2);
      const rawScoreStr = valEls.length > 0 ? cleanXmlTextValue(valEls[0].inner, { maxLen: 16 }) : '';
      const maxAttr = Number(parseXmlAttr(rel.attrs, 'max'));
      let scoreNum = Number(rawScoreStr);
      if (Number.isFinite(scoreNum) && maxAttr === 100 && scoreNum > 10 && scoreNum <= 100) {
        scoreNum = scoreNum / 10;
      }
      const score = normalizeScore10(scoreNum);
      if (score === null) continue;
      const isDefault = parseXmlAttr(rel.attrs, 'default').toLowerCase() === 'true';
      const source = (parseXmlAttr(rel.attrs, 'name') || 'default').toLowerCase().replace(/[\x00-\x1f]/g, '').trim().slice(0, 32) || 'default';
      const votesEls = findXmlElementsLinear(rel.inner, 'votes', 2);
      const rawVotes = votesEls.length > 0 ? cleanXmlTextValue(votesEls[0].inner, { maxLen: 24 }).replace(/,/g, '') : '';
      const vNum = Math.round(Number(rawVotes));
      const votes = Number.isFinite(vNum) && vNum > 0 ? vNum : 0;

      const entry = { source, value: score, votes, isDefault };
      if (seenRatingSource.has(source)) {
        const idx = seenRatingSource.get(source);
        if (isDefault && !ratings[idx].isDefault) ratings[idx] = entry;
      } else if (ratings.length < 5) {
        seenRatingSource.set(source, ratings.length);
        ratings.push(entry);
      }

      if (isDefault && rating === null) rating = score;
      if (fallbackScore === null) fallbackScore = score;
    }
    if (rating === null) rating = fallbackScore;
  }
  if (rating === null) {
    for (const rel of findXmlElementsLinear(sanitized, 'rating', 6)) {
      if (rel.inner.includes('<')) continue;
      const score = normalizeScore10(cleanXmlTextValue(rel.inner, { maxLen: 16 }));
      if (score !== null) {
        rating = score;
        if (ratings.length === 0) {
          const topVotes = Math.round(Number(firstText('votes', { maxLen: 24 }).replace(/,/g, '')));
          ratings.push({
            source: 'default',
            value: score,
            votes: Number.isFinite(topVotes) && topVotes > 0 ? topVotes : 0,
            isDefault: true
          });
        }
        break;
      }
    }
  }

  const runtimeRaw = firstText('runtime', { maxLen: 32 });
  const runtimeMatch = runtimeRaw.match(/\d+/);
  const runtimeMinutes = runtimeMatch ? Math.min(9999, Number(runtimeMatch[0])) : 0;

  // 严格剥离 <tag>：仅提取 <genre> 并经中英文映射表规范中文化（去重限 8 项）
  const genres = normalizeVideoGenres(
    findXmlElementsLinear(sanitized, 'genre', 24).map((e) => cleanXmlTextValue(e.inner, { maxLen: 48 }))
  );

  const country = normalizeVideoStringList(
    findXmlElementsLinear(sanitized, 'country', 8).flatMap((e) =>
      cleanXmlTextValue(e.inner, { maxLen: 120 }).split(/\s*[/、]\s*/)
    ),
    { maxItems: 4, maxLen: 48 }
  );

  const mpaa = normalizeMpaaRating(
    firstText('mpaa', { maxLen: 120 }) || firstText('certification', { maxLen: 120 })
  );

  const directors = normalizeVideoStringList(
    findXmlElementsLinear(sanitized, 'director', 8).map((e) => cleanXmlTextValue(e.inner, { maxLen: 80 })),
    { maxItems: 5, maxLen: 80 }
  );

  const writers = normalizeVideoStringList(
    findXmlElementsLinear(sanitized, 'credits', 10).map((e) => cleanXmlTextValue(e.inner, { maxLen: 80 })),
    { maxItems: 5, maxLen: 80 }
  );

  const cast = [];
  const seenCast = new Set();
  for (const a of findXmlElementsLinear(sanitized, 'actor', 24)) {
    const nameEls = findXmlElementsLinear(a.inner, 'name', 1);
    const name = nameEls.length > 0 ? cleanXmlTextValue(nameEls[0].inner, { maxLen: 80 }) : '';
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenCast.has(key)) continue;
    seenCast.add(key);
    const roleEls = findXmlElementsLinear(a.inner, 'role', 1);
    const role = roleEls.length > 0 ? cleanXmlTextValue(roleEls[0].inner, { maxLen: 120 }) : '';
    const thumbEls = findXmlElementsLinear(a.inner, 'thumb', 1);
    const avatarUrl = thumbEls.length > 0 ? normalizeSafeHttpUrl(cleanXmlTextValue(thumbEls[0].inner, { maxLen: 420 }), 400) : '';
    cast.push({ name, role, avatarUrl });
    if (cast.length >= 12) break;
  }
  const actors = cast.slice(0, 8).map((c) => c.name);

  const studios = normalizeVideoStringList(
    findXmlElementsLinear(sanitized, 'studio', 8).map((e) => cleanXmlTextValue(e.inner, { maxLen: 80 })),
    { maxItems: 4, maxLen: 80 }
  );

  const externalIds = {};
  for (const uidEl of findXmlElementsLinear(sanitized, 'uniqueid', 12)) {
    const t = parseXmlAttr(uidEl.attrs, 'type').toLowerCase();
    const v = cleanXmlTextValue(uidEl.inner, { maxLen: 64 });
    if (v && (t === 'imdb' || t === 'tmdb' || t === 'tvdb' || t === 'bangumi' || t === 'douban')) {
      externalIds[t] = v;
    }
  }
  if (!externalIds.imdb) {
    const imdb = firstText('imdbid', { maxLen: 32 }) || firstText('id', { maxLen: 32 });
    if (/^tt\d{5,}$/i.test(imdb)) externalIds.imdb = imdb;
  }
  if (!externalIds.tmdb) {
    const tmdb = firstText('tmdbid', { maxLen: 32 });
    if (/^\d+$/.test(tmdb)) externalIds.tmdb = tmdb;
  }

  const mediaInfo = parseNfoMediaInfo(sanitized);

  return {
    rootType,
    title,
    originalTitle,
    tagline,
    year,
    premiered,
    description,
    genres,
    country,
    mpaa,
    rating,
    ratings,
    runtimeMinutes,
    directors,
    writers,
    actors,
    cast,
    studios,
    externalIds,
    mediaInfo
  };
}

function readNfoFileSafe(absPath) {
  let fd = null;
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return null;
    const readBytes = Math.min(st.size, MAX_NFO_READ_BYTES);
    fd = fs.openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(readBytes);
    const actual = fs.readSync(fd, buf, 0, readBytes, 0);
    if (actual <= 0) return null;
    const text = decodeTextBufferSmart(buf.subarray(0, actual), { truncated: st.size > MAX_NFO_READ_BYTES });
    return parseNfoXml(text);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// ============================================================================
// 封面魔数校验、外挂路径解析与并发安全元数据存储（对标 books.mjs）
// ============================================================================

/**
 * 严格按二进制魔数校验封面图片格式（仅允许 JPEG / PNG / WebP，拒绝 SVG/HTML 伪装）
 */
export function detectVideoCoverFormat(buf) {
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
  return null;
}

/**
 * 解析影视外挂封面与元数据存放路径：
 * - 默认落在 <portalRoot>/data/video-covers 与 <portalRoot>/data/video-metadata.json；
 * - 预留便携扩展位 config.video.metadataRelDir（仅当 portalRoot 父目录存在 .library-disk.json 且路径合法无穿越时外置，
 *   本机 C 盘常驻主场与默认配置始终走本地 data/，不写死任何本机盘符）。
 */
export function resolveVideoMetaStoragePaths(portalRoot, config = null) {
  if (!portalRoot) {
    return { baseDir: '', coversDir: '', avatarsDir: '', metadataFile: '', external: false };
  }
  const resolvedPortal = path.resolve(portalRoot);
  const defaultBase = path.join(resolvedPortal, 'data');
  const fallback = {
    baseDir: defaultBase,
    coversDir: path.join(defaultBase, 'video-covers'),
    avatarsDir: path.join(defaultBase, 'video-avatars'),
    metadataFile: path.join(defaultBase, 'video-metadata.json'),
    external: false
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

  const segs = parseSafeVideoMetaRelSegments(cfg?.video?.metadataRelDir);
  if (!segs) {
    return fallback;
  }

  const diskRoot = path.dirname(resolvedPortal);
  if (!diskRoot || diskRoot === resolvedPortal || !fs.existsSync(path.join(diskRoot, '.library-disk.json'))) {
    return fallback;
  }

  const baseDir = path.resolve(diskRoot, ...segs);
  const normDisk = normalizeLocalWinPath(diskRoot).replace(/\\+$/, '').toLowerCase();
  const normBase = normalizeLocalWinPath(baseDir).replace(/\\+$/, '').toLowerCase();
  if (!normDisk || !normBase || !normBase.startsWith(`${normDisk}\\`)) {
    return fallback;
  }

  return {
    baseDir,
    coversDir: path.join(baseDir, 'video-covers'),
    avatarsDir: path.join(baseDir, 'video-avatars'),
    metadataFile: path.join(baseDir, 'video-metadata.json'),
    external: true
  };
}

function videoMetaError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code: `VIDEO_METADATA_${code}`, statusCode });
}

function emptyVideoMetadata() {
  return { schemaVersion: VIDEO_METADATA_SCHEMA, updatedAtMs: 0, entries: {} };
}

function videoMetaRevision(store, hasBytes) {
  return hasBytes ? hash(canonicalJson(store.entries)) : '';
}

function normalizeOptionalTimestamp(val, invalid) {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) invalid();
  const rounded = Math.round(val);
  if (!Number.isSafeInteger(rounded) || rounded < 0) invalid();
  return rounded;
}

const SAFE_VIDEO_HASH_RE = /^[a-f0-9]{12,40}$/i;
const SAFE_VIDEO_IMAGE_EXT_RE = /^\.(jpg|jpeg|png|webp)$/i;

function normalizeVideoRatings(raw, { maxItems = 5 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Map();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const value = normalizeScore10(item.value);
    if (value === null) continue;
    const source = String(item.source || 'default').replace(/[\x00-\x1f]/g, '').trim().toLowerCase().slice(0, 32) || 'default';
    const vNum = Math.round(Number(item.votes || 0));
    const votes = Number.isFinite(vNum) && vNum > 0 ? vNum : 0;
    const isDefault = Boolean(item.isDefault);
    const entry = { source, value, votes, isDefault };
    if (seen.has(source)) {
      const idx = seen.get(source);
      if (isDefault && !out[idx].isDefault) out[idx] = entry;
    } else if (out.length < maxItems) {
      seen.set(source, out.length);
      out.push(entry);
    }
  }
  return out;
}

function trimSummaryRatings(raw) {
  const list = normalizeVideoRatings(raw, { maxItems: 5 });
  if (list.length <= 3) return list;
  const defaults = list.filter((r) => r.isDefault);
  const others = list.filter((r) => !r.isDefault);
  return [...defaults, ...others].slice(0, 3);
}

function normalizeVideoCast(raw, { maxItems = 12 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = String(item.name || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const role = String(item.role || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const rawHash = String(item.avatarHash || '').trim().toLowerCase();
    const rawExt = String(item.avatarExt || '').trim().toLowerCase();
    const hasAvatar = SAFE_VIDEO_HASH_RE.test(rawHash) && SAFE_VIDEO_IMAGE_EXT_RE.test(rawExt);
    out.push({
      name,
      role,
      avatarHash: hasAvatar ? rawHash : '',
      avatarExt: hasAvatar ? rawExt : ''
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeVideoStaff(raw, { maxItems = 16 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const role = String(item.role || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 48);
    const name = String(item.name || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!role || !name) continue;
    const key = `${role.toLowerCase()}|${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, name });
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeVideoStills(raw, { maxItems = 4 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const h = String(item.hash || '').trim().toLowerCase();
    const ext = String(item.ext || '').trim().toLowerCase();
    if (!SAFE_VIDEO_HASH_RE.test(h) || !SAFE_VIDEO_IMAGE_EXT_RE.test(ext)) continue;
    const key = `${h}${ext}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ hash: h, ext });
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeVideoMediaInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const wNum = Math.round(Number(raw.width || 0));
  const hNum = Math.round(Number(raw.height || 0));
  const width = Number.isFinite(wNum) && wNum > 0 && wNum <= 16384 ? wNum : 0;
  const height = Number.isFinite(hNum) && hNum > 0 && hNum <= 16384 ? hNum : 0;
  const resolution = String(raw.resolution || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 24) || inferVideoResolutionTag(width, height);
  const videoCodec = normalizeVideoCodecLabel(raw.videoCodec);
  const hdr = normalizeHdrLabel(raw.hdr);
  const fpsNum = Number(raw.fps || 0);
  const fps = Number.isFinite(fpsNum) && fpsNum > 0 && fpsNum <= 240 ? Math.round(fpsNum * 1000) / 1000 : 0;
  const hasDur = raw.durationSeconds !== undefined && raw.durationSeconds !== null && raw.durationSeconds !== '';
  const durNum = hasDur ? Number(raw.durationSeconds) : NaN;
  const durationSeconds = Number.isFinite(durNum) && durNum >= 0 ? Math.round(durNum) : undefined;
  const audioTracks = [];
  if (Array.isArray(raw.audioTracks)) {
    for (const t of raw.audioTracks) {
      if (audioTracks.length >= 6) break;
      if (!t || typeof t !== 'object' || Array.isArray(t)) continue;
      const codec = normalizeAudioCodecLabel(t.codec);
      const chNum = Number(t.channels || 0);
      const channels = Number.isFinite(chNum) && chNum > 0 && chNum <= 32 ? Math.round(chNum * 10) / 10 : 0;
      const language = String(t.language || '').replace(/[\x00-\x1f]/g, '').trim().toLowerCase().slice(0, 16);
      if (!codec && !channels && !language) continue;
      audioTracks.push({ codec, channels, language });
    }
  }
  const subtitleLangs = normalizeVideoStringList(
    Array.isArray(raw.subtitleLangs) ? raw.subtitleLangs.map((s) => String(s || '').toLowerCase()) : [],
    { maxItems: 10, maxLen: 16 }
  );
  const sourceType = normalizeSourceTypeLabel(raw.sourceType);
  if (!resolution && !width && !height && !videoCodec && !hdr && !fps && !durationSeconds && audioTracks.length === 0 && subtitleLangs.length === 0 && !sourceType) {
    return null;
  }
  return {
    resolution,
    width,
    height,
    videoCodec,
    hdr,
    fps,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    audioTracks,
    subtitleLangs,
    sourceType
  };
}

function normalizeMediaProbeFingerprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sizeBytes = Math.round(Number(raw.sizeBytes));
  const mtimeMs = Math.round(Number(raw.mtimeMs));
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || !Number.isSafeInteger(mtimeMs) || mtimeMs < 0) {
    return null;
  }
  return { sizeBytes, mtimeMs };
}

function validateVideoMetadata(store) {
  const isRec = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const strFields = [
    'title', 'originalTitle', 'description',
    'coverHash', 'coverExt', 'coverSource', 'coverUrl',
    'fanartHash', 'fanartExt',
    'sourceSiteUrl', 'confidence',
    'tagline', 'premiered', 'mpaa', 'broadcastSeason', 'pubDate', 'biliOwner'
  ];
  const invalid = () => {
    throw videoMetaError('INVALID', '影视资料文件结构异常，已停止写入。请保留原件并检查备份。');
  };

  if (isRec(store) && store.schemaVersion !== undefined && store.schemaVersion !== null && store.schemaVersion !== VIDEO_METADATA_SCHEMA) {
    throw videoMetaError('VERSION', '影视资料版本不兼容，已停止操作。请使用支持该版本的程序。');
  }
  if (!isRec(store) || !isRec(store.entries)) invalid();
  if (store.schemaVersion === null) delete store.schemaVersion;

  const rootTs = normalizeOptionalTimestamp(store.updatedAtMs, invalid);
  if (rootTs !== undefined) store.updatedAtMs = rootTs;
  else if (store.updatedAtMs === null) store.updatedAtMs = 0;

  for (const [key, entry] of Object.entries(store.entries)) {
    if (!isVideoWorkKey(key) || !isRec(entry)) invalid();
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

    for (const numKey of ['year', 'coverWidth', 'coverHeight', 'runtimeMinutes', 'episodeTotal', 'danmakuCount', 'biliPages']) {
      if (entry[numKey] === null) {
        delete entry[numKey];
      } else if (entry[numKey] !== undefined) {
        if (typeof entry[numKey] !== 'number' || !Number.isFinite(entry[numKey]) || entry[numKey] < 0) invalid();
      }
    }

    if (entry.rating === null) {
      delete entry.rating;
    } else if (entry.rating !== undefined) {
      if (typeof entry.rating !== 'number' || !Number.isFinite(entry.rating) || entry.rating < 0 || entry.rating > 10) invalid();
    }

    for (const arrKey of ['genres', 'directors', 'actors', 'country', 'writers', 'studios']) {
      if (entry[arrKey] === null) {
        delete entry[arrKey];
      } else if (entry[arrKey] !== undefined) {
        if (!Array.isArray(entry[arrKey]) || entry[arrKey].some((v) => typeof v !== 'string')) invalid();
      }
    }

    if (entry.ratings === null) {
      delete entry.ratings;
    } else if (entry.ratings !== undefined) {
      if (!Array.isArray(entry.ratings)) invalid();
      for (const r of entry.ratings) {
        if (!isRec(r) || typeof r.source !== 'string') invalid();
        if (typeof r.value !== 'number' || !Number.isFinite(r.value) || r.value < 0 || r.value > 10) invalid();
        if (r.votes !== undefined && r.votes !== null && (typeof r.votes !== 'number' || !Number.isFinite(r.votes) || r.votes < 0)) invalid();
        if (r.isDefault !== undefined && r.isDefault !== null && typeof r.isDefault !== 'boolean') invalid();
      }
    }

    if (entry.cast === null) {
      delete entry.cast;
    } else if (entry.cast !== undefined) {
      if (!Array.isArray(entry.cast)) invalid();
      for (const c of entry.cast) {
        if (!isRec(c) || typeof c.name !== 'string') invalid();
        for (const ck of ['role', 'avatarHash', 'avatarExt', 'avatarUrl']) {
          if (c[ck] !== undefined && c[ck] !== null && typeof c[ck] !== 'string') invalid();
        }
      }
    }

    if (entry.staff === null) {
      delete entry.staff;
    } else if (entry.staff !== undefined) {
      if (!Array.isArray(entry.staff)) invalid();
      for (const s of entry.staff) {
        if (!isRec(s) || typeof s.role !== 'string' || typeof s.name !== 'string') invalid();
      }
    }

    if (entry.stills === null) {
      delete entry.stills;
    } else if (entry.stills !== undefined) {
      if (!Array.isArray(entry.stills)) invalid();
      for (const st of entry.stills) {
        if (!isRec(st) || typeof st.hash !== 'string' || typeof st.ext !== 'string') invalid();
      }
    }

    if (entry.mediaInfo === null) {
      delete entry.mediaInfo;
    } else if (entry.mediaInfo !== undefined) {
      const mi = entry.mediaInfo;
      if (!isRec(mi)) invalid();
      for (const mk of ['resolution', 'videoCodec', 'hdr', 'sourceType']) {
        if (mi[mk] !== undefined && mi[mk] !== null && typeof mi[mk] !== 'string') invalid();
      }
      for (const mn of ['width', 'height', 'fps', 'durationSeconds']) {
        if (mi[mn] !== undefined && mi[mn] !== null && (typeof mi[mn] !== 'number' || !Number.isFinite(mi[mn]) || mi[mn] < 0)) invalid();
      }
      if (mi.audioTracks !== undefined && mi.audioTracks !== null) {
        if (!Array.isArray(mi.audioTracks)) invalid();
        for (const at of mi.audioTracks) {
          if (!isRec(at)) invalid();
          if (at.codec !== undefined && at.codec !== null && typeof at.codec !== 'string') invalid();
          if (at.language !== undefined && at.language !== null && typeof at.language !== 'string') invalid();
          if (at.channels !== undefined && at.channels !== null && typeof at.channels !== 'number' && typeof at.channels !== 'string') invalid();
        }
      }
      if (mi.subtitleLangs !== undefined && mi.subtitleLangs !== null) {
        if (!Array.isArray(mi.subtitleLangs) || mi.subtitleLangs.some((v) => typeof v !== 'string')) invalid();
      }
    }

    if (entry.mediaProbeFingerprint === null) {
      delete entry.mediaProbeFingerprint;
    } else if (entry.mediaProbeFingerprint !== undefined) {
      const fp = entry.mediaProbeFingerprint;
      if (!isRec(fp)) invalid();
      if (typeof fp.sizeBytes !== 'number' || !Number.isFinite(fp.sizeBytes) || fp.sizeBytes < 0) invalid();
      if (typeof fp.mtimeMs !== 'number' || !Number.isFinite(fp.mtimeMs) || fp.mtimeMs < 0) invalid();
    }

    if (entry.externalIds === null) {
      delete entry.externalIds;
    } else if (entry.externalIds !== undefined) {
      if (!isRec(entry.externalIds)) invalid();
      for (const v of Object.values(entry.externalIds)) {
        if (typeof v !== 'string') invalid();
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

function videoMetadataFileExists(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) {
    throw videoMetaError('IO', '影视资料路径不是普通文件，已停止操作。', 503);
  }
  return Boolean(st);
}

function readVideoMetadataFile(file, { allowMissing = false } = {}) {
  let bytes;
  try {
    if (!videoMetadataFileExists(file)) {
      if (!allowMissing && videoMetadataFileExists(`${file}.bak`)) {
        throw videoMetaError('MISSING', '影视资料文件缺失，但备份仍在。请先检查备份再恢复。');
      }
      return { bytes: null, store: emptyVideoMetadata() };
    }
    bytes = fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'VIDEO_METADATA_MISSING') throw err;
    throw videoMetaError('IO', '暂时无法读取影视资料，请检查磁盘和文件权限后重试。', 503);
  }
  let store;
  try {
    store = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw videoMetaError('INVALID', '影视资料文件无法解析，原件已保留。请检查同目录 .bak 备份恢复。');
  }
  validateVideoMetadata(store);
  return { bytes, store };
}

function withVideoMetadataLocks(files, run) {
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
        videoMetadataFileExists(file);
        const lockPath = `${file}.lock`;
        videoMetadataFileExists(lockPath);
        const lock = new DatabaseSync(lockPath);
        locks.push(lock);
        lock.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
      }
    } catch (err) {
      if (err.code === 'VIDEO_METADATA_IO') throw err;
      throw videoMetaError('LOCKED', '影视资料正在更新或目录不可写，请稍后重试。', 503);
    }
    return run();
  } finally {
    for (const lock of locks.reverse()) {
      try { lock.close(); } catch {}
    }
  }
}

function nextVideoMetaTime(store, previous = null) {
  const t = Math.max(Date.now(), (store.updatedAtMs || 0) + 1, (previous?.updatedAtMs || 0) + 1);
  if (!Number.isSafeInteger(t)) throw videoMetaError('INVALID', '影视资料的版本时间异常，已停止写入。');
  return t;
}

function checkVideoMetaVersion(file, previous, { createdBackup = false } = {}) {
  const current = readVideoMetadataFile(file, { allowMissing: createdBackup && previous === null }).bytes;
  if (previous === null ? current !== null : !current?.equals(previous)) {
    throw videoMetaError('CONFLICT', '影视资料已被其他操作更新，请重新读取后再保存。');
  }
}

function commitVideoMetadata(file, before, store) {
  validateVideoMetadata(store);
  const bytes = Buffer.from(JSON.stringify(store, null, 2));
  try {
    checkVideoMetaVersion(file, before.bytes);
    videoMetadataFileExists(`${file}.bak`);
    if (before.bytes === null) {
      writeFileAtomic(file, bytes, null);
      writeFileAtomic(`${file}.bak`, bytes, null);
    } else {
      writeFileAtomic(`${file}.bak`, before.bytes, null);
      writeFileAtomic(file, bytes, null);
    }
  } catch (err) {
    if (String(err.code || '').startsWith('VIDEO_METADATA_')) throw err;
    throw videoMetaError('IO', '影视资料或备份写入失败，请检查磁盘空间和权限。', 503);
  }
  return bytes;
}

function videoMetadataView({ bytes, store }) {
  const entries = {};
  const resets = {};
  for (const [key, entry] of Object.entries(store.entries)) {
    if (entry.deleted) resets[key] = entry.updatedAtMs;
    else entries[key] = entry;
  }
  return {
    schemaVersion: VIDEO_METADATA_SCHEMA,
    updatedAtMs: store.updatedAtMs || 0,
    entries,
    resets,
    revision: videoMetaRevision(store, Boolean(bytes))
  };
}

export function readVideoMetadataStore(portalRoot, config = null) {
  if (!portalRoot) return { ...emptyVideoMetadata(), resets: {}, revision: '' };
  const { metadataFile } = resolveVideoMetaStoragePaths(portalRoot, config);
  return videoMetadataView(readVideoMetadataFile(metadataFile));
}

export function writeVideoMetadataStore(portalRoot, store, config = null, { expectedRevision } = {}) {
  if (!portalRoot) throw new Error('portalRoot 缺失，无法写入影视元数据');
  const { metadataFile } = resolveVideoMetaStoragePaths(portalRoot, config);
  return withVideoMetadataLocks([metadataFile], () => {
    const before = readVideoMetadataFile(metadataFile);
    const currentRev = videoMetaRevision(before.store, Boolean(before.bytes));
    const expectedRev = expectedRevision !== undefined ? expectedRevision : store?.revision;
    if (before.bytes !== null) {
      if (typeof expectedRev !== 'string' || expectedRev !== currentRev) {
        throw videoMetaError('CONFLICT', '影视资料快照已变化，请重新读取后再保存。');
      }
    } else if (expectedRev !== undefined && expectedRev !== '') {
      throw videoMetaError('CONFLICT', '影视资料快照已变化，请重新读取后再保存。');
    }
    const candidate = store && typeof store === 'object' ? structuredClone(store) : store;
    validateVideoMetadata(candidate);
    const next = before.store;
    for (const key of new Set([...Object.keys(next.entries), ...Object.keys(candidate.entries)])) {
      const prev = next.entries[key];
      const value = candidate.entries[key];
      if ((!value && prev?.deleted) || canonicalJson(prev) === canonicalJson(value)) continue;
      next.updatedAtMs = nextVideoMetaTime(next, prev);
      const entry = { ...(value || { deleted: true }), updatedAtMs: next.updatedAtMs };
      if (entry.manualLocked === true || entry.deleted === true) delete entry.scrapedAfterReset;
      next.entries[key] = entry;
    }
    next.schemaVersion = VIDEO_METADATA_SCHEMA;
    const bytes = commitVideoMetadata(metadataFile, before, next);
    return videoMetadataView({ bytes, store: next });
  });
}

function patchVideoMetadata(prev, patch) {
  const next = { ...prev };
  if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
    next.title = String(patch.title || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 200);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'originalTitle')) {
    next.originalTitle = String(patch.originalTitle || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 200);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
    next.description = String(patch.description || '').replace(/\r\n?/g, '\n').trim().slice(0, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'year')) {
    const y = Number(patch.year);
    if (Number.isInteger(y) && y >= 1900 && y <= 2100) next.year = y;
    else delete next.year;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'rating')) {
    const sc = normalizeScore10(patch.rating);
    if (sc !== null) next.rating = sc;
    else delete next.rating;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'runtimeMinutes')) {
    const rt = Number(patch.runtimeMinutes);
    if (Number.isFinite(rt) && rt > 0 && rt <= 9999) next.runtimeMinutes = Math.round(rt);
    else delete next.runtimeMinutes;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'genres')) {
    next.genres = normalizeVideoGenres(patch.genres);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'directors')) {
    next.directors = normalizeVideoStringList(patch.directors, { maxItems: 5, maxLen: 80 });
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'actors')) {
    next.actors = normalizeVideoStringList(patch.actors, { maxItems: 8, maxLen: 80 });
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverHash')) {
    next.coverHash = /^[a-f0-9]{12,40}$/i.test(String(patch.coverHash || '')) ? String(patch.coverHash).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverExt')) {
    next.coverExt = /^\.(jpg|jpeg|png|webp)$/i.test(String(patch.coverExt || '')) ? String(patch.coverExt).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverSource')) {
    next.coverSource = String(patch.coverSource || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverUrl')) {
    next.coverUrl = String(patch.coverUrl || '').trim().slice(0, 600);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverWidth')) {
    const w = Math.round(Number(patch.coverWidth || 0));
    if (w > 0 && w <= 20000) next.coverWidth = w;
    else delete next.coverWidth;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'coverHeight')) {
    const h = Math.round(Number(patch.coverHeight || 0));
    if (h > 0 && h <= 20000) next.coverHeight = h;
    else delete next.coverHeight;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'fanartHash')) {
    next.fanartHash = /^[a-f0-9]{12,40}$/i.test(String(patch.fanartHash || '')) ? String(patch.fanartHash).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'fanartExt')) {
    next.fanartExt = /^\.(jpg|jpeg|png|webp)$/i.test(String(patch.fanartExt || '')) ? String(patch.fanartExt).toLowerCase() : '';
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sourceSiteUrl')) {
    next.sourceSiteUrl = String(patch.sourceSiteUrl || '').trim().slice(0, 600);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'externalIds')) {
    const rawIds = patch.externalIds && typeof patch.externalIds === 'object' && !Array.isArray(patch.externalIds)
      ? patch.externalIds
      : {};
    const cleanIds = {};
    for (const [k, v] of Object.entries(rawIds)) {
      const ck = String(k || '').trim().toLowerCase().slice(0, 24);
      const cv = String(v || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 64);
      if (ck && cv) cleanIds[ck] = cv;
    }
    next.externalIds = cleanIds;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'confidence')) {
    next.confidence = String(patch.confidence || '').trim().slice(0, 24);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'manualLocked')) {
    next.manualLocked = Boolean(patch.manualLocked);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'tagline')) {
    const v = String(patch.tagline || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (v) next.tagline = v;
    else delete next.tagline;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'premiered')) {
    const v = normalizePremieredDate(patch.premiered);
    if (v) next.premiered = v;
    else delete next.premiered;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'country')) {
    const arr = normalizeVideoStringList(patch.country, { maxItems: 4, maxLen: 48 });
    if (arr.length > 0) next.country = arr;
    else delete next.country;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'mpaa')) {
    const v = normalizeMpaaRating(patch.mpaa);
    if (v) next.mpaa = v;
    else delete next.mpaa;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'writers')) {
    const arr = normalizeVideoStringList(patch.writers, { maxItems: 5, maxLen: 80 });
    if (arr.length > 0) next.writers = arr;
    else delete next.writers;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'studios')) {
    const arr = normalizeVideoStringList(patch.studios, { maxItems: 4, maxLen: 80 });
    if (arr.length > 0) next.studios = arr;
    else delete next.studios;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'ratings')) {
    const arr = normalizeVideoRatings(patch.ratings, { maxItems: 5 });
    if (arr.length > 0) next.ratings = arr;
    else delete next.ratings;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'cast')) {
    const arr = normalizeVideoCast(patch.cast, { maxItems: 12 });
    if (arr.length > 0) next.cast = arr;
    else delete next.cast;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'staff')) {
    const arr = normalizeVideoStaff(patch.staff, { maxItems: 16 });
    if (arr.length > 0) next.staff = arr;
    else delete next.staff;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'mediaInfo')) {
    const mi = normalizeVideoMediaInfo(patch.mediaInfo);
    if (mi) next.mediaInfo = mi;
    else delete next.mediaInfo;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'stills')) {
    const arr = normalizeVideoStills(patch.stills, { maxItems: 4 });
    if (arr.length > 0) next.stills = arr;
    else delete next.stills;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'episodeTotal')) {
    const n = Math.round(Number(patch.episodeTotal));
    if (Number.isFinite(n) && n > 0 && n <= 99999) next.episodeTotal = n;
    else delete next.episodeTotal;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'broadcastSeason')) {
    const v = String(patch.broadcastSeason || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (v) next.broadcastSeason = v;
    else delete next.broadcastSeason;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'pubDate')) {
    const v = String(patch.pubDate || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 32);
    if (v) next.pubDate = v;
    else delete next.pubDate;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'danmakuCount')) {
    if (patch.danmakuCount === null || patch.danmakuCount === undefined || patch.danmakuCount === '') {
      delete next.danmakuCount;
    } else {
      const n = Math.round(Number(patch.danmakuCount));
      if (Number.isFinite(n) && n >= 0 && n <= 1e12) next.danmakuCount = n;
      else delete next.danmakuCount;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'biliOwner')) {
    const v = String(patch.biliOwner || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (v) next.biliOwner = v;
    else delete next.biliOwner;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'biliPages')) {
    const n = Math.round(Number(patch.biliPages));
    if (Number.isFinite(n) && n > 0 && n <= 99999) next.biliPages = n;
    else delete next.biliPages;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'mediaProbeFingerprint')) {
    const fp = normalizeMediaProbeFingerprint(patch.mediaProbeFingerprint);
    if (fp) next.mediaProbeFingerprint = fp;
    else delete next.mediaProbeFingerprint;
  }
  return next;
}

export function writeVideoMetadataEntry(portalRoot, workKey, patch = {}, { reset = false, config = null, scrapedFrom, expectedRevision } = {}) {
  if (!portalRoot || !isVideoWorkKey(workKey)) {
    throw new Error('影视资料缺少有效的门户或作品标识');
  }
  const { metadataFile } = resolveVideoMetaStoragePaths(portalRoot, config);
  return withVideoMetadataLocks([metadataFile], () => {
    const before = readVideoMetadataFile(metadataFile);
    const store = before.store;
    if (expectedRevision !== undefined && expectedRevision !== videoMetaRevision(store, Boolean(before.bytes))) {
      throw videoMetaError('CONFLICT', '影视资料快照已变化，请重新读取后再保存。');
    }
    const prev = store.entries[workKey];
    if (scrapedFrom !== undefined) {
      const validSnapshot = Boolean(
        scrapedFrom && typeof scrapedFrom === 'object' &&
        typeof scrapedFrom.revision === 'string' &&
        scrapedFrom.entries && typeof scrapedFrom.entries === 'object'
      );
      if (!validSnapshot) return null;
      const seen = scrapedFrom.entries[workKey] || (scrapedFrom.resets?.[workKey]
        ? { deleted: true, updatedAtMs: scrapedFrom.resets[workKey] }
        : undefined);
      if (reset || prev?.manualLocked || canonicalJson(prev) !== canonicalJson(seen)) return null;
    }
    const ts = nextVideoMetaTime(store, prev);
    const update = typeof patch === 'function' ? patch() : patch;
    const next = reset ? { deleted: true } : patchVideoMetadata(prev?.deleted ? {} : (prev || {}), update);
    if (scrapedFrom !== undefined && !reset && !next.manualLocked) {
      next.scrapedAfterReset = prev?.deleted ? prev.updatedAtMs : (prev?.scrapedAfterReset || 0);
    } else {
      delete next.scrapedAfterReset;
    }
    next.updatedAtMs = ts;
    store.entries[workKey] = next;
    store.schemaVersion = VIDEO_METADATA_SCHEMA;
    store.updatedAtMs = ts;
    commitVideoMetadata(metadataFile, before, store);
    return reset ? null : next;
  });
}

/**
 * 双向 LWW 条目择优（严格满足交换律：chooseVideoMetadataEntry(a, b) === chooseVideoMetadataEntry(b, a)）
 */
export function chooseVideoMetadataEntry(a, b) {
  if (!a || !b) return a || b;
  const ta = a.updatedAtMs || 0;
  const tb = b.updatedAtMs || 0;
  const aProtected = Boolean(a.manualLocked || a.deleted);
  const bProtected = Boolean(b.manualLocked || b.deleted);
  const aScraped = !aProtected && a.scrapedAfterReset !== undefined;
  const bScraped = !bProtected && b.scrapedAfterReset !== undefined;
  if (aProtected && bScraped && b.scrapedAfterReset < ta) return a;
  if (bProtected && aScraped && a.scrapedAfterReset < tb) return b;
  if (ta !== tb) return ta > tb ? a : b;
  if (Boolean(a.deleted) !== Boolean(b.deleted)) return a.deleted ? a : b;
  if (Boolean(a.manualLocked) !== Boolean(b.manualLocked)) return a.manualLocked ? a : b;
  if (aScraped !== bScraped) return aScraped ? b : a;
  return canonicalJson(a) >= canonicalJson(b) ? a : b;
}

export function syncVideoMetadataFiles(fileA, fileB) {
  if (![fileA, fileB, `${fileA}.bak`, `${fileB}.bak`].some(videoMetadataFileExists)) {
    return { merged: 0, wroteA: false, wroteB: false };
  }
  return withVideoMetadataLocks([fileA, fileB], () => {
    const a = readVideoMetadataFile(fileA);
    const b = readVideoMetadataFile(fileB);
    const left = a.store.entries;
    const right = b.store.entries;
    const entries = {};
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    let time = Math.max(a.store.updatedAtMs || 0, b.store.updatedAtMs || 0);
    for (const key of [...keys].sort()) {
      const winner = chooseVideoMetadataEntry(left[key], right[key]);
      entries[key] = winner;
      time = Math.max(time, winner.updatedAtMs || 0);
    }
    const merged = canonicalJson(entries);
    const write = (file, original) => {
      if (original.bytes && canonicalJson(original.store.entries) === merged) return false;
      commitVideoMetadata(file, original, {
        ...original.store,
        schemaVersion: VIDEO_METADATA_SCHEMA,
        updatedAtMs: time,
        entries
      });
      return true;
    };
    const wroteA = write(fileA, a);
    const wroteB = write(fileB, b);
    return { merged: keys.size, wroteA, wroteB };
  });
}

export function recoverVideoMetadata(portalRoot, config, { restore = false } = {}) {
  if (!portalRoot) throw new Error('缺少门户目录');
  const { metadataFile: file } = resolveVideoMetaStoragePaths(portalRoot, config);
  const check = () => {
    let state = 'missing';
    try {
      if (readVideoMetadataFile(file, { allowMissing: true }).bytes) state = 'healthy';
    } catch (err) {
      if (err.code !== 'VIDEO_METADATA_INVALID') throw err;
      state = 'invalid';
    }
    const backup = readVideoMetadataFile(`${file}.bak`, { allowMissing: true });
    if (!backup.bytes) throw videoMetaError('BACKUP', '没有可用的影视资料备份，原件未修改。');
    const info = { state, updatedAtMs: backup.store.updatedAtMs || 0, restored: false };
    if (!restore) return info;
    if (state === 'healthy') throw videoMetaError('CONFLICT', '现有影视资料完整，拒绝覆盖。');
    if (state === 'invalid') {
      fs.copyFileSync(file, `${file}.damaged-${crypto.randomUUID()}`, fs.constants.COPYFILE_EXCL);
    }
    writeFileAtomic(file, backup.bytes, null);
    return { ...info, restored: true };
  };
  return restore ? withVideoMetadataLocks([file], check) : check();
}

/**
 * 魔数校验 + 内容哈希去重原子保存封面图至 data/video-covers/
 */
export function saveVideoCoverToCache(portalRoot, buffer, config = null) {
  if (!portalRoot) throw new Error('portalRoot 缺失');
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
    throw Object.assign(new Error('封面图片数据无效或体积过小'), { statusCode: 400 });
  }
  if (buffer.length > MAX_VIDEO_COVER_UPLOAD_BYTES) {
    throw Object.assign(new Error('封面图片超过 10 MB 体积上限'), { statusCode: 413 });
  }
  const fmt = detectVideoCoverFormat(buffer);
  if (!fmt) {
    throw Object.assign(new Error('仅支持有效的 JPEG / PNG / WebP 图片文件'), { statusCode: 400 });
  }
  const dims = probeImageDimensionsFromBuffer(buffer) || { width: 0, height: 0 };
  const coverHash = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 20);
  const { coversDir } = resolveVideoMetaStoragePaths(portalRoot, config);
  fs.mkdirSync(coversDir, { recursive: true });
  const fileName = `${coverHash}${fmt.ext}`;
  const dstPath = path.join(coversDir, fileName);
  if (!fs.existsSync(dstPath)) {
    writeFileAtomic(dstPath, buffer, null);
  }
  return {
    hash: coverHash,
    ext: fmt.ext,
    mime: fmt.mime,
    fileName,
    filePath: dstPath,
    sizeBytes: buffer.length,
    width: Number(dims.width) || 0,
    height: Number(dims.height) || 0
  };
}

/**
 * 安全定位受管封面缓存文件（防路径穿越、防扩展名注入、拒绝软链）
 */
export function resolveSafeVideoCoverFile(portalRoot, coverHash, coverExt, config = null) {
  if (!portalRoot) return null;
  const h = String(coverHash || '').trim().toLowerCase();
  const ext = String(coverExt || '').trim().toLowerCase();
  if (!/^[a-f0-9]{12,40}$/.test(h) || !/^\.(jpg|jpeg|png|webp)$/.test(ext)) {
    return null;
  }
  const { coversDir } = resolveVideoMetaStoragePaths(portalRoot, config);
  if (!coversDir || !fs.existsSync(coversDir)) return null;
  const filePath = path.resolve(coversDir, `${h}${ext}`);
  const normDir = normalizeLocalWinPath(coversDir) || path.resolve(coversDir);
  const normFile = normalizeLocalWinPath(filePath) || filePath;
  if (!isPathWithinRoot(normFile, normDir)) return null;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_VIDEO_COVER_UPLOAD_BYTES) {
      return null;
    }
    const realDir = normalizeLocalWinPath(fs.realpathSync.native(coversDir));
    const realFile = normalizeLocalWinPath(fs.realpathSync.native(filePath));
    if (!realDir || !realFile || !isPathWithinRoot(realFile, realDir)) {
      return null;
    }
    return {
      filePath: realFile,
      mime: VIDEO_COVER_MIME_MAP[ext] || 'image/jpeg',
      sizeBytes: st.size,
      mtimeMs: Math.round(st.mtimeMs || 0)
    };
  } catch {
    return null;
  }
}

/**
 * 魔数校验 + 内容 SHA-256 前 20 位去重原子保存演员/声优头像至 video-avatars/（上限 4 MB）
 */
export function saveVideoAvatarFile(portalRoot, buf, config = null) {
  if (!portalRoot) throw new Error('portalRoot 缺失');
  if (!Buffer.isBuffer(buf) || buf.length < 64) {
    throw Object.assign(new Error('头像图片数据无效或体积过小'), { statusCode: 400 });
  }
  if (buf.length > MAX_VIDEO_AVATAR_UPLOAD_BYTES) {
    throw Object.assign(new Error('头像图片超过 4 MB 体积上限'), { statusCode: 413 });
  }
  const fmt = detectVideoCoverFormat(buf);
  if (!fmt) {
    throw Object.assign(new Error('仅支持有效的 JPEG / PNG / WebP 图片文件'), { statusCode: 400 });
  }
  const dims = probeImageDimensionsFromBuffer(buf) || { width: 0, height: 0 };
  const avatarHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 20);
  const { avatarsDir } = resolveVideoMetaStoragePaths(portalRoot, config);
  if (!avatarsDir) throw new Error('无法解析头像缓存目录');
  const dirSt = fs.lstatSync(avatarsDir, { throwIfNoEntry: false });
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    throw Object.assign(new Error('头像缓存目录异常，已拒绝写入'), { statusCode: 409 });
  }
  fs.mkdirSync(avatarsDir, { recursive: true });
  const fileName = `${avatarHash}${fmt.ext}`;
  const dstPath = path.join(avatarsDir, fileName);
  const normDir = normalizeLocalWinPath(avatarsDir) || path.resolve(avatarsDir);
  const normFile = normalizeLocalWinPath(dstPath) || path.resolve(dstPath);
  if (!isPathWithinRoot(normFile, normDir)) {
    throw Object.assign(new Error('头像保存路径越界'), { statusCode: 400 });
  }
  const existingSt = fs.lstatSync(dstPath, { throwIfNoEntry: false });
  if (existingSt) {
    if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
      throw Object.assign(new Error('目标头像文件为符号链接或非常规文件，已拒绝覆写'), { statusCode: 409 });
    }
  } else {
    writeFileAtomic(dstPath, buf, null);
  }
  const realDir = normalizeLocalWinPath(fs.realpathSync.native(avatarsDir));
  const realFile = normalizeLocalWinPath(fs.realpathSync.native(dstPath));
  if (!realDir || !realFile || !isPathWithinRoot(realFile, realDir)) {
    throw Object.assign(new Error('头像文件真实归属校验失败'), { statusCode: 409 });
  }
  return {
    hash: avatarHash,
    ext: fmt.ext,
    mime: fmt.mime,
    fileName,
    filePath: realFile,
    sizeBytes: buf.length,
    width: Number(dims.width) || 0,
    height: Number(dims.height) || 0
  };
}

/**
 * 安全定位受管演员/声优头像缓存文件（防路径穿越、防扩展名注入、拒绝软链、上限 4 MB）
 */
export function resolveSafeVideoAvatarFile(portalRoot, hashStr, extStr, config = null) {
  if (!portalRoot) return null;
  const h = String(hashStr || '').trim().toLowerCase();
  const ext = String(extStr || '').trim().toLowerCase();
  if (!/^[a-f0-9]{12,40}$/.test(h) || !/^\.(jpg|jpeg|png|webp)$/.test(ext)) {
    return null;
  }
  const { avatarsDir } = resolveVideoMetaStoragePaths(portalRoot, config);
  if (!avatarsDir) return null;
  const dirSt = fs.lstatSync(avatarsDir, { throwIfNoEntry: false });
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
  const filePath = path.resolve(avatarsDir, `${h}${ext}`);
  const normDir = normalizeLocalWinPath(avatarsDir) || path.resolve(avatarsDir);
  const normFile = normalizeLocalWinPath(filePath) || filePath;
  if (!isPathWithinRoot(normFile, normDir)) return null;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_VIDEO_AVATAR_UPLOAD_BYTES) {
      return null;
    }
    const realDir = normalizeLocalWinPath(fs.realpathSync.native(avatarsDir));
    const realFile = normalizeLocalWinPath(fs.realpathSync.native(filePath));
    if (!realDir || !realFile || !isPathWithinRoot(realFile, realDir)) {
      return null;
    }
    return {
      filePath: realFile,
      mime: VIDEO_COVER_MIME_MAP[ext] || 'image/jpeg',
      sizeBytes: st.size,
      mtimeMs: Math.round(st.mtimeMs || 0)
    };
  } catch {
    return null;
  }
}

// ============================================================================
// 外挂元数据与盘内元数据融合层（封面优先级：manualLocked > 外挂缓存 > 盘内海报）
// ============================================================================

const VIDEO_META_MERGE_FIELDS = [
  'title', 'originalTitle', 'year', 'description', 'genres', 'rating',
  'runtimeMinutes', 'directors', 'actors',
  'tagline', 'premiered', 'country', 'mpaa', 'studios', 'writers', 'ratings',
  'pubDate', 'danmakuCount', 'episodeTotal', 'broadcastSeason', 'biliOwner',
  'mediaBadges',
  'hasCover', 'coverHash', 'coverExt', 'coverSource', 'coverWidth', 'coverHeight',
  'fanartHash', 'fanartExt', 'sourceSiteUrl', 'externalIds', 'manualLocked'
];

// 主索引 videos-index.json 严格禁止塞入的重型明细字段（统一由详情接口按需融合）
const VIDEO_INDEX_HEAVY_DETAIL_FIELDS = [
  'cast', 'staff', 'stills', 'mediaInfo', 'audioTracks', 'biliPages', 'mediaProbeFingerprint'
];

function restoreOriginalVideoFields(work) {
  if (!work?.metadataBase) return work;
  const restored = { ...work };
  for (const field of VIDEO_META_MERGE_FIELDS) delete restored[field];
  for (const field of VIDEO_META_MERGE_FIELDS) {
    if (Object.hasOwn(work.metadataBase, field)) {
      restored[field] = structuredClone(work.metadataBase[field]);
    }
  }
  delete restored.metadataBase;
  return restored;
}

/**
 * 将外挂 video-metadata.json 条目按既定优先级融合至作品卡片：
 * 1) 封面优先级：manualLocked 外挂封 > 外挂缓存封（tmdb/bangumi/bilibili/ffmpeg-frame 等） > 盘内现成 poster.jpg；
 * 2) 文本元数据：manualLocked 强制覆盖；非锁定时填补空缺（外挂无值时保留盘内 .nfo 解析结果）；
 * 3) 防膨胀铁律：主索引卡片仅保留轻量摘要字段（含精简 ratings <= 3 条），严禁塞入完整 cast/staff/stills/mediaInfo/audioTracks；
 * 4) 保存 metadataBase 供离线重扫或重置时无损回退。
 */
export function mergeVideoExternalMetadata(work, metaEntry = null, { includeDetail = false } = {}) {
  if (!work) return work;
  const base = restoreOriginalVideoFields(work);
  const out = { ...base };
  const m = metaEntry && typeof metaEntry === 'object' && !metaEntry.deleted ? metaEntry : null;

  if (m) {
    out.metadataBase = Object.fromEntries(
      VIDEO_META_MERGE_FIELDS
        .filter((k) => Object.hasOwn(base, k))
        .map((k) => [k, structuredClone(base[k])])
    );
    const locked = Boolean(m.manualLocked);

    // 封面优先级：manualLocked > 外挂缓存 > 盘内海报
    if (m.coverHash && m.coverExt) {
      out.hasCover = true;
      out.coverHash = m.coverHash;
      out.coverExt = m.coverExt;
      out.coverSource = m.coverSource || (locked ? 'manual' : 'scraped');
      if (m.coverWidth > 0) out.coverWidth = m.coverWidth;
      if (m.coverHeight > 0) out.coverHeight = m.coverHeight;
    }

    if (m.fanartHash && m.fanartExt) {
      out.fanartHash = m.fanartHash;
      out.fanartExt = m.fanartExt;
    }

    if (m.title && (locked || !out.hasNfo)) {
      out.title = m.title;
    }
    if (m.originalTitle && (locked || !out.originalTitle)) {
      out.originalTitle = m.originalTitle;
    }
    if (m.year && m.year >= 1900 && m.year <= 2100 && (locked || !out.year)) {
      out.year = m.year;
    }
    if (m.description && (locked || !out.description)) {
      out.description = m.description;
    }
    if (m.rating != null && (locked || out.rating == null)) {
      out.rating = m.rating;
    }
    if (m.runtimeMinutes > 0 && (locked || !out.runtimeMinutes)) {
      out.runtimeMinutes = m.runtimeMinutes;
    }

    const baseGenres = normalizeVideoGenres(out.genres || []);
    const metaGenres = normalizeVideoGenres(m.genres || []);
    if (metaGenres.length > 0) {
      out.genres = locked ? metaGenres : normalizeVideoGenres([...metaGenres, ...baseGenres]);
    } else {
      out.genres = baseGenres;
    }

    const metaDirectors = normalizeVideoStringList(m.directors || [], { maxItems: 5, maxLen: 80 });
    if (metaDirectors.length > 0 && (locked || !(out.directors && out.directors.length))) {
      out.directors = metaDirectors;
    }
    const metaActors = normalizeVideoStringList(m.actors || [], { maxItems: 8, maxLen: 80 });
    if (metaActors.length > 0 && (locked || !(out.actors && out.actors.length))) {
      out.actors = metaActors;
    }

    // 轻量摘要卡新增可选字段（稀疏挂载，不增加空键体积）
    if (m.tagline && (locked || !out.tagline)) out.tagline = m.tagline;
    if (m.premiered && (locked || !out.premiered)) out.premiered = m.premiered;
    if (m.mpaa && (locked || !out.mpaa)) out.mpaa = m.mpaa;
    if (m.pubDate && (locked || !out.pubDate)) out.pubDate = m.pubDate;
    if (m.broadcastSeason && (locked || !out.broadcastSeason)) out.broadcastSeason = m.broadcastSeason;
    if (m.biliOwner && (locked || !out.biliOwner)) out.biliOwner = m.biliOwner;

    const metaCountry = normalizeVideoStringList(m.country || [], { maxItems: 4, maxLen: 48 });
    if (metaCountry.length > 0 && (locked || !(out.country && out.country.length))) {
      out.country = metaCountry;
    }
    const metaWriters = normalizeVideoStringList(m.writers || [], { maxItems: 5, maxLen: 80 });
    if (metaWriters.length > 0 && (locked || !(out.writers && out.writers.length))) {
      out.writers = metaWriters;
    }
    const metaStudios = normalizeVideoStringList(m.studios || [], { maxItems: 4, maxLen: 80 });
    if (metaStudios.length > 0 && (locked || !(out.studios && out.studios.length))) {
      out.studios = metaStudios;
    }
    const metaRatings = includeDetail
      ? normalizeVideoRatings(m.ratings || [], { maxItems: 5 })
      : trimSummaryRatings(m.ratings || []);
    if (metaRatings.length > 0 && (locked || !(out.ratings && out.ratings.length))) {
      out.ratings = metaRatings;
    } else if (Array.isArray(out.ratings) && out.ratings.length > 0 && !includeDetail) {
      out.ratings = trimSummaryRatings(out.ratings);
    }

    if (typeof m.episodeTotal === 'number' && Number.isFinite(m.episodeTotal) && m.episodeTotal > 0 && (locked || !out.episodeTotal)) {
      out.episodeTotal = Math.round(m.episodeTotal);
    }
    if (typeof m.danmakuCount === 'number' && Number.isFinite(m.danmakuCount) && m.danmakuCount >= 0 && (locked || out.danmakuCount === undefined)) {
      out.danmakuCount = Math.round(m.danmakuCount);
    }

    if (m.sourceSiteUrl) out.sourceSiteUrl = m.sourceSiteUrl;
    if (m.externalIds && typeof m.externalIds === 'object') {
      out.externalIds = { ...(out.externalIds || {}), ...m.externalIds };
    }
    out.manualLocked = locked;

    const mi = normalizeVideoMediaInfo(m.mediaInfo);
    const badgeLimit = includeDetail ? 7 : 6;
    const prevHasAss = Boolean(out.hasAssSubtitle) || (Array.isArray(out.mediaBadges) && out.mediaBadges.includes('外挂 ASS'));
    if (mi) {
      const nextBadges = buildMediaBadges(mi, { ...out, hasAssSubtitle: prevHasAss }, { maxBadges: badgeLimit });
      if (nextBadges.length > 0) out.mediaBadges = nextBadges;
      else delete out.mediaBadges;
    } else if (Array.isArray(out.mediaBadges) && out.mediaBadges.length > 0) {
      out.mediaBadges = out.mediaBadges.slice(0, badgeLimit);
    } else {
      const fallbackBadges = buildMediaBadges(null, { ...out, hasAssSubtitle: prevHasAss }, { maxBadges: badgeLimit });
      if (fallbackBadges.length > 0) out.mediaBadges = fallbackBadges;
    }

    if (includeDetail) {
      const cast = normalizeVideoCast(m.cast || [], { maxItems: 12 });
      if (cast.length > 0) out.cast = cast;
      const staff = normalizeVideoStaff(m.staff || [], { maxItems: 16 });
      if (staff.length > 0) out.staff = staff;
      const stills = normalizeVideoStills(m.stills || [], { maxItems: 4 });
      if (stills.length > 0) out.stills = stills;
      if (mi) out.mediaInfo = mi;
      if (typeof m.biliPages === 'number' && Number.isFinite(m.biliPages) && m.biliPages > 0) {
        out.biliPages = Math.round(m.biliPages);
      }
    }
  } else {
    out.genres = normalizeVideoGenres(out.genres || []);
    if (Array.isArray(out.ratings) && out.ratings.length > 0 && !includeDetail) {
      out.ratings = trimSummaryRatings(out.ratings);
    }
    const badgeLimit = includeDetail ? 7 : 6;
    if (Array.isArray(out.mediaBadges) && out.mediaBadges.length > 0) {
      out.mediaBadges = out.mediaBadges.slice(0, badgeLimit);
    } else {
      const fallbackBadges = buildMediaBadges(out.mediaInfo || null, out, { maxBadges: badgeLimit });
      if (fallbackBadges.length > 0) out.mediaBadges = fallbackBadges;
    }
    out.manualLocked = false;
  }

  if (!includeDetail) {
    for (const heavyKey of VIDEO_INDEX_HEAVY_DETAIL_FIELDS) {
      delete out[heavyKey];
    }
  }

  return out;
}

export const mergeVideoMetadataIntoWork = mergeVideoExternalMetadata;

// ============================================================================
// ffmpeg / ffprobe 探测与智能避黑帧抽帧引擎（严格数组传参防注入）
// ============================================================================

let cachedFfmpegPath = undefined;
let cachedFfprobePath = undefined;

function findExeInEnvAndWinget(exeName) {
  const candidates = [];
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, exeName));
  }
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

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {}
  }
  return '';
}

export function resolveFfmpegExe(opts = {}) {
  const portable = resolvePortableFfmpegExe(opts);
  if (portable) return portable;
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  cachedFfmpegPath = findExeInEnvAndWinget(exeName);
  return cachedFfmpegPath;
}

export function resolveFfprobeExe(opts = {}) {
  const portable = resolvePortableFfprobeExe(opts);
  if (portable) return portable;
  if (cachedFfprobePath !== undefined) return cachedFfprobePath;
  const exeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const ffmpeg = resolveFfmpegExe(opts);
  if (ffmpeg) {
    const sibling = path.join(path.dirname(ffmpeg), exeName);
    try {
      if (fs.existsSync(sibling) && fs.statSync(sibling).isFile()) {
        cachedFfprobePath = sibling;
        return cachedFfprobePath;
      }
    } catch {}
  }
  cachedFfprobePath = findExeInEnvAndWinget(exeName);
  return cachedFfprobePath;
}

export function probeVideoDurationSec(videoAbsPath, opts = {}) {
  return new Promise((resolve) => {
    const ffprobe = opts.ffprobeExe || resolveFfprobeExe(opts);
    if (!ffprobe || !videoAbsPath) {
      resolve(0);
      return;
    }
    const args = [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      String(videoAbsPath)
    ];
    execFile(ffprobe, args, { timeout: Number(opts.probeTimeoutMs) || 8000, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve(0);
        return;
      }
      const val = parseFloat(String(stdout || '').trim());
      resolve(Number.isFinite(val) && val > 0 ? val : 0);
    });
  });
}

function parseFfprobeFractionFps(rawRate) {
  const s = String(rawRate || '').trim();
  if (!s || s === '0/0') return 0;
  const parts = s.split('/');
  let val = 0;
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return 0;
    val = num / den;
  } else {
    val = Number(s);
  }
  if (!Number.isFinite(val) || val <= 0 || val > 240) return 0;
  return Math.round(val * 1000) / 1000;
}

function detectFfprobeVideoHdr(videoStream) {
  if (!videoStream || typeof videoStream !== 'object') return '';
  const tag = String(videoStream.codec_tag_string || '').toLowerCase();
  if (tag === 'dvh1' || tag === 'dvhe' || tag === 'dva1' || tag === 'dvav') return 'Dolby Vision';

  const sideList = Array.isArray(videoStream.side_data_list) ? videoStream.side_data_list : [];
  let hasHdr10Plus = false;
  let hasStaticHdr = false;
  for (const sd of sideList) {
    if (!sd || typeof sd !== 'object') continue;
    const st = String(sd.side_data_type || '').toLowerCase();
    if (st.includes('dovi') || st.includes('dolby vision') || sd.dv_profile !== undefined) {
      return 'Dolby Vision';
    }
    if (st.includes('hdr10+') || st.includes('hdr10plus') || st.includes('2094-40') || st.includes('hdr dynamic metadata smpte2094')) {
      hasHdr10Plus = true;
    }
    if (st.includes('mastering display') || st.includes('content light level')) {
      hasStaticHdr = true;
    }
  }
  if (hasHdr10Plus) return 'HDR10+';

  const transfer = String(videoStream.color_transfer || '').toLowerCase();
  const primaries = String(videoStream.color_primaries || '').toLowerCase();
  if (transfer === 'arib-std-b67') return 'HLG';
  if (transfer === 'smpte2084' || (hasStaticHdr && primaries === 'bt2020')) return 'HDR10';
  return '';
}

function classifyFfprobeAudioCodec(stream) {
  const name = String(stream?.codec_name || '').trim().toLowerCase();
  const profile = String(stream?.profile || '').trim().toLowerCase();
  const longName = String(stream?.codec_long_name || '').trim().toLowerCase();
  const title = String(stream?.tags?.title || stream?.tags?.TITLE || '').trim().toLowerCase();
  const metaBlob = `${profile} ${longName} ${title}`;

  if (name === 'truehd' || name === 'mlp') {
    return metaBlob.includes('atmos') ? 'TrueHD Atmos' : 'TrueHD';
  }
  if (name === 'dts') {
    if (profile.includes('dts-hd ma') || profile.includes('dts-hd') || metaBlob.includes('dts-hd') || metaBlob.includes('dtshd')) {
      return 'DTS-HD MA';
    }
    return 'DTS';
  }
  if (name === 'eac3' || name === 'ec-3') return 'EAC3';
  if (name === 'ac3') return 'AC3';
  if (name === 'flac') return 'FLAC';
  if (name === 'aac') return 'AAC';
  if (name === 'opus') return 'Opus';
  return normalizeAudioCodecLabel(name || profile);
}

/**
 * 使用本机 ffprobe 对单个视频文件执行只读媒体流体检（数组传参零 shell 注入）。
 * 文件缺失 / 超时 / 损坏 / 缺 ffprobe 时一律优雅返回 null。
 */
export function probeVideoMediaInfo(absPath, { timeoutMs = 8000, ffprobeExe = '' } = {}) {
  if (!absPath || typeof absPath !== 'string') return null;
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const exe = ffprobeExe || resolveFfprobeExe() || 'ffprobe';
  const safeTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
  let stdout = '';
  try {
    stdout = execFileSync(
      exe,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', absPath],
      { encoding: 'utf8', timeout: safeTimeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
    );
  } catch {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const format = parsed.format && typeof parsed.format === 'object' ? parsed.format : {};

  // 主视频流优先排除封面附图（attached_pic）
  const videoStreams = streams.filter((s) => s && s.codec_type === 'video' && !s.disposition?.attached_pic);
  const videoStream = videoStreams[0] || null;

  const rawW = Math.round(Number(videoStream?.width || videoStream?.coded_width || 0));
  const rawH = Math.round(Number(videoStream?.height || videoStream?.coded_height || 0));
  const width = Number.isFinite(rawW) && rawW > 0 && rawW <= 16384 ? rawW : 0;
  const height = Number.isFinite(rawH) && rawH > 0 && rawH <= 16384 ? rawH : 0;
  const resolution = inferVideoResolutionTag(width, height);
  const videoCodec = normalizeVideoCodecLabel(videoStream?.codec_name || videoStream?.codec_tag_string || '');
  const hdr = detectFfprobeVideoHdr(videoStream);
  const fps = parseFfprobeFractionFps(videoStream?.avg_frame_rate) || parseFfprobeFractionFps(videoStream?.r_frame_rate) || 0;

  const durRaw = parseFloat(String(format.duration ?? videoStream?.duration ?? ''));
  const durationSeconds = Number.isFinite(durRaw) && durRaw > 0 ? Math.round(durRaw) : 0;

  const audioTracks = [];
  for (const s of streams) {
    if (!s || s.codec_type !== 'audio') continue;
    if (audioTracks.length >= 6) break;
    const codec = classifyFfprobeAudioCodec(s);
    const chNum = Math.round(Number(s.channels || 0));
    const channels = Number.isFinite(chNum) && chNum > 0 && chNum <= 32 ? chNum : 0;
    const rawLang = String(s.tags?.language || s.tags?.LANGUAGE || '').replace(/[\x00-\x1f]/g, '').trim().toLowerCase().slice(0, 16);
    const language = rawLang === 'und' ? '' : rawLang;
    if (!codec && !channels && !language) continue;
    audioTracks.push({ codec, channels, language });
  }

  const subLangSet = new Set();
  const subtitleLangs = [];
  for (const s of streams) {
    if (!s || s.codec_type !== 'subtitle') continue;
    if (subtitleLangs.length >= 10) break;
    const rawLang = String(s.tags?.language || s.tags?.LANGUAGE || '').replace(/[\x00-\x1f]/g, '').trim().toLowerCase().slice(0, 16);
    if (!rawLang || rawLang === 'und' || subLangSet.has(rawLang)) continue;
    subLangSet.add(rawLang);
    subtitleLangs.push(rawLang);
  }

  if (!videoStream && audioTracks.length === 0 && durationSeconds === 0) return null;

  return {
    resolution,
    width,
    height,
    videoCodec,
    hdr,
    fps,
    durationSeconds,
    audioTracks,
    subtitleLangs,
    sourceType: ''
  };
}

function formatAudioChannelLayout(channels) {
  const ch = Number(channels || 0);
  if (!Number.isFinite(ch) || ch <= 0) return '';
  if (ch >= 8 || Math.abs(ch - 7.1) < 0.05) return '7.1';
  if (ch >= 6 || Math.abs(ch - 5.1) < 0.05) return '5.1';
  if (ch === 2 || Math.abs(ch - 2.0) < 0.05) return '2.0';
  return '';
}

function pickBestAudioBadge(audioTracks) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return '';
  const tierOf = (codec) => {
    switch (codec) {
      case 'TrueHD Atmos': return 6;
      case 'TrueHD': return 5;
      case 'DTS-HD MA': return 4;
      case 'FLAC': return 3;
      case 'EAC3': return 2;
      case 'DTS': return 2;
      case 'AC3': return 1;
      default: return 0;
    }
  };
  let best = null;
  let bestScore = -1;
  for (const track of audioTracks) {
    if (!track || typeof track !== 'object') continue;
    const codec = normalizeAudioCodecLabel(track.codec);
    const tier = tierOf(codec);
    if (tier <= 0) continue;
    const ch = Number(track.channels || 0);
    // 普通压缩音轨（EAC3/DTS/AC3）仅在多声道（>= 5.1）时升格为硬件规格徽章
    if (tier <= 2 && ch < 6 && Math.abs(ch - 5.1) >= 0.05) continue;
    const score = tier * 100 + (Number.isFinite(ch) ? ch : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { codec, ch };
    }
  }
  if (!best) return '';
  const layout = formatAudioChannelLayout(best.ch);
  if (best.codec === 'FLAC') {
    return layout && layout !== '2.0' ? `FLAC ${layout}` : 'FLAC';
  }
  return layout ? `${best.codec} ${layout}` : best.codec;
}

/**
 * 基于 mediaInfo 与作品伴随标记生成精炼硬件规格徽章（去重，最多 7 枚；主索引摘要卡截断至 6 枚）。
 */
export function buildMediaBadges(mediaInfo, work = null, { maxBadges = 7 } = {}) {
  const limit = Number.isFinite(Number(maxBadges)) && Number(maxBadges) > 0 ? Math.min(7, Math.round(Number(maxBadges))) : 7;
  const mi = mediaInfo && typeof mediaInfo === 'object' ? mediaInfo : null;
  const w = work && typeof work === 'object' ? work : null;
  const out = [];
  const push = (tag) => {
    if (!tag || out.length >= limit || out.includes(tag)) return;
    out.push(tag);
  };

  // 1) 画质
  const rawRes = String(mi?.resolution || inferVideoResolutionTag(Number(mi?.width || 0), Number(mi?.height || 0)) || '').trim().toUpperCase();
  if (rawRes === '8K') push('8K');
  else if (rawRes === '4K') push('4K UHD');
  else if (rawRes === '2K') push('2K');
  else if (rawRes === '1080P') push('1080P');
  else if (rawRes === '720P') push('720P');

  // 2) 片源
  const srcType = String(mi?.sourceType || '').trim().toUpperCase();
  const hasBdmv = Boolean(w?.hasBdmv) || srcType === 'BDMV' || (Array.isArray(w?.companions) && w.companions.includes('BDMV'));
  if (hasBdmv) push('BDMV 原盘');
  else if (srcType === 'REMUX') push('REMUX');

  // 3) 帧率
  const fps = Number(mi?.fps || 0);
  if (Number.isFinite(fps) && fps >= 110) push('120fps');
  else if (Number.isFinite(fps) && fps >= 55) push('60fps');

  // 4) HDR
  const hdr = normalizeHdrLabel(mi?.hdr);
  if (hdr === 'Dolby Vision') push('杜比视界');
  else if (hdr === 'HDR10+') push('HDR10+');
  else if (hdr === 'HDR10') push('HDR10');
  else if (hdr === 'HLG') push('HLG');
  else if (hdr === 'HDR') push('HDR');

  // 5) 编码
  const vCodec = normalizeVideoCodecLabel(mi?.videoCodec);
  if (vCodec === 'HEVC' || vCodec === 'AV1') push(vCodec);

  // 6) 音频
  const audioBadge = pickBestAudioBadge(mi?.audioTracks);
  if (audioBadge) push(audioBadge);

  // 7) 伴随（外挂 ASS / 外挂字幕 / 含弹幕）
  const hasAss =
    Boolean(w?.hasAssSubtitle) ||
    (Array.isArray(w?.subtitles) && w.subtitles.some((s) => String(s?.ext || '').toLowerCase() === '.ass')) ||
    (Array.isArray(w?.mainEpisodes) && w.mainEpisodes.some((ep) => Array.isArray(ep?.subtitles) && ep.subtitles.some((s) => String(s?.ext || '').toLowerCase() === '.ass')));
  const hasSub =
    hasAss ||
    Boolean(w?.hasSubtitles) ||
    (Array.isArray(w?.companions) && w.companions.includes('字幕'));
  const hasDanmaku =
    Boolean(w?.hasDanmaku) ||
    (Array.isArray(w?.companions) && w.companions.includes('弹幕'));
  if (hasAss) push('外挂 ASS');
  else if (hasSub) push('外挂字幕');
  if (hasDanmaku) push('含弹幕');

  return out;
}

const SUB_TAG_BILINGUAL_TOKEN_RE = /(?:^|[\s._\-\[\]()【】+])(jpsc|jptc|scjp|tcjp|chs[_&+\-]?jpn|cht[_&+\-]?jpn|chs[_&+\-]?eng|cht[_&+\-]?eng|zh[_&+\-]?en|cn[_&+\-]?en|bilingual|dual)(?=$|[\s._\-\[\]()【】+])/i;
const SUB_TAG_SC_TC_RE = /(?:简繁|簡繁|chs[_&+\-]?cht|cht[_&+\-]?chs|sc[_&+\-]?tc|tc[_&+\-]?sc|gb[_&+\-]?big5)/i;
const SUB_TAG_SC_TOKEN_RE = /(?:^|[\s._\-\[\]()【】+])(chs|sc|gb|zh-cn|zh_cn|zh-hans|zh_hans|jpsc|scjp|chi|zho|zh)(?=$|[\s._\-\[\]()【】+])/i;
const SUB_TAG_TC_TOKEN_RE = /(?:^|[\s._\-\[\]()【】+])(cht|tc|big5|zh-tw|zh_tw|zh-hk|zh_hk|zh-hant|zh_hant|jptc|tcjp)(?=$|[\s._\-\[\]()【】+])/i;
const SUB_TAG_JP_TOKEN_RE = /(?:^|[\s._\-\[\]()【】+])(jpn|jap|ja|jp)(?=$|[\s._\-\[\]()【】+])/i;
const SUB_TAG_EN_TOKEN_RE = /(?:^|[\s._\-\[\]()【】+])(eng|en|en-us|en-gb)(?=$|[\s._\-\[\]()【】+])/i;

/**
 * 从外挂字幕文件名嗅探简洁标签（去重，最多 3 枚）：
 * 简中 / 繁中 / 简繁 / 双语 / 日文 / 英文 / 特效ASS / SRT / VTT
 */
export function detectSubtitleTags(fileName) {
  const raw = String(fileName || '').trim();
  if (!raw) return [];
  const ext = path.extname(raw).toLowerCase();
  const stem = ext ? raw.slice(0, -ext.length) : raw;
  const tags = [];
  const push = (t) => {
    if (t && !tags.includes(t)) tags.push(t);
  };

  const isBilingual = SUB_TAG_BILINGUAL_TOKEN_RE.test(stem) || /(?:双语|雙語|中日|中英|日中|英中|简日|繁日|简英|繁英)/.test(stem);
  const isScTc = SUB_TAG_SC_TC_RE.test(stem);
  const hasSc = !isScTc && (/(?:简中|简体|简日|简英|国语|中字)/.test(stem) || SUB_TAG_SC_TOKEN_RE.test(stem));
  const hasTc = !isScTc && (/(?:繁中|繁体|繁體|繁日|繁英)/.test(stem) || SUB_TAG_TC_TOKEN_RE.test(stem));

  if (isScTc || (hasSc && hasTc)) {
    push('简繁');
  } else {
    if (hasSc) push('简中');
    if (hasTc) push('繁中');
  }
  if (isBilingual) {
    push('双语');
  } else {
    if (/(?:日文|日语|日字)/.test(stem) || SUB_TAG_JP_TOKEN_RE.test(stem)) push('日文');
    if (/(?:英文|英语|英字)/.test(stem) || SUB_TAG_EN_TOKEN_RE.test(stem)) push('英文');
  }

  let fmtTag = '';
  if (ext === '.ass' || ext === '.ssa') fmtTag = '特效ASS';
  else if (ext === '.srt') fmtTag = 'SRT';
  else if (ext === '.vtt') fmtTag = 'VTT';

  const maxLangTags = fmtTag ? 2 : 3;
  const out = tags.slice(0, maxLangTags);
  if (fmtTag && !out.includes(fmtTag)) out.push(fmtTag);
  return out.slice(0, 3);
}

const EP_TAG_4K_RE = /(?<![a-z0-9])(4k|2160p|uhd|3840x2160)(?=$|[^a-z0-9]|60fps|60p|hdr)/i;
const EP_TAG_2K_RE = /(?<![a-z0-9])(2k|1440p|2560x1440)(?=$|[^a-z0-9]|60fps|60p|hdr)/i;
const EP_TAG_1080P_RE = /(?<![a-z0-9])(1080p|1080i|1920x1080|fhd)(?=$|[^a-z0-9]|60fps|60p|hdr)/i;
const EP_TAG_60FPS_RE = /(?<![a-z0-9])(60fps|60p|59\.94fps|59\.94p|60帧)(?=$|[^a-z0-9])/i;
const EP_TAG_DOLBY_RE = /(?<![a-z0-9])(dovi|dv|dolby[\s._\-]?vision|dolby[\s._\-]?atmos|atmos)(?=$|[^a-z0-9])/i;
const EP_TAG_HDR_RE = /(?<![a-z0-9])(hdr10\+|hdr10plus|hdr10|hdr|hlg)(?=$|[^a-z0-9])/i;
const EP_TAG_REMUX_RE = /(?<![a-z0-9])remux(?=$|[^a-z0-9])/i;
const EP_TAG_DISC_RE = /(?<![a-z0-9])(bdmv|bd-?iso|blu-?ray[\s._\-]?disc|full[\s._\-]?bd)(?=$|[^a-z0-9])/i;
const EP_TAG_HI10P_RE = /(?<![a-z0-9])(hi10p|hi10|ma10p|10bit|10-bit)(?=$|[^a-z0-9])/i;
const EP_TAG_FLAC_RE = /(?<![a-z0-9])flac(?=$|[^a-z0-9])/i;

/**
 * 从分集或正片文件名嗅探简洁版本/画质标签（去重，最多 4 枚）：
 * 4K / 2K / 1080P / 60fps / HDR / 杜比 / 原盘 / REMUX / Hi10P / FLAC
 */
export function detectEpisodeEditionTags(fileName) {
  const raw = String(fileName || '').trim();
  if (!raw) return [];
  const ext = path.extname(raw);
  const stem = ext ? raw.slice(0, -ext.length) : raw;
  const tags = [];
  const push = (t) => {
    if (t && tags.length < 4 && !tags.includes(t)) tags.push(t);
  };

  if (EP_TAG_4K_RE.test(stem)) push('4K');
  else if (EP_TAG_2K_RE.test(stem)) push('2K');
  else if (EP_TAG_1080P_RE.test(stem)) push('1080P');

  if (EP_TAG_60FPS_RE.test(stem) || /60\s*fps|60帧/i.test(stem)) push('60fps');
  if (/杜比/.test(stem) || EP_TAG_DOLBY_RE.test(stem)) push('杜比');
  if (EP_TAG_HDR_RE.test(stem)) push('HDR');
  if (EP_TAG_REMUX_RE.test(stem)) push('REMUX');
  if (/原盘|原盤/.test(stem) || EP_TAG_DISC_RE.test(stem)) push('原盘');
  if (EP_TAG_HI10P_RE.test(stem)) push('Hi10P');
  if (EP_TAG_FLAC_RE.test(stem)) push('FLAC');

  return tags;
}

function runFfmpegCapture(ffmpegExe, srcPath, dstPath, {
  seekSec = 0,
  maxWidth = 640,
  quality = 3,
  useThumbnailFilter = true,
  thumbnailFrames = 30,
  timeoutMs = 20000
} = {}) {
  return new Promise((resolve) => {
    const scaleExpr = `scale='min(${maxWidth},iw)':-2:force_original_aspect_ratio=decrease`;
    const vf = useThumbnailFilter ? `thumbnail=n=${thumbnailFrames},${scaleExpr}` : scaleExpr;
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-y'
    ];
    if (seekSec > 0) {
      args.push('-ss', String(Math.round(seekSec * 100) / 100));
    }
    args.push(
      '-i', String(srcPath),
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', String(quality),
      String(dstPath)
    );
    execFile(ffmpegExe, args, { timeout: timeoutMs, windowsHide: true }, (err) => {
      if (err) {
        resolve(false);
        return;
      }
      try {
        const st = fs.statSync(dstPath);
        resolve(st.isFile() && st.size >= 64);
      } catch {
        resolve(false);
      }
    });
  });
}

/**
 * 使用本机 ffmpeg 为任意视频抽取清晰 16:9 封面帧（宽 <= 640px，智能跳过片头黑屏，内容哈希命名去重）
 * - 支持手动指定 seekSec 或 frameIndex（供网页端轮换候选时间点重抽帧）
 * - 全部子进程调用均采用 execFile 数组传参，彻底防御命令注入
 */
export async function extractVideoFrameCover(videoAbsPath, outDir, opts = {}) {
  if (!videoAbsPath || !outDir) {
    throw Object.assign(new Error('缺少视频路径或封面输出目录'), { statusCode: 400 });
  }
  const st = fs.lstatSync(videoAbsPath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    throw Object.assign(new Error('目标视频文件不存在或不可读'), { statusCode: 404 });
  }
  const ffmpegExe = opts.ffmpegExe || resolveFfmpegExe(opts);
  if (!ffmpegExe) {
    throw Object.assign(new Error('本机未检测到可用的 ffmpeg，无法抽取视频封面帧'), { statusCode: 501 });
  }

  const maxWidth = Math.max(160, Math.min(1280, Math.round(Number(opts.maxWidth) || 640)));
  const quality = Math.max(2, Math.min(10, Math.round(Number(opts.quality) || 3)));
  const timeoutMs = Math.max(5000, Math.min(60000, Math.round(Number(opts.timeoutMs) || 20000)));

  const durationSec = opts.skipProbe ? 0 : await probeVideoDurationSec(videoAbsPath, opts);

  // 计算候选寻址点序列（优先避开片头黑屏，必要时回落 0 秒）
  const attempts = [];
  if (typeof opts.seekSec === 'number' && Number.isFinite(opts.seekSec) && opts.seekSec >= 0) {
    const clamped = durationSec > 1 ? Math.min(opts.seekSec, Math.max(0, durationSec - 0.5)) : opts.seekSec;
    attempts.push({ seekSec: clamped, useThumbnailFilter: false });
    attempts.push({ seekSec: 0, useThumbnailFilter: false });
  } else if (Number.isInteger(opts.frameIndex) && opts.frameIndex >= 0) {
    const ratios = [0.12, 0.28, 0.48, 0.68, 0.05];
    const ratio = ratios[opts.frameIndex % ratios.length];
    const target = durationSec > 2
      ? Math.max(0.5, Math.min(durationSec - 0.5, durationSec * ratio))
      : (opts.frameIndex % 5) * 5;
    attempts.push({ seekSec: target, useThumbnailFilter: true, thumbnailFrames: 24 });
    attempts.push({ seekSec: target, useThumbnailFilter: false });
    attempts.push({ seekSec: 0, useThumbnailFilter: false });
  } else {
    let firstSeek = 5;
    let secondSeek = 15;
    if (durationSec > 0) {
      if (durationSec < 4) {
        firstSeek = Math.max(0, durationSec * 0.25);
        secondSeek = 0;
      } else if (durationSec < 20) {
        firstSeek = Math.min(durationSec * 0.25, 4);
        secondSeek = Math.min(durationSec * 0.5, 8);
      } else {
        firstSeek = Math.max(5, Math.min(durationSec * 0.12, 90));
        secondSeek = Math.max(15, Math.min(durationSec * 0.30, 180));
      }
    }
    attempts.push({ seekSec: firstSeek, useThumbnailFilter: true, thumbnailFrames: 30 });
    if (secondSeek !== firstSeek && secondSeek > 0) {
      attempts.push({ seekSec: secondSeek, useThumbnailFilter: true, thumbnailFrames: 24 });
    }
    attempts.push({ seekSec: 0, useThumbnailFilter: false });
  }

  fs.mkdirSync(outDir, { recursive: true });
  const tmpPath = path.join(
    outDir,
    `.frame-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.jpg`
  );

  let chosenBuf = null;
  let chosenSeek = 0;
  try {
    for (let idx = 0; idx < attempts.length; idx++) {
      const att = attempts[idx];
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
      const ok = await runFfmpegCapture(ffmpegExe, videoAbsPath, tmpPath, {
        seekSec: att.seekSec,
        maxWidth,
        quality,
        useThumbnailFilter: att.useThumbnailFilter,
        thumbnailFrames: att.thumbnailFrames || 30,
        timeoutMs
      });
      if (!ok) continue;
      const buf = fs.readFileSync(tmpPath);
      const fmt = detectVideoCoverFormat(buf);
      if (!fmt || fmt.ext !== '.jpg') continue;

      // 若输出极小（< 2.5 KB，高度疑似全黑帧）且还有后续换点机会，则保留备选并尝试下一个时间点
      if (buf.length < 2560 && idx < attempts.length - 1) {
        if (!chosenBuf || buf.length > chosenBuf.length) {
          chosenBuf = buf;
          chosenSeek = att.seekSec;
        }
        continue;
      }
      chosenBuf = buf;
      chosenSeek = att.seekSec;
      break;
    }

    if (!chosenBuf) {
      throw Object.assign(new Error('未能从该视频抽取有效画面帧'), { statusCode: 422 });
    }

    const coverHash = crypto.createHash('sha1').update(chosenBuf).digest('hex').slice(0, 20);
    const dims = probeImageDimensionsFromBuffer(chosenBuf) || { width: 0, height: 0 };
    const fileName = `${coverHash}.jpg`;
    const finalPath = path.join(outDir, fileName);
    if (!fs.existsSync(finalPath)) {
      writeFileAtomic(finalPath, chosenBuf, null);
    }

    return {
      ok: true,
      hash: coverHash,
      ext: '.jpg',
      mime: 'image/jpeg',
      fileName,
      filePath: finalPath,
      sizeBytes: chosenBuf.length,
      width: Number(dims.width) || 0,
      height: Number(dims.height) || 0,
      seekSec: Math.round(chosenSeek * 100) / 100,
      durationSec: Math.round(durationSec * 100) / 100
    };
  } finally {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
}

// ============================================================================
// 伴随文件归并（字幕 / 弹幕 / 考据 / NFO）
// ============================================================================

function getCompanionLabelAndKind(ext) {
  switch (ext) {
    case '.xml': return { kind: 'danmaku', label: '弹幕' };
    case '.ass':
    case '.srt':
    case '.vtt':
    case '.sub':
    case '.ssa':
    case '.sup':
    case '.idx':
      return { kind: 'subtitle', label: '字幕' };
    case '.nfo': return { kind: 'nfo', label: '信息' };
    case '.txt': return { kind: 'note', label: '考据' };
    default: return null;
  }
}

function extractSubtitleLangTag(rawStem) {
  const m = String(rawStem || '').match(VIDEO_COMPANION_SUFFIX_RE);
  return m ? m[1].toLowerCase() : '';
}

/**
 * 同目录伴随文件归并：
 * - 精准配对视频文件与同名（含语言/弹幕后缀）的 .xml/.ass/.srt/.vtt/.sub/.nfo/.txt；
 * - 返回精简后的可见条目列表与每个主文件的伴随标签数组及伴随文件明细列表；
 * - 孤立 .txt/.md/.xml（无同名主视频时）绝不吞掉，原样保留。
 */
function mergeDirVideoCompanions(entries) {
  const stemMap = new Map();
  for (const ent of entries) {
    if (!ent.isFile) continue;
    const ext = path.extname(ent.rawName).toLowerCase();
    if (!VIDEO_FILE_EXTS.has(ext) && !VIDEO_DISC_EXTS.has(ext)) continue;
    const stem = ent.rawName.slice(0, -ext.length).toLowerCase();
    if (!stem) continue;
    let list = stemMap.get(stem);
    if (!list) {
      list = [];
      stemMap.set(stem, list);
    }
    list.push(ent);
  }

  const absorbed = new Set();
  const labelsByPath = new Map();
  const filesByPath = new Map();

  for (const ent of entries) {
    if (!ent.isFile) continue;
    const ext = path.extname(ent.rawName).toLowerCase();
    const info = getCompanionLabelAndKind(ext);
    if (!info) continue;
    const rawStem = ent.rawName.slice(0, -ext.length).toLowerCase();
    if (!rawStem) continue;
    const strippedStem = rawStem.replace(VIDEO_COMPANION_SUFFIX_RE, '');
    const matched = stemMap.get(rawStem) || (strippedStem !== rawStem ? stemMap.get(strippedStem) : null);
    if (!matched || matched.length === 0) continue;

    absorbed.add(ent);
    const lang = info.kind === 'subtitle' ? extractSubtitleLangTag(rawStem) : '';
    const subTags = info.kind === 'subtitle' ? detectSubtitleTags(ent.rawName) : null;
    for (const primary of matched) {
      let labels = labelsByPath.get(primary.fullPath);
      if (!labels) {
        labels = [];
        labelsByPath.set(primary.fullPath, labels);
      }
      if (!labels.includes(info.label)) labels.push(info.label);

      let files = filesByPath.get(primary.fullPath);
      if (!files) {
        files = [];
        filesByPath.set(primary.fullPath, files);
      }
      files.push({
        relPath: ent.relPath,
        name: ent.rawName,
        ext,
        kind: info.kind,
        label: info.label,
        ...(lang ? { lang } : {}),
        ...(subTags ? { tags: subTags } : {})
      });
    }
  }

  return {
    entries: absorbed.size > 0 ? entries.filter((e) => !absorbed.has(e)) : entries,
    labelsByPath,
    filesByPath
  };
}

// ============================================================================
// 作品内部目录探测（海报、NFO、分集统计与按需完整分集展开）
// ============================================================================

function isExtraDirName(rawDirName) {
  const clean = stripOrderPrefix(String(rawDirName || '')).trim().toLowerCase();
  if (!clean) return false;
  if (VIDEO_EXTRA_DIR_EXACT_NAMES.has(clean)) return true;
  return VIDEO_EXTRA_DIR_HINT_RE.test(clean);
}

function isExtraVideoFileName(rawFileName) {
  const ext = path.extname(String(rawFileName || ''));
  const stem = ext ? rawFileName.slice(0, -ext.length) : String(rawFileName || '');
  return VIDEO_EXTRA_FILE_TAG_RE.test(stem) || VIDEO_EXTRA_FILE_WORD_RE.test(stem);
}

function isEpisodeLikeNfoName(rawFileName) {
  const low = String(rawFileName || '').toLowerCase();
  if (low === 'tvshow.nfo' || low === 'movie.nfo') return false;
  return (
    /\bs\d{1,2}e\d{1,3}\b/i.test(low) ||
    /\bep?\d{2,3}\b/i.test(low) ||
    /\[\d{2,3}(?:v\d)?\]/i.test(low) ||
    /\s[-—]\s*\d{2,3}(?:\s|\(|\[|$)/i.test(low)
  );
}

function scoreLocalPosterCandidate(fileName, depth) {
  const low = String(fileName || '').toLowerCase();
  const ext = path.extname(low);
  if (!VIDEO_COVER_IMAGE_EXTS.has(ext)) return -1;
  const stem = low.slice(0, -ext.length);

  let score = -1;
  if (stem === 'poster') score = 100;
  else if (stem.endsWith('-poster') && !stem.startsWith('season')) score = 95;
  else if (stem === 'cover' || stem === 'folder') score = 88;
  else if (stem.endsWith('-cover')) score = 82;
  else if (stem === 'season01-poster' || stem === 'season1-poster') score = 70;
  else if (stem.startsWith('season') && stem.endsWith('-poster')) score = 60;
  else if (stem.includes('poster') && !stem.includes('fanart') && !stem.includes('backdrop')) score = 55;

  if (score < 0) return -1;
  return score - depth * 15;
}

function scoreLocalFanartCandidate(fileName, depth) {
  const low = String(fileName || '').toLowerCase();
  const ext = path.extname(low);
  if (!VIDEO_COVER_IMAGE_EXTS.has(ext)) return -1;
  const stem = low.slice(0, -ext.length);
  let score = -1;
  if (stem === 'fanart' || stem === 'backdrop') score = 100;
  else if (stem.endsWith('-fanart') || stem.endsWith('-backdrop')) score = 95;
  else if (stem.includes('fanart') || stem.includes('backdrop')) score = 70;
  return score < 0 ? -1 : score - depth * 15;
}

function scoreWorkNfoCandidate(fileName, workRawName, depth) {
  const low = String(fileName || '').toLowerCase();
  if (!low.endsWith('.nfo')) return -1;
  if (isEpisodeLikeNfoName(fileName)) return -1;
  if (low === 'tvshow.nfo') return 110 - depth * 20;
  if (low === 'movie.nfo') return 105 - depth * 20;
  const stem = low.slice(0, -4);
  const workLow = String(workRawName || '').toLowerCase();
  if (workLow && (stem === workLow || stem.startsWith(workLow))) return 95 - depth * 20;
  if (depth === 0) return 80;
  return 50 - depth * 20;
}

/**
 * 探测 BDMV 蓝光原盘目录：返回主 .m2ts 相对路径与总大小，绝不铺展成百条无意义碎片
 */
function inspectBdmvDirectory(bdmvAbsDir, bdmvRelDir, blocked) {
  const streamAbs = path.win32.join(bdmvAbsDir, 'STREAM');
  if (!fs.existsSync(streamAbs) || blocked(streamAbs)) return null;
  let ents;
  try {
    ents = fs.readdirSync(streamAbs, { withFileTypes: true });
  } catch {
    return null;
  }
  let largest = null;
  let totalSize = 0;
  let m2tsCount = 0;
  for (const ent of ents) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (ext !== '.m2ts' && ext !== '.mts') continue;
    const abs = path.win32.join(streamAbs, ent.name);
    if (blocked(abs)) continue;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size <= 0) continue;
      m2tsCount++;
      totalSize += st.size;
      if (!largest || st.size > largest.size) {
        largest = {
          name: ent.name,
          relPath: toPosixRelPath(`${bdmvRelDir}/STREAM/${ent.name}`),
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs || 0)
        };
      }
    } catch {}
  }
  if (!largest) return null;
  return {
    bdmvDirRelPath: toPosixRelPath(bdmvRelDir),
    mainStreamRelPath: largest.relPath,
    mainStreamName: largest.name,
    m2tsCount,
    sizeBytes: totalSize,
    mtimeMs: largest.mtimeMs
  };
}

/**
 * 扫描单个作品文件夹内部（电影/电视剧/动漫/演出文件夹/教程文件夹）：
 * - mode='summary'：供全量建库使用，汇总统计、首支正片、本地 poster/fanart 与作品级 .nfo；
 * - mode='detail'：供 /api/videos/detail 按需调用，返回完整自然序分组分集、特典、BDMV 与伴随字幕/弹幕清单。
 */
function scanWorkDirectoryInternal({
  absDir,
  workRelPath,
  workRawName,
  diskUid,
  section = 'other',
  blocked,
  hiddenSet,
  mode = 'summary'
}) {
  const mainEpisodes = [];
  const extras = [];
  const bdmvEntries = [];
  const companionNotes = [];
  const seasonLabelSet = new Set();

  let totalSizeBytes = 0;
  let hasSubtitles = false;
  let hasAssSubtitle = false;
  let hasDanmaku = false;
  let hasBdmv = false;
  let bestPoster = null;
  let bestFanart = null;
  let bestNfo = null;

  const walk = (curAbs, subSegs, depth, inExtraBranch) => {
    if (depth > MAX_DETAIL_DEPTH) return;
    if (blocked(curAbs)) return;

    let rawDirents;
    try {
      rawDirents = fs.readdirSync(curAbs, { withFileTypes: true });
    } catch {
      return;
    }

    const dirEntries = [];
    for (const d of rawDirents) {
      if (d.isSymbolicLink()) continue;
      const lowName = d.name.toLowerCase();
      if (SYSTEM_NOISE_FILES.has(lowName)) continue;
      const fullPath = path.win32.join(curAbs, d.name);
      if (blocked(fullPath)) continue;
      if (hiddenSet && hiddenSet.has(normalizeWinKey(fullPath))) continue;
      const relPath = toPosixRelPath([workRelPath, ...subSegs, d.name].filter(Boolean).join('/'));
      dirEntries.push({
        rawName: d.name,
        fullPath,
        relPath,
        isDir: d.isDirectory(),
        isFile: d.isFile()
      });
    }

    dirEntries.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));

    // 对本目录执行伴随文件配对（字幕/弹幕/NFO/考据）
    const { entries: visibleEntries, labelsByPath, filesByPath } = mergeDirVideoCompanions(dirEntries);

    // 探测作品级本地海报、背景图与 .nfo：
    // - 电影允许 depth<=1（兼容单层压制组子目录与合集子目录）；
    // - 剧集/动漫/其他多集目录的 .nfo 仅认 depth===0 根目录，严防子目录单集 .nfo 覆写整部作品标题
    const allowNfoAtDepth = section === 'movie' ? depth <= 1 : depth === 0;
    if (depth <= 1 && !inExtraBranch) {
      for (const ent of dirEntries) {
        if (!ent.isFile) continue;
        const pScore = scoreLocalPosterCandidate(ent.rawName, depth);
        if (pScore >= 0 && (!bestPoster || pScore > bestPoster.score)) {
          bestPoster = { score: pScore, absPath: ent.fullPath, relPath: ent.relPath };
        }
        const fScore = scoreLocalFanartCandidate(ent.rawName, depth);
        if (fScore >= 0 && (!bestFanart || fScore > bestFanart.score)) {
          bestFanart = { score: fScore, absPath: ent.fullPath, relPath: ent.relPath };
        }
        if (allowNfoAtDepth) {
          const nScore = scoreWorkNfoCandidate(ent.rawName, workRawName, depth);
          if (nScore >= 0 && (!bestNfo || nScore > bestNfo.score)) {
            bestNfo = { score: nScore, absPath: ent.fullPath, relPath: ent.relPath };
          }
        }
      }
    }

    // 统计伴随与独立字幕/弹幕存在标记
    for (const ent of dirEntries) {
      if (!ent.isFile) continue;
      const ext = path.extname(ent.rawName).toLowerCase();
      if (VIDEO_SUBTITLE_EXTS.has(ext)) {
        hasSubtitles = true;
        if (ext === '.ass' || ext === '.ssa') hasAssSubtitle = true;
      }
      if (VIDEO_DANMAKU_EXTS.has(ext)) hasDanmaku = true;
      try {
        const st = fs.statSync(ent.fullPath);
        if (st.isFile()) totalSizeBytes += st.size;
      } catch {}
    }

    const seasonLabel = subSegs.length > 0 ? subSegs.join(' / ') : '正片';

    for (const ent of visibleEntries) {
      if (ent.isDir) {
        const lowDir = ent.rawName.toLowerCase();
        if (lowDir === 'bdmv') {
          const bdmv = inspectBdmvDirectory(ent.fullPath, ent.relPath, blocked);
          if (bdmv) {
            hasBdmv = true;
            totalSizeBytes += bdmv.sizeBytes;
            const bdmvTagSource = subSegs.length > 0 ? subSegs[subSegs.length - 1] : workRawName;
            const bdmvEditionTags = detectEpisodeEditionTags(`${bdmvTagSource} BDMV`);
            const ep = {
              id: makeVideoEpisodeId(diskUid, bdmv.mainStreamRelPath),
              relPath: bdmv.mainStreamRelPath,
              bdmvDirRelPath: bdmv.bdmvDirRelPath,
              name: subSegs.length > 0 ? `${subSegs[subSegs.length - 1]} (BDMV 蓝光原盘)` : `${workRawName} (BDMV 蓝光原盘)`,
              rawName: bdmv.mainStreamName,
              ext: '.m2ts',
              seasonLabel: subSegs.length > 0 ? subSegs.join(' / ') : '蓝光原盘',
              sizeBytes: bdmv.sizeBytes,
              mtimeMs: bdmv.mtimeMs,
              browserPlayable: false,
              isExtra: Boolean(inExtraBranch),
              isBdmv: true,
              m2tsCount: bdmv.m2tsCount,
              editionTags: bdmvEditionTags,
              companions: ['BDMV'],
              subtitles: [],
              danmaku: []
            };
            bdmvEntries.push(ep);
            if (inExtraBranch) extras.push(ep);
            else {
              mainEpisodes.push(ep);
              seasonLabelSet.add(ep.seasonLabel);
            }
          }
          continue;
        }
        if (VIDEO_NON_MEDIA_DIR_NAMES.has(lowDir)) {
          continue;
        }
        if (VIDEO_SUBTITLE_DIR_NAMES.has(lowDir)) {
          // 字幕文件夹仅检查是否含字幕文件，不作为视频目录进入分集
          try {
            for (const subEnt of fs.readdirSync(ent.fullPath, { withFileTypes: true })) {
              if (!subEnt.isFile()) continue;
              const sExt = path.extname(subEnt.name).toLowerCase();
              if (VIDEO_SUBTITLE_EXTS.has(sExt)) {
                hasSubtitles = true;
                if (sExt === '.ass' || sExt === '.ssa') {
                  hasAssSubtitle = true;
                  break;
                }
              }
            }
          } catch {}
          continue;
        }
        const nextExtra = inExtraBranch || isExtraDirName(ent.rawName);
        walk(ent.fullPath, [...subSegs, ent.rawName], depth + 1, nextExtra);
        continue;
      }

      const ext = path.extname(ent.rawName).toLowerCase();
      if (VIDEO_FILE_EXTS.has(ext) || VIDEO_DISC_EXTS.has(ext)) {
        let sizeBytes = 0;
        let mtimeMs = 0;
        try {
          const st = fs.statSync(ent.fullPath);
          sizeBytes = st.size || 0;
          mtimeMs = Math.round(st.mtimeMs || 0);
        } catch {}

        const compLabels = labelsByPath.get(ent.fullPath) || [];
        const compFiles = filesByPath.get(ent.fullPath) || [];
        const isExtra = Boolean(inExtraBranch || isExtraVideoFileName(ent.rawName));
        const ep = {
          id: makeVideoEpisodeId(diskUid, ent.relPath),
          relPath: ent.relPath,
          name: cleanVideoDisplayTitle(ent.rawName, { isFile: true }),
          rawName: ent.rawName,
          ext,
          seasonLabel,
          sizeBytes,
          mtimeMs,
          browserPlayable: VIDEO_BROWSER_PLAYABLE_EXTS.has(ext),
          isExtra,
          isDisc: VIDEO_DISC_EXTS.has(ext),
          editionTags: detectEpisodeEditionTags(ent.rawName),
          companions: compLabels,
          subtitles: mode === 'detail' ? compFiles.filter((f) => f.kind === 'subtitle') : [],
          danmaku: mode === 'detail' ? compFiles.filter((f) => f.kind === 'danmaku') : []
        };

        if (isExtra) {
          extras.push(ep);
        } else {
          mainEpisodes.push(ep);
          seasonLabelSet.add(seasonLabel);
        }
      } else if (mode === 'detail' && depth <= 1 && (ext === '.txt' || ext === '.md')) {
        companionNotes.push({
          relPath: ent.relPath,
          name: ent.rawName,
          ext
        });
      }
    }
  };

  walk(absDir, [], 0, false);

  // 如果整部作品只有被标成 extra 的视频而没有 mainEpisodes，不让主视频悬空；
  // 同时存在常规正片文件与 BDMV/ISO 光盘镜像时，优先选常规正片第 1 集作为主播放与抽帧源
  const primaryEpisode =
    mainEpisodes.find((e) => !e.isBdmv && !e.isDisc) ||
    mainEpisodes[0] ||
    extras.find((e) => !e.isBdmv && !e.isDisc) ||
    extras[0] ||
    null;
  const nfoData = bestNfo ? readNfoFileSafe(bestNfo.absPath) : null;

  // 按季/子目录聚合分组（供详情抽屉渲染）
  let seasons = [];
  if (mode === 'detail') {
    const bySeason = new Map();
    for (const ep of mainEpisodes) {
      let arr = bySeason.get(ep.seasonLabel);
      if (!arr) {
        arr = [];
        bySeason.set(ep.seasonLabel, arr);
      }
      arr.push(ep);
    }
    seasons = Array.from(bySeason.entries()).map(([label, episodes]) => ({
      label,
      count: episodes.length,
      episodes
    }));
  }

  return {
    totalSizeBytes,
    episodeCount: mainEpisodes.length,
    extraCount: extras.length,
    seasonCount: seasonLabelSet.size || (mainEpisodes.length > 0 ? 1 : 0),
    totalVideoCount: mainEpisodes.length + extras.length,
    primaryVideoRelPath: primaryEpisode ? primaryEpisode.relPath : '',
    primaryVideoExt: primaryEpisode ? primaryEpisode.ext : '',
    primaryBrowserPlayable: primaryEpisode ? primaryEpisode.browserPlayable : false,
    hasSubtitles,
    hasAssSubtitle,
    hasDanmaku,
    hasBdmv,
    hasNfo: Boolean(bestNfo && nfoData),
    nfoRelPath: bestNfo ? bestNfo.relPath : '',
    nfoData,
    localPosterAbsPath: bestPoster ? bestPoster.absPath : '',
    localPosterRelPath: bestPoster ? bestPoster.relPath : '',
    localFanartAbsPath: bestFanart ? bestFanart.absPath : '',
    localFanartRelPath: bestFanart ? bestFanart.relPath : '',
    seasons,
    mainEpisodes,
    extras,
    bdmvEntries,
    companionNotes
  };
}

// ============================================================================
// Windows Hidden / System 属性批量探测（复用既有 win-helper.ps1）
// ============================================================================

function collectWindowsHiddenPathsAsync(roots, privacyConfig = {}) {
  return new Promise((resolve) => {
    const empty = new Set();
    if (process.platform !== 'win32') {
      resolve(empty);
      return;
    }
    const skipHidden = privacyConfig?.skipHidden !== false;
    const skipSystem = privacyConfig?.skipSystem !== false;
    if ((!skipHidden && !skipSystem) || !Array.isArray(roots) || roots.length === 0 || !fs.existsSync(HELPER_PS1)) {
      resolve(empty);
      return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-vid-hidden-'));
    const inFile = path.join(tmpDir, 'in.json');
    const outFile = path.join(tmpDir, 'out.json');
    try {
      fs.writeFileSync(inFile, JSON.stringify({
        roots,
        maxDepth: 5,
        excludeNames: privacyConfig?.excludeNames || [],
        ignorePlaceholderNames: privacyConfig?.ignorePlaceholderNames || [],
        excludeNamePatterns: privacyConfig?.excludeNamePatterns || []
      }), 'utf8');
    } catch {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      resolve(empty);
      return;
    }

    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', HELPER_PS1,
        '-Action', 'hidden',
        '-InputJson', inFile,
        '-OutputJson', outFile
      ],
      { timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err) => {
        const result = new Set();
        try {
          if (!err && fs.existsSync(outFile)) {
            const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
            for (const p of parsed?.hiddenPaths || []) {
              if (typeof p === 'string' && p) {
                result.add(normalizeWinKey(p));
              }
            }
          }
        } catch {
          // 探测失败不阻断扫描，仍由 workbenchPathFilter 保底
        } finally {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        }
        resolve(result);
      }
    );
  });
}

// ============================================================================
// scanCoverage 兼容性追踪（与 guard.mjs v2 契约完全一致，便于 S2 无缝注册）
// ============================================================================

function getVideoSourcesFromConfig(config) {
  const cat = (config?.categories || []).find((c) => c && c.id === 'video');
  if (!cat || !Array.isArray(cat.sources)) return [];
  return cat.sources
    .filter((s) => s && typeof s === 'object')
    .map((src) => ({
      ...src,
      diskUid: resolveSourceDiskUid(src, config)
    }));
}

function buildVideoWorkbenchRoot(src, cfg) {
  const diskUid = resolveSourceDiskUid(src, cfg);
  const root = normalizeRelPathKey(src.path || '');
  if (root === null || typeof diskUid !== 'string' || !diskUid.trim()) {
    throw new Error('影视工作台来源配置无效');
  }
  return { diskUid, root };
}

function computeVideoWorkbenchPolicy(config = {}) {
  const cat = config.categories?.find((c) => c && c.id === 'video');
  return hash(canonicalJson([
    'videos',
    config.libraryId,
    config.privacy,
    config.matureVault,
    cat,
    config.video
  ]));
}

function computeVideoWorkbenchScope(config = {}) {
  const cat = config.categories?.find((c) => c && c.id === 'video');
  return hash(canonicalJson([
    'videos',
    config.libraryId,
    cat,
    config.video,
    cat?.sources?.map((s) => buildVideoWorkbenchRoot(s, config))
  ]));
}

function locateVideoSource(sources, row) {
  if (!row || typeof row.relPath !== 'string' || !row.diskUid) return null;
  const rel = normalizeRelPathKey(row.relPath);
  if (!rel) return null;
  let best = null;
  for (const s of sources) {
    if (s.diskUid !== row.diskUid || (s.root && rel !== s.root && !rel.startsWith(`${s.root}\\`))) {
      continue;
    }
    if (!best || s.root.length > best.root.length) best = s;
  }
  return best;
}

function countVideoRowsForCoverage(index, sources, blocked, config = null) {
  if (!Array.isArray(index?.works)) return false;
  for (const row of index.works) {
    const owner = locateVideoSource(sources, row);
    if (blocked) {
      if (row?.isMatureVault || blocked(row?.diskUid, row?.relPath)) return false;
      const auxPaths = [row?.primaryVideoRelPath, row?.nfoRelPath, row?.localPosterRelPath, row?.localFanartRelPath];
      if (auxPaths.some((p) => p && blocked(row.diskUid, p))) return false;
    }
    if (config) {
      if (isVideoAuxRelPath(row?.relPath, config)) return false;
      const auxPaths = [row?.primaryVideoRelPath, row?.nfoRelPath, row?.localPosterRelPath, row?.localFanartRelPath];
      if (auxPaths.some((p) => p && isVideoAuxRelPath(p, config))) return false;
    }
    if (!owner || Boolean(row.offline) !== (owner.state === 'offline' || owner.state === 'failed')) {
      return false;
    }
    owner.count++;
  }
  return true;
}

/**
 * 校验 videos-index.json 的覆盖完整性与策略一致性（语义 100% 对齐 guard.mjs checkWorkbenchCoverage）
 */
export function checkVideoIndexCoverage(index, config = null) {
  const record = index?.scanCoverage;
  if (record === undefined) return 'legacy';
  if (
    ![1, 2].includes(record?.version) ||
    !Array.isArray(record.sources) ||
    typeof record.policy !== 'string' ||
    !/^[a-f0-9]{64}$/.test(record.policy)
  ) {
    return 'invalid';
  }
  if (config && record.policy !== computeVideoWorkbenchPolicy(config)) return 'policy';
  if (config && (record.version !== 2 || record.scope !== computeVideoWorkbenchScope(config))) {
    return 'rescan-required';
  }
  const denied = config ? workbenchPathFilter(config) : null;
  const expected = config
    ? getVideoSourcesFromConfig(config)
        .map((src) => buildVideoWorkbenchRoot(src, config))
        .filter((s) => !denied(s.diskUid, s.root))
    : null;
  if (expected && expected.length !== record.sources.length) return 'sources';

  const sources = [];
  for (const [i, s] of record.sources.entries()) {
    if (
      typeof s?.diskUid !== 'string' || !s.diskUid ||
      typeof s?.root !== 'string' || normalizeRelPathKey(s.root) !== s.root ||
      !Number.isSafeInteger(s.count) || s.count < 0
    ) {
      return 'invalid';
    }
    if (expected) {
      const wanted = expected[i];
      if (s.diskUid !== wanted.diskUid || s.root !== wanted.root) return 'sources';
    }
    if (
      !['offline', 'failed', 'empty', 'complete'].includes(s.state) ||
      (s.state === 'empty' && s.count !== 0) ||
      (s.state === 'complete' && !s.count)
    ) {
      return 'invalid';
    }
    sources.push({ ...s, count: 0 });
  }
  if (!countVideoRowsForCoverage(index, sources, denied, config) || sources.some((s, i) => s.count !== record.sources[i].count)) {
    return 'invalid';
  }
  return sources.some((s) => s.state === 'offline' || s.state === 'failed') ? 'partial' : 'complete';
}

function tryReadPreviousVideosIndex(portalRoot, previousIndex) {
  if (previousIndex) return { data: previousIndex, error: null };
  if (!portalRoot) return { data: null, error: null };
  const file = path.join(portalRoot, 'data', 'videos-index.json');
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { data: null, error: null };
    return { data: null, error: err };
  }
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (parsed?.schemaVersion !== VIDEOS_INDEX_SCHEMA || !Array.isArray(parsed.works)) {
      return { data: null, error: new Error('影视工作台索引版本或结构不兼容，已保留原件。') };
    }
    return { data: parsed, error: null };
  } catch (err) {
    return { data: null, error: err };
  }
}

// ============================================================================
// 核心跨盘扫描器：scanVideosIndex
// ============================================================================

function tryIngestLocalPosterToCache(absPosterPath, portalRoot, config, prevWork = null) {
  if (!absPosterPath || !portalRoot) return null;
  try {
    const st = fs.lstatSync(absPosterPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size < 64 || st.size > MAX_LOCAL_POSTER_BYTES) {
      return null;
    }
    // 增量复用已有缓存，避免重复读写图片与计算 SHA-1
    if (
      prevWork &&
      prevWork.coverSource === 'local-poster' &&
      prevWork.coverHash &&
      prevWork.coverExt &&
      prevWork.localPosterSize === st.size &&
      prevWork.localPosterMtimeMs === Math.round(st.mtimeMs || 0)
    ) {
      const existing = resolveSafeVideoCoverFile(portalRoot, prevWork.coverHash, prevWork.coverExt, config);
      if (existing) {
        return {
          coverHash: prevWork.coverHash,
          coverExt: prevWork.coverExt,
          coverSource: 'local-poster',
          coverWidth: prevWork.coverWidth || 0,
          coverHeight: prevWork.coverHeight || 0,
          localPosterSize: st.size,
          localPosterMtimeMs: Math.round(st.mtimeMs || 0)
        };
      }
    }
    const buf = fs.readFileSync(absPosterPath);
    const saved = saveVideoCoverToCache(portalRoot, buf, config);
    return {
      coverHash: saved.hash,
      coverExt: saved.ext,
      coverSource: 'local-poster',
      coverWidth: saved.width,
      coverHeight: saved.height,
      localPosterSize: st.size,
      localPosterMtimeMs: Math.round(st.mtimeMs || 0)
    };
  } catch {
    return null;
  }
}

/**
 * 扫描影视分类跨盘目录，融合外挂元数据与封面缓存，生成独立索引（data/videos-index.json）
 */
export async function scanVideosIndex({
  config,
  portalRoot = '',
  mounts = null,
  previousIndex = null,
  forceReprobe = false,
  readCurrentConfig = null,
  writeToDisk = true,
  ingestLocalPosters = true,
  skipHiddenCheck = false
} = {}) {
  const startedAt = Date.now();
  const cfg = config || {};
  const mountMap = mounts instanceof Map ? mounts : buildWorkbenchFallbackMountMap(cfg, mounts);
  const rawSources = getVideoSourcesFromConfig(cfg);
  const denied = workbenchPathFilter(cfg);

  const policy = computeVideoWorkbenchPolicy(cfg);
  const scope = computeVideoWorkbenchScope(cfg);

  const sourceStates = rawSources.map((src) => ({
    src,
    ...buildVideoWorkbenchRoot(src, cfg),
    state: 'offline',
    count: 0
  }));
  const activeSources = sourceStates.filter((s) => !denied(s.diskUid, s.root));
  const backupNeeded = (s) => s && (s.state === 'offline' || s.state === 'failed');

  const { data: prevData, error: prevReadError } = tryReadPreviousVideosIndex(portalRoot, previousIndex);
  const prevByKey = new Map();
  const prevTrusted = Boolean(
    !forceReprobe &&
    prevData?.scanCoverage?.version === 2 &&
    prevData.scanCoverage.scope === scope &&
    prevData.scanCoverage.policy === policy
  );
  if (prevTrusted && Array.isArray(prevData.works)) {
    for (const w of prevData.works) {
      if (w?.diskUid && w?.relPath) {
        prevByKey.set(`${w.diskUid}|${normPosixLower(w.relPath)}`, w);
      }
    }
  }

  // 读取外挂元数据存储（缺失视为空库；损坏则抛出防静默丢失）
  let externalMetaEntries = {};
  if (portalRoot) {
    try {
      const store = readVideoMetadataStore(portalRoot, cfg);
      externalMetaEntries = store?.entries || {};
    } catch (err) {
      if (err?.code === 'VIDEO_METADATA_MISSING' || err?.code === 'VIDEO_METADATA_INVALID' || err?.code === 'VIDEO_METADATA_VERSION') {
        throw err;
      }
      externalMetaEntries = {};
    }
  }

  // 预先解析在线来源根并一次性批量探测 Windows 隐藏/系统文件
  const resolvedByState = new Map();
  const onlineRootsForHidden = [];
  for (const stateObj of activeSources) {
    const resolved = resolveWorkbenchSourceRoot(stateObj.src, cfg, mountMap);
    if (!resolved?.absRoot) continue;
    try {
      if (fs.statSync(resolved.absRoot).isDirectory()) {
        stateObj.state = 'complete';
        resolvedByState.set(stateObj, resolved);
        onlineRootsForHidden.push(resolved.absRoot);
      } else {
        stateObj.state = 'failed';
      }
    } catch {
      stateObj.state = 'failed';
    }
  }

  const hiddenSet = skipHiddenCheck
    ? new Set()
    : await collectWindowsHiddenPathsAsync(onlineRootsForHidden, cfg.privacy || {});

  const placeholderSet = new Set(
    (cfg.privacy?.ignorePlaceholderNames || []).map((n) => String(n).toLowerCase()).filter(Boolean)
  );
  const isPlaceholder = (name) => placeholderSet.has(String(name || '').toLowerCase());

  const works = [];

  for (const stateObj of activeSources) {
    const resolved = resolvedByState.get(stateObj);
    if (!resolved || stateObj.state !== 'complete') continue;

    const src = stateObj.src;
    const startAt = works.length;
    const absRoot = resolved.absRoot;
    const blockedAbs = (absTarget) => {
      const rel = path.win32.relative(absRoot, absTarget);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
      const fullRel = [stateObj.root, rel].filter(Boolean).join('/');
      if (denied(stateObj.diskUid, fullRel)) return true;
      return isVideoAuxRelPath(fullRel, cfg);
    };

    const baseFolderPath = Array.isArray(src.folderPath)
      ? src.folderPath.slice()
      : (src.subCategory ? [src.subCategory] : []);
    const minShelfDepth = src.minShelfDepth != null ? Number(src.minShelfDepth) : 1;
    const expandSet = new Set((src.expandChildrenOf || []).map((s) => stripOrderPrefix(s).toLowerCase()));
    const expandSubtreeSet = new Set((src.expandSubtreeOf || []).map((s) => stripOrderPrefix(s).toLowerCase()));
    const stopSet = new Set((src.stopNames || []).map((s) => s.toLowerCase()));
    const skipRootFiles = Boolean(src.skipRootFiles);
    const pinnedMap = src.pinnedPatternsByFolder || {};

    const readSafeDirEntries = (curDir, relDirSegs) => {
      let dirents;
      try {
        dirents = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        stateObj.state = 'failed';
        return null;
      }
      const list = [];
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const lowName = d.name.toLowerCase();
        if (SYSTEM_NOISE_FILES.has(lowName) || isPlaceholder(d.name)) continue;
        const fullPath = path.win32.join(curDir, d.name);
        if (blockedAbs(fullPath)) continue;
        if (hiddenSet.has(normalizeWinKey(fullPath))) continue;
        const isDir = d.isDirectory();
        const isFile = d.isFile();
        if (!isDir && !isFile) continue;

        let displayName = d.name;
        if (isDir) {
          const desk = resolveDesktopIniDisplayName(fullPath, d.name);
          displayName = desk.displayName || d.name;
        }
        const relPath = toPosixRelPath([resolved.relBase, ...relDirSegs, d.name].filter(Boolean).join('/'));
        list.push({
          rawName: d.name,
          displayName,
          fullPath,
          relPath,
          isDir,
          isFile
        });
      }
      list.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));
      return list;
    };

    const hasOnlyPlaceholders = (dirPath) => {
      try {
        const raw = fs.readdirSync(dirPath, { withFileTypes: true });
        return raw.length > 0 && raw.every((d) => {
          const full = path.win32.join(dirPath, d.name);
          return isPlaceholder(d.name) || SYSTEM_NOISE_FILES.has(d.name.toLowerCase()) || blockedAbs(full) || hiddenSet.has(normalizeWinKey(full));
        });
      } catch {
        return false;
      }
    };

    const emitFileWork = (entry, folderPath, companions, companionFiles, pinned) => {
      const topFolder = folderPath[0] || '';
      const section = classifyVideoSection(topFolder);
      const aspect = getSectionAspect(section);
      const groupInfo = parseVideoGroupHierarchy(section, folderPath);
      const ext = path.extname(entry.rawName).toLowerCase();
      const isVideo = VIDEO_FILE_EXTS.has(ext);
      const isDisc = VIDEO_DISC_EXTS.has(ext);
      const isArchive = VIDEO_ARCHIVE_EXTS.has(ext);
      const isNote = VIDEO_NOTE_EXTS.has(ext);
      const mediaKind = isVideo ? 'video' : (isDisc ? 'disc' : (isNote ? 'note' : (isArchive ? 'archive' : 'other')));

      let sizeBytes = 0;
      let mtimeMs = 0;
      try {
        const st = fs.statSync(entry.fullPath);
        sizeBytes = st.size || 0;
        mtimeMs = Math.round(st.mtimeMs || 0);
      } catch {}

      const { bvId, cid, avId } = extractBilibiliIds(entry.rawName);
      const cleanTitle = cleanVideoDisplayTitle(entry.rawName, { isFile: true });
      const workKey = buildWorkKey({
        categoryId: 'video',
        folderPath,
        rawName: entry.rawName,
        name: cleanTitle,
        isFile: true
      });
      const id = makeVideoWorkId(resolved.diskUid, entry.relPath);
      const libraryItemId = buildItemId('video', resolved.diskUid, entry.relPath);
      const compFiles = Array.isArray(companionFiles) ? companionFiles : [];
      const hasDanmaku = compFiles.some((c) => c.kind === 'danmaku');
      const hasSubtitles = compFiles.some((c) => c.kind === 'subtitle');
      const hasAssSubtitle = compFiles.some((c) => c.kind === 'subtitle' && (c.ext === '.ass' || c.ext === '.ssa'));
      const fileMediaBadges = buildMediaBadges(null, { hasSubtitles, hasAssSubtitle, hasDanmaku }, { maxBadges: 6 });

      const baseWork = {
        id,
        libraryItemId,
        workKey,
        section,
        sectionLabel: getSectionLabel(section),
        aspect,
        entryKind: 'file',
        mediaKind,
        diskUid: resolved.diskUid,
        drive: resolved.drive,
        relPath: entry.relPath,
        folderPath: folderPath.slice(),
        ...groupInfo,
        rawName: entry.rawName,
        title: cleanTitle || entry.rawName,
        cleanTitle: cleanTitle || entry.rawName,
        originalTitle: '',
        editionNote: '',
        year: 0,
        description: '',
        genres: [],
        rating: null,
        runtimeMinutes: 0,
        directors: [],
        actors: [],
        pinned: Boolean(pinned),
        ext,
        sizeBytes,
        mtimeMs,
        bvId,
        cid,
        avId,
        episodeCount: isVideo || isDisc ? 1 : 0,
        extraCount: 0,
        seasonCount: isVideo || isDisc ? 1 : 0,
        totalVideoCount: isVideo || isDisc ? 1 : 0,
        primaryVideoRelPath: isVideo ? entry.relPath : '',
        primaryVideoExt: isVideo ? ext : '',
        browserPlayable: isVideo ? VIDEO_BROWSER_PLAYABLE_EXTS.has(ext) : false,
        hasSubtitles,
        hasDanmaku,
        ...(fileMediaBadges.length > 0 ? { mediaBadges: fileMediaBadges } : {}),
        hasBdmv: false,
        hasNfo: false,
        nfoRelPath: '',
        localPosterRelPath: '',
        localFanartRelPath: '',
        companions: Array.isArray(companions) ? companions : [],
        hasCover: false,
        coverHash: '',
        coverExt: '',
        coverSource: '',
        coverWidth: 0,
        coverHeight: 0,
        fanartHash: '',
        fanartExt: '',
        sourceSiteUrl: '',
        externalIds: bvId ? { bvid: bvId } : {},
        manualLocked: false,
        offline: false
      };

      works.push(baseWork);
    };

    const emitDirWork = (entry, folderPath, pinned) => {
      const topFolder = folderPath[0] || '';
      const section = classifyVideoSection(topFolder);
      const aspect = getSectionAspect(section);
      const groupInfo = parseVideoGroupHierarchy(section, folderPath);
      const folderMeta = parseVideoFolderMeta(entry.displayName || entry.rawName);

      let dirMtimeMs = 0;
      try {
        dirMtimeMs = Math.round(fs.statSync(entry.fullPath).mtimeMs || 0);
      } catch {}

      const prevWork = prevByKey.get(`${resolved.diskUid}|${normPosixLower(entry.relPath)}`);
      const inner = scanWorkDirectoryInternal({
        absDir: entry.fullPath,
        workRelPath: entry.relPath,
        workRawName: entry.rawName,
        diskUid: resolved.diskUid,
        section,
        blocked: blockedAbs,
        hiddenSet,
        mode: 'summary'
      });

      const workKey = buildWorkKey({
        categoryId: 'video',
        folderPath,
        rawName: entry.rawName,
        name: entry.displayName,
        isFile: false
      });
      const id = makeVideoWorkId(resolved.diskUid, entry.relPath);
      const libraryItemId = buildItemId('video', resolved.diskUid, entry.relPath);

      const nfo = inner.nfoData;
      const title = (nfo?.title) || entry.displayName || entry.rawName;
      const year = (nfo?.year) || folderMeta.year || 0;
      const mediaKind = inner.totalVideoCount > 0 ? 'work' : 'note';

      // 若盘内自带 poster.jpg 且允许只读导入缓存，则存入 data/video-covers/ 确保离线依然亮图
      let localCover = null;
      if (inner.localPosterAbsPath && ingestLocalPosters && writeToDisk && portalRoot) {
        localCover = tryIngestLocalPosterToCache(inner.localPosterAbsPath, portalRoot, cfg, prevWork);
      }

      const compLabels = [];
      if (inner.hasSubtitles) compLabels.push('字幕');
      if (inner.hasDanmaku) compLabels.push('弹幕');
      if (inner.hasNfo) compLabels.push('信息');
      if (inner.hasBdmv) compLabels.push('BDMV');
      const dirMediaBadges = buildMediaBadges(
        nfo?.mediaInfo || null,
        {
          hasBdmv: inner.hasBdmv,
          hasSubtitles: inner.hasSubtitles,
          hasAssSubtitle: inner.hasAssSubtitle,
          hasDanmaku: inner.hasDanmaku,
          companions: compLabels
        },
        { maxBadges: 6 }
      );

      const baseWork = {
        id,
        libraryItemId,
        workKey,
        section,
        sectionLabel: getSectionLabel(section),
        aspect,
        entryKind: 'dir',
        mediaKind,
        diskUid: resolved.diskUid,
        drive: resolved.drive,
        relPath: entry.relPath,
        folderPath: folderPath.slice(),
        ...groupInfo,
        rawName: entry.rawName,
        title,
        cleanTitle: folderMeta.cleanTitle || title,
        originalTitle: nfo?.originalTitle || '',
        editionNote: folderMeta.editionNote || '',
        year,
        description: nfo?.description || '',
        genres: nfo?.genres || [],
        rating: nfo?.rating ?? null,
        runtimeMinutes: nfo?.runtimeMinutes || 0,
        directors: nfo?.directors || [],
        actors: nfo?.actors || [],
        ...(nfo?.tagline ? { tagline: nfo.tagline } : {}),
        ...(nfo?.premiered ? { premiered: nfo.premiered } : {}),
        ...(nfo?.country?.length ? { country: nfo.country } : {}),
        ...(nfo?.mpaa ? { mpaa: nfo.mpaa } : {}),
        ...(nfo?.studios?.length ? { studios: nfo.studios } : {}),
        ...(nfo?.writers?.length ? { writers: nfo.writers } : {}),
        ...(nfo?.ratings?.length ? { ratings: trimSummaryRatings(nfo.ratings) } : {}),
        pinned: Boolean(pinned),
        ext: '',
        sizeBytes: inner.totalSizeBytes,
        mtimeMs: dirMtimeMs,
        bvId: '',
        cid: '',
        avId: '',
        episodeCount: inner.episodeCount,
        extraCount: inner.extraCount,
        seasonCount: inner.seasonCount,
        totalVideoCount: inner.totalVideoCount,
        primaryVideoRelPath: inner.primaryVideoRelPath,
        primaryVideoExt: inner.primaryVideoExt,
        browserPlayable: inner.primaryBrowserPlayable,
        hasSubtitles: inner.hasSubtitles,
        hasDanmaku: inner.hasDanmaku,
        hasBdmv: inner.hasBdmv,
        ...(dirMediaBadges.length > 0 ? { mediaBadges: dirMediaBadges } : {}),
        hasNfo: inner.hasNfo,
        nfoRelPath: inner.nfoRelPath,
        localPosterRelPath: inner.localPosterRelPath,
        localFanartRelPath: inner.localFanartRelPath,
        companions: compLabels,
        hasCover: Boolean(localCover || inner.localPosterRelPath),
        coverHash: localCover ? localCover.coverHash : '',
        coverExt: localCover ? localCover.coverExt : '',
        coverSource: localCover ? 'local-poster' : (inner.localPosterRelPath ? 'local-poster-live' : ''),
        coverWidth: localCover ? localCover.coverWidth : 0,
        coverHeight: localCover ? localCover.coverHeight : 0,
        ...(localCover ? {
          localPosterSize: localCover.localPosterSize,
          localPosterMtimeMs: localCover.localPosterMtimeMs
        } : {}),
        fanartHash: '',
        fanartExt: '',
        sourceSiteUrl: '',
        externalIds: nfo?.externalIds || {},
        manualLocked: false,
        offline: false
      };

      works.push(baseWork);
    };

    const walkTree = (curDir, relSegs, depth, preloaded = null, inExpandedSubtree = false) => {
      const rawEntries = preloaded || readSafeDirEntries(curDir, relSegs);
      if (!rawEntries) return;
      const { entries, labelsByPath, filesByPath } = mergeDirVideoCompanions(rawEntries);
      const curFolderName = relSegs.length > 0 ? stripOrderPrefix(relSegs[relSegs.length - 1]) : '';
      const curFolderLower = curFolderName.toLowerCase();
      const subtreeActive = inExpandedSubtree || Boolean(curFolderLower && expandSubtreeSet.has(curFolderLower));
      const shouldExpandChildDirs = subtreeActive || depth < minShelfDepth || (curFolderLower && expandSet.has(curFolderLower));
      const pinnedPatternStr = curFolderName && pinnedMap[curFolderName];
      const pinnedRe = pinnedPatternStr ? new RegExp(pinnedPatternStr) : null;

      for (const entry of entries) {
        if (entry.isFile) {
          if (depth === 0 && skipRootFiles) continue;
          const folderPath = [...baseFolderPath, ...relSegs];
          emitFileWork(
            entry,
            folderPath,
            labelsByPath.get(entry.fullPath) || [],
            filesByPath.get(entry.fullPath) || [],
            pinnedRe ? pinnedRe.test(entry.rawName) : false
          );
          continue;
        }

        const cleanDirName = stripOrderPrefix(entry.displayName).toLowerCase();
        const isStopped = stopSet.has(entry.rawName.toLowerCase()) || stopSet.has(cleanDirName);

        if (shouldExpandChildDirs && !isStopped) {
          const nextSegs = [...relSegs, entry.displayName];
          const subEntries = readSafeDirEntries(entry.fullPath, nextSegs);
          if (!subEntries) continue;
          if (subEntries.length === 0) {
            if (hasOnlyPlaceholders(entry.fullPath)) continue;
            // 空目录不作为脏卡片展开，仅当非占位夹且非顶层空分类才保留
            if (depth > 0) {
              emitDirWork(entry, [...baseFolderPath, ...relSegs], false);
            }
            continue;
          }
          walkTree(entry.fullPath, nextSegs, depth + 1, subEntries, subtreeActive);
        } else {
          const folderPath = [...baseFolderPath, ...relSegs];
          emitDirWork(entry, folderPath, pinnedRe ? pinnedRe.test(entry.rawName) : false);
        }
      }
    };

    walkTree(absRoot, [], 0, null, false);

    if (stateObj.state === 'failed') {
      works.length = startAt;
    }
  }

  // 离线盘或读取失败盘：从旧缓存安全保留快照并标记 offline: true，重新融合最新外挂元数据与封面
  const partial = activeSources.some(backupNeeded);
  if (partial) {
    if (prevReadError) throw prevReadError;
    if (prevData) {
      const record = prevData.scanCoverage;
      if (record && (record.version === 2 ? record.scope !== scope : record.policy !== policy)) {
        throw new Error('影视工作台规则已变化，未合并旧的离线目录。请连接对应磁盘后刷新。');
      }
      const prevCoverage = checkVideoIndexCoverage(prevData, null);
      if (!['legacy', 'complete', 'partial'].includes(prevCoverage)) {
        throw new Error('影视工作台旧索引的来源或数量不一致，已保留原件。请连接对应磁盘后重新扫描。');
      }
      for (const prevWork of prevData.works || []) {
        const owner = locateVideoSource(activeSources, prevWork);
        if (!backupNeeded(owner)) continue;
        if (prevWork?.isMatureVault || denied(prevWork.diskUid, prevWork.relPath) || isVideoAuxRelPath(prevWork.relPath, cfg)) continue;
        const auxPaths = [prevWork.primaryVideoRelPath, prevWork.nfoRelPath, prevWork.localPosterRelPath, prevWork.localFanartRelPath];
        if (auxPaths.some((p) => p && (denied(prevWork.diskUid, p) || isVideoAuxRelPath(p, cfg)))) continue;
        const retained = { ...prevWork, offline: true };
        works.push(retained);
      }
    }
  }

  // 与 scan.mjs 字节级对齐的同名 workKey 消歧（如双 BV 同标题视频追加 #<sha256_16>）
  const prevById = new Map();
  if (Array.isArray(prevData?.works)) {
    for (const pw of prevData.works) {
      if (pw?.id && pw?.workKey) prevById.set(pw.id, pw.workKey);
    }
  }
  const workKeyGroups = new Map();
  for (const w of works) {
    const priorKey = prevById.get(w.id);
    if (priorKey && priorKey.startsWith(`${w.workKey}#`)) {
      w.workKey = priorKey;
    }
    let grp = workKeyGroups.get(w.workKey);
    if (!grp) {
      grp = [];
      workKeyGroups.set(w.workKey, grp);
    }
    grp.push(w);
  }
  for (const [baseKey, grp] of workKeyGroups.entries()) {
    if (grp.length <= 1) continue;
    for (const w of grp) {
      if (w.offline) continue;
      const winRel = normalizeRelPath(w.relPath) || w.relPath;
      w.workKey = `${baseKey}#${hash(`${w.diskUid}|${winRel}`).slice(0, 16)}`;
    }
  }

  // 在 workKey 最终稳定后统一融合外挂元数据（含离线保留条目）
  for (let i = 0; i < works.length; i++) {
    const isOff = Boolean(works[i].offline);
    works[i] = mergeVideoExternalMetadata(works[i], externalMetaEntries[works[i].workKey]);
    works[i].offline = isOff;
  }

  // 稳定自然排序：分区顺序 -> 置顶优先 -> 组路径自然序 -> 原始名自然序
  const sectionOrder = (sec) => VIDEO_SECTION_BY_ID.get(sec)?.order || 99;
  works.sort((a, b) => {
    const so = sectionOrder(a.section) - sectionOrder(b.section);
    if (so !== 0) return so;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    if (a.groupPath !== b.groupPath) return winNaturalCompare(a.groupPath, b.groupPath);
    return winNaturalCompare(a.rawName || a.title, b.rawName || b.title);
  });

  // 汇总 6 大分区统计与 UP 主/合集分组树
  const sectionStatsMap = new Map(
    VIDEO_SECTION_DEFS.map((def) => [def.id, {
      id: def.id,
      label: def.label,
      aspect: def.aspect,
      order: def.order,
      workCount: 0,
      withCoverCount: 0,
      offlineCount: 0
    }])
  );
  const groupMap = new Map();
  const sectionCounts = {};
  let posterCount = 0;
  let landscapeCount = 0;
  let videoFileWorks = 0;
  let folderWorks = 0;
  let totalVideoFiles = 0;
  let withCoverCount = 0;
  let withNfoCount = 0;
  let withBvCount = 0;
  let withDanmakuCount = 0;
  let offlineCount = 0;

  for (const w of works) {
    if (w.aspect === 'poster') posterCount++;
    else landscapeCount++;
    if (w.entryKind === 'dir') folderWorks++;
    else if (w.mediaKind === 'video') videoFileWorks++;
    totalVideoFiles += Number(w.totalVideoCount || 0);
    if (w.hasCover) withCoverCount++;
    if (w.hasNfo) withNfoCount++;
    if (w.bvId) withBvCount++;
    if (w.hasDanmaku) withDanmakuCount++;
    if (w.offline) offlineCount++;

    sectionCounts[w.section] = (sectionCounts[w.section] || 0) + 1;
    const secStat = sectionStatsMap.get(w.section) || sectionStatsMap.get('other');
    secStat.workCount++;
    if (w.hasCover) secStat.withCoverCount++;
    if (w.offline) secStat.offlineCount++;

    if (w.groupPath) {
      const gKey = `${w.section}|${w.groupPath.toLowerCase()}`;
      let grp = groupMap.get(gKey);
      if (!grp) {
        grp = {
          id: makeVideoGroupId(w.section, w.groupPath),
          section: w.section,
          groupPath: w.groupPath,
          segments: w.groupSegments.slice(),
          collectionSource: w.collectionSource || '',
          uploader: w.uploader || '',
          seriesGroup: w.seriesGroup || '',
          workCount: 0,
          videoCount: 0,
          coverWorkId: ''
        };
        groupMap.set(gKey, grp);
      }
      grp.workCount++;
      if (w.mediaKind === 'video' || w.mediaKind === 'work') grp.videoCount++;
      if (!grp.coverWorkId && w.hasCover) grp.coverWorkId = w.id;
    }
  }

  const sections = Array.from(sectionStatsMap.values())
    .filter((s) => s.id !== 'other' || s.workCount > 0)
    .sort((a, b) => a.order - b.order)
    .map(({ order, ...rest }) => rest);

  const groups = Array.from(groupMap.values()).sort((a, b) => {
    const so = sectionOrder(a.section) - sectionOrder(b.section);
    if (so !== 0) return so;
    return winNaturalCompare(a.groupPath, b.groupPath);
  });

  // 结算 scanCoverage（v2，与 guard.mjs 完全兼容）
  const coverageSources = activeSources.map((s) => ({
    diskUid: s.diskUid,
    root: s.root,
    state: s.state,
    count: 0
  }));
  const indexData = {
    schemaVersion: VIDEOS_INDEX_SCHEMA,
    generatedAtMs: Date.now(),
    scanDurationMs: Date.now() - startedAt,
    stats: {
      totalWorks: works.length,
      posterCount,
      landscapeCount,
      videoFileWorks,
      folderWorks,
      totalVideoFiles,
      withCoverCount,
      withNfoCount,
      withBvCount,
      withDanmakuCount,
      offlineCount,
      sectionCounts
    },
    sections,
    groups,
    works
  };

  if (!countVideoRowsForCoverage(indexData, coverageSources, denied, cfg)) {
    throw new Error('影视工作台条目来源与本次扫描不一致，保留原索引。');
  }
  for (const s of coverageSources) {
    if (s.state === 'complete' && !s.count) s.state = 'empty';
  }
  indexData.scanCoverage = {
    version: 2,
    scope,
    policy,
    sources: coverageSources
  };

  if (readCurrentConfig) {
    const latest = readCurrentConfig();
    if (computeVideoWorkbenchPolicy(latest) !== policy || computeVideoWorkbenchScope(latest) !== scope) {
      throw Object.assign(new Error('扫描期间影视目录规则已变化，已取消发布，请重新刷新。'), { statusCode: 409 });
    }
  }

  if (writeToDisk && portalRoot) {
    const outPath = path.join(portalRoot, 'data', 'videos-index.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, JSON.stringify(indexData));
  }

  lastIndexedWorksCache = works;
  return indexData;
}

// ============================================================================
// 快速索引查询、安全路径校验与作品详情按需展开
// ============================================================================

let lastIndexedWorksCache = [];

export function buildVideosLookup(indexData) {
  const workById = new Map();
  const workByKey = new Map();
  const workByLibraryItemId = new Map();
  const visibleWorkKeys = new Set();

  if (Array.isArray(indexData?.works)) {
    lastIndexedWorksCache = indexData.works;
  }

  for (const w of indexData?.works || []) {
    if (!w?.id) continue;
    workById.set(w.id, w);
    if (w.workKey) {
      workByKey.set(w.workKey, w);
      visibleWorkKeys.add(w.workKey);
    }
    if (w.libraryItemId) {
      workByLibraryItemId.set(w.libraryItemId, w);
    }
  }

  return { workById, workByKey, workByLibraryItemId, visibleWorkKeys };
}

/**
 * 校验子相对路径是否严格归属于目标作品目录（防跨作品目录越权读取/播流）
 */
export function isRelPathWithinWork(candidateRelPath, workRelPath) {
  const cand = normalizeRelPathKey(candidateRelPath);
  const base = normalizeRelPathKey(workRelPath);
  if (!cand || !base) return false;
  return cand === base || cand.startsWith(`${base}\\`);
}

/**
 * 安全解析作品或其内部子文件在实时挂载盘上的绝对路径：
 * - 拒绝路径穿越、NTFS 流、符号链接、隐私黑名单与 matureVault 路径
 */
export function resolveVideoWorkDiskPath(diskUid, relPath, { config = {}, mounts = null } = {}) {
  const denied = workbenchPathFilter(config);
  const cleanRel = normalizeRelPath(relPath);
  if (cleanRel === null || !cleanRel) return null;
  if (denied(diskUid, cleanRel) || isVideoAuxRelPath(cleanRel, config)) return null;

  const mountMap = mounts instanceof Map ? mounts : buildWorkbenchFallbackMountMap(config, mounts);
  const abs = resolveDiskPath(diskUid, cleanRel, mountMap);
  if (!abs) return null;
  if (isPrivacyPath(abs, config.privacy || {})) return null;

  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return null;
    const realAbs = normalizeLocalWinPath(fs.realpathSync.native(abs));
    const rootRaw = mountMap.get(diskUid);
    const realRoot = rootRaw ? normalizeLocalWinPath(fs.realpathSync.native(rootRaw)) : '';
    if (!realAbs || !realRoot || !isPathWithinRoot(realAbs, realRoot)) return null;
    return { absPath: realAbs, stat: st, relPath: toPosixRelPath(cleanRel) };
  } catch {
    return null;
  }
}

/**
 * 按需展开单部作品详情（供 GET /api/videos/detail 调用）：
 * - 在线目录型作品：实时扫描返回按季/子目录分组的分集、特典、BDMV、伴随字幕/弹幕与考据说明；
 * - 在线单文件作品：返回自身 1 条主视频条目及伴随文件；
 * - 离线作品：不报错，返回 offline: true 与摘要统计供前端优雅降级展示。
 */
export async function inspectVideoWorkDetail(work, { config = {}, mounts = null, skipHiddenCheck = false } = {}) {
  if (!work || !work.diskUid || !work.relPath) {
    throw Object.assign(new Error('无效的影视作品记录'), { statusCode: 400 });
  }
  const resolved = resolveVideoWorkDiskPath(work.diskUid, work.relPath, { config, mounts });
  if (!resolved) {
    return {
      offline: true,
      seasons: [],
      mainEpisodes: [],
      extras: [],
      bdmvEntries: [],
      companionNotes: [],
      totalEpisodes: work.episodeCount || 0,
      totalExtras: work.extraCount || 0
    };
  }

  if (work.entryKind === 'file' || resolved.stat.isFile()) {
    const ext = path.extname(work.rawName || work.relPath).toLowerCase();
    const isPlayableMedia = VIDEO_FILE_EXTS.has(ext) || VIDEO_DISC_EXTS.has(ext);
    const parentAbs = path.dirname(resolved.absPath);
    const parentRel = path.posix.dirname(toPosixRelPath(work.relPath));
    const denied = workbenchPathFilter(config);
    let compFiles = [];
    let compLabels = Array.isArray(work.companions) ? work.companions.slice() : [];
    try {
      const siblingDirents = fs.readdirSync(parentAbs, { withFileTypes: true });
      const siblingEntries = [];
      for (const d of siblingDirents) {
        if (!d.isFile() || d.isSymbolicLink()) continue;
        const full = path.win32.join(parentAbs, d.name);
        const sibRel = toPosixRelPath(parentRel && parentRel !== '.' ? `${parentRel}/${d.name}` : d.name);
        if (denied(work.diskUid, sibRel) || isVideoAuxRelPath(sibRel, config)) continue;
        siblingEntries.push({ rawName: d.name, fullPath: full, relPath: sibRel, isFile: true, isDir: false });
      }
      const merged = mergeDirVideoCompanions(siblingEntries);
      compFiles = merged.filesByPath.get(resolved.absPath) || [];
      const liveLabels = merged.labelsByPath.get(resolved.absPath);
      if (liveLabels && liveLabels.length > 0) compLabels = liveLabels;
    } catch {}
    const singleEp = isPlayableMedia ? [{
      id: makeVideoEpisodeId(work.diskUid, work.relPath),
      relPath: work.relPath,
      name: work.title || work.rawName,
      rawName: work.rawName,
      ext,
      seasonLabel: '正片',
      sizeBytes: resolved.stat.size || work.sizeBytes || 0,
      mtimeMs: Math.round(resolved.stat.mtimeMs || work.mtimeMs || 0),
      browserPlayable: VIDEO_BROWSER_PLAYABLE_EXTS.has(ext),
      isExtra: false,
      isDisc: VIDEO_DISC_EXTS.has(ext),
      editionTags: detectEpisodeEditionTags(work.rawName || work.relPath),
      companions: compLabels,
      subtitles: compFiles.filter((f) => f.kind === 'subtitle'),
      danmaku: compFiles.filter((f) => f.kind === 'danmaku')
    }] : [];
    const notes = compFiles.filter((f) => f.kind === 'note');
    return {
      offline: false,
      seasons: singleEp.length ? [{ label: '正片', count: 1, episodes: singleEp }] : [],
      mainEpisodes: singleEp,
      extras: [],
      bdmvEntries: [],
      companionNotes: notes,
      totalEpisodes: singleEp.length,
      totalExtras: 0
    };
  }

  const denied = workbenchPathFilter(config);
  const absRoot = resolved.absPath;
  const blockedAbs = (absTarget) => {
    const subRel = path.win32.relative(absRoot, absTarget);
    if (subRel.startsWith('..') || path.isAbsolute(subRel)) return true;
    const fullRel = [work.relPath, subRel].filter(Boolean).join('/');
    if (denied(work.diskUid, fullRel)) return true;
    return isVideoAuxRelPath(fullRel, config);
  };

  const hiddenSet = skipHiddenCheck
    ? new Set()
    : await collectWindowsHiddenPathsAsync([absRoot], config.privacy || {});

  const detail = scanWorkDirectoryInternal({
    absDir: absRoot,
    workRelPath: work.relPath,
    workRawName: work.rawName,
    diskUid: work.diskUid,
    section: work.section || 'other',
    blocked: blockedAbs,
    hiddenSet,
    mode: 'detail'
  });

  return {
    offline: false,
    seasons: detail.seasons,
    mainEpisodes: detail.mainEpisodes,
    extras: detail.extras,
    bdmvEntries: detail.bdmvEntries,
    companionNotes: detail.companionNotes,
    totalEpisodes: detail.episodeCount,
    totalExtras: detail.extraCount
  };
}

const COVER_SOURCE_LABEL_MAP = Object.freeze({
  'local-poster': '本地原封',
  'local-poster-live': '本地原封',
  local: '本地原封',
  bangumi: 'Bangumi 官封',
  bilibili: 'B 站原封',
  tmdb: 'TMDB 官封',
  themoviedb: 'TMDB 官封',
  imdb: 'IMDb',
  douban: '豆瓣',
  wikipedia: '维基百科',
  wiki: '维基百科',
  ffmpeg: '自动抽帧',
  'ffmpeg-frame': '自动抽帧',
  'manual-frame': '手动抽帧',
  manual: '手动指定',
  upload: '本地上传',
  'manual-upload': '本地上传',
  url: '网页换封',
  'manual-url': '网页换封',
  scraped: '自动刮削'
});

/**
 * 将封面来源代码映射为前端可直接展示的通俗中文标签。
 */
export function formatCoverSourceLabel(coverSource) {
  const raw = String(coverSource || '').replace(/[\x00-\x1f]/g, '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  return COVER_SOURCE_LABEL_MAP[low] || raw.slice(0, 24);
}

const SERIES_BRACKET_RE = /[(\[（【][^)\]）】]{1,40}[)\]）】]/g;
const SERIES_SUFFIX_RE = /\s*(?:第[0-9一二三四五六七八九十百]+[季部期卷话集弹篇]|最终季|最終季|完结篇|完結篇|前篇|后篇|後篇|season\s*\d+|s\d{1,2}(?:e\d{1,3})?|part\s*\d+|cour\s*\d+|vol\.?\s*\d+|剧场版.*|特別篇.*|特别篇.*|番外篇?.*|总集篇.*|ova.*|oad.*|sp\d*.*|movie\s*\d*.*|film\s*\d*.*)$/i;
const SERIES_SUBTITLE_SPLIT_RE = /\s*[:：\-—–·/]\s*/;
const SERIES_TRAILING_NUM_RE = /(?:\s+|(?<=[\u4e00-\u9fff]))(?:\d{1,2}|[ivx]{1,4}|[ⅡⅢⅣⅤ])$/i;
const SERIES_COMPACT_STRIP_RE = /[\s\-—–_·:：,，.。!！?？'"“”‘’《》]+/g;

function extractSeriesBaseKey(rawTitle) {
  let s = String(rawTitle || '').replace(/[《》]/g, '').replace(SERIES_BRACKET_RE, ' ').trim();
  if (!s) return '';
  for (let i = 0; i < 2; i++) {
    const next = s.replace(SERIES_SUFFIX_RE, '').trim();
    if (next === s || next.length < 2) break;
    s = next;
  }
  const splitIdx = s.search(SERIES_SUBTITLE_SPLIT_RE);
  if (splitIdx > 0) {
    const head = s.slice(0, splitIdx).trim();
    if (head.replace(SERIES_COMPACT_STRIP_RE, '').length >= 2) {
      s = head;
    }
  }
  const withoutNum = s.replace(SERIES_TRAILING_NUM_RE, '').trim();
  if (withoutNum.replace(SERIES_COMPACT_STRIP_RE, '').length >= 2) {
    s = withoutNum;
  }
  const compact = s.toLowerCase().replace(SERIES_COMPACT_STRIP_RE, '');
  return compact.length >= 2 ? compact : '';
}

function normGenreLookupKey(g) {
  const raw = String(g || '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  return (VIDEO_GENRE_ZH_MAP[low] || raw).toLowerCase();
}

/**
 * 纯本地 0 联网计算相关影视作品推荐（排除自身，按系列/导演/制作/UP主/题材多维加权）。
 */
export function computeRelatedVideoWorks(targetWork, allWorks, limit = 6) {
  const maxItems = Number.isFinite(Number(limit)) ? Math.max(0, Math.min(24, Math.round(Number(limit)))) : 6;
  if (!targetWork || !Array.isArray(allWorks) || allWorks.length === 0 || maxItems === 0) return [];

  const targetId = String(targetWork.id || '');
  const targetKey = String(targetWork.workKey || '');
  const targetSection = String(targetWork.section || '');
  const targetSeriesGroup = String(targetWork.seriesGroup || '').trim().toLowerCase();
  const targetSeriesKey = extractSeriesBaseKey(targetWork.cleanTitle || targetWork.title || '');
  const targetUploader = String(targetWork.uploader || targetWork.biliOwner || '').trim().toLowerCase();

  const targetDirectors = new Set();
  if (Array.isArray(targetWork.directors)) {
    for (const d of targetWork.directors) {
      const k = String(d || '').trim().toLowerCase();
      if (k) targetDirectors.add(k);
    }
  }
  const targetStudios = new Set();
  if (Array.isArray(targetWork.studios)) {
    for (const st of targetWork.studios) {
      const k = String(st || '').trim().toLowerCase();
      if (k) targetStudios.add(k);
    }
  }
  const targetGenres = new Set();
  if (Array.isArray(targetWork.genres)) {
    for (const g of targetWork.genres) {
      const k = normGenreLookupKey(g);
      if (k) targetGenres.add(k);
    }
  }

  const scored = [];
  for (let i = 0; i < allWorks.length; i++) {
    const w = allWorks[i];
    if (!w || typeof w !== 'object') continue;
    if ((targetId && w.id === targetId) || (targetKey && w.workKey === targetKey)) continue;

    let seriesScore = 0;
    if (targetSeriesGroup && w.section === targetSection && String(w.seriesGroup || '').trim().toLowerCase() === targetSeriesGroup) {
      seriesScore = 60;
    } else if (targetSeriesKey) {
      const candKey = extractSeriesBaseKey(w.cleanTitle || w.title || '');
      if (candKey) {
        if (candKey === targetSeriesKey) {
          seriesScore = 60;
        } else {
          const minLen = Math.min(candKey.length, targetSeriesKey.length);
          if (minLen >= 4 && (candKey.startsWith(targetSeriesKey) || targetSeriesKey.startsWith(candKey))) {
            seriesScore = 52;
          }
        }
      }
    }

    let directorScore = 0;
    if (targetDirectors.size > 0 && Array.isArray(w.directors) && w.directors.length > 0) {
      for (const d of w.directors) {
        if (targetDirectors.has(String(d || '').trim().toLowerCase())) {
          directorScore = Math.min(54, directorScore + 36);
        }
      }
    }

    let studioScore = 0;
    if (targetStudios.size > 0 && Array.isArray(w.studios) && w.studios.length > 0) {
      for (const st of w.studios) {
        if (targetStudios.has(String(st || '').trim().toLowerCase())) {
          studioScore = Math.min(42, studioScore + 28);
        }
      }
    }

    let uploaderScore = 0;
    if (targetUploader) {
      const candUp = String(w.uploader || w.biliOwner || '').trim().toLowerCase();
      if (candUp && candUp === targetUploader) uploaderScore = 34;
    }

    let genreScore = 0;
    if (targetGenres.size > 0 && Array.isArray(w.genres) && w.genres.length > 0) {
      for (const g of w.genres) {
        if (targetGenres.has(normGenreLookupKey(g))) {
          genreScore = Math.min(30, genreScore + 10);
        }
      }
    }

    const coreScore = seriesScore + directorScore + studioScore + uploaderScore + genreScore;
    if (coreScore <= 0) continue;

    const sectionBonus = (targetSection && w.section === targetSection) ? 6 : 0;
    const totalScore = coreScore + sectionBonus;

    let reason = '相似题材';
    let topFactor = genreScore;
    if (studioScore >= topFactor && studioScore > 0) {
      topFactor = studioScore;
      reason = '同制作';
    }
    if (uploaderScore >= topFactor && uploaderScore > 0) {
      topFactor = uploaderScore;
      reason = '同 UP 主';
    }
    if (directorScore >= topFactor && directorScore > 0) {
      topFactor = directorScore;
      reason = '同导演';
    }
    if (seriesScore >= topFactor && seriesScore > 0) {
      reason = '同系列';
    }

    scored.push({ work: w, score: totalScore, reason });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ra = Number(a.work.rating ?? -1);
    const rb = Number(b.work.rating ?? -1);
    if (rb !== ra) return rb - ra;
    const ya = Number(a.work.year || 0);
    const yb = Number(b.work.year || 0);
    if (yb !== ya) return yb - ya;
    return String(a.work.id || '').localeCompare(String(b.work.id || ''));
  });

  return scored.slice(0, maxItems).map(({ work: w, reason }) => ({
    id: w.id || '',
    workKey: w.workKey || '',
    title: w.title || w.rawName || '',
    section: w.section || '',
    sectionLabel: w.sectionLabel || getSectionLabel(w.section || 'other'),
    aspect: w.aspect || getSectionAspect(w.section || 'other'),
    year: Number(w.year || 0),
    rating: w.rating ?? null,
    coverHash: w.coverHash || '',
    coverExt: w.coverExt || '',
    reason
  }));
}

/**
 * 作品详情聚合入口：
 * 1) 调用 mergeVideoExternalMetadata(..., { includeDetail: true }) 融合完整外挂详情（cast/staff/stills/mediaInfo/ratings 等）；
 * 2) 实时展开分集（含 editionTags）、伴随字幕（含 tags）、特典、BDMV 与考据（离线优雅降级）；
 * 3) 输出精炼硬件规格徽章 mediaBadges、中文封面来源标签 coverSourceLabel 与纯本地关联推荐 relatedWorks。
 */
export async function getVideoWorkDetail(work, {
  config = {},
  mounts = null,
  skipHiddenCheck = false,
  portalRoot = '',
  metaEntry = undefined,
  allWorks = null,
  relatedLimit = 6
} = {}) {
  if (!work || !work.diskUid || !work.relPath) {
    throw Object.assign(new Error('无效的影视作品记录'), { statusCode: 400 });
  }

  let resolvedMeta = metaEntry;
  if (resolvedMeta === undefined && portalRoot && work.workKey) {
    try {
      const store = readVideoMetadataStore(portalRoot, config, { allowDamaged: true });
      resolvedMeta = store?.entries?.[work.workKey] || null;
    } catch {
      resolvedMeta = null;
    }
  }

  const mergedWork = mergeVideoExternalMetadata(work, resolvedMeta || null, { includeDetail: true });
  const detail = await inspectVideoWorkDetail(mergedWork, { config, mounts, skipHiddenCheck });

  const hasAssSubtitle =
    Boolean(mergedWork.hasAssSubtitle) ||
    (Array.isArray(mergedWork.mediaBadges) && mergedWork.mediaBadges.includes('外挂 ASS')) ||
    detail.mainEpisodes.some((ep) => Array.isArray(ep.subtitles) && ep.subtitles.some((s) => s.ext === '.ass' || s.ext === '.ssa')) ||
    detail.extras.some((ep) => Array.isArray(ep.subtitles) && ep.subtitles.some((s) => s.ext === '.ass' || s.ext === '.ssa'));

  const mediaBadges = buildMediaBadges(
    mergedWork.mediaInfo || null,
    { ...mergedWork, hasAssSubtitle, mainEpisodes: detail.mainEpisodes },
    { maxBadges: 7 }
  );
  if (mediaBadges.length > 0) mergedWork.mediaBadges = mediaBadges;
  else delete mergedWork.mediaBadges;

  const coverSourceLabel = formatCoverSourceLabel(mergedWork.coverSource);
  mergedWork.coverSourceLabel = coverSourceLabel;

  const worksPool = Array.isArray(allWorks) ? allWorks : lastIndexedWorksCache;
  const relatedWorks = computeRelatedVideoWorks(mergedWork, worksPool, relatedLimit);

  return {
    ...detail,
    work: mergedWork,
    mediaBadges,
    coverSourceLabel,
    relatedWorks
  };
}

// ============================================================================
// 影视个人观看进度与标注视图（与 SQLite user_marks 表 100% 对齐）
// ============================================================================

function normalizeVideoRating5(rating) {
  if (rating === undefined || rating === null || rating === '') return null;
  const n = Number(rating);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  return r >= 1 && r <= 5 ? r : null;
}

export function extractVideoMarkView(rawMark) {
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
      openCount: 0,
      lastOpenedAtMs: null,
      updatedAtMs: 0
    };
  }
  const pos = rawMark.lastPosition && typeof rawMark.lastPosition === 'object' ? rawMark.lastPosition : {};
  const tags = normalizeGalleryTags(pos.tags || pos.galleryTags);
  const status = VALID_MARK_STATUSES.has(String(rawMark.status || '').toLowerCase())
    ? String(rawMark.status).toLowerCase()
    : 'unwatched';

  const hasVideoProgress = Boolean(
    pos.episodeId ||
    pos.episodeRel ||
    (Number.isFinite(Number(pos.currentTimeSec)) && Number(pos.currentTimeSec) > 0)
  );
  const videoPosition = hasVideoProgress
    ? {
        ...(pos.episodeId ? { episodeId: String(pos.episodeId).slice(0, 64) } : {}),
        ...(pos.episodeRel ? { episodeRel: String(pos.episodeRel).slice(0, 400) } : {}),
        ...(pos.episodeLabel ? { episodeLabel: String(pos.episodeLabel).slice(0, 200) } : {}),
        ...(Number.isFinite(Number(pos.currentTimeSec)) && Number(pos.currentTimeSec) >= 0
          ? { currentTimeSec: Math.round(Number(pos.currentTimeSec) * 10) / 10 }
          : {}),
        ...(Number.isFinite(Number(pos.durationSec)) && Number(pos.durationSec) > 0
          ? { durationSec: Math.round(Number(pos.durationSec) * 10) / 10 }
          : {})
      }
    : null;

  return {
    status,
    starred: Boolean(rawMark.starred),
    rating: normalizeVideoRating5(rawMark.rating),
    note: typeof rawMark.note === 'string' ? rawMark.note : '',
    tags,
    lastTargetRel: typeof rawMark.lastTargetRel === 'string' && rawMark.lastTargetRel ? rawMark.lastTargetRel : null,
    lastTargetLabel: typeof rawMark.lastTargetLabel === 'string' && rawMark.lastTargetLabel ? rawMark.lastTargetLabel : null,
    lastPosition: videoPosition,
    openCount: Math.max(0, Number(rawMark.openCount) || 0),
    lastOpenedAtMs: Number(rawMark.lastOpenedAtMs) || null,
    updatedAtMs: Number(rawMark.updatedAtMs) || 0
  };
}

export function isEffectiveVideoMark(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(
    (view.status && view.status !== 'unwatched') ||
    view.starred ||
    normalizeVideoRating5(view.rating) != null ||
    (view.note && String(view.note).trim()) ||
    (Array.isArray(view.tags) && view.tags.length > 0) ||
    view.lastTargetRel ||
    view.lastPosition ||
    (view.openCount && view.openCount > 0)
  );
}

// ============================================================================
// 独立 CLI 入口（支持 node scripts/videos.mjs [--force] [--no-write] [--json]）
// ============================================================================

async function main() {
  const args = new Set(process.argv.slice(2));
  const forceReprobe = args.has('--force');
  const writeToDisk = !args.has('--no-write');
  const jsonOutput = args.has('--json');

  const configPath = path.join(DEFAULT_PORTAL_ROOT, 'config.json');
  if (!fs.existsSync(configPath)) {
    console.error(`[错误] 未找到配置文件：${configPath}`);
    process.exitCode = 1;
    return;
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));

  // 实时发现已挂载硬盘以抵抗盘符漂移
  let mounts = new Map();
  try {
    const discovered = discoverDrives({
      paired: Boolean(config.libraryId),
      configDrives: config.drives || [],
      autoIssueIdentity: false
    });
    if (discovered?.mountMap instanceof Map) {
      mounts = discovered.mountMap;
    }
  } catch {
    // 若盘发现异常，按已存在盘符回退仅探测在线驱动器
    for (const d of config.drives || []) {
      if (d?.diskUid && d.root && fs.existsSync(d.root)) {
        mounts.set(d.diskUid, d.root);
      }
    }
  }

  const indexData = await scanVideosIndex({
    config,
    portalRoot: DEFAULT_PORTAL_ROOT,
    mounts,
    forceReprobe,
    writeToDisk
  });

  if (jsonOutput) {
    console.log(JSON.stringify({
      schemaVersion: indexData.schemaVersion,
      scanDurationMs: indexData.scanDurationMs,
      stats: indexData.stats,
      sections: indexData.sections,
      groupCount: indexData.groups.length,
      scanCoverage: indexData.scanCoverage
    }, null, 2));
    return;
  }

  console.log(`=== 影视工作台索引扫描完成（耗时 ${indexData.scanDurationMs} ms）===`);
  console.log(`总条目：${indexData.stats.totalWorks}（竖版海报 ${indexData.stats.posterCount}｜横版封面 ${indexData.stats.landscapeCount}）`);
  console.log(`已有封面：${indexData.stats.withCoverCount}｜已解析 NFO：${indexData.stats.withNfoCount}｜已提取 BV 号：${indexData.stats.withBvCount}｜含弹幕：${indexData.stats.withDanmakuCount}`);
  for (const s of indexData.sections) {
    console.log(`  - [${s.aspect}] ${s.label} (${s.id}): ${s.workCount} 项（已有封面 ${s.withCoverCount}，离线 ${s.offlineCount}）`);
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  main().catch((err) => {
    console.error('[影视扫描失败]', err?.message || err);
    process.exitCode = 1;
  });
}
