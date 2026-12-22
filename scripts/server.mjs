#!/usr/bin/env node
/**
 * 个人图书馆本地直开轻服务（零第三方 npm 依赖）
 * - 严格仅监听 127.0.0.1 本机回环
 * - 提供 /api/open：仅允许打开 library-index.json 白名单中已索引的真实路径
 * - 提供 /api/rescan：带互斥锁触发 scan.mjs + build-portal.mjs 全量刷新
 * - 端口已被同服务占用时自动复用并直接拉起浏览器
 */

import http from 'node:http';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import {APP_VERSION,computeServerCodeFingerprint,newRefreshStages,workbenchStage,finishRefresh,checkWorkbenchCoverage,currentWorkbenchIndex,workbenchPathFilter,filterPublicCatalog,hash,policyKey,indexPolicyMatches,configSyncHash,verifyMount,safeDirectory,safeThumb,lockHomes,tieLibrary,inspectProgramDifferenceDetailed} from './guard.mjs';
import {buildHtml,compressJsonPayload} from './build-portal.mjs';
import {readJson,findPolicyOutdatedDisks,publishAsync,publishAsyncDetailed} from './projection.mjs';
import {pipeline} from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isAllowedHost,
  isLoopbackHttpOrigin,
  isAllowedOrigin,
  isAuthorizedApiRequest,
  getOrCreateLocalToken,
  isExecutableFile,
  isSafeThumbForCleanup,
  normalizeLocalWinPath,
  isPathWithinRoot,
  isPrivacyPath,
  resolveDesktopIniDisplayName,
  groupCompanionFiles,
  DEFAULT_COMPANION_RULES,
  winNaturalCompare,
  writeFileAtomic,
  decodeTextBufferSmart,
  cleanupStalePublicationArtifacts
} from './lib-utils.mjs';
import {
  DEFAULT_MAX_PAGE_BYTES,
  IMAGE_MIME_MAP,
  MANGA_IMAGE_EXTS,
  listZipImagePages,
  readZipEntryBuffer,
  readZipPageBuffer,
  sanitizeZipEntryName
} from './zip-reader.mjs';
import { openLibraryDb, VALID_MARK_STATUSES, isEffectiveUserMark } from './db.mjs';
import {
  normalizeMatureVaultConfig,
  isMatureVaultRelPath,
  isMatureVaultPath,
  findMatchingHiddenAllowedRoot,
  createVaultSessionManager,
  getVaultCatalog as getVaultCatalogRuntime
} from './vault.mjs';
import {
  discoverDrives,
  probeWindowsDrives,
  createNewDiskIdentity,
  writeDiskIdentity,
  buildAdoptedDiskPreset,
  normalizeMountRoot,
  normalizeRelPath,
  resolveDiskPath
} from './disk-id.mjs';
import { findPrimaryPortalDir, overwriteProgramRuntimeFiles, syncIfPrimaryOnline, syncIfPrimaryOnlineAsync } from './sync-home.mjs';
import {
  GALLERY_INDEX_SCHEMA,
  GALLERY_MIME_MAP,
  GALLERY_VIDEO_MIME_MAP,
  GALLERY_WE_WEB_MIME_MAP,
  GALLERY_COVER_MIME_MAP,
  GALLERY_CATEGORY_LABELS,
  GALLERY_BROWSER_DIRECT_EXTS,
  GalleryThumbDaemon,
  buildGalleryLookup,
  extractGalleryMarkView,
  filterGalleryIndexForLockedView,
  isEffectiveGalleryMark,
  isGalleryAssetWorkKey,
  isMatureGalleryPath,
  normalizeGalleryTags,
  resolveGalleryDiskPath,
  summarizeWallpapers,
  scanGalleryIndex,
  readArtistCollectionPages,
  parseArtistPageWorkKey,
  lookupArtistCollectionByKey,
  resolveGalleryMetaStoragePaths,
  readGalleryMetadataStore,
  loadGalleryMetadata,
  updateGalleryMetadataEntry,
  mergeGalleryExternalMetadata,
  readGalleryCoverFile,
  extractArtistCollectionCoverToFile,
  normalizeGalleryMetadataEntry
} from './gallery.mjs';
import {
  WE_SCENE_PREVIEW_DIR_REL,
  WE_LIVE_PREVIEW_WINDOW_TITLE,
  buildWeScenePreviewRelPath,
  isSafeWeScenePreviewRelPath,
  resolveWallpaperEngineExe,
  ensureAsciiWallpaperProjectPath,
  openWallpaperPreviewWindow,
  closeWallpaperPreviewWindow,
  captureWallpaperPreview,
  isWeCaptureBusy
} from './we-capture.mjs';
import {
  PHOTOS_INDEX_SCHEMA,
  PHOTO_BROWSER_DIRECT_EXTS,
  PHOTO_MIME_MAP,
  buildPhotoAlbumCoverWorkKey,
  buildPhotosLookup,
  extractEmbeddedJpegFromRaw,
  generatePhotoVideoThumb,
  isPhotoAlbumCoverWorkKey,
  isPhotoAssetWorkKey,
  resolveFfmpegExe,
  scanPhotosIndex
} from './photos.mjs';
import {
  MUSIC_INDEX_SCHEMA,
  MUSIC_MIME_MAP,
  buildMusicLookup,
  extractMusicMarkView,
  isEffectiveMusicMark,
  isMusicTrackWorkKey,
  normalizeMusicTags,
  resolveMusicCoverCacheFile,
  resolveMusicLyrics,
  scanMusicIndex
} from './music.mjs';
import {
  BOOKS_INDEX_SCHEMA,
  EPUB_ASSET_MIME_MAP,
  FONT_EXTS,
  FONT_MIME_MAP,
  MAX_BOOK_COVER_UPLOAD_BYTES,
  VALID_BOOK_ENCODINGS,
  buildBookWorkKey,
  buildBooksLookup,
  buildMatureBooksCatalog,
  extractBookMarkView,
  hasValidBookChapterTotal,
  extractEpubCoverBuffer,
  getLiteratureConfig,
  getOrBuildTxtToc,
  isBookWorkKey,
  isEffectiveBookMark,
  normalizeBookGenres,
  normalizeBookmarksList,
  parseEpubPackage,
  readBookMetadataStore,
  readEpubChapterContent,
  readTxtChapterContent,
  resolveBookCoverCacheFile,
  resolveBookMetaStoragePaths,
  sanitizeEpubCss,
  sanitizeEpubSvgAsset,
  saveBookCoverToCache,
  scanBooksIndex,
  searchEpubBook,
  searchTxtBookStream,
  writeBookMetadataEntry
} from './books.mjs';
import {
  VIDEOS_INDEX_SCHEMA,
  VIDEO_FILE_EXTS,
  VIDEO_DISC_EXTS,
  VIDEO_MIME_MAP,
  VIDEO_SUBTITLE_EXTS,
  VIDEO_DANMAKU_EXTS,
  VIDEO_COVER_IMAGE_EXTS,
  VIDEO_COVER_MIME_MAP,
  MAX_VIDEO_COVER_UPLOAD_BYTES,
  MAX_VIDEO_AVATAR_UPLOAD_BYTES,
  isVideoWorkKey,
  buildVideosLookup,
  scanVideosIndex,
  inspectVideoWorkDetail,
  getVideoWorkDetail,
  resolveVideoMetaStoragePaths,
  readVideoMetadataStore,
  writeVideoMetadataEntry,
  mergeVideoExternalMetadata,
  detectVideoCoverFormat,
  saveVideoCoverToCache,
  resolveSafeVideoCoverFile,
  resolveSafeVideoAvatarFile,
  resolveVideoWorkDiskPath,
  isRelPathWithinWork,
  resolveFfmpegExe as resolveVideoFfmpegExe,
  extractVideoFrameCover,
  extractVideoMarkView,
  isEffectiveVideoMark,
  normalizeVideoGenres,
  normalizeVideoStringList
} from './videos.mjs';
import {
  buildPortableBrowserArgs,
  expandPlayerCandidatePaths,
  resolvePortableBrowsers,
  resolvePortableRuntimeFile
} from './runtime-paths.mjs';
export { ensureAsciiWallpaperProjectPath };

export function isPrivateOrLoopbackIp(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  if (raw === 'localhost' || raw.endsWith('.localhost')) return true;
  if (raw.startsWith('::ffff:')) {
    return isPrivateOrLoopbackIp(raw.slice(7));
  }
  const ipVer = net.isIP(raw);
  if (ipVer === 4) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ipVer === 6) {
    if (raw === '::' || raw === '::1') return true;
    if (/^(fc|fd|fe[89ab])[0-9a-f]/i.test(raw)) return true;
    return false;
  }
  return true;
}

async function assertPublicHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw Object.assign(new Error('无效的图片链接格式'), { statusCode: 400 });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error('仅允许 http/https 图片链接'), { statusCode: 400 });
  }
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw Object.assign(new Error('禁止访问本机或内网地址'), { statusCode: 403 });
  }
  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) {
      throw Object.assign(new Error('禁止访问私网或回环 IP 地址'), { statusCode: 403 });
    }
    return u;
  }
  let addrs = [];
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw Object.assign(new Error('无法解析图片链接域名'), { statusCode: 400 });
  }
  if (!addrs.length || addrs.some((a) => isPrivateOrLoopbackIp(a.address))) {
    throw Object.assign(new Error('目标域名解析到私网或回环地址，已拦截'), { statusCode: 403 });
  }
  return u;
}

async function fetchSafeRemoteImageBuffer(rawUrl, maxBytes = MAX_BOOK_COVER_UPLOAD_BYTES) {
  let currentUrl = String(rawUrl || '').trim();
  for (let hop = 0; hop < 3; hop++) {
    const parsed = await assertPublicHttpUrl(currentUrl);
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8'
      }
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw Object.assign(new Error('图片链接重定向无效'), { statusCode: 400 });
      currentUrl = new URL(loc, parsed).toString();
      continue;
    }
    if (!res.ok) {
      throw Object.assign(new Error(`远程图片下载失败（HTTP ${res.status}）`), { statusCode: 400 });
    }
    const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > maxBytes) {
      throw Object.assign(new Error(`远程图片超过 ${maxMb} MB 体积上限`), { statusCode: 413 });
    }
    const reader = res.body?.getReader();
    if (!reader) throw Object.assign(new Error('无法读取远程图片流'), { statusCode: 400 });
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw Object.assign(new Error(`远程图片超过 ${maxMb} MB 体积上限`), { statusCode: 413 });
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }
  throw Object.assign(new Error('图片链接重定向次数过多'), { statusCode: 400 });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORTAL_ROOT = path.resolve(__dirname, '..');

const CONFIG_PATH = path.join(PORTAL_ROOT, 'config.json');
const INDEX_PATH = path.join(PORTAL_ROOT, 'data', 'library-index.json');
const OPEN_LOG_PATH = path.join(PORTAL_ROOT, 'data', 'open-debug.log');
const HTML_PATH = path.join(PORTAL_ROOT, '3.个人图书馆（纯离线备用版）.html');
const SCAN_SCRIPT = path.join(__dirname, 'scan.mjs');
const BUILD_SCRIPT = path.join(__dirname, 'build-portal.mjs');
const HELPER_PS1 = path.join(__dirname, 'win-helper.ps1');

const VALID_DISK_PRESETS = Object.freeze([
  {
    id: 'media-overflow',
    title: '影视扩展盘',
    desc: '根目录平铺电影 / 电视剧 / 动漫 / 收藏的视频（与当前 G 盘结构一致）'
  },
  {
    id: 'comprehensive',
    title: '综合馆藏扩展盘',
    desc: '根目录按 1.游戏 / 2.影视 / 3.音乐 / 4.文学 / 5.漫画 等全门类组织（与主盘结构一致）'
  },
  {
    id: 'manga-overflow',
    title: '漫画扩展专盘',
    desc: '根目录直接存放漫画作品文件夹，自动提取封面、卷数与维基介绍'
  }
]);
const VALID_DISK_PRESET_SET = new Set(VALID_DISK_PRESETS.map((p) => p.id));

export const AUDIO_MIME_MAP = Object.freeze({
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.m4a': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.ape': 'audio/x-ape',
  '.dsf': 'audio/x-dsf',
  '.dff': 'audio/x-dff',
  '.wma': 'audio/x-ms-wma'
});
export const AUDIO_EXTS = new Set(Object.keys(AUDIO_MIME_MAP));
export const VIDEO_EXTS = new Set([
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.ts', '.m4v', '.wmv', '.rmvb', '.mpg', '.mpeg'
]);
export const TEXT_READ_EXTS = new Set([
  '.txt', '.md', '.nfo', '.lrc', '.srt', '.vtt', '.ass', '.log'
]);
export const MANGA_ZIP_EXTS = new Set(['.zip', '.cbz']);
export const MANGA_EXTERNAL_ARCHIVE_EXTS = new Set(['.7z', '.rar', '.cbr', '.cb7']);

const DEFAULT_TEXT_MAX_BYTES = 512 * 1024;
const MAX_DANMAKU_XML_BYTES = 128 * 1024 * 1024;
const VALID_PLAYER_SLOTS = new Set(['video', 'audio', 'manga']);
const DEFAULT_PLAYERS_CONFIG = Object.freeze({
  video: { label: 'mpv.net', candidates: [] },
  audio: { label: 'foobar2000', candidates: [] },
  manga: { label: 'NeeView', candidates: [] }
});

const PLACEHOLDER_VALUE_RE = /^(?:REPLACE_WITH_|YOUR_|EXAMPLE_|CHANGE_ME|XXXX-?XXXX|0000-?0000)/i;

export function loadStartupConfig(configPath = CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    return { exists: false, config: {}, parseError: null };
  }
  try {
    const parsed = readJson(configPath);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, config: {}, parseError: new Error('顶层必须为 JSON 对象') };
    }
    return { exists: true, config: parsed, parseError: null };
  } catch (err) {
    return { exists: true, config: {}, parseError: err };
  }
}

export function inspectStartupConfig(portalRoot = PORTAL_ROOT) {
  const absRoot = path.resolve(portalRoot);
  const cfgPath = path.join(absRoot, 'config.json');
  const examplePath = path.join(absRoot, 'config.example.json');
  const dbFile = path.join(absRoot, 'data', 'library.db');
  const loaded = loadStartupConfig(cfgPath);

  if (!loaded.exists) {
    const hasExample = fs.existsSync(examplePath);
    const guideLines = [
      `[首次启动引导] 未找到配置文件：${cfgPath}`,
      hasExample
        ? `  1) 请先复制示例配置：copy "${examplePath}" "${cfgPath}"`
        : '  1) 请先在门户根目录创建 config.json 配置文件。',
      '  2) 编辑 config.json：将 drives 中的盘符修改为你的馆藏盘（若需防盘符漂移并开启双机配对，可补充 volumeSerial 与 libraryId；卷序列号可在命令行运行 vol D: 查看）。',
      '  3) 也可先直接保留 config.example.json 中的默认空库/未配对配置（libraryId 为空）启动体验，稍后再补充馆藏目录。',
      '  4) 完成后重新运行：node scripts/server.mjs --open'
    ];
    return { ok: false, code: 'CONFIG_MISSING', message: guideLines.join('\n'), config: {} };
  }

  if (loaded.parseError) {
    return {
      ok: false,
      code: 'CONFIG_INVALID_JSON',
      message: `[配置错误] config.json JSON 格式无法解析（${loaded.parseError.message || loaded.parseError}），请修复后重试。`,
      config: {}
    };
  }

  const cfg = loaded.config;
  const drives = Array.isArray(cfg.drives) ? cfg.drives : [];
  const rawLibraryId = typeof cfg.libraryId === 'string' ? cfg.libraryId.trim() : '';

  if (rawLibraryId && PLACEHOLDER_VALUE_RE.test(rawLibraryId)) {
    return {
      ok: false,
      code: 'CONFIG_PLACEHOLDER',
      message: '[启动引导] 检测到 config.json 中的 libraryId 仍为示例占位值。请替换为唯一 UUID（可用 node -e "console.log(crypto.randomUUID())" 生成），或设为空字符串 "" 以单机空库模式试用。',
      config: cfg
    };
  }

  for (const d of drives) {
    const serial = String(d?.volumeSerial || '').trim();
    if (serial && PLACEHOLDER_VALUE_RE.test(serial)) {
      return {
        ok: false,
        code: 'CONFIG_PLACEHOLDER',
        message: `[启动引导] 检测到硬盘 ${d?.diskUid || d?.id || '?'} 的 volumeSerial 仍为示例占位值（${serial}）。请替换为真实卷序列号（命令行运行 vol D: 查看），或在单机试用时留空 ""。`,
        config: cfg
      };
    }
  }

  let dbLibraryId = '';
  if (fs.existsSync(dbFile)) {
    try {
      const db = openLibraryDb(dbFile, { readonly: true });
      try {
        dbLibraryId = String(db.getMeta('library_id') || '').trim();
      } finally {
        db.close();
      }
    } catch {
      // 读库异常交由后续流程显式暴露，不放宽配对门禁
    }
  }

  const requiresPairing = Boolean(rawLibraryId || dbLibraryId);
  if (requiresPairing) {
    if (!rawLibraryId || !drives.length || drives.some((d) => !d?.diskUid || !String(d?.volumeSerial || '').trim())) {
      return {
        ok: false,
        code: 'PAIRING_CONFIG_MISSING',
        message: '缺少配对配置，请核对本机备份',
        config: cfg
      };
    }
    return { ok: true, mode: 'paired', config: cfg, notice: '' };
  }

  const notice = drives.length === 0
    ? '[单机空库模式] 当前 config.json 尚未配置馆藏盘（drives 为空），将以空库模式启动门户；配置硬盘目录后点击「刷新索引」即可导入馆藏。'
    : '[单机未配对模式] 当前 config.json 未设置 libraryId，将以单机模式启动（如需多机同步与防换盘保护，请在 config.json 中补充 libraryId 与 volumeSerial）。';
  return { ok: true, mode: 'standalone', config: cfg, notice };
}

const config = loadStartupConfig(CONFIG_PATH).config;
const HOST='127.0.0.1';
const PORT = Number(config.server?.port || 18420);
const AUTO_OPEN = process.argv.includes('--open');
const AUTO_EXIT = process.argv.includes('--auto-exit');
const WAIT_TAKEOVER = process.argv.includes('--wait-takeover');
const UPGRADE_RUNNING_ONLY = process.argv.includes('--upgrade-running');
const PORTABLE_HOME_MODE = process.argv.includes('--portable-home');
const PORTABLE_BROWSER_FLAG = process.argv.includes('--portable-browser');
const BACKUP_BROWSER_FLAG = process.argv.includes('--backup-browser');
const SYSTEM_BROWSER_FLAG = process.argv.includes('--system-browser');
const IDLE_EXIT_MS = 4500;
const INITIAL_GRACE_MS = 45000;
const DEFAULT_SYNC_DEBOUNCE_MS = 1500;
const DEFAULT_IDLE_PUBLISH_DEBOUNCE_MS = 45000;
const DEFAULT_CODE_FINGERPRINT_CACHE_MS = 2000;
const UPGRADE_PORT_WAIT_MS = 10000;

let itemWhitelist = new Map();
let allowedDirRoots = [];
let allowedFilePaths = new Set();
let dirItemsByPathDesc = [];
let lastGeneratedAtLocal = '';
let lastOfflineDriveIds = [];
let lastRetainedOfflineCount = 0;
let lastDrivesSnapshot = [];
let localToken = getOrCreateLocalToken(PORTAL_ROOT);
let shuttingDown=false,flushBeforeExit=async()=>{};
const playerDigests=new Map();
let isRescanning = false;
let activeSessions = 0;
let everHadSession = false;
let shutdownTimer = null;

const PRIVACY_CONFIG = config.privacy || {};
const PLACEHOLDER_SET = new Set(
  (PRIVACY_CONFIG.ignorePlaceholderNames || []).map((s) => String(s).toLowerCase())
);
const SKIP_HIDDEN = PRIVACY_CONFIG.skipHidden !== false;
const SKIP_SYSTEM = PRIVACY_CONFIG.skipSystem !== false;
const COMPANIONS_ENABLED = config.companions?.enabled !== false;
const COMPANION_RULES = Array.isArray(config.companions?.rules) && config.companions.rules.length > 0
  ? config.companions.rules
  : DEFAULT_COMPANION_RULES;

function cancelScheduledShutdown() {
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }
}

function scheduleAutoShutdown(delayMs) {
  if (!AUTO_EXIT) return;
  cancelScheduledShutdown();
  shutdownTimer = setTimeout(async () => {
    if(shuttingDown||activeSessions>0||isRescanning)return;
    shuttingDown=true;
    try{await flushBeforeExit()}catch(e){console.warn('本地数据已保存，备份待重试',e.message)}
    shuttingDown=false;
    if(activeSessions>0||isRescanning)return;
    if (revealProc) {
      try { revealProc.kill(); } catch {}
    }
    process.exit(0);
  }, delayMs);
}

function sanitizeStageError(err, fallback = '读写或校验失败') {
  const raw = String(err?.message || err || '').replace(/[\r\n]+/g, ' ').trim();
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/[A-Za-z]:\\(?:[^\\/:*?"<>|\s]+\\)+([^\\/:*?"<>|\s]+)/g, '…\\$1')
    .replace(/\\\\[^\\/\s]+\\[^\\/\s]+(?:\\[^\\/:*?"<>|\s]+)*/g, '…');
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

function sweepLegacyPublicationArtifacts(root) {
  if (!root) return false;
  cleanupStalePublicationArtifacts(root);
  const marker = path.join(root, 'data', '.publication-pending.json');
  let hadPending = false;
  try {
    const st = fs.lstatSync(marker);
    if (!st.isSymbolicLink() && st.isFile()) {
      hadPending = true;
      fs.unlinkSync(marker);
    }
  } catch {}
  return hadPending;
}

function readIndexWhitelistSnapshot(portalRoot, {
  configDrives = [],
  knownDisks = [],
  mountedDrives = null,
  enableLiveMountProbe = true
} = {}) {
  const token = getOrCreateLocalToken(portalRoot);
  const indexPath = path.join(portalRoot, 'data', 'library-index.json');
  const nextMap = new Map();
  const nextDirSet = new Set();
  const nextFileSet = new Set();
  const dirEntries = [];
  let generatedAtLocal = '';
  let offlineDriveIds = [];
  let retainedOfflineCount = 0;
  let drivesSnapshot = [];
  let liveDisks = [];

  let snapshotError = '';
  let sourceConfig = null;
  try {
    const cfgPath = path.join(portalRoot, 'config.json');
    if (fs.existsSync(cfgPath)) sourceConfig = readJson(cfgPath);
  } catch (err) {
    snapshotError = err?.message || String(err);
  }

  let parsedIdx = null;
  let idxReadError = '';
  const hasIndexFile = fs.existsSync(indexPath);
  if (hasIndexFile) {
    try {
      parsedIdx = JSON.parse(fs.readFileSync(indexPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!sourceConfig) sourceConfig = readJson(path.join(portalRoot, 'config.json'));
      drivesSnapshot = Array.isArray(parsedIdx?.drives) ? parsedIdx.drives : [];
    } catch (err) {
      idxReadError = err?.message || String(err);
    }
  }

  // 将在线盘探测与 library-index.json 存在性/策略匹配解耦，避免缺主索引或刚改隐私规则时四工作台单刷假离线
  const rawItemsPre = Array.isArray(parsedIdx?.items) ? parsedIdx.items : [];
  const hasV2DiskUid = rawItemsPre.some((it) => it && typeof it.diskUid === 'string' && it.diskUid.trim());
  const hasKnownDiskUid =
    (Array.isArray(configDrives) && configDrives.some((d) => d && typeof d.diskUid === 'string' && d.diskUid.trim())) ||
    (Array.isArray(knownDisks) && knownDisks.some((d) => d && typeof d.diskUid === 'string' && d.diskUid.trim()));
  let liveMountMap = null;
  if (
    enableLiveMountProbe &&
    (hasV2DiskUid || sourceConfig?.libraryId || Array.isArray(mountedDrives) || hasKnownDiskUid)
  ) {
    try {
      const snapshotKnown = drivesSnapshot.filter((d) => d && d.diskUid).map((d) => ({
        diskUid: d.diskUid,
        displayCode: d.id || '',
        label: d.label || '',
        role: d.role || 'media-overflow',
        lastMountRoot: d.root || '',
        volumeLabel: d.volumeLabel || '',
        volumeSerial: d.volumeSerial || '',
        driveFormat: d.driveFormat || '',
        totalBytes: Number(d.totalBytes || 0),
        freeBytes: Number(d.freeBytes || 0),
        usedBytes: Number(d.usedBytes || 0)
      }));
      const discovery = discoverDrives({
        paired: Boolean(sourceConfig?.libraryId),
        configDrives,
        knownDisks: [...snapshotKnown, ...knownDisks],
        mountedDrives,
        autoIssueIdentity: false
      });
      liveMountMap = discovery.mountMap;
      liveDisks = discovery.disks || [];
    } catch {
      liveMountMap = new Map();
    }
  }
  if (liveMountMap) {
    offlineDriveIds = liveDisks.filter((d) => !d.isOnline).map((d) => d.displayCode || d.legacyDriveId || d.diskUid);
  }

  if (hasIndexFile) {
    try {
      if (idxReadError) throw new Error(idxReadError);
      const idx = parsedIdx;
      if (!sourceConfig) sourceConfig = readJson(path.join(portalRoot, 'config.json'));
      if (sourceConfig.libraryId && !indexPolicyMatches(idx.policy, sourceConfig)) throw Error('目录缺少当前策略验证');
      generatedAtLocal = idx.generatedAtLocal || '';
      filterPublicCatalog(idx, sourceConfig);
      const rawItems = idx.items;

      if (!liveMountMap) {
        offlineDriveIds = Array.isArray(idx.summary?.offlineDriveIds)
          ? idx.summary.offlineDriveIds
          : drivesSnapshot.filter((d) => !d.ready).map((d) => d.id);
      }
      let computedOfflineItems = 0;

      for (const it of rawItems) {
        if (!it || !it.id || (!it.path && !it.diskUid)) continue;
        const uid = typeof it.diskUid === 'string' ? it.diskUid.trim() : '';
        let effectivePath = it.path || '';
        let isOffline = Boolean(it.offlineSnapshot);

        if (uid && liveMountMap) {
          if (liveMountMap.has(uid)) {
            const remapped=it.relPath?resolveDiskPath(uid,it.relPath,liveMountMap):null;
            if (remapped) {
              effectivePath = remapped;
              isOffline = false;
            } else {
              isOffline = true;
            }
          } else {
            isOffline = true;
          }
        }

        if (isOffline) computedOfflineItems++;
        const norm = normalizeLocalWinPath(effectivePath);
        const entry = {
          id: it.id,
          workKey: it.workKey || '',
          diskUid: uid,
          relPath: it.relPath || '',
          categoryId: it.categoryId || '',
          subCategory: it.subCategory || '',
          folderPath: Array.isArray(it.folderPath) ? it.folderPath : [],
          path: effectivePath,
          normPath: norm || '',
          type: it.type,
          name: it.name,
        thumbnail:it.meta?.thumbRelPath||'',
          offline: isOffline
        };
        nextMap.set(it.id, entry);
        // 严格仅将当前在线且身份核验通过的馆藏路径纳入可访问白名单，阻断陌生 U 盘顶替离线盘符越界访问
        if (norm && !isOffline) {
          if (it.type === 'dir') {
            nextDirSet.add(norm);
            dirEntries.push(entry);
          } else {
            nextFileSet.add(norm.toLowerCase());
          }
        }
      }

      retainedOfflineCount = liveMountMap
        ? computedOfflineItems
        : Number(idx.summary?.retainedOfflineItemCount ?? computedOfflineItems);
    } catch (err) {
      snapshotError = err?.message || String(err);
      console.error('[警告] 读取索引白名单失败：', snapshotError);
    }
  } else if (sourceConfig?.libraryId && !snapshotError) {
    snapshotError = '缺少目录索引文件（library-index.json），请先刷新目录';
  }

  return {
    localToken: token,
    itemWhitelist: nextMap,
    // 按路径长度降序排列，便于优先命中最近白名单父目录
    allowedDirRoots: Array.from(nextDirSet).sort((a, b) => b.length - a.length),
    allowedFilePaths: nextFileSet,
    dirItemsByPathDesc: dirEntries.sort((a, b) => b.normPath.length - a.normPath.length),
    lastGeneratedAtLocal: generatedAtLocal,
    lastOfflineDriveIds: offlineDriveIds,
    lastRetainedOfflineCount: retainedOfflineCount,
    lastDrivesSnapshot: liveDisks.length > 0 ? liveDisks : drivesSnapshot,
    liveDisks,
    error: snapshotError
  };
}

export function loadWhitelist() {
  const snap = readIndexWhitelistSnapshot(PORTAL_ROOT, {
    configDrives: config.drives || []
  });
  localToken = snap.localToken;
  itemWhitelist = snap.itemWhitelist;
  allowedDirRoots = snap.allowedDirRoots;
  allowedFilePaths = snap.allowedFilePaths;
  dirItemsByPathDesc = snap.dirItemsByPathDesc;
  lastGeneratedAtLocal = snap.lastGeneratedAtLocal;
  lastOfflineDriveIds = snap.lastOfflineDriveIds;
  lastRetainedOfflineCount = snap.lastRetainedOfflineCount;
  lastDrivesSnapshot = snap.lastDrivesSnapshot;
}

function findMatchingAllowedRoot(normPath, state = null) {
  if (!normPath) return null;
  const files = state ? state.allowedFilePaths : allowedFilePaths;
  const dirs = state ? state.allowedDirRoots : allowedDirRoots;
  if (files.has(normPath.toLowerCase())) {
    return normPath;
  }
  for (const root of dirs) {
    if (isPathWithinRoot(normPath, root)) return root;
  }
  return null;
}

function findNearestIndexedParentDir(normPath, parentId = '', state = null) {
  const map = state ? state.itemWhitelist : itemWhitelist;
  const dirList = state ? state.dirItemsByPathDesc : dirItemsByPathDesc;
  if (parentId) {
    const explicit = map.get(parentId);
    if (explicit && explicit.type === 'dir' && explicit.normPath && isPathWithinRoot(normPath, explicit.normPath)) {
      return explicit;
    }
  }
  for (const d of dirList) {
    if (d.normPath && d.normPath.toLowerCase() !== normPath.toLowerCase() && isPathWithinRoot(normPath, d.normPath)) {
      return d;
    }
  }
  return null;
}

/**
 * 统一五重安全门禁：
 * 1) 白名单命中（已索引条目 id，或位于已索引目录树内的子路径）
 * 2) 路径规范化（拒绝 UNC、设备路径、相对路径与空字节）
 * 3) 隐私名称/模式/相对路径黑名单拦截
 * 4) realpath 穿透二次边界与隐私复核（阻断符号链接/目录联接逃逸）
 * 5) 原生 Win32 Hidden / System 属性沿途复核（阻断深层隐藏文件/目录）
 */
function findMatchingLiveDisk(targetPath, liveDisks, preferredDiskUid = '') {
  const norm = normalizeLocalWinPath(targetPath);
  if (!norm || !Array.isArray(liveDisks)) return null;
  let best = null;
  let bestLen = -1;
  for (const d of liveDisks) {
    if (!d || !d.isOnline || !d.currentRoot) continue;
    const dRoot = normalizeLocalWinPath(d.currentRoot);
    if (!dRoot || !isPathWithinRoot(norm, dRoot)) continue;
    if (preferredDiskUid && d.diskUid === preferredDiskUid) {
      return d;
    }
    if (dRoot.length > bestLen) {
      best = d;
      bestLen = dRoot.length;
    }
  }
  return best;
}

function resolveCheckAttrRoot(realPath, state = null, verifiedDisk = null, preferredDiskUid = '') {
  const norm = normalizeLocalWinPath(realPath);
  if (!norm) return path.parse(realPath).root;
  // 1) 优先复用 verifyCurrent 已核验的同一在线盘对象
  if (verifiedDisk && verifiedDisk.isOnline && verifiedDisk.currentRoot) {
    const vRoot = normalizeLocalWinPath(verifiedDisk.currentRoot);
    if (vRoot && isPathWithinRoot(norm, vRoot)) return vRoot;
  }
  // 2) 使用与 verifyCurrent 完全一致的盘选择规则（优先指定 UID，否则按最长匹配盘根）
  const matched = findMatchingLiveDisk(norm, state?.liveDisks, preferredDiskUid);
  if (matched?.currentRoot) {
    const mRoot = normalizeLocalWinPath(matched.currentRoot);
    if (mRoot) return mRoot;
  }
  // 3) 仅当测试调用方显式注入 attrCheckRoots 时允许缩短追溯至指定测试沙盒根（生产环境绝不隐式推断 TEMP）
  if (Array.isArray(state?.attrCheckRoots) && state.attrCheckRoots.length > 0) {
    let bestInjected = '';
    for (const rawRoot of state.attrCheckRoots) {
      const rNorm = normalizeLocalWinPath(rawRoot);
      if (rNorm && isPathWithinRoot(norm, rNorm) && rNorm.length > bestInjected.length) {
        bestInjected = rNorm;
      }
    }
    if (bestInjected) return bestInjected;
  }
  return path.parse(norm).root;
}

async function resolveAuthorizedTarget({ id = '', rawPath = '', requireType = '', state = null } = {}) {
  const wl = state ? state.itemWhitelist : itemWhitelist;
  const privacyCfg = state ? state.privacyConfig : PRIVACY_CONFIG;
  const curCfgForVault = state && typeof state.readConfig === 'function' ? state.readConfig() : config;
  const skipHidden = state ? state.skipHidden : SKIP_HIDDEN;
  const skipSystem = state ? state.skipSystem : SKIP_SYSTEM;
  const vaultUnlocked = Boolean(state && state.vaultUnlocked);
  const itemId = typeof id === 'string' ? id.trim() : '';
  const hasExplicitPath = typeof rawPath === 'string' && rawPath.trim().length > 0;

  let normalized = '';
  let matchedRoot = '';
  let knownName = '';
  let knownType = '';
  let isIndexed = false;
  let indexedEntry = null;

  if (itemId) {
    const entry = wl.get(itemId);
    if (!entry) {
      const err = new Error('目标不在已索引馆藏白名单中，拒绝访问');
      err.statusCode = 403;
      throw err;
    }
    if (entry.offline) {
      const err = new Error('目标所在馆藏硬盘当前未连接');
      err.statusCode = 400;
      throw err;
    }
    normalized = normalizeLocalWinPath(entry.path);
    matchedRoot = normalized;
    knownName = entry.name || path.win32.basename(normalized);
    knownType = entry.type || '';
    isIndexed = true;
    indexedEntry = entry;
  } else if (hasExplicitPath) {
    normalized = normalizeLocalWinPath(rawPath);
    if (!normalized) {
      const err = new Error('路径格式非法，拒绝访问');
      err.statusCode = 403;
      throw err;
    }
    if (isPrivacyPath(normalized, privacyCfg)) {
      const err = new Error('目标命中隐私防护规则，拒绝访问');
      err.statusCode = 403;
      throw err;
    }
    matchedRoot = findMatchingAllowedRoot(normalized, state) || '';
    if (!matchedRoot) {
      const err = new Error('目标路径超出已索引馆藏白名单范围，拒绝访问');
      err.statusCode = 403;
      throw err;
    }
    knownName = path.win32.basename(normalized) || normalized;
  } else {
    const err = new Error('缺少目标标识或路径参数');
    err.statusCode = 400;
    throw err;
  }

  const verifiedDiskBefore = state?.verifyCurrent ? state.verifyCurrent(normalized, indexedEntry) : null;
  if(isPrivacyPath(normalized,privacyCfg))throw Object.assign(Error('路径已受保护'),{statusCode:403});
  if (!vaultUnlocked && isMatureVaultPath(normalized, curCfgForVault, state?.liveDisks)) {
    throw Object.assign(Error('分级私密内容已锁定，请先输入密码解锁'), { statusCode: 403 });
  }
  let stat;
  try {
    stat = await fs.promises.stat(normalized);
  } catch {
    const err = new Error('目标路径当前不可访问（对应硬盘可能未插入或文件已移动）');
    err.statusCode = 400;
    throw err;
  }

  // 全量路径（含已索引 ID 与实时下钻子路径）统一做 realpath 防符号链接逃逸 + 真实路径 Hidden/System 属性沿途复核
  let realNorm = '';
  try {
    realNorm = normalizeLocalWinPath(await fs.promises.realpath(normalized));
  } catch {
    const err = new Error('无法解析目标真实路径，拒绝访问');
    err.statusCode = 403;
    throw err;
  }
  const realMatchedRoot = realNorm ? (findMatchingAllowedRoot(realNorm, state) || '') : '';
  if(!realNorm||realNorm.toLowerCase()!==normalized.toLowerCase()||isPrivacyPath(realNorm,privacyCfg)||!realMatchedRoot){
    const err = new Error('目标真实路径超出馆藏安全边界，拒绝访问');
    err.statusCode = 403;
    throw err;
  }
  const verifiedDiskReal = state?.verifyCurrent ? state.verifyCurrent(realNorm, indexedEntry) : verifiedDiskBefore;
  const hiddenAllowedRoot = vaultUnlocked
    ? findMatchingHiddenAllowedRoot(realNorm, curCfgForVault, state?.liveDisks)
    : '';
  const effectiveSkipHidden = hiddenAllowedRoot ? false : skipHidden;
  try {
    const attrRes = await sendRevealCommand({
      op: 'check-attr',
      targetPath: realNorm,
      rootPath: resolveCheckAttrRoot(realNorm, state, verifiedDiskReal, indexedEntry?.diskUid || ''),
      skipHidden: effectiveSkipHidden,
      skipSystem
    }, 3000);
    if(!attrRes?.exists||attrRes.blocked){
      const err = new Error('目标包含受保护的隐藏或系统属性，拒绝访问');
      err.statusCode = 403;
      throw err;
    }
  } catch (attrErr) {
    if (attrErr && attrErr.statusCode) throw attrErr;
    const err = new Error('无法核验目标系统属性，安全中止访问');
    err.statusCode = 500;
    throw err;
  }

  if(state?.verifyCurrent)state.verifyCurrent(realNorm,indexedEntry);
  const actualType = stat.isDirectory() ? 'dir' : (stat.isFile() ? 'file' : (knownType || ''));
  if (requireType && actualType !== requireType) {
    const err = new Error(requireType === 'dir' ? '目标不是文件夹，无法浏览' : '目标不是具体文件，无法直接打开');
    err.statusCode = 400;
    throw err;
  }

  return {
    path: normalized,
    realPath: realNorm,
    type: actualType,
    name: knownName,
    matchedRoot,
    isIndexed,
    entry: indexedEntry,
    drive: normalized.slice(0, 1).toUpperCase()
  };
}

function normalizeSnapshotWindows(raw) {
  if (Array.isArray(raw)) return raw;
  return raw ? [raw] : [];
}

export function buildFileTitleNeedles(filePath) {
  const base = path.win32.basename(filePath);
  const ext = path.win32.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const cleaned = stem.replace(/\.\d{7,}$/, '').replace(/\.BV[0-9A-Za-z]+$/i, '').trim();
  const needles = new Set();
  if (base.length >= 2) needles.add(base.toLowerCase());
  if (stem.length >= 2) needles.add(stem.toLowerCase());
  if (cleaned.length >= 2) needles.add(cleaned.toLowerCase());
  if (cleaned.length >= 16) needles.add(cleaned.slice(0, 16).toLowerCase());
  return Array.from(needles);
}

const BROWSER_PROCS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi']);

export function pickLaunchedWindow(wins, beforeMap, ctx) {
  const assocFriendlyShort = ctx.assocFriendlyLower ? ctx.assocFriendlyLower.replace(/查看器$/, '') : '';
  const matchesProc = (w) => {
    const p = String(w.procName || '').toLowerCase();
    if (!p) return false;
    if (ctx.launchedProcLower && p === ctx.launchedProcLower) return true;
    if (ctx.assocProcLower && p === ctx.assocProcLower) return true;
    if (w.className === 'ApplicationFrameWindow') {
      const t = String(w.title || '').toLowerCase();
      if (assocFriendlyShort && t && t.includes(assocFriendlyShort)) return true;
      if (ctx.assocAppIdLower) {
        if (ctx.assocAppIdLower.includes('windows.photos') && (t.includes('照片') || t.includes('photos'))) return true;
        if ((ctx.assocAppIdLower.includes('zunemusic') || ctx.assocAppIdLower.includes('media.player')) && (t.includes('媒体播放器') || t.includes('media player'))) return true;
      }
    }
    return false;
  };
  const matchesTitle = (w) => {
    const t = String(w.title || '').toLowerCase();
    if (!t) return false;
    return ctx.titleNeedles.some((n) => n && t.includes(n));
  };

  // 1. 同 PID 新窗口（最高确定性）
  if (ctx.launchedPid > 0) {
    const byPid = wins.find((w) => w && w.hwnd && w.hwnd !== ctx.beforeFgHwnd && !beforeMap.has(w.hwnd) && w.pid === ctx.launchedPid);
    if (byPid) return { win: byPid, reason: 'new-pid' };
  }

  // 2. 匹配关联进程名或标题包含文件名的新窗口
  const newMatched = wins.find((w) =>
    w && w.hwnd && w.hwnd !== ctx.beforeFgHwnd && !beforeMap.has(w.hwnd) && (matchesProc(w) || matchesTitle(w))
  );
  if (newMatched) return { win: newMatched, reason: 'new-matched' };

  // 3. 任意新出现的可见应用顶层窗口（覆盖 UWP 照片/播放器、包装器与子进程拉起，排除用户新开资源管理器干扰）
  // A newly visible unrelated window is never a sufficient match.

  // 4. 单实例软件复用已有窗口（mpv.net / PotPlayer / Notepad / foobar2000 等）：检测标题变化、取消最小化或前景变化
  for (const w of wins) {
    if (!w || !w.hwnd || w.hwnd === ctx.beforeFgHwnd) continue;
    const prev = beforeMap.get(w.hwnd);
    if (!prev) continue;
    const titleChanged = (w.title || '') !== (prev.title || '');
    const restored = prev.isMinimized && !w.isMinimized;
    const newlyVisible = !prev.isVisible && w.isVisible;
    const tookFg = w.isFg && !prev.isFg;
    const procLower = String(w.procName || '').toLowerCase();
    const isUnrelatedShellOrBrowser =
      (procLower === 'explorer' && ctx.assocProcLower !== 'explorer') ||
      (BROWSER_PROCS.has(procLower) && !BROWSER_PROCS.has(ctx.assocProcLower));
    // 严防播放器冷启动期间用户手点资源管理器或其它无关窗口被误判劫持
    if (tookFg && !isUnrelatedShellOrBrowser && (!ctx.assocProcLower || matchesProc(w) || matchesTitle(w))) {
      return { win: w, reason: 'reused-fg' };
    }
    if ((titleChanged || restored || newlyVisible) && (matchesProc(w) || matchesTitle(w))) {
      return { win: w, reason: titleChanged ? 'reused-title' : 'reused-state' };
    }
  }

  // 5. 兜底（650ms 后）：同一文件在已打开的单实例软件/UWP 应用中重复打开、标题未变化时，直接定位该关联应用窗口置前
  if (ctx.elapsedMs >= 650) {
    const byTitle = wins.find((w) => w && w.hwnd && w.hwnd !== ctx.beforeFgHwnd && matchesTitle(w));
    if (byTitle) return { win: byTitle, reason: 'fallback-title' };

    if ((ctx.assocProcLower && !BROWSER_PROCS.has(ctx.assocProcLower)) || ctx.assocAppIdLower || assocFriendlyShort) {
      const byProc = wins.find((w) => w && w.hwnd && w.hwnd !== ctx.beforeFgHwnd && matchesProc(w));
      if (byProc) return { win: byProc, reason: 'fallback-proc' };
    }
  }

  return null;
}

function scheduleLaunchForegroundGuard(myGen, hwnd, logPath = OPEN_LOG_PATH) {
  (async () => {
    const delays = [180, 520, 1050];
    let elapsed = 0;
    for (const at of delays) {
      const wait = Math.max(0, at - elapsed);
      if (wait > 0) await sleep(wait);
      elapsed = at;
      if(myGen!==openGeneration||at>180)return;
      try {
        const chk=await sendRevealCommand({op:'check-fg',hwnd,reassert:false},2000);
        if (chk && chk.reasserted) {
          appendOpenLog({
            kind: 'launch-guard-reassert',
            atMs: at,
            hwnd,
            fgOk: Boolean(chk.fgOk),
            isFg: Boolean(chk.isFg),
            visible: Boolean(chk.visible),
            cloaked: chk.cloaked,
            obscuredBy: chk.obscuredBy || '',
            fgClass: chk.fgClass || ''
          }, logPath);
        }
      } catch {
        return;
      }
    }
  })();
}

async function launchFileDirectly(targetPath, logPath = OPEN_LOG_PATH) {
  const myGen = ++openGeneration;
  const t0 = Date.now();
  const normalized = path.win32.normalize(targetPath);

  // 阶段 1：启动前记录桌面应用窗口快照（~3ms），用于精准区分新窗口与复用单实例窗口
  let beforeFgHwnd = 0;
  const beforeMap = new Map();
  try {
    const snap = await sendRevealCommand({ op: 'app-snapshot' }, 2500);
    beforeFgHwnd = Number(snap?.fgHwnd || 0);
    for (const w of normalizeSnapshotWindows(snap?.windows)) {
      if (w && w.hwnd) beforeMap.set(w.hwnd, w);
    }
  } catch {}

  // 阶段 2：原生 ShellExecuteW 拉起系统默认关联程序
  const res = await sendRevealCommand({ op: 'shell-open-file', filePath: normalized }, 4000);
  const launchedPid = Number(res?.launchedPid || 0);
  const launchedProcLower = String(res?.launchedProc || '').toLowerCase();
  const assocProcLower = String(res?.assocProcName || '').toLowerCase();
  const assocFriendlyLower = String(res?.assocFriendlyName || '').toLowerCase();
  const assocAppIdLower = String(res?.assocAppId || '').toLowerCase();
  const titleNeedles = buildFileTitleNeedles(normalized);

  // 阶段 3：非阻塞轮询捕获目标窗口（新窗或单实例复用窗，覆盖外置盘冷启加载）
  const pollStart = Date.now();
  const maxWaitMs = 5500;
  let picked = null;
  while (Date.now() - pollStart < maxWaitMs) {
    if (myGen !== openGeneration) {
      const detail = { kind: 'launch', launched: Boolean(res?.launched), superseded: true, hwnd: 0, fgOk: false, ms: Date.now() - t0 };
      appendOpenLog({ path: normalized, ok: true, ...detail }, logPath);
      return detail;
    }
    await sleep(60);
    if (myGen !== openGeneration) break;
    try {
      const snap = await sendRevealCommand({ op: 'app-snapshot' }, 2000);
      const wins = normalizeSnapshotWindows(snap?.windows);
      picked = pickLaunchedWindow(wins, beforeMap, {
        beforeFgHwnd,
        launchedPid,
        launchedProcLower,
        assocProcLower,
        assocFriendlyLower,
        assocAppIdLower,
        titleNeedles,
        elapsedMs: Date.now() - pollStart
      });
      if (picked) break;
    } catch {
      break;
    }
  }

  const findMs = Date.now() - pollStart;
  if (!picked || !picked.win || !picked.win.hwnd || myGen !== openGeneration) {
    const detail = {
      kind: 'launch',
      launched: Boolean(res?.launched),
      hwnd: 0,
      fgOk: false,
      assocProc: assocProcLower,
      launchedPid,
      findMs,
      ms: Date.now() - t0
    };
    appendOpenLog({ path: normalized, ok: true, ...detail }, logPath);
    return detail;
  }

  const hit = picked.win;

  // 阶段 4：等待 Win11 DWM 解隐与首绘就绪，防止窗口尚在幽灵态时抢跑置前落回 Chrome 后方
  const cloakStart = Date.now();
  if (!hit.isVisible && !hit.isMinimized) {
    while (Date.now() - cloakStart < 1500 && myGen === openGeneration) {
      await sleep(50);
      try {
        const chk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: false }, 1500);
        if (chk && chk.visible) break;
      } catch {
        break;
      }
    }
  }
  const cloakWaitMs = Date.now() - cloakStart;

  // 阶段 5：强制越过 Chrome 顶层 Z-Order 置前 + 实测校验 + 后台多拍巩固
  let actRes = null;
  try {
    actRes = await sendRevealCommand({ op: 'activate', hwnd: hit.hwnd, forceZOrder: true }, 2500);
  } catch {}

  let finalChk = actRes;
  if (myGen === openGeneration) {
    try {
      finalChk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: true }, 2000);
    } catch {}
  }

  if (myGen === openGeneration) {
    scheduleLaunchForegroundGuard(myGen, hit.hwnd, logPath);
  }

  const fgOk = Boolean(finalChk?.fgOk || (finalChk?.isFg && !finalChk?.obscuredBy));
  const detail = {
    kind: 'launch',
    launched: Boolean(res?.launched),
    hwnd: hit.hwnd,
    procName: hit.procName || assocProcLower || launchedProcLower,
    matchReason: picked.reason,
    fgOk,
    visible: Boolean(finalChk?.visible),
    cloaked: finalChk?.cloaked ?? -1,
    obscuredBy: finalChk?.obscuredBy || '',
    fgClass: finalChk?.fgClass || '',
    reasserted: Boolean(finalChk?.reasserted),
    findMs,
    cloakWaitMs,
    ms: Date.now() - t0
  };
  appendOpenLog({ path: normalized, ok: true, ...detail }, logPath);
  return detail;
}

async function browseDirectoryLive(targetDir, { showCompanions = false, state = null } = {}) {
  const dirNorm = normalizeLocalWinPath(targetDir);
  const privacyCfg = state ? state.privacyConfig : PRIVACY_CONFIG;
  const curCfg = state && typeof state.readConfig === 'function' ? state.readConfig() : config;
  const vaultUnlocked = Boolean(state && state.vaultUnlocked);
  const hiddenAllowedRoot = vaultUnlocked
    ? findMatchingHiddenAllowedRoot(dirNorm, curCfg, state?.liveDisks)
    : '';
  const skipHidden = hiddenAllowedRoot ? false : (state ? state.skipHidden : SKIP_HIDDEN);
  const skipSystem = state ? state.skipSystem : SKIP_SYSTEM;
  const placeholderSet = state
    ? new Set((privacyCfg.ignorePlaceholderNames || []).map((s) => String(s).toLowerCase()))
    : PLACEHOLDER_SET;
  const companionsEnabled = (curCfg.companions?.enabled ?? COMPANIONS_ENABLED) !== false;
  const companionRules = Array.isArray(curCfg.companions?.rules) && curCfg.companions.rules.length > 0
    ? curCfg.companions.rules
    : COMPANION_RULES;

  const rawRes = await sendRevealCommand({
    op: 'list-dir',
    dirNorm,
    skipHidden,
    skipSystem,
    maxItems: 5000
  }, 8000);

  const rawEntriesField = rawRes?.entries;
  const rawList = Array.isArray(rawEntriesField)
    ? rawEntriesField
    : (rawEntriesField ? [rawEntriesField] : []);

  const safeEntries = [];
  for (const e of rawList) {
    if (!e || !e.rawName || !e.fullPath) continue;
    const lowerName = String(e.rawName).toLowerCase();
    if (placeholderSet.has(lowerName)) continue;
    if (isPrivacyPath(e.fullPath, privacyCfg)) continue;
    if (!vaultUnlocked && isMatureVaultPath(e.fullPath, curCfg, state?.liveDisks)) continue;

    const isDir = Boolean(e.isDir);
    let displayName = e.rawName;
    let localized = false;
    if (isDir) {
      const resolved = resolveDesktopIniDisplayName(e.fullPath, e.rawName);
      displayName = resolved.displayName;
      localized = resolved.localized;
    }
    safeEntries.push({
      rawName: e.rawName,
      displayName,
      localized,
      fullPath: e.fullPath,
      isDir,
      isFile: !isDir,
      sizeBytes: Number(e.sizeBytes || 0),
      mtimeMs: Number(e.mtimeMs || 0)
    });
  }

  let finalEntries = safeEntries;
  let companionsByPath = new Map();
  let companionHiddenCount = 0;

  if (companionsEnabled) {
    const merged = groupCompanionFiles(safeEntries, companionRules);
    companionHiddenCount = safeEntries.length - merged.entries.length;
    companionsByPath = merged.companionsByPath;
    if (!showCompanions) {
      finalEntries = merged.entries;
    }
  }

  // 与 Windows 资源管理器一致：文件夹在前，文件在后，优先复用 Win32 原生 StrCmpLogicalW 顺序
  const hasLocalizedDir = finalEntries.some((e) => e.isDir && e.localized && e.displayName !== e.rawName);
  if (!rawRes?.sortedByNative || hasLocalizedDir) {
    let rankMap = null;
    if (hasLocalizedDir) {
      try {
        const uniqueNames = Array.from(new Set(finalEntries.map((e) => e.displayName)));
        const sortRes = await sendRevealCommand({ op: 'sort-strings', strings: uniqueNames }, 2000);
        if (Array.isArray(sortRes?.sorted)) {
          rankMap = new Map(sortRes.sorted.map((s, idx) => [s, idx]));
        }
      } catch {}
    }
    finalEntries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (rankMap) {
        const ra = rankMap.get(a.displayName);
        const rb = rankMap.get(b.displayName);
        if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
      }
      return winNaturalCompare(a.displayName, b.displayName);
    });
  }

  const drive = dirNorm.slice(0, 1).toUpperCase();
  const dirBase = path.win32.basename(dirNorm) || dirNorm;
  const dirResolved = resolveDesktopIniDisplayName(dirNorm, dirBase);

  return {
    dirPath: dirNorm,
    dirName: dirResolved.displayName,
    dirRawName: dirBase,
    localizedFromDesktopIni: dirResolved.localized,
    drive,
    totalRawCount: safeEntries.length,
    companionHiddenCount,
    showCompanions: Boolean(showCompanions),
    truncated: Boolean(rawRes?.truncated),
    entries: finalEntries.map((e) => {
      const ext = e.isFile ? path.extname(e.rawName).toLowerCase() : '';
      const comps = e.isFile ? (companionsByPath.get(e.fullPath) || []) : [];
      return {
        type: e.isDir ? 'dir' : 'file',
        name: e.displayName,
        rawName: e.rawName,
        localizedFromDesktopIni: e.localized,
        path: e.fullPath,
        drive,
        ext,
        sizeBytes: e.sizeBytes,
        mtimeMs: e.mtimeMs,
        isExecutable: e.isFile ? isExecutableFile(e.fullPath) : false,
        companions: comps
      };
    })
  };
}

function setCorsHeaders(req, res, allowNullOrigin = false) {
  const origin = req.headers.origin;
  if (!origin) {
    res.setHeader('Vary','Origin');
    return;
  }
  if (isLoopbackHttpOrigin(origin) || (origin === 'null' && allowNullOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Portal-Token, Range');
  }
}

function sendJson(req, res, statusCode, payload, allowNullOrigin = false) {
  setCorsHeaders(req, res, allowNullOrigin);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        const payload=text?JSON.parse(text):{};
        if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Error('请求数据必须是对象');
        resolve(payload);
      } catch {
        reject(new Error('无效 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

export function resolveBrowserLaunchPlan(url, {
  portalRoot = PORTAL_ROOT,
  primaryPortalDir = '',
  mode = '',
  appMode = true
} = {}) {
  const effectiveMode=launchPreference(mode);

  if (effectiveMode === 'portable' || effectiveMode === 'backup') {
    const browsers = resolvePortableBrowsers({ portalRoot, primaryPortalDir });
    const order = effectiveMode === 'backup'
      ? [browsers.backup, browsers.primary]
      : [browsers.primary, browsers.backup];
    for (const picked of order) {
      if (picked && picked.available && picked.exePath) {
        try { fs.mkdirSync(picked.profileDir, { recursive: true }); } catch {}
        return {
          mode: picked.key,
          label: picked.label,
          exePath: picked.exePath,
          args: buildPortableBrowserArgs(url, picked.profileDir, { appMode })
        };
      }
    }
  }
  return {
    mode: 'system',
    label: '系统默认浏览器',
    exePath: 'cmd.exe',
    args: ['/c', 'start', '', url]
  };
}

let lastPortableBrowserExePath = '';
let cachedPortalFavicon = null;

function getPortalFaviconAsset({ portalRoot = PORTAL_ROOT, primaryPortalDir = '' } = {}) {
  const iconPath =
    resolvePortableRuntimeFile('data\\library-seal.ico', { portalRoot, primaryPortalDir }) ||
    path.join(portalRoot, 'data', 'library-seal.ico');
  if (!iconPath || !fs.existsSync(iconPath)) return null;
  let st;
  try {
    st = fs.statSync(iconPath);
  } catch {
    return null;
  }
  if (
    cachedPortalFavicon &&
    cachedPortalFavicon.iconPath === iconPath &&
    cachedPortalFavicon.mtimeMs === st.mtimeMs &&
    cachedPortalFavicon.size === st.size
  ) {
    return cachedPortalFavicon;
  }
  const iconBuf = fs.readFileSync(iconPath);
  const versionHash = crypto.createHash('sha256').update(iconBuf).digest('hex').slice(0, 12);
  let png256Buf = null;
  if (iconBuf.length >= 22) {
    // 从标准 PNG-in-ICO 中零拷贝提取最大尺寸（256x256）PNG 帧供 Chromium --app 生成高清任务栏大图标
    const count = iconBuf.readUInt16LE(4);
    let best = null;
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16;
      if (off + 16 > iconBuf.length) break;
      const w = iconBuf[off] || 256;
      const size = iconBuf.readUInt32LE(off + 8);
      const dataOff = iconBuf.readUInt32LE(off + 12);
      if (dataOff + size <= iconBuf.length && iconBuf.subarray(dataOff, dataOff + 4).toString('hex') === '89504e47') {
        if (!best || w > best.w) best = { w, buf: iconBuf.subarray(dataOff, dataOff + size) };
      }
    }
    if (best) png256Buf = best.buf;
  }
  cachedPortalFavicon = { iconPath, mtimeMs: st.mtimeMs, size: st.size, iconBuf, png256Buf, versionHash };
  return cachedPortalFavicon;
}

function stampPortalFaviconVersion(html, versionHash) {
  if (!html || !versionHash) return html;
  return html
    .replace(/href="\/favicon\.ico(?:\?[^"]*)?"/g, `href="/favicon.ico?v=${versionHash}"`)
    .replace(/href="\/favicon-256\.png(?:\?[^"]*)?"/g, `href="/favicon-256.png?v=${versionHash}"`);
}

function schedulePortableBrowserIconUpgrade(exePath, { portalRoot = PORTAL_ROOT, primaryPortalDir = '' } = {}) {
  if (!exePath || process.platform !== 'win32') return;
  const icoPath =
    resolvePortableRuntimeFile('data\\library-seal.ico', { portalRoot, primaryPortalDir }) ||
    path.join(portalRoot, 'data', 'library-seal.ico');
  if (!icoPath || !fs.existsSync(icoPath)) return;
  const delays = [700, 1800, 3200];
  for (const delayMs of delays) {
    const t = setTimeout(() => {
      sendRevealCommand({
        op: 'set-window-icon',
        icoPath,
        exePath,
        titleKeyword: '个人图书馆'
      }, 2500).catch(() => {});
    }, delayMs);
    if (typeof t.unref === 'function') t.unref();
  }
}

function launchPreference(mode) {
  const envMode=String(process.env.LIBRARY_PORTAL_BROWSER || '').trim().toLowerCase();
  return String(mode || (BACKUP_BROWSER_FLAG ? 'backup' : PORTABLE_BROWSER_FLAG ? 'portable' :
    SYSTEM_BROWSER_FLAG ? 'system' : envMode || 'system')).trim().toLowerCase();
}

async function launchReady(url,id) {
  try {
    const check=new URL('/api/health',url);
    check.searchParams.set('launch',id);
    const res=await fetch(check,{signal:AbortSignal.timeout(650),redirect:'error'});
    const data=await res.json();
    if (res.ok && data?.service==='personal-library-portal') return data.launchReady ?? null;
  } catch {}
  return false;
}

function warnSystemBrowser() {
  console.warn('便携浏览器未能接管，系统浏览器可能在本机保存访问历史和偏好。');
  return new Promise(resolve=>execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$w=New-Object -ComObject WScript.Shell;[void]$w.Popup('便携浏览器未能接管，即将打开系统浏览器。本机可能保存访问历史和偏好。',4,'个人图书馆',48)"],
    {windowsHide:true,timeout:6000},()=>resolve()));
}

// 同一次打开可能由原有浏览器进程接管，子进程退出不能单独判断成败。
export async function openBrowser(url,opts={},hooks={}) {
  const launch=hooks.spawn || spawn;
  const check=hooks.ready || launchReady;
  const warn=hooks.warn || warnSystemBrowser;
  const budget=hooks.timeoutMs ?? 10000;
  const grace=hooks.exitGraceMs ?? 3000;
  const legacyObserveMs = Math.max(0, Number(hooks.legacyObserveMs ?? opts.legacyObserveMs ?? 800));
  const preference=launchPreference(opts.mode);
  const portable=['portable','backup'].includes(preference);
  const order=preference==='backup'?['backup','portable']:['portable','backup'];
  const tried=new Set();
  if (portable) for (const mode of order) {
    const id=crypto.randomUUID();
    const target=new URL(url);
    target.searchParams.set('launch',id);
    const plan=resolveBrowserLaunchPlan(target.href,{...opts,mode});
    if (plan.mode==='system' || tried.has(plan.exePath)) continue;
    tried.add(plan.exePath);
    let failed=false,exited=false;
    const launchedAt = Date.now();
    let deadline=launchedAt+budget;
    try {
      const child=launch(plan.exePath,plan.args,{detached:true,stdio:'ignore',windowsHide:false});
      child.on('error',()=>{failed=true;});
      child.once('exit',()=>{exited=true;deadline=Math.min(deadline,Date.now()+grace);});
      child.unref();
      while(!failed) {
        const ready=await check(url,id,plan);
        if (ready === true) {
          if (!hooks.spawn) {
            lastPortableBrowserExePath=plan.exePath;
            schedulePortableBrowserIconUpgrade(plan.exePath,opts);
          }
          return plan;
        }
        if (ready === null) {
          // 连接无 launchReady 的旧服务时增加最低稳定存活观察窗，避免 0-17ms 误判成功跳过备选故障转移
          const observeUntil = Math.min(deadline, launchedAt + legacyObserveMs);
          while (!failed && !exited && Date.now() < observeUntil) {
            const remain = observeUntil - Date.now();
            await new Promise((resolve) => {
              const stepMs = Math.min(hooks.intervalMs ?? 180, Math.max(1, remain));
              const timer = setTimeout(onDone, stepMs);
              function onDone() {
                clearTimeout(timer);
                const remove = child.off || child.removeListener;
                if (typeof remove === 'function') {
                  remove.call(child, 'error', onDone);
                  remove.call(child, 'exit', onDone);
                }
                resolve();
              }
              child.once?.('error', onDone);
              child.once?.('exit', onDone);
            });
          }
          if (!failed && !exited) {
            if (!hooks.spawn) {
              lastPortableBrowserExePath=plan.exePath;
              schedulePortableBrowserIconUpgrade(plan.exePath,opts);
            }
            return plan;
          }
          break;
        }
        if (failed || Date.now()>=deadline) break;
        await sleep(Math.min(hooks.intervalMs ?? 180,Math.max(1,deadline-Date.now())));
      }
    } catch {}
    console.warn(plan.label+' 未能打开门户，正在尝试下一项。');
  }
  if (portable) await warn();
  lastPortableBrowserExePath='';
  const system=resolveBrowserLaunchPlan(url,{...opts,mode:'system'});
  const run=hooks.system || (plan=>new Promise((resolve,reject)=>{
    execFile(plan.exePath,plan.args,{windowsHide:true,timeout:10000},err=>err?reject(err):resolve());
  }));
  try {await run(system);return system;}
  catch {
    console.warn('系统浏览器也未能启动，请在浏览器中打开 '+url);
    return {...system,failed:true};
  }
}

/**
 * 常驻 Win32 Native Shell 瞬时原子助手 + Node.js 非阻塞异步编排引擎
 * - 守护进程仅执行 <50ms 的瞬时原子操作（snapshot / activate / select-once / check-fg），绝不长阻塞管道
 * - 主动消费 stderr 防 4KB 管道死锁；单条原子命令超时自动强杀并透明重建守护进程
 * - 支持最新点击抢占（generation token）、外置硬盘唤醒 9s 宽限、2.4s 未出窗自动补发重试、DWM 解隐等待与异步双拍前景/滚动护航
 */
let revealProc = null;
let revealReadyPromise = null;
let revealSeq = 0;
let openGeneration = 0;
const revealPending = new Map();
const OPEN_LOG_MAX_LINES = 200;
const openLogQueue = [];
let openLogFlushing = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendOpenLog(record, logPath = OPEN_LOG_PATH) {
  if(config.debugOpen!==true)return;
  record={kind:record.kind,ok:record.ok,ms:record.ms};
  try {
    openLogQueue.push({
      targetLogPath: logPath || OPEN_LOG_PATH,
      line: JSON.stringify({
        ts: new Date().toISOString(),
        ...record
      })
    });
    if (openLogFlushing) return;
    openLogFlushing = true;
    setImmediate(async () => {
      try {
        while (openLogQueue.length > 0) {
          const batch = openLogQueue.splice(0, openLogQueue.length);
          const byFile = new Map();
          for (const item of batch) {
            let arr = byFile.get(item.targetLogPath);
            if (!arr) { arr = []; byFile.set(item.targetLogPath, arr); }
            arr.push(item.line);
          }
          for (const [filePath, newLines] of byFile.entries()) {
            let lines = [];
            try {
              const raw = await fs.promises.readFile(filePath, 'utf8');
              lines = raw.split(/\r?\n/).filter(Boolean);
            } catch {}
            lines.push(...newLines);
            if (lines.length > OPEN_LOG_MAX_LINES) {
              lines = lines.slice(lines.length - OPEN_LOG_MAX_LINES);
            }
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            await fs.promises.writeFile(filePath, lines.join('\n') + '\n', 'utf8');
          }
        }
      } catch {
        // 日志落盘失败不影响主功能
      } finally {
        openLogFlushing = false;
      }
    });
  } catch {}
}

function resetRevealDaemon(errMsg) {
  for (const [, p] of revealPending.entries()) {
    clearTimeout(p.timer);
    p.reject(new Error(errMsg || '定位助手已中断'));
  }
  revealPending.clear();
  revealProc = null;
  revealReadyPromise = null;
}

function killAndResetRevealDaemon(reason) {
  const proc = revealProc;
  resetRevealDaemon(reason);
  if (proc) {
    try { proc.kill(); } catch {}
  }
}

function ensureRevealDaemon() {
  if (revealProc && revealReadyPromise) return revealReadyPromise;

  revealReadyPromise = new Promise((resolve, reject) => {
    const proc = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-ExecutionPolicy', 'Bypass',
        '-File', HELPER_PS1,
        '-Action', 'reveal-daemon'
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    revealProc = proc;

    let settled = false;
    let lastStderr = '';
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });

    // 必须监听 stdin error（防子进程瞬断触发未捕获 EPIPE 拖垮常驻服务）并持续消费 stderr（防 4KB 管道死锁）
    proc.stdin.on('error', (err) => {
      if (revealProc === proc) {
        killAndResetRevealDaemon(err?.message || 'Win32 定位助手输入管道已断开');
      }
    });
    proc.stderr.on('data', (chunk) => {
      lastStderr = (lastStderr + chunk.toString('utf8')).slice(-500);
    });

    const bootTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill(); } catch {}
        resetRevealDaemon('Win32 定位助手启动超时');
        reject(new Error('Win32 定位助手启动超时'));
      }
    }, 10000);

    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!settled && msg && msg.ready) {
        settled = true;
        clearTimeout(bootTimer);
        resolve(proc);
        return;
      }
      if (msg && msg.id && revealPending.has(msg.id)) {
        const task = revealPending.get(msg.id);
        revealPending.delete(msg.id);
        clearTimeout(task.timer);
        if (msg.ok) task.resolve(msg.detail || {});
        else task.reject(new Error(msg.error || '定位失败'));
      }
    });

    proc.on('error', (err) => {
      clearTimeout(bootTimer);
      try { rl.close(); } catch {}
      if (!settled) {
        settled = true;
        reject(err);
      }
      if (revealProc === proc) {
        resetRevealDaemon(err.message);
      }
    });

    proc.on('exit', (code) => {
      clearTimeout(bootTimer);
      try { rl.close(); } catch {}
      const msg = lastStderr ? `Win32 定位助手异常退出(${code}): ${lastStderr.trim()}` : `Win32 定位助手已退出(${code})`;
      if (!settled) {
        settled = true;
        reject(new Error(msg));
      }
      if (revealProc === proc) {
        resetRevealDaemon(msg);
      }
    });
  });

  return revealReadyPromise;
}

function spawnExplorerVerbatim(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true
    });
    child.on('error', (err) => reject(err));
    child.once('spawn',()=>{child.unref();resolve()});
  });
}

async function spawnDirectoryWindow(dirPath) {
  const safeDir = dirPath.replace(/"/g, '');
  if (!safeDir.includes(',') && !safeDir.endsWith('\\')) {
    return spawnExplorerVerbatim([`"${safeDir}"`]);
  }
  // 含英文逗号或磁盘根目录（如 F:\）直接走原生 ShellExecuteW，彻底绕开 cmd.exe 的 %/&/^ 字符解析陷阱
  await sendRevealCommand({ op: 'shell-open', dirNorm: dirPath }, 2500);
}

function spawnTargetWindow(normalized, isDir) {
  const safePath = normalized.replace(/"/g, '');
  if (isDir) {
    return spawnDirectoryWindow(normalized);
  }
  if (!normalized.includes(',')) {
    return spawnExplorerVerbatim([`/select,"${safePath}"`]);
  }
  const parentDir = path.win32.dirname(normalized);
  return spawnDirectoryWindow(parentDir);
}

async function sendRevealCommand(payload, timeoutMs = 2500) {
  const proc = await ensureRevealDaemon();
  const reqId = `r-${++revealSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      revealPending.delete(reqId);
      // 单条原子指令本应 <100ms；若卡死超阈值，立即强杀重建守护进程避免毒化后续请求
      killAndResetRevealDaemon(`Win32 原子指令(${payload.op || 'unknown'})超时(${timeoutMs}ms)`);
      reject(new Error('定位助手响应超时'));
    }, timeoutMs);
    revealPending.set(reqId, { resolve, reject, timer });
    try {
      proc.stdin.write(JSON.stringify({ id: reqId, ...payload }) + '\n', 'utf8');
    } catch (err) {
      clearTimeout(timer);
      revealPending.delete(reqId);
      killAndResetRevealDaemon(err.message);
      reject(err);
    }
  });
}

function pickBestMatch(matches, activeOnly) {
  if (!Array.isArray(matches) || matches.length === 0) return null;
  const pool = activeOnly ? matches.filter((m) => m && m.isActive) : matches;
  if (pool.length === 0) return null;
  const fgHit = pool.find((m) => m.isFg);
  return fgHit || pool[pool.length - 1];
}

function normalizeDirForMatch(p) {
  const norm = path.win32.normalize(p);
  return norm.length > 3 ? norm.replace(/[\\/]+$/, '') : norm;
}

async function selectFileWithPolling(myGen, hit, dirNorm, fullPath, fileName, maxWaitMs = 3000) {
  const tStart = Date.now();
  let lastRes = { selectedOk: false, itemCount: 0, ready: false };
  while (Date.now() - tStart < maxWaitMs) {
    if (myGen !== openGeneration) return { ...lastRes, superseded: true };
    const elapsed = Date.now() - tStart;
    try {
      const res = await sendRevealCommand({
        op: 'select-once',
        hwnd: hit.hwnd,
        tabHwnd: hit.tabHwnd || 0,
        dirNorm,
        fullPath,
        fileName,
        consolidate: false,
        scanAll: elapsed >= 600
      }, 2500);
      lastRes = res || lastRes;
      if (lastRes.selectedOk) {
        return lastRes;
      }
      if (!lastRes.foundWindow && elapsed >= 400) {
        return lastRes;
      }
    } catch {
      return lastRes;
    }
    await sleep(75);
  }
  return lastRes;
}

function scheduleBackgroundGuard(myGen, hit, isDir, dirNorm, fullPath, fileName, reused, itemCount) {
  // 完全异步后台护航：绝不拖慢 HTTP 响应，也不阻塞后续新点击（若被新点击抢占则立刻退出）
  (async () => {
    const fgDelays = reused ? [160, 480] : [160, 480, 950];
    const selDelays = isDir ? [] : (reused ? [160] : (itemCount >= 80 ? [220, 520] : [220]));

    // 合并时间点按序执行，保持极轻量
    const timeline = [];
    for (const ms of fgDelays) timeline.push({ at: ms, kind: 'fg' });
    for (const ms of selDelays) timeline.push({ at: ms, kind: 'sel' });
    timeline.sort((a, b) => a.at - b.at);

    let elapsed = 0;
    let userChanged = false;
    for (const step of timeline) {
      const wait = Math.max(0, step.at - elapsed);
      if (wait > 0) await sleep(wait);
      elapsed = step.at;
      if (myGen !== openGeneration) return;
      try {
        if (step.kind === 'fg') {
          const chk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: true }, 2000);
          if (chk && chk.reasserted) {
            appendOpenLog({
              kind: 'guard-reassert',
              atMs: step.at,
              hwnd: hit.hwnd,
              fgOk: Boolean(chk.fgOk),
              isFg: Boolean(chk.isFg),
              visible: Boolean(chk.visible),
              cloaked: chk.cloaked,
              obscuredBy: chk.obscuredBy || '',
              fgClass: chk.fgClass || ''
            });
          }
        } else if (step.kind === 'sel' && !userChanged) {
          const r = await sendRevealCommand({
            op: 'select-once',
            hwnd: hit.hwnd,
            tabHwnd: hit.tabHwnd || 0,
            dirNorm,
            fullPath,
            fileName,
            consolidate: true,
            scanAll: false
          }, 2000);
          if (r && r.userChanged) userChanged = true;
        }
      } catch {
        return;
      }
    }
  })();
}

async function openInExplorer(targetPath, type, logPath = OPEN_LOG_PATH) {
  const myGen = ++openGeneration;
  const t0 = Date.now();
  const normalized = path.win32.normalize(targetPath);

  // 异步校验路径可访问性（USB 外置硬盘唤醒期间绝不卡死 Node.js 事件循环）
  let stat;
  try {
    stat = await fs.promises.stat(normalized);
  } catch {
    appendOpenLog({ path: normalized, ok: false, error: '路径不可访问', ms: Date.now() - t0 }, logPath);
    throw new Error('目标路径当前不可访问（对应硬盘可能未插入）');
  }
  const statMs = Date.now() - t0;
  const isDir = type === 'dir' || stat.isDirectory();
  const dirNorm = isDir ? normalizeDirForMatch(normalized) : normalizeDirForMatch(path.win32.dirname(normalized));
  const fileName = isDir ? '' : path.win32.basename(normalized);

  // 极轻目录预热（仅探查首条目录项即关闭）：若外置 USB 机械硬盘正处于停转休眠，
  // 先在此把磁头彻底唤醒，避免 explorer.exe 在唤醒期内超时被误判未弹窗而重发双窗
  try {
    const d = await fs.promises.opendir(dirNorm);
    try {
      await d.read();
    } finally {
      await d.close().catch(() => {});
    }
  } catch {}
  const wakeMs = Date.now() - t0;

  // 阶段 1：瞬时快照检查是否已有已激活的同目录窗口（~5ms）
  let beforeKeys = new Set();
  let daemonOk = true;
  try {
    const snap = await sendRevealCommand({ op: 'snapshot', dirNorm }, 2500);
    const matches = Array.isArray(snap?.matches) ? snap.matches : [];
    const activeHit = pickBestMatch(matches, true);
    if (activeHit && myGen === openGeneration) {
      const act = await sendRevealCommand({ op: 'activate', hwnd: activeHit.hwnd, forceZOrder: true }, 2500);
      let selectedOk = true;
      let itemCount = 0;
      if (!isDir && myGen === openGeneration) {
        const sel = await selectFileWithPolling(myGen, activeHit, dirNorm, normalized, fileName, 2500);
        selectedOk = Boolean(sel.selectedOk);
        itemCount = Number(sel.itemCount || 0);
      }
      let finalChk = act;
      if (!isDir && myGen === openGeneration) {
        try {
          finalChk = await sendRevealCommand({ op: 'check-fg', hwnd: activeHit.hwnd, reassert: true }, 2000);
        } catch {}
      }
      if (myGen === openGeneration) {
        scheduleBackgroundGuard(myGen, activeHit, isDir, dirNorm, normalized, fileName, true, itemCount);
      }
      const detail = {
        reused: true,
        retried: false,
        hwnd: activeHit.hwnd,
        fgOk: Boolean(finalChk?.fgOk || (finalChk?.isFg && !finalChk?.obscuredBy)),
        visible: Boolean(finalChk?.visible),
        cloaked: finalChk?.cloaked ?? -1,
        obscuredBy: finalChk?.obscuredBy || '',
        fgClass: finalChk?.fgClass || '',
        selectedOk,
        ms: Date.now() - t0,
        statMs,
        wakeMs
      };
      appendOpenLog({ path: normalized, ok: true, ...detail });
      return detail;
    }
    beforeKeys = new Set(matches.map((m) => m.key));
  } catch {
    daemonOk = false;
  }

  if (myGen !== openGeneration) {
    const detail = { reused: false, superseded: true, hwnd: 0, fgOk: false, selectedOk: false, ms: Date.now() - t0 };
    appendOpenLog({ path: normalized, ok: true, ...detail });
    return detail;
  }

  // 阶段 2：直接由 Node.js 通过 CreateProcess 拉起 explorer.exe（5ms 必弹窗口，不走 DelegateExecute COM）
  await spawnTargetWindow(normalized, isDir);
  const spawnAt = Date.now();

  // 阶段 3：非阻塞轮询捕获新窗口（宽限 9s 覆盖外置机械盘起转，2.4s 无新窗自动补发一次重试）
  let hit = null;
  let retried = false;
  const maxWaitWindowMs = 9000;
  const retryAfterMs = 2400;

  // 若阶段 1 守护进程刚重建过，此处再尝试使用新守护进程
  while (Date.now() - spawnAt < maxWaitWindowMs) {
    if (myGen !== openGeneration) {
      const detail = { reused: false, retried, superseded: true, hwnd: 0, fgOk: false, selectedOk: false, ms: Date.now() - t0 };
      appendOpenLog({ path: normalized, ok: true, ...detail });
      return detail;
    }
    await sleep(70);
    if (myGen !== openGeneration) break;

    let snap;
    try {
      snap = await sendRevealCommand({ op: 'snapshot', dirNorm }, 2500);
      daemonOk = true;
    } catch {
      daemonOk = false;
      continue;
    }

    const matches = Array.isArray(snap?.matches) ? snap.matches : [];
    const newHit = matches.find((m) => m && !beforeKeys.has(m.key));
    if (newHit) {
      hit = newHit;
      break;
    }
    const activeHit = pickBestMatch(matches, true);
    if (activeHit) {
      hit = activeHit;
      break;
    }

    // 超过 2.4 秒仍未见到任何同目录窗口，自动补发一次 explorer.exe，解决偶发吞首条请求导致“点第二次才开”
    if (!retried && Date.now() - spawnAt >= retryAfterMs) {
      retried = true;
      try {
        await spawnTargetWindow(normalized, isDir);
      } catch {}
    }
  }

  if (myGen !== openGeneration) {
    const detail = { reused: false, retried, superseded: true, hwnd: 0, fgOk: false, selectedOk: false, ms: Date.now() - t0 };
    appendOpenLog({ path: normalized, ok: true, ...detail });
    return detail;
  }

  // 兜底检查一次所有匹配窗口（含非激活标签页）
  if (!hit && daemonOk) {
    try {
      const snap = await sendRevealCommand({ op: 'snapshot', dirNorm }, 2000);
      hit = pickBestMatch(snap?.matches || [], false);
    } catch {}
  }

  if (!hit) {
    const detail = {
      reused: false,
      retried,
      hwnd: 0,
      fgOk: false,
      selectedOk: false,
      focusTimedOut: true,
      ms: Date.now() - t0,
      statMs
    };
    appendOpenLog({ path: normalized, ok: true, ...detail });
    return detail;
  }

  const spawnWaitMs = Date.now() - spawnAt;

  // 等待窗口完成 Win11 DWM 解隐与首绘尺寸就绪（冷启动最长宽限 1800ms，热态 <150ms 即刻跳出），
  // 彻底杜绝窗口尚在 Cloak/幽灵态时抢跑置前导致落回 Chrome 后面
  const cloakStart = Date.now();
  let initialVisible = Boolean(hit.isVisible);
  if (!initialVisible && !hit.isMinimized) {
    while (Date.now() - cloakStart < 1800 && myGen === openGeneration) {
      await sleep(50);
      try {
        const chk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: false }, 1500);
        if (chk && chk.visible) {
          initialVisible = true;
          break;
        }
      } catch {
        break;
      }
    }
  }
  const cloakWaitMs = Date.now() - cloakStart;

  // 第 1 次强制置前（开启 forceZOrder，确保实体窗口越过 Chrome 顶层 Z-Order）
  let actRes = null;
  try {
    actRes = await sendRevealCommand({ op: 'activate', hwnd: hit.hwnd, forceZOrder: true }, 2500);
  } catch {}

  // 文件定位：非阻塞高亮 + 滚入视野
  const selectStart = Date.now();
  let selectedOk = true;
  let itemCount = 0;
  if (!isDir && myGen === openGeneration) {
    const sel = await selectFileWithPolling(myGen, hit, dirNorm, normalized, fileName, 3000);
    selectedOk = Boolean(sel.selectedOk);
    itemCount = Number(sel.itemCount || 0);
  }
  const selectMs = Date.now() - selectStart;

  // 终局置前与 Z-Order 实测校验：防止冷启动文件加载期间焦点或 Z-Order 被 Chrome 夺回
  let finalChk = actRes;
  if (myGen === openGeneration) {
    try {
      finalChk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: true }, 2500);
    } catch {}
  }
  const fgOk = Boolean(finalChk?.fgOk || (finalChk?.isFg && !finalChk?.obscuredBy));

  // 启动后台异步多拍前景与滚动巩固（160ms / 480ms / 950ms，不阻塞本次 HTTP 返回与下次点击）
  if (myGen === openGeneration) {
    scheduleBackgroundGuard(myGen, hit, isDir, dirNorm, normalized, fileName, false, itemCount);
  }

  const detail = {
    reused: false,
    retried,
    hwnd: hit.hwnd,
    fgOk,
    visible: Boolean(finalChk?.visible),
    cloaked: finalChk?.cloaked ?? -1,
    obscuredBy: finalChk?.obscuredBy || '',
    fgClass: finalChk?.fgClass || '',
    reasserted: Boolean(finalChk?.reasserted),
    selectedOk,
    ms: Date.now() - t0,
    statMs,
    wakeMs,
    spawnWaitMs,
    cloakWaitMs,
    selectMs
  };
  appendOpenLog({ path: normalized, ok: true, ...detail });
  return detail;
}

process.on('exit', () => {
  if (revealProc) {
    try { revealProc.kill(); } catch {}
  }
});

function runNodeScript(scriptPath, args = [], cwd = PORTAL_ROOT) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      {cwd,windowsHide:true,maxBuffer:32*1024*1024,timeout:600000},
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr || err.message));
        } else {
          resolve(stdout);
        }
      }
    );
  });
}

// 专项工作台只写本次请求涉及的字段。最后一项取消时仍保留该字段的删除时间。
function saveAssetPatch(db, key, categoryId, title, changes, existing) {
  const music = categoryId === 'music_track';
  const before = music ? extractMusicMarkView(existing) : extractGalleryMarkView(existing);
  const patch = { categoryId, titleSnapshot: title || existing?.titleSnapshot || '' };
  if (changes.starred !== undefined) patch.starred = Boolean(changes.starred);
  if (changes.note !== undefined) patch.note = String(changes.note ?? '').slice(0, 4000);
  if (music && changes.rating !== undefined) {
    const n = Number(changes.rating);
    patch.rating = Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n) : null;
  }
  if (changes.tags !== undefined) {
    const tags = music ? normalizeMusicTags(changes.tags) : normalizeGalleryTags(changes.tags);
    if (JSON.stringify(tags) !== JSON.stringify(before.tags)) {
      patch.lastPosition = tags.length ? { galleryTags: tags } : null;
    }
  }
  for (const field of ['starred', 'rating', 'note']) {
    if (patch[field] === before[field]) delete patch[field];
  }
  const changed = ['starred', 'rating', 'note', 'lastPosition'].some(k => patch[k] !== undefined);
  const saved = changed ? db.upsertUserMark(key, patch) : existing;
  const view = music ? extractMusicMarkView(saved) : extractGalleryMarkView(saved);
  return (music ? isEffectiveMusicMark(view) : isEffectiveGalleryMark(view)) ? view : null;
}

function computeMarkStats(marksList = []) {
  const stats = {
    total: 0,
    watching: 0,
    completed: 0,
    on_hold: 0,
    starred: 0,
    noted: 0,
    recent: 0
  };
  for (const m of marksList) {
    if (!isEffectiveUserMark(m)) continue;
    stats.total++;
    if (m.status === 'watching') stats.watching++;
    else if (m.status === 'completed') stats.completed++;
    else if (m.status === 'on_hold') stats.on_hold++;
    if (m.starred) stats.starred++;
    if (m.note && m.note.trim()) stats.noted++;
    if (m.lastOpenedAtMs) stats.recent++;
  }
  return stats;
}

function toEffectiveMarksMap(marksList = []) {
  const map = {};
  for (const m of marksList) {
    if (isEffectiveUserMark(m)) {
      map[m.workKey] = m;
    }
  }
  return map;
}

async function inspectCandidateDriveRoot(rootPath,privacyCfg={}){
  const detectedDirs = [];
  let suggestedPreset = 'media-overflow';
  try {
    const {entries:raw}=await sendRevealCommand({op:'list-dir',dirNorm:rootPath,skipHidden:true,skipSystem:true,maxItems:80},5000);
    const entries=Array.isArray(raw)?raw:(raw?[raw]:[]);
    let compHits = 0;
    let mediaHits = 0;
    let mangaHits = 0;
    for (const d of entries) {
      if(!d.isDir)continue;
      const name=d.rawName||'';
      if (!name || name.startsWith('.') || name.startsWith('$')) continue;
      const full = path.win32.join(rootPath, name);
      if (isPrivacyPath(full, privacyCfg)) continue;
      if (detectedDirs.length < 8) detectedDirs.push(name);
      if (/^(?:1\.?游戏|2\.?影视|3\.?音乐|4\.?文学|5\.?漫画|6\.?图片|7\.?照片|9\.?知识|10\.?工具包|11\.?备份)/i.test(name)) {
        compHits++;
      }
      if (/^(?:\d+[.．、]?\s*)?(?:电影|电视剧|动漫|收藏的视频|剧集|影视)/i.test(name)) {
        mediaHits++;
      }
      if (/漫画|manga|comic/i.test(name)) {
        mangaHits++;
      }
    }
    if (compHits >= 2) {
      suggestedPreset = 'comprehensive';
    } else if (mangaHits >= 1 && mediaHits === 0) {
      suggestedPreset = 'manga-overflow';
    } else {
      suggestedPreset = 'media-overflow';
    }
  } catch {
    // 目录不可读时保持默认预设
  }
  return { detectedDirs, suggestedPreset };
}

function mergeAdoptedSourcesIntoConfig(cfg, candidate, identity, preset) {
  const next = JSON.parse(JSON.stringify(cfg || {}));
  if (!Array.isArray(next.drives)) next.drives = [];
  if (!Array.isArray(next.categories)) next.categories = [];

  const driveEntry = {
    id: candidate.driveLetter || identity.diskUid,
    diskUid: identity.diskUid,
    root: candidate.root,
    volumeLabel: candidate.volumeLabel || '',
    volumeSerial: candidate.volumeSerial || '',
    label: identity.label,
    role: preset
  };
  const existingIdx = next.drives.findIndex((d) => d && d.diskUid === identity.diskUid);
  if (existingIdx >= 0) {
    next.drives[existingIdx] = driveEntry;
  } else {
    next.drives.push(driveEntry);
  }

  const presetSources = buildAdoptedDiskPreset({ diskUid: identity.diskUid, preset });
  let addedSources = 0;
  for (const src of presetSources) {
    const cat = next.categories.find((c) => c && c.id === src.categoryId);
    if (!cat) continue;
    if (!Array.isArray(cat.sources)) cat.sources = [];
    const { categoryId: _ignore, ...sourceDef } = src;
    if(sourceDef.path && !fs.existsSync(path.join(candidate.root,sourceDef.path)))continue;
    if (candidate.driveLetter) {
      sourceDef.drive = candidate.driveLetter;
    }
    const normSrcPath = String(sourceDef.path || '').toLowerCase();
    const dup = cat.sources.some(
      (s) => s && s.diskUid === identity.diskUid && String(s.path || '').toLowerCase() === normSrcPath && s.strategy === sourceDef.strategy
    );
    if (!dup) {
      cat.sources.push(sourceDef);
      addedSources++;
    }
  }
  return { nextConfig: next, addedSources };
}

function probeConfiguredPlayers(rawPlayersCfg = {}, { bypassCache = false, portalRoot = PORTAL_ROOT, primaryPortalDir = '' } = {}) {
  const result = {};
  for (const slot of VALID_PLAYER_SLOTS) {
    const def = DEFAULT_PLAYERS_CONFIG[slot];
    const cfgSlot = (rawPlayersCfg && typeof rawPlayersCfg[slot] === 'object' && rawPlayersCfg[slot]) || {};
    const label = String(cfgSlot.label || def.label || slot).trim() || slot;
    const rawCandidates = Array.isArray(cfgSlot.candidates) ? cfgSlot.candidates : [];
    const candidates = expandPlayerCandidatePaths(rawCandidates, { portalRoot, primaryPortalDir });
    let resolvedExe = '';
    const mismatchedCandidates = [];
    for (let idx = 0; idx < candidates.length; idx++) {
      const rawCand = candidates[idx];
      const norm = normalizeLocalWinPath(typeof rawCand === 'string' ? rawCand : '');
      if (!norm) continue;
      if (path.win32.extname(norm).toLowerCase() !== '.exe') continue;
      try {
        const realPath = normalizeLocalWinPath(fs.realpathSync.native(norm));
        if (!realPath || path.win32.extname(realPath).toLowerCase() !== '.exe') continue;
        const st = fs.statSync(realPath, { bigint: true });
        if (!st.isFile()) continue;
        const fileIdentity = [realPath.toLowerCase(), String(st.dev), String(st.ino), String(st.size), String(st.mtimeMs), String(st.ctimeMs)].join('|');
        if (cfgSlot.sha256) {
          let actualSha;
          if (bypassCache) {
            actualSha = hash(fs.readFileSync(realPath)).toUpperCase();
            playerDigests.set(fileIdentity, actualSha);
          } else {
            if (!playerDigests.has(fileIdentity)) {
              playerDigests.set(fileIdentity, hash(fs.readFileSync(realPath)).toUpperCase());
            }
            actualSha = playerDigests.get(fileIdentity).toUpperCase();
          }
          if (actualSha !== String(cfgSlot.sha256).toUpperCase()) {
            mismatchedCandidates.push({
              candidateIndex: idx,
              fileName: path.win32.basename(realPath),
              realPath,
              sha256: actualSha,
              fileIdentity
            });
            continue;
          }
        }
        resolvedExe = realPath;
        break;
      } catch {}
    }
    const uniqueMismatchShas = new Set(mismatchedCandidates.map((c) => c.sha256));
    const firstMismatch = mismatchedCandidates[0] || null;
    result[slot] = {
      key: slot,
      label,
      available: Boolean(resolvedExe),
      exePath: resolvedExe,
      hashMismatch: Boolean(!resolvedExe && mismatchedCandidates.length > 0),
      ambiguousCandidates: Boolean(!resolvedExe && uniqueMismatchShas.size > 1),
      mismatchedExe: resolvedExe ? '' : (firstMismatch?.realPath || ''),
      mismatchedSha256: resolvedExe ? '' : (firstMismatch?.sha256 || ''),
      mismatchedCandidates: resolvedExe ? [] : mismatchedCandidates
    };
  }
  return result;
}

function toPublicPlayersView(playersMap = {}) {
  const pub = {};
  for (const slot of VALID_PLAYER_SLOTS) {
    const p = playersMap[slot];
    pub[slot] = {
      label: p?.label || DEFAULT_PLAYERS_CONFIG[slot].label,
      available: Boolean(p?.available),
      hashMismatch: Boolean(p?.hashMismatch)
    };
  }
  return pub;
}

/**
 * 校验原生媒体 GET/HEAD 请求（<audio> / <img> / <iframe pdf>）：
 * - 允许携带匹配当前会话的 token（X-Portal-Token 或 ?token=...），且非外网 Origin；
 * - 或允许来自当前服务同源本机回环 Origin / Referer（http://127.0.0.1:<port> 等），
 *   且 Sec-Fetch-Site 非跨站，彻底防外网页面借 <img/audio> 探盘或 Referrer-Policy:no-referrer 绕过。
 */
export function isAuthorizedMediaGetRequest({
  host = '',
  origin = '',
  referer = '',
  secFetchSite = '',
  token = '',
  expectedToken = '',
  serverPort = 0
} = {}) {
  if (!isAllowedHost(host)) return false;
  if (origin && !isAllowedOrigin(origin)) return false;

  const hasValidToken = Boolean(expectedToken && token && String(token) === String(expectedToken));
  if (hasValidToken) return true;

  if (origin === 'null') return false;

  const sfs = String(secFetchSite || '').trim().toLowerCase();
  if (sfs && sfs !== 'same-origin') return false;

  const matchesServerLoopback = (rawUrl) => {
    if (!rawUrl) return false;
    try {
      const u = new URL(String(rawUrl));
      if(u.origin!=='http://'+host)return false;
      if (serverPort > 0) {
        const effPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        if (effPort !== Number(serverPort)) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  if (origin && matchesServerLoopback(origin)) return true;
  if (referer && matchesServerLoopback(referer)) return true;
  return false;
}

/**
 * 解析单区间 HTTP Range 头（RFC 9110）
 */
export function parseSingleByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return { kind: 'full' };
  const raw = String(rangeHeader).trim();
  const m = raw.match(/^bytes=(\d*)-(\d*)$/i);
  if (!m || totalSize <= 0) {
    return { kind: 'unsatisfiable' };
  }
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) {
    return { kind: 'unsatisfiable' };
  }
  let start = 0;
  let end = totalSize - 1;
  if (!startStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { kind: 'unsatisfiable' };
    }
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(Number(endStr), totalSize - 1) : (totalSize - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'partial', start, end, length: end - start + 1 };
}

const VENDOR_PDFJS_MIME_MAP = Object.freeze({
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.icc': 'application/vnd.iccprofile',
  '.json': 'application/json; charset=utf-8'
});

function hasLocalPdfJsRuntime(portalRoot) {
  try {
    const base = path.join(portalRoot, 'vendor', 'pdfjs');
    return fs.existsSync(path.join(base, 'pdf.min.mjs')) && fs.existsSync(path.join(base, 'pdf.worker.min.mjs'));
  } catch {
    return false;
  }
}

function resolveSafeVendorPdfJsFile(portalRoot, rawRelPath) {
  const raw = String(rawRelPath || '');
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw Object.assign(new Error('非法静态资源路径'), { statusCode: 400 });
  }
  let decoded = '';
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('静态资源路径编码无效'), { statusCode: 400 });
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('/') || /^[a-zA-Z]:/.test(decoded)) {
    throw Object.assign(new Error('非法静态资源路径'), { statusCode: 403 });
  }
  const segs = decoded.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    throw Object.assign(new Error('静态资源路径越界'), { statusCode: 403 });
  }
  const ext = path.extname(segs[segs.length - 1]).toLowerCase();
  const mime = VENDOR_PDFJS_MIME_MAP[ext];
  if (!mime) {
    throw Object.assign(new Error('该文件类型不在离线 PDF.js 静态资源白名单内'), { statusCode: 403 });
  }
  const vendorRoot = path.resolve(portalRoot, 'vendor', 'pdfjs');
  if (!fs.existsSync(vendorRoot)) {
    throw Object.assign(new Error('离线 PDF.js 运行时未部署'), { statusCode: 404 });
  }
  const realRoot = fs.realpathSync.native(vendorRoot);
  const candidate = path.resolve(realRoot, ...segs);
  if (!isPathWithinRoot(candidate, realRoot)) {
    throw Object.assign(new Error('静态资源路径越界'), { statusCode: 403 });
  }
  if (!fs.existsSync(candidate)) {
    throw Object.assign(new Error('静态资源不存在'), { statusCode: 404 });
  }
  const realFile = fs.realpathSync.native(candidate);
  if (!isPathWithinRoot(realFile, realRoot)) {
    throw Object.assign(new Error('拒绝重解析点逃逸访问'), { statusCode: 403 });
  }
  const st = fs.statSync(realFile);
  if (!st.isFile()) {
    throw Object.assign(new Error('目标不是可读文件'), { statusCode: 404 });
  }
  return { realFile, mime, size: Number(st.size || 0) };
}

function setMediaCorsHeaders(req, res, allowNullOrigin = false) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (isLoopbackHttpOrigin(origin) || (origin === 'null' && allowNullOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Portal-Token, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length, X-Portal-Media');
    res.setHeader('Vary', 'Origin');
  }
}

async function streamAuthorizedFileWithRange(req, res, {
  realPath,
  mime,
  contentDisposition = '',
  cacheControl = 'private, no-store',
  allowNullOrigin = false,
  extraHeaders = null
}) {
  const stat = await fs.promises.stat(realPath);
  if(res.destroyed||res.writableEnded)return;
  const totalSize = Number(stat.size || 0);
  const parsedRange = parseSingleByteRange(req.headers.range, totalSize);

  setMediaCorsHeaders(req, res, allowNullOrigin);
  const baseHeaders = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff'
  };
  if (contentDisposition) {
    baseHeaders['Content-Disposition'] = contentDisposition;
  }
  if (extraHeaders && typeof extraHeaders === 'object') {
    Object.assign(baseHeaders, extraHeaders);
  }

  if (parsedRange.kind === 'unsatisfiable') {
    res.writeHead(416, {
      ...baseHeaders,
      'Content-Range': `bytes */${totalSize}`,
      'Content-Length': 0
    });
    res.end();
    return;
  }

  if (parsedRange.kind === 'partial') {
    const { start, end, length } = parsedRange;
    const headers = {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': length
    };
    if (req.method === 'HEAD') {
      res.writeHead(206, headers);
      res.end();
      return;
    }
    res.writeHead(206, headers);
    const stream = fs.createReadStream(realPath, { start, end, highWaterMark: 64 * 1024 });
    pipeFileStreamSafely(req, res, stream);
    return;
  }

  const headers = {
    ...baseHeaders,
    'Content-Length': totalSize
  };
  if (req.method === 'HEAD' || totalSize === 0) {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(realPath, { highWaterMark: 64 * 1024 });
  pipeFileStreamSafely(req, res, stream);
}

function pipeFileStreamSafely(req, res, stream) {
  if(res.destroyed||res.writableEnded||req.aborted){stream.destroy();return;}
  pipeline(stream,res,err=>{if(err&&!res.destroyed)res.destroy();});
}

/**
 * 限制上限安全读取文本文件（绝不整文件读入内存），自动处理 UTF-8 截断与 GB18030 转码
 */
export async function readTextFileLimited(realPath, maxBytes = DEFAULT_TEXT_MAX_BYTES) {
  const limit = Math.max(1024, Math.min(Number(maxBytes || DEFAULT_TEXT_MAX_BYTES), 1024 * 1024));
  const stat = await fs.promises.stat(realPath);
  const totalBytes = Number(stat.size || 0);
  const toRead = Math.min(totalBytes, limit);
  const truncated = totalBytes > limit;

  if (toRead <= 0) {
    return { text: '', totalBytes, readBytes: 0, truncated: false };
  }

  const fh = await fs.promises.open(realPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const actualBuf = offset === toRead ? buf : buf.subarray(0, offset);
    const text = decodeTextBufferSmart(actualBuf, { truncated });
    return { text, totalBytes, readBytes: offset, truncated };
  } finally {
    await fh.close();
  }
}

/**
 * 流式统计 B 站/本地 XML 弹幕文件中 `<d ` 弹幕标签条数（跨 chunk 滑动窗口精确计数，防内存爆涨）
 */
export async function countXmlDanmaku(xmlRealPath,{maxScanBytes=MAX_DANMAKU_XML_BYTES,signal}={}){
  const stat = await fs.promises.stat(xmlRealPath);
  const fileSize = Number(stat.size || 0);
  if (fileSize <= 0) return { count: 0, scannedBytes: 0, truncated: false };

  // 先探测前 2 字节 BOM 判断是否为 UTF-16
  let utf16Encoding = '';
  if (fileSize >= 2) {
    const fh = await fs.promises.open(xmlRealPath, 'r');
    try {
      const head = Buffer.allocUnsafe(2);
      const { bytesRead } = await fh.read(head, 0, 2, 0);
      if (bytesRead >= 2) {
        if (head[0] === 0xff && head[1] === 0xfe) utf16Encoding = 'utf-16le';
        else if (head[0] === 0xfe && head[1] === 0xff) utf16Encoding = 'utf-16be';
      }
    } finally {
      await fh.close();
    }
  }

  if (utf16Encoding && fileSize <= 2) {
    return { count: 0, scannedBytes: 0, truncated: false };
  }

  const limit = Math.max(64 * 1024, Number(maxScanBytes || MAX_DANMAKU_XML_BYTES));
  const truncated = fileSize > limit;
  const scanEnd = Math.min(fileSize, limit) - 1;

  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(xmlRealPath, {
      signal,
      start: utf16Encoding ? 2 : 0,
      end: scanEnd,
      highWaterMark: 64 * 1024
    });
    const decoder = utf16Encoding ? new TextDecoder(utf16Encoding) : null;
    const tagRe = /<d[ \t\r\n]/gi;
    let carry = '';
    let count = 0;
    let scannedBytes = 0;

    stream.on('data', (chunk) => {
      scannedBytes += chunk.length;
      const piece = decoder ? decoder.decode(chunk, { stream: true }) : chunk.toString('latin1');
      const windowStr = carry + piece;
      tagRe.lastIndex = 0;
      while (tagRe.exec(windowStr) !== null) {
        count++;
      }
      carry = windowStr.length >= 2 ? windowStr.slice(-2) : windowStr;
    });

    stream.on('error', (err) => {
      if (!stream.destroyed) stream.destroy();
      reject(err);
    });

    stream.on('end', () => {
      if (decoder) {
        const tail = decoder.decode();
        if (tail) {
          const windowStr = carry + tail;
          tagRe.lastIndex = 0;
          while (tagRe.exec(windowStr) !== null) count++;
        }
      }
      resolve({ count, scannedBytes, truncated });
    });
  });
}

const COMPANION_ALT_SUFFIXES = [
  '', '.danmaku', '.弹幕', '.zh', '.zh-cn', '.zh-tw', '.chs', '.cht', '.sc', '.tc', '.cn', '.jp', '.ja', '.en', '.eng'
];

/**
 * 在同目录中查找与已授权主媒体文件同名的伴随文件（兼容 expandSubtreeOf / music 等无父目录白名单的文件级条目）
 * 严格执行：同目录精确同名校验 + 隐私规则拦截 + realpath 防软链逃逸出当前目录 + Win32 Hidden/System 属性复核
 */
async function findAuthorizedCompanionFile(anchorRealPath, extsPriority = [], ctx) {
  const dir = normalizeLocalWinPath(path.win32.dirname(anchorRealPath));
  if (!dir) return null;
  const base = path.win32.basename(anchorRealPath);
  const ext = path.extname(base);
  const rawStem = ext ? base.slice(0, -ext.length) : base;
  const stemLower = rawStem.toLowerCase();
  if (!stemLower) return null;

  let dirents;
  try {
    dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const privacyCfg = ctx ? ctx.privacyConfig : PRIVACY_CONFIG;
  const skipHidden = ctx ? ctx.skipHidden : SKIP_HIDDEN;
  const skipSystem = ctx ? ctx.skipSystem : SKIP_SYSTEM;

  let realDir = dir;
  try {
    realDir = normalizeLocalWinPath(await fs.promises.realpath(dir)) || dir;
  } catch {}
  const realDirLower = realDir.toLowerCase();

  const extLowerList = extsPriority.map((e) => e.toLowerCase());
  const candidates = [];
  for (const targetExt of extLowerList) {
    for (const suffix of COMPANION_ALT_SUFFIXES) {
      const wantedLower = `${stemLower}${suffix}${targetExt}`;
      const hit = dirents.find((d) => d && !d.isDirectory() && String(d.name || '').toLowerCase() === wantedLower);
      if (hit) {
        candidates.push(path.win32.join(dir, hit.name));
      }
    }
  }

  for (const candPath of candidates) {
    try {
      const normCand = normalizeLocalWinPath(candPath);
      if (!normCand || isPrivacyPath(normCand, privacyCfg)) continue;
      const st = await fs.promises.stat(normCand);
      if (!st.isFile()) continue;

      const realCand = normalizeLocalWinPath(await fs.promises.realpath(normCand));
      if (!realCand || isPrivacyPath(realCand, privacyCfg)) continue;
      // 强制锁定伴随文件真实路径必须仍位于锚点主文件的同一物理父目录，阻断同名符号链接跨目录逃逸
      if(path.win32.dirname(realCand).toLowerCase()!==realDirLower||realCand.toLowerCase()!==normCand.toLowerCase())continue;

      const attrRes = await sendRevealCommand({
        op: 'check-attr',
        targetPath: realCand,
        rootPath: resolveCheckAttrRoot(realCand, ctx),
        skipHidden,
        skipSystem
      }, 3000);
      if(!attrRes?.exists||attrRes.blocked)continue;

      return {
        path: normCand,
        realPath: realCand,
        type: 'file',
        name: path.win32.basename(normCand),
        drive: normCand.slice(0, 1).toUpperCase()
      };
    } catch {
      // 命中隐私/隐藏/越界符号链接则安全跳过
    }
  }
  return null;
}

async function listSafeDirEntriesNative(dirNorm, ctx) {
  const rawRes = await sendRevealCommand({
    op: 'list-dir',
    dirNorm,
    skipHidden: ctx.skipHidden,
    skipSystem: ctx.skipSystem,
    maxItems: 5000
  }, 8000);
  if(rawRes?.truncated)throw Object.assign(Error('本目录超过 5000 项，请分目录阅读'),{statusCode:413});
  const rawField = rawRes?.entries;
  const rawList = Array.isArray(rawField) ? rawField : (rawField ? [rawField] : []);
  const placeholderSet = new Set(
    (ctx.privacyConfig?.ignorePlaceholderNames || []).map((s) => String(s).toLowerCase())
  );

  const safe = [];
  for (const e of rawList) {
    if (!e || !e.rawName || !e.fullPath) continue;
    if (placeholderSet.has(String(e.rawName).toLowerCase())) continue;
    if (isPrivacyPath(e.fullPath, ctx.privacyConfig)) continue;
    safe.push({
      rawName: e.rawName,
      fullPath: e.fullPath,
      isDir: Boolean(e.isDir),
      isFile: !e.isDir,
      sizeBytes: Number(e.sizeBytes || 0),
      mtimeMs: Number(e.mtimeMs || 0)
    });
  }
  return safe;
}

async function listSafeDirImages(dirRealPath, ctx) {
  const entries = await listSafeDirEntriesNative(dirRealPath, ctx);
  const images = [];
  for (const e of entries) {
    if (!e.isFile) continue;
    const ext = path.extname(e.rawName).toLowerCase();
    if (!MANGA_IMAGE_EXTS.has(ext)) continue;
    images.push({
      name: e.rawName,
      fileName: e.rawName,
      fullPath: e.fullPath,
      ext,
      mime: IMAGE_MIME_MAP[ext],
      sizeBytes: e.sizeBytes
    });
  }
  images.sort((a, b) => winNaturalCompare(a.name, b.name));
  return images;
}

async function collectMangaVolumes(rootTarget, ctx, { includePageCounts = false, maxScanDirs = 1500, maxVolumes = 2000 } = {}) {
  const volumes = [];
  const visitedDirs = new Set([rootTarget.realPath.toLowerCase()]);
  const MAX_DEPTH = 5;
  let scannedDirs = 0;

  const walk = async (curDir, depth) => {
    if(depth>MAX_DEPTH||scannedDirs>=maxScanDirs||volumes.length>=maxVolumes)throw Object.assign(Error('目录层级或卷数超限，请选择子目录'),{statusCode:413});
    scannedDirs++;
    const entries = await listSafeDirEntriesNative(curDir, ctx);

    const zipFiles = [];
    const pdfFiles = [];
    const extArchives = [];
    const imageFiles = [];
    const subDirs = [];

    for (const e of entries) {
      if (e.isDir) {
        subDirs.push(e);
        continue;
      }
      const ext = path.extname(e.rawName).toLowerCase();
      if (MANGA_ZIP_EXTS.has(ext)) zipFiles.push({ ...e, ext });
      else if (ext === '.pdf') pdfFiles.push({ ...e, ext });
      else if (MANGA_EXTERNAL_ARCHIVE_EXTS.has(ext)) extArchives.push({ ...e, ext });
      else if (MANGA_IMAGE_EXTS.has(ext)) imageFiles.push({ ...e, ext });
    }

    zipFiles.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));
    pdfFiles.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));
    extArchives.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));
    imageFiles.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));
    subDirs.sort((a, b) => winNaturalCompare(a.rawName, b.rawName));

    const hasOtherVolumes = zipFiles.length > 0 || pdfFiles.length > 0 || extArchives.length > 0 || subDirs.length > 0;
    const makeRel = (fullPath) => {
      const rel = path.win32.relative(rootTarget.realPath, fullPath);
      return normalizeRelPath(rel) || '';
    };

    // 裸图分卷：无其他分卷时 >=1 张即算一卷；与压缩包/子目录并存时忽略 1~2 张封面图，>=3 张才作散图卷
    if (imageFiles.length >= (hasOtherVolumes ? 3 : 1)) {
      const rel = makeRel(curDir);
      const totalImgBytes = imageFiles.reduce((acc, im) => acc + im.sizeBytes, 0);
      volumes.push({
        kind: 'images',
        readable: true,
        name: rel ? path.win32.basename(curDir) : rootTarget.name,
        relPath: rel,
        path: curDir,
        ext: '',
        sizeBytes: totalImgBytes,
        pageCount: imageFiles.length
      });
    }

    for (const f of zipFiles) {
      volumes.push({
        kind: 'zip',
        readable: true,
        name: f.rawName.slice(0, -f.ext.length),
        rawName: f.rawName,
        relPath: makeRel(f.fullPath),
        path: f.fullPath,
        ext: f.ext,
        sizeBytes: f.sizeBytes,
        pageCount: null
      });
    }

    for (const f of pdfFiles) {
      volumes.push({
        kind: 'pdf',
        readable: true,
        name: f.rawName.slice(0, -f.ext.length),
        rawName: f.rawName,
        relPath: makeRel(f.fullPath),
        path: f.fullPath,
        ext: f.ext,
        sizeBytes: f.sizeBytes,
        pageCount: null
      });
    }

    for (const f of extArchives) {
      volumes.push({
        kind: 'archive-external',
        readable: false,
        recommendedPlayer: 'manga',
        name: f.rawName.slice(0, -f.ext.length),
        rawName: f.rawName,
        relPath: makeRel(f.fullPath),
        path: f.fullPath,
        ext: f.ext,
        sizeBytes: f.sizeBytes,
        pageCount: null
      });
    }

    for (const sd of subDirs) {
      let realSub = '';
      try {
        realSub = normalizeLocalWinPath(await fs.promises.realpath(sd.fullPath));
      } catch {
        continue;
      }
      if (!realSub || !isPathWithinRoot(realSub, rootTarget.realPath)) continue;
      if (isPrivacyPath(realSub, ctx.privacyConfig)) continue;
      const key = realSub.toLowerCase();
      if (visitedDirs.has(key)) continue;
      visitedDirs.add(key);
      await walk(realSub, depth + 1);
    }
  };

  await walk(rootTarget.realPath, 0);

  if (includePageCounts || volumes.length === 1) {
    for (const vol of volumes) {
      if (vol.kind === 'zip') {
        try {
          const toc = await listZipImagePages(vol.path);
          vol.pageCount = toc.pageCount;
        } catch {
          vol.pageCount = null;
        }
      }
    }
  }

  return volumes.sort((a,b)=>winNaturalCompare(a.relPath||a.rawName,b.relPath||b.rawName));
}

/**
 * 推算同目录下当前媒体文件的上一集 / 下一集（按 Windows 自然排序与伴随文件归并后序列）
 */
async function resolveAdjacentEpisodes(target, playerSlot, ctx) {
  if (target.type !== 'file') {
    return { nextEpisode: null, prevEpisode: null, episodeIndex: -1, totalEpisodes: 0 };
  }
  const dirPath = path.win32.dirname(target.realPath);
  const safeEntries = await listSafeDirEntriesNative(dirPath, ctx);
  const curCfg = ctx.readConfig();
  const compRules = Array.isArray(curCfg.companions?.rules) && curCfg.companions.rules.length > 0
    ? curCfg.companions.rules
    : COMPANION_RULES;
  const merged = (curCfg.companions?.enabled !== false)
    ? groupCompanionFiles(safeEntries, compRules).entries
    : safeEntries;

  const targetExt = path.extname(target.realPath).toLowerCase();
  const matchesSlotExt = (ext) => {
    if (playerSlot === 'audio') return AUDIO_EXTS.has(ext);
    if (playerSlot === 'video') return VIDEO_EXTS.has(ext);
    if (playerSlot === 'manga') {
      return MANGA_ZIP_EXTS.has(ext) || ext === '.pdf' || MANGA_EXTERNAL_ARCHIVE_EXTS.has(ext);
    }
    return ext === targetExt;
  };

  const siblings = merged
    .filter((e) => {
      if (!e.isFile || !matchesSlotExt(path.extname(e.rawName).toLowerCase())) return false;
      const normSib = normalizeLocalWinPath(e.fullPath);
      return Boolean(normSib && findMatchingAllowedRoot(normSib, ctx));
    })
    .sort((a, b) => winNaturalCompare(a.rawName, b.rawName));

  const targetBaseLower = path.win32.basename(target.realPath).toLowerCase();
  const idx = siblings.findIndex((e) => e.rawName.toLowerCase() === targetBaseLower);
  if (idx < 0) {
    return { nextEpisode: null, prevEpisode: null, episodeIndex: -1, totalEpisodes: siblings.length };
  }

  const indexedByLowerPath = new Map();
  for (const entry of ctx.itemWhitelist.values()) {
    if (entry && entry.type === 'file' && entry.normPath) {
      indexedByLowerPath.set(entry.normPath.toLowerCase(), entry);
    }
  }

  const formatEp = (entry) => {
    if (!entry) return null;
    const ext = path.extname(entry.rawName);
    const normFull = normalizeLocalWinPath(entry.fullPath) || entry.fullPath;
    const indexed = indexedByLowerPath.get(normFull.toLowerCase()) || null;
    return {
      id: indexed ? indexed.id : '',
      workKey: indexed ? indexed.workKey : '',
      name: indexed?.name || (ext ? entry.rawName.slice(0, -ext.length) : entry.rawName),
      rawName: entry.rawName,
      path: entry.fullPath,
      ext: ext.toLowerCase(),
      sizeBytes: entry.sizeBytes
    };
  };

  return {
    nextEpisode: idx + 1 < siblings.length ? formatEp(siblings[idx + 1]) : null,
    prevEpisode: idx > 0 ? formatEp(siblings[idx - 1]) : null,
    episodeIndex: idx,
    totalEpisodes: siblings.length
  };
}

function isSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function launchWallpaperEngineProject(exePath, projectJsonPath, logPath = OPEN_LOG_PATH, options = {}) {
  const normExe = path.win32.normalize(exePath);
  const normProj = path.win32.normalize(projectJsonPath);
  const resolved = ensureAsciiWallpaperProjectPath(normProj, options);
  const effectiveProj = resolved.projectPath;
  const args = ['-control', 'openWallpaper', '-file', effectiveProj];
  if (typeof options.playInWindow === 'string' && options.playInWindow.trim()) {
    args.push('-playInWindow', options.playInWindow.trim());
    if (Number.isFinite(options.width) && options.width > 0) args.push('-width', String(Math.round(options.width)));
    if (Number.isFinite(options.height) && options.height > 0) args.push('-height', String(Math.round(options.height)));
    if (Number.isFinite(options.x)) args.push('-x', String(Math.round(options.x)));
    if (Number.isFinite(options.y)) args.push('-y', String(Math.round(options.y)));
  }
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
  try {
    appendOpenDebugLog({
      ts: new Date().toISOString(),
      action: 'wallpaper-engine',
      exe: normExe,
      target: normProj,
      effectiveTarget: effectiveProj,
      bridged: resolved.bridged,
      pid: launchedPid
    }, logPath);
  } catch {}
  return {
    kind: 'wallpaper-engine',
    launched: true,
    exePath: normExe,
    projectPath: normProj,
    effectiveProjectPath: effectiveProj,
    bridged: resolved.bridged,
    pid: launchedPid
  };
}

const BOOKLET_IMAGE_EXTS = new Set(['.tif', '.tiff', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif']);
const BOOKLET_TIFF_EXTS = new Set(['.tif', '.tiff']);
const BOOKLET_ALL_EXTS = new Set([...BOOKLET_IMAGE_EXTS, '.pdf']);
const bookletTiffInFlight = new Map();

/**
 * 纯 Node.js 快速识别光盘镜像（.iso）属于 DVD（VIDEO_TS）还是蓝光（BDMV）。
 * 读取文件头部 4 MiB（同时匹配 ASCII 与 UDF 16-bit OSTA CS0 编码目录名），零子进程、零弹窗。
 */
export function detectOpticalDiscIsoType(isoPath) {
  if (!isoPath) return 'unknown';
  let fd = -1;
  try {
    fd = fs.openSync(isoPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return 'unknown';
    const probeSize = Math.min(st.size, 4 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(probeSize);
    const bytesRead = fs.readSync(fd, buf, 0, probeSize, 0);
    const slice = bytesRead < probeSize ? buf.subarray(0, bytesRead) : buf;
    const raw = slice.toString('latin1');
    const hasBluray =
      raw.includes('BDMV') ||
      raw.includes('\x00B\x00D\x00M\x00V') ||
      raw.includes('B\x00D\x00M\x00V');
    if (hasBluray) return 'bluray';
    const hasDvd =
      raw.includes('VIDEO_TS') ||
      raw.includes('\x00V\x00I\x00D\x00E\x00O\x00_\x00T\x00S') ||
      raw.includes('V\x00I\x00D\x00E\x00O\x00_\x00T\x00S');
    if (hasDvd) return 'dvd';
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * 构建外部专业播放器启动参数：
 * 当用 mpv.net / mpv 播放 .iso 光盘镜像时，自动识别 DVD / Blu-ray 并通过
 * --dvd-device=<iso> dvd:// 或 --bluray-device=<iso> bd:// 直接拉起，
 * 跳过 mpv.net 默认英文 Yes/No 弹窗，避免误选蓝光导致 DVD 瞬间闪退。
 */
export function buildExternalPlayerArgs(exePath, targetPath, opts = {}) {
  const normExe = path.win32.normalize(String(exePath || ''));
  const normTarget = path.win32.normalize(String(targetPath || ''));
  const procBase = path.win32.basename(normExe, path.win32.extname(normExe)).toLowerCase();
  const ext = path.extname(normTarget).toLowerCase();
  if (/^mpv(\.?net)?$/.test(procBase) && ext === '.iso') {
    const discType = opts.isoDiscType || detectOpticalDiscIsoType(normTarget);
    if (discType === 'dvd') {
      return { args: [`--dvd-device=${normTarget}`, 'dvd://'], discType: 'dvd' };
    }
    if (discType === 'bluray') {
      return { args: [`--bluray-device=${normTarget}`, 'bd://'], discType: 'bluray' };
    }
  }
  return { args: [normTarget], discType: null };
}

function listMusicBookletPagesSync(bkAbsDir, privacyConfig = {}) {
  let entries = [];
  try {
    entries = fs.readdirSync(bkAbsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => winNaturalCompare(a.name, b.name));
  const pages = [];
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const absPath = path.win32.join(bkAbsDir, ent.name);
    if (isPrivacyPath(absPath, privacyConfig)) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!BOOKLET_ALL_EXTS.has(ext)) continue;
    let st;
    try {
      st = fs.statSync(absPath);
      if (!st.isFile() || st.size <= 0) continue;
    } catch {
      continue;
    }
    pages.push({
      index: pages.length,
      name: ent.name,
      ext,
      sizeBytes: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      absPath,
      isTiff: BOOKLET_TIFF_EXTS.has(ext),
      isPdf: ext === '.pdf'
    });
  }
  return pages;
}

async function renderBookletTiffToJpegCached({ cacheKey, srcPath, dstPath, maxEdge = 2800 }) {
  if (fs.existsSync(dstPath)) return { ok: true, filePath: dstPath };
  const ffmpegExe = resolveFfmpegExe();
  if (!ffmpegExe) return { ok: false, reason: 'NO_FFMPEG' };

  const inflight = bookletTiffInFlight.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });
    const tmpDst = `${dstPath}.tmp-${process.pid}-${Date.now()}.jpg`;
    try {
      const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;
      const args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-i', srcPath,
        '-frames:v', '1',
        '-vf', vf,
        '-q:v', '2',
        tmpDst
      ];
      const ok = await new Promise((resolve) => {
        execFile(ffmpegExe, args, { timeout: 25000, windowsHide: true }, (err) => {
          resolve(!err && fs.existsSync(tmpDst) && fs.statSync(tmpDst).size > 0);
        });
      });
      if (!ok) return { ok: false, reason: 'FFMPEG_FAILED' };
      try {
        fs.renameSync(tmpDst, dstPath);
      } catch {
        fs.copyFileSync(tmpDst, dstPath);
        try { fs.unlinkSync(tmpDst); } catch {}
      }
      return { ok: true, filePath: dstPath };
    } finally {
      try { if (fs.existsSync(tmpDst)) fs.unlinkSync(tmpDst); } catch {}
    }
  })().finally(() => {
    bookletTiffInFlight.delete(cacheKey);
  });

  bookletTiffInFlight.set(cacheKey, task);
  return task;
}

/**
 * 拉起本机专业播放器（mpv.net / foobar2000 / NeeView）并复用桌面窗口置前护航
 */
async function launchWithExternalPlayer(exePath, targetPath, logPath = OPEN_LOG_PATH, opts = {}) {
  const myGen = ++openGeneration;
  const t0 = Date.now();
  const normExe = path.win32.normalize(exePath);
  const normTarget = path.win32.normalize(targetPath);
  const { args: launchArgs, discType } = buildExternalPlayerArgs(normExe, normTarget, opts);

  let beforeFgHwnd = 0;
  const beforeMap = new Map();
  try {
    const snap = await sendRevealCommand({ op: 'app-snapshot' }, 2500);
    beforeFgHwnd = Number(snap?.fgHwnd || 0);
    for (const w of normalizeSnapshotWindows(snap?.windows)) {
      if (w && w.hwnd) beforeMap.set(w.hwnd, w);
    }
  } catch {}

  const launchedPid = await new Promise((resolve, reject) => {
    const child = spawn(normExe, launchArgs, {
      cwd: path.win32.dirname(normExe),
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

  const launchedProcLower = path.win32.basename(normExe, path.win32.extname(normExe)).toLowerCase();
  const titleNeedles = buildFileTitleNeedles(normTarget);

  const pollStart = Date.now();
  const maxWaitMs = 5000;
  let picked = null;
  while (Date.now() - pollStart < maxWaitMs) {
    if (myGen !== openGeneration) {
      const detail = { kind: 'player', launched: true, superseded: true, hwnd: 0, fgOk: false, ms: Date.now() - t0 };
      appendOpenLog({ path: normTarget, playerExe: normExe, ok: true, ...detail }, logPath);
      return detail;
    }
    await sleep(60);
    if (myGen !== openGeneration) break;
    try {
      const snap = await sendRevealCommand({ op: 'app-snapshot' }, 2000);
      const wins = normalizeSnapshotWindows(snap?.windows);
      picked = pickLaunchedWindow(wins, beforeMap, {
        beforeFgHwnd,
        launchedPid,
        launchedProcLower,
        assocProcLower: launchedProcLower,
        assocFriendlyLower: '',
        assocAppIdLower: '',
        titleNeedles,
        elapsedMs: Date.now() - pollStart
      });
      if (picked) break;
    } catch {
      break;
    }
  }

  const findMs = Date.now() - pollStart;
  if (!picked || !picked.win || !picked.win.hwnd || myGen !== openGeneration) {
    const detail = { kind: 'player', launched: true, hwnd: 0, fgOk: false, launchedPid, findMs, ms: Date.now() - t0 };
    appendOpenLog({ path: normTarget, playerExe: normExe, ok: true, ...detail }, logPath);
    return detail;
  }

  const hit = picked.win;
  const cloakStart = Date.now();
  if (!hit.isVisible && !hit.isMinimized) {
    while (Date.now() - cloakStart < 1500 && myGen === openGeneration) {
      await sleep(50);
      try {
        const chk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: false }, 1500);
        if (chk && chk.visible) break;
      } catch {
        break;
      }
    }
  }

  let actRes = null;
  try {
    actRes = await sendRevealCommand({ op: 'activate', hwnd: hit.hwnd, forceZOrder: true }, 2500);
  } catch {}

  let finalChk = actRes;
  if (myGen === openGeneration) {
    try {
      finalChk = await sendRevealCommand({ op: 'check-fg', hwnd: hit.hwnd, reassert: true }, 2000);
    } catch {}
  }

  if (myGen === openGeneration) {
    scheduleLaunchForegroundGuard(myGen, hit.hwnd);
  }

  const detail = {
    kind: 'player',
    launched: true,
    hwnd: hit.hwnd,
    procName: hit.procName || launchedProcLower,
    matchReason: picked.reason,
    fgOk: Boolean(finalChk?.fgOk || (finalChk?.isFg && !finalChk?.obscuredBy)),
    findMs,
    ms: Date.now() - t0
  };
  appendOpenLog({ path: normTarget, playerExe: normExe, ok: true, ...detail });
  return detail;
}

export {computeServerCodeFingerprint};

/**
 * 校验本机 scripts/server.mjs 入口脚本位于受管目录内且非符号链接，防止自重启时执行外部文件。
 */
export function resolveSafeServerEntryScript(portalRoot) {
  const scriptsDir = safeDirectory(portalRoot, path.join(portalRoot, 'scripts'));
  const entryPath = path.resolve(scriptsDir, 'server.mjs');
  if (!isPathWithinRoot(entryPath, scriptsDir)) {
    throw Object.assign(new Error('服务入口路径不在受管目录内'), { statusCode: 403 });
  }
  const lst = fs.lstatSync(entryPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw Object.assign(new Error('服务入口脚本不可用或含符号链接'), { statusCode: 403 });
  }
  const realEntry = fs.realpathSync.native(entryPath);
  if (realEntry.toLowerCase() !== entryPath.toLowerCase()) {
    throw Object.assign(new Error('服务入口路径存在重解析点'), { statusCode: 403 });
  }
  return entryPath;
}

function createServerContext(options = {}) {
  const isDefaultRoot = !options.portalRoot || path.resolve(options.portalRoot) === PORTAL_ROOT;
  const portalRoot = isDefaultRoot ? PORTAL_ROOT : path.resolve(options.portalRoot);
  const configPath = path.join(portalRoot, 'config.json');
  const dbPath = path.join(portalRoot, 'data', 'library.db');
  const openLogPath = path.join(portalRoot, 'data', 'open-debug.log');
  const htmlPath = path.join(portalRoot, '3.个人图书馆（纯离线备用版）.html');

  let lastGoodConfig = isDefaultRoot ? config : {};

  // 严格读取配置（供写回 config.json 前使用：若文件存在但 JSON 格式损坏，直接抛错阻断覆写，绝不返回空对象清空用户配置）
  const readConfigStrict = () => {
    if (!fs.existsSync(configPath)) throw Error('本机配置缺失，已停止操作');
    try {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('顶层不是合法 JSON 对象');
      }
      if (parsed.privacy !== undefined && (!parsed.privacy || typeof parsed.privacy !== 'object' || Array.isArray(parsed.privacy))) {
        throw new Error('privacy 字段必须为对象');
      }
      if (parsed.drives !== undefined && !Array.isArray(parsed.drives)) {
        throw new Error('drives 字段必须为数组');
      }
      if (parsed.categories !== undefined && !Array.isArray(parsed.categories)) {
        throw new Error('categories 字段必须为数组');
      }
      if(lastGoodConfig.libraryId&&lastGoodConfig.libraryId!==parsed.libraryId)throw Error('本机库标识发生变化');
      lastGoodConfig = parsed;
      return parsed;
    } catch (err) {
      const wrap = new Error(`配置文件 config.json 格式损坏，已中止写入以保护原有配置（${err?.message || err}）`);
      wrap.statusCode = 500;
      throw wrap;
    }
  };

  const readConfig = () => {
    try {
      if (!fs.existsSync(configPath)) return {};
      return readConfigStrict();
    } catch {
      return lastGoodConfig;
    }
  };

  const initialCfg = readConfig();
  const host='127.0.0.1';
  const port = Number(options.port ?? initialCfg.server?.port ?? PORT);
  const syncDebounceMs = Math.max(0, Number(options.syncDebounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS));
  const attrCheckRoots = Array.isArray(options.attrCheckRoots)
    ? options.attrCheckRoots.map((r) => normalizeLocalWinPath(r)).filter(Boolean)
    : [];

  const ctx = {
    isDefaultRoot,
    portalRoot,
    configPath,
    dbPath,
    openLogPath,
    htmlPath,
    host,
    port,
    readConfig,
    readConfigStrict,
    attrCheckRoots,
    privacyConfig: initialCfg.privacy || (isDefaultRoot ? PRIVACY_CONFIG : {}),
    skipHidden: (initialCfg.privacy?.skipHidden ?? SKIP_HIDDEN) !== false,
    skipSystem: (initialCfg.privacy?.skipSystem ?? SKIP_SYSTEM) !== false,
    localToken: isDefaultRoot ? localToken : getOrCreateLocalToken(portalRoot),
    itemWhitelist: isDefaultRoot ? itemWhitelist : new Map(),
    allowedDirRoots: isDefaultRoot ? allowedDirRoots : [],
    allowedFilePaths: isDefaultRoot ? allowedFilePaths : new Set(),
    dirItemsByPathDesc: isDefaultRoot ? dirItemsByPathDesc : [],
    lastGeneratedAtLocal: isDefaultRoot ? lastGeneratedAtLocal : '',
    lastOfflineDriveIds: isDefaultRoot ? lastOfflineDriveIds : [],
    lastRetainedOfflineCount: isDefaultRoot ? lastRetainedOfflineCount : 0,
    lastDrivesSnapshot: isDefaultRoot ? lastDrivesSnapshot : [],
    whitelistDiskSig: '',
    whitelistError: '',
    playerTrustChallenges: new Map(),
    isRescanning: false,
    rescanStage: '',
    rescanStartedAtMs: 0,
    zipJobs:0, zipWait:[], strict:!!initialCfg.libraryId, visibleKeys:new Set(),
    closed: false,
    dbWriteQueue: Promise.resolve(),
    syncTimer: null,
    idlePublishTimer: null,
    artifactsDirty: false,
    syncInFlight: false,
    syncPending: false,
    idlePublishDebounceMs: Number.isFinite(Number(options.idlePublishDebounceMs))
      ? Math.max(50, Number(options.idlePublishDebounceMs))
      : DEFAULT_IDLE_PUBLISH_DEBOUNCE_MS,
    zipMaxPageBytes: Math.max(1024, Number(options.zipMaxPageBytes || DEFAULT_MAX_PAGE_BYTES)),
    launchPlayerFn: typeof options.launchPlayerFn === 'function' ? options.launchPlayerFn : null,
    revealFileFn: typeof options.revealFileFn === 'function' ? options.revealFileFn : null,
    launchWallpaperEngineFn: typeof options.launchWallpaperEngineFn === 'function' ? options.launchWallpaperEngineFn : null,
    openWallpaperWindowFn: typeof options.openWallpaperWindowFn === 'function' ? options.openWallpaperWindowFn : null,
    captureWallpaperPreviewFn: typeof options.captureWallpaperPreviewFn === 'function' ? options.captureWallpaperPreviewFn : null,
    galleryIndex: null,
    galleryLookup: null,
    galleryScanPromise: null,
    galleryArtistPagesCache: new Map(),
    galleryCoverInFlight: new Map(),
    galleryThumbDaemon: new GalleryThumbDaemon(HELPER_PS1),
    vaultSessions: createVaultSessionManager(portalRoot),
    vaultCache: { data: null, builtAtMs: 0 },
    photosIndex: null,
    photosLookup: null,
    photosScanPromise: null,
    musicIndex: null,
    musicLookup: null,
    musicScanPromise: null,
    booksIndex: null,
    booksLookup: null,
    booksScanPromise: null,
    booksMatureCache: { data: null, builtAtMs: 0 },
    videosIndex: null,
    videosLookup: null,
    videosScanPromise: null,
    videosMetaRevision: '',
    programDifference:options.programDifference || null,
    bootCodeFingerprint: computeServerCodeFingerprint(portalRoot),
    codeFingerprintCacheMs: Number.isFinite(Number(options.codeFingerprintCacheMs))
      ? Math.max(0, Number(options.codeFingerprintCacheMs))
      : DEFAULT_CODE_FINGERPRINT_CACHE_MS,
    codeFingerprintCachedAtMs: 0,
    codeFingerprintCachedValue: '',
    shuttingDown: false,
    onUpgradeShutdown: typeof options.onUpgradeShutdown === 'function' ? options.onUpgradeShutdown : null,
    spawnReplacementFn: typeof options.spawnReplacementFn === 'function' ? options.spawnReplacementFn : null,
    openProgramDirFn: typeof options.openProgramDirFn === 'function' ? options.openProgramDirFn : null
  };

  ctx.getCodeStaleStatus = ({ bypassCache = false } = {}) => {
    const now = Date.now();
    let diskFingerprint = ctx.codeFingerprintCachedValue;
    if (
      bypassCache ||
      !diskFingerprint ||
      ctx.codeFingerprintCacheMs <= 0 ||
      (now - ctx.codeFingerprintCachedAtMs) >= ctx.codeFingerprintCacheMs
    ) {
      diskFingerprint = computeServerCodeFingerprint(portalRoot);
      ctx.codeFingerprintCachedValue = diskFingerprint;
      ctx.codeFingerprintCachedAtMs = now;
    }
    const stale = Boolean(
      ctx.bootCodeFingerprint &&
      ctx.bootCodeFingerprint !== 'no-scripts' &&
      diskFingerprint &&
      diskFingerprint !== 'no-scripts' &&
      diskFingerprint !== ctx.bootCodeFingerprint
    );
    return {
      bootFingerprint: ctx.bootCodeFingerprint,
      diskFingerprint,
      stale
    };
  };

  ctx.setRescanStage = (stage = '') => {
    ctx.rescanStage = String(stage || '');
    ctx.rescanStartedAtMs = ctx.rescanStage ? (ctx.rescanStartedAtMs || Date.now()) : 0;
  };

  ctx.computeDiskStateSignature = () => {
    const idxPath = path.join(portalRoot, 'data', 'library-index.json');
    let cfgPart = 'missing';
    try {
      const st = fs.statSync(configPath, { bigint: true });
      const rawHash = hash(fs.readFileSync(configPath));
      cfgPart = `${st.dev}|${st.ino}|${st.size}|${st.mtimeMs}|${rawHash}`;
    } catch {}
    let idxPart = 'missing';
    try {
      const st = fs.statSync(idxPath, { bigint: true });
      idxPart = `${st.dev}|${st.ino}|${st.size}|${st.mtimeMs}|${st.ctimeMs}`;
    } catch {}
    return `${cfgPart}#${idxPart}`;
  };

  ctx.clearWhitelistFailClosed = (errMsg = '目录配置或索引状态异常，请先刷新') => {
    ctx.whitelistError = String(errMsg || '目录配置或索引状态异常，请先刷新');
    ctx.visibleKeys = new Set();
    ctx.itemWhitelist = new Map();
    ctx.allowedDirRoots = [];
    ctx.allowedFilePaths = new Set();
    ctx.dirItemsByPathDesc = [];
    if (isDefaultRoot) {
      itemWhitelist = ctx.itemWhitelist;
      allowedDirRoots = ctx.allowedDirRoots;
      allowedFilePaths = ctx.allowedFilePaths;
      dirItemsByPathDesc = ctx.dirItemsByPathDesc;
    }
  };

  ctx.getPlayersStatus = ({ bypassCache = false } = {}) => {
    const rawPlayers = options.playersConfig !== undefined
      ? options.playersConfig
      : (readConfig().players || {});
    let primaryPortalDir = '';
    try {
      const livePrimary = (ctx.liveDisks || []).find((d) => d && d.role === 'primary' && d.isOnline && d.currentRoot);
      if (livePrimary) {
        primaryPortalDir = path.join(livePrimary.currentRoot, '0.个人图书馆门户');
      }
    } catch {}
    return probeConfiguredPlayers(rawPlayers, { bypassCache, portalRoot, primaryPortalDir });
  };

  ctx.pdfTickets = new Map();
  const PDF_TICKET_TTL_MS = 6 * 60 * 60 * 1000;
  const PDF_TICKET_MAX_ENTRIES = 200;
  ctx.issuePdfTicket = ({ id = '', rawPath = '', realPath = '', fileName = 'document.pdf' }) => {
    const now = Date.now();
    for (const [k, rec] of ctx.pdfTickets.entries()) {
      if (!rec || rec.expiresAtMs <= now) ctx.pdfTickets.delete(k);
    }
    while (ctx.pdfTickets.size >= PDF_TICKET_MAX_ENTRIES) {
      const oldestKey = ctx.pdfTickets.keys().next().value;
      if (!oldestKey) break;
      ctx.pdfTickets.delete(oldestKey);
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    ctx.pdfTickets.set(ticket, {
      id: String(id || ''),
      rawPath: String(rawPath || ''),
      realPath: String(realPath || ''),
      fileName: String(fileName || 'document.pdf'),
      expiresAtMs: now + PDF_TICKET_TTL_MS
    });
    return ticket;
  };
  ctx.lookupPdfTicket = (providedTicket) => {
    if (typeof providedTicket !== 'string' || !/^[a-f0-9]{48}$/i.test(providedTicket)) return null;
    const now = Date.now();
    for (const [k, rec] of ctx.pdfTickets.entries()) {
      if (!rec || rec.expiresAtMs <= now) {
        ctx.pdfTickets.delete(k);
        continue;
      }
      if (isSafeTokenEqual(providedTicket, k)) return rec;
    }
    return null;
  };

  ctx.reloadWhitelist = ({ mountedDrives = undefined } = {}) => {
    const MAX_STABLE_READ_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_STABLE_READ_ATTEMPTS; attempt++) {
      const sigBefore = ctx.computeDiskStateSignature();
      const curCfg = ctx.readConfigStrict();
      let nextPrivacyConfig = {};
      let nextSkipHidden = true;
      let nextSkipSystem = true;
      if (curCfg.privacy && typeof curCfg.privacy === 'object' && !Array.isArray(curCfg.privacy)) {
        nextPrivacyConfig = curCfg.privacy;
        nextSkipHidden = curCfg.privacy.skipHidden !== false;
        nextSkipSystem = curCfg.privacy.skipSystem !== false;
      } else if (ctx.strict) {
        throw Object.assign(Error('配置缺少有效的 privacy 规则，已暂停旧白名单'), { statusCode: 500 });
      }
      let knownDisks = [];
      if (fs.existsSync(dbPath)) {
        try {
          const rdb = openLibraryDb(dbPath, { readonly: true });
          try {
            knownDisks = rdb.listDisks();
          } finally {
            rdb.close();
          }
        } catch {}
      }
      const resolvedMounted = mountedDrives !== undefined
        ? mountedDrives
        : (typeof options.mountedDrivesProvider === 'function' ? options.mountedDrivesProvider() : null);
      const snap = readIndexWhitelistSnapshot(portalRoot, {
        configDrives: curCfg.drives || [],
        knownDisks,
        mountedDrives: resolvedMounted
      });
      const sigAfter = ctx.computeDiskStateSignature();
      if (sigBefore !== sigAfter) {
        continue;
      }
      ctx.privacyConfig = nextPrivacyConfig;
      ctx.skipHidden = nextSkipHidden;
      ctx.skipSystem = nextSkipSystem;
      ctx.whitelistError = snap.error || '';
      ctx.whitelistDiskSig = sigAfter;
      ctx.visibleKeys=new Set([...snap.itemWhitelist.values()].map(it=>it.workKey).filter(Boolean));
      ctx.liveDisks=snap.liveDisks;
      const blocked = workbenchPathFilter(curCfg);
      const restrictMarks = ctx.strict || normalizeMatureVaultConfig(curCfg).enabled;
      ctx.visibleMark=m=>!isPhotoAlbumCoverWorkKey(m?.workKey)&&(!restrictMarks||ctx.visibleKeys.has(m.workKey))&&
        (!m.lastTargetRel||!blocked('',m.lastTargetRel));
      ctx.localToken = snap.localToken;
      ctx.itemWhitelist = snap.itemWhitelist;
      ctx.allowedDirRoots = snap.allowedDirRoots;
      ctx.allowedFilePaths = snap.allowedFilePaths;
      ctx.dirItemsByPathDesc = snap.dirItemsByPathDesc;
      ctx.lastGeneratedAtLocal = snap.lastGeneratedAtLocal;
      ctx.lastOfflineDriveIds = snap.lastOfflineDriveIds;
      ctx.lastRetainedOfflineCount = snap.lastRetainedOfflineCount;
      ctx.lastDrivesSnapshot = snap.lastDrivesSnapshot;
      if (isDefaultRoot) {
        localToken = snap.localToken;
        itemWhitelist = snap.itemWhitelist;
        allowedDirRoots = snap.allowedDirRoots;
        allowedFilePaths = snap.allowedFilePaths;
        dirItemsByPathDesc = snap.dirItemsByPathDesc;
        lastGeneratedAtLocal = snap.lastGeneratedAtLocal;
        lastOfflineDriveIds = snap.lastOfflineDriveIds;
        lastRetainedOfflineCount = snap.lastRetainedOfflineCount;
        lastDrivesSnapshot = snap.lastDrivesSnapshot;
      }
      return snap;
    }
    const unstableErr = '目录文件正在更新，请稍后刷新';
    ctx.clearWhitelistFailClosed(unstableErr);
    ctx.whitelistDiskSig = '';
    return {
      localToken: ctx.localToken,
      itemWhitelist: ctx.itemWhitelist,
      allowedDirRoots: ctx.allowedDirRoots,
      allowedFilePaths: ctx.allowedFilePaths,
      dirItemsByPathDesc: ctx.dirItemsByPathDesc,
      lastGeneratedAtLocal: ctx.lastGeneratedAtLocal,
      lastOfflineDriveIds: ctx.lastOfflineDriveIds,
      lastRetainedOfflineCount: ctx.lastRetainedOfflineCount,
      lastDrivesSnapshot: ctx.lastDrivesSnapshot,
      liveDisks: [],
      error: unstableErr
    };
  };

  ctx.ensureWhitelistFresh = ({ force = false } = {}) => {
    const currentSig = ctx.computeDiskStateSignature();
    if (!force && ctx.whitelistDiskSig && currentSig === ctx.whitelistDiskSig) return true;
    try {
      ctx.reloadWhitelist();
      return !ctx.whitelistError;
    } catch (err) {
      ctx.whitelistDiskSig = ctx.computeDiskStateSignature() === currentSig ? currentSig : '';
      ctx.clearWhitelistFailClosed(err?.message || String(err));
      return false;
    }
  };

  // 启动时静默清扫旧版遗留的 .publication-pending.json 与 .next/.previous/.tmp 孤儿产物
  sweepLegacyPublicationArtifacts(portalRoot);
  // 若使用独立测试目录或默认目录白名单为空，自动装载一次
  ctx.reloadWhitelist();
  ctx.verifyCurrent=(file,entry)=>{
    if(!ctx.strict && !options.mountedDrivesProvider)return null;
    const d=findMatchingLiveDisk(file,ctx.liveDisks,entry?.diskUid||'');
    if(!d&&!ctx.strict&&!entry?.diskUid)return null;
    if(!d||(entry?.diskUid&&d.diskUid!==entry.diskUid))throw Object.assign(Error('当前介质未登记'),{statusCode:403});
    if(options.mountedDrivesProvider){
      const mounted=options.mountedDrivesProvider().find(m=>m.ready!==false&&path.resolve(m.root).toLowerCase()===path.resolve(d.currentRoot).toLowerCase());
      if(!mounted||mounted.volumeSerial!==d.volumeSerial)throw Object.assign(Error('卷已更换'),{statusCode:400});
    }else verifyMount(d,file);
    return d;
  };

  ctx.withDbRead = (fn, fallback = null) => {
    if (!fs.existsSync(dbPath)) return fallback;
    const db = openLibraryDb(dbPath, { readonly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  ctx.withDbWrite = (fn) => {
    const run = async () => {
      const db = openLibraryDb(dbPath);
      try {
        if(ctx.strict)tieLibrary(db,initialCfg);
        const result=db.transaction(()=>fn(db));
        db.trySwitchToSingleFileMode();
        return result;
      } finally {
        db.close();
      }
    };
    const next = ctx.dbWriteQueue.then(run, run);
    ctx.dbWriteQueue = next.catch(() => {});
    return next;
  };

  ctx.getMountedDrives = () => {
    if (typeof options.mountedDrivesProvider === 'function') {
      return options.mountedDrivesProvider();
    }
    return probeWindowsDrives();
  };

  ctx.runScan = async ({ fullMode = false } = {}) => {
    if (typeof options.runScanFn === 'function') {
      return options.runScanFn({ portalRoot, fullMode });
    }
    const args = ['--defer-publication'];
    if (fullMode) args.push('--full');
    if (!isDefaultRoot) args.push('--portal-root', portalRoot);
    return runNodeScript(SCAN_SCRIPT, args, portalRoot);
  };

  ctx.runBuild = async () => {
    if (typeof options.runBuildFn === 'function') {
      return options.runBuildFn({ portalRoot });
    }
    return publishAsyncDetailed(portalRoot, { mirror: isDefaultRoot, withLock: true });
  };

  const invalidateWorkbenchCachesFromSync = (syncResult) => {
    if (syncResult?.programDifference) ctx.programDifference=syncResult.programDifference;
    const pulled = syncResult?.workbenchIndexesSynced?.peerToLocal;
    if (!Array.isArray(pulled) || pulled.length === 0) return;
    if (pulled.includes('gallery')) {
      ctx.galleryIndex = null;
      ctx.galleryLookup = null;
      ctx.galleryArtistPagesCache.clear();
    }
    if (pulled.includes('photos')) {
      ctx.photosIndex = null;
      ctx.photosLookup = null;
    }
    if (pulled.includes('music')) {
      ctx.musicIndex = null;
      ctx.musicLookup = null;
    }
    if (pulled.includes('books')) {
      ctx.booksIndex = null;
      ctx.booksLookup = null;
      ctx.booksMatureCache = { data: null, builtAtMs: 0 };
    }
    if (pulled.includes('videos')) {
      ctx.videosIndex = null;
      ctx.videosLookup = null;
      ctx.videosMetaRevision = '';
    }
  };

  const executePrimarySync = async ({ publishMode = 'full' } = {}) => {
    const runSync = async () => {
      if (ctx.closed) return { skipped: true, reason: 'closed' };
      if (typeof options.syncPrimaryFn === 'function') {
        try {
          const syncRes = await options.syncPrimaryFn({ localHomeDir: portalRoot, publishMode });
          invalidateWorkbenchCachesFromSync(syncRes);
          return syncRes;
        } finally {
          ctx.ensureWhitelistFresh();
        }
      }
      try {
        let syncRes;
        if (typeof options.mountedDrivesProvider === 'function') {
          syncRes = await syncIfPrimaryOnline({
            localHomeDir: portalRoot,
            mountedDrives: options.mountedDrivesProvider(),
            quiet: true,
            publishMode
          });
        } else {
          syncRes = await syncIfPrimaryOnlineAsync({
            localHomeDir: portalRoot,
            publishMode
          });
        }
        invalidateWorkbenchCachesFromSync(syncRes);
        return syncRes;
      } finally {
        ctx.ensureWhitelistFresh({ force: true });
      }
    };
    // 与 withDbWrite 共享同一串行写队列，彻底消除同进程 SQLite 写入与双栖 ATTACH 合并之间的锁竞争
    const next = ctx.dbWriteQueue.then(runSync, runSync);
    ctx.dbWriteQueue = next.catch(() => {});
    return next;
  };

  ctx.scheduleIdleArtifactPublish = () => {
    if (ctx.closed || !ctx.artifactsDirty) return;
    if (ctx.idlePublishTimer) {
      clearTimeout(ctx.idlePublishTimer);
      ctx.idlePublishTimer = null;
    }
    ctx.idlePublishTimer = setTimeout(async () => {
      ctx.idlePublishTimer = null;
      if (ctx.closed || !ctx.artifactsDirty) return;
      if (ctx.isRescanning || ctx.syncInFlight) {
        ctx.scheduleIdleArtifactPublish();
        return;
      }
      ctx.syncInFlight = true;
      try {
        const res = await executePrimarySync({ publishMode: 'full' });
        if (res && !res.error && !res.skipped) {
          ctx.artifactsDirty = false;
        }
      } catch (err) {
        console.warn('[双栖离线快照延后刷新提醒]', err?.message || err);
      } finally {
        ctx.syncInFlight = false;
        if (ctx.syncPending && !ctx.closed && !ctx.isRescanning) {
          ctx.syncPending = false;
          ctx.scheduleDebouncedPrimarySync();
        }
      }
    }, ctx.idlePublishDebounceMs);
    if (typeof ctx.idlePublishTimer.unref === 'function') {
      ctx.idlePublishTimer.unref();
    }
  };

  ctx.scheduleDebouncedPrimarySync = () => {
    if (ctx.closed) return;
    if (ctx.syncTimer) {
      clearTimeout(ctx.syncTimer);
      ctx.syncTimer = null;
    }
    ctx.syncTimer = setTimeout(async () => {
      ctx.syncTimer = null;
      if (ctx.closed) return;
      if (ctx.isRescanning || ctx.syncInFlight) {
        ctx.syncPending = true;
        return;
      }
      ctx.syncInFlight = true;
      try {
        const res = await executePrimarySync({ publishMode: 'light' });
        if (res?.artifactsDeferred) {
          ctx.artifactsDirty = true;
          ctx.scheduleIdleArtifactPublish();
        } else if (res && !res.error && !res.skipped) {
          ctx.artifactsDirty = false;
          if (ctx.idlePublishTimer) {
            clearTimeout(ctx.idlePublishTimer);
            ctx.idlePublishTimer = null;
          }
        }
      } catch (err) {
        console.warn('[双栖后台同步提醒]', err?.message || err);
      } finally {
        ctx.syncInFlight = false;
        if (ctx.syncPending && !ctx.closed && !ctx.isRescanning) {
          ctx.syncPending = false;
          ctx.scheduleDebouncedPrimarySync();
        }
      }
    }, syncDebounceMs);
    if (typeof ctx.syncTimer.unref === 'function') {
      ctx.syncTimer.unref();
    }
  };

  ctx.runImmediatePrimarySync = async ({ publishMode = 'full', waitIfBusy = false } = {}) => {
    if (ctx.syncTimer) {
      clearTimeout(ctx.syncTimer);
      ctx.syncTimer = null;
    }
    if (publishMode === 'full' && ctx.idlePublishTimer) {
      clearTimeout(ctx.idlePublishTimer);
      ctx.idlePublishTimer = null;
    }
    if (ctx.closed) {
      return { attempted: false, primaryOnline: false, skipped: true };
    }
    if (ctx.syncInFlight) {
      if (waitIfBusy) {
        await ctx.dbWriteQueue;
      }
      if (ctx.closed || ctx.syncInFlight) {
        if (!ctx.closed) { ctx.syncPending = true; ctx.scheduleDebouncedPrimarySync(); }
        return { attempted: false, primaryOnline: false, skipped: true };
      }
    }
    ctx.syncPending = false;
    ctx.syncInFlight = true;
    try {
      const res = await executePrimarySync({ publishMode });
      if (res?.artifactsDeferred) {
        ctx.artifactsDirty = true;
        ctx.scheduleIdleArtifactPublish();
      } else if (publishMode === 'full') {
        ctx.artifactsDirty = false;
      }
      return {
        attempted: true,
        primaryOnline: Boolean(res?.primaryOnline),
        skippedSameDir: Boolean(res?.skippedSameDir),
        backedUp: Boolean(res?.dbRes?.backedUp),
        artifactsDeferred: Boolean(res?.artifactsDeferred),
        configSyncDir: res?.configSyncDir || 'none',
        rescanRequiredDisks: Array.isArray(res?.rescanRequiredDisks) ? res.rescanRequiredDisks : [],
        workbenchIndexesSynced: res?.workbenchIndexesSynced || null,
        mirrorWarnings: Array.isArray(res?.mirrorWarnings) ? res.mirrorWarnings : [],
        ...(res?.mirrorError ? { mirrorError: res.mirrorError } : {}),
        ...(res?.bookMetadataWarning ? { bookMetadataWarning: res.bookMetadataWarning } : {}),
        ...(res?.videoMetadataWarning ? { videoMetadataWarning: res.videoMetadataWarning } : {}),
        ...(res?.galleryMetadataWarning ? { galleryMetadataWarning: res.galleryMetadataWarning } : {}),
        programDifference: res?.programDifference || null,
        ...(res?.error ? { error: res.error } : {})
      };
    } catch (err) {
      return { attempted: true, primaryOnline: false, error: err?.message || String(err) };
    } finally {
      ctx.syncInFlight = false;
      if (ctx.syncPending && !ctx.closed && !ctx.isRescanning) ctx.scheduleDebouncedPrimarySync();
    }
  };

  ctx.getGalleryMountMap = ({ refresh = false } = {}) => {
    // 单项刷新也可能发生在换盘后。整馆刷新已在主扫描结束时重载白名单。
    if (refresh && !ctx.isRescanning && (ctx.strict || options.mountedDrivesProvider)) ctx.reloadWhitelist();
    const map = new Map();
    for (const d of ctx.liveDisks || []) {
      if (d && d.diskUid && d.currentRoot && d.isOnline === true) {
        map.set(d.diskUid, d.currentRoot);
      }
    }
    return ctx.liveDisks?.length || ctx.strict || options.mountedDrivesProvider ? map : null;
  };

  const refreshAllIndexes = async (fullMode,stages) => {
    ctx.setRescanStage('scanning');
    stages.scan={status:'failed'};
    await ctx.runScan({fullMode});
    stages.scan={status:'success'};
    ctx.setRescanStage('publishing');
    stages.publish={status:'failed'};
    const buildRes = await ctx.runBuild();
    ctx.reloadWhitelist();
    const buildMirrorWarnings = Array.isArray(buildRes?.mirrorResults)
      ? buildRes.mirrorResults
          .filter((r) => r && !r.ok)
          .map((r) => `${path.basename(r.path || '外部镜像')}: ${sanitizeStageError(r.error, '写入失败')}`)
      : [];
    stages.publish = buildMirrorWarnings.length > 0
      ? { status: 'success', mirrorWarnings: buildMirrorWarnings }
      : { status: 'success' };
    ctx.booksMatureCache={data:null,builtAtMs:0};
    const wbLabels = { gallery: '画廊', photos: '照片', music: '音乐', books: '文学', videos: '影视' };
    for (const key of ['gallery','photos','music','books','videos']) {
      const method='ensure'+key[0].toUpperCase()+key.slice(1)+'Index';
      try {
        const {index}=await ctx[method]({refresh:true,full:fullMode});
        stages[key]=workbenchStage(key,index);
      } catch (err) {
        const error = sanitizeStageError(err, `${wbLabels[key] || key}索引刷新失败`);
        stages[key]={status:'failed',error};
        ctx[key+'Index']=null;
        ctx[key+'Lookup']=null;
      }
    }
    ctx.setRescanStage('syncing');
    return ctx.runImmediatePrimarySync({publishMode:'full',waitIfBusy:true});
  };

  ctx.refreshAllIndexes=refreshAllIndexes;
  ctx.ensureGalleryIndex = async ({ refresh = false, full = false } = {}) => {
    const policyConfig = ctx.readConfigStrict();
    if (!refresh && ctx.galleryIndex && ctx.galleryLookup && currentWorkbenchIndex('gallery',ctx.galleryIndex,policyConfig)) {
      return { index: ctx.galleryIndex, lookup: ctx.galleryLookup };
    }
    if (!refresh && !ctx.galleryIndex) {
      const diskFile = path.join(portalRoot, 'data', 'gallery-index.json');
      if (fs.existsSync(diskFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
          if (cached && cached.schemaVersion === GALLERY_INDEX_SCHEMA && Array.isArray(cached.assets) &&
              ['complete','partial'].includes(checkWorkbenchCoverage('gallery',cached,policyConfig))) {
            ctx.galleryIndex = cached;
            ctx.galleryLookup = buildGalleryLookup(cached);
            return { index: ctx.galleryIndex, lookup: ctx.galleryLookup };
          }
        } catch {}
      }
    }
    while (ctx.galleryScanPromise) {
      if (!refresh) {
        return ctx.galleryScanPromise;
      }
      // 强制刷新时先等在途旧扫描落定，再按最新磁盘状态重扫，避免复用过期结果
      try { await ctx.galleryScanPromise; } catch {}
    }
    const run = (async () => {
      const curCfg = ctx.readConfigStrict();
      const mounts = ctx.getGalleryMountMap({ refresh: true });
      const scanned = await scanGalleryIndex({
        config: curCfg,
        portalRoot,
        mounts,
        previousIndex: ctx.galleryIndex,
        forceReprobe: full,
        readCurrentConfig: ctx.readConfigStrict,
        writeToDisk: true
      });
      ctx.galleryIndex = scanned;
      ctx.galleryLookup = buildGalleryLookup(scanned);
      ctx.galleryArtistPagesCache.clear();
      if (!ctx.isRescanning && !ctx.closed) ctx.scheduleDebouncedPrimarySync();
      return { index: ctx.galleryIndex, lookup: ctx.galleryLookup };
    })();
    ctx.galleryScanPromise = run;
    try {
      return await run;
    } finally {
      if (ctx.galleryScanPromise === run) ctx.galleryScanPromise = null;
    }
  };

  ctx.ensurePhotosIndex = async ({ refresh = false, full = false } = {}) => {
    const policyConfig = ctx.readConfigStrict();
    if (!refresh && ctx.photosIndex && ctx.photosLookup && currentWorkbenchIndex('photos',ctx.photosIndex,policyConfig)) {
      return { index: ctx.photosIndex, lookup: ctx.photosLookup };
    }
    if (!refresh && !ctx.photosIndex) {
      const diskFile = path.join(portalRoot, 'data', 'photos-index.json');
      if (fs.existsSync(diskFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
          if (cached && cached.schemaVersion === PHOTOS_INDEX_SCHEMA && Array.isArray(cached.items) &&
              ['complete','partial'].includes(checkWorkbenchCoverage('photos',cached,policyConfig))) {
            ctx.photosIndex = cached;
            ctx.photosLookup = buildPhotosLookup(cached);
            return { index: ctx.photosIndex, lookup: ctx.photosLookup };
          }
        } catch {}
      }
    }
    while (ctx.photosScanPromise) {
      if (!refresh) {
        return ctx.photosScanPromise;
      }
      try { await ctx.photosScanPromise; } catch {}
    }
    const run = (async () => {
      const curCfg = ctx.readConfigStrict();
      const mounts = ctx.getGalleryMountMap({ refresh: true });
      const scanned = await scanPhotosIndex({
        config: curCfg,
        portalRoot,
        mounts,
        previousIndex: ctx.photosIndex,
        forceReprobe: full,
        readCurrentConfig: ctx.readConfigStrict,
        writeToDisk: true
      });
      ctx.photosIndex = scanned;
      ctx.photosLookup = buildPhotosLookup(scanned);
      if (!ctx.isRescanning && !ctx.closed) ctx.scheduleDebouncedPrimarySync();
      return { index: ctx.photosIndex, lookup: ctx.photosLookup };
    })();
    ctx.photosScanPromise = run;
    try {
      return await run;
    } finally {
      if (ctx.photosScanPromise === run) ctx.photosScanPromise = null;
    }
  };

  ctx.ensureMusicIndex = async ({ refresh = false, full = false } = {}) => {
    const policyConfig = ctx.readConfigStrict();
    if (!refresh && ctx.musicIndex && ctx.musicLookup && currentWorkbenchIndex('music',ctx.musicIndex,policyConfig)) {
      return { index: ctx.musicIndex, lookup: ctx.musicLookup };
    }
    if (!refresh && !ctx.musicIndex) {
      const diskFile = path.join(portalRoot, 'data', 'music-index.json');
      if (fs.existsSync(diskFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
          if (cached && cached.schemaVersion === MUSIC_INDEX_SCHEMA && Array.isArray(cached.tracks) &&
              ['complete','partial'].includes(checkWorkbenchCoverage('music',cached,policyConfig))) {
            ctx.musicIndex = cached;
            ctx.musicLookup = buildMusicLookup(cached);
            return { index: ctx.musicIndex, lookup: ctx.musicLookup };
          }
        } catch {}
      }
    }
    while (ctx.musicScanPromise) {
      if (!refresh) {
        return ctx.musicScanPromise;
      }
      try { await ctx.musicScanPromise; } catch {}
    }
    const run = (async () => {
      const curCfg = ctx.readConfigStrict();
      const mounts = ctx.getGalleryMountMap({ refresh: true });
      const scanned = await scanMusicIndex({
        config: curCfg,
        portalRoot,
        mounts,
        previousIndex: ctx.musicIndex,
        forceReprobe: full,
        readCurrentConfig: ctx.readConfigStrict,
        writeToDisk: true
      });
      ctx.musicIndex = scanned;
      ctx.musicLookup = buildMusicLookup(scanned);
      if (!ctx.isRescanning && !ctx.closed) ctx.scheduleDebouncedPrimarySync();
      return { index: ctx.musicIndex, lookup: ctx.musicLookup };
    })();
    ctx.musicScanPromise = run;
    try {
      return await run;
    } finally {
      if (ctx.musicScanPromise === run) ctx.musicScanPromise = null;
    }
  };

  ctx.ensureBooksIndex = async ({ refresh = false, full = false, allowDamagedMetadata = false } = {}) => {
    const policyConfig = ctx.readConfigStrict();
    if (
      !refresh &&
      ctx.booksIndex &&
      ctx.booksLookup &&
      (allowDamagedMetadata || !ctx.booksIndex.metadataWarning) &&
      currentWorkbenchIndex('books',ctx.booksIndex,policyConfig)
    ) {
      return { index: ctx.booksIndex, lookup: ctx.booksLookup };
    }
    if (!refresh && !ctx.booksIndex) {
      const diskFile = path.join(portalRoot, 'data', 'books-index.json');
      if (fs.existsSync(diskFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
          if (cached && cached.schemaVersion === BOOKS_INDEX_SCHEMA && Array.isArray(cached.books) &&
              ['complete','partial'].includes(checkWorkbenchCoverage('books',cached,policyConfig))) {
            ctx.booksIndex = cached;
            ctx.booksLookup = buildBooksLookup(cached);
            return { index: ctx.booksIndex, lookup: ctx.booksLookup };
          }
        } catch {}
      }
    }
    while (ctx.booksScanPromise) {
      if (!refresh) {
        return ctx.booksScanPromise;
      }
      try { await ctx.booksScanPromise; } catch {}
    }
    const run = (async () => {
      const curCfg = ctx.readConfigStrict();
      const mounts = ctx.getGalleryMountMap({ refresh: true });
      const scanned = await scanBooksIndex({
        config: curCfg,
        portalRoot,
        mounts,
        previousIndex: ctx.booksIndex,
        forceReprobe: full,
        readCurrentConfig: ctx.readConfigStrict,
        writeToDisk: true,
        allowDamagedMetadata
      });
      ctx.booksIndex = scanned;
      ctx.booksLookup = buildBooksLookup(scanned);
      if (!scanned?.metadataWarning && !ctx.isRescanning && !ctx.closed) ctx.scheduleDebouncedPrimarySync();
      return { index: ctx.booksIndex, lookup: ctx.booksLookup };
    })();
    ctx.booksScanPromise = run;
    try {
      return await run;
    } finally {
      if (ctx.booksScanPromise === run) ctx.booksScanPromise = null;
    }
  };

  ctx.ensureBooksFonts = async ({ refresh = false, allowDamagedMetadata = true } = {}) => {
    const { index, lookup } = await ctx.ensureBooksIndex({ refresh, allowDamagedMetadata });
    return {
      fonts: Array.isArray(index?.fonts) ? index.fonts : [],
      fontById: lookup?.fontById || new Map(),
      metadataWarning: index?.metadataWarning || ''
    };
  };

  /**
   * 将最新外挂 video-metadata.json 无损融合到内存影视索引（保持 scanCoverage 与离线/路径字段不变）
   */
  const applyVideoMetadataOverlay = (indexData, curCfg, { force = false, allowDamagedMetadata = true } = {}) => {
    if (!indexData || !Array.isArray(indexData.works)) {
      return { index: indexData, revision: '', metadataWarning: '', changed: false };
    }
    let store = null;
    let metadataWarning = '';
    try {
      store = readVideoMetadataStore(portalRoot, curCfg);
    } catch (err) {
      if (allowDamagedMetadata && ['VIDEO_METADATA_INVALID', 'VIDEO_METADATA_IO', 'VIDEO_METADATA_MISSING', 'VIDEO_METADATA_VERSION'].includes(err?.code)) {
        return { index: indexData, revision: ctx.videosMetaRevision || '', metadataWarning: err.message, changed: false };
      }
      throw err;
    }
    const rev = store?.revision || '';
    if (!force && rev === ctx.videosMetaRevision && indexData === ctx.videosIndex) {
      return { index: indexData, revision: rev, metadataWarning: '', changed: false };
    }
    const entries = store?.entries || {};
    const nextWorks = indexData.works.map((w) => {
      const isOff = Boolean(w.offline);
      const merged = mergeVideoExternalMetadata(w, entries[w.workKey]);
      merged.offline = isOff;
      return merged;
    });
    let withCoverCount = 0;
    const secCoverCounts = new Map();
    const grpCoverWork = new Map();
    for (const w of nextWorks) {
      if (w.hasCover) {
        withCoverCount++;
        secCoverCounts.set(w.section, (secCoverCounts.get(w.section) || 0) + 1);
        if (w.groupPath) {
          const gk = `${w.section}|${w.groupPath.toLowerCase()}`;
          if (!grpCoverWork.has(gk)) grpCoverWork.set(gk, w.id);
        }
      }
    }
    const nextSections = Array.isArray(indexData.sections)
      ? indexData.sections.map((s) => ({ ...s, withCoverCount: secCoverCounts.get(s.id) || 0 }))
      : [];
    const nextGroups = Array.isArray(indexData.groups)
      ? indexData.groups.map((g) => {
          const gk = `${g.section}|${String(g.groupPath || '').toLowerCase()}`;
          return { ...g, coverWorkId: grpCoverWork.get(gk) || '' };
        })
      : [];
    const nextIndex = {
      ...indexData,
      stats: {
        ...(indexData.stats || {}),
        withCoverCount
      },
      sections: nextSections,
      groups: nextGroups,
      works: nextWorks
    };
    return { index: nextIndex, revision: rev, metadataWarning, changed: true };
  };

  ctx.ensureVideosIndex = async ({ refresh = false, full = false, allowDamagedMetadata = false } = {}) => {
    const policyConfig = ctx.readConfigStrict();
    if (!refresh && ctx.videosIndex && ctx.videosLookup && currentWorkbenchIndex('videos', ctx.videosIndex, policyConfig)) {
      const overlaid = applyVideoMetadataOverlay(ctx.videosIndex, policyConfig, { force: false, allowDamagedMetadata });
      if (overlaid.changed) {
        ctx.videosIndex = overlaid.index;
        ctx.videosLookup = buildVideosLookup(overlaid.index);
        ctx.videosMetaRevision = overlaid.revision;
      }
      return { index: ctx.videosIndex, lookup: ctx.videosLookup, metadataWarning: overlaid.metadataWarning };
    }
    if (!refresh && !ctx.videosIndex) {
      const diskFile = path.join(portalRoot, 'data', 'videos-index.json');
      if (fs.existsSync(diskFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
          if (cached && cached.schemaVersion === VIDEOS_INDEX_SCHEMA && Array.isArray(cached.works) &&
              ['complete', 'partial'].includes(checkWorkbenchCoverage('videos', cached, policyConfig))) {
            const overlaid = applyVideoMetadataOverlay(cached, policyConfig, { force: true, allowDamagedMetadata });
            ctx.videosIndex = overlaid.index;
            ctx.videosLookup = buildVideosLookup(overlaid.index);
            ctx.videosMetaRevision = overlaid.revision;
            return { index: ctx.videosIndex, lookup: ctx.videosLookup, metadataWarning: overlaid.metadataWarning };
          }
        } catch {}
      }
    }
    while (ctx.videosScanPromise) {
      if (!refresh) {
        return ctx.videosScanPromise;
      }
      try { await ctx.videosScanPromise; } catch {}
    }
    const run = (async () => {
      const curCfg = ctx.readConfigStrict();
      const mounts = ctx.getGalleryMountMap({ refresh: true });
      const scanned = await scanVideosIndex({
        config: curCfg,
        portalRoot,
        mounts,
        previousIndex: ctx.videosIndex,
        forceReprobe: full,
        readCurrentConfig: ctx.readConfigStrict,
        writeToDisk: true
      });
      let rev = '';
      try {
        rev = readVideoMetadataStore(portalRoot, curCfg)?.revision || '';
      } catch {}
      ctx.videosIndex = scanned;
      ctx.videosLookup = buildVideosLookup(scanned);
      ctx.videosMetaRevision = rev;
      if (!ctx.isRescanning && !ctx.closed) ctx.scheduleDebouncedPrimarySync();
      return { index: ctx.videosIndex, lookup: ctx.videosLookup, metadataWarning: '' };
    })();
    ctx.videosScanPromise = run;
    try {
      return await run;
    } finally {
      if (ctx.videosScanPromise === run) ctx.videosScanPromise = null;
    }
  };

  /**
   * 网页编辑元数据/换封/抽帧写盘后轻量刷新内存索引并原子更新 videos-index.json（毫秒级响应，离线盘同样生效）
   */
  ctx.syncVideosIndexAfterMetadataWrite = async (workId) => {
    const curCfg = ctx.readConfigStrict();
    if (!ctx.videosIndex || !currentWorkbenchIndex('videos', ctx.videosIndex, curCfg)) {
      const { lookup } = await ctx.ensureVideosIndex({ refresh: true });
      return lookup.workById.get(workId) || null;
    }
    const overlaid = applyVideoMetadataOverlay(ctx.videosIndex, curCfg, { force: true, allowDamagedMetadata: false });
    const nextIndex = { ...overlaid.index, generatedAtMs: Date.now() };
    const cov = checkWorkbenchCoverage('videos', nextIndex, curCfg);
    if (cov === 'complete' || cov === 'partial') {
      const outPath = path.join(portalRoot, 'data', 'videos-index.json');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileAtomic(outPath, JSON.stringify(nextIndex));
      ctx.videosIndex = nextIndex;
      ctx.videosLookup = buildVideosLookup(nextIndex);
      ctx.videosMetaRevision = overlaid.revision;
      if (!ctx.isRescanning && !ctx.closed) ctx.scheduleDebouncedPrimarySync();
      return ctx.videosLookup.workById.get(workId) || null;
    }
    const { lookup } = await ctx.ensureVideosIndex({ refresh: true });
    return lookup.workById.get(workId) || null;
  };

  /**
   * 影视工作台五重安全门禁：
   * 1) 接口前置回环/同源/Token 鉴权（isSensitiveApi / isMediaGetApi）
   * 2) 作品边界（isRelPathWithinWork）+ 隐私与分级私密区黑名单（workbenchPathFilter / isPrivacyPath / isMatureVaultPath）
   * 3) 盘在线判定（离线统一返回 409）+ 卷身份证实时复验（verifyCurrent / verifyMount）
   * 4) 非符号链接 + realpath 穿透边界复核 + resolveVideoWorkDiskPath 交叉校验
   * 5) Win32 沿父链 Hidden / System 属性复核（check-attr）
   */
  ctx.resolveVideoRealFile = async ({ work, targetRelPath = '', allowDir = false, requireWithinWork = true } = {}) => {
    if (!work || !work.diskUid || !work.relPath) {
      throw Object.assign(new Error('目标影视条目不在有效索引中'), { statusCode: 403 });
    }
    const cleanTargetRel = targetRelPath ? String(targetRelPath).trim() : work.relPath;
    if (!cleanTargetRel || /[\x00-\x1f]/.test(cleanTargetRel)) {
      throw Object.assign(new Error('无效的影视目标路径参数'), { statusCode: 400 });
    }
    if (requireWithinWork && !isRelPathWithinWork(cleanTargetRel, work.relPath)) {
      throw Object.assign(new Error('目标路径超出指定影视作品目录范围，拒绝访问'), { statusCode: 403 });
    }

    const curCfg = ctx.readConfigStrict();
    const denied = workbenchPathFilter(curCfg);
    if (denied(work.diskUid, work.relPath) || denied(work.diskUid, cleanTargetRel)) {
      throw Object.assign(new Error('目标命中隐私保护或分级私密规则，拒绝访问'), { statusCode: 403 });
    }

    let mounts = ctx.getGalleryMountMap({ refresh: false });
    if (mounts instanceof Map && !mounts.has(work.diskUid)) {
      mounts = ctx.getGalleryMountMap({ refresh: true });
    }
    if (mounts instanceof Map && !mounts.has(work.diskUid)) {
      throw Object.assign(new Error('目标硬盘当前离线，请连接对应硬盘后再操作'), { statusCode: 409 });
    }

    const absPath = resolveGalleryDiskPath(work.diskUid, cleanTargetRel, curCfg, mounts);
    if (!absPath) {
      if (work.offline) {
        throw Object.assign(new Error('目标硬盘当前离线，请连接对应硬盘后再操作'), { statusCode: 409 });
      }
      throw Object.assign(new Error('目标路径无效或对应硬盘未连接'), { statusCode: 409 });
    }
    if (isPrivacyPath(absPath, ctx.privacyConfig) || isMatureVaultPath(absPath, curCfg, ctx.liveDisks)) {
      throw Object.assign(new Error('目标命中隐私保护或分级私密规则，拒绝访问'), { statusCode: 403 });
    }

    const verifiedDiskBefore = ctx.verifyCurrent(absPath, { diskUid: work.diskUid });

    let lstat;
    try {
      lstat = await fs.promises.lstat(absPath);
    } catch {
      if (work.offline) {
        throw Object.assign(new Error('目标硬盘当前离线，请连接对应硬盘后再操作'), { statusCode: 409 });
      }
      throw Object.assign(new Error('目标影视文件或目录不存在'), { statusCode: 404 });
    }
    if (lstat.isSymbolicLink()) {
      throw Object.assign(new Error('拒绝通过符号链接访问影视文件'), { statusCode: 403 });
    }
    if (!allowDir && !lstat.isFile()) {
      throw Object.assign(new Error('目标不是普通文件，无法直接读取或播放'), { statusCode: 400 });
    }
    if (allowDir && !lstat.isFile() && !lstat.isDirectory()) {
      throw Object.assign(new Error('目标文件类型不受支持'), { statusCode: 400 });
    }

    let realPath;
    try {
      realPath = normalizeLocalWinPath(await fs.promises.realpath(absPath));
    } catch {
      throw Object.assign(new Error('无法解析目标影视文件真实路径'), { statusCode: 404 });
    }
    const driveRoot = absPath.slice(0, 3);
    if (
      !realPath ||
      realPath.toLowerCase() !== absPath.toLowerCase() ||
      isPrivacyPath(realPath, ctx.privacyConfig) ||
      isMatureVaultPath(realPath, curCfg, ctx.liveDisks) ||
      !isPathWithinRoot(realPath, driveRoot)
    ) {
      throw Object.assign(new Error('目标真实路径越界或命中重解析点逃逸拦截'), { statusCode: 403 });
    }

    // 交叉印证 videos.mjs 的统一路径安全解析器，并当访问作品内部子路径时复核真实目录树归属
    const checkedByEngine = resolveVideoWorkDiskPath(work.diskUid, cleanTargetRel, { config: curCfg, mounts });
    if (!checkedByEngine || checkedByEngine.absPath.toLowerCase() !== realPath.toLowerCase()) {
      throw Object.assign(new Error('目标路径未通过影视引擎安全边界复核'), { statusCode: 403 });
    }
    if (requireWithinWork && cleanTargetRel !== work.relPath) {
      const workResolved = resolveVideoWorkDiskPath(work.diskUid, work.relPath, { config: curCfg, mounts });
      if (!workResolved || !isPathWithinRoot(realPath, workResolved.absPath)) {
        throw Object.assign(new Error('目标真实路径超出所属作品目录边界'), { statusCode: 403 });
      }
    }

    const verifiedDiskReal = ctx.verifyCurrent(realPath, { diskUid: work.diskUid }) || verifiedDiskBefore;
    try {
      const attrRes = await sendRevealCommand({
        op: 'check-attr',
        targetPath: realPath,
        rootPath: resolveCheckAttrRoot(realPath, ctx, verifiedDiskReal, work.diskUid),
        skipHidden: ctx.skipHidden,
        skipSystem: ctx.skipSystem
      }, 3000);
      if (!attrRes?.exists || attrRes.blocked) {
        throw Object.assign(new Error('目标包含受保护的隐藏或系统属性，拒绝访问'), { statusCode: 403 });
      }
    } catch (attrErr) {
      if (attrErr && attrErr.statusCode) throw attrErr;
      throw Object.assign(new Error('无法核验目标系统属性，安全中止访问'), { statusCode: 500 });
    }

    return { absPath, realPath, stat: lstat, relPath: checkedByEngine.relPath };
  };

  /**
   * 文学工作台五重安全门禁：
   * 1) 接口调用方已由 isAuthorizedApiRequest / isAuthorizedMediaGetRequest 拦截跨站与非回环
   * 2) 白名单与隐私黑名单过滤（isPrivacyPath）
   * 3) 分级隔离校验（命中 matureVault 且未解锁一律 403 { locked: true }）
   * 4) 卷身份证 verifyCurrent + realpath 防重解析点逃逸 + 边界检查
   * 5) Win32 沿父链 Hidden / System 属性复核（check-attr）
   */
  ctx.resolveBookRealFile = async ({ entry, targetType = 'book', vaultUnlocked = false } = {}) => {
    if (!entry || !entry.diskUid || !entry.relPath) {
      throw Object.assign(new Error('目标文学条目不在有效索引中'), { statusCode: 403 });
    }
    if (entry.offline) {
      throw Object.assign(new Error('目标所在馆藏硬盘当前未连接'), { statusCode: 400 });
    }
    const curCfg = ctx.readConfigStrict();
    const mounts = ctx.getGalleryMountMap();
    const absPath = resolveGalleryDiskPath(entry.diskUid, entry.relPath, curCfg, mounts);
    if (!absPath) {
      throw Object.assign(new Error('目标路径无效或对应硬盘未连接'), { statusCode: 404 });
    }
    if (isPrivacyPath(absPath, ctx.privacyConfig)) {
      throw Object.assign(new Error('命中隐私保护策略，拒绝访问'), { statusCode: 403 });
    }

    const isMature = Boolean(entry.isMature) || isMatureVaultPath(absPath, curCfg, ctx.liveDisks);
    if (isMature && !vaultUnlocked) {
      throw Object.assign(new Error('分级私密文学已锁定，请先解锁'), { statusCode: 403, locked: true });
    }

    if (targetType === 'font') {
      const litCfg = getLiteratureConfig(curCfg);
      const ext = path.extname(absPath).toLowerCase();
      if (!FONT_EXTS.has(ext)) {
        throw Object.assign(new Error('非法的字体扩展名'), { statusCode: 403 });
      }
      const normRel = String(entry.relPath || '').replace(/\\/g, '/').toLowerCase();
      const fontsSeg = String(litCfg.fontsSubdir || '4.字体').replace(/\\/g, '/').toLowerCase();
      if (!normRel.includes(`/${fontsSeg}/`) && !normRel.startsWith(`${fontsSeg}/`)) {
        throw Object.assign(new Error('字体不在配置允许的字体库目录内'), { statusCode: 403 });
      }
    }

    ctx.verifyCurrent(absPath, { diskUid: entry.diskUid });

    let realPath;
    try {
      realPath = normalizeLocalWinPath(await fs.promises.realpath(absPath));
    } catch {
      throw Object.assign(new Error('目标文件不存在或硬盘未连接'), { statusCode: 404 });
    }
    const driveRoot = absPath.slice(0, 3);
    if (
      !realPath ||
      realPath.toLowerCase() !== absPath.toLowerCase() ||
      isPrivacyPath(realPath, ctx.privacyConfig) ||
      !isPathWithinRoot(realPath, driveRoot)
    ) {
      throw Object.assign(new Error('目标真实路径越界或命中重解析点逃逸拦截'), { statusCode: 403 });
    }
    if (!vaultUnlocked && isMatureVaultPath(realPath, curCfg, ctx.liveDisks)) {
      throw Object.assign(new Error('分级私密文学已锁定，请先解锁'), { statusCode: 403, locked: true });
    }

    const verifiedDiskReal = ctx.verifyCurrent(realPath, { diskUid: entry.diskUid });
    const hiddenAllowedRoot = vaultUnlocked
      ? findMatchingHiddenAllowedRoot(realPath, curCfg, ctx.liveDisks)
      : '';
    const effectiveSkipHidden = hiddenAllowedRoot ? false : ctx.skipHidden;
    try {
      const attrRes = await sendRevealCommand({
        op: 'check-attr',
        targetPath: realPath,
        rootPath: resolveCheckAttrRoot(realPath, ctx, verifiedDiskReal, entry.diskUid),
        skipHidden: effectiveSkipHidden,
        skipSystem: ctx.skipSystem
      }, 3000);
      if (!attrRes?.exists || attrRes.blocked) {
        throw Object.assign(new Error('目标包含受保护的隐藏或系统属性，拒绝访问'), { statusCode: 403 });
      }
    } catch (attrErr) {
      if (attrErr && attrErr.statusCode) throw attrErr;
      throw Object.assign(new Error('无法核验目标系统属性，安全中止访问'), { statusCode: 500 });
    }

    return { absPath, realPath, isMature };
  };

  ctx.resolveGalleryRealFile = async (diskUid, relPath) => {
    const curCfg = ctx.readConfigStrict();
    if (workbenchPathFilter(curCfg)(diskUid,relPath)) {
      throw Object.assign(new Error('目标不在公开工作台范围内'), { statusCode: 403 });
    }
    const mounts = ctx.getGalleryMountMap();
    const absPath = resolveGalleryDiskPath(diskUid, relPath, curCfg, mounts);
    if (!absPath) {
      throw Object.assign(new Error('目标路径无效或对应硬盘未连接'), { statusCode: 404 });
    }
    if (isPrivacyPath(absPath, ctx.privacyConfig)) {
      throw Object.assign(new Error('命中隐私保护策略，拒绝访问'), { statusCode: 403 });
    }
    ctx.verifyCurrent(absPath, { diskUid });
    let realPath;
    try {
      realPath = normalizeLocalWinPath(await fs.promises.realpath(absPath));
    } catch {
      throw Object.assign(new Error('目标文件不存在或硬盘未连接'), { statusCode: 404 });
    }
    if (!realPath || isMatureVaultPath(realPath,curCfg,ctx.liveDisks) || isPrivacyPath(realPath, ctx.privacyConfig)) {
      throw Object.assign(new Error('目标真实路径越界或命中隐私策略'), { statusCode: 403 });
    }
    const driveRoot = absPath.slice(0, 3);
    if (!isPathWithinRoot(realPath, driveRoot)) {
      throw Object.assign(new Error('目标真实路径越出盘符边界'), { statusCode: 403 });
    }
    return { absPath, realPath };
  };

  /**
   * 门户专属 2K 动态壁纸实景缓存目录的独立安全解析器：
   * 生产环境 config.json 的 privacy.excludeNames 包含 "0.个人图书馆门户"（防止全馆扫描扫入自身数据），
   * 故对 we-scene-previews/*.mp4 使用独立白名单边界校验，既不放宽隐私防线，又确保只放行合法实景视频文件。
   */
  ctx.resolveWeScenePreviewRealFile = async (diskUid, previewRelPath) => {
    if (!isSafeWeScenePreviewRelPath(previewRelPath)) {
      throw Object.assign(new Error('非法的实景预览缓存路径'), { statusCode: 403 });
    }
    const curCfg = ctx.readConfigStrict();
    const mounts = ctx.getGalleryMountMap();
    const absDir = resolveGalleryDiskPath(diskUid, WE_SCENE_PREVIEW_DIR_REL, curCfg, mounts);
    const absPath = resolveGalleryDiskPath(diskUid, previewRelPath, curCfg, mounts);
    if (!absDir || !absPath) {
      throw Object.assign(new Error('实景预览缓存路径无效或对应硬盘未连接'), { statusCode: 404 });
    }
    ctx.verifyCurrent(absPath, { diskUid });
    let realDir;
    let realPath;
    try {
      realDir = normalizeLocalWinPath(await fs.promises.realpath(absDir));
      realPath = normalizeLocalWinPath(await fs.promises.realpath(absPath));
    } catch {
      throw Object.assign(new Error('实景预览文件不存在或硬盘未连接'), { statusCode: 404 });
    }
    if (!realDir || !realPath || !isPathWithinRoot(realPath, realDir)) {
      throw Object.assign(new Error('实景预览真实路径越出缓存目录边界'), { statusCode: 403 });
    }
    const st = await fs.promises.stat(realPath);
    if (!st.isFile()) {
      throw Object.assign(new Error('实景预览目标不是普通文件'), { statusCode: 403 });
    }
    return { absPath, realPath };
  };

  ctx.dispose = () => {
    ctx.closed = true;
    ctx.syncPending = false;
    if (ctx.syncTimer) {
      clearTimeout(ctx.syncTimer);
      ctx.syncTimer = null;
    }
    if (ctx.idlePublishTimer) {
      clearTimeout(ctx.idlePublishTimer);
      ctx.idlePublishTimer = null;
    }
    if (ctx.galleryThumbDaemon) {
      try { ctx.galleryThumbDaemon.dispose(); } catch {}
    }
  };

  return ctx;
}

export function createServer(options = {}) {
  const ctx = createServerContext(options);
  const {portalRoot,isDefaultRoot}=ctx;
  if(isDefaultRoot)flushBeforeExit=async()=>{
    if(ctx.syncTimer){clearTimeout(ctx.syncTimer);ctx.syncTimer=null;ctx.syncPending=true;}
    if(ctx.idlePublishTimer){clearTimeout(ctx.idlePublishTimer);ctx.idlePublishTimer=null;}
    await ctx.dbWriteQueue;
    if(ctx.syncPending||ctx.artifactsDirty){
      await ctx.runImmediatePrimarySync({publishMode:'full',waitIfBusy:true});
    }
    await ctx.dbWriteQueue;
  };
  let srv = null;
  let upgradeExitTriggered = false;
  function triggerGracefulUpgradeExit() {
    if (upgradeExitTriggered) return;
    upgradeExitTriggered = true;
    if (ctx.onUpgradeShutdown) {
      Promise.resolve(ctx.onUpgradeShutdown({ srv, ctx })).catch(() => {});
      return;
    }
    cancelScheduledShutdown();
    (async () => {
      try {
        await flushBeforeExit();
      } catch (err) {
        console.warn('[升级退出刷盘提醒]', err?.message || err);
      }
      killAndResetRevealDaemon('服务升级换代退出');
      if (srv) {
        try { srv.close(() => process.exit(0)); } catch {}
        try { srv.closeIdleConnections?.(); } catch {}
      }
      setTimeout(() => {
        try { srv?.closeAllConnections?.(); } catch {}
        process.exit(0);
      }, 350).unref();
    })();
  }
  const recentLaunches=new Map();
  srv=http.createServer(async(req,res)=>{
    const controller=new AbortController();
    res.once('close',()=>{if(!res.writableFinished)controller.abort()});
    try{
    const hostHeader = req.headers.host || `${ctx.host}:${ctx.port}`;
    const actualPort=Number(srv.address()?.port||ctx.port);
    if(!isAllowedHost(hostHeader)||hostHeader!=='127.0.0.1:'+actualPort){
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非法 Host 请求（防 DNS 重绑定）' }));
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${ctx.host}:${ctx.port}`);
    const pathname = urlObj.pathname;
    const reqToken=String(req.headers['x-portal-token']||'').trim();
    const hasValidToken = Boolean(ctx.localToken && reqToken && reqToken === ctx.localToken);

    // 严防外网页面跨站盲打本机接口
    if(req.headers.origin && req.headers.origin!=='http://'+hostHeader && (req.headers.origin!=='null'||ctx.strict)){
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本机来源请求' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      if (pathname === '/api/manga/doc-chunk') {
        setCorsHeaders(req, res, !ctx.strict);
      } else if (pathname.startsWith('/api/manga/pdf/') || pathname.startsWith('/vendor/pdfjs/')) {
        setMediaCorsHeaders(req, res, !ctx.strict);
      } else {
        setCorsHeaders(req, res, false);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/vendor/pdfjs/')) {
      try {
        const rel = pathname.slice('/vendor/pdfjs/'.length);
        const { realFile, mime, size } = resolveSafeVendorPdfJsFile(portalRoot, rel);
        setMediaCorsHeaders(req, res, !ctx.strict);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': size,
          'Cache-Control': 'public, max-age=86400',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        });
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileStreamSafely(req, res, fs.createReadStream(realFile));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(err.statusCode || 404, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/pdf-viewer') {
      const viewerTplPath = path.join(portalRoot, 'template', 'pdf-viewer.html');
      if (!fs.existsSync(viewerTplPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('PDF Viewer Template Not Found');
        return;
      }
      const favAsset = getPortalFaviconAsset({ portalRoot, primaryPortalDir: ctx.primaryPortalDir || '' });
      const viewerHtml = stampPortalFaviconVersion(fs.readFileSync(viewerTplPath, 'utf8'), favAsset?.versionHash || '');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
      });
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(viewerHtml);
      return;
    }

    if(pathname==='/api/catalog'&&req.method==='POST'){
      if(req.headers['x-portal-app']!=='catalog'||req.headers.origin!=='http://'+hostHeader||req.headers['sec-fetch-site']!=='same-origin'){
        sendJson(req,res,403,{ok:false});return;
      }
      ctx.ensureWhitelistFresh();
      const current=ctx.readConfigStrict();
      const index=readJson(path.join(portalRoot,'data/library-index.json'));
      if(ctx.strict&&!indexPolicyMatches(index.policy,current)){sendJson(req,res,409,{ok:false,error:'请先用刷新入口更新隐私规则'});return}
      delete index.userMarks;
      filterPublicCatalog(index,current);
      const intros=readJson(path.join(portalRoot,'data/manga-intros.json'));
      const allowed=new Set(index.items.filter(it=>it.meta?.hasIntro).map(it=>it.id));
      sendJson(req,res,200,{ok:true,index:compressJsonPayload(index).payload,intros:compressJsonPayload(Object.fromEntries(Object.entries(intros).filter(([key])=>allowed.has(key)))).payload,session:ctx.localToken});
      return;
    }

    // 本机新版 server.mjs 启动时与在跑旧进程交接端口的专用接口：
    // 1) 强校验同源 Origin + Sec-Fetch-Site + 自定义 Header，彻底拦截外网与沙盒 iframe；
    // 2) 服务端亲自重算磁盘代码指纹，仅当代码确已更新且请求方持有匹配的磁盘最新指纹时才优雅让位。
    if (pathname === '/api/system/handoff-upgrade' && req.method === 'POST') {
      if (
        req.headers['x-portal-app'] !== 'portal-lifecycle' ||
        req.headers.origin !== 'http://' + hostHeader ||
        req.headers['sec-fetch-site'] !== 'same-origin' ||
        !isAllowedHost(hostHeader)
      ) {
        sendJson(req, res, 403, { ok: false, error: '拒绝未授权的生命周期交接请求' });
        return;
      }
      try {
        const body = await readJsonBody(req, 8 * 1024);
        const expectedFingerprint = String(body?.expectedFingerprint || '').trim().toLowerCase();
        const codeStatus = ctx.getCodeStaleStatus({ bypassCache: true });
        if (!codeStatus.stale) {
          sendJson(req, res, 200, { ok: true, action: 'keep', stale: false });
          return;
        }
        if (!/^[a-f0-9]{32}$/.test(expectedFingerprint) || !isSafeTokenEqual(expectedFingerprint, codeStatus.diskFingerprint)) {
          sendJson(req, res, 403, { ok: false, error: '升级代码指纹校验未通过，拒绝交接' });
          return;
        }
        if (ctx.isRescanning || isRescanning || ctx.shuttingDown || shuttingDown) {
          sendJson(req, res, 409, { ok: false, busy: true, error: '当前正在执行目录扫描或收尾，暂不中断' });
          return;
        }
        ctx.shuttingDown = true;
        if (isDefaultRoot) shuttingDown = true;
        res.setHeader('Connection', 'close');
        sendJson(req, res, 200, { ok: true, action: 'yielding', stale: true });
        res.once('finish', () => {
          triggerGracefulUpgradeExit();
        });
        setTimeout(() => triggerGracefulUpgradeExit(), 150).unref();
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message });
      }
      return;
    }

    // 涉及本机文件浏览、启动、定位、重扫、个人标注、磁盘纳管、考据/歌词/漫画目录与播放器联动的敏感接口：
    // 若 Origin 为 null（如沙盒 iframe vs 本机 file://）或跨站请求，必须校验本机口令
    const isSensitiveApi =
      (req.method === 'POST' && (
        pathname === '/api/open' ||
        pathname === '/api/launch' ||
        pathname === '/api/browse' ||
        pathname === '/api/rescan' ||
        pathname === '/api/marks' ||
        pathname === '/api/marks/clear-history' ||
        pathname === '/api/marks/clear-history/preview' ||
        pathname === '/api/vault/setup' ||
        pathname === '/api/vault/unlock' ||
        pathname === '/api/vault/lock' ||
        pathname === '/api/disks/adopt' ||
        pathname === '/api/media/text' ||
        pathname === '/api/manga/toc' ||
        pathname === '/api/manga/pdf-ticket' ||
        pathname === '/api/player/open' ||
        pathname === '/api/players/trust/prepare' ||
        pathname === '/api/players/trust' ||
        pathname === '/api/gallery/mark' ||
        pathname === '/api/gallery/tags/batch' ||
        pathname === '/api/gallery/open' ||
        pathname === '/api/gallery/we-capture' ||
        pathname === '/api/gallery/artist-metadata' ||
        pathname === '/api/photos/mark' ||
        pathname === '/api/photos/album-cover' ||
        pathname === '/api/photos/open' ||
        pathname === '/api/music/mark' ||
        pathname === '/api/music/open' ||
        pathname === '/api/books/mark' ||
        pathname === '/api/books/open' ||
        pathname === '/api/books/metadata' ||
        pathname === '/api/books/cover/upload' ||
        pathname === '/api/videos/mark' ||
        pathname === '/api/videos/open' ||
        pathname === '/api/videos/metadata' ||
        pathname === '/api/videos/cover/upload' ||
        pathname === '/api/videos/cover/extract-frame' ||
        pathname === '/api/system/restart-if-stale' ||
        pathname === '/api/program/sync-overwrite' ||
        pathname === '/api/program/open-dir'
      )) ||
      (req.method === 'GET' && (
        pathname === '/api/bootstrap' ||
        pathname === '/api/marks' ||
        pathname === '/api/vault/status' ||
        pathname === '/api/vault/catalog' ||
        pathname === '/api/disks/candidates' ||
        pathname === '/api/media/lyrics' ||
        pathname === '/api/manga/toc' ||
        pathname === '/api/gallery/index' ||
        pathname === '/api/gallery/artist-pages' ||
        pathname === '/api/gallery/artist-detail' ||
        pathname === '/api/photos/index' ||
        pathname === '/api/music/index' ||
        pathname === '/api/music/lyrics' ||
        pathname === '/api/music/album-readme' ||
        pathname === '/api/music/booklet/pages' ||
        pathname === '/api/books/index' ||
        pathname === '/api/books/toc' ||
        pathname === '/api/books/chapter' ||
        pathname === '/api/books/search' ||
        pathname === '/api/books/fonts' ||
        pathname === '/api/videos/index' ||
        pathname === '/api/videos/detail' ||
        pathname === '/api/program/difference'
      ));

    if (isSensitiveApi && !isAuthorizedApiRequest({
      host: hostHeader,
      origin: req.headers.origin || '',
      secFetchSite: req.headers['sec-fetch-site'] || '',
      token: reqToken,
      expectedToken: ctx.localToken,
      requireWriteAuth: true
    })) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: '缺少有效本机门户口令，拒绝沙盒或跨站请求' }));
      return;
    }

    // 浏览器原生媒体标签 GET/HEAD 接口（<audio> / <img> / <iframe pdf>）：
    // 要求同源 Referer/Origin 为本机服务端口或携带匹配当前会话的 token
    const isMediaGetApi =
      (req.method === 'GET' || req.method === 'HEAD') && (
        pathname === '/api/media/audio' ||
        pathname === '/api/manga/page' ||
        pathname === '/api/manga/pdf' ||
        pathname === '/api/gallery/thumb' ||
        pathname === '/api/gallery/image' ||
        pathname === '/api/gallery/video' ||
        pathname === '/api/gallery/artist-cover' ||
        pathname === '/api/photos/thumb' ||
        pathname === '/api/photos/image' ||
        pathname === '/api/photos/video' ||
        pathname === '/api/music/cover' ||
        pathname === '/api/music/stream' ||
        pathname === '/api/music/booklet/page' ||
        pathname === '/api/books/cover' ||
        pathname === '/api/books/epub/asset' ||
        pathname === '/api/books/font' ||
        pathname === '/api/videos/cover' ||
        pathname === '/api/videos/avatar' ||
        pathname === '/api/videos/stream' ||
        pathname === '/api/videos/subtitle' ||
        pathname.startsWith('/api/thumbs/')
      );

    const mediaQueryToken = String(urlObj.searchParams.get('token') || '').trim();
    const effectiveMediaToken = reqToken || mediaQueryToken;
    const hasValidMediaToken = Boolean(ctx.localToken && effectiveMediaToken && effectiveMediaToken === ctx.localToken);

    if (isMediaGetApi && !isAuthorizedMediaGetRequest({
      host: hostHeader,
      origin: req.headers.origin || '',
      referer: req.headers.referer || '',
      secFetchSite: req.headers['sec-fetch-site'] || '',
      token: effectiveMediaToken,
      expectedToken: ctx.localToken,
      serverPort: actualPort
    })) {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Cross-Origin-Resource-Policy': 'same-origin'
      });
      res.end(JSON.stringify({ ok: false, error: '媒体资源访问未通过同源或本机口令校验' }));
      return;
    }

    const reqVaultToken = String(req.headers['x-vault-token'] || urlObj.searchParams.get('vt') || '').trim();
    const reqVaultUnlocked = ctx.vaultSessions.isUnlocked(reqVaultToken);
    const getVaultCatalog = (refresh = false) => {
      const curCfg = ctx.readConfigStrict();
      const policy = policyKey(curCfg);
      if (!refresh) {
        ctx.ensureWhitelistFresh();
      }
      const built = getVaultCatalogRuntime({
        config: curCfg,
        disks: ctx.liveDisks || [],
        refresh,
        refreshLiveDisks: () => {
          const snap = ctx.reloadWhitelist();
          return Array.isArray(snap?.liveDisks) ? snap.liveDisks : [];
        },
        mountedDrives: ctx.getMountedDrives(),
        cache: ctx.vaultCache,
        policy,
        ttlMs: 10000
      });
      if (Array.isArray(built?.liveDisks)) {
        ctx.liveDisks = built.liveDisks;
      }
      return built;
    };
    const isStrictLocalAdminRequest = () => {
      if (!isAllowedHost(hostHeader)) return false;
      if (!isSafeTokenEqual(reqToken, ctx.localToken)) return false;
      const originHdr = String(req.headers.origin || '').trim();
      const sfsHdr = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      const refererHdr = String(req.headers.referer || '').trim();
      const expectedOrigin = `http://${hostHeader}`;
      if (originHdr && originHdr !== expectedOrigin) return false;
      if (sfsHdr && sfsHdr !== 'same-origin') return false;
      if (refererHdr && refererHdr !== expectedOrigin && !refererHdr.startsWith(`${expectedOrigin}/`)) return false;
      return true;
    };
    const resolveOnlinePrimaryPortalDir = () => {
      const curCfg = ctx.readConfigStrict();
      const knownDisks = ctx.withDbRead((db) => db.listDisks(), []);
      const mountedOverride = typeof options.mountedDrivesProvider === 'function'
        ? options.mountedDrivesProvider()
        : null;
      let primaryDir = null;
      try {
        primaryDir = findPrimaryPortalDir({
          config: curCfg,
          knownDisks,
          mountedDrives: mountedOverride
        });
      } catch (err) {
        throw Object.assign(new Error(err?.message || '移动主盘身份核验失败'), { statusCode: 409 });
      }
      if (!primaryDir) return null;
      if (path.resolve(primaryDir).toLowerCase() === path.resolve(ctx.portalRoot).toLowerCase()) {
        return null;
      }
      return primaryDir;
    };
    const buildReqState = (allowVault = reqVaultUnlocked) => {
      if (!allowVault) return ctx;
      const vData = getVaultCatalog(false);
      const mergedWl = new Map(ctx.itemWhitelist);
      for (const [k, v] of vData.whitelistMap.entries()) {
        if (!mergedWl.has(k)) mergedWl.set(k, v);
      }
      const mergedDirs = [...ctx.allowedDirRoots, ...vData.allowedRoots];
      return Object.assign(Object.create(ctx), {
        itemWhitelist: mergedWl,
        allowedDirRoots: mergedDirs,
        vaultUnlocked: true
      });
    };
    const isTargetMatureNoTrace = (target) => {
      if (!target) return false;
      if (target.entry && target.entry.isMatureVault) return true;
      return isMatureVaultPath(target.realPath || target.path || '', ctx.readConfig(), ctx.liveDisks);
    };

    if (isSensitiveApi || isMediaGetApi) {
      ctx.ensureWhitelistFresh();
    }

    if (req.method === 'POST' && pathname === '/api/system/restart-if-stale') {
      try {
        const codeStatus = ctx.getCodeStaleStatus({ bypassCache: true });
        if (!codeStatus.stale) {
          sendJson(req, res, 409, { ok: false, stale: false, error: '当前后台服务已是最新代码，无需重启' }, hasValidToken);
          return;
        }
        if (ctx.isRescanning || isRescanning || ctx.shuttingDown || shuttingDown) {
          sendJson(req, res, 409, { ok: false, busy: true, error: '当前正在执行目录扫描或收尾，请稍后再试' }, hasValidToken);
          return;
        }
        const entryScript = resolveSafeServerEntryScript(portalRoot);
        const childArgs = [entryScript, '--wait-takeover', ...(AUTO_EXIT ? ['--auto-exit'] : [])];
        ctx.shuttingDown = true;
        if (isDefaultRoot) shuttingDown = true;
        try {
          if (ctx.spawnReplacementFn) {
            ctx.spawnReplacementFn({ execPath: process.execPath, args: childArgs, cwd: portalRoot });
          } else {
            const child = spawn(process.execPath, childArgs, {
              cwd: portalRoot,
              detached: true,
              stdio: 'ignore',
              windowsHide: true
            });
            child.unref();
          }
        } catch (spawnErr) {
          ctx.shuttingDown = false;
          if (isDefaultRoot) shuttingDown = false;
          throw spawnErr;
        }
        res.setHeader('Connection', 'close');
        sendJson(req, res, 200, { ok: true, restarting: true }, hasValidToken);
        res.once('finish', () => {
          triggerGracefulUpgradeExit();
        });
        setTimeout(() => triggerGracefulUpgradeExit(), 150).unref();
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
    if(!hasValidToken){
      const id=urlObj.searchParams.get('launch');
      const launchReady=id?Boolean(recentLaunches.get(id)>Date.now()-30000):undefined;
      sendJson(req,res,200,{ok:true,service:'personal-library-portal',version:'2.1.0',protocolVersion:'2.1.0',appVersion:APP_VERSION,launchReady});return;
    }
      ctx.ensureWhitelistFresh();
      const playersPublic=toPublicPlayersView(ctx.getPlayersStatus());
      const codeStatus = ctx.getCodeStaleStatus();
      sendJson(req, res, 200, {
        ok: true,
        service: 'personal-library-portal',
        host: ctx.host,
        port: actualPort || ctx.port,
        indexedItems: ctx.itemWhitelist.size,
        needsRefresh: Boolean(ctx.whitelistError),
        generatedAtLocal: ctx.lastGeneratedAtLocal,
        offlineDriveIds: ctx.lastOfflineDriveIds,
        retainedOfflineCount: ctx.lastRetainedOfflineCount,
        rescanning: ctx.isRescanning || isRescanning,
        rescanStage: ctx.rescanStage || '',
        rescanStartedAtMs: ctx.rescanStartedAtMs || 0,
        artifactsDirty: Boolean(ctx.artifactsDirty),
        autoExit: AUTO_EXIT,
        activeSessions,
        daemonPid: revealProc ? revealProc.pid : 0,
        players: playersPublic,
        pdfjsReady: hasLocalPdfJsRuntime(portalRoot),
        codeFingerprint: codeStatus.bootFingerprint,
        codeStale: codeStatus.stale,
        programDifference: ctx.programDifference,
        capabilities: ['open', 'launch', 'browse', 'rescan', 'bootstrap', 'marks', 'disks', 'media', 'manga', 'player', 'thumbs', 'gallery', 'photos', 'music', 'books', 'videos', 'program', ...(hasLocalPdfJsRuntime(portalRoot) ? ['pdfjs'] : [])]
      }, true);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/program/difference') {
      if (!isStrictLocalAdminRequest()) {
        sendJson(req, res, 403, { ok: false, error: '拒绝未通过同源与本机管理鉴权的程序诊断请求' }, false);
        return;
      }
      try {
        const primaryDir = resolveOnlinePrimaryPortalDir();
        if (!primaryDir) {
          sendJson(req, res, 200, {
            ok: true,
            online: false,
            programDifference: ctx.programDifference || null,
            message: '移动主盘当前未连接，请插上主盘后刷新查看最新程序差异。'
          }, false);
          return;
        }
        const diff = inspectProgramDifferenceDetailed(ctx.portalRoot, primaryDir);
        ctx.programDifference = diff;
        sendJson(req, res, 200, {
          ok: true,
          online: true,
          programDifference: diff
        }, false);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, false);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/program/sync-overwrite') {
      if (!isStrictLocalAdminRequest()) {
        sendJson(req, res, 403, { ok: false, error: '拒绝未通过同源与本机管理鉴权的程序覆写请求' }, false);
        return;
      }
      if (ctx.isRescanning || isRescanning || ctx.shuttingDown || shuttingDown) {
        sendJson(req, res, 409, { ok: false, busy: true, error: '当前正在执行目录扫描或服务重启，请稍后再执行程序覆写' }, false);
        return;
      }
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const direction = String(body?.direction || '').trim();
        if (direction !== 'peer_to_local' && direction !== 'local_to_peer') {
          sendJson(req, res, 400, { ok: false, error: '无效的覆写方向，仅支持 peer_to_local 或 local_to_peer' }, false);
          return;
        }
        const primaryDir = resolveOnlinePrimaryPortalDir();
        if (!primaryDir) {
          sendJson(req, res, 409, { ok: false, online: false, error: '移动主盘当前未连接或与当前目录相同，请先连接移动主盘后再执行程序覆写。' }, false);
          return;
        }
        const overwriteRes = overwriteProgramRuntimeFiles(ctx.portalRoot, primaryDir, { direction });
        const refreshedDiff = inspectProgramDifferenceDetailed(ctx.portalRoot, primaryDir);
        ctx.programDifference = refreshedDiff;
        const codeStatus = ctx.getCodeStaleStatus({ bypassCache: true });
        sendJson(req, res, 200, {
          ok: true,
          direction: overwriteRes.direction,
          sourceRoot: overwriteRes.sourceRoot,
          targetRoot: overwriteRes.targetRoot,
          backupDir: overwriteRes.backupDir,
          updatedFiles: overwriteRes.updatedFiles,
          removedFiles: overwriteRes.removedFiles,
          unchangedCount: overwriteRes.unchangedCount,
          requiresRestart: true,
          codeStale: codeStatus.stale,
          programDifference: refreshedDiff
        }, false);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, false);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/program/open-dir') {
      if (!isStrictLocalAdminRequest()) {
        sendJson(req, res, 403, { ok: false, error: '拒绝未通过同源与本机管理鉴权的目录定位请求' }, false);
        return;
      }
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const target = String(body?.target || '').trim();
        if (target !== 'local' && target !== 'peer') {
          sendJson(req, res, 400, { ok: false, error: '无效的定位目标，仅支持 local（本机目录）或 peer（主盘目录）' }, false);
          return;
        }
        let dir = '';
        if (target === 'local') {
          dir = path.resolve(ctx.portalRoot);
          if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
            sendJson(req, res, 404, { ok: false, error: '本机门户目录当前不可访问' }, false);
            return;
          }
        } else {
          const primaryDir = resolveOnlinePrimaryPortalDir();
          if (!primaryDir) {
            sendJson(req, res, 409, { ok: false, online: false, error: '移动主盘当前未连接，无法定位主盘目录。' }, false);
            return;
          }
          dir = path.resolve(primaryDir);
        }
        if (ctx.openProgramDirFn) {
          await ctx.openProgramDirFn({ target, dir });
        } else if (process.env.LIBRARY_PORTAL_MOCK_OPEN_DIR !== '1') {
          await openInExplorer(dir, 'dir', ctx.openLogPath);
        }
        sendJson(req, res, 200, {
          ok: true,
          target,
          dir
        }, false);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, false);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      try {
        // 刷新实时在线盘符与白名单重映射（支持热插拔与盘符漂移免重扫即刻生效）
        const liveSnap = ctx.reloadWhitelist();
        const dbData = ctx.withDbRead((db) => ({
          marksList:db.listUserMarks().filter(ctx.visibleMark),pendingSync:db.getMeta('pending_sync')==='1',
          disks: db.listDisks()
        }), { marksList: [], disks: [] });
        const marks = toEffectiveMarksMap(dbData.marksList);
        const markStats = computeMarkStats(dbData.marksList);
        const playersPublic = toPublicPlayersView(ctx.getPlayersStatus());
        const effectiveDisks = (liveSnap && Array.isArray(liveSnap.liveDisks) && liveSnap.liveDisks.length > 0)
          ? liveSnap.liveDisks
          : (dbData.disks.length > 0 ? dbData.disks : ctx.lastDrivesSnapshot);
        const codeStatus = ctx.getCodeStaleStatus();
        sendJson(req, res, 200, {
          ok: true,
          generatedAtLocal: ctx.lastGeneratedAtLocal,
          indexedItems: ctx.itemWhitelist.size,
          offlineDriveIds: ctx.lastOfflineDriveIds,
          retainedOfflineCount: ctx.lastRetainedOfflineCount,
          marks, markStats, pendingSync:!!dbData.pendingSync,
          disks: effectiveDisks,
          players: playersPublic,
          codeFingerprint: codeStatus.bootFingerprint,
          codeStale: codeStatus.stale,
        programDifference: ctx.programDifference,
          vault: {
            enabled: normalizeMatureVaultConfig(ctx.readConfig()).enabled,
            ...ctx.vaultSessions.getStatus(reqVaultToken)
          },
          capabilities: ['open', 'launch', 'browse', 'rescan', 'bootstrap', 'marks', 'disks', 'media', 'manga', 'player', 'thumbs', 'gallery', 'photos', 'music', 'books', 'videos', 'vault', 'program']
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/vault/status') {
      try {
        const vCfg = normalizeMatureVaultConfig(ctx.readConfig());
        const st = ctx.vaultSessions.getStatus(reqVaultToken);
        sendJson(req, res, 200, {
          ok: true,
          enabled: vCfg.enabled,
          hasPassword: st.hasPassword,
          unlocked: st.unlocked,
          categoryMeta: {
            id: vCfg.categoryId,
            title: vCfg.title,
            subtitle: vCfg.subtitle,
            icon: vCfg.icon
          }
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/vault/setup') {
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const password = typeof body.password === 'string' ? body.password : '';
        const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const resSetup = ctx.vaultSessions.setup({ password, currentPassword });
        ctx.vaultCache = { data: null, builtAtMs: 0 };
        sendJson(req, res, 200, { ok: true, ...resSetup }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, {
          ok: false,
          error: err.message,
          retryAfterSec: err.retryAfterSec
        }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/vault/unlock') {
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const password = typeof body.password === 'string' ? body.password : '';
        const resUnlock = ctx.vaultSessions.unlock(password);
        ctx.vaultCache = { data: null, builtAtMs: 0 };
        sendJson(req, res, 200, { ok: true, ...resUnlock }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, {
          ok: false,
          error: err.message,
          needsSetup: Boolean(err.needsSetup),
          retryAfterSec: err.retryAfterSec
        }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/vault/lock') {
      try {
        let lockAll = false;
        try {
          const body = await readJsonBody(req, 8 * 1024);
          lockAll = body?.lockAll === true;
        } catch {}
        const resLock = ctx.vaultSessions.lock(reqVaultToken, { lockAll });
        ctx.vaultCache = { data:null, builtAtMs:0 };
        ctx.booksMatureCache = { data:null, builtAtMs:0 };
        sendJson(req, res, 200, { ok: true, ...resLock }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/vault/catalog') {
      try {
        if (!reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密区已锁定，请先输入密码解锁' }, hasValidToken);
          return;
        }
        const refresh = urlObj.searchParams.get('refresh') === '1';
        const vData = getVaultCatalog(refresh);
        sendJson(req, res, 200, {
          ok: true,
          vaultCategory: vData.vaultCategory,
          items: vData.items,
          embeddedFolders: vData.embeddedFolders
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/marks') {
      try {
        const workKeyParam = String(urlObj.searchParams.get('workKey') || '').trim();
        if (workKeyParam) {
          const single = ctx.withDbRead((db) => db.getUserMark(workKeyParam), null);
          if(single&&!ctx.visibleMark(single)){sendJson(req,res,404,{ok:false});return;}
          sendJson(req, res, 200, {
            ok: true,
            workKey: workKeyParam,
            mark: isEffectiveUserMark(single) ? single : null
          }, hasValidToken);
          return;
        }
        const marksList=ctx.withDbRead(db=>db.listUserMarks().filter(ctx.visibleMark),[]);
        sendJson(req, res, 200, {
          ok: true,
          marks: toEffectiveMarksMap(marksList),
          markStats: computeMarkStats(marksList)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/marks') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const workKey = typeof body.workKey === 'string' ? body.workKey.trim() : '';
        if (!workKey || workKey.length > 512 || /[\x00-\x1f]/.test(workKey)) {
          sendJson(req, res, 400, { ok: false, error: '缺少或包含非法 workKey 标识' }, hasValidToken);
          return;
        }

        const curCfg = ctx.readConfig();
        const vaultEnabled = normalizeMatureVaultConfig(curCfg).enabled;
        const blockedMarkPath = workbenchPathFilter(curCfg);
        if (ctx.strict && !ctx.visibleKeys.has(workKey)) {
          sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
          return;
        }
        if (!ctx.strict && vaultEnabled && !reqVaultUnlocked && !ctx.visibleKeys.has(workKey)) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密区未解锁或作品不在公开目录中，禁止写入标注' }, hasValidToken);
          return;
        }
        const action = String(body.action || 'upsert').trim().toLowerCase();
        if (action === 'clear') {
          const result = await ctx.withDbWrite((db) => {
            db.clearUserMark(workKey);
            const marksList = db.listUserMarks().filter(ctx.visibleMark);
            return { markStats: computeMarkStats(marksList) };
          });
          ctx.scheduleDebouncedPrimarySync();
          sendJson(req, res, 200, {
            ok: true,
            cleared: true,
            workKey,
            mark: null,
            markStats: result.markStats
          }, hasValidToken);
          return;
        }

        const patch = {};
        if (body.status !== undefined) {
          const s = String(body.status || '').trim().toLowerCase();
          if (!VALID_MARK_STATUSES.has(s)) {
            sendJson(req, res, 400, { ok: false, error: `非法状态值：${body.status}` }, hasValidToken);
            return;
          }
          patch.status = s;
        }
        if (body.starred !== undefined) {
          patch.starred = Boolean(body.starred);
        }
        if (body.rating !== undefined) {
          if (body.rating === null || body.rating === '') {
            patch.rating = null;
          } else {
            const r = Number(body.rating);
            if (!Number.isInteger(r) || r < 1 || r > 5) {
              sendJson(req, res, 400, { ok: false, error: '评分仅支持 1~5 的整数或空值' }, hasValidToken);
              return;
            }
            patch.rating = r;
          }
        }
        if (body.note !== undefined) {
          const noteText = String(body.note ?? '');
          if (noteText.length > 8000) {
            sendJson(req, res, 400, { ok: false, error: '笔记内容超过 8000 字上限' }, hasValidToken);
            return;
          }
          patch.note = noteText;
        }
        if (body.categoryId !== undefined) {
          patch.categoryId = String(body.categoryId || '').trim().slice(0, 64);
        }
        if (body.titleSnapshot !== undefined) {
          patch.titleSnapshot = String(body.titleSnapshot || '').trim().slice(0, 300);
        }
        if (body.lastTargetRel !== undefined) {
          if (body.lastTargetRel === null || body.lastTargetRel === '') {
            patch.lastTargetRel = null;
          } else {
            const normRel = normalizeRelPath(String(body.lastTargetRel));
            if (normRel === null) {
              sendJson(req, res, 400, { ok: false, error: '非法续播相对路径' }, hasValidToken);
              return;
            }
            if (blockedMarkPath('', normRel) || (vaultEnabled && !reqVaultUnlocked && isMatureVaultRelPath('', normRel, curCfg))) {
              sendJson(req, res, 403, {
                ok: false,
                locked: Boolean(vaultEnabled && !reqVaultUnlocked),
                error: '续播路径命中隐私或未解锁分级规则，禁止写入'
              }, hasValidToken);
              return;
            }
            patch.lastTargetRel = normRel;
          }
        }
        if (body.lastTargetLabel !== undefined) {
          patch.lastTargetLabel = body.lastTargetLabel == null ? null : String(body.lastTargetLabel).trim().slice(0, 300);
        }
        if (body.lastPosition !== undefined) {
          if (body.lastPosition === null) {
            patch.lastPosition = null;
          } else if (typeof body.lastPosition === 'object' && !Array.isArray(body.lastPosition)) {
            const serialized = JSON.stringify(body.lastPosition);
            if (serialized.length > 4096) {
              sendJson(req, res, 400, { ok: false, error: '进度扩展字段过大' }, hasValidToken);
              return;
            }
            patch.lastPosition = body.lastPosition;
          } else {
            sendJson(req, res, 400, { ok: false, error: 'lastPosition 必须为对象或 null' }, hasValidToken);
            return;
          }
        }

        if(patch.lastPosition&&patch.status==='watching')patch.autoProgress=true;
        const result = await ctx.withDbWrite((db) => {
          const saved = db.upsertUserMark(workKey, patch);
          const marksList = db.listUserMarks().filter(ctx.visibleMark);
          return {
            mark: isEffectiveUserMark(saved) ? saved : null,
            rawMark: saved,
            markStats: computeMarkStats(marksList)
          };
        });
        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          workKey,
          mark: result.mark,
          markStats: result.markStats
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && (pathname === '/api/marks/clear-history' || pathname === '/api/marks/clear-history/preview')) {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const scope = String(body.scope || '').trim().toLowerCase();
        if (!['recent', 'watching', 'all'].includes(scope)) {
          sendJson(req, res, 400, { ok: false, error: `非法清理范围：${body.scope || ''}` }, hasValidToken);
          return;
        }

        let targetKeys = null;
        if (body.workKeys !== undefined && body.workKeys !== null) {
          if (!Array.isArray(body.workKeys) || body.workKeys.length === 0 || body.workKeys.length > 500) {
            sendJson(req, res, 400, { ok: false, error: 'workKeys 必须为 1~500 项的非空数组' }, hasValidToken);
            return;
          }
          const curCfg = ctx.readConfigStrict();
          const vaultEnabled = normalizeMatureVaultConfig(curCfg).enabled;
          const blockedClearPath = workbenchPathFilter(curCfg);
          const wbCacheMemo = new Map();
          const getCachedWorkbenchState = (key) => {
            if (wbCacheMemo.has(key)) return wbCacheMemo.get(key);
            const specs = {
              books: { idx: 'booksIndex', lkp: 'booksLookup', file: 'books-index.json', schema: BOOKS_INDEX_SCHEMA, arr: 'books', build: buildBooksLookup },
              gallery: { idx: 'galleryIndex', lkp: 'galleryLookup', file: 'gallery-index.json', schema: GALLERY_INDEX_SCHEMA, arr: 'assets', build: buildGalleryLookup },
              music: { idx: 'musicIndex', lkp: 'musicLookup', file: 'music-index.json', schema: MUSIC_INDEX_SCHEMA, arr: 'tracks', build: buildMusicLookup },
              photos: { idx: 'photosIndex', lkp: 'photosLookup', file: 'photos-index.json', schema: PHOTOS_INDEX_SCHEMA, arr: 'items', build: buildPhotosLookup },
              videos: { idx: 'videosIndex', lkp: 'videosLookup', file: 'videos-index.json', schema: VIDEOS_INDEX_SCHEMA, arr: 'works', build: buildVideosLookup }
            };
            const sp = specs[key];
            if (!sp) return { index: null, lookup: null };
            let resState = { index: null, lookup: null };
            if (ctx[sp.idx] && ctx[sp.lkp] && currentWorkbenchIndex(key, ctx[sp.idx], curCfg)) {
              resState = { index: ctx[sp.idx], lookup: ctx[sp.lkp] };
            } else {
              const diskFile = path.join(portalRoot, 'data', sp.file);
              if (fs.existsSync(diskFile)) {
                try {
                  const cached = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
                  if (
                    cached &&
                    cached.schemaVersion === sp.schema &&
                    Array.isArray(cached[sp.arr]) &&
                    ['complete', 'partial'].includes(checkWorkbenchCoverage(key, cached, curCfg))
                  ) {
                    ctx[sp.idx] = cached;
                    ctx[sp.lkp] = sp.build(cached);
                    resState = { index: ctx[sp.idx], lookup: ctx[sp.lkp] };
                  }
                } catch {}
              }
            }
            wbCacheMemo.set(key, resState);
            return resState;
          };

          const cleaned = [];
          for (const rawKey of body.workKeys) {
            const k = typeof rawKey === 'string' ? rawKey.trim() : '';
            if (!k || k.length > 512 || /[\x00-\x1f]/.test(k)) {
              sendJson(req, res, 400, { ok: false, error: 'workKeys 包含非法标识' }, hasValidToken);
              return;
            }
            if (isPhotoAlbumCoverWorkKey(k)) {
              sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
              return;
            }
            if (isGalleryAssetWorkKey(k)) {
              const { lookup: gLookup } = getCachedWorkbenchState('gallery');
              if (!reqVaultUnlocked && gLookup?.matureWorkKeys?.has(k)) {
                sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密区未解锁，无法清理该作品记录' }, hasValidToken);
                return;
              }
              if (ctx.strict && !ctx.visibleKeys.has(k) && !gLookup?.visibleWorkKeys?.has(k)) {
                sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
                return;
              }
            } else if (isBookWorkKey(k)) {
              const { index: bIndex, lookup: bLookup } = getCachedWorkbenchState('books');
              const matchedBook = (bIndex?.books || []).find((b) => b && b.workKey === k);
              if (matchedBook) {
                if (matchedBook.isMature || blockedClearPath(matchedBook.diskUid, matchedBook.relPath) || isMatureVaultRelPath(matchedBook.diskUid, matchedBook.relPath, curCfg)) {
                  sendJson(req, res, 403, { ok: false, locked: !reqVaultUnlocked, error: '分级私密文学严格无痕隔离，禁止操作' }, hasValidToken);
                  return;
                }
              } else if (isMatureVaultRelPath('', k.slice('book::'.length), curCfg)) {
                sendJson(req, res, 403, { ok: false, locked: !reqVaultUnlocked, error: '分级私密文学严格无痕隔离，禁止操作' }, hasValidToken);
                return;
              }
              if (ctx.strict && !ctx.visibleKeys.has(k) && !bLookup?.visibleWorkKeys?.has(k)) {
                sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
                return;
              }
            } else if (isMusicTrackWorkKey(k)) {
              const { lookup: mLookup } = getCachedWorkbenchState('music');
              if (ctx.strict && !ctx.visibleKeys.has(k) && !mLookup?.visibleWorkKeys?.has(k)) {
                sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
                return;
              }
            } else if (isPhotoAssetWorkKey(k)) {
              const { lookup: pLookup } = getCachedWorkbenchState('photos');
              if (ctx.strict && !ctx.visibleKeys.has(k) && !pLookup?.visibleWorkKeys?.has(k)) {
                sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
                return;
              }
            } else if (isVideoWorkKey(k)) {
              const { lookup: vLookup } = getCachedWorkbenchState('videos');
              if (ctx.strict && !ctx.visibleKeys.has(k) && !vLookup?.visibleWorkKeys?.has(k)) {
                sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
                return;
              }
            } else {
              if (ctx.strict && !ctx.visibleKeys.has(k)) {
                sendJson(req, res, 403, { ok: false, error: '当前目录无此作品' }, hasValidToken);
                return;
              }
              if (!ctx.strict && vaultEnabled && !reqVaultUnlocked && !ctx.visibleKeys.has(k)) {
                sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密区未解锁或作品不在公开目录中，禁止清理记录' }, hasValidToken);
                return;
              }
            }
            cleaned.push(k);
          }
          targetKeys = cleaned;
        } else if (ctx.strict) {
          targetKeys = Array.from(ctx.visibleKeys);
        }

        // 单独的预览地址让旧版服务直接拒绝，避免把预览当作清理。
        const range = body.workKeys != null ? 'selection' : ctx.strict ? 'visible' : 'library';
        if (pathname.endsWith('/preview')) {
          const plan = ctx.withDbRead(db => db.planTrackingHistory({ scope, workKeys: targetKeys }));
          if (!plan) {
            sendJson(req, res, 503, { ok: false, error: '当前无法读取历史记录' }, hasValidToken);
            return;
          }
          sendJson(req, res, 200, {
            ok: true, scope, range, revision: plan.revision,
            affectedCount: plan.updates.length,
            recentCount: plan.updates.filter(u => u.patch.openCount !== undefined).length,
            watchingCount: plan.updates.filter(u => u.patch.status !== undefined).length
          }, hasValidToken);
          return;
        }
        const result = await ctx.withDbWrite((db) => {
          const cleared = db.clearTrackingHistory({ scope, workKeys: targetKeys, expectedRevision: body.expectedRevision });
          const visibleList = db.listUserMarks().filter(ctx.visibleMark);
          return {
            ...cleared,
            marks: toEffectiveMarksMap(visibleList),
            markStats: computeMarkStats(visibleList)
          };
        });
        if (result.affectedCount > 0) {
          ctx.scheduleDebouncedPrimarySync();
        }
        sendJson(req, res, 200, {
          ok: true,
          scope: result.scope,
          range,
          affectedCount: result.affectedCount,
          clearedWorkKeys: result.clearedWorkKeys,
          marks: result.marks,
          markStats: result.markStats
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/disks/candidates') {
      try {
        const curCfg = ctx.readConfig();
        const knownDisks = ctx.withDbRead((db) => db.listDisks(), []);
        const mounted = ctx.getMountedDrives();
        const discovery = discoverDrives({
          paired:ctx.strict, includeCandidates:true,
          configDrives: curCfg.drives || [],
          knownDisks,
          mountedDrives: mounted,
          autoIssueIdentity: false
        });
        const candidates=await Promise.all((discovery.unmanagedDrives||[]).map(async u=>{
          const probe=u.isSystemDrive?{detectedDirs:[],suggestedPreset:'media-overflow'}:await inspectCandidateDriveRoot(u.root,curCfg.privacy||ctx.privacyConfig);
          return {
            ...u,
            usedPercent: u.totalBytes > 0 ? Number(((u.usedBytes / u.totalBytes) * 100).toFixed(2)) : 0,
            detectedDirs: probe.detectedDirs,
            suggestedPreset: probe.suggestedPreset
          };
        }));
        sendJson(req, res, 200, {
          ok: true,
          managedDisks: discovery.disks,
          candidates,
          presets: VALID_DISK_PRESETS,
          warnings: discovery.warnings || []
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/disks/adopt') {
      if (ctx.isRescanning || isRescanning) {
        sendJson(req, res, 409, { ok: false, error: '当前已有扫描或纳管任务正在进行，请稍候' }, hasValidToken);
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, 32 * 1024);
      } catch (err) {
        sendJson(req, res, 400, { ok: false, error: err.message }, hasValidToken);
        return;
      }

      const normRoot = normalizeMountRoot(typeof body.root === 'string' ? body.root : '');
      if (!normRoot) {
        sendJson(req, res, 400, { ok: false, error: '缺少或包含非法硬盘根路径 root' }, hasValidToken);
        return;
      }
      const preset = String(body.preset || 'media-overflow').trim();
      if (!VALID_DISK_PRESET_SET.has(preset)) {
        sendJson(req, res, 400, { ok: false, error: `不支持的盘角色预设：${preset}` }, hasValidToken);
        return;
      }

      if(ctx.isRescanning||isRescanning){sendJson(req,res,409,{ok:false,error:'正在刷新'});return;}
      const stages = newRefreshStages();
      ctx.isRescanning = true;
      if (ctx.isDefaultRoot) isRescanning = true;
      try {
        const curCfg = ctx.readConfigStrict();
        const knownDisks = ctx.withDbRead((db) => db.listDisks(), []);
        const mounted = ctx.getMountedDrives();
        const discovery = discoverDrives({
          paired:ctx.strict, includeCandidates:true,
          configDrives: curCfg.drives || [],
          knownDisks,
          mountedDrives: mounted,
          autoIssueIdentity: false
        });

        const alreadyManaged = (discovery.disks || []).find(
          (d) => d.isOnline && d.currentRoot && d.currentRoot.toLowerCase() === normRoot.toLowerCase()
        );
        if (alreadyManaged) {
          sendJson(req, res, 409, {
            ok: false,
            error: `该硬盘已纳管（${alreadyManaged.label || alreadyManaged.diskUid}），无需重复添加`
          }, hasValidToken);
          return;
        }

        const candidate = (discovery.unmanagedDrives || []).find(
          (u) => u.root && u.root.toLowerCase() === normRoot.toLowerCase()
        );
        if (!candidate) {
          sendJson(req, res, 400, { ok: false, error: '目标路径不在当前在线未纳管硬盘列表中，拒绝纳管' }, hasValidToken);
          return;
        }
        if(candidate.isSystemDrive){
          sendJson(req, res, 400, { ok: false, error: '默认禁止纳管操作系统所在盘（C 盘），请仅选择馆藏数据硬盘' }, hasValidToken);
          return;
        }

        if(ctx.strict&&(!candidate.volumeSerial||candidate.volumeSerial!==body.volumeSerial)){
          sendJson(req,res,409,{ok:false,error:'卷信息已变化，请重新选择'});return;
        }
        const cleanLabel = String(body.label || '').trim().slice(0, 60) || (
          candidate.volumeLabel
            ? `${candidate.volumeLabel}（扩展盘）`
            : `馆藏扩展盘 (${candidate.driveLetter || 'EXT'})`
        );
        const seq = Math.max(3, (curCfg.drives || []).length + 1);
        const identity = createNewDiskIdentity({
          label: cleanLabel,
          role: preset,
          seq
        });

        const {nextConfig,addedSources}=mergeAdoptedSourcesIntoConfig(curCfg,candidate,identity,preset);
        if(!addedSources)throw Error('所选预设没有匹配的来源');
        nextConfig.previousConfigHash=curCfg.previousConfigHash||configSyncHash(curCfg);
        const done=lockHomes([ctx.portalRoot]);
        let idWrite;
        try{
          if(fs.readFileSync(ctx.configPath,'utf8').trim() && JSON.stringify(ctx.readConfigStrict())!==JSON.stringify(curCfg))throw Error('配置有变化，请重试');
          const ticketPath=path.join(candidate.root,'.library-disk.json');
          if(fs.existsSync(ticketPath))throw Error('身份文件已改变');
          if(ctx.strict&&!options.mountedDrivesProvider&&fs.statSync(candidate.root,{bigint:true}).dev.toString(16).padStart(8,'0').toUpperCase()!==candidate.volumeSerial)throw Error('硬盘已更换');
          idWrite=writeDiskIdentity(candidate.root,identity);
          if(!idWrite.ok&&!idWrite.readOnly)throw Error('无法登记卷身份');
          if(idWrite.readOnly)nextConfig.drives.find(d=>d.diskUid===identity.diskUid).identityReadOnly=true;
          try{writeFileAtomic(ctx.configPath,JSON.stringify(nextConfig,null,2)+'\n','utf8');}
          catch(e){
            if(idWrite.ok&&fs.existsSync(ticketPath)&&readJson(ticketPath).diskUid===identity.diskUid)fs.unlinkSync(ticketPath);
            throw e;
          }
        }finally{done()}

        await ctx.withDbWrite((db) => {
          db.upsertDisk({
            diskUid: identity.diskUid,
            displayCode: candidate.driveLetter || identity.diskUid,
            label: identity.label,
            role: preset,
            currentRoot: candidate.root,
            volumeLabel: candidate.volumeLabel || '',
            volumeSerial: candidate.volumeSerial || '',
            driveFormat: candidate.driveFormat || '',
            totalBytes: candidate.totalBytes || 0,
            freeBytes: candidate.freeBytes || 0,
            usedBytes: candidate.usedBytes || 0,
            isOnline: true
          });
        });

        if (ctx.syncTimer) { clearTimeout(ctx.syncTimer); ctx.syncTimer = null; }
        if (ctx.idlePublishTimer) { clearTimeout(ctx.idlePublishTimer); ctx.idlePublishTimer = null; }
        ctx.setRescanStage('waiting');
        await ctx.dbWriteQueue;
        const primarySync=await ctx.refreshAllIndexes(false,stages);
        const refresh=finishRefresh(stages,primarySync,ctx.strict);

        sendJson(req, res, 200, {
          ok: true,
          refresh,
          disk: {
            diskUid: identity.diskUid,
            displayCode: candidate.driveLetter || identity.diskUid,
            label: identity.label,
            role: preset,
            root: candidate.root,
            identityWritten: Boolean(idWrite.ok),
            identityReadOnly: Boolean(idWrite.readOnly)
          },
          preset,
          addedSources,
          indexedItems: ctx.itemWhitelist.size,
          generatedAtLocal: ctx.lastGeneratedAtLocal,
          offlineDriveIds: ctx.lastOfflineDriveIds,
          retainedOfflineCount: ctx.lastRetainedOfflineCount,
          primarySync
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, 500, { ok: false, refreshed: false, outcome: 'failed', stages, error: err.message }, hasValidToken);
      } finally {
        ctx.setRescanStage('');
        ctx.isRescanning = false;
        if (ctx.isDefaultRoot) isRescanning = false;
        if (activeSessions === 0 && everHadSession) {
          scheduleAutoShutdown(IDLE_EXIT_MS);
        }
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      if(req.headers['sec-fetch-site']!=='same-origin'&&!hasValidToken){sendJson(req,res,403,{ok:false});return;}
      setCorsHeaders(req,res,false);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive'
      });
      res.write('data: {"connected":true}\n\n');
      const launchId=urlObj.searchParams.get('launch');
      if (launchId && /^[0-9a-f-]{36}$/i.test(launchId)) {
        if (recentLaunches.size>=64) recentLaunches.delete(recentLaunches.keys().next().value);
        recentLaunches.set(launchId,Date.now());
      }
      activeSessions++;
      everHadSession = true;
      cancelScheduledShutdown();

      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch {}
      }, 15000);

      let closed = false;
      const onDisconnect = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepAlive);
        activeSessions = Math.max(0, activeSessions - 1);
        if (activeSessions === 0 && !isRescanning && !ctx.isRescanning) {
          scheduleAutoShutdown(IDLE_EXIT_MS);
        }
      };
      req.on('close', onDisconnect);
      res.on('close', onDisconnect);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/open') {
      try {
        const body = await readJsonBody(req);
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: typeof body.id === 'string' ? body.id : '',
          rawPath: typeof body.path === 'string' ? body.path : '',
          state: reqState
        });
        const detail = await openInExplorer(target.path, target.type, ctx.openLogPath);
        sendJson(req, res, 200, { ok: true, opened: target.path, detail }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/launch') {
      try {
        const body = await readJsonBody(req);
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: typeof body.id === 'string' ? body.id : '',
          rawPath: typeof body.path === 'string' ? body.path : '',
          requireType: 'file',
          state: reqState
        });
        const isExec = isExecutableFile(target.path) || isExecutableFile(target.realPath);
        if (isExec && body.confirmExecutable !== true) {
          sendJson(req, res, 428, {
            ok: false,
            requiresConfirm: true,
            isExecutable: true,
            name: target.name,
            path: target.path,
            error: '该文件为可执行程序或脚本，请确认后再运行'
          }, hasValidToken);
          return;
        }
        const detail=await launchFileDirectly(target.realPath,ctx.openLogPath);
        let progressError='';

        // 自动记录个人打开进度并冒泡更新所属父合集/作品夹的「上次看到」续播指针（分级私密内容强制无痕跳过）
        const updatedMarks = [];
        try {
          if (!isTargetMatureNoTrace(target)) {
            const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : '';
            const parentEntry = findNearestIndexedParentDir(target.path, parentId, ctx);
            const selfEntry = target.entry && target.entry.workKey ? target.entry : null;
            if (selfEntry || (parentEntry && parentEntry.workKey)) {
              await ctx.withDbWrite((db) => {
                const nowMs = Date.now();
                if (selfEntry && selfEntry.workKey) {
                  const mSelf = db.recordWorkOpen(selfEntry.workKey, {
                    categoryId: selfEntry.categoryId,
                    titleSnapshot: selfEntry.name,
                    targetRel: selfEntry.relPath || target.name,
                    targetLabel: target.name,
                    nowMs
                  });
                  if (mSelf) updatedMarks.push(mSelf);
                }
                if (parentEntry && parentEntry.workKey && (!selfEntry || parentEntry.workKey !== selfEntry.workKey)) {
                  const relFromParent = path.win32.relative(parentEntry.normPath, target.path);
                  const safeRel = normalizeRelPath(relFromParent);
                  const mParent = db.recordWorkOpen(parentEntry.workKey, {
                    categoryId: parentEntry.categoryId,
                    titleSnapshot: parentEntry.name,
                    targetRel: safeRel,
                    targetLabel: target.name,
                    nowMs
                  });
                  if (mParent) updatedMarks.push(mParent);
                }
              });
              ctx.scheduleDebouncedPrimarySync();
            }
          }
        }catch(e){updatedMarks.length=0;progressError='已启动，但进度保存失败';}

        sendJson(req, res, 200, {
          ok:true,progressError,
          launched: target.path,
          name: target.name,
          isExecutable: isExec,
          detail,
          updatedMarks
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/browse') {
      try {
        const body = await readJsonBody(req);
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: typeof body.id === 'string' ? body.id : '',
          rawPath: typeof body.path === 'string' ? body.path : '',
          requireType: 'dir',
          state: reqState
        });
        const listing = await browseDirectoryLive(target.path, {
          showCompanions: body.showCompanions === true,
          state: reqState
        });
        sendJson(req, res, 200, { ok: true, ...listing }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rescan') {
      if (ctx.isRescanning || isRescanning) {
        sendJson(req, res, 409, { ok: false, error: '已有扫描任务正在运行，请稍候' }, hasValidToken);
        return;
      }
      let mode = 'incremental';
      try {
        const body = await readJsonBody(req, 16 * 1024);
        if (body && String(body.mode || '').toLowerCase() === 'full') {
          mode = 'full';
        }
      }catch{sendJson(req,res,400,{ok:false,error:'刷新参数有误'});return;}
      if(ctx.isRescanning||isRescanning){sendJson(req,res,409,{ok:false,error:'已有任务正在运行'});return;}
      let stages=newRefreshStages();
      ctx.isRescanning = true;
      if (ctx.isDefaultRoot) isRescanning = true;
      try {
        if (ctx.syncTimer) { clearTimeout(ctx.syncTimer); ctx.syncTimer = null; }
        if (ctx.idlePublishTimer) { clearTimeout(ctx.idlePublishTimer); ctx.idlePublishTimer = null; }
        ctx.setRescanStage('waiting');
        await ctx.dbWriteQueue;
        let primarySync=await ctx.refreshAllIndexes(mode==='full',stages);
        if (!primarySync.error && primarySync.configSyncDir === 'peer-to-local' && Array.isArray(primarySync.rescanRequiredDisks) && primarySync.rescanRequiredDisks.length > 0) {
          stages=newRefreshStages();
          const followSync=await ctx.refreshAllIndexes(mode==='full',stages);
          primarySync = {
            ...followSync,
            configSyncDir: primarySync.configSyncDir,
            autoRescannedAfterConfigSync: true
          };
        }
        const rescanRequiredDisks = Array.isArray(primarySync?.rescanRequiredDisks) && primarySync.rescanRequiredDisks.length > 0
          ? primarySync.rescanRequiredDisks
          : findPolicyOutdatedDisks(ctx.portalRoot);
        sendJson(req, res, 200, {
          ...finishRefresh(stages,primarySync,ctx.strict,rescanRequiredDisks.length>0),
          mode,
          indexedItems: ctx.itemWhitelist.size,
          generatedAtLocal: ctx.lastGeneratedAtLocal,
          offlineDriveIds: ctx.lastOfflineDriveIds,
          retainedOfflineCount: ctx.lastRetainedOfflineCount,
          rescanRequiredDisks,
          primarySync
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, 500, { ok:false, refreshed:false, outcome:'failed', stages, error:err.message }, hasValidToken);
      } finally {
        ctx.setRescanStage('');
        ctx.isRescanning = false;
        if (ctx.isDefaultRoot) isRescanning = false;
        if (activeSessions === 0 && everHadSession) {
          scheduleAutoShutdown(IDLE_EXIT_MS);
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/thumbs/')) {
      try {
        const rawFile = pathname.slice('/api/thumbs/'.length);
        let decodedName = '';
        try {
          decodedName = decodeURIComponent(rawFile);
        } catch {
          sendJson(req, res, 400, { ok: false, error: '缩略图文件名编码非法' }, hasValidToken);
          return;
        }
        const thumbsDir = path.join(ctx.portalRoot, 'data', 'thumbs');
        const thumbPath = path.join(thumbsDir, decodedName);
        if(!isSafeThumbForCleanup(thumbPath,thumbsDir)||!fs.existsSync(thumbPath)||(ctx.strict&&![...ctx.itemWhitelist.values()].some(it=>it.thumbnail&&path.basename(it.thumbnail)===decodedName))){
          res.writeHead(404, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: '缩略图不存在或路径非法' }));
          return;
        }
        safeThumb(ctx.portalRoot,path.join('data/thumbs',decodedName));
        const realThumbsDir = normalizeLocalWinPath(await fs.promises.realpath(thumbsDir));
        const realThumbPath = normalizeLocalWinPath(await fs.promises.realpath(thumbPath));
        if (!realThumbsDir || !realThumbPath || !isPathWithinRoot(realThumbPath, realThumbsDir)) {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: '缩略图真实路径越界，拒绝访问' }));
          return;
        }
        const stat = await fs.promises.stat(realThumbPath);
        if (!stat.isFile()) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
          res.end(JSON.stringify({ ok: false, error: '缩略图不存在' }));
          return;
        }
        const ext = path.extname(decodedName).toLowerCase();
        const mime = IMAGE_MIME_MAP[ext] || 'image/jpeg';
        setMediaCorsHeaders(req, res, hasValidToken);
        const headers = {
          'Content-Type': mime,
          'Content-Length': stat.size,
          'Cache-Control': 'private, max-age=300',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        };
        if (req.method === 'HEAD') {
          res.writeHead(200, headers);
          res.end();
          return;
        }
        res.writeHead(200, headers);
        pipeFileStreamSafely(req, res, fs.createReadStream(realThumbPath));
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/media/audio') {
      try {
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: urlObj.searchParams.get('id') || '',
          rawPath: urlObj.searchParams.get('path') || '',
          requireType: 'file',
          state: reqState
        });
        const ext = path.extname(target.realPath).toLowerCase();
        if (!AUDIO_EXTS.has(ext)) {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: `音频接口仅允许播放白名单音频格式，已拦截：${ext || '(无扩展名)'}` }));
          return;
        }
        await streamAuthorizedFileWithRange(req, res, {
          realPath: target.realPath,
          mime: AUDIO_MIME_MAP[ext] || 'application/octet-stream',
          cacheControl: 'private, no-store',
          allowNullOrigin: hasValidToken
        });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(err.statusCode || 400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/media/lyrics') {
      try {
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: urlObj.searchParams.get('id') || '',
          rawPath: urlObj.searchParams.get('path') || '',
          requireType: 'file',
          state: reqState
        });
        const ext = path.extname(target.realPath).toLowerCase();
        let lrcTarget = null;
        if (ext === '.lrc') {
          lrcTarget = target;
        } else if (AUDIO_EXTS.has(ext)) {
          lrcTarget = await findAuthorizedCompanionFile(target.realPath, ['.lrc'], ctx);
        } else {
          sendJson(req, res, 403, { ok: false, error: '歌词接口仅支持音频文件或 .lrc 歌词文件' }, hasValidToken);
          return;
        }

        if (!lrcTarget) {
          sendJson(req, res, 200, {
            ok: true,
            found: false,
            lyrics: '',
            path: '',
            sizeBytes: 0,
            truncated: false
          }, hasValidToken);
          return;
        }

        const readRes = await readTextFileLimited(lrcTarget.realPath, DEFAULT_TEXT_MAX_BYTES);
        sendJson(req, res, 200, {
          ok: true,
          found: true,
          lyrics: readRes.text,
          path: lrcTarget.path,
          name: path.win32.basename(lrcTarget.path),
          sizeBytes: readRes.totalBytes,
          readBytes: readRes.readBytes,
          truncated: readRes.truncated
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/media/text') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: typeof body.id === 'string' ? body.id : '',
          rawPath: typeof body.path === 'string' ? body.path : '',
          requireType: 'file',
          state: reqState
        });
        const ext = path.extname(target.realPath).toLowerCase();
        const parsedMax = Number(body.maxBytes);
        const maxBytes = Number.isFinite(parsedMax) && parsedMax > 0
          ? Math.min(parsedMax, DEFAULT_TEXT_MAX_BYTES)
          : DEFAULT_TEXT_MAX_BYTES;

        let textTarget = null;
        let danmakuAnchorPath = target.realPath;
        if (TEXT_READ_EXTS.has(ext)) {
          textTarget = target;
        } else if (VIDEO_EXTS.has(ext)) {
          textTarget = await findAuthorizedCompanionFile(target.realPath, ['.txt', '.md', '.nfo'], ctx);
        } else {
          sendJson(req, res, 403, { ok: false, error: `考据文本接口仅允许读取白名单文档或视频伴随考据，已拦截：${ext || '(无扩展名)'}` }, hasValidToken);
          return;
        }

        let textData = { text: '', totalBytes: 0, readBytes: 0, truncated: false };
        if (textTarget) {
          textData = await readTextFileLimited(textTarget.realPath, maxBytes);
        }

        let hasDanmaku = false;
        let danmakuCount = 0;
        let danmakuPath = '';
        let danmakuTruncated = false;
        const xmlTarget = await findAuthorizedCompanionFile(danmakuAnchorPath, ['.xml'], ctx);
        if (xmlTarget) {
          hasDanmaku = true;
          danmakuPath = xmlTarget.path;
          try {
          const dmRes=await countXmlDanmaku(xmlTarget.realPath,{signal:controller.signal});
            danmakuCount = dmRes.count;
            danmakuTruncated = dmRes.truncated;
          } catch {
            danmakuCount = 0;
          }
        }

        sendJson(req, res, 200, {
          ok: true,
          found: Boolean(textTarget),
          text: textData.text,
          truncated: textData.truncated,
          totalBytes: textData.totalBytes,
          readBytes: textData.readBytes,
          textPath: textTarget ? textTarget.path : '',
          textName: textTarget ? path.win32.basename(textTarget.path) : '',
          hasDanmaku,
          danmakuCount,
          danmakuPath,
          danmakuTruncated
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/manga/toc') {
      try {
        let idParam = '';
        let pathParam = '';
        let volumePathParam = '';
        let includePageCounts = false;
        if (req.method === 'POST') {
          const body = await readJsonBody(req, 32 * 1024);
          idParam = typeof body.id === 'string' ? body.id : '';
          pathParam = typeof body.path === 'string' ? body.path : '';
          volumePathParam = typeof body.volumePath === 'string' ? body.volumePath : '';
          includePageCounts = body.includePageCounts === true;
        } else {
          idParam = urlObj.searchParams.get('id') || '';
          pathParam = urlObj.searchParams.get('path') || '';
          volumePathParam = urlObj.searchParams.get('volumePath') || '';
          includePageCounts = urlObj.searchParams.get('includePageCounts') === '1' || urlObj.searchParams.get('includePageCounts') === 'true';
        }

        const reqState = buildReqState();
        const rootTarget = (idParam || pathParam)
          ? await resolveAuthorizedTarget({ id: idParam, rawPath: pathParam, state: reqState })
          : null;

        // 分支 1：请求具体某一卷的完整页列表（或直接定位单个 .zip/.cbz/.pdf 文件）
        const directVolTarget = volumePathParam
          ? await resolveAuthorizedTarget({ rawPath: volumePathParam, state: reqState })
          : (rootTarget && rootTarget.type === 'file' ? rootTarget : null);

        if (directVolTarget) {
          if (rootTarget && rootTarget.type === 'dir' && !isPathWithinRoot(directVolTarget.realPath, rootTarget.realPath)) {
            sendJson(req, res, 403, { ok: false, error: '请求的分卷路径超出所属漫画目录边界' }, hasValidToken);
            return;
          }
          if (directVolTarget.type === 'dir') {
            const images = await listSafeDirImages(directVolTarget.realPath, reqState);
            sendJson(req, res, 200, {
              ok: true,
              mode: 'volume',
              volume: {
                kind: 'images',
                readable: true,
                name: directVolTarget.name,
                path: directVolTarget.path,
                pageCount: images.length,
                pages: images.map((im, index) => ({
                  index,
                  name: im.name,
                  fileName: im.fileName,
                  ext: im.ext,
                  mime: im.mime,
                  sizeBytes: im.sizeBytes
                }))
              }
            }, hasValidToken);
            return;
          }

          const volExt = path.extname(directVolTarget.realPath).toLowerCase();
          if (MANGA_ZIP_EXTS.has(volExt)) {
            const toc = await listZipImagePages(directVolTarget.realPath);
            sendJson(req, res, 200, {
              ok: true,
              mode: 'volume',
              volume: {
                kind: 'zip',
                readable: true,
                name: directVolTarget.name,
                path: directVolTarget.path,
                ext: volExt,
                sizeBytes: toc.fileSize,
                isZip64: toc.isZip64,
                cacheHit: toc.cacheHit,
                pageCount: toc.pageCount,
                pages: toc.pages.map((p) => ({
                  index: p.index,
                  name: p.name,
                  fileName: p.fileName,
                  ext: p.ext,
                  mime: p.mime,
                  sizeBytes: p.uncompressedSize
                }))
              }
            }, hasValidToken);
            return;
          }
          if (volExt === '.pdf') {
            const st = await fs.promises.stat(directVolTarget.realPath);
            sendJson(req, res, 200, {
              ok: true,
              mode: 'volume',
              volume: {
                kind: 'pdf',
                readable: true,
                name: directVolTarget.name,
                path: directVolTarget.path,
                ext: volExt,
                sizeBytes: st.size,
                pageCount: null,
                pages: []
              }
            }, hasValidToken);
            return;
          }
          if (MANGA_EXTERNAL_ARCHIVE_EXTS.has(volExt)) {
            const st = await fs.promises.stat(directVolTarget.realPath);
            sendJson(req, res, 200, {
              ok: true,
              mode: 'volume',
              volume: {
                kind: 'archive-external',
                readable: false,
                recommendedPlayer: 'manga',
                name: directVolTarget.name,
                path: directVolTarget.path,
                ext: volExt,
                sizeBytes: st.size,
                pageCount: null,
                pages: []
              }
            }, hasValidToken);
            return;
          }
          sendJson(req, res, 403, { ok: false, error: `不支持作为漫画分卷读取的文件类型：${volExt || '(无扩展名)'}` }, hasValidToken);
          return;
        }

        if (!rootTarget) {
          sendJson(req, res, 400, { ok: false, error: '缺少漫画目标标识或路径参数' }, hasValidToken);
          return;
        }

        // 分支 2：扫描漫画作品目录下的全部分卷
        const volumes = await collectMangaVolumes(rootTarget, reqState, { includePageCounts });
        let savedMark = null;
        if (rootTarget.entry?.workKey) {
          const rawMark = ctx.withDbRead((db) => db.getUserMark(rootTarget.entry.workKey), null);
          if (isEffectiveUserMark(rawMark)) savedMark = rawMark;
        }
        sendJson(req, res, 200, {
          ok: true,
          mode: 'work',
          work: {
            id: rootTarget.entry?.id || '',
            workKey: rootTarget.entry?.workKey || '',
            name: rootTarget.name,
            path: rootTarget.path
          },
          totalVolumes: volumes.length,
          volumes,
          lastPosition: savedMark?.lastPosition || null,
          lastTargetRel: savedMark?.lastTargetRel || null,
          lastTargetLabel: savedMark?.lastTargetLabel || null
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/manga/page') {
      try {
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: urlObj.searchParams.get('id') || '',
          rawPath: urlObj.searchParams.get('path') || '',
          state: reqState
        });
        const pageRaw = urlObj.searchParams.get('page');
        const pageIndex = pageRaw === null || pageRaw === '' ? 0 : Number(pageRaw);

        if (target.type === 'file') {
          const ext = path.extname(target.realPath).toLowerCase();
          if (MANGA_ZIP_EXTS.has(ext)) {
            if (!Number.isInteger(pageIndex) || pageIndex < 0) {
              sendJson(req, res, 400, { ok: false, error: '非法页码参数' }, hasValidToken);
              return;
            }
            if(controller.signal.aborted)return;
            if(req.method==='HEAD'){
              const toc=await listZipImagePages(target.realPath);
              const page=toc.pages[pageIndex];if(!page)throw Object.assign(Error('页码越界'),{statusCode:404});
              if(page.uncompressedSize>ctx.zipMaxPageBytes)throw Object.assign(Error('本页过大'),{statusCode:413});
              setMediaCorsHeaders(req,res,hasValidToken);
              res.writeHead(200,{'Content-Type':page.mime,'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin','X-Manga-Page-Count':toc.pageCount});
              res.end();return;
            }
            if(ctx.zipJobs>=2){
              if(ctx.zipWait.length>=12)throw Object.assign(Error('阅读任务繁忙'),{statusCode:429});
              await new Promise(resolve=>ctx.zipWait.push(resolve));
            }else ctx.zipJobs++;
            try {
              if(controller.signal.aborted)return;
              const extracted = await readZipPageBuffer(target.realPath, pageIndex, {
                maxUncompressedBytes: ctx.zipMaxPageBytes,
                signal:controller.signal
              });
              if (res.writableEnded || res.destroyed) return;
              setMediaCorsHeaders(req, res, hasValidToken);
              const headers = {
                'Content-Type': extracted.mime,
                'Content-Length': extracted.buffer.length,
                'Cache-Control': 'private, no-store',
                'Cross-Origin-Resource-Policy': 'same-origin',
                'X-Content-Type-Options': 'nosniff',
                'X-Manga-Page-Index': String(extracted.page.index),
                'X-Manga-Page-Count': String(extracted.toc.pageCount)
              };
              if (req.method === 'HEAD') {
                res.writeHead(200, headers);
                res.end();
                return;
              }
              res.writeHead(200, headers);
              res.end(extracted.buffer);
            } finally {
              const next=ctx.zipWait.shift();if(next)next();else ctx.zipJobs--;
            }
            return;
          }

          if (MANGA_IMAGE_EXTS.has(ext)) {
            const stat = await fs.promises.stat(target.realPath);
            setMediaCorsHeaders(req, res, hasValidToken);
            const headers = {
              'Content-Type': IMAGE_MIME_MAP[ext],
              'Content-Length': stat.size,
              'Cache-Control': 'private, no-store',
              'Cross-Origin-Resource-Policy': 'same-origin',
              'X-Content-Type-Options': 'nosniff'
            };
            if (req.method === 'HEAD') {
              res.writeHead(200, headers);
              res.end();
              return;
            }
            res.writeHead(200, headers);
            pipeFileStreamSafely(req, res, fs.createReadStream(target.realPath));
            return;
          }

          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: `漫画读页接口仅允许 .zip/.cbz 与白名单图片，已拦截：${ext || '(无扩展名)'}` }));
          return;
        }

        // 裸图目录读页模式
        if (!Number.isInteger(pageIndex) || pageIndex < 0) {
          sendJson(req, res, 400, { ok: false, error: '非法页码参数' }, hasValidToken);
          return;
        }
        const images = await listSafeDirImages(target.realPath, reqState);
        if (pageIndex >= images.length) {
          sendJson(req, res, 404, { ok: false, error: `页码越界（共 ${images.length} 页）` }, hasValidToken);
          return;
        }
        const imgVerified = await resolveAuthorizedTarget({
          rawPath: images[pageIndex].fullPath,
          requireType: 'file',
          state: reqState
        });
        const stat = await fs.promises.stat(imgVerified.realPath);
        setMediaCorsHeaders(req, res, hasValidToken);
        const headers = {
          'Content-Type': images[pageIndex].mime,
          'Content-Length': stat.size,
          'Cache-Control': 'private, no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff',
          'X-Manga-Page-Index': String(pageIndex),
          'X-Manga-Page-Count': String(images.length)
        };
        if (req.method === 'HEAD') {
          res.writeHead(200, headers);
          res.end();
          return;
        }
        res.writeHead(200, headers);
        pipeFileStreamSafely(req, res, fs.createReadStream(imgVerified.realPath));
      } catch (err) {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(err.statusCode || 400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: err.message, code: err.code || undefined }));
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      }
      return;
    }

    const buildPdfInlineDisposition = (rawName) => {
      const cleanName = path.basename(String(rawName || 'document.pdf')).replace(/[\r\n"\\]/g, '_') || 'document.pdf';
      const asciiFallback = cleanName.replace(/[^\x20-\x7E]/g, '_').replace(/[";\\]/g, '_') || 'document.pdf';
      return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(cleanName)}`;
    };

    if (req.method === 'POST' && pathname === '/api/manga/pdf-ticket') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: typeof body.id === 'string' ? body.id : '',
          rawPath: typeof body.path === 'string' ? body.path : '',
          requireType: 'file',
          state: reqState
        });
        const ext = path.extname(target.realPath).toLowerCase();
        if (ext !== '.pdf') {
          sendJson(req, res, 403, { ok: false, error: 'PDF 票据接口仅允许签发 .pdf 文档' }, hasValidToken);
          return;
        }
        const st = await fs.promises.stat(target.realPath);
        const fileName = path.basename(target.realPath) || 'document.pdf';
        const ticket = ctx.issuePdfTicket({
          id: target.entry?.id || '',
          rawPath: target.path,
          realPath: target.realPath,
          fileName,
          vaultToken: isTargetMatureNoTrace(target) ? reqVaultToken : ''
        });
        sendJson(req, res, 200, {
          ok: true,
          ticket,
          fileName,
          sizeBytes: Number(st.size || 0),
          url: `/api/manga/pdf/${ticket}/${encodeURIComponent(fileName)}`,
          streamUrl: `/api/manga/pdf/${ticket}/stream?raw=1`,
          chunkUrl: '/api/manga/doc-chunk',
          viewerUrl: `/pdf-viewer?ticket=${ticket}`,
          pdfjsReady: hasLocalPdfJsRuntime(portalRoot)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    // 防 IDM/迅雷/NDM 下载器劫持的文档分片 JSON RPC：
    // 采用 POST + 200 OK + application/json + Base64 封装，规避 GET/206/octet-stream 与线上 %PDF- 魔数嗅探
    if (req.method === 'POST' && pathname === '/api/manga/doc-chunk') {
      try {
        const body = await readJsonBody(req, 4 * 1024);
        const ticketPart = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        const start = Number(body.start);
        const end = Number(body.end);
        ctx.ensureWhitelistFresh();
        const ticketRec = ctx.lookupPdfTicket(ticketPart);
        if (!ticketRec) {
          setCorsHeaders(req, res, !ctx.strict);
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: 'PDF 访问票据无效或已过期，请从门户重新打开' }));
          return;
        }
        const pdfVaultOk = ticketRec.vaultToken ? ctx.vaultSessions.isUnlocked(ticketRec.vaultToken) : false;
        const target = await resolveAuthorizedTarget({
          id: ticketRec.id,
          rawPath: ticketRec.rawPath,
          requireType: 'file',
          state: buildReqState(pdfVaultOk || reqVaultUnlocked)
        });
        if (target.realPath.toLowerCase() !== ticketRec.realPath.toLowerCase() || path.extname(target.realPath).toLowerCase() !== '.pdf') {
          setCorsHeaders(req, res, !ctx.strict);
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: 'PDF 目标文件校验失败，拒绝访问' }));
          return;
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
          setCorsHeaders(req, res, !ctx.strict);
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: '分片起止偏移参数无效' }));
          return;
        }
        const st = await fs.promises.stat(target.realPath);
        const totalSize = Number(st.size || 0);
        if (start > totalSize) {
          setCorsHeaders(req, res, !ctx.strict);
          res.writeHead(416, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: '分片起始位置超出文件长度', totalSize }));
          return;
        }
        const safeEnd = Math.min(totalSize, end);
        const toRead = Math.max(0, safeEnd - start);
        const MAX_DOC_CHUNK_BYTES = 4 * 1024 * 1024;
        if (toRead > MAX_DOC_CHUNK_BYTES) {
          setCorsHeaders(req, res, !ctx.strict);
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: '单次文档分片超过 4MB 上限', maxBytes: MAX_DOC_CHUNK_BYTES }));
          return;
        }
        let b64 = '';
        let actualLen = 0;
        if (toRead > 0) {
          const fh = await fs.promises.open(target.realPath, 'r');
          try {
            const buf = Buffer.allocUnsafe(toRead);
            let offset = 0;
            while (offset < toRead) {
              const { bytesRead } = await fh.read(buf, offset, toRead - offset, start + offset);
              if (bytesRead <= 0) break;
              offset += bytesRead;
            }
            const actualBuf = offset === toRead ? buf : buf.subarray(0, offset);
            actualLen = actualBuf.length;
            b64 = actualBuf.toString('base64');
          } finally {
            await fh.close();
          }
        }
        if (res.destroyed || res.writableEnded) return;
        setCorsHeaders(req, res, !ctx.strict);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(JSON.stringify({
          ok: true,
          start,
          length: actualLen,
          totalSize,
          b64
        }));
      } catch (err) {
        if (!res.headersSent) {
          setCorsHeaders(req, res, !ctx.strict);
          res.writeHead(err.statusCode || 400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/manga/pdf/')) {
      try {
        ctx.ensureWhitelistFresh();
        const rest = pathname.slice('/api/manga/pdf/'.length);
        const slashIdx = rest.indexOf('/');
        const ticketPart = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
        const subPath = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
        const ticketRec = ctx.lookupPdfTicket(ticketPart);
        if (!ticketRec) {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: 'PDF 访问票据无效或已过期，请从门户重新打开' }));
          return;
        }
        const pdfVaultOk = ticketRec.vaultToken ? ctx.vaultSessions.isUnlocked(ticketRec.vaultToken) : false;
        const target = await resolveAuthorizedTarget({
          id: ticketRec.id,
          rawPath: ticketRec.rawPath,
          requireType: 'file',
          state: buildReqState(pdfVaultOk || reqVaultUnlocked)
        });
        if (target.realPath.toLowerCase() !== ticketRec.realPath.toLowerCase() || path.extname(target.realPath).toLowerCase() !== '.pdf') {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: 'PDF 目标文件校验失败，拒绝访问' }));
          return;
        }
        if (subPath === 'meta' && req.method === 'GET') {
          const st = await fs.promises.stat(target.realPath);
          setMediaCorsHeaders(req, res, !ctx.strict);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({
            ok: true,
            fileName: ticketRec.fileName,
            sizeBytes: Number(st.size || 0),
            streamUrl: `/api/manga/pdf/${ticketPart}/stream?raw=1`,
            chunkUrl: '/api/manga/doc-chunk',
            pdfjsReady: hasLocalPdfJsRuntime(portalRoot)
          }));
          return;
        }
        const isRawAntiHijack = urlObj.searchParams.get('raw') === '1';
        await streamAuthorizedFileWithRange(req, res, {
          realPath: target.realPath,
          mime: isRawAntiHijack ? 'application/octet-stream' : 'application/pdf',
          contentDisposition: isRawAntiHijack ? '' : buildPdfInlineDisposition(ticketRec.fileName),
          cacheControl: isRawAntiHijack ? 'private, no-store' : 'private, max-age=300',
          allowNullOrigin: isRawAntiHijack,
          extraHeaders: isRawAntiHijack
            ? { 'X-Portal-Media': 'pdf' }
            : {
                'X-Frame-Options': 'SAMEORIGIN',
                'Content-Security-Policy': "frame-ancestors 'self'"
              }
        });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(err.statusCode || 400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/manga/pdf') {
      try {
        const target = await resolveAuthorizedTarget({
          id: urlObj.searchParams.get('id') || '',
          rawPath: urlObj.searchParams.get('path') || '',
          requireType: 'file',
          state: ctx
        });
        const ext = path.extname(target.realPath).toLowerCase();
        if (ext !== '.pdf') {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: 'PDF 接口仅允许读取 .pdf 文档' }));
          return;
        }
        await streamAuthorizedFileWithRange(req, res, {
          realPath: target.realPath,
          mime: 'application/pdf',
          contentDisposition: buildPdfInlineDisposition(path.basename(target.realPath)),
          cacheControl: 'private, max-age=300',
          allowNullOrigin: hasValidToken,
          extraHeaders: {
            'X-Frame-Options': 'SAMEORIGIN',
            'Content-Security-Policy': "frame-ancestors 'self'"
          }
        });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(err.statusCode || 400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/player/open') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const rawSlot = String(body.player || 'auto').trim().toLowerCase();
        if (rawSlot !== 'auto' && !VALID_PLAYER_SLOTS.has(rawSlot)) {
          sendJson(req, res, 400, { ok: false, error: `不支持的播放器类型：${rawSlot}` }, hasValidToken);
          return;
        }

        const reqState = buildReqState();
        const target = await resolveAuthorizedTarget({
          id: typeof body.id === 'string' ? body.id : '',
          rawPath: typeof body.path === 'string' ? body.path : '',
          state: reqState
        });

        if (target.type === 'file' && (isExecutableFile(target.path) || isExecutableFile(target.realPath))) {
          sendJson(req, res, 403, { ok: false, error: '禁止通过播放器接口打开可执行程序或脚本' }, hasValidToken);
          return;
        }

        const ext = target.type === 'file' ? path.extname(target.realPath).toLowerCase() : '';
        let playerSlot = rawSlot;
        if (playerSlot === 'auto') {
          if (target.type === 'dir') {
            playerSlot = 'manga';
          } else if (AUDIO_EXTS.has(ext)) {
            playerSlot = 'audio';
          } else if (MANGA_ZIP_EXTS.has(ext) || MANGA_EXTERNAL_ARCHIVE_EXTS.has(ext) || MANGA_IMAGE_EXTS.has(ext) || ext === '.pdf') {
            playerSlot = 'manga';
          } else if (VIDEO_EXTS.has(ext)) {
            playerSlot = 'video';
          } else if (target.entry?.categoryId === 'music') {
            playerSlot = 'audio';
          } else if (target.entry?.categoryId === 'manga') {
            playerSlot = 'manga';
          } else {
            playerSlot = 'video';
          }
        }

        if ((playerSlot === 'video' || playerSlot === 'audio') && target.type !== 'file') {
          sendJson(req, res, 400, { ok: false, error: '音视频播放器接口要求目标必须是具体媒体文件' }, hasValidToken);
          return;
        }

        const accepted=playerSlot==='video'?VIDEO_EXTS.has(ext):playerSlot==='audio'?AUDIO_EXTS.has(ext):target.type==='dir'||MANGA_ZIP_EXTS.has(ext)||MANGA_EXTERNAL_ARCHIVE_EXTS.has(ext)||MANGA_IMAGE_EXTS.has(ext)||ext==='.pdf';
        if(!accepted){sendJson(req,res,403,{ok:false,error:'此格式与播放器不匹配'});return;}
        const playersMap = ctx.getPlayersStatus();
        const playerInfo = playersMap[playerSlot] || {
          key: playerSlot,
          label: DEFAULT_PLAYERS_CONFIG[playerSlot]?.label || playerSlot,
          available: false,
          exePath: ''
        };

        const dryRun = body.dryRun === true;
        const allowSystemFallbackOnMismatch = body.allowSystemFallbackOnMismatch === true;
        const playersPublic = toPublicPlayersView(playersMap);
        let fallbackToSystem = false;
        let launchDetail = null;

        if (playerInfo.hashMismatch && !allowSystemFallbackOnMismatch) {
          if (dryRun) {
            launchDetail = {
              kind: 'dry-run',
              launched: false,
              wouldUsePlayer: false,
              fallbackToSystem: false,
              blockedByHashMismatch: true
            };
          } else {
            sendJson(req, res, 409, {
              ok: false,
              code: 'PLAYER_HASH_MISMATCH',
              blockedByHashMismatch: true,
              error: `检测到 ${playerInfo.label} 文件校验值变化（来源待核对），已安全停止启动；请先核对来源并点击顶栏「信任新版播放器」重新确认`,
              player: {
                key: playerInfo.key,
                label: playerInfo.label,
                available: false,
                hashMismatch: true,
                fallbackToSystem: false
              },
              players: playersPublic
            }, hasValidToken);
            return;
          }
        } else if (dryRun) {
          fallbackToSystem = !playerInfo.available;
          launchDetail = {
            kind: 'dry-run',
            launched: false,
            wouldUsePlayer: playerInfo.available,
            fallbackToSystem
          };
        } else if (ctx.launchPlayerFn) {
          fallbackToSystem = !playerInfo.available;
          launchDetail = await ctx.launchPlayerFn({
            slot: playerSlot,
            player: playerInfo,
            targetPath: target.realPath,
            targetType: target.type,
            fallbackToSystem
          });
        } else if (playerInfo.available && playerInfo.exePath) {
          launchDetail = await launchWithExternalPlayer(playerInfo.exePath, target.realPath, ctx.openLogPath);
        } else {
          fallbackToSystem = true;
          launchDetail = target.type === 'dir'
            ? await openInExplorer(target.realPath, 'dir', ctx.openLogPath)
            : await launchFileDirectly(target.realPath, ctx.openLogPath);
        }

        // 推算同目录上下集（用于前端「继续播放 / 播放下一集」按钮）
        let progressError='';
        const episodeNav=await resolveAdjacentEpisodes(target,playerSlot,ctx).catch(()=>({}));

        // 自动记录个人打开进度并冒泡更新所属父合集/作品夹的 watching 与续播集数指针
        const updatedMarks = [];
        try {
          const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : '';
          const parentEntry = findNearestIndexedParentDir(target.path, parentId, ctx);
          let selfEntry = target.entry && target.entry.workKey ? target.entry : null;
          if (!selfEntry) {
            const targetLower = target.path.toLowerCase();
            for (const entry of ctx.itemWhitelist.values()) {
              if (entry && entry.normPath && entry.normPath.toLowerCase() === targetLower && entry.workKey) {
                selfEntry = entry;
                break;
              }
            }
          }
          if(!dryRun&&!isTargetMatureNoTrace(target)&&(selfEntry||(parentEntry&&parentEntry.workKey))){
            await ctx.withDbWrite((db) => {
              const nowMs = Date.now();
              if (selfEntry && selfEntry.workKey) {
                const mSelf = db.recordWorkOpen(selfEntry.workKey, {
                  categoryId: selfEntry.categoryId,
                  titleSnapshot: selfEntry.name,
                  targetRel: selfEntry.relPath || target.name,
                  targetLabel: target.name,
                  nowMs
                });
                if (mSelf) updatedMarks.push(mSelf);
              }
              if (parentEntry && parentEntry.workKey && (!selfEntry || parentEntry.workKey !== selfEntry.workKey)) {
                const relFromParent = path.win32.relative(parentEntry.normPath, target.path);
                const safeRel = normalizeRelPath(relFromParent);
                const mParent = db.recordWorkOpen(parentEntry.workKey, {
                  categoryId: parentEntry.categoryId,
                  titleSnapshot: parentEntry.name,
                  targetRel: safeRel,
                  targetLabel: target.name,
                  position: { fileRel: safeRel, episodeName: target.name },
                  nowMs
                });
                if (mParent) updatedMarks.push(mParent);
              }
            });
            ctx.scheduleDebouncedPrimarySync();
          }
        }catch(e){updatedMarks.length=0;progressError='已启动，但进度保存失败';}

        sendJson(req, res, 200, {
          ok: true,
          dryRun,progressError,
          blockedByHashMismatch: Boolean(playerInfo.hashMismatch && !allowSystemFallbackOnMismatch),
          player: {
            key: playerInfo.key,
            label: playerInfo.label,
            available: playerInfo.available,
            hashMismatch: Boolean(playerInfo.hashMismatch),
            fallbackToSystem
          },
          players: playersPublic,
          target: {
            path: target.path,
            name: target.name,
            type: target.type
          },
          detail: launchDetail,
          updatedMarks,
          nextEpisode: episodeNav.nextEpisode,
          prevEpisode: episodeNav.prevEpisode,
          episodeIndex: episodeNav.episodeIndex,
          totalEpisodes: episodeNav.totalEpisodes
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/players/trust/prepare') {
      try {
        const nowMs = Date.now();
        for (const [k, rec] of ctx.playerTrustChallenges.entries()) {
          if (!rec || rec.expiresAt <= nowMs) ctx.playerTrustChallenges.delete(k);
        }
        const curCfg = ctx.readConfigStrict();
        const probeSource = options.playersConfig !== undefined ? options.playersConfig : (curCfg.players || {});
        const configFingerprint = hash(JSON.stringify(probeSource || {}));
        const probed = probeConfiguredPlayers(probeSource, { bypassCache: true });
        const challengeItems = {};
        const publicItems = [];
        for (const slot of VALID_PLAYER_SLOTS) {
          const p = probed[slot];
          if (!p || !p.hashMismatch || !Array.isArray(p.mismatchedCandidates) || p.mismatchedCandidates.length === 0) continue;
          challengeItems[slot] = {
            slot,
            label: p.label,
            ambiguous: Boolean(p.ambiguousCandidates),
            candidates: p.mismatchedCandidates.map((c) => ({
              candidateIndex: c.candidateIndex,
              fileName: c.fileName,
              realPath: c.realPath,
              sha256: c.sha256,
              fileIdentity: c.fileIdentity
            }))
          };
          publicItems.push({
            slot,
            label: p.label,
            ambiguous: Boolean(p.ambiguousCandidates),
            candidates: p.mismatchedCandidates.map((c) => ({
              candidateIndex: c.candidateIndex,
              fileName: c.fileName,
              shortSha: c.sha256.slice(0, 12)
            }))
          });
        }
        const expiresInMs = 120 * 1000;
        let confirmToken = '';
        if (publicItems.length > 0) {
          confirmToken = crypto.randomBytes(16).toString('hex');
          ctx.playerTrustChallenges.set(confirmToken, {
            sessionToken: ctx.localToken,
            createdAt: nowMs,
            expiresAt: nowMs + expiresInMs,
            configFingerprint,
            items: challengeItems
          });
          while (ctx.playerTrustChallenges.size > 8) {
            const oldestKey = ctx.playerTrustChallenges.keys().next().value;
            ctx.playerTrustChallenges.delete(oldestKey);
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          confirmToken,
          expiresInMs,
          items: publicItems,
          players: toPublicPlayersView(probed)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/players/trust') {
      try {
        const body = await readJsonBody(req, 8 * 1024);
        const confirmToken = typeof body?.confirmToken === 'string' ? body.confirmToken.trim() : '';
        if (!confirmToken) {
          sendJson(req, res, 400, { ok: false, error: '缺少一次性确认编号 confirmToken，请先重新探测待核对列表' }, hasValidToken);
          return;
        }
        if (!Array.isArray(body?.selections) || body.selections.length === 0) {
          sendJson(req, res, 400, { ok: false, error: '必须明确指定待信任的播放器 selections 列表，拒绝空请求或隐式全部信任' }, hasValidToken);
          return;
        }
        const parsedSelections = [];
        const seenSlots = new Set();
        for (const item of body.selections) {
          const slot = typeof item === 'string'
            ? item.trim().toLowerCase()
            : (item && typeof item.slot === 'string' ? item.slot.trim().toLowerCase() : '');
          if (!VALID_PLAYER_SLOTS.has(slot) || seenSlots.has(slot)) {
            sendJson(req, res, 400, { ok: false, error: '包含无效或重复的播放器槽位参数' }, hasValidToken);
            return;
          }
          seenSlots.add(slot);
          const hasIndex = typeof item === 'object' && Object.hasOwn(item, 'candidateIndex');
          const candidateIndex = hasIndex ? item.candidateIndex : null;
          if (hasIndex && (!Number.isSafeInteger(candidateIndex) || candidateIndex < 0)) {
            sendJson(req, res, 400, { ok: false, error: 'candidateIndex 必须为非负整数' }, hasValidToken);
            return;
          }
          parsedSelections.push({ slot, candidateIndex });
        }

        const challenge = ctx.playerTrustChallenges.get(confirmToken);
        ctx.playerTrustChallenges.delete(confirmToken);
        if (!challenge || challenge.sessionToken !== ctx.localToken || challenge.expiresAt <= Date.now()) {
          sendJson(req, res, 409, { ok: false, code: 'STALE_CONFIRMATION', error: '确认编号无效、已使用或已过期，请重新核对播放器列表' }, hasValidToken);
          return;
        }

        const updated = [];
        let staleReason = '';
        const release = lockHomes([ctx.portalRoot]);
        try {
          const rawBefore = options.playersConfig === undefined ? fs.readFileSync(ctx.configPath, 'utf8') : '';
          const curCfg = ctx.readConfigStrict();
          const targetPlayers = (curCfg.players && typeof curCfg.players === 'object') ? { ...curCfg.players } : {};
          const probeSource = options.playersConfig !== undefined ? options.playersConfig : targetPlayers;
          if (hash(JSON.stringify(probeSource || {})) !== challenge.configFingerprint) {
            staleReason = '核对期间播放器配置已变更，请重新确认';
          } else {
            const probed = probeConfiguredPlayers(probeSource, { bypassCache: true });
            const plannedUpdates = [];
            for (const sel of parsedSelections) {
              const expectedSlot = challenge.items[sel.slot];
              if (!expectedSlot) {
                staleReason = `槽位 ${sel.slot} 不在本次待核对清单内，请重新确认`;
                break;
              }
              if (expectedSlot.ambiguous && sel.candidateIndex === null) {
                staleReason = `${expectedSlot.label} 存在多个不同校验值的候选程序，请明确指定候选或手动修改配置`;
                break;
              }
              const expectedCand = sel.candidateIndex !== null
                ? expectedSlot.candidates.find((c) => c.candidateIndex === sel.candidateIndex)
                : expectedSlot.candidates[0];
              if (!expectedCand) {
                staleReason = `${expectedSlot.label} 指定的候选索引不在本次预览范围内，请重新确认`;
                break;
              }
              const liveSlot = probed[sel.slot];
              if (!liveSlot || !liveSlot.hashMismatch) {
                staleReason = `${expectedSlot.label} 状态已变化或已恢复匹配，请重新确认`;
                break;
              }
              if (liveSlot.ambiguousCandidates && sel.candidateIndex === null) {
                staleReason = `${expectedSlot.label} 新增了不同校验值的候选程序，请重新核对`;
                break;
              }
              const liveCand = liveSlot.mismatchedCandidates.find((c) => c.candidateIndex === expectedCand.candidateIndex);
              if (
                !liveCand ||
                liveCand.realPath !== expectedCand.realPath ||
                liveCand.fileIdentity !== expectedCand.fileIdentity ||
                liveCand.sha256 !== expectedCand.sha256
              ) {
                staleReason = `${expectedSlot.label} 程序文件在确认期间已发生变化，已中止更新，请重新核对`;
                break;
              }
              plannedUpdates.push({ slot: sel.slot, label: liveSlot.label, sha256: liveCand.sha256, candidateIndex: liveCand.candidateIndex });
            }

            if (!staleReason && plannedUpdates.length === 0) {
              staleReason = '没有可更新的播放器校验项';
            }

            if (!staleReason) {
              for (const up of plannedUpdates) {
                if (targetPlayers[up.slot] && typeof targetPlayers[up.slot] === 'object') {
                  targetPlayers[up.slot] = { ...targetPlayers[up.slot], sha256: up.sha256 };
                }
                if (options.playersConfig && options.playersConfig[up.slot] && typeof options.playersConfig[up.slot] === 'object') {
                  options.playersConfig[up.slot].sha256 = up.sha256;
                }
                updated.push({ slot: up.slot, label: up.label, candidateIndex: up.candidateIndex });
              }
              if (options.playersConfig === undefined) {
                if (fs.readFileSync(ctx.configPath, 'utf8') !== rawBefore) {
                  throw Object.assign(Error('配置在写入前被外部修改，请重试'), { statusCode: 409 });
                }
                const nextCfg = { ...curCfg, players: targetPlayers };
                writeFileAtomic(ctx.configPath, `${JSON.stringify(nextCfg, null, 2)}\n`, 'utf8');
              }
              playerDigests.clear();
            }
          }
        } finally {
          release();
        }
        const playersPublic = toPublicPlayersView(ctx.getPlayersStatus({ bypassCache: true }));
        if (staleReason) {
          sendJson(req, res, 409, { ok: false, code: 'STALE_CONFIRMATION', error: staleReason, players: playersPublic }, hasValidToken);
          return;
        }
        sendJson(req, res, 200, { ok: true, updated, players: playersPublic }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    // =========================================================================
    // V2.2 / V3.3 画廊专精接口（索引融合 / 按需读页 / 详情档案 / 封面缓存 / 元数据编辑 / 鉴权标注）
    // =========================================================================

    const GALLERY_PAGES_CACHE_TTL_MS = 60 * 1000;
    const GALLERY_PAGES_CACHE_MAX = 64;

    const isArtistCollectionAllMature = (col, lookup) => {
      if (!col) return false;
      if (col.mature) return true;
      if (col.workKey && lookup?.matureWorkKeys?.has(col.workKey)) return true;
      if (col.mode === 'streamable-zip' && Number(col.pageCount || 0) > 0 && typeof col.publicPageCount === 'number' && col.publicPageCount <= 0) {
        return true;
      }
      if ((col.mode === 'archive-bundle' || col.archiveBundle) && Array.isArray(col.nestedArchives) && col.nestedArchives.length > 0) {
        if (col.nestedArchives.every((a) => isMatureGalleryPath(a?.relName || a?.name || ''))) return true;
      }
      return false;
    };

    const resolveGalleryMarkAuth = (lookup, workKey, includeMature) => {
      if (!lookup || !isGalleryAssetWorkKey(workKey) || workKey.length > 512 || /[\x00-\x1f]/.test(workKey)) {
        return { exists: false, isArtistPage: false, mature: false, allowed: false };
      }
      if (lookup.visibleWorkKeys?.has(workKey)) {
        const mature = Boolean(lookup.matureWorkKeys?.has(workKey));
        return { exists: true, isArtistPage: false, mature, allowed: Boolean(includeMature) || !mature };
      }
      const pageInfo = parseArtistPageWorkKey(workKey);
      if (!pageInfo || !pageInfo.entryName || pageInfo.entryName.length > 320 || /(?:^|\/)\.\.(?:\/|$)/.test(pageInfo.entryName)) {
        return { exists: false, isArtistPage: false, mature: false, allowed: false };
      }
      const col = lookupArtistCollectionByKey(lookup, workKey);
      if (!col || col.mode !== 'streamable-zip') {
        return { exists: false, isArtistPage: true, mature: false, allowed: false };
      }
      const mature = isArtistCollectionAllMature(col, lookup) || Boolean(pageInfo.mature) || isMatureGalleryPath(pageInfo.entryName);
      return {
        exists: true,
        isArtistPage: true,
        collection: col,
        pageInfo,
        mature,
        allowed: Boolean(includeMature) || !mature
      };
    };

    const findArtistCollection = (lookup, idParam, workKeyParam) => {
      if (!lookup) return null;
      const cleanId = String(idParam || '').trim();
      const cleanWk = String(workKeyParam || '').trim();
      if (cleanId) {
        const byId = lookup.collectionById?.get(cleanId);
        if (byId) return byId;
        if (isGalleryAssetWorkKey(cleanId)) {
          return lookupArtistCollectionByKey(lookup, cleanId);
        }
      }
      if (cleanWk) {
        return lookupArtistCollectionByKey(lookup, cleanWk);
      }
      return null;
    };

    const loadGalleryMetaSafe = (curCfg) => {
      try {
        const storage = resolveGalleryMetaStoragePaths(ctx.portalRoot, curCfg);
        const loaded = loadGalleryMetadata(storage.metadataFile, { strict: false, allowBakFallback: true });
        return {
          storage,
          entries: loaded?.entries || {},
          warning: loaded?.warning || ''
        };
      } catch (err) {
        return {
          storage: resolveGalleryMetaStoragePaths(ctx.portalRoot, curCfg),
          entries: {},
          warning: err?.message || '读取画廊外部元数据失败'
        };
      }
    };

    const lookupGalleryMetaEntry = (entries, col) => {
      if (!entries || !col || !col.workKey) return null;
      const raw = entries[col.workKey] || entries[String(col.workKey).toLowerCase()] || null;
      return raw && !raw.deleted ? raw : null;
    };

    const projectArtistCollectionSummary = (col, metaEntry) => {
      const merged = mergeGalleryExternalMetadata(col, metaEntry);
      const { metadata: m, ...base } = merged;
      const rawDesc = String(m?.description || '').trim();
      return {
        ...base,
        category: m?.category || 'other',
        categoryLabel: m?.categoryLabel || GALLERY_CATEGORY_LABELS.other,
        originalTitle: m?.originalTitle || '',
        aliases: Array.isArray(m?.aliases) ? m.aliases : [],
        relatedWork: m?.relatedWork || '',
        studio: m?.studio || '',
        creators: Array.isArray(m?.creators) ? m.creators : [],
        publisher: m?.publisher || '',
        isbn: m?.isbn || '',
        languages: Array.isArray(m?.languages) ? m.languages : [],
        genres: Array.isArray(m?.genres) ? m.genres : [],
        styles: Array.isArray(m?.styles) ? m.styles : [],
        officialPageCount: Number(m?.officialPageCount || 0),
        manualLocked: Boolean(m?.manualLocked),
        source: m?.source || '',
        sourceId: m?.sourceId || '',
        hasDescription: Boolean(rawDesc),
        descriptionPreview: rawDesc ? (rawDesc.length > 100 ? `${rawDesc.slice(0, 100)}…` : rawDesc) : ''
      };
    };

    const getArtistCollectionPagesCached = async (col, realPath, unlocked, { bypassCache = false } = {}) => {
      const st = await fs.promises.stat(realPath).catch(() => null);
      if (!st || !st.isFile()) {
        throw Object.assign(new Error('画集压缩包不存在或不是普通文件'), { statusCode: 404 });
      }
      const cacheKey = `${realPath}|${Math.round(st.mtimeMs || 0)}|${st.size}|${unlocked ? 'u' : 'l'}`;
      const now = Date.now();
      if (!bypassCache && ctx.galleryArtistPagesCache.has(cacheKey)) {
        const hit = ctx.galleryArtistPagesCache.get(cacheKey);
        if (hit && (now - hit.atMs) < GALLERY_PAGES_CACHE_TTL_MS) {
          ctx.galleryArtistPagesCache.delete(cacheKey);
          ctx.galleryArtistPagesCache.set(cacheKey, hit);
          return { ...hit.listing, cacheHit: true };
        }
        ctx.galleryArtistPagesCache.delete(cacheKey);
      }
      const listing = await readArtistCollectionPages(realPath, {
        unlocked: Boolean(unlocked),
        relPath: col.relPath,
        diskUid: col.diskUid,
        collectionId: col.id,
        bypassCache: Boolean(bypassCache),
        collectionMature: Boolean(col.mature)
      });
      if (ctx.galleryArtistPagesCache.size >= GALLERY_PAGES_CACHE_MAX) {
        const oldestKey = ctx.galleryArtistPagesCache.keys().next().value;
        if (oldestKey !== undefined) ctx.galleryArtistPagesCache.delete(oldestKey);
      }
      ctx.galleryArtistPagesCache.set(cacheKey, { atMs: now, listing });
      return listing;
    };

    if (req.method === 'GET' && pathname === '/api/gallery/index') {
      try {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const { index, lookup } = await ctx.ensureGalleryIndex({ refresh });
        const includeMature = reqVaultUnlocked && ctx.vaultSessions.isUnlocked(reqVaultToken);
        let hiddenMatureWorkKeys = new Set();
        let galleryView = index;
        if (!includeMature) {
          ({ galleryView, hiddenMatureWorkKeys } = filterGalleryIndexForLockedView(index));
        }
        const curCfg = ctx.readConfigStrict();
        const { entries: metaEntries, warning: metaWarning } = loadGalleryMetaSafe(curCfg);
        const mergedCollections = (galleryView.artistCollections || []).map((col) =>
          projectArtistCollectionSummary(col, lookupGalleryMetaEntry(metaEntries, col))
        );
        const enrichedGalleryView = {
          ...galleryView,
          artistCollections: mergedCollections
        };
        const rawMarks = ctx.withDbRead((db) => db.listUserMarks(), []);
        const galleryMarks = {};
        const customTagSet = new Set();
        const presetSet = new Set((enrichedGalleryView.presetTags || []).map((t) => String(t.id || '').toLowerCase()));
        for (const m of rawMarks) {
          if (!m || !isGalleryAssetWorkKey(m.workKey)) continue;
          if (hiddenMatureWorkKeys.has(m.workKey)) continue;
          const auth = resolveGalleryMarkAuth(lookup, m.workKey, includeMature);
          if (!auth.exists || !auth.allowed) continue;
          const view = extractGalleryMarkView(m);
          if (!isEffectiveGalleryMark(view)) continue;
          galleryMarks[m.workKey] = view;
          for (const tag of view.tags) {
            if (!presetSet.has(tag.toLowerCase())) customTagSet.add(tag);
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          gallery: enrichedGalleryView,
          marks: galleryMarks,
          customTags: Array.from(customTagSet).sort(winNaturalCompare),
          weAppAvailable: Boolean(resolveWallpaperEngineExe(curCfg)),
          vaultUnlocked: includeMature,
          ...(metaWarning ? { metaWarning } : {})
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/gallery/artist-pages') {
      try {
        const idParam = String(urlObj.searchParams.get('id') || urlObj.searchParams.get('collectionId') || '').trim();
        const workKeyParam = String(urlObj.searchParams.get('workKey') || '').trim();
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        if (!idParam && !workKeyParam) {
          sendJson(req, res, 400, { ok: false, error: '缺少画集标识 id 或 workKey' }, hasValidToken);
          return;
        }
        const { index, lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const col = findArtistCollection(lookup, idParam, workKeyParam);
        if (!col) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定画集' }, hasValidToken);
          return;
        }
        const includeMature = reqVaultUnlocked && ctx.vaultSessions.isUnlocked(reqVaultToken);
        if (isArtistCollectionAllMature(col, lookup) && !includeMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        const { entries: metaEntries } = loadGalleryMetaSafe(curCfg);
        const mergedMeta = mergeGalleryExternalMetadata(col, lookupGalleryMetaEntry(metaEntries, col));
        const mounts = ctx.getGalleryMountMap({ refresh: false });
        const diskOnline = !(mounts instanceof Map) || mounts.has(col.diskUid);

        // 1) 文件夹形态画集：从索引资产实时组装页列表
        if (col.mode === 'folder' || col.kind === 'dir') {
          const allColAssets = (index.assets || []).filter((a) => a && a.artistCollectionId === col.id);
          const visibleAssets = includeMature ? allColAssets : allColAssets.filter((a) => !a.mature);
          if (!includeMature && allColAssets.length > 0 && visibleAssets.length === 0) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
            return;
          }
          const folderCounts = new Map();
          const pages = visibleAssets.map((a, idx) => {
            const sf = a.subGroup || '(根目录)';
            folderCounts.set(sf, (folderCounts.get(sf) || 0) + 1);
            return {
              index: idx,
              pageIndex: idx,
              id: a.id,
              workKey: a.workKey,
              name: a.name,
              relPath: a.relPath,
              folder: sf === '(根目录)' ? '' : sf,
              subFolder: sf,
              ext: a.ext || '',
              sizeBytes: Number(a.sizeBytes || 0),
              width: Number(a.width || 0),
              height: Number(a.height || 0),
              mature: Boolean(a.mature)
            };
          });
          const subFolders = Array.from(folderCounts.entries()).map(([name, count]) => ({ name, count }));
          const pageKeySet = new Set(pages.map((p) => p.workKey).filter(Boolean));
          const pageMarks = {};
          for (const m of ctx.withDbRead((db) => db.listUserMarks(), [])) {
            if (!m || !pageKeySet.has(m.workKey)) continue;
            const view = extractGalleryMarkView(m);
            if (isEffectiveGalleryMark(view)) pageMarks[m.workKey] = view;
          }
          sendJson(req, res, 200, {
            ok: true,
            mode: 'folder',
            archiveBundle: false,
            collectionId: col.id,
            workKey: col.workKey,
            title: mergedMeta.title,
            relPath: col.relPath,
            totalPages: pages.length,
            pageCount: pages.length,
            officialPageCount: mergedMeta.officialPageCount || 0,
            coverPageIndex: pages.length > 0 ? 0 : -1,
            hasMaturePages: includeMature ? allColAssets.some((a) => a.mature) : false,
            subFolders,
            pages,
            nestedArchives: [],
            marks: pageMarks,
            diskOnline,
            vaultUnlocked: includeMature
          }, hasValidToken);
          return;
        }

        // 2) 内嵌归档型画集（如内嵌 PDF / 7z / RAR 的 archive-bundle）
        if (col.mode === 'archive-bundle' || col.archiveBundle) {
          let nestedArchives = Array.isArray(col.nestedArchives) ? col.nestedArchives : [];
          let hasMaturePages = false;
          if (diskOnline) {
            try {
              const { realPath } = await ctx.resolveGalleryRealFile(col.diskUid, col.relPath);
              const listing = await getArtistCollectionPagesCached(col, realPath, includeMature, { bypassCache: refresh });
              if (listing.locked && !includeMature) {
                sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
                return;
              }
              nestedArchives = listing.nestedArchives || [];
              hasMaturePages = Boolean(listing.hasMaturePages);
            } catch {}
          } else if (!includeMature) {
            const safeArchives = nestedArchives.filter((a) => !isMatureGalleryPath(a?.relName || a?.name || ''));
            if (nestedArchives.length > 0 && safeArchives.length === 0) {
              sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
              return;
            }
            nestedArchives = safeArchives;
          }
          sendJson(req, res, 200, {
            ok: true,
            mode: 'archive-bundle',
            archiveBundle: true,
            collectionId: col.id,
            workKey: col.workKey,
            title: mergedMeta.title,
            relPath: col.relPath,
            totalPages: 0,
            pageCount: 0,
            officialPageCount: mergedMeta.officialPageCount || 0,
            coverPageIndex: -1,
            hasMaturePages: includeMature ? hasMaturePages : false,
            subFolders: [],
            pages: [],
            nestedArchives,
            marks: {},
            diskOnline,
            vaultUnlocked: includeMature
          }, hasValidToken);
          return;
        }

        // 3) 可流式直览 ZIP 画集：按需只读解析中央目录（兼容运行期热插拔移动硬盘）
        let onlineNow = diskOnline;
        if (!onlineNow) {
          const refreshedMounts = ctx.getGalleryMountMap({ refresh: true });
          onlineNow = !(refreshedMounts instanceof Map) || refreshedMounts.has(col.diskUid);
        }
        if (!onlineNow) {
          sendJson(req, res, 409, { ok: false, offline: true, error: '目标画集所在硬盘当前离线，请连接硬盘后再翻阅内页' }, hasValidToken);
          return;
        }
        let realPath = '';
        try {
          ({ realPath } = await ctx.resolveGalleryRealFile(col.diskUid, col.relPath));
        } catch (resolveErr) {
          if (resolveErr?.statusCode !== 403) {
            const refreshedMounts = ctx.getGalleryMountMap({ refresh: true });
            if (refreshedMounts instanceof Map && !refreshedMounts.has(col.diskUid)) {
              sendJson(req, res, 409, { ok: false, offline: true, error: '目标画集所在硬盘当前离线，请连接硬盘后再翻阅内页' }, hasValidToken);
              return;
            }
          }
          throw resolveErr;
        }
        const listing = await getArtistCollectionPagesCached(col, realPath, includeMature, { bypassCache: refresh });
        if (listing.locked && !includeMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
          return;
        }
        const pageKeySet = new Set((listing.pages || []).map((p) => p.workKey).filter(Boolean));
        const pageMarks = {};
        if (pageKeySet.size > 0) {
          for (const m of ctx.withDbRead((db) => db.listUserMarks(), [])) {
            if (!m || !pageKeySet.has(m.workKey)) continue;
            const view = extractGalleryMarkView(m);
            if (isEffectiveGalleryMark(view)) pageMarks[m.workKey] = view;
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          mode: listing.mode,
          archiveBundle: Boolean(listing.archiveBundle),
          collectionId: col.id,
          workKey: col.workKey,
          title: mergedMeta.title,
          relPath: col.relPath,
          totalPages: listing.totalPages,
          pageCount: listing.pageCount,
          officialPageCount: mergedMeta.officialPageCount || 0,
          coverPageIndex: listing.coverPageIndex,
          hasMaturePages: includeMature ? Boolean(listing.hasMaturePages) : false,
          subFolders: listing.subFolders || [],
          pages: listing.pages || [],
          nestedArchives: listing.nestedArchives || [],
          marks: pageMarks,
          cacheHit: Boolean(listing.cacheHit),
          diskOnline: true,
          vaultUnlocked: includeMature
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/gallery/artist-detail') {
      try {
        const idParam = String(urlObj.searchParams.get('id') || urlObj.searchParams.get('collectionId') || '').trim();
        const workKeyParam = String(urlObj.searchParams.get('workKey') || '').trim();
        if (!idParam && !workKeyParam) {
          sendJson(req, res, 400, { ok: false, error: '缺少画集标识 id 或 workKey' }, hasValidToken);
          return;
        }
        const { index, lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const rawCol = findArtistCollection(lookup, idParam, workKeyParam);
        if (!rawCol) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定画集' }, hasValidToken);
          return;
        }
        const includeMature = reqVaultUnlocked && ctx.vaultSessions.isUnlocked(reqVaultToken);
        if (isArtistCollectionAllMature(rawCol, lookup) && !includeMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
          return;
        }

        let safeCol = rawCol;
        if (!includeMature) {
          const { galleryView } = filterGalleryIndexForLockedView({
            ...index,
            artistCollections: [rawCol]
          });
          safeCol = (galleryView.artistCollections && galleryView.artistCollections[0]) || null;
          if (!safeCol) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidToken);
            return;
          }
        }

        const curCfg = ctx.readConfigStrict();
        const { storage, entries: metaEntries, warning: metaWarning } = loadGalleryMetaSafe(curCfg);
        const metaEntry = lookupGalleryMetaEntry(metaEntries, safeCol);
        const merged = mergeGalleryExternalMetadata(safeCol, metaEntry);
        const m = merged.metadata;
        const { pages: _omitPages, ...mergedNoPages } = merged;
        const detailCollection = {
          ...mergedNoPages,
          category: m.category || 'other',
          categoryLabel: m.categoryLabel || GALLERY_CATEGORY_LABELS.other,
          originalTitle: m.originalTitle,
          aliases: m.aliases,
          relatedWork: m.relatedWork,
          studio: m.studio,
          creators: m.creators,
          publisher: m.publisher,
          isbn: m.isbn,
          languages: m.languages,
          genres: m.genres,
          styles: m.styles,
          officialPageCount: m.officialPageCount,
          description: m.description,
          source: m.source,
          sourceId: m.sourceId,
          sourceUrl: m.sourceUrl,
          manualLocked: m.manualLocked,
          updatedAtMs: m.updatedAtMs
        };

        const mounts = ctx.getGalleryMountMap({ refresh: false });
        const diskOnline = !(mounts instanceof Map) || mounts.has(rawCol.diskUid);
        const colAllMature = isArtistCollectionAllMature(rawCol, lookup);
        let hasCoverCache = false;
        if (!colAllMature && storage?.coversDir) {
          const coverKeys = [metaEntry?.coverFile, rawCol.id, rawCol.workKey].filter(Boolean);
          for (const ck of coverKeys) {
            if (readGalleryCoverFile(storage.coversDir, ck, { includeBuffer: false })) {
              hasCoverCache = true;
              break;
            }
          }
        }
        const mark = ctx.withDbRead((db) => {
          const raw = rawCol.workKey ? db.getUserMark(rawCol.workKey) : null;
          if (!raw) return null;
          const view = extractGalleryMarkView(raw);
          return isEffectiveGalleryMark(view) ? view : null;
        }, null);

        sendJson(req, res, 200, {
          ok: true,
          collection: detailCollection,
          metadata: m,
          hasMetadata: merged.hasMetadata,
          hasCoverCache,
          diskOnline,
          mark,
          vaultUnlocked: includeMature,
          ...(metaWarning ? { metaWarning } : {})
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/gallery/artist-cover') {
      try {
        const idParam = String(urlObj.searchParams.get('id') || urlObj.searchParams.get('collectionId') || '').trim();
        const workKeyParam = String(urlObj.searchParams.get('workKey') || '').trim();
        if (!idParam && !workKeyParam) {
          sendJson(req, res, 400, { ok: false, error: '缺少画集标识 id 或 workKey' }, hasValidMediaToken);
          return;
        }
        const { index, lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const col = findArtistCollection(lookup, idParam, workKeyParam);
        if (!col) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定画集' }, hasValidMediaToken);
          return;
        }
        const colAllMature = isArtistCollectionAllMature(col, lookup);
        if (colAllMature && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidMediaToken);
          return;
        }

        const sendCoverFile = (coverInfo, { noStore = false } = {}) => {
          const etag = noStore ? '' : `"gac-${coverInfo.fileName || 'raw'}-${coverInfo.sizeBytes}-${coverInfo.mtimeMs || 0}"`;
          const headers = {
            'Content-Type': coverInfo.mime || 'image/jpeg',
            'Content-Length': coverInfo.sizeBytes,
            'Cache-Control': noStore ? 'private, no-store' : 'private, max-age=86400',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
            ...(etag ? { ETag: etag } : {})
          };
          setMediaCorsHeaders(req, res, hasValidMediaToken);
          if (etag && String(req.headers['if-none-match'] || '').trim() === etag) {
            res.writeHead(304, headers);
            res.end();
            return;
          }
          res.writeHead(200, headers);
          if (req.method === 'HEAD') { res.end(); return; }
          pipeFileStreamSafely(req, res, fs.createReadStream(coverInfo.filePath));
        };

        const sendCoverBuf = (buf, mime, { noStore = false, maxAge = 600 } = {}) => {
          setMediaCorsHeaders(req, res, hasValidMediaToken);
          res.writeHead(200, {
            'Content-Type': mime || 'image/jpeg',
            'Content-Length': buf.length,
            'Cache-Control': noStore ? 'private, no-store' : `private, max-age=${maxAge}`,
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') { res.end(); return; }
          res.end(buf);
        };

        // 纯限制级画集（仅已解锁态可达）：严禁写盘封面缓存，统一内存/直出且 private, no-store
        if (colAllMature) {
          if (col.mode === 'archive-bundle' || col.archiveBundle) {
            sendJson(req, res, 404, { ok: false, archiveBundle: true, error: '该画集为内嵌归档包，暂无封面图' }, hasValidMediaToken);
            return;
          }
          if (col.mode === 'folder' || col.kind === 'dir') {
            const firstAsset = (index.assets || []).find((a) => a && a.artistCollectionId === col.id);
            if (!firstAsset) {
              sendJson(req, res, 404, { ok: false, error: '未找到画集封面图片' }, hasValidMediaToken);
              return;
            }
            const { realPath } = await ctx.resolveGalleryRealFile(firstAsset.diskUid, firstAsset.relPath);
            const st = await fs.promises.stat(realPath);
            const ext = String(firstAsset.ext || path.extname(realPath)).toLowerCase();
            sendCoverFile({ filePath: realPath, sizeBytes: st.size, mtimeMs: Math.round(st.mtimeMs || 0), mime: GALLERY_MIME_MAP[ext] || 'image/jpeg' }, { noStore: true });
            return;
          }
          const { realPath } = await ctx.resolveGalleryRealFile(col.diskUid, col.relPath);
          const pageData = await readZipPageBuffer(realPath, 0, { maxUncompressedBytes: ctx.zipMaxPageBytes });
          sendCoverBuf(pageData.buffer, pageData.mime || 'image/jpeg', { noStore: true });
          return;
        }

        // 1) 优先命中预热/受管封面缓存（外置目录或本机 data/gallery-covers/，拔盘离线仍可亮图）
        const curCfg = ctx.readConfigStrict();
        const { storage, entries: metaEntries } = loadGalleryMetaSafe(curCfg);
        const metaEntry = lookupGalleryMetaEntry(metaEntries, col);
        if (storage?.coversDir) {
          const coverKeys = [metaEntry?.coverFile, col.id, col.workKey].filter(Boolean);
          for (const ck of coverKeys) {
            const cached = readGalleryCoverFile(storage.coversDir, ck, { includeBuffer: false });
            if (cached) {
              sendCoverFile(cached);
              return;
            }
          }
        }

        // 2) 缓存缺失时：archive-bundle 返回 404 不抛错；其余在源盘在线时按需抽图落盘
        if (col.mode === 'archive-bundle' || col.archiveBundle) {
          sendJson(req, res, 404, { ok: false, archiveBundle: true, error: '该画集为内嵌归档包，暂无封面图' }, hasValidMediaToken);
          return;
        }
        if (col.mode === 'folder' || col.kind === 'dir') {
          const pubAsset = lookup.assetById.get(col.publicCoverAssetId || col.coverAssetId || '')
            || (index.assets || []).find((a) => a && a.artistCollectionId === col.id && !a.mature);
          if (!pubAsset || pubAsset.mature) {
            sendJson(req, res, 404, { ok: false, error: '未找到可用的公开画集封面' }, hasValidMediaToken);
            return;
          }
          const { realPath } = await ctx.resolveGalleryRealFile(pubAsset.diskUid, pubAsset.relPath);
          const st = await fs.promises.stat(realPath);
          const ext = String(pubAsset.ext || path.extname(realPath)).toLowerCase();
          sendCoverFile({ filePath: realPath, fileName: pubAsset.id, sizeBytes: st.size, mtimeMs: Math.round(st.mtimeMs || 0), mime: GALLERY_MIME_MAP[ext] || 'image/jpeg' });
          return;
        }

        let realPath = '';
        try {
          ({ realPath } = await ctx.resolveGalleryRealFile(col.diskUid, col.relPath));
        } catch (resolveErr) {
          const sc = resolveErr?.statusCode === 403 ? 403 : 404;
          sendJson(req, res, sc, { ok: false, offline: sc === 404, error: sc === 403 ? resolveErr.message : '画集封面尚未缓存且源硬盘未连接' }, hasValidMediaToken);
          return;
        }

        const pubCoverIdx = (Number.isInteger(col.publicCoverPageIndex) && col.publicCoverPageIndex >= 0)
          ? col.publicCoverPageIndex
          : (col.hasMaturePages ? null : (Number.isInteger(col.coverPageIndex) && col.coverPageIndex >= 0 ? col.coverPageIndex : null));
        const inFlightKey = `${storage.coversDir}|${col.id}`;
        let job = ctx.galleryCoverInFlight.get(inFlightKey);
        if (!job) {
          job = extractArtistCollectionCoverToFile(realPath, storage.coversDir, col.id, {
            pageIndex: pubCoverIdx,
            unlocked: false,
            maxWidth: 480,
            maxHeight: 960,
            quality: 82,
            portalRoot: ctx.portalRoot,
            primaryPortalDir: findPrimaryPortalDir(ctx.portalRoot) || ''
          }).finally(() => {
            if (ctx.galleryCoverInFlight.get(inFlightKey) === job) ctx.galleryCoverInFlight.delete(inFlightKey);
          });
          ctx.galleryCoverInFlight.set(inFlightKey, job);
        }
        const extracted = await job;
        if (extracted?.ok && extracted.fileName) {
          const saved = readGalleryCoverFile(storage.coversDir, extracted.fileName, { includeBuffer: false });
          if (saved) {
            sendCoverFile(saved);
            return;
          }
        }
        if (extracted?.reason === 'locked') {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，暂无公开封面' }, hasValidMediaToken);
          return;
        }
        if (extracted?.reason === 'archive-bundle') {
          sendJson(req, res, 404, { ok: false, archiveBundle: true, error: '该画集为内嵌归档包，暂无封面图' }, hasValidMediaToken);
          return;
        }
        // 无可用缩图工具时优雅内存回源首张公开页（不写盘）
        const listing = await getArtistCollectionPagesCached(col, realPath, false);
        const firstPub = listing.pages?.[0];
        if (!firstPub) {
          sendJson(req, res, 404, { ok: false, error: extracted?.error || '画集暂无可用封面图' }, hasValidMediaToken);
          return;
        }
        const rawPage = await readZipPageBuffer(realPath, firstPub.pageIndex, { maxUncompressedBytes: ctx.zipMaxPageBytes });
        sendCoverBuf(rawPage.buffer, rawPage.mime || firstPub.mime || 'image/jpeg', { maxAge: 600 });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidMediaToken);
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/api/gallery/thumb' || pathname === '/api/gallery/image')) {
      try {
        const isThumb = pathname === '/api/gallery/thumb';
        const { lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const assetId = String(urlObj.searchParams.get('id') || '').trim();
        const collectionId = String(urlObj.searchParams.get('collectionId') || '').trim();
        const weId = String(urlObj.searchParams.get('weId') || '').trim();
        const pageParam = urlObj.searchParams.get('page');

        const sendBuffer = (buf, mime, maxAge = 300, { noStore = false } = {}) => {
          setMediaCorsHeaders(req, res, hasValidToken);
          const headers = {
            'Content-Type': mime || 'application/octet-stream',
            'Content-Length': buf.length,
            'Cache-Control': noStore ? 'private, no-store' : `private, max-age=${maxAge}`,
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          };
          res.writeHead(200, headers);
          if (req.method === 'HEAD') { res.end(); return; }
          res.end(buf);
        };

        const sendFile = async (filePath, mime, maxAge = 300, { noStore = false } = {}) => {
          const st = await fs.promises.stat(filePath);
          if (!st.isFile()) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
          setMediaCorsHeaders(req, res, hasValidToken);
          const headers = {
            'Content-Type': mime || 'application/octet-stream',
            'Content-Length': st.size,
            'Cache-Control': noStore ? 'private, no-store' : `private, max-age=${maxAge}`,
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          };
          res.writeHead(200, headers);
          if (req.method === 'HEAD') { res.end(); return; }
          pipeFileStreamSafely(req, res, fs.createReadStream(filePath));
        };

        // 路径 0：Wallpaper Engine 动态壁纸封面缩略图 / 原版预览图（含 GIF）
        if (weId) {
          const weItem = lookup.weById && lookup.weById.get(weId);
          if (!weItem || !weItem.previewRelPath) {
            sendJson(req, res, 404, { ok: false, error: '该动态壁纸暂无预览封面' }, hasValidToken);
            return;
          }
          const isMatureWe = Boolean(weItem.mature);
          if (isMatureWe && !reqVaultUnlocked) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画廊内容已锁定，请先输入密码解锁' }, hasValidToken);
            return;
          }
          const { realPath } = await ctx.resolveGalleryRealFile(weItem.diskUid, weItem.previewRelPath);
          const ext = String(weItem.previewExt || path.extname(realPath)).toLowerCase();
          const mime = GALLERY_MIME_MAP[ext] || IMAGE_MIME_MAP[ext] || 'image/jpeg';
          // 限制级资产严格零缩略图写盘、统一 private, no-store 直出
          if (isMatureWe) {
            await sendFile(realPath, mime, 0, { noStore: true });
            return;
          }
          if (!isThumb) {
            await sendFile(realPath, mime, 600);
            return;
          }
          // 列表卡片统一生成静态 480px JPG 缩略图缓存（避免 170+ 个大 GIF 同时解码占用大量内存）
          const cacheKey = crypto.createHash('sha1').update(`${weItem.id}|${weItem.mtimeMs}|${weItem.previewRelPath}`).digest('hex').slice(0, 20);
          const thumbPath = path.join(ctx.portalRoot, 'data', 'gallery-thumbs', `we-${cacheKey}.jpg`);
          if (fs.existsSync(thumbPath)) {
            await sendFile(thumbPath, 'image/jpeg', 86400);
            return;
          }
          const okThumb = await ctx.galleryThumbDaemon.generateThumb({
            cacheKey: `we-${cacheKey}`,
            srcPath: realPath,
            dstPath: thumbPath,
            maxWidth: 480,
            maxHeight: 360,
            quality: 78
          });
          if (okThumb && fs.existsSync(thumbPath)) {
            await sendFile(thumbPath, 'image/jpeg', 86400);
            return;
          }
          await sendFile(realPath, mime, 600);
          return;
        }

        // 路径 A：画师 ZIP 画集单页流式读取 / 缩略图（兼容 Schema 2.4.0 按需解析中央目录）
        if (collectionId) {
          const col = lookup.collectionById.get(collectionId);
          if (!col || col.mode !== 'streamable-zip') {
            sendJson(req, res, 404, { ok: false, error: '未找到可流式浏览的画师画集' }, hasValidMediaToken);
            return;
          }
          const colAllMature = isArtistCollectionAllMature(col, lookup);
          if (colAllMature && !reqVaultUnlocked) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidMediaToken);
            return;
          }
          const pageIndex = Number(pageParam);
          if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= Number(col.pageCount || 0)) {
            sendJson(req, res, 400, { ok: false, error: '画集页码越界' }, hasValidMediaToken);
            return;
          }
          const { realPath } = await ctx.resolveGalleryRealFile(col.diskUid, col.relPath);
          let pageMeta = Array.isArray(col.pages) && col.pages.length > 0 ? col.pages[pageIndex] : null;
          if (!pageMeta) {
            const listing = await getArtistCollectionPagesCached(col, realPath, reqVaultUnlocked);
            if (listing.archiveBundle || listing.mode === 'archive-bundle') {
              sendJson(req, res, 404, { ok: false, error: '该画集为内嵌归档包，不支持单页直出' }, hasValidMediaToken);
              return;
            }
            pageMeta = listing.pages.find((p) => p.pageIndex === pageIndex) || null;
            if (!pageMeta) {
              if (!reqVaultUnlocked && (listing.locked || col.hasMaturePages || pageIndex < Number(col.pageCount || 0))) {
                sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidMediaToken);
                return;
              }
              sendJson(req, res, 400, { ok: false, error: '画集页码越界' }, hasValidMediaToken);
              return;
            }
          }
          const isPageMature = colAllMature || Boolean(pageMeta?.mature) || isMatureGalleryPath(pageMeta?.entryName || pageMeta?.folder || '');
          if (isPageMature && !reqVaultUnlocked) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先输入密码解锁' }, hasValidMediaToken);
            return;
          }
          const ext = path.extname(pageMeta?.entryName || '.jpg').toLowerCase();
          const mime = GALLERY_MIME_MAP[ext] || IMAGE_MIME_MAP[ext] || 'image/jpeg';

          // 限制级画集页面严禁写盘缩略图，仅内存读取并以 private, no-store 响应
          if (isPageMature) {
            const pageData = await readZipPageBuffer(realPath, pageIndex, { maxUncompressedBytes: ctx.zipMaxPageBytes });
            sendBuffer(pageData.buffer, pageData.mime || pageData.mimeType || mime, 0, { noStore: true });
            return;
          }

          if (isThumb) {
            const cacheKey = crypto.createHash('sha1').update(`${col.id}|${col.mtimeMs}|${col.sizeBytes}|p${pageIndex}`).digest('hex').slice(0, 20);
            const thumbPath = path.join(ctx.portalRoot, 'data', 'gallery-thumbs', `zp-${cacheKey}.jpg`);
            if (fs.existsSync(thumbPath)) {
              await sendFile(thumbPath, 'image/jpeg', 86400);
              return;
            }
            const pageData = await readZipPageBuffer(realPath, pageIndex, { maxUncompressedBytes: ctx.zipMaxPageBytes });
            if (pageData.buffer.length <= 180 * 1024 && GALLERY_BROWSER_DIRECT_EXTS.has(ext)) {
              sendBuffer(pageData.buffer, pageData.mime || pageData.mimeType || mime, 3600);
              return;
            }
            const okThumb = await ctx.galleryThumbDaemon.generateThumbFromBuffer({
              cacheKey: `zp-${cacheKey}`,
              buf: pageData.buffer,
              ext,
              dstPath: thumbPath,
              maxWidth: 480,
              maxHeight: 480,
              quality: 78
            });
            if (okThumb && fs.existsSync(thumbPath)) {
              await sendFile(thumbPath, 'image/jpeg', 86400);
              return;
            }
            sendBuffer(pageData.buffer, pageData.mime || pageData.mimeType || mime, 600);
            return;
          }

          const pageData = await readZipPageBuffer(realPath, pageIndex, { maxUncompressedBytes: ctx.zipMaxPageBytes });
          sendBuffer(pageData.buffer, pageData.mime || pageData.mimeType || mime, 600);
          return;
        }

        // 路径 B：画廊常规单张静图
        const asset = lookup.assetById.get(assetId);
        if (!asset) {
          sendJson(req, res, 404, { ok: false, error: '画廊图片不存在或尚未索引' }, hasValidToken);
          return;
        }
        const isMatureAsset = Boolean(asset.mature);
        if (isMatureAsset && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级图片已锁定，请先输入密码解锁' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(asset.diskUid, asset.relPath);
        const ext = String(asset.ext || path.extname(realPath)).toLowerCase();
        const mime = GALLERY_MIME_MAP[ext] || IMAGE_MIME_MAP[ext] || 'image/jpeg';

        // 限制级单图与缩略图严禁写盘 data/gallery-thumbs/，统一按需直出且 private, no-store
        if (isMatureAsset) {
          await sendFile(realPath, mime, 0, { noStore: true });
          return;
        }

        if (!isThumb) {
          await sendFile(realPath, mime, 600);
          return;
        }

        // 动图或本身已经很轻量的原生格式直接流式返回，免去无谓重编码
        if (ext === '.gif' || (asset.sizeBytes > 0 && asset.sizeBytes <= 160 * 1024 && GALLERY_BROWSER_DIRECT_EXTS.has(ext))) {
          await sendFile(realPath, mime, 86400);
          return;
        }

        const cacheKey = crypto.createHash('sha1').update(`${asset.id}|${asset.mtimeMs}|${asset.sizeBytes}`).digest('hex').slice(0, 20);
        const thumbPath = path.join(ctx.portalRoot, 'data', 'gallery-thumbs', `ga-${cacheKey}.jpg`);
        if (fs.existsSync(thumbPath)) {
          await sendFile(thumbPath, 'image/jpeg', 86400);
          return;
        }

        const okThumb = await ctx.galleryThumbDaemon.generateThumb({
          cacheKey: `ga-${cacheKey}`,
          srcPath: realPath,
          dstPath: thumbPath,
          maxWidth: 480,
          maxHeight: 480,
          quality: 78
        });
        if (okThumb && fs.existsSync(thumbPath)) {
          await sendFile(thumbPath, 'image/jpeg', 86400);
          return;
        }
        // System.Drawing 不支持的格式（如部分 WebP/HEIC）优雅回源
        await sendFile(realPath, mime, 600);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/gallery/we-web/')) {
      try {
        const restPath = pathname.slice('/api/gallery/we-web/'.length);
        const rawSegs = restPath.split('/');
        if (rawSegs.length < 3) {
          sendJson(req, res, 400, { ok: false, error: '网页壁纸资源路径格式无效' }, false);
          return;
        }
        let pathToken = '';
        let weId = '';
        const subSegs = [];
        try {
          pathToken = decodeURIComponent(rawSegs[0] || '');
          weId = decodeURIComponent(rawSegs[1] || '').trim();
          for (let i = 2; i < rawSegs.length; i++) {
            const seg = decodeURIComponent(rawSegs[i] || '');
            if (!seg || seg === '.' || seg === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(seg)) {
              sendJson(req, res, 403, { ok: false, error: '非法网页壁纸子路径' }, false);
              return;
            }
            subSegs.push(seg);
          }
        } catch {
          sendJson(req, res, 400, { ok: false, error: '网页壁纸路径编码无效' }, false);
          return;
        }
        if (!isSafeTokenEqual(pathToken, ctx.localToken)) {
          sendJson(req, res, 403, { ok: false, error: '缺少有效门户口令，拒绝访问网页壁纸沙盒资源' }, false);
          return;
        }
        const { lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const weItem = weId && lookup.weById ? lookup.weById.get(weId) : null;
        if (!weItem || weItem.type !== 'web' || !weItem.webEntryRelPath) {
          sendJson(req, res, 404, { ok: false, error: '未找到支持门户内预览的网页动态壁纸' }, false);
          return;
        }
        if (weItem.mature && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级网页壁纸已锁定，请先解锁' }, false);
          return;
        }
        const subRelPath = subSegs.join('\\');
        const ext = path.extname(subRelPath).toLowerCase();
        const mime = GALLERY_WE_WEB_MIME_MAP[ext];
        if (!mime) {
          sendJson(req, res, 403, { ok: false, error: '该文件类型不在网页壁纸只读沙盒白名单内' }, false);
          return;
        }
        const targetRelPath = normalizeRelPath(`${weItem.folderRelPath}\\${subRelPath}`);
        const { realPath } = await ctx.resolveGalleryRealFile(weItem.diskUid, targetRelPath);
        const st = await fs.promises.stat(realPath);
        if (!st.isFile()) {
          sendJson(req, res, 404, { ok: false, error: '网页壁纸资源文件不存在' }, false);
          return;
        }
        const selfOrigin = `http://${ctx.host}:${actualPort}`;
        const webScopePrefix = `${selfOrigin}/api/gallery/we-web/${encodeURIComponent(pathToken)}/${encodeURIComponent(weId)}/`;
        const headers = {
          'Content-Type': mime,
          'Content-Length': st.size,
          'Cache-Control': weItem.mature ? 'private, no-store' : 'private, max-age=300',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': `default-src ${webScopePrefix} data: blob:; style-src ${webScopePrefix} 'unsafe-inline' data: blob:; script-src ${webScopePrefix} 'unsafe-inline' 'unsafe-eval' data: blob:; img-src ${webScopePrefix} data: blob:; media-src ${webScopePrefix} data: blob:; font-src ${webScopePrefix} data: blob:; connect-src 'none'; form-action 'none'; object-src 'none'; frame-ancestors ${selfOrigin}`
        };
        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileStreamSafely(req, res, fs.createReadStream(realPath));
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, false);
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/gallery/video') {
      try {
        const { lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const weId = String(urlObj.searchParams.get('weId') || '').trim();
        const weItem = weId && lookup.weById ? lookup.weById.get(weId) : null;
        if (!weItem) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定动态壁纸' }, hasValidToken);
          return;
        }
        if (weItem.mature && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级动态壁纸视频已锁定，请先解锁' }, hasValidToken);
          return;
        }
        let realPath = '';
        let targetExt = '.mp4';
        if (weItem.videoRelPath) {
          targetExt = String(weItem.videoExt || path.extname(weItem.videoRelPath) || '.mp4').toLowerCase();
          ({ realPath } = await ctx.resolveGalleryRealFile(weItem.diskUid, weItem.videoRelPath));
        } else if (weItem.scenePreviewRelPath && isSafeWeScenePreviewRelPath(weItem.scenePreviewRelPath)) {
          targetExt = '.mp4';
          ({ realPath } = await ctx.resolveWeScenePreviewRealFile(weItem.diskUid, weItem.scenePreviewRelPath));
        }
        if (!realPath) {
          sendJson(req, res, 404, { ok: false, error: '该动态壁纸暂无可流式播放的视频或实景缓存' }, hasValidToken);
          return;
        }
        const ext = String(targetExt || path.extname(realPath)).toLowerCase();
        const mime = GALLERY_VIDEO_MIME_MAP[ext] || 'video/mp4';
        await streamAuthorizedFileWithRange(req, res, {
          realPath,
          mime,
          cacheControl: weItem.mature ? 'private, no-store' : 'private, max-age=600',
          allowNullOrigin: hasValidToken
        });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
        }
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/gallery/we-capture') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const weId = typeof body.weId === 'string' ? body.weId.trim() : '';
        if (!weId) {
          sendJson(req, res, 400, { ok: false, error: '缺少动态壁纸 ID（weId）' }, hasValidToken);
          return;
        }
        const { index, lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const weItem = lookup.weById ? lookup.weById.get(weId) : null;
        if (!weItem) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定动态壁纸' }, hasValidToken);
          return;
        }
        if (weItem.mature && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级动态壁纸已锁定，请先解锁' }, hasValidToken);
          return;
        }
        if (weItem.type === 'application') {
          sendJson(req, res, 403, { ok: false, error: '可执行应用类壁纸出于安全原因不支持自动录制' }, hasValidToken);
          return;
        }
        if (weItem.videoRelPath) {
          sendJson(req, res, 400, { ok: false, error: '该条本身就是原生视频壁纸，无需额外录制' }, hasValidToken);
          return;
        }
        if (!weItem.projectRelPath) {
          sendJson(req, res, 400, { ok: false, error: '该条目缺少安全的 project.json 清单，无法录制实景预览' }, hasValidToken);
          return;
        }
        if (isWeCaptureBusy()) {
          sendJson(req, res, 409, { ok: false, error: '另一条动态壁纸正在录制中，请稍候完成后再试' }, hasValidToken);
          return;
        }
        const { realPath: projectRealPath } = await ctx.resolveGalleryRealFile(weItem.diskUid, weItem.projectRelPath);
        if (path.win32.basename(projectRealPath).toLowerCase() !== 'project.json') {
          sendJson(req, res, 403, { ok: false, error: '非法 Wallpaper Engine 项目目标' }, hasValidToken);
          return;
        }

        const previewRel = buildWeScenePreviewRelPath(weItem.workshopId, weItem.folderRelPath);
        if (!isSafeWeScenePreviewRelPath(previewRel)) {
          sendJson(req, res, 403, { ok: false, error: '非法的实景预览缓存目标路径' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        const mounts = ctx.getGalleryMountMap();
        const outputAbs = resolveGalleryDiskPath(weItem.diskUid, previewRel, curCfg, mounts);
        if (!outputAbs) {
          sendJson(req, res, 404, { ok: false, error: '目标硬盘未连接，无法保存实景预览视频' }, hasValidToken);
          return;
        }
        const outputDir = path.win32.dirname(outputAbs);
        fs.mkdirSync(outputDir, { recursive: true });
        ctx.verifyCurrent(outputDir, { diskUid: weItem.diskUid });

        const durationSec = Math.max(4, Math.min(20, Number(body.durationSec || 10)));
        const fps = Math.max(24, Math.min(60, Number(body.fps || 60)));
        const width = Math.max(640, Math.min(3840, Number(body.width || 2560)));
        const height = Math.max(360, Math.min(2160, Number(body.height || 1440)));

        let capRes = null;
        if (ctx.captureWallpaperPreviewFn) {
          capRes = await ctx.captureWallpaperPreviewFn({
            weItem,
            projectPath: projectRealPath,
            outputPath: outputAbs,
            previewRel,
            durationSec,
            fps,
            width,
            height
          });
        } else {
          const weExe = resolveWallpaperEngineExe(curCfg);
          if (!weExe) {
            sendJson(req, res, 404, { ok: false, error: '未在本机找到 Wallpaper Engine（wallpaper64.exe），无法录制实景预览' }, hasValidToken);
            return;
          }
          capRes = await captureWallpaperPreview({
            weExe,
            projectPath: projectRealPath,
            outputPath: outputAbs,
            portalRoot: ctx.portalRoot,
            workshopId: weItem.workshopId || '',
            durationSec,
            fps,
            width,
            height
          });
        }

        const sizeBytes = Number(capRes?.sizeBytes || (fs.existsSync(outputAbs) ? fs.statSync(outputAbs).size : 0));
        const hadBefore = Boolean(weItem.hasScenePreview);
        weItem.scenePreviewRelPath = previewRel;
        weItem.scenePreviewSizeBytes = sizeBytes;
        weItem.hasScenePreview = true;
        if (index.wallpaperEngine) {
          if (weItem.type === 'scene' && !hadBefore) {
            index.wallpaperEngine.scenePreviewCount = Number(index.wallpaperEngine.scenePreviewCount || 0) + 1;
          }
          try {
            writeFileAtomic(path.join(ctx.portalRoot, 'data', 'gallery-index.json'), JSON.stringify(index));
          } catch {}
        }

        sendJson(req, res, 200, {
          ok: true,
          weId: weItem.id,
          scenePreviewRelPath: previewRel,
          sizeBytes,
          width: Number(capRes?.width || width),
          height: Number(capRes?.height || height),
          fps: Number(capRes?.fps || fps),
          durationSec: Number(capRes?.durationSec || durationSec),
          elapsedMs: Number(capRes?.elapsedMs || 0),
          scenePreviewCount: Number(index.wallpaperEngine?.scenePreviewCount || 0),
          sceneCount: Number(index.wallpaperEngine?.sceneCount || 0)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/gallery/artist-metadata') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(req, res, 400, { ok: false, error: '请求体必须为 JSON 对象' }, hasValidToken);
          return;
        }
        const idParam = typeof body.id === 'string' ? body.id.trim() : (typeof body.collectionId === 'string' ? body.collectionId.trim() : '');
        const workKeyParam = typeof body.workKey === 'string' ? body.workKey.trim() : '';
        if (!idParam && !workKeyParam) {
          sendJson(req, res, 400, { ok: false, error: '缺少画集标识 id 或 workKey' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const col = findArtistCollection(lookup, idParam, workKeyParam);
        if (!col || !isGalleryAssetWorkKey(col.workKey)) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定画集' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        if (workbenchPathFilter(curCfg)(col.diskUid, col.relPath)) {
          sendJson(req, res, 403, { ok: false, error: '目标画集受隐私或私密区规则保护，禁止写入外部元数据' }, hasValidToken);
          return;
        }
        if (isArtistCollectionAllMature(col, lookup) && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，禁止编辑元数据' }, hasValidToken);
          return;
        }

        const reset = Boolean(body.reset);
        const expectedRevision = typeof body.expectedRevision === 'string' ? body.expectedRevision : undefined;
        const patch = {
          manualLocked: body.manualLocked !== undefined ? Boolean(body.manualLocked) : true
        };
        const hasOwn = (k) => Object.prototype.hasOwnProperty.call(body, k);
        const parseList = (raw) => (Array.isArray(raw)
          ? raw.map((v) => String(v ?? '').trim()).filter(Boolean)
          : String(raw ?? '').split(/[,，、;；\r\n]+/).map((s) => s.trim()).filter(Boolean));

        for (const key of ['title', 'originalTitle', 'relatedWork', 'studio', 'publisher', 'isbn', 'description', 'source', 'sourceId', 'sourceUrl']) {
          if (hasOwn(key)) patch[key] = String(body[key] ?? '');
        }
        if (hasOwn('category')) {
          const nextCat = String(body.category ?? '').trim().toLowerCase() || 'other';
          patch.category = nextCat;
          if (!hasOwn('categoryLabel') || !String(body.categoryLabel ?? '').trim()) {
            patch.categoryLabel = GALLERY_CATEGORY_LABELS[nextCat] || GALLERY_CATEGORY_LABELS.other;
          }
        }
        if (hasOwn('categoryLabel') && String(body.categoryLabel ?? '').trim()) {
          patch.categoryLabel = String(body.categoryLabel).trim();
        }
        for (const key of ['aliases', 'creators', 'languages', 'genres', 'styles']) {
          if (hasOwn(key)) patch[key] = parseList(body[key]);
        }
        if (hasOwn('year')) {
          const n = (body.year === null || body.year === '') ? 0 : Number(body.year);
          if (!Number.isFinite(n) || n < 0) {
            sendJson(req, res, 400, { ok: false, error: '出版年份参数格式非法' }, hasValidToken);
            return;
          }
          patch.year = Math.round(n);
        }
        if (hasOwn('officialPageCount')) {
          const n = (body.officialPageCount === null || body.officialPageCount === '') ? 0 : Number(body.officialPageCount);
          if (!Number.isFinite(n) || n < 0) {
            sendJson(req, res, 400, { ok: false, error: '官方页数参数格式非法' }, hasValidToken);
            return;
          }
          patch.officialPageCount = Math.round(n);
        }

        const storage = resolveGalleryMetaStoragePaths(ctx.portalRoot, curCfg);
        const result = updateGalleryMetadataEntry(storage, col.workKey, patch, {
          manual: true,
          reset,
          expectedRevision
        });
        const merged = mergeGalleryExternalMetadata(col, result.entry);
        const m = merged.metadata;
        const { pages: _dropPages, ...mergedNoPages } = merged;
        const updatedCollection = {
          ...mergedNoPages,
          category: m.category || 'other',
          categoryLabel: m.categoryLabel || GALLERY_CATEGORY_LABELS.other,
          originalTitle: m.originalTitle,
          aliases: m.aliases,
          relatedWork: m.relatedWork,
          studio: m.studio,
          creators: m.creators,
          publisher: m.publisher,
          isbn: m.isbn,
          languages: m.languages,
          genres: m.genres,
          styles: m.styles,
          officialPageCount: m.officialPageCount,
          description: m.description,
          source: m.source,
          sourceId: m.sourceId,
          sourceUrl: m.sourceUrl,
          manualLocked: m.manualLocked,
          updatedAtMs: m.updatedAtMs
        };

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          id: col.id,
          workKey: col.workKey,
          reset,
          updated: Boolean(result.updated),
          revision: result.revision,
          updatedAtMs: result.updatedAtMs,
          entry: result.entry,
          collection: updatedCollection,
          summary: projectArtistCollectionSummary(col, result.entry)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/gallery/mark') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const workKey = typeof body.workKey === 'string' ? body.workKey.trim() : '';
        if (!isGalleryAssetWorkKey(workKey) || workKey.length > 512 || /[\x00-\x1f]/.test(workKey)) {
          sendJson(req, res, 400, { ok: false, error: '非法画廊 workKey 标识' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const auth = resolveGalleryMarkAuth(lookup, workKey, reqVaultUnlocked);
        if (auth.exists && auth.mature && !reqVaultUnlocked) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密区未解锁，无法访问该作品标注' }, hasValidToken);
          return;
        }
        if (!auth.exists) {
          sendJson(req, res, 403, { ok: false, error: '当前画廊目录无此图片资产' }, hasValidToken);
          return;
        }

        const savedView = await ctx.withDbWrite((db) => {
          const existing = db.getUserMark(workKey);
          const title = typeof body.titleSnapshot === 'string' ? body.titleSnapshot.trim().slice(0, 260) : '';
          return saveAssetPatch(db, workKey, 'gallery_asset', title, body, existing);
        });

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          workKey,
          mark: savedView
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/gallery/tags/batch') {
      try {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const { lookup } = await ctx.ensureGalleryIndex({ refresh: false });
        const mode = String(body.mode || 'batch').trim().toLowerCase();

        const updatedMarks = {};
        let matched = 0;
        let skipped = 0;

        if (mode === 'import') {
          const entries = Array.isArray(body.entries) ? body.entries : [];
          if (entries.length === 0 || entries.length > 5000) {
            sendJson(req, res, 400, { ok: false, error: '导入条目数量需在 1 ~ 5000 之间' }, hasValidToken);
            return;
          }
          const mergeTags = body.merge !== false;
          await ctx.withDbWrite((db) => {
            for (const entry of entries) {
              if (!entry || typeof entry !== 'object') { skipped++; continue; }
              let wk = typeof entry.workKey === 'string' ? entry.workKey.trim() : '';
              if (!wk && typeof entry.relPath === 'string' && entry.relPath.trim()) {
                const normKey = normalizeRelPath(entry.relPath.trim());
                if (normKey) {
                  wk = lookup.workKeyByRelKey.get(normKey.toLowerCase()) || '';
                }
              }
              const auth = resolveGalleryMarkAuth(lookup, wk, reqVaultUnlocked);
              if (!auth.exists || !auth.allowed) {
                skipped++;
                continue;
              }
              const existing = db.getUserMark(wk);
              const cur = extractGalleryMarkView(existing);
              const incomingTags = normalizeGalleryTags(entry.tags || []);
              const nextTags = mergeTags
                ? normalizeGalleryTags([...cur.tags, ...incomingTags])
                : incomingTags;
              updatedMarks[wk] = saveAssetPatch(db, wk, 'gallery_asset',
                existing?.titleSnapshot || String(entry.title || '').slice(0, 260),
                { starred: entry.starred, note: entry.note, tags: entry.tags === undefined ? undefined : nextTags }, existing);
              matched++;
            }
          });
        } else {
          const items = Array.isArray(body.items) ? body.items : [];
          if (items.length === 0 || items.length > 1000) {
            sendJson(req, res, 400, { ok: false, error: '批量操作条目数量需在 1 ~ 1000 之间' }, hasValidToken);
            return;
          }
          const addTags = normalizeGalleryTags(body.addTags || []);
          const removeLower = new Set(normalizeGalleryTags(body.removeTags || []).map((t) => t.toLowerCase()));
          const hasStarOverride = body.starred !== undefined;
          const starVal = Boolean(body.starred);

          await ctx.withDbWrite((db) => {
            for (const it of items) {
              const wk = typeof it === 'string' ? it.trim() : String(it?.workKey || '').trim();
              const auth = resolveGalleryMarkAuth(lookup, wk, reqVaultUnlocked);
              if (!auth.exists || !auth.allowed) {
                skipped++;
                continue;
              }
              const existing = db.getUserMark(wk);
              const cur = extractGalleryMarkView(existing);
              const filtered = cur.tags.filter((t) => !removeLower.has(t.toLowerCase()));
              const nextTags = normalizeGalleryTags([...filtered, ...addTags]);
              const title = typeof it === 'object' && it?.titleSnapshot ? String(it.titleSnapshot).slice(0, 260) : '';
              updatedMarks[wk] = saveAssetPatch(db, wk, 'gallery_asset', title, {
                starred: hasStarOverride ? starVal : undefined,
                tags: addTags.length || removeLower.size ? nextTags : undefined
              }, existing);
              matched++;
            }
          });
        }

        if (matched > 0) ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          matched,
          skipped,
          updatedMarks
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/gallery/open') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const action = String(body.action || 'reveal').trim().toLowerCase(); // reveal | launch | player
        const { index, lookup } = await ctx.ensureGalleryIndex({ refresh: false });

        let diskUid = '';
        let relPath = '';
        let targetType = 'file';
        let playerSlot = 'manga';

        if (typeof body.weId === 'string' && body.weId.trim()) {
          const weItem = lookup.weById ? lookup.weById.get(body.weId.trim()) : null;
          if (!weItem) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定动态壁纸' }, hasValidToken);
            return;
          }
          if (weItem.mature && !reqVaultUnlocked) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级动态壁纸已锁定，请先解锁' }, hasValidToken);
            return;
          }
          diskUid = weItem.diskUid;
          if (action === 'wallpaper-engine-close-window') {
            const weExe = resolveWallpaperEngineExe(ctx.readConfig());
            if (weExe) {
              await closeWallpaperPreviewWindow(weExe, WE_LIVE_PREVIEW_WINDOW_TITLE);
            }
            sendJson(req, res, 200, { ok: true, action }, hasValidToken);
            return;
          }
          if (action === 'wallpaper-engine' || action === 'wallpaper-engine-window') {
            if (weItem.type === 'application') {
              sendJson(req, res, 403, { ok: false, error: '该条目为可执行应用类壁纸，为安全起见请手动打开文件夹核验后自行运行' }, hasValidToken);
              return;
            }
            if (!weItem.projectRelPath) {
              sendJson(req, res, 400, { ok: false, error: '该条目缺少安全的 project.json 清单，无法直接交由 Wallpaper Engine 加载' }, hasValidToken);
              return;
            }
            const { realPath: projectRealPath } = await ctx.resolveGalleryRealFile(weItem.diskUid, weItem.projectRelPath);
            if (path.win32.basename(projectRealPath).toLowerCase() !== 'project.json') {
              sendJson(req, res, 403, { ok: false, error: '非法 Wallpaper Engine 项目目标' }, hasValidToken);
              return;
            }
            let weDetail = null;
            if (action === 'wallpaper-engine-window') {
              if (ctx.openWallpaperWindowFn) {
                weDetail = await ctx.openWallpaperWindowFn({
                  weItem,
                  projectPath: projectRealPath
                });
              } else {
                const weExe = resolveWallpaperEngineExe(ctx.readConfig());
                if (!weExe) {
                  sendJson(req, res, 404, { ok: false, error: '未在本机找到 Wallpaper Engine（wallpaper64.exe），请先打开壁纸文件夹手动导入' }, hasValidToken);
                  return;
                }
                weDetail = await openWallpaperPreviewWindow({
                  weExe,
                  projectPath: projectRealPath,
                  portalRoot: ctx.portalRoot,
                  workshopId: weItem.workshopId || '',
                  windowTitle: WE_LIVE_PREVIEW_WINDOW_TITLE,
                  borderless: false
                });
              }
            } else if (ctx.launchWallpaperEngineFn) {
              weDetail = await ctx.launchWallpaperEngineFn({
                weItem,
                projectPath: projectRealPath
              });
            } else {
              const weExe = resolveWallpaperEngineExe(ctx.readConfig());
              if (!weExe) {
                sendJson(req, res, 404, { ok: false, error: '未在本机找到 Wallpaper Engine（wallpaper64.exe），请先打开壁纸文件夹手动导入' }, hasValidToken);
                return;
              }
              weDetail = await launchWallpaperEngineProject(weExe, projectRealPath, ctx.openLogPath, {
                portalRoot: ctx.portalRoot,
                workshopId: weItem.workshopId || ''
              });
            }
            sendJson(req, res, 200, { ok: true, action, targetPath: projectRealPath, detail: weDetail }, hasValidToken);
            return;
          }
          if ((action === 'player' || action === 'launch') && weItem.videoRelPath) {
            relPath = weItem.videoRelPath;
            targetType = 'file';
            playerSlot = 'video';
          } else {
            relPath = weItem.folderRelPath;
            targetType = 'dir';
          }
        } else if (body.wallpaperEngine === true) {
          const we = index.wallpaperEngine;
          if (!we) {
            sendJson(req, res, 404, { ok: false, error: '未发现 Wallpaper Engine 动态壁纸备份目录' }, hasValidToken);
            return;
          }
          diskUid = we.diskUid;
          if (action === 'launch' && we.indexHtmlRelPath) {
            relPath = we.indexHtmlRelPath;
            targetType = 'file';
          } else {
            relPath = we.relPath;
            targetType = 'dir';
          }
        } else if (typeof body.collectionId === 'string' && body.collectionId.trim()) {
          const col = lookup.collectionById.get(body.collectionId.trim());
          if (!col) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定画师作品集' }, hasValidToken);
            return;
          }
          if (col.mature && !reqVaultUnlocked) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级画集已锁定，请先解锁' }, hasValidToken);
            return;
          }
          diskUid = col.diskUid;
          relPath = col.relPath;
          targetType = col.kind === 'dir' ? 'dir' : 'file';
        } else if (typeof body.assetId === 'string' && body.assetId.trim()) {
          const asset = lookup.assetById.get(body.assetId.trim());
          if (!asset) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定画廊图片' }, hasValidToken);
            return;
          }
          if (asset.mature && !reqVaultUnlocked) {
            sendJson(req, res, 403, { ok: false, locked: true, error: '限制级图片已锁定，请先解锁' }, hasValidToken);
            return;
          }
          diskUid = asset.diskUid;
          relPath = asset.relPath;
          targetType = 'file';
        } else {
          sendJson(req, res, 400, { ok: false, error: '缺少画廊目标标识' }, hasValidToken);
          return;
        }

        const { realPath } = await ctx.resolveGalleryRealFile(diskUid, relPath);
        if (targetType === 'file' && isExecutableFile(realPath)) {
          sendJson(req, res, 403, { ok: false, error: '禁止打开可执行文件' }, hasValidToken);
          return;
        }

        let detail = null;
        if (action === 'player') {
          const playersMap = ctx.getPlayersStatus();
          const defaultLabel = playerSlot === 'video' ? 'mpv.net' : 'NeeView';
          const playerInfo = playersMap[playerSlot] || { key: playerSlot, label: defaultLabel, available: false, exePath: '' };
          if (playerInfo.hashMismatch && body.allowSystemFallbackOnMismatch !== true) {
            sendJson(req, res, 409, {
              ok: false,
              code: 'PLAYER_HASH_MISMATCH',
              error: `${playerInfo.label || defaultLabel} 程序校验值已变更，请先信任后再使用`,
              players: toPublicPlayersView(playersMap)
            }, hasValidToken);
            return;
          }
          if (ctx.launchPlayerFn) {
            detail = await ctx.launchPlayerFn({
              slot: playerSlot,
              player: playerInfo,
              targetPath: realPath,
              targetType,
              fallbackToSystem: !playerInfo.available
            });
          } else if (playerInfo.available && playerInfo.exePath) {
            detail = await launchWithExternalPlayer(playerInfo.exePath, realPath, ctx.openLogPath);
          } else {
            detail = targetType === 'dir'
              ? await openInExplorer(realPath, 'dir', ctx.openLogPath)
              : await launchFileDirectly(realPath, ctx.openLogPath);
          }
        } else if (action === 'launch') {
          detail = targetType === 'dir'
            ? await openInExplorer(realPath, 'dir', ctx.openLogPath)
            : await launchFileDirectly(realPath, ctx.openLogPath);
        } else {
          detail = await openInExplorer(realPath, targetType, ctx.openLogPath);
        }

        sendJson(req, res, 200, { ok: true, action, targetPath: realPath, detail }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    // =========================================================================
    // 音乐工作台专精接口（独立索引 / 去重封面缓存 / 206 流式无损 / 双语歌词 / 评分与 foobar2000）
    // =========================================================================

    if (req.method === 'GET' && pathname === '/api/music/index') {
      try {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const { index, lookup } = await ctx.ensureMusicIndex({ refresh });
        const rawMarks = ctx.withDbRead((db) => db.listUserMarks(), []);
        const musicMarks = {};
        const customTagSet = new Set();
        for (const m of rawMarks) {
          if (!m || !isMusicTrackWorkKey(m.workKey)) continue;
          if (!lookup.visibleWorkKeys.has(m.workKey)) continue;
          const view = extractMusicMarkView(m);
          if (!isEffectiveMusicMark(view)) continue;
          musicMarks[m.workKey] = view;
          for (const tag of view.tags) {
            customTagSet.add(tag);
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          music: index,
          marks: musicMarks,
          customTags: Array.from(customTagSet).sort(winNaturalCompare)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/music/cover') {
      try {
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        const trackId = String(urlObj.searchParams.get('id') || '').trim();
        const track = trackId ? lookup.trackById.get(trackId) : null;
        if (!track || !track.hasCover) {
          sendJson(req, res, 404, { ok: false, error: '该曲目暂未内嵌专辑封面' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(track.diskUid, track.relPath);
        const cached = await resolveMusicCoverCacheFile({
          portalRoot: ctx.portalRoot,
          track,
          realAudioPath: realPath
        });
        if (!cached || !fs.existsSync(cached.filePath)) {
          sendJson(req, res, 404, { ok: false, error: '未能提取有效专辑封面' }, hasValidToken);
          return;
        }
        const coverDir = normalizeLocalWinPath(await fs.promises.realpath(path.join(ctx.portalRoot, 'data', 'music-covers')));
        const realCoverPath = normalizeLocalWinPath(await fs.promises.realpath(cached.filePath));
        if (!coverDir || !realCoverPath || !isPathWithinRoot(realCoverPath, coverDir)) {
          sendJson(req, res, 403, { ok: false, error: '封面缓存路径越界，拒绝访问' }, hasValidToken);
          return;
        }
        const st = await fs.promises.stat(realCoverPath);
        setMediaCorsHeaders(req, res, hasValidToken);
        res.writeHead(200, {
          'Content-Type': cached.mime || 'image/jpeg',
          'Content-Length': st.size,
          'Cache-Control': 'private, max-age=86400',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        });
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileStreamSafely(req, res, fs.createReadStream(realCoverPath));
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
        }
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/music/lyrics') {
      try {
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        const trackId = String(urlObj.searchParams.get('id') || '').trim();
        const track = trackId ? lookup.trackById.get(trackId) : null;
        if (!track) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定曲目' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(track.diskUid, track.relPath);
        const lyr = await resolveMusicLyrics({
          track,
          realAudioPath: realPath,
          privacyConfig: ctx.privacyConfig
        });
        sendJson(req, res, 200, {
          ok: true,
          trackId: track.id,
          found: lyr.found,
          source: lyr.source,
          fileName: lyr.fileName,
          hasTimestamps: lyr.hasTimestamps,
          isBilingual: lyr.isBilingual,
          lyrics: lyr.rawText,
          lines: lyr.lines,
          plain: lyr.plain
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/music/stream') {
      try {
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        const trackId = String(urlObj.searchParams.get('id') || '').trim();
        const track = trackId ? lookup.trackById.get(trackId) : null;
        if (!track) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定音乐曲目' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(track.diskUid, track.relPath);
        const ext = path.extname(realPath).toLowerCase();
        if (!AUDIO_EXTS.has(ext)) {
          sendJson(req, res, 403, { ok: false, error: `音频接口仅允许播放白名单音频格式：${ext || '(无扩展名)'}` }, hasValidToken);
          return;
        }
        await streamAuthorizedFileWithRange(req, res, {
          realPath,
          mime: MUSIC_MIME_MAP[ext] || AUDIO_MIME_MAP[ext] || 'application/octet-stream',
          cacheControl: 'private, no-store',
          allowNullOrigin: hasValidToken
        });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/music/mark') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const workKey = typeof body.workKey === 'string' ? body.workKey.trim() : '';
        if (!isMusicTrackWorkKey(workKey) || workKey.length > 512 || /[\x00-\x1f]/.test(workKey)) {
          sendJson(req, res, 400, { ok: false, error: '非法音乐 workKey 标识' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        if (!lookup.visibleWorkKeys.has(workKey)) {
          sendJson(req, res, 403, { ok: false, error: '当前音乐库中无此曲目' }, hasValidToken);
          return;
        }

        const savedView = await ctx.withDbWrite((db) => {
          const existing = db.getUserMark(workKey);
          const title = typeof body.titleSnapshot === 'string' ? body.titleSnapshot.trim().slice(0, 260) : '';
          return saveAssetPatch(db, workKey, 'music_track', title, body, existing);
        });

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          workKey,
          mark: savedView
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/music/open') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const action = String(body.action || 'player').trim().toLowerCase(); // player | launch | reveal
        const extraType = typeof body.extraType === 'string' ? body.extraType.trim().toLowerCase() : ''; // booklet | dvd | extras-dir | riplog
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });

        let diskUid = '';
        let relPath = '';
        let targetType = 'file';
        let playerSlot = 'audio';

        if (extraType) {
          const albId = typeof body.albumId === 'string' ? body.albumId.trim() : '';
          const alb = albId ? lookup.albumById.get(albId) : null;
          const extras = alb?.extras || null;
          if (!alb || !extras) {
            sendJson(req, res, 404, { ok: false, error: '该专辑未配置实体附带资料' }, hasValidToken);
            return;
          }
          diskUid = alb.diskUid;
          if (extraType === 'booklet') {
            if (!extras.bkRelDir && !extras.bkFirstRelPath) {
              sendJson(req, res, 404, { ok: false, error: '该专辑未找到画册目录' }, hasValidToken);
              return;
            }
            relPath = extras.bkRelDir || extras.bkFirstRelPath;
            targetType = extras.bkRelDir ? 'dir' : 'file';
            playerSlot = 'manga';
          } else if (extraType === 'dvd') {
            const dvdItems = Array.isArray(extras.dvdItems) ? extras.dvdItems : [];
            const itemIdx = Number.isInteger(body.itemIndex) ? body.itemIndex : Number(body.itemIndex || 0);
            const picked = dvdItems[itemIdx >= 0 && itemIdx < dvdItems.length ? itemIdx : 0];
            if (!picked || !picked.relPath) {
              sendJson(req, res, 404, { ok: false, error: '该专辑未找到附赠 DVD 或视频文件' }, hasValidToken);
              return;
            }
            relPath = picked.relPath;
            targetType = 'file';
            playerSlot = 'video';
          } else if (extraType === 'riplog') {
            if (!extras.ripLogRelDir) {
              sendJson(req, res, 404, { ok: false, error: '该专辑未找到抓轨日志目录' }, hasValidToken);
              return;
            }
            relPath = extras.ripLogRelDir;
            targetType = 'dir';
          } else if (extraType === 'extras-dir') {
            if (!extras.extraRelDir) {
              sendJson(req, res, 404, { ok: false, error: '该专辑未找到附带资料目录' }, hasValidToken);
              return;
            }
            relPath = extras.extraRelDir;
            targetType = 'dir';
          } else {
            sendJson(req, res, 400, { ok: false, error: '不支持的附带资料类型' }, hasValidToken);
            return;
          }
        } else if (typeof body.trackId === 'string' && body.trackId.trim()) {
          const track = lookup.trackById.get(body.trackId.trim());
          if (!track) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定曲目' }, hasValidToken);
            return;
          }
          diskUid = track.diskUid;
          relPath = track.relPath;
          targetType = 'file';
          playerSlot = 'audio';
        } else if (typeof body.albumId === 'string' && body.albumId.trim()) {
          const albTracks = lookup.tracksByAlbumId.get(body.albumId.trim()) || [];
          if (albTracks.length === 0) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定专辑曲目' }, hasValidToken);
            return;
          }
          diskUid = albTracks[0].diskUid;
          relPath = path.posix.dirname(albTracks[0].relPath);
          targetType = 'dir';
        } else {
          sendJson(req, res, 400, { ok: false, error: '缺少曲目或专辑标识' }, hasValidToken);
          return;
        }

        const { realPath } = await ctx.resolveGalleryRealFile(diskUid, relPath);
        if (targetType === 'file' && isExecutableFile(realPath)) {
          sendJson(req, res, 403, { ok: false, error: '禁止打开可执行文件' }, hasValidToken);
          return;
        }
        if (targetType === 'file') {
          const ext = path.extname(realPath).toLowerCase();
          if (extraType === 'dvd') {
            const dvdAllowExts = new Set(['.iso', '.mp4', '.mkv', '.m2ts', '.vob', '.avi', '.mov', '.webm', '.ts']);
            if (!dvdAllowExts.has(ext)) {
              sendJson(req, res, 403, { ok: false, error: '仅允许打开合法光盘镜像或视频文件' }, hasValidToken);
              return;
            }
          } else if (extraType === 'booklet') {
            const bkAllowExts = new Set(['.tif', '.tiff', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif', '.pdf']);
            if (!bkAllowExts.has(ext)) {
              sendJson(req, res, 403, { ok: false, error: '仅允许打开合法画册图片或 PDF 文件' }, hasValidToken);
              return;
            }
          } else if (!AUDIO_EXTS.has(ext)) {
            sendJson(req, res, 403, { ok: false, error: '仅允许通过音乐接口打开合法音频文件' }, hasValidToken);
            return;
          }
        }

        let detail = null;
        const canLaunchPlayer = action === 'player' && (
          (playerSlot === 'audio' && targetType === 'file') ||
          (playerSlot === 'manga' && (targetType === 'dir' || targetType === 'file')) ||
          (playerSlot === 'video' && targetType === 'file')
        );
        if (canLaunchPlayer) {
          const playersMap = ctx.getPlayersStatus();
          const defaultLabel = playerSlot === 'video' ? 'mpv.net' : (playerSlot === 'manga' ? 'NeeView' : 'foobar2000');
          const playerInfo = playersMap[playerSlot] || { key: playerSlot, label: defaultLabel, available: false, exePath: '' };
          if (playerInfo.hashMismatch && body.allowSystemFallbackOnMismatch !== true) {
            sendJson(req, res, 409, {
              ok: false,
              code: 'PLAYER_HASH_MISMATCH',
              error: `${playerInfo.label || defaultLabel} 程序校验值已变更，请先在顶栏确认信任后再使用`,
              players: toPublicPlayersView(playersMap)
            }, hasValidToken);
            return;
          }
          const plannedLaunch = playerInfo.exePath
            ? buildExternalPlayerArgs(playerInfo.exePath, realPath)
            : { args: [realPath], discType: null };
          if (ctx.launchPlayerFn) {
            detail = await ctx.launchPlayerFn({
              slot: playerSlot,
              player: playerInfo,
              targetPath: realPath,
              targetType,
              launchArgs: plannedLaunch.args,
              discType: plannedLaunch.discType,
              fallbackToSystem: !playerInfo.available
            });
          } else if (playerInfo.available && playerInfo.exePath) {
            detail = await launchWithExternalPlayer(playerInfo.exePath, realPath, ctx.openLogPath, { isoDiscType: plannedLaunch.discType });
            if (detail && plannedLaunch.discType) detail.discType = plannedLaunch.discType;
          } else if (targetType === 'dir' || (extraType === 'dvd' && path.extname(realPath).toLowerCase() === '.iso')) {
            detail = await openInExplorer(realPath, targetType, ctx.openLogPath);
          } else {
            detail = await launchFileDirectly(realPath, ctx.openLogPath);
          }
        } else if (action === 'launch' && targetType === 'file') {
          detail = await launchFileDirectly(realPath, ctx.openLogPath);
        } else {
          detail = await openInExplorer(realPath, targetType, ctx.openLogPath);
        }

        sendJson(req, res, 200, { ok: true, action, extraType: extraType || undefined, playerSlot, targetPath: realPath, detail }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/music/album-readme') {
      try {
        const albumId = String(urlObj.searchParams.get('albumId') || '').trim();
        if (!albumId) {
          sendJson(req, res, 400, { ok: false, error: '缺少专辑标识' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        const alb = lookup.albumById.get(albumId);
        const readmeRelPath = alb?.extras?.readmeRelPath || '';
        if (!alb || !readmeRelPath) {
          sendJson(req, res, 404, { ok: false, error: '该专辑暂未配置处理与复原说明' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(alb.diskUid, readmeRelPath);
        const ext = path.extname(realPath).toLowerCase();
        if (ext !== '.md' && ext !== '.txt') {
          sendJson(req, res, 403, { ok: false, error: '仅允许读取 Markdown 或纯文本说明文件' }, hasValidToken);
          return;
        }
        const st = fs.statSync(realPath);
        if (!st.isFile() || st.size > 256 * 1024) {
          sendJson(req, res, 413, { ok: false, error: '说明文档过大或非普通文件' }, hasValidToken);
          return;
        }
        const buf = fs.readFileSync(realPath);
        const content = decodeTextBufferSmart(buf);
        sendJson(req, res, 200, {
          ok: true,
          albumId: alb.id,
          albumTitle: alb.title,
          fileName: path.basename(realPath),
          content
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/music/booklet/pages') {
      try {
        const albumId = String(urlObj.searchParams.get('albumId') || '').trim();
        if (!albumId) {
          sendJson(req, res, 400, { ok: false, error: '缺少专辑标识' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        const alb = lookup.albumById.get(albumId);
        const extras = alb?.extras || null;
        if (!alb || !extras || (!extras.bkRelDir && !extras.bkFirstRelPath)) {
          sendJson(req, res, 404, { ok: false, error: '该专辑未配置实体画册' }, hasValidToken);
          return;
        }
        const bkDirRel = extras.bkRelDir || path.posix.dirname(extras.bkFirstRelPath);
        const { realPath: bkAbsDir } = await ctx.resolveGalleryRealFile(alb.diskUid, bkDirRel);
        const rawPages = listMusicBookletPagesSync(bkAbsDir, ctx.privacyConfig || {});
        const imagePages = rawPages.filter((p) => !p.isPdf).map((p, idx) => ({
          index: idx,
          name: p.name,
          ext: p.ext,
          sizeBytes: p.sizeBytes,
          isTiff: p.isTiff
        }));
        const pdfPages = rawPages.filter((p) => p.isPdf).map((p) => ({
          name: p.name,
          ext: p.ext,
          sizeBytes: p.sizeBytes
        }));
        sendJson(req, res, 200, {
          ok: true,
          albumId: alb.id,
          albumTitle: alb.title,
          bkRelDir: bkDirRel,
          pageCount: imagePages.length,
          pages: imagePages,
          pdfCount: pdfPages.length,
          hasPdfOnly: imagePages.length === 0 && pdfPages.length > 0
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/music/booklet/page') {
      try {
        const albumId = String(urlObj.searchParams.get('albumId') || '').trim();
        const pageIdx = Number(urlObj.searchParams.get('page'));
        if (!albumId || !Number.isInteger(pageIdx) || pageIdx < 0) {
          sendJson(req, res, 400, { ok: false, error: '缺少合法专辑标识或页码' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureMusicIndex({ refresh: false });
        const alb = lookup.albumById.get(albumId);
        const extras = alb?.extras || null;
        if (!alb || !extras || (!extras.bkRelDir && !extras.bkFirstRelPath)) {
          sendJson(req, res, 404, { ok: false, error: '该专辑未配置实体画册' }, hasValidToken);
          return;
        }
        const bkDirRel = extras.bkRelDir || path.posix.dirname(extras.bkFirstRelPath);
        const { realPath: bkAbsDir } = await ctx.resolveGalleryRealFile(alb.diskUid, bkDirRel);
        const imagePages = listMusicBookletPagesSync(bkAbsDir, ctx.privacyConfig || {}).filter((p) => !p.isPdf);
        if (pageIdx >= imagePages.length) {
          sendJson(req, res, 404, { ok: false, error: '画册页码超出范围' }, hasValidToken);
          return;
        }
        const pg = imagePages[pageIdx];
        const sendBookletFile = async (filePath, mime) => {
          const st = await fs.promises.stat(filePath);
          if (!st.isFile()) throw Object.assign(new Error('画册页面文件不存在'), { statusCode: 404 });
          setMediaCorsHeaders(req, res, hasValidToken);
          res.writeHead(200, {
            'Content-Type': mime || 'image/jpeg',
            'Content-Length': st.size,
            'Cache-Control': 'private, max-age=86400',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') { res.end(); return; }
          pipeFileStreamSafely(req, res, fs.createReadStream(filePath));
        };

        if (pg.isTiff) {
          const cacheDir = path.join(ctx.portalRoot, 'data', 'music-booklet-cache');
          const cacheKey = crypto.createHash('sha1').update(`${pg.absPath}|${pg.mtimeMs}|${pg.sizeBytes}|2800`).digest('hex').slice(0, 24);
          const cachedJpg = path.join(cacheDir, `bk-${cacheKey}.jpg`);
          const rendered = await renderBookletTiffToJpegCached({
            cacheKey: `bk-${cacheKey}`,
            srcPath: pg.absPath,
            dstPath: cachedJpg,
            maxEdge: 2800
          });
          if (!rendered.ok || !rendered.filePath) {
            sendJson(req, res, 503, {
              ok: false,
              code: rendered.reason || 'TIFF_RENDER_FAILED',
              error: rendered.reason === 'NO_FFMPEG'
                ? '当前环境未检测到 ffmpeg，暂无法网页解码 TIFF 扫描图，请改用 NeeView 查看'
                : 'TIFF 画册页面转码失败，请改用 NeeView 查看'
            }, hasValidToken);
            return;
          }
          await sendBookletFile(rendered.filePath, 'image/jpeg');
          return;
        }

        const mime = PHOTO_MIME_MAP[pg.ext] || 'application/octet-stream';
        await sendBookletFile(pg.absPath, mime);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    // =========================================================================
    // V2.3 照片工作台专精接口（独立索引 / 缩略图与 RAW 预览缓存 / 206 视频流 / 收藏标注 / 本机打开）
    // =========================================================================

    if (req.method === 'GET' && pathname === '/api/photos/index') {
      try {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const { index, lookup } = await ctx.ensurePhotosIndex({ refresh });
        const rawMarks = ctx.withDbRead((db) => db.listUserMarks(), []);
        const photoMarks = {};
        const albumCovers = {};
        const customTagSet = new Set();
        for (const m of rawMarks) {
          if (!m) continue;
          if (isPhotoAlbumCoverWorkKey(m.workKey)) {
            const albumId = m.workKey.slice('photo-album-cover::'.length);
            const coverId = typeof m.note === 'string' ? m.note.trim() : '';
            if (albumId && coverId && lookup.albumById.has(albumId)) {
              const targetItem = lookup.itemById.get(coverId);
              if (targetItem && targetItem.albumId === albumId) {
                albumCovers[albumId] = coverId;
              }
            }
            continue;
          }
          if (!isPhotoAssetWorkKey(m.workKey)) continue;
          if (!lookup.visibleWorkKeys.has(m.workKey)) continue;
          const view = extractGalleryMarkView(m);
          if (!isEffectiveGalleryMark(view)) continue;
          photoMarks[m.workKey] = view;
          for (const tag of view.tags) {
            customTagSet.add(tag);
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          photos: index,
          marks: photoMarks,
          albumCovers,
          customTags: Array.from(customTagSet).sort(winNaturalCompare)
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/api/photos/thumb' || pathname === '/api/photos/image')) {
      try {
        const isThumb = pathname === '/api/photos/thumb';
        const { lookup } = await ctx.ensurePhotosIndex({ refresh: false });
        const itemId = String(urlObj.searchParams.get('id') || '').trim();
        const item = itemId ? lookup.itemById.get(itemId) : null;
        if (!item) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定照片或媒体文件' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(item.diskUid, item.relPath);
        const ext = String(item.ext || path.extname(realPath)).toLowerCase();
        const thumbDir = path.join(ctx.portalRoot, 'data', 'photos-thumbs');
        const cacheKey = crypto.createHash('sha1').update(`${item.id}|${item.mtimeMs}|${item.sizeBytes}`).digest('hex').slice(0, 20);

        const sendPhotoBuffer = (buf, mime, maxAge = 3600) => {
          setMediaCorsHeaders(req, res, hasValidToken);
          res.writeHead(200, {
            'Content-Type': mime || 'image/jpeg',
            'Content-Length': buf.length,
            'Cache-Control': `private, max-age=${maxAge}`,
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') { res.end(); return; }
          res.end(buf);
        };

        const sendPhotoFile = async (filePath, mime, maxAge = 3600) => {
          const st = await fs.promises.stat(filePath);
          if (!st.isFile()) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
          setMediaCorsHeaders(req, res, hasValidToken);
          res.writeHead(200, {
            'Content-Type': mime || 'application/octet-stream',
            'Content-Length': st.size,
            'Cache-Control': `private, max-age=${maxAge}`,
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') { res.end(); return; }
          pipeFileStreamSafely(req, res, fs.createReadStream(filePath));
        };

        // 1) 视频封面缩略图（可选 ffmpeg 按需抽帧）
        if (item.kind === 'video') {
          if (!isThumb) {
            sendJson(req, res, 400, { ok: false, error: '视频请通过 /api/photos/video 播放' }, hasValidToken);
            return;
          }
          const vThumbPath = path.join(thumbDir, `pv-${cacheKey}.jpg`);
          if (fs.existsSync(vThumbPath)) {
            await sendPhotoFile(vThumbPath, 'image/jpeg', 86400);
            return;
          }
          const okVidThumb = await generatePhotoVideoThumb({
            cacheKey: `pv-${cacheKey}`,
            srcPath: realPath,
            dstPath: vThumbPath,
            maxWidth: 480,
            maxHeight: 480
          });
          if (okVidThumb && fs.existsSync(vThumbPath)) {
            await sendPhotoFile(vThumbPath, 'image/jpeg', 86400);
            return;
          }
          sendJson(req, res, 404, { ok: false, error: '当前环境暂无法生成该视频封面帧' }, hasValidToken);
          return;
        }

        // 2) RAW 原片（NEF / DNG 等）：自动抽取内嵌高清 JPEG 预览并缓存
        if (item.kind === 'raw') {
          const rawThumbPath = path.join(thumbDir, `ph-${cacheKey}.jpg`);
          const rawPreviewPath = path.join(thumbDir, `raw-${cacheKey}.jpg`);
          if (isThumb && fs.existsSync(rawThumbPath)) {
            await sendPhotoFile(rawThumbPath, 'image/jpeg', 86400);
            return;
          }
          if (!isThumb && fs.existsSync(rawPreviewPath)) {
            await sendPhotoFile(rawPreviewPath, 'image/jpeg', 86400);
            return;
          }
          const jpegBuf = await extractEmbeddedJpegFromRaw(realPath);
          if (!jpegBuf || jpegBuf.length < 1024) {
            sendJson(req, res, 404, { ok: false, error: '该 RAW 底片不含内嵌 JPEG 预览，请打开原件查看' }, hasValidToken);
            return;
          }
          if (!isThumb) {
            try {
              await fs.promises.mkdir(thumbDir, { recursive: true });
              writeFileAtomic(rawPreviewPath, jpegBuf);
            } catch {}
            sendPhotoBuffer(jpegBuf, 'image/jpeg', 86400);
            return;
          }
          const okRawThumb = await ctx.galleryThumbDaemon.generateThumbFromBuffer({
            cacheKey: `ph-${cacheKey}`,
            buf: jpegBuf,
            ext: '.jpg',
            dstPath: rawThumbPath,
            maxWidth: 480,
            maxHeight: 480,
            quality: 80
          });
          if (okRawThumb && fs.existsSync(rawThumbPath)) {
            await sendPhotoFile(rawThumbPath, 'image/jpeg', 86400);
            return;
          }
          sendPhotoBuffer(jpegBuf, 'image/jpeg', 3600);
          return;
        }

        // 3) 普通照片（JPG / PNG / WEBP / GIF / HEIC 等）
        const mime = PHOTO_MIME_MAP[ext] || GALLERY_MIME_MAP[ext] || IMAGE_MIME_MAP[ext] || 'image/jpeg';
        if (!isThumb && PHOTO_BROWSER_DIRECT_EXTS.has(ext)) {
          await sendPhotoFile(realPath, mime, 600);
          return;
        }
        const thumbPath = path.join(thumbDir, `ph-${cacheKey}.jpg`);
        if (fs.existsSync(thumbPath)) {
          await sendPhotoFile(thumbPath, 'image/jpeg', 86400);
          return;
        }
        if (isThumb && item.sizeBytes <= 140 * 1024 && PHOTO_BROWSER_DIRECT_EXTS.has(ext)) {
          await sendPhotoFile(realPath, mime, 3600);
          return;
        }
        const okThumb = await ctx.galleryThumbDaemon.generateThumb({
          cacheKey: `ph-${cacheKey}`,
          srcPath: realPath,
          dstPath: thumbPath,
          maxWidth: isThumb ? 480 : 1920,
          maxHeight: isThumb ? 480 : 1920,
          quality: isThumb ? 80 : 88
        });
        if (okThumb && fs.existsSync(thumbPath)) {
          await sendPhotoFile(thumbPath, 'image/jpeg', 86400);
          return;
        }
        if (PHOTO_BROWSER_DIRECT_EXTS.has(ext)) {
          await sendPhotoFile(realPath, mime, 600);
          return;
        }
        sendJson(req, res, 415, { ok: false, error: '当前格式浏览器无法直接渲染，请点击系统打开原件' }, hasValidToken);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/photos/video') {
      try {
        const { lookup } = await ctx.ensurePhotosIndex({ refresh: false });
        const itemId = String(urlObj.searchParams.get('id') || '').trim();
        const item = itemId ? lookup.itemById.get(itemId) : null;
        if (!item || item.kind !== 'video') {
          sendJson(req, res, 404, { ok: false, error: '未找到指定照片区视频' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveGalleryRealFile(item.diskUid, item.relPath);
        const ext = String(item.ext || path.extname(realPath)).toLowerCase();
        const mime = PHOTO_MIME_MAP[ext] || GALLERY_VIDEO_MIME_MAP[ext] || 'video/mp4';
        await streamAuthorizedFileWithRange(req, res, {
          realPath,
          mime,
          cacheControl: 'private, max-age=600',
          allowNullOrigin: hasValidToken
        });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
        }
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/photos/mark') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const workKey = typeof body.workKey === 'string' ? body.workKey.trim() : '';
        if (!isPhotoAssetWorkKey(workKey) || workKey.length > 512 || /[\x00-\x1f]/.test(workKey)) {
          sendJson(req, res, 400, { ok: false, error: '非法照片 workKey 标识' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensurePhotosIndex({ refresh: false });
        if (!lookup.visibleWorkKeys.has(workKey)) {
          sendJson(req, res, 403, { ok: false, error: '当前照片目录无此资产' }, hasValidToken);
          return;
        }

        const savedView = await ctx.withDbWrite((db) => {
          const existing = db.getUserMark(workKey);
          const title = typeof body.titleSnapshot === 'string' ? body.titleSnapshot.trim().slice(0, 260) : '';
          return saveAssetPatch(db, workKey, 'photo_asset', title, body, existing);
        });

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          workKey,
          mark: savedView
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/photos/album-cover') {
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const albumId = typeof body.albumId === 'string' ? body.albumId.trim() : '';
        const assetId = typeof body.assetId === 'string' ? body.assetId.trim() : '';
        if (!albumId || albumId.length > 128 || /[\x00-\x1f]/.test(albumId)) {
          sendJson(req, res, 400, { ok: false, error: '非法相册 ID' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensurePhotosIndex({ refresh: false });
        const album = lookup.albumById.get(albumId);
        if (!album) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定相册' }, hasValidToken);
          return;
        }
        if (assetId) {
          const item = lookup.itemById.get(assetId);
          if (!item || item.albumId !== albumId) {
            sendJson(req, res, 400, { ok: false, error: '该照片不属于指定相册或不存在' }, hasValidToken);
            return;
          }
          if (item.kind === 'video') {
            sendJson(req, res, 400, { ok: false, error: '暂请选用静态照片或 RAW 作为相册封面' }, hasValidToken);
            return;
          }
        }

        const coverWorkKey = buildPhotoAlbumCoverWorkKey(albumId);
        await ctx.withDbWrite((db) => {
          if (!assetId) {
            db.clearUserMark(coverWorkKey);
          } else {
            db.upsertUserMark(coverWorkKey, {
              categoryId: 'photo_album_cover',
              titleSnapshot: String(album.displayName || album.name || '').slice(0, 260),
              starred: false,
              note: assetId
            });
          }
        });

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, {
          ok: true,
          albumId,
          coverAssetId: assetId
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/photos/open') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const action = String(body.action || 'reveal').trim().toLowerCase(); // reveal | launch | player
        const { lookup } = await ctx.ensurePhotosIndex({ refresh: false });

        let diskUid = '';
        let relPath = '';
        let targetType = 'file';
        let playerSlot = 'manga';

        if (typeof body.albumId === 'string' && body.albumId.trim()) {
          const alb = lookup.albumById.get(body.albumId.trim());
          if (!alb || !alb.relPath) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定相册目录' }, hasValidToken);
            return;
          }
          diskUid = alb.diskUid;
          relPath = alb.relPath;
          targetType = 'dir';
        } else if (typeof body.itemId === 'string' && body.itemId.trim()) {
          const item = lookup.itemById.get(body.itemId.trim());
          if (!item) {
            sendJson(req, res, 404, { ok: false, error: '未找到指定照片或视频' }, hasValidToken);
            return;
          }
          diskUid = item.diskUid;
          relPath = item.relPath;
          targetType = 'file';
          playerSlot = item.kind === 'video' ? 'video' : 'manga';
        } else {
          sendJson(req, res, 400, { ok: false, error: '缺少照片目标标识' }, hasValidToken);
          return;
        }

        const { realPath } = await ctx.resolveGalleryRealFile(diskUid, relPath);
        if (targetType === 'file' && isExecutableFile(realPath)) {
          sendJson(req, res, 403, { ok: false, error: '禁止打开可执行文件' }, hasValidToken);
          return;
        }

        let detail = null;
        if (action === 'player') {
          const playersMap = ctx.getPlayersStatus();
          const defaultLabel = playerSlot === 'video' ? 'mpv.net' : 'NeeView';
          const playerInfo = playersMap[playerSlot] || { key: playerSlot, label: defaultLabel, available: false, exePath: '' };
          if (playerInfo.hashMismatch && body.allowSystemFallbackOnMismatch !== true) {
            sendJson(req, res, 409, {
              ok: false,
              code: 'PLAYER_HASH_MISMATCH',
              error: `${playerInfo.label || defaultLabel} 程序校验值已变更，请先信任后再使用`,
              players: toPublicPlayersView(playersMap)
            }, hasValidToken);
            return;
          }
          if (ctx.launchPlayerFn) {
            detail = await ctx.launchPlayerFn({
              slot: playerSlot,
              player: playerInfo,
              targetPath: realPath,
              targetType,
              fallbackToSystem: !playerInfo.available
            });
          } else if (playerInfo.available && playerInfo.exePath) {
            detail = await launchWithExternalPlayer(playerInfo.exePath, realPath, ctx.openLogPath);
          } else {
            detail = targetType === 'dir'
              ? await openInExplorer(realPath, 'dir', ctx.openLogPath)
              : await launchFileDirectly(realPath, ctx.openLogPath);
          }
        } else if (action === 'launch') {
          detail = targetType === 'dir'
            ? await openInExplorer(realPath, 'dir', ctx.openLogPath)
            : await launchFileDirectly(realPath, ctx.openLogPath);
        } else {
          detail = await openInExplorer(realPath, targetType, ctx.openLogPath);
        }

        sendJson(req, res, 200, { ok: true, action, targetPath: realPath, detail }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    // =========================================================================
    // V2.5 文学工作台与网页小说阅读器专精接口（TXT 流式分章 / EPUB 净化 / 本地字体 / 分级无痕隔离）
    // =========================================================================

    const getMatureBooksMemoryCatalog = async (forceRefresh = false) => {
      if (!ctx.vaultSessions.isUnlocked(reqVaultToken)) throw Object.assign(new Error('分级区已上锁。'),{statusCode:403});
      const now = Date.now();
      const currentPolicy = policyKey(ctx.readConfigStrict());
      if (!forceRefresh && ctx.booksMatureCache.policy === currentPolicy && ctx.booksMatureCache.data && (now - ctx.booksMatureCache.builtAtMs) < 10000) {
        return ctx.booksMatureCache.data;
      }
      const mounts = ctx.getGalleryMountMap({ refresh: true });
      const built = await buildMatureBooksCatalog({
        config: ctx.readConfig(),
        disks: ctx.liveDisks || [],
        mounts
      });
      if (!ctx.vaultSessions.isUnlocked(reqVaultToken) || currentPolicy !== policyKey(ctx.readConfigStrict())) {
        throw Object.assign(new Error('分级访问状态已变化，请刷新。'),{statusCode:403});
      }
      ctx.booksMatureCache = { policy:currentPolicy, data:built, builtAtMs:now };
      return built;
    };

    const resolveBookByIdWithVaultCheck = async (bookId) => {
      const id = String(bookId || '').trim();
      if (!id) return { book: null, lockedMature: false };
      const { lookup } = await ctx.ensureBooksIndex({ refresh: false });
      const pubHit = lookup.bookById.get(id);
      if (pubHit) return { book: pubHit, lockedMature: false };
      if (!ctx.vaultSessions.isUnlocked(reqVaultToken)) {
        return { book:null, lockedMature:normalizeMatureVaultConfig(ctx.readConfigStrict()).enabled };
      }
      const mCat = await getMatureBooksMemoryCatalog(false);
      const matureHit = mCat.bookById.get(id);
      if (matureHit) {
        return { book: matureHit, lockedMature: false };
      }
      return { book: null, lockedMature: false };
    };

    if (req.method === 'GET' && pathname === '/api/books/index') {
      try {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        let { index, lookup } = await ctx.ensureBooksIndex({ refresh, allowDamagedMetadata: true });
        let metadataWarning = index?.metadataWarning
          ? `${index.metadataWarning} 当前已降级只读展示基础书架，请修复后刷新。`
          : '';
        if (!refresh) {
          // 常驻服务可能仍缓存着同步前的书架或上次降级态。只在请求书架时核对，不增加翻页成本。
          try {
            const store = readBookMetadataStore(ctx.portalRoot, ctx.readConfigStrict());
            if (index?.metadataWarning || store.revision !== (index.metadataRevision || '')) {
              ({ index, lookup } = await ctx.ensureBooksIndex({ refresh: true, allowDamagedMetadata: true }));
              metadataWarning = index?.metadataWarning
                ? `${index.metadataWarning} 当前已降级只读展示基础书架，请修复后刷新。`
                : '';
            }
          } catch (err) {
            if (!['BOOK_METADATA_INVALID', 'BOOK_METADATA_IO', 'BOOK_METADATA_MISSING', 'BOOK_METADATA_VERSION'].includes(err.code)) throw err;
            metadataWarning = index?.metadataWarning
              ? `${err.message} 当前已降级只读展示基础书架，请修复后刷新。`
              : `${err.message} 当前显示上次的书架。`;
          }
        }
        const rawMarks = ctx.withDbRead((db) => db.listUserMarks(), []);
        const bookMarks = {};
        for (const m of rawMarks) {
          if (!m || !isBookWorkKey(m.workKey)) continue;
          if (!lookup.visibleWorkKeys.has(m.workKey)) continue;
          const view = extractBookMarkView(m);
          if (!isEffectiveBookMark(view)) continue;
          bookMarks[m.workKey] = view;
        }

        let responseBooks = index;
        if (reqVaultUnlocked) {
          const matureCat = await getMatureBooksMemoryCatalog(refresh);
          if (matureCat.books.length > 0) {
            const shelves = Array.isArray(index.stats?.shelves) ? [...index.stats.shelves] : [];
            shelves.push({ id: 'mature', label: '分级私密', count: matureCat.books.length });
            responseBooks = {
              ...index,
              stats: {
                ...(index.stats || {}),
                matureCount: matureCat.books.length,
                shelves
              },
              books: [...index.books, ...matureCat.books]
            };
          }
        }

        sendJson(req, res, 200, {
          ok: true,
          books: responseBooks,
          ...(metadataWarning ? { metadataWarning } : {}),
          marks: bookMarks,
          vaultUnlocked: reqVaultUnlocked
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/books/fonts') {
      try {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const { fonts, metadataWarning } = await ctx.ensureBooksFonts({ refresh, allowDamagedMetadata: true });
        sendJson(req, res, 200, {
          ok: true,
          fonts,
          ...(metadataWarning ? { metadataWarning: `${metadataWarning} 当前已降级只读返回字体列表，请修复后刷新。` } : {})
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/books/font') {
      try {
        const fontId = String(urlObj.searchParams.get('id') || '').trim();
        const { fontById } = await ctx.ensureBooksFonts({ refresh: false });
        const font = fontId ? fontById.get(fontId) : null;
        if (!font) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定字体文件' }, hasValidMediaToken);
          return;
        }
        const { realPath } = await ctx.resolveBookRealFile({ entry: font, targetType: 'font', vaultUnlocked: reqVaultUnlocked });
        const ext = path.extname(realPath).toLowerCase();
        await streamAuthorizedFileWithRange(req, res, {
          realPath,
          mime: FONT_MIME_MAP[ext] || 'font/ttf',
          cacheControl: 'private, max-age=86400',
          allowNullOrigin: hasValidMediaToken
        });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidMediaToken);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/books/toc') {
      try {
        const bookId = String(urlObj.searchParams.get('id') || '').trim();
        const encoding = String(urlObj.searchParams.get('encoding') || 'auto').trim().toLowerCase();
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密文学已锁定，请先解锁' }, hasValidToken);
          return;
        }
        if (!book) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定书籍' }, hasValidToken);
          return;
        }
        if (!book.readable || book.isArchiveProtected) {
          sendJson(req, res, 400, { ok: false, error: '该文件为归档或非网页直读格式，请定位原文件查看' }, hasValidToken);
          return;
        }

        const { realPath, isMature } = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
        const litCfg = getLiteratureConfig(ctx.readConfigStrict());

        if (book.format === 'epub') {
          const pkg = await parseEpubPackage(realPath, { maxAssetBytes: litCfg.epubMaxAssetBytes });
          sendJson(req, res, 200, {
            ok: true,
            bookId: book.id,
            format: 'epub',
            encoding: 'utf-8',
            title: book.title || pkg.metadata.title,
            author: book.author || pkg.metadata.creator,
            description: book.description || pkg.metadata.description,
            hasCover: Boolean(pkg.coverEntry || book.hasCover),
            chapterCount: pkg.chapters.length,
            chapters: pkg.chapters,
            navTree: pkg.navTree,
            isMature
          }, hasValidToken);
          return;
        }

        const toc = await getOrBuildTxtToc({
          portalRoot: ctx.portalRoot,
          book,
          realPath,
          encoding: VALID_BOOK_ENCODINGS.has(encoding) ? encoding : 'auto',
          isMature
        });
        sendJson(req, res, 200, {
          ok: true,
          bookId: book.id,
          format: 'txt',
          encoding: toc.encoding,
          detectedEncoding: toc.detectedEncoding,
          totalBytes: toc.totalBytes,
          autoSegmented: Boolean(toc.autoSegmented),
          chapterCount: toc.chapters.length,
          chapters: toc.chapters.map((c) => ({ index: c.index, title: c.title, level: c.level })),
          isMature
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, {
          ok: false,
          error: err.message,
          ...(err?.locked ? { locked: true } : {})
        }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/books/chapter') {
      try {
        const bookId = String(urlObj.searchParams.get('id') || '').trim();
        const chNum = Number(urlObj.searchParams.get('chapter') ?? 0);
        const chunkIdx = Number(urlObj.searchParams.get('chunk') ?? 0);
        const encoding = String(urlObj.searchParams.get('encoding') || 'auto').trim().toLowerCase();
        if (!Number.isInteger(chNum) || chNum < 0) {
          sendJson(req, res, 400, { ok: false, error: '非法章节序号参数' }, hasValidToken);
          return;
        }

        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密文学已锁定，请先解锁' }, hasValidToken);
          return;
        }
        if (!book) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定书籍' }, hasValidToken);
          return;
        }
        if (!book.readable || book.isArchiveProtected) {
          sendJson(req, res, 400, { ok: false, error: '该文件不支持在线章节读取' }, hasValidToken);
          return;
        }

        const { realPath, isMature } = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
        const litCfg = getLiteratureConfig(ctx.readConfigStrict());

        if (book.format === 'epub') {
          const chRes = await readEpubChapterContent({
            epubPath: realPath,
            bookId: book.id,
            chapterIndex: chNum,
            maxAssetBytes: litCfg.epubMaxAssetBytes
          });
          sendJson(req, res, 200, { ok: true, ...chRes, isMature }, hasValidToken);
          return;
        }

        const toc = await getOrBuildTxtToc({
          portalRoot: ctx.portalRoot,
          book,
          realPath,
          encoding: VALID_BOOK_ENCODINGS.has(encoding) ? encoding : 'auto',
          isMature
        });
        const chRes = await readTxtChapterContent({
          realPath,
          toc,
          chapterIndex: chNum,
          chunkIndex: Number.isInteger(chunkIdx) && chunkIdx >= 0 ? chunkIdx : 0
        });
        sendJson(req, res, 200, { ok: true, bookId: book.id, ...chRes, isMature }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, {
          ok: false,
          error: err.message,
          ...(err?.locked ? { locked: true } : {})
        }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/books/search') {
      try {
        const bookId = String(urlObj.searchParams.get('id') || '').trim();
        const q = String(urlObj.searchParams.get('q') || '').trim();
        const encoding = String(urlObj.searchParams.get('encoding') || 'auto').trim().toLowerCase();
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密文学已锁定，请先解锁' }, hasValidToken);
          return;
        }
        if (!book) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定书籍' }, hasValidToken);
          return;
        }
        if (!book.readable || book.isArchiveProtected) {
          sendJson(req, res, 400, { ok: false, error: '该文件不支持全文搜词' }, hasValidToken);
          return;
        }

        const { realPath, isMature } = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
        const litCfg = getLiteratureConfig(ctx.readConfigStrict());
        const reqLimit = Number(urlObj.searchParams.get('limit') || 0);
        const maxMatches = reqLimit > 0 ? Math.min(litCfg.maxSearchMatches, reqLimit) : litCfg.maxSearchMatches;

        if (book.format === 'epub') {
          const searchRes = await searchEpubBook({
            epubPath: realPath,
            bookId: book.id,
            query: q,
            maxMatches,
            maxAssetBytes: litCfg.epubMaxAssetBytes
          });
          sendJson(req, res, 200, { ok: true, bookId: book.id, ...searchRes }, hasValidToken);
          return;
        }

        const toc = await getOrBuildTxtToc({
          portalRoot: ctx.portalRoot,
          book,
          realPath,
          encoding: VALID_BOOK_ENCODINGS.has(encoding) ? encoding : 'auto',
          isMature
        });
        const searchRes = await searchTxtBookStream({
          realPath,
          toc,
          query: q,
          maxMatches
        });
        sendJson(req, res, 200, { ok: true, bookId: book.id, ...searchRes }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, {
          ok: false,
          error: err.message,
          ...(err?.locked ? { locked: true } : {})
        }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/books/cover') {
      try {
        const bookId = String(urlObj.searchParams.get('id') || '').trim();
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密文学已锁定，请先解锁' }, hasValidMediaToken);
          return;
        }
        if (!book || !book.hasCover) {
          sendJson(req, res, 404, { ok: false, error: '该书籍暂无封面' }, hasValidMediaToken);
          return;
        }

        if (book.isMature) {
          if (book.format !== 'epub') {
            sendJson(req, res, 404, { ok: false, error: '分级书籍暂无内置封面' }, hasValidMediaToken);
            return;
          }
          const { realPath } = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
          const memCov = await extractEpubCoverBuffer(realPath);
          if (!memCov || !memCov.buffer) {
            sendJson(req, res, 404, { ok: false, error: '未能提取分级书籍封面' }, hasValidMediaToken);
            return;
          }
          setMediaCorsHeaders(req, res, hasValidMediaToken);
          res.writeHead(200, {
            'Content-Type': memCov.mime || 'image/jpeg',
            'Content-Length': memCov.buffer.length,
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') { res.end(); return; }
          res.end(memCov.buffer);
          return;
        }

        let realPath = '';
        if (book.format === 'epub') {
          try {
            const resolved = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
            realPath = resolved.realPath || '';
          } catch {
            realPath = '';
          }
        }

        const cached = await resolveBookCoverCacheFile({
          portalRoot: ctx.portalRoot,
          book,
          realBookPath: realPath,
          config: ctx.config
        });
        if (!cached || !cached.filePath || !fs.existsSync(cached.filePath)) {
          sendJson(req, res, 404, { ok: false, error: '未能提取有效书籍封面' }, hasValidMediaToken);
          return;
        }
        const coverStorageDir = resolveBookMetaStoragePaths(ctx.portalRoot, ctx.config).coversDir;
        const coverDir = normalizeLocalWinPath(await fs.promises.realpath(coverStorageDir));
        const realCoverPath = normalizeLocalWinPath(await fs.promises.realpath(cached.filePath));
        if (!coverDir || !realCoverPath || !isPathWithinRoot(realCoverPath, coverDir)) {
          sendJson(req, res, 403, { ok: false, error: '封面缓存路径越界，拒绝访问' }, hasValidMediaToken);
          return;
        }
        const st = await fs.promises.stat(realCoverPath);
        setMediaCorsHeaders(req, res, hasValidMediaToken);
        res.writeHead(200, {
          'Content-Type': cached.mime || 'image/jpeg',
          'Content-Length': st.size,
          'Cache-Control': 'private, max-age=86400',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        });
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileStreamSafely(req, res, fs.createReadStream(realCoverPath));
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, {
            ok: false,
            error: err.message,
            ...(err?.locked ? { locked: true } : {})
          }, hasValidMediaToken);
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/books/epub/asset') {
      try {
        const bookId = String(urlObj.searchParams.get('id') || '').trim();
        const rawEntry = String(urlObj.searchParams.get('entry') || '').trim();
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密文学已锁定，请先解锁' }, hasValidMediaToken);
          return;
        }
        if (!book || book.format !== 'epub') {
          sendJson(req, res, 404, { ok: false, error: '未找到指定 EPUB 书籍' }, hasValidMediaToken);
          return;
        }

        const allowedAssetExts = new Set(Object.keys(EPUB_ASSET_MIME_MAP));
        const safeEntry = sanitizeZipEntryName(rawEntry, { allowedExts: allowedAssetExts });
        if (!safeEntry) {
          sendJson(req, res, 403, { ok: false, error: '非法的 EPUB 资源路径或类型（禁止直出 HTML/脚本）' }, hasValidMediaToken);
          return;
        }

        const { realPath, isMature } = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
        const litCfg = getLiteratureConfig(ctx.readConfigStrict());
        const resBuf = await readZipEntryBuffer(realPath, safeEntry.name, {
          maxUncompressedBytes: litCfg.epubMaxAssetBytes,
          allowedExts: allowedAssetExts,
          caseInsensitive: true
        });

        let payloadBuf = resBuf.buffer;
        const mime = EPUB_ASSET_MIME_MAP[resBuf.entry.ext] || 'application/octet-stream';
        const extraHeaders = {};

        if (resBuf.entry.ext === '.css') {
          const safeCss = sanitizeEpubCss(payloadBuf.toString('utf8'), { bookId: book.id, entryPath: resBuf.entry.name });
          payloadBuf = Buffer.from(safeCss, 'utf8');
        } else if (resBuf.entry.ext === '.svg') {
          const safeSvg = sanitizeEpubSvgAsset(payloadBuf.toString('utf8'));
          payloadBuf = Buffer.from(safeSvg, 'utf8');
          extraHeaders['Content-Security-Policy'] = 'sandbox';
        }

        setMediaCorsHeaders(req, res, hasValidMediaToken);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': payloadBuf.length,
          'Cache-Control': isMature ? 'private, no-store' : 'private, max-age=3600',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff',
          ...extraHeaders
        });
        if (req.method === 'HEAD') { res.end(); return; }
        res.end(payloadBuf);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, {
            ok: false,
            error: err.message,
            ...(err?.locked ? { locked: true } : {})
          }, hasValidMediaToken);
        }
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/books/mark') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : '';
        let workKey = typeof body.workKey === 'string' ? body.workKey.trim() : '';

        // 严格分级隔离：禁止对任何分级文学（无论解锁与否）保存任何数据库记录
        let resolvedBook = null;
        if (bookId) {
          const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
          if (lockedMature || (book && book.isMature)) {
            sendJson(req, res, 403, {
              ok: false,
              locked: lockedMature,
              error: '分级私密文学严格无痕隔离，禁止保存阅读记录与书签'
            }, hasValidToken);
            return;
          }
          resolvedBook = book;
          if (book && !workKey) workKey = book.workKey;
        }

        if (!isBookWorkKey(workKey) || workKey.length > 512 || /[\x00-\x1f]/.test(workKey)) {
          sendJson(req, res, 400, { ok: false, error: '非法书籍 workKey 标识' }, hasValidToken);
          return;
        }

        const curCfg = ctx.readConfigStrict();
        const { index: booksIdx, lookup } = await ctx.ensureBooksIndex({ refresh: false, allowDamagedMetadata: true });
        const targetBook = (resolvedBook && resolvedBook.workKey === workKey)
          ? resolvedBook
          : (booksIdx?.books || []).find((b) => b && b.workKey === workKey);
        const blockedBookPath = workbenchPathFilter(curCfg);
        if (targetBook) {
          if (
            targetBook.isMature ||
            blockedBookPath(targetBook.diskUid, targetBook.relPath) ||
            isMatureVaultRelPath(targetBook.diskUid, targetBook.relPath, curCfg)
          ) {
            sendJson(req, res, 403, { ok: false, error: '分级私密文学严格无痕隔离，禁止写库' }, hasValidToken);
            return;
          }
        } else {
          const relKeyPart = workKey.slice('book::'.length);
          if (isMatureVaultRelPath('', relKeyPart, curCfg) || isMatureVaultPath(relKeyPart, curCfg, ctx.liveDisks)) {
            sendJson(req, res, 403, { ok: false, error: '分级私密文学严格无痕隔离，禁止写库' }, hasValidToken);
            return;
          }
        }

        if (!lookup.visibleWorkKeys.has(workKey)) {
          sendJson(req, res, 403, { ok: false, error: '目标书籍不在公开文学索引中，禁止写库' }, hasValidToken);
          return;
        }

        const savedView = await ctx.withDbWrite((db) => {
          const existing = db.getUserMark(workKey);
          const patch = { categoryId: 'literature_book' };
          if (typeof body.titleSnapshot === 'string' && body.titleSnapshot.trim()) {
            patch.titleSnapshot = body.titleSnapshot.trim().slice(0, 260);
          }
          if (body.status !== undefined) {
            const status = String(body.status).toLowerCase();
            if (VALID_MARK_STATUSES.has(status)) patch.status = status;
          }
          if (body.starred !== undefined) patch.starred = Boolean(body.starred);
          if (body.rating !== undefined) {
            const n = Number(body.rating);
            patch.rating = Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n) : null;
          }
          if (body.note !== undefined) patch.note = String(body.note ?? '').slice(0, 4000);
          const incoming = body.lastPosition && typeof body.lastPosition === 'object' && !Array.isArray(body.lastPosition)
            ? body.lastPosition : null;
          if (incoming || body.tags !== undefined || body.bookmarks !== undefined) {
            // 从原记录合并，避免用界面投影重建未提交的书签、标签和编码偏好。
            const pos = { ...existing?.lastPosition };
            if (incoming) {
              for (const [k, value] of Object.entries(incoming)) {
                if (!['tags', 'galleryTags', 'bookmarks', '__proto__'].includes(k)) pos[k] = value;
              }
              if (!hasValidBookChapterTotal(pos)) delete pos.totalChapters;
            }
            if (body.tags !== undefined) {
              const tags = normalizeGalleryTags(body.tags);
              delete pos.galleryTags;
              if (tags.length) pos.tags = tags;
              else delete pos.tags;
            }
            if (body.bookmarks !== undefined) {
              const bookmarks = normalizeBookmarksList(body.bookmarks);
              if (bookmarks.length) pos.bookmarks = bookmarks;
              else delete pos.bookmarks;
            }
            patch.lastPosition = Object.keys(pos).length ? pos : null;
          }
          if (body.lastTargetRel !== undefined) {
            patch.lastTargetRel = body.lastTargetRel ? String(body.lastTargetRel).slice(0, 120) : null;
          } else if (incoming && Number.isInteger(Number(incoming.chapterIndex))) {
            patch.lastTargetRel = String(incoming.chapterIndex);
          }
          if (body.lastTargetLabel !== undefined) {
            patch.lastTargetLabel = body.lastTargetLabel ? String(body.lastTargetLabel).slice(0, 200) : null;
          } else if (incoming?.chapterTitle) {
            patch.lastTargetLabel = String(incoming.chapterTitle).slice(0, 200);
          }
          if (body.touchOpen) {
            patch.openCount = (existing?.openCount || 0) + 1;
            patch.lastOpenedAtMs = Date.now();
          }
          const view = extractBookMarkView(db.upsertUserMark(workKey, patch));
          return isEffectiveBookMark(view) ? view : null;
        });

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, { ok: true, workKey, mark: savedView }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/books/open') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const action = String(body.action || 'reveal').trim().toLowerCase(); // reveal | launch
        const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : '';
        if (!bookId) {
          sendJson(req, res, 400, { ok: false, error: '缺少书籍标识 bookId' }, hasValidToken);
          return;
        }
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature) {
          sendJson(req, res, 403, { ok: false, locked: true, error: '分级私密文学已锁定，请先解锁' }, hasValidToken);
          return;
        }
        if (!book) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定书籍' }, hasValidToken);
          return;
        }
        const { realPath } = await ctx.resolveBookRealFile({ entry: book, targetType: 'book', vaultUnlocked: reqVaultUnlocked });
        if (isExecutableFile(realPath)) {
          sendJson(req, res, 403, { ok: false, error: '禁止通过门户直接执行可执行文件' }, hasValidToken);
          return;
        }
        const detail = action === 'launch'
          ? await launchFileDirectly(realPath, ctx.openLogPath)
          : await openInExplorer(realPath, 'file', ctx.openLogPath);

        sendJson(req, res, 200, { ok: true, action, targetPath: realPath, detail }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, {
          ok: false,
          error: err.message,
          ...(err?.locked ? { locked: true } : {})
        }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/books/metadata') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : '';
        if (!bookId) {
          sendJson(req, res, 400, { ok: false, error: '缺少书籍标识 bookId' }, hasValidToken);
          return;
        }
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature || (book && book.isMature)) {
          sendJson(req, res, 403, {
            ok: false,
            locked: lockedMature,
            error: '分级私密文学严格无痕隔离，禁止写入外部元数据'
          }, hasValidToken);
          return;
        }
        if (!book || !book.workKey) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定书籍' }, hasValidToken);
          return;
        }
        const reset = Boolean(body.reset);
        const patch = { manualLocked: true };
        if (Object.prototype.hasOwnProperty.call(body, 'description')) patch.description = String(body.description || '');
        if (Object.prototype.hasOwnProperty.call(body, 'genres')) {
          const rawG = Array.isArray(body.genres)
            ? body.genres
            : String(body.genres || '').split(/[,，、;\s/]+/).filter(Boolean);
          patch.genres = normalizeBookGenres(rawG);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'author')) patch.author = String(body.author || '');
        if (Object.prototype.hasOwnProperty.call(body, 'title')) patch.title = String(body.title || '');

        writeBookMetadataEntry(ctx.portalRoot, book.workKey, patch, { reset, config: ctx.config });
        const { lookup } = await ctx.ensureBooksIndex({ refresh: true });
        const updatedBook = lookup.bookById.get(book.id) || null;
        sendJson(req, res, 200, { ok: true, book: updatedBook }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, {
          ok: false,
          error: err.message
        }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/books/cover/upload') {
      try {
        const body = await readJsonBody(req, 12 * 1024 * 1024);
        const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : '';
        if (!bookId) {
          sendJson(req, res, 400, { ok: false, error: '缺少书籍标识 bookId' }, hasValidToken);
          return;
        }
        const { book, lockedMature } = await resolveBookByIdWithVaultCheck(bookId);
        if (lockedMature || (book && book.isMature)) {
          sendJson(req, res, 403, {
            ok: false,
            locked: lockedMature,
            error: '分级私密文学严格无痕隔离，禁止写入外部封面缓存'
          }, hasValidToken);
          return;
        }
        if (!book || !book.workKey) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定书籍' }, hasValidToken);
          return;
        }

        let imgBuf = null;
        let coverSource = 'manual';
        let coverUrlSaved = '';

        if (typeof body.dataUrl === 'string' && body.dataUrl.trim()) {
          const m = body.dataUrl.trim().match(/^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/);
          if (!m) {
            sendJson(req, res, 400, { ok: false, error: '无效的图片数据格式' }, hasValidToken);
            return;
          }
          imgBuf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
        } else if (typeof body.imageUrl === 'string' && body.imageUrl.trim()) {
          const targetUrl = body.imageUrl.trim();
          imgBuf = await fetchSafeRemoteImageBuffer(targetUrl, MAX_BOOK_COVER_UPLOAD_BYTES);
          coverSource = 'manual-url';
          coverUrlSaved = targetUrl.slice(0, 600);
        } else {
          sendJson(req, res, 400, { ok: false, error: '请提供本地图片数据或有效的图片链接' }, hasValidToken);
          return;
        }

        let saved;
        writeBookMetadataEntry(ctx.portalRoot, book.workKey, () => {
          saved = saveBookCoverToCache(ctx.portalRoot, imgBuf, ctx.config);
          return {
            coverHash: saved.hash,
            coverExt: saved.ext,
            coverSource,
            ...(coverUrlSaved ? { coverUrl: coverUrlSaved } : {}),
            manualLocked: true
          };
        }, { config: ctx.config });
        const { lookup } = await ctx.ensureBooksIndex({ refresh: true });
        const updatedBook = lookup.bookById.get(book.id) || null;
        sendJson(req, res, 200, {
          ok: true,
          coverHash: saved.hash,
          coverExt: saved.ext,
          book: updatedBook
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, {
          ok: false,
          error: err.message
        }, hasValidToken);
      }
      return;
    }

    // =========================================================================
    // 影视工作台专精接口（双画幅高清封面墙 / 按需分集展开 / 206 流式预览 /
    // 离线缓存封面 / mpv.net 播放联动 / 网页换封与 ffmpeg 抽帧 / SQLite 追番进度）
    // =========================================================================

    const readImageHeadMagic = async (filePath) => {
      let fh = null;
      try {
        fh = await fs.promises.open(filePath, 'r');
        const head = Buffer.alloc(16);
        const { bytesRead } = await fh.read(head, 0, 16, 0);
        if (bytesRead < 12) return null;
        return detectVideoCoverFormat(head.subarray(0, bytesRead));
      } catch {
        return null;
      } finally {
        if (fh) {
          try { await fh.close(); } catch {}
        }
      }
    };

    const VIDEO_OPEN_COMPANION_SUFFIX_RE = /\.(danmaku|弹幕|zh|zh-cn|zh-tw|zh-hans|zh-hant|chs|cht|sc|tc|cn|jp|ja|en|eng|chs&jpn|cht&jpn|jpn&chs|jpn&cht|scjp|tcjp|jpsc|jptc|chsjp|chtjp|简日|繁日|简体|繁体|双语|default|forced|sdh)$/i;

    const discoverVideoCompanionFiles = (realVideoPath, privacyCfg) => {
      const danmaku = [];
      const subtitles = [];
      if (!realVideoPath) return { danmaku, subtitles };
      const parentDir = path.dirname(realVideoPath);
      const baseName = path.basename(realVideoPath);
      const ext = path.extname(baseName);
      const targetStem = (ext ? baseName.slice(0, -ext.length) : baseName).toLowerCase();
      if (!targetStem) return { danmaku, subtitles };
      let dirents;
      try {
        dirents = fs.readdirSync(parentDir, { withFileTypes: true });
      } catch {
        return { danmaku, subtitles };
      }
      dirents.sort((a, b) => winNaturalCompare(a.name, b.name));
      for (const ent of dirents) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        const candExt = path.extname(ent.name).toLowerCase();
        const isDanmaku = VIDEO_DANMAKU_EXTS.has(candExt);
        const isSub = VIDEO_SUBTITLE_EXTS.has(candExt);
        if (!isDanmaku && !isSub) continue;
        const full = path.win32.join(parentDir, ent.name);
        if (isPrivacyPath(full, privacyCfg)) continue;
        const rawStem = ent.name.slice(0, -candExt.length).toLowerCase();
        const strippedStem = rawStem.replace(VIDEO_OPEN_COMPANION_SUFFIX_RE, '');
        if (rawStem !== targetStem && strippedStem !== targetStem) continue;
        if (isDanmaku) {
          danmaku.push({ name: ent.name, ext: candExt });
        } else {
          const langMatch = rawStem.match(VIDEO_OPEN_COMPANION_SUFFIX_RE);
          subtitles.push({
            name: ent.name,
            ext: candExt,
            ...(langMatch ? { lang: langMatch[1].toLowerCase() } : {})
          });
        }
      }
      return { danmaku, subtitles };
    };

    const getVerifiedMountsForVideoWork = (work, curCfg) => {
      let mounts = ctx.getGalleryMountMap({ refresh: false });
      if (mounts instanceof Map && !mounts.has(work.diskUid)) {
        mounts = ctx.getGalleryMountMap({ refresh: true });
      }
      if (mounts instanceof Map && !mounts.has(work.diskUid)) {
        return { online: false, mounts: new Map() };
      }
      const absWork = resolveGalleryDiskPath(work.diskUid, work.relPath, curCfg, mounts);
      if (!absWork) {
        return { online: false, mounts: new Map() };
      }
      try {
        ctx.verifyCurrent(absWork, { diskUid: work.diskUid });
      } catch {
        return { online: false, mounts: new Map() };
      }
      return { online: true, mounts };
    };

    const resolveTargetVideoRelPath = async (work, { episodeId = '', episodeRelPath = '', curCfg }) => {
      const epIdClean = String(episodeId || '').trim();
      const epRelClean = String(episodeRelPath || '').trim();
      if (epIdClean && /^vep-[a-f0-9]{16}$/i.test(epIdClean)) {
        const { online, mounts } = getVerifiedMountsForVideoWork(work, curCfg);
        if (!online) {
          throw Object.assign(new Error('目标硬盘当前离线，请连接对应硬盘后再操作'), { statusCode: 409 });
        }
        const detail = await inspectVideoWorkDetail(work, { config: curCfg, mounts });
        if (detail.offline) {
          throw Object.assign(new Error('目标硬盘当前离线，请连接对应硬盘后再操作'), { statusCode: 409 });
        }
        const allEps = [...(detail.mainEpisodes || []), ...(detail.extras || [])];
        const hit = allEps.find((e) => e && e.id === epIdClean);
        if (!hit || !hit.relPath) {
          throw Object.assign(new Error('未在该影视作品中找到指定分集'), { statusCode: 404 });
        }
        return hit.relPath;
      }
      if (epRelClean) {
        if (!isRelPathWithinWork(epRelClean, work.relPath)) {
          throw Object.assign(new Error('目标分集路径超出指定影视作品目录范围，拒绝访问'), { statusCode: 403 });
        }
        return epRelClean;
      }
      return work.primaryVideoRelPath || '';
    };

    if (req.method === 'GET' && pathname === '/api/videos/index') {
      try {
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const full = urlObj.searchParams.get('full') === '1' || urlObj.searchParams.get('full') === 'true';
        const { index, lookup, metadataWarning } = await ctx.ensureVideosIndex({
          refresh,
          full,
          allowDamagedMetadata: true
        });
        const rawMarks = ctx.withDbRead((db) => db.listUserMarks(), []);
        const videoMarks = {};
        const customTagSet = new Set();
        for (const m of rawMarks) {
          if (!m || !isVideoWorkKey(m.workKey)) continue;
          if (!lookup.visibleWorkKeys.has(m.workKey)) continue;
          const view = extractVideoMarkView(m);
          if (!isEffectiveVideoMark(view)) continue;
          videoMarks[m.workKey] = view;
          for (const tag of view.tags || []) {
            customTagSet.add(tag);
          }
        }
        const ffmpegAvailable = Boolean(resolveVideoFfmpegExe({
          portalRoot: ctx.portalRoot,
          primaryPortalDir: ctx.primaryPortalDir || ''
        }));
        sendJson(req, res, 200, {
          ok: true,
          index,
          marks: videoMarks,
          customTags: Array.from(customTagSet).sort(winNaturalCompare),
          ffmpegAvailable,
          ...(metadataWarning ? { metadataWarning: `${metadataWarning} 当前显示上次缓存的影视元数据。` } : {})
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/videos/detail') {
      try {
        const workId = String(urlObj.searchParams.get('id') || '').trim();
        const workKeyParam = String(urlObj.searchParams.get('workKey') || '').trim();
        if (!workId && !workKeyParam) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 id' }, hasValidToken);
          return;
        }
        const { index, lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = workId
          ? lookup.workById.get(workId)
          : (isVideoWorkKey(workKeyParam) ? lookup.workByKey.get(workKeyParam) : null);
        if (!work) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        const { online, mounts } = getVerifiedMountsForVideoWork(work, curCfg);
        const detailResult = await getVideoWorkDetail(work, {
          config: curCfg,
          mounts: online ? mounts : new Map(),
          portalRoot: ctx.portalRoot,
          allWorks: index?.works || null,
          relatedLimit: 6
        });
        const { work: mergedWork, ...detail } = detailResult;
        const mark = ctx.withDbRead((db) => {
          const raw = db.getUserMark(work.workKey);
          if (!raw) return null;
          const view = extractVideoMarkView(raw);
          return isEffectiveVideoMark(view) ? view : null;
        }, null);
        sendJson(req, res, 200, {
          ok: true,
          work: mergedWork,
          detail,
          mark
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/videos/cover') {
      try {
        const workId = String(urlObj.searchParams.get('id') || '').trim();
        const workKeyParam = String(urlObj.searchParams.get('workKey') || '').trim();
        const rawKind = String(urlObj.searchParams.get('kind') || 'poster').trim().toLowerCase();
        const kind = rawKind === 'fanart' ? 'fanart' : 'poster';
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = workId
          ? lookup.workById.get(workId)
          : (isVideoWorkKey(workKeyParam) ? lookup.workByKey.get(workKeyParam) : null);
        if (!work) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidMediaToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();

        // 1) 优先读取门户本地受管封面缓存（离线盘不阻断，拔盘后海报墙与封面墙依然完整亮图）
        let cachedHash = kind === 'fanart' ? work.fanartHash : work.coverHash;
        let cachedExt = kind === 'fanart' ? work.fanartExt : work.coverExt;
        // 主索引防膨胀或尚未刷新时，fanart 按需补查外置 video-metadata.json 中的 fanartHash / fanartExt
        if (kind === 'fanart' && (!cachedHash || !cachedExt) && work.workKey) {
          try {
            const metaStore = readVideoMetadataStore(ctx.portalRoot, curCfg);
            const metaEntry = metaStore?.entries?.[work.workKey];
            if (metaEntry && !metaEntry.deleted && metaEntry.fanartHash && metaEntry.fanartExt) {
              cachedHash = metaEntry.fanartHash;
              cachedExt = metaEntry.fanartExt;
            }
          } catch {
            // 外置元数据缺失或损坏时静默降级至后续盘内回落逻辑
          }
        }
        if (cachedHash && cachedExt) {
          const cleanHash = String(cachedHash).trim().toLowerCase();
          const cleanExt = String(cachedExt).trim().toLowerCase();
          if (!/^[a-f0-9]{12,40}$/.test(cleanHash) || !/^\.(jpg|jpeg|png|webp)$/.test(cleanExt)) {
            sendJson(req, res, 403, { ok: false, error: '影视封面缓存标识非法，拒绝访问' }, hasValidMediaToken);
            return;
          }
          const coverStorageDir = resolveVideoMetaStoragePaths(ctx.portalRoot, curCfg).coversDir;
          if (coverStorageDir) {
            const coverDirSt = await fs.promises.lstat(coverStorageDir).catch((e) => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
            if (coverDirSt) {
              if (coverDirSt.isSymbolicLink() || !coverDirSt.isDirectory()) {
                sendJson(req, res, 403, { ok: false, error: '影视封面缓存目录异常，拒绝访问' }, hasValidMediaToken);
                return;
              }
              const candCoverPath = path.resolve(coverStorageDir, `${cleanHash}${cleanExt}`);
              const candCoverSt = await fs.promises.lstat(candCoverPath).catch((e) => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
              if (candCoverSt && (candCoverSt.isSymbolicLink() || !candCoverSt.isFile())) {
                sendJson(req, res, 403, { ok: false, error: '影视封面缓存为符号链接或非常规文件，拒绝访问' }, hasValidMediaToken);
                return;
              }
            }
          }
          const cached = resolveSafeVideoCoverFile(ctx.portalRoot, cleanHash, cleanExt, curCfg);
          if (cached && cached.filePath) {
            const realCoverDir = normalizeLocalWinPath(await fs.promises.realpath(coverStorageDir));
            const realCoverPath = normalizeLocalWinPath(await fs.promises.realpath(cached.filePath));
            if (!realCoverDir || !realCoverPath || !isPathWithinRoot(realCoverPath, realCoverDir)) {
              sendJson(req, res, 403, { ok: false, error: '影视封面缓存路径越界，拒绝访问' }, hasValidMediaToken);
              return;
            }
            const headMagic = await readImageHeadMagic(realCoverPath);
            if (!headMagic) {
              sendJson(req, res, 403, { ok: false, error: '影视封面缓存格式校验未通过' }, hasValidMediaToken);
              return;
            }
            const etag = `"vc-${kind}-${cleanHash}-${cached.sizeBytes}-${cached.mtimeMs}"`;
            const cacheHeaders = {
              'ETag': etag,
              'Cache-Control': 'private, max-age=86400',
              'Cross-Origin-Resource-Policy': 'same-origin',
              'X-Content-Type-Options': 'nosniff'
            };
            setMediaCorsHeaders(req, res, hasValidMediaToken);
            if (String(req.headers['if-none-match'] || '').trim() === etag) {
              res.writeHead(304, cacheHeaders);
              res.end();
              return;
            }
            res.writeHead(200, {
              ...cacheHeaders,
              'Content-Type': headMagic.mime || cached.mime || 'image/jpeg',
              'Content-Length': cached.sizeBytes
            });
            if (req.method === 'HEAD') { res.end(); return; }
            pipeFileStreamSafely(req, res, fs.createReadStream(realCoverPath));
            return;
          }
        }

        // 2) 本地缓存缺失时回落盘内现成海报/背景图（严格执行五重安全门禁 + 魔数校验）
        const fallbackRel = kind === 'fanart' ? work.localFanartRelPath : work.localPosterRelPath;
        if (!fallbackRel) {
          sendJson(req, res, 404, { ok: false, error: '该影视作品暂无可用封面' }, hasValidMediaToken);
          return;
        }
        let resolved;
        try {
          resolved = await ctx.resolveVideoRealFile({
            work,
            targetRelPath: fallbackRel,
            allowDir: false,
            requireWithinWork: true
          });
        } catch (err) {
          if (err?.statusCode === 409) {
            sendJson(req, res, 404, { ok: false, error: '该影视作品无本地缓存封面且硬盘离线' }, hasValidMediaToken);
            return;
          }
          throw err;
        }
        const ext = path.extname(resolved.realPath).toLowerCase();
        if (!VIDEO_COVER_IMAGE_EXTS.has(ext) || resolved.stat.size <= 0 || resolved.stat.size > MAX_VIDEO_COVER_UPLOAD_BYTES) {
          sendJson(req, res, 403, { ok: false, error: '盘内封面文件格式或尺寸不符合安全规范' }, hasValidMediaToken);
          return;
        }
        const headMagic = await readImageHeadMagic(resolved.realPath);
        if (!headMagic) {
          sendJson(req, res, 403, { ok: false, error: '盘内封面文件魔数校验未通过' }, hasValidMediaToken);
          return;
        }
        const mtimeMs = Math.round(resolved.stat.mtimeMs || 0);
        const etag = `"vl-${kind}-${work.id}-${resolved.stat.size}-${mtimeMs}"`;
        const cacheHeaders = {
          'ETag': etag,
          'Cache-Control': 'private, max-age=86400',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        };
        setMediaCorsHeaders(req, res, hasValidMediaToken);
        if (String(req.headers['if-none-match'] || '').trim() === etag) {
          res.writeHead(304, cacheHeaders);
          res.end();
          return;
        }
        res.writeHead(200, {
          ...cacheHeaders,
          'Content-Type': headMagic.mime || VIDEO_COVER_MIME_MAP[ext] || 'image/jpeg',
          'Content-Length': resolved.stat.size
        });
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileStreamSafely(req, res, fs.createReadStream(resolved.realPath));
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidMediaToken);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/videos/avatar') {
      try {
        const rawHash = urlObj.searchParams.get('hash');
        const rawExt = urlObj.searchParams.get('ext');
        const rawFile = urlObj.searchParams.get('file');
        const hasUnsafeToken = (v) => /[\x00-\x1f/\\:]|\.\./.test(String(v));
        let avatarHash = '';
        let avatarExt = '';

        if (rawHash !== null || rawExt !== null) {
          const hRaw = String(rawHash ?? '').trim();
          const eRaw = String(rawExt ?? '').trim();
          if (!hRaw || !eRaw || hasUnsafeToken(hRaw) || hasUnsafeToken(eRaw)) {
            sendJson(req, res, 400, { ok: false, error: '头像参数格式非法' }, hasValidMediaToken);
            return;
          }
          const hLow = hRaw.toLowerCase();
          const eLow = eRaw.toLowerCase();
          if (!/^[a-f0-9]{12,40}$/.test(hLow) || !/^\.?(jpg|jpeg|png|webp)$/.test(eLow)) {
            sendJson(req, res, 400, { ok: false, error: '头像参数格式非法' }, hasValidMediaToken);
            return;
          }
          avatarHash = hLow;
          avatarExt = eLow.startsWith('.') ? eLow : `.${eLow}`;
          if (rawFile !== null) {
            const fRaw = String(rawFile).trim();
            if (!fRaw || hasUnsafeToken(fRaw) || fRaw.toLowerCase() !== `${avatarHash}${avatarExt}`) {
              sendJson(req, res, 400, { ok: false, error: '头像参数冲突或格式非法' }, hasValidMediaToken);
              return;
            }
          }
        } else if (rawFile !== null) {
          const fRaw = String(rawFile).trim();
          if (!fRaw || hasUnsafeToken(fRaw)) {
            sendJson(req, res, 400, { ok: false, error: '头像参数格式非法' }, hasValidMediaToken);
            return;
          }
          const m = fRaw.toLowerCase().match(/^([a-f0-9]{12,40})\.(jpg|jpeg|png|webp)$/);
          if (!m) {
            sendJson(req, res, 400, { ok: false, error: '头像参数格式非法' }, hasValidMediaToken);
            return;
          }
          avatarHash = m[1];
          avatarExt = `.${m[2]}`;
        } else {
          sendJson(req, res, 400, { ok: false, error: '缺少头像标识参数 hash/ext 或 file' }, hasValidMediaToken);
          return;
        }

        const curCfg = ctx.readConfigStrict();
        const avatarStorageDir = resolveVideoMetaStoragePaths(ctx.portalRoot, curCfg).avatarsDir;
        if (!avatarStorageDir) {
          sendJson(req, res, 404, { ok: false, error: '未配置受管头像存储目录' }, hasValidMediaToken);
          return;
        }
        let dirSt = null;
        try {
          dirSt = await fs.promises.lstat(avatarStorageDir);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            sendJson(req, res, 404, { ok: false, error: '未找到指定演员/声优头像' }, hasValidMediaToken);
            return;
          }
          throw err;
        }
        if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
          sendJson(req, res, 403, { ok: false, error: '头像缓存目录异常，拒绝访问' }, hasValidMediaToken);
          return;
        }
        const candidatePath = path.resolve(avatarStorageDir, `${avatarHash}${avatarExt}`);
        const normDir = normalizeLocalWinPath(avatarStorageDir);
        const normCand = normalizeLocalWinPath(candidatePath);
        if (!normDir || !normCand || !isPathWithinRoot(normCand, normDir)) {
          sendJson(req, res, 403, { ok: false, error: '头像缓存路径越界，拒绝访问' }, hasValidMediaToken);
          return;
        }
        let candSt = null;
        try {
          candSt = await fs.promises.lstat(candidatePath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            sendJson(req, res, 404, { ok: false, error: '未找到指定演员/声优头像' }, hasValidMediaToken);
            return;
          }
          throw err;
        }
        if (candSt.isSymbolicLink() || !candSt.isFile()) {
          sendJson(req, res, 403, { ok: false, error: '头像缓存为符号链接或非常规文件，拒绝访问' }, hasValidMediaToken);
          return;
        }
        if (candSt.size <= 0 || candSt.size > MAX_VIDEO_AVATAR_UPLOAD_BYTES) {
          sendJson(req, res, 403, { ok: false, error: '头像缓存文件体积不符合安全规范' }, hasValidMediaToken);
          return;
        }

        const cached = resolveSafeVideoAvatarFile(ctx.portalRoot, avatarHash, avatarExt, curCfg);
        if (!cached || !cached.filePath) {
          const stillExists = fs.existsSync(candidatePath);
          sendJson(
            req,
            res,
            stillExists ? 403 : 404,
            { ok: false, error: stillExists ? '头像缓存安全校验未通过，拒绝访问' : '未找到指定演员/声优头像' },
            hasValidMediaToken
          );
          return;
        }
        const realAvatarDir = normalizeLocalWinPath(await fs.promises.realpath(avatarStorageDir));
        const realAvatarPath = normalizeLocalWinPath(await fs.promises.realpath(cached.filePath));
        if (!realAvatarDir || !realAvatarPath || !isPathWithinRoot(realAvatarPath, realAvatarDir)) {
          sendJson(req, res, 403, { ok: false, error: '头像缓存路径越界，拒绝访问' }, hasValidMediaToken);
          return;
        }
        const headMagic = await readImageHeadMagic(realAvatarPath);
        if (!headMagic) {
          sendJson(req, res, 403, { ok: false, error: '头像缓存格式校验未通过' }, hasValidMediaToken);
          return;
        }
        const etag = `"va-${avatarHash}-${cached.sizeBytes}-${cached.mtimeMs}"`;
        const cacheHeaders = {
          'ETag': etag,
          'Cache-Control': 'private, max-age=86400',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff'
        };
        setMediaCorsHeaders(req, res, hasValidMediaToken);
        if (String(req.headers['if-none-match'] || '').trim() === etag) {
          res.writeHead(304, cacheHeaders);
          res.end();
          return;
        }
        res.writeHead(200, {
          ...cacheHeaders,
          'Content-Type': headMagic.mime || cached.mime || 'image/jpeg',
          'Content-Length': cached.sizeBytes
        });
        if (req.method === 'HEAD') { res.end(); return; }
        pipeFileStreamSafely(req, res, fs.createReadStream(realAvatarPath));
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidMediaToken);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/videos/stream') {
      try {
        const workId = String(urlObj.searchParams.get('id') || '').trim();
        const epParam = String(urlObj.searchParams.get('ep') || '').trim();
        if (!workId) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 id' }, hasValidMediaToken);
          return;
        }
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = lookup.workById.get(workId);
        if (!work) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidMediaToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        const targetRel = await resolveTargetVideoRelPath(work, {
          episodeId: /^vep-[a-f0-9]{16}$/i.test(epParam) ? epParam : '',
          episodeRelPath: /^vep-[a-f0-9]{16}$/i.test(epParam) ? '' : epParam,
          curCfg
        });
        if (!targetRel) {
          sendJson(req, res, 404, { ok: false, error: '该影视作品无可流式播放的视频文件' }, hasValidMediaToken);
          return;
        }
        const { realPath } = await ctx.resolveVideoRealFile({
          work,
          targetRelPath: targetRel,
          allowDir: false,
          requireWithinWork: true
        });
        const ext = path.extname(realPath).toLowerCase();
        if (!VIDEO_FILE_EXTS.has(ext)) {
          sendJson(req, res, 403, { ok: false, error: `视频流接口仅允许播放白名单视频格式：${ext || '(无扩展名)'}` }, hasValidMediaToken);
          return;
        }
        await streamAuthorizedFileWithRange(req, res, {
          realPath,
          mime: VIDEO_MIME_MAP[ext] || 'application/octet-stream',
          cacheControl: 'private, no-store',
          allowNullOrigin: hasValidMediaToken
        });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidMediaToken);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/videos/subtitle') {
      try {
        const VIDEO_SUB_READ_EXTS = new Set(['.vtt', '.srt', '.ass', '.txt', '.md', '.xml']);
        const MAX_VIDEO_SUB_BYTES = 4 * 1024 * 1024;
        const workId = String(urlObj.searchParams.get('id') || '').trim();
        const subRel = String(urlObj.searchParams.get('sub') || '').trim();
        if (!workId || !subRel) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 id 或字幕/伴随路径 sub' }, hasValidMediaToken);
          return;
        }
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = lookup.workById.get(workId);
        if (!work) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidMediaToken);
          return;
        }
        const ext = path.extname(subRel).toLowerCase();
        if (!VIDEO_SUB_READ_EXTS.has(ext)) {
          sendJson(req, res, 403, { ok: false, error: `字幕接口仅允许白名单文本/字幕/弹幕格式：${ext || '(无扩展名)'}` }, hasValidMediaToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        const isDirWork = work.entryKind === 'dir';
        let normalizedSubRel = subRel;
        if (!isDirWork) {
          // 单文件作品仅允许读取与自身精确配对的伴随字幕/弹幕/考据文件，严禁跨同目录读取其他文件
          const { online, mounts } = getVerifiedMountsForVideoWork(work, curCfg);
          if (!online) {
            sendJson(req, res, 409, { ok: false, error: '目标硬盘当前离线，请连接对应硬盘后再读取伴随文件' }, hasValidMediaToken);
            return;
          }
          const detail = await inspectVideoWorkDetail(work, { config: curCfg, mounts });
          const ep0 = detail.mainEpisodes?.[0];
          const allowedCompanions = [
            ...(ep0?.subtitles || []),
            ...(ep0?.danmaku || []),
            ...(detail.companionNotes || [])
          ];
          const normReq = subRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
          const matched = allowedCompanions.find((c) => c && String(c.relPath || '').replace(/\\/g, '/').toLowerCase() === normReq);
          if (!matched) {
            sendJson(req, res, 403, { ok: false, error: '目标字幕/弹幕文件不属于该影视条目' }, hasValidMediaToken);
            return;
          }
          normalizedSubRel = matched.relPath;
        }

        const { realPath, stat } = await ctx.resolveVideoRealFile({
          work,
          targetRelPath: normalizedSubRel,
          allowDir: false,
          requireWithinWork: isDirWork
        });
        const realExt = path.extname(realPath).toLowerCase();
        if (!VIDEO_SUB_READ_EXTS.has(realExt)) {
          sendJson(req, res, 403, { ok: false, error: '非法的字幕/伴随文件格式' }, hasValidMediaToken);
          return;
        }
        if (stat.size > MAX_VIDEO_SUB_BYTES) {
          sendJson(req, res, 413, { ok: false, error: '字幕或伴随文件超过 4 MB 体积上限' }, hasValidMediaToken);
          return;
        }
        const contentType = realExt === '.vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8';
        setMediaCorsHeaders(req, res, hasValidMediaToken);
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'private, no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': 'sandbox'
          });
          res.end();
          return;
        }
        const rawBuf = await fs.promises.readFile(realPath);
        if (rawBuf.length > MAX_VIDEO_SUB_BYTES) {
          sendJson(req, res, 413, { ok: false, error: '字幕或伴随文件超过 4 MB 体积上限' }, hasValidMediaToken);
          return;
        }
        const text = decodeTextBufferSmart(rawBuf);
        const outBuf = Buffer.from(text, 'utf8');
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': outBuf.length,
          'Cache-Control': 'private, no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': 'sandbox'
        });
        res.end(outBuf);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, err.statusCode || 500, { ok: false, error: err.message }, hasValidMediaToken);
        }
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/videos/mark') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const workId = typeof body.workId === 'string' ? body.workId.trim() : '';
        let workKey = typeof body.workKey === 'string' ? body.workKey.trim() : '';
        let targetWork = workId ? lookup.workById.get(workId) : null;
        if (targetWork && !workKey) workKey = targetWork.workKey;
        if (!isVideoWorkKey(workKey)) {
          sendJson(req, res, 400, { ok: false, error: '非法影视 workKey 标识' }, hasValidToken);
          return;
        }
        if (!targetWork) targetWork = lookup.workByKey.get(workKey) || null;
        if (!targetWork || !lookup.visibleWorkKeys.has(workKey)) {
          sendJson(req, res, 404, { ok: false, error: '未在影视索引中找到该作品' }, hasValidToken);
          return;
        }

        const curCfg = ctx.readConfigStrict();
        const blocked = workbenchPathFilter(curCfg);
        if (blocked(targetWork.diskUid, targetWork.relPath)) {
          sendJson(req, res, 403, { ok: false, error: '目标作品受隐私或私密区规则保护，禁止写入' }, hasValidToken);
          return;
        }

        const incomingPos = body.lastPosition && typeof body.lastPosition === 'object' && !Array.isArray(body.lastPosition)
          ? body.lastPosition
          : null;
        if (incomingPos?.episodeRel) {
          const epRelStr = String(incomingPos.episodeRel).trim();
          if (blocked(targetWork.diskUid, epRelStr) || !isRelPathWithinWork(epRelStr, targetWork.relPath)) {
            sendJson(req, res, 403, { ok: false, error: '进度中的分集路径超出作品边界或命中隐私规则' }, hasValidToken);
            return;
          }
        }
        if (typeof body.lastTargetRel === 'string' && body.lastTargetRel.trim()) {
          const ltr = body.lastTargetRel.trim();
          if (blocked(targetWork.diskUid, ltr) || !isRelPathWithinWork(ltr, targetWork.relPath)) {
            sendJson(req, res, 403, { ok: false, error: '最近播放路径超出作品边界或命中隐私规则' }, hasValidToken);
            return;
          }
        }

        const savedView = await ctx.withDbWrite((db) => {
          const existing = db.getUserMark(workKey);
          const patch = {
            categoryId: 'video',
            titleSnapshot: (typeof body.titleSnapshot === 'string' && body.titleSnapshot.trim())
              ? body.titleSnapshot.trim().slice(0, 260)
              : (targetWork.title || existing?.titleSnapshot || '').slice(0, 260)
          };
          if (body.status !== undefined) {
            const st = String(body.status).toLowerCase();
            if (VALID_MARK_STATUSES.has(st)) patch.status = st;
          }
          if (body.starred !== undefined) patch.starred = Boolean(body.starred);
          if (body.rating !== undefined) {
            const n = Number(body.rating);
            patch.rating = Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n) : null;
          }
          if (body.note !== undefined) patch.note = String(body.note ?? '').slice(0, 4000);

          if (incomingPos || body.tags !== undefined) {
            const pos = { ...(existing?.lastPosition && typeof existing.lastPosition === 'object' ? existing.lastPosition : {}) };
            if (incomingPos) {
              if (Object.prototype.hasOwnProperty.call(incomingPos, 'episodeId')) {
                const v = String(incomingPos.episodeId || '').trim().slice(0, 64);
                if (v) pos.episodeId = v; else delete pos.episodeId;
              }
              if (Object.prototype.hasOwnProperty.call(incomingPos, 'episodeRel')) {
                const v = String(incomingPos.episodeRel || '').trim().slice(0, 400);
                if (v) pos.episodeRel = v; else delete pos.episodeRel;
              }
              if (Object.prototype.hasOwnProperty.call(incomingPos, 'episodeLabel')) {
                const v = String(incomingPos.episodeLabel || '').trim().slice(0, 200);
                if (v) pos.episodeLabel = v; else delete pos.episodeLabel;
              }
              if (Object.prototype.hasOwnProperty.call(incomingPos, 'currentTimeSec')) {
                const sec = Number(incomingPos.currentTimeSec);
                if (Number.isFinite(sec) && sec >= 0) pos.currentTimeSec = Math.round(sec * 10) / 10;
                else delete pos.currentTimeSec;
              }
              if (Object.prototype.hasOwnProperty.call(incomingPos, 'durationSec')) {
                const dur = Number(incomingPos.durationSec);
                if (Number.isFinite(dur) && dur > 0) pos.durationSec = Math.round(dur * 10) / 10;
                else delete pos.durationSec;
              }
            }
            if (body.tags !== undefined) {
              const tags = normalizeGalleryTags(body.tags);
              delete pos.galleryTags;
              if (tags.length) pos.tags = tags;
              else delete pos.tags;
            }
            patch.lastPosition = Object.keys(pos).length ? pos : null;
          }

          if (body.lastTargetRel !== undefined) {
            patch.lastTargetRel = body.lastTargetRel ? String(body.lastTargetRel).trim().slice(0, 400) : null;
          } else if (incomingPos?.episodeRel) {
            patch.lastTargetRel = String(incomingPos.episodeRel).trim().slice(0, 400);
          }
          if (body.lastTargetLabel !== undefined) {
            patch.lastTargetLabel = body.lastTargetLabel ? String(body.lastTargetLabel).trim().slice(0, 200) : null;
          } else if (incomingPos?.episodeLabel) {
            patch.lastTargetLabel = String(incomingPos.episodeLabel).trim().slice(0, 200);
          }
          if (body.touchOpen) {
            patch.openCount = (existing?.openCount || 0) + 1;
            patch.lastOpenedAtMs = Date.now();
          }
          const view = extractVideoMarkView(db.upsertUserMark(workKey, patch));
          return isEffectiveVideoMark(view) ? view : null;
        });

        ctx.scheduleDebouncedPrimarySync();
        sendJson(req, res, 200, { ok: true, workKey, mark: savedView }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/videos/open') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const workId = typeof body.workId === 'string' ? body.workId.trim() : '';
        const action = String(body.action || 'player').trim().toLowerCase();
        if (!workId) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 workId' }, hasValidToken);
          return;
        }
        if (!['player', 'reveal', 'launch'].includes(action)) {
          sendJson(req, res, 400, { ok: false, error: `不支持的打开动作：${action}` }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = lookup.workById.get(workId);
        if (!work) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
        const episodeRelPath = typeof body.episodeRelPath === 'string' ? body.episodeRelPath.trim() : '';

        let targetRelPath = '';
        let allowDir = false;
        if (action === 'reveal') {
          if (episodeId || episodeRelPath) {
            targetRelPath = await resolveTargetVideoRelPath(work, { episodeId, episodeRelPath, curCfg });
            allowDir = false;
          } else {
            targetRelPath = work.relPath;
            allowDir = work.entryKind === 'dir';
          }
        } else {
          targetRelPath = await resolveTargetVideoRelPath(work, { episodeId, episodeRelPath, curCfg });
          if (!targetRelPath && work.entryKind === 'file') {
            targetRelPath = work.relPath;
          }
          if (!targetRelPath) {
            sendJson(req, res, 400, { ok: false, error: '该影视条目没有可直接播放的视频文件，可尝试在资源管理器打开目录' }, hasValidToken);
            return;
          }
          allowDir = false;
        }

        const { realPath, stat } = await ctx.resolveVideoRealFile({
          work,
          targetRelPath,
          allowDir,
          requireWithinWork: true
        });
        const targetType = stat.isDirectory() ? 'dir' : 'file';
        if (targetType === 'file' && isExecutableFile(realPath)) {
          sendJson(req, res, 403, { ok: false, error: '禁止通过门户执行可执行文件' }, hasValidToken);
          return;
        }
        const ext = targetType === 'file' ? path.extname(realPath).toLowerCase() : '';
        if (action === 'player' && targetType === 'file' && !VIDEO_FILE_EXTS.has(ext) && !VIDEO_DISC_EXTS.has(ext)) {
          sendJson(req, res, 403, { ok: false, error: `影视播放器仅允许打开白名单视频或光盘镜像格式：${ext || '(无扩展名)'}` }, hasValidToken);
          return;
        }

        const companions = targetType === 'file'
          ? discoverVideoCompanionFiles(realPath, ctx.privacyConfig)
          : { danmaku: [], subtitles: [] };

        let detail = null;
        let playerLabel = '';
        if (action === 'player') {
          const playersMap = ctx.getPlayersStatus();
          const playerInfo = playersMap.video || { key: 'video', label: 'mpv.net', available: false, exePath: '' };
          playerLabel = playerInfo.label || 'mpv.net';
          if (playerInfo.hashMismatch && body.allowSystemFallbackOnMismatch !== true) {
            sendJson(req, res, 409, {
              ok: false,
              code: 'PLAYER_HASH_MISMATCH',
              error: `${playerLabel} 程序校验值已变更，请先在顶栏确认信任后再使用`,
              players: toPublicPlayersView(playersMap)
            }, hasValidToken);
            return;
          }
          const plannedLaunch = playerInfo.exePath
            ? buildExternalPlayerArgs(playerInfo.exePath, realPath)
            : { args: [realPath], discType: null };
          if (ctx.launchPlayerFn) {
            detail = await ctx.launchPlayerFn({
              slot: 'video',
              player: playerInfo,
              targetPath: realPath,
              targetType,
              launchArgs: plannedLaunch.args,
              discType: plannedLaunch.discType,
              companions,
              fallbackToSystem: !playerInfo.available
            });
          } else if (playerInfo.available && playerInfo.exePath) {
            detail = await launchWithExternalPlayer(playerInfo.exePath, realPath, ctx.openLogPath, { isoDiscType: plannedLaunch.discType });
            if (detail && plannedLaunch.discType) detail.discType = plannedLaunch.discType;
          } else if (ext === '.iso') {
            detail = await openInExplorer(realPath, 'file', ctx.openLogPath);
            if (detail) detail.hint = '未检测到可用的 mpv.net，已在资源管理器定位光盘镜像';
          } else {
            detail = await launchFileDirectly(realPath, ctx.openLogPath);
            if (detail) {
              detail.fallbackToSystem = true;
              detail.hint = '未检测到可用的 mpv.net，已回落系统默认播放器打开';
            }
          }
        } else if (action === 'launch') {
          if (ctx.launchPlayerFn) {
            detail = await ctx.launchPlayerFn({
              slot: 'system-launch',
              targetPath: realPath,
              targetType,
              companions
            });
          } else {
            detail = await launchFileDirectly(realPath, ctx.openLogPath);
          }
        } else {
          detail = ctx.revealFileFn
            ? await ctx.revealFileFn({ targetPath: realPath, targetType })
            : await openInExplorer(realPath, targetType, ctx.openLogPath);
        }

        sendJson(req, res, 200, {
          ok: true,
          action,
          targetPath: realPath,
          ...(playerLabel ? { playerLabel } : {}),
          companions,
          detail
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/videos/metadata') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const workId = typeof body.workId === 'string' ? body.workId.trim() : '';
        if (!workId) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 workId' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = lookup.workById.get(workId);
        if (!work || !isVideoWorkKey(work.workKey)) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        if (workbenchPathFilter(curCfg)(work.diskUid, work.relPath)) {
          sendJson(req, res, 403, { ok: false, error: '目标作品受隐私或私密区规则保护，禁止写入外部元数据' }, hasValidToken);
          return;
        }

        const reset = Boolean(body.reset);
        const patch = {
          manualLocked: body.manualLocked !== undefined ? Boolean(body.manualLocked) : true
        };
        if (Object.prototype.hasOwnProperty.call(body, 'title')) patch.title = String(body.title ?? '');
        if (Object.prototype.hasOwnProperty.call(body, 'originalTitle')) patch.originalTitle = String(body.originalTitle ?? '');
        if (Object.prototype.hasOwnProperty.call(body, 'description')) patch.description = String(body.description ?? '');
        if (Object.prototype.hasOwnProperty.call(body, 'year')) {
          patch.year = body.year === null || body.year === '' ? 0 : Number(body.year);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'rating')) {
          patch.rating = body.rating === null || body.rating === '' ? null : Number(body.rating);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'runtimeMinutes')) {
          patch.runtimeMinutes = body.runtimeMinutes === null || body.runtimeMinutes === '' ? 0 : Number(body.runtimeMinutes);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'genres')) {
          const rawG = Array.isArray(body.genres)
            ? body.genres
            : String(body.genres ?? '').split(/[,，、;\s/]+/).filter(Boolean);
          patch.genres = normalizeVideoGenres(rawG);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'directors')) {
          const rawD = Array.isArray(body.directors)
            ? body.directors
            : String(body.directors ?? '').split(/[,，、;]+/).filter(Boolean);
          patch.directors = normalizeVideoStringList(rawD, { maxItems: 5, maxLen: 80 });
        }
        if (Object.prototype.hasOwnProperty.call(body, 'actors')) {
          const rawA = Array.isArray(body.actors)
            ? body.actors
            : String(body.actors ?? '').split(/[,，、;]+/).filter(Boolean);
          patch.actors = normalizeVideoStringList(rawA, { maxItems: 8, maxLen: 80 });
        }

        writeVideoMetadataEntry(ctx.portalRoot, work.workKey, patch, { reset, config: curCfg });
        const updatedWork = await ctx.syncVideosIndexAfterMetadataWrite(work.id);
        sendJson(req, res, 200, { ok: true, work: updatedWork }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/videos/cover/upload') {
      try {
        const body = await readJsonBody(req, 14 * 1024 * 1024);
        const workId = typeof body.workId === 'string' ? body.workId.trim() : '';
        const kind = String(body.kind || 'poster').trim().toLowerCase() === 'fanart' ? 'fanart' : 'poster';
        if (!workId) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 workId' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = lookup.workById.get(workId);
        if (!work || !isVideoWorkKey(work.workKey)) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidToken);
          return;
        }
        const curCfg = ctx.readConfigStrict();
        if (workbenchPathFilter(curCfg)(work.diskUid, work.relPath)) {
          sendJson(req, res, 403, { ok: false, error: '目标作品受隐私或私密区规则保护，禁止写入封面缓存' }, hasValidToken);
          return;
        }

        let imgBuf = null;
        let coverSource = 'manual';
        let coverUrlSaved = '';

        if (typeof body.dataUrl === 'string' && body.dataUrl.trim()) {
          const m = body.dataUrl.trim().match(/^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/);
          if (!m) {
            sendJson(req, res, 400, { ok: false, error: '无效的图片数据格式' }, hasValidToken);
            return;
          }
          imgBuf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
        } else if (typeof body.imageUrl === 'string' && body.imageUrl.trim()) {
          const targetUrl = body.imageUrl.trim();
          imgBuf = await fetchSafeRemoteImageBuffer(targetUrl, MAX_VIDEO_COVER_UPLOAD_BYTES);
          coverSource = 'manual-url';
          coverUrlSaved = targetUrl.slice(0, 600);
        } else {
          sendJson(req, res, 400, { ok: false, error: '请提供本地图片数据（dataUrl）或有效的图片链接（imageUrl）' }, hasValidToken);
          return;
        }

        if (!Buffer.isBuffer(imgBuf) || imgBuf.length < 64) {
          sendJson(req, res, 400, { ok: false, error: '封面图片数据无效或体积过小' }, hasValidToken);
          return;
        }
        if (imgBuf.length > MAX_VIDEO_COVER_UPLOAD_BYTES) {
          sendJson(req, res, 413, { ok: false, error: '封面图片超过 10 MB 体积上限' }, hasValidToken);
          return;
        }
        if (!detectVideoCoverFormat(imgBuf)) {
          sendJson(req, res, 400, { ok: false, error: '仅支持有效的 JPEG / PNG / WebP 图片文件（已拦截伪装格式）' }, hasValidToken);
          return;
        }

        let saved;
        writeVideoMetadataEntry(ctx.portalRoot, work.workKey, () => {
          saved = saveVideoCoverToCache(ctx.portalRoot, imgBuf, curCfg);
          if (kind === 'fanart') {
            return {
              fanartHash: saved.hash,
              fanartExt: saved.ext,
              manualLocked: true
            };
          }
          return {
            coverHash: saved.hash,
            coverExt: saved.ext,
            coverSource,
            coverWidth: saved.width,
            coverHeight: saved.height,
            ...(coverUrlSaved ? { coverUrl: coverUrlSaved } : {}),
            manualLocked: true
          };
        }, { config: curCfg });

        const updatedWork = await ctx.syncVideosIndexAfterMetadataWrite(work.id);
        sendJson(req, res, 200, {
          ok: true,
          kind,
          coverHash: saved.hash,
          coverExt: saved.ext,
          coverWidth: saved.width,
          coverHeight: saved.height,
          work: updatedWork
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/videos/cover/extract-frame') {
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const workId = typeof body.workId === 'string' ? body.workId.trim() : '';
        if (!workId) {
          sendJson(req, res, 400, { ok: false, error: '缺少影视作品标识 workId' }, hasValidToken);
          return;
        }
        const { lookup } = await ctx.ensureVideosIndex({ refresh: false, allowDamagedMetadata: true });
        const work = lookup.workById.get(workId);
        if (!work || !isVideoWorkKey(work.workKey)) {
          sendJson(req, res, 404, { ok: false, error: '未找到指定影视作品' }, hasValidToken);
          return;
        }

        const ffmpegExe = resolveVideoFfmpegExe({
          portalRoot: ctx.portalRoot,
          primaryPortalDir: ctx.primaryPortalDir || ''
        });
        if (!ffmpegExe) {
          sendJson(req, res, 501, { ok: false, error: '本机未检测到可用的 ffmpeg，无法抽取视频封面帧' }, hasValidToken);
          return;
        }

        const curCfg = ctx.readConfigStrict();
        const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
        const episodeRelPath = typeof body.episodeRelPath === 'string' ? body.episodeRelPath.trim() : '';
        const targetRel = await resolveTargetVideoRelPath(work, { episodeId, episodeRelPath, curCfg });
        if (!targetRel) {
          sendJson(req, res, 400, { ok: false, error: '该影视作品缺少可抽帧的视频文件' }, hasValidToken);
          return;
        }

        const { realPath } = await ctx.resolveVideoRealFile({
          work,
          targetRelPath: targetRel,
          allowDir: false,
          requireWithinWork: true
        });
        const ext = path.extname(realPath).toLowerCase();
        if (!VIDEO_FILE_EXTS.has(ext)) {
          sendJson(req, res, 403, { ok: false, error: '抽帧接口仅允许处理白名单视频格式' }, hasValidToken);
          return;
        }

        const extractOpts = {
          ffmpegExe,
          portalRoot: ctx.portalRoot,
          primaryPortalDir: ctx.primaryPortalDir || ''
        };
        if (body.seekSec !== undefined && body.seekSec !== null && body.seekSec !== '') {
          const sec = Number(body.seekSec);
          if (!Number.isFinite(sec) || sec < 0) {
            sendJson(req, res, 400, { ok: false, error: '无效的 seekSec 时间点参数' }, hasValidToken);
            return;
          }
          extractOpts.seekSec = sec;
        } else if (body.frameIndex !== undefined && body.frameIndex !== null && body.frameIndex !== '') {
          const idx = Number(body.frameIndex);
          if (!Number.isInteger(idx) || idx < 0) {
            sendJson(req, res, 400, { ok: false, error: '无效的 frameIndex 参数' }, hasValidToken);
            return;
          }
          extractOpts.frameIndex = idx;
        }

        const { coversDir } = resolveVideoMetaStoragePaths(ctx.portalRoot, curCfg);
        const frame = await extractVideoFrameCover(realPath, coversDir, extractOpts);
        const shouldLock = body.lock !== undefined ? Boolean(body.lock) : true;
        writeVideoMetadataEntry(ctx.portalRoot, work.workKey, {
          coverHash: frame.hash,
          coverExt: frame.ext,
          coverSource: shouldLock ? 'manual-frame' : 'ffmpeg-frame',
          coverWidth: frame.width,
          coverHeight: frame.height,
          manualLocked: shouldLock
        }, { config: curCfg });

        const updatedWork = await ctx.syncVideosIndexAfterMetadataWrite(work.id);
        sendJson(req, res, 200, {
          ok: true,
          coverHash: frame.hash,
          coverExt: frame.ext,
          coverWidth: frame.width,
          coverHeight: frame.height,
          seekSec: frame.seekSec,
          durationSec: frame.durationSec,
          work: updatedWork
        }, hasValidToken);
      } catch (err) {
        sendJson(req, res, err.statusCode || 400, { ok: false, error: err.message }, hasValidToken);
      }
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/favicon.ico' || pathname === '/favicon-256.png')) {
      const favAsset = getPortalFaviconAsset({ portalRoot, primaryPortalDir: ctx.primaryPortalDir || '' });
      if (!favAsset) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const isPng256 = pathname === '/favicon-256.png' && Boolean(favAsset.png256Buf);
      const outBuf = isPng256 ? favAsset.png256Buf : favAsset.iconBuf;
      const contentType = isPng256 ? 'image/png' : 'image/x-icon';
      const etag = `"${favAsset.versionHash}${isPng256 ? '-256' : ''}"`;
      const cacheControl = urlObj.searchParams.has('v')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache, must-revalidate';
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.writeHead(304, { 'ETag': etag, 'Cache-Control': cacheControl });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(outBuf.length),
        'ETag': etag,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff'
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(outBuf);
      }
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const template=fs.readFileSync(path.join(portalRoot,'template/portal.html'),'utf8');
      const favAsset = getPortalFaviconAsset({ portalRoot, primaryPortalDir: ctx.primaryPortalDir || '' });
      const shell=stampPortalFaviconVersion(
        buildHtml(template,{title:'个人图书馆',indexData:{},introsData:{},thumbsMap:{},meta:{onlineShell:true,appVersion:APP_VERSION,codeId:ctx.bootCodeFingerprint,templateId:hash(template).slice(0,12)}}),
        favAsset?.versionHash || ''
      );
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','Referrer-Policy':'same-origin','Content-Security-Policy':"frame-ancestors 'none'; base-uri 'none'; object-src 'self' blob:"});
      res.end(shell);
      if (lastPortableBrowserExePath) {
        schedulePortableBrowserIconUpgrade(lastPortableBrowserExePath, { portalRoot, primaryPortalDir: ctx.primaryPortalDir || '' });
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    }catch(e){
      if(!res.headersSent&&!res.destroyed)sendJson(req,res,400,{ok:false,error:'请求无效或本机目录需要刷新'});
      else if(!res.destroyed)res.destroy();
    }
  });
  srv.on('close', () => {
    ctx.dispose();
    killAndResetRevealDaemon('HTTP 服务已关闭');
  });
  return srv;
}

async function checkAlreadyRunning(url) {
  try {
    const res = await fetch(`${url}/api/health`,{signal:AbortSignal.timeout(2500),redirect:'error'});
    if (res.ok) {
      const data = await res.json();
      return data && data.service === 'personal-library-portal';
    }
  } catch {
    return false;
  }
  return false;
}

export async function requestHandoffUpgradeIfStale(baseUrl, diskFingerprint) {
  if (!diskFingerprint || diskFingerprint === 'no-scripts') {
    return { action: 'keep', stale: false };
  }
  try {
    const res = await fetch(`${baseUrl}/api/system/handoff-upgrade`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Portal-App': 'portal-lifecycle',
        'Origin': baseUrl,
        'Sec-Fetch-Site': 'same-origin'
      },
      body: JSON.stringify({ expectedFingerprint: diskFingerprint }),
      signal: AbortSignal.timeout(4000),
      redirect: 'error'
    });
    if (res.status === 404) {
      return { action: 'unsupported', status: 404 };
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok) {
      return { action: data.action || 'keep', stale: Boolean(data.stale) };
    }
    if (res.status === 409 && data?.busy) {
      return { action: 'busy', error: data.error || '后台正在扫描中' };
    }
    return { action: 'rejected', status: res.status, error: data?.error || '' };
  } catch (err) {
    return { action: 'error', error: err?.message || String(err) };
  }
}

async function waitForPortRelease(baseUrl, timeoutMs = UPGRADE_PORT_WAIT_MS) {
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (Date.now() < deadline) {
    const alive = await checkAlreadyRunning(baseUrl);
    if (!alive) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return !(await checkAlreadyRunning(baseUrl));
}

async function main() {
  const startupCheck = inspectStartupConfig(PORTAL_ROOT);
  if (!startupCheck.ok) {
    if (startupCheck.code === 'PAIRING_CONFIG_MISSING') {
      throw Error(startupCheck.message);
    }
    console.error(startupCheck.message);
    process.exit(1);
  }
  if (startupCheck.notice) {
    console.log(startupCheck.notice);
  }
  const baseUrl = `http://${HOST}:${PORT}`;
  const diskFingerprint = computeServerCodeFingerprint(PORTAL_ROOT);

  if (WAIT_TAKEOVER) {
    const released = await waitForPortRelease(baseUrl, UPGRADE_PORT_WAIT_MS);
    if (!released) {
      console.warn('[升级接管提醒] 原服务未能在超时内释放端口，尝试继续校验或退出。');
    }
  }

  if (await checkAlreadyRunning(baseUrl)) {
    const handoff = await requestHandoffUpgradeIfStale(baseUrl, diskFingerprint);
    if (handoff.action === 'yielding') {
      console.log('检测到门户后台程序已更新，正在等待旧服务优雅退出并热切换新版...');
      const released = await waitForPortRelease(baseUrl, UPGRADE_PORT_WAIT_MS);
      if (!released) {
        console.warn('[升级切换提醒] 旧服务释放端口超时，暂保留现有服务。');
        if (!UPGRADE_RUNNING_ONLY && AUTO_OPEN) await openBrowser(baseUrl);
        return;
      }
      if (UPGRADE_RUNNING_ONLY) {
        const entryScript = resolveSafeServerEntryScript(PORTAL_ROOT);
        const child = spawn(process.execPath, [entryScript, '--wait-takeover', ...(AUTO_EXIT ? ['--auto-exit'] : [])], {
          cwd: PORTAL_ROOT,
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
        const readyDeadline = Date.now() + UPGRADE_PORT_WAIT_MS;
        while (Date.now() < readyDeadline) {
          if (await checkAlreadyRunning(baseUrl)) {
            console.log(`门户后台服务已无缝热切换为最新代码：${baseUrl}`);
            return;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        console.warn('[升级切换提醒] 新版后台服务已启动，请稍候片刻再刷新页面。');
        return;
      }
    } else {
      if (handoff.action === 'busy') {
        console.log('门户后台正在执行目录扫描，暂保留当前服务：' + baseUrl);
      } else if (handoff.action === 'unsupported') {
        console.log('检测到更早版本的旧门户服务在运行，无法自动交接，请关闭旧服务进程后重试。');
      } else {
        console.log(`个人图书馆直开服务已在运行且为最新代码：${baseUrl}`);
      }
      if (!UPGRADE_RUNNING_ONLY && AUTO_OPEN) await openBrowser(baseUrl);
      return;
    }
  } else if (UPGRADE_RUNNING_ONLY) {
    console.log('当前无运行中的门户服务，无需热重启。');
    return;
  }

  // 启动时轻量探测主馆藏盘：仅已配对库执行无损双栖合并（绝不锁盘）
  let programDifference=null;
  if (!PORTABLE_HOME_MODE && startupCheck.mode === 'paired') {
    try {
      ({programDifference}=await syncIfPrimaryOnline({ localHomeDir: PORTAL_ROOT, quiet: true }));
    } catch (err) {
      console.warn('[双栖启动同步提醒]', err?.message || err);
    }
  }

  const hadLegacyPending = sweepLegacyPublicationArtifacts(PORTAL_ROOT);
  if (hadLegacyPending) {
    console.warn('检测到旧版遗留的未完成发布标记，已清理并尝试从数据库补发离线文件。');
    try {
      const pubRes = await publishAsyncDetailed(PORTAL_ROOT, { mirror: true, withLock: true });
      const failedMirrors = (pubRes?.mirrorResults || []).filter((r) => r && !r.ok);
      if (failedMirrors.length > 0) {
        console.warn(`[启动补偿发布提醒] 主馆已就绪，${failedMirrors.length} 份外部镜像未同步成功。`);
      }
    } catch (err) {
      console.warn('[启动补偿发布提醒] 补偿发布未完成（不影响在线门户启动）：', err?.message || err);
    }
  }
  // 若门户 HTML 尚未生成，先补跑一次扫描/构建
  if (!fs.existsSync(INDEX_PATH)) {
    console.log('未发现索引文件，正在执行首次全馆扫描...');
    await runNodeScript(SCAN_SCRIPT);
  }
  if (!fs.existsSync(HTML_PATH)) {
    console.log('未发现门户页面，正在执行首次门户构建...');
    await runNodeScript(BUILD_SCRIPT);
  }

  const server = createServer({programDifference});

  server.on('error', async err => {
    if (err.code === 'EADDRINUSE') {
      const alive = await checkAlreadyRunning(baseUrl);
      if (alive) {
        console.log(`个人图书馆直开服务已在运行：${baseUrl}`);
        if (!UPGRADE_RUNNING_ONLY && AUTO_OPEN) await openBrowser(baseUrl);
        process.exit(0);
      }
      console.error(`[错误] 端口 ${PORT} 已被其他程序占用，可在 config.json 修改 server.port。`);
      process.exit(1);
    }
    console.error('[错误] 启动本地服务失败：', err.message);
    process.exit(1);
  });

  server.listen(PORT, HOST, async () => {
    console.log('====================================================');
    console.log('  个人图书馆 · 本地直开服务已启动');
    console.log(`  访问地址：${baseUrl}`);
    console.log(`  已加载馆藏白名单：${itemWhitelist.size} 条`);
    console.log(AUTO_EXIT ? '  模式：静默伴随模式（关闭全部门户网页后自动退出）' : '  提示：关闭此窗口即可停止服务');
    console.log('====================================================');
    if (AUTO_EXIT) {
      scheduleAutoShutdown(INITIAL_GRACE_MS);
    }
    // 静默预热常驻定位与置前引擎，避免首次点击等待 PowerShell/C# 冷启动
    setTimeout(() => {
      ensureRevealDaemon().catch(() => {});
    }, 150);
    if (!UPGRADE_RUNNING_ONLY && AUTO_OPEN) await openBrowser(baseUrl);
  });
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  main();
}
