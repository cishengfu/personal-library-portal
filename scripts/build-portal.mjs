#!/usr/bin/env node
/**
 * 个人图书馆单文件离线门户打包器 V2（零第三方依赖）
 * - 将 library-index（含可选 userMarks 静态只读快照）与 manga-intros 均升级为 Gzip Level 9 + Base64 内联瘦身
 * - 新增缩略图总预算护栏（config.thumbnails.offlineMaxInlineTotalMB，默认 12 MB）：
 *   低于预算时原样内联，超限时打印清晰告警并仅对离线内联副本按比例微调 JPEG 质量，绝不修改原始 data/thumbs 文件
 * - 原子落盘产出：
 *   1) 主场单文件门户：<portalRoot>\3.个人图书馆（纯离线备用版）.html
 *   2) config.json 中 offlineMirrorPaths 配置的全部本机离线快照副本
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {escapeHtml,safeJsonForScript,commitPublication,writeFileAtomic} from './lib-utils.mjs';
import {APP_VERSION,computeServerCodeFingerprint,hash,indexPolicyMatches,filterPublicCatalog,safeThumb,lockHomes} from './guard.mjs';
import { openLibraryDb, isEffectiveUserMark } from './db.mjs';
import { resolveGalleryMetaStoragePaths, loadGalleryMetadata, isMatureGalleryPath } from './gallery.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORTAL_ROOT = path.resolve(__dirname, '..');
const HELPER_PS1 = path.join(__dirname, 'win-helper.ps1');

export const DEFAULT_GZIP_THRESHOLD_BYTES = 32 * 1024;
export const DEFAULT_OFFLINE_THUMB_BUDGET_MB = 12;
export const SUPPORTED_PORTAL_TEMPLATE_SCHEMA = 1;
export const OFFLINE_GALLERY_META_FIELDS = Object.freeze([
  'title',
  'originalTitle',
  'aliases',
  'category',
  'categoryLabel',
  'year',
  'relatedWork',
  'studio',
  'creators',
  'publisher',
  'isbn',
  'languages',
  'genres',
  'styles',
  'officialPageCount',
  'description',
  'source',
  'sourceId'
]);

/**
 * 提取适合离线单文件门户内联的画集纯文本轻元数据（不含图、去空字段、严守隐私与分级隔离）
 */
export function extractOfflineGalleryMetadataLight(entries, { blocked = null, diskUids = [''] } = {}) {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
  const checkDiskUids = Array.isArray(diskUids) && diskUids.length > 0 ? diskUids : [''];
  const out = {};
  for (const [key, raw] of Object.entries(entries)) {
    if (!raw || typeof raw !== 'object' || raw.deleted === true) continue;
    if (typeof key !== 'string' || !key.startsWith('gallery-asset::')) continue;
    const rawRel = key.slice('gallery-asset::'.length).trim();
    if (!rawRel || isMatureGalleryPath(rawRel)) continue;
    if (typeof blocked === 'function' && checkDiskUids.some((du) => blocked(du, rawRel))) continue;

    const slim = {};
    for (const field of OFFLINE_GALLERY_META_FIELDS) {
      const val = raw[field];
      if (val === undefined || val === null || val === '' || val === 0) continue;
      if (Array.isArray(val)) {
        const cleaned = val.map((v) => String(v ?? '').trim()).filter(Boolean);
        if (cleaned.length === 0) continue;
        slim[field] = cleaned;
      } else if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) continue;
        slim[field] = trimmed;
      } else if (typeof val === 'number') {
        if (!Number.isFinite(val) || val <= 0) continue;
        slim[field] = val;
      }
    }
    if (Object.keys(slim).length > 0) {
      out[key] = slim;
    }
  }
  return out;
}

const PORTAL_TEMPLATE_SCHEMA_RE = /<!--\s*portal-template-schema\s*:\s*([^\s>]+)\s*-->/i;

/**
 * 解析门户模板 HTML 中的轻量契约版本号（<!-- portal-template-schema: N -->）。
 * 未标注视作历史兼容版本 0；标注非合法非负整数时返回 null。
 */
export function parsePortalTemplateSchema(templateHtml) {
  const text = String(templateHtml ?? '');
  const m = text.match(PORTAL_TEMPLATE_SCHEMA_RE);
  if (!m) return 0;
  const raw = m[1].trim();
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

/**
 * 校验当前构建器是否兼容目标模板契约版本，供跨版本双端同步防旧构建器写坏主盘 HTML。
 */
export function checkPortalTemplateCompatibility(templateHtml, supportedSchema = SUPPORTED_PORTAL_TEMPLATE_SCHEMA) {
  const schemaVersion = parsePortalTemplateSchema(templateHtml);
  if (schemaVersion === null) {
    return {
      compatible: false,
      schemaVersion: null,
      supportedSchema,
      reason: 'template-schema-invalid'
    };
  }
  if (schemaVersion > supportedSchema) {
    return {
      compatible: false,
      schemaVersion,
      supportedSchema,
      reason: 'template-schema-newer'
    };
  }
  return {
    compatible: true,
    schemaVersion,
    supportedSchema,
    reason: 'ok'
  };
}

/**
 * 检查指定门户目录下的 template/portal.html 是否存在且契约兼容。
 */
export function checkPortalTemplateFile(templateRoot, supportedSchema = SUPPORTED_PORTAL_TEMPLATE_SCHEMA) {
  const absRoot = path.resolve(templateRoot);
  const templatePath = path.join(absRoot, 'template', 'portal.html');
  const st = fs.lstatSync(templatePath, { throwIfNoEntry: false });
  if (!st) {
    return {
      exists: false,
      compatible: false,
      schemaVersion: null,
      supportedSchema,
      reason: 'template-missing',
      templatePath
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      exists: true,
      compatible: false,
      schemaVersion: null,
      supportedSchema,
      reason: 'template-not-regular-file',
      templatePath
    };
  }
  const compat = checkPortalTemplateCompatibility(fs.readFileSync(templatePath, 'utf8'), supportedSchema);
  return {
    exists: true,
    ...compat,
    templatePath
  };
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(2)} ${units[i]}`;
}

/**
 * 通用 JSON -> Gzip Level 9 + Base64 内联压缩器（小于阈值时保持明文，大对象显著瘦身 ~90%）
 */
export function compressJsonPayload(data, { thresholdBytes = DEFAULT_GZIP_THRESHOLD_BYTES, force = false } = {}) {
  const safeObj = data == null ? {} : data;
  const rawBuf = Buffer.from(JSON.stringify(safeObj), 'utf8');
  if (!force && rawBuf.length < thresholdBytes) {
    return { payload: safeObj, rawBytes: rawBuf.length, packedBytes: rawBuf.length, compressed: false };
  }
  const gzBuf = zlib.gzipSync(rawBuf, { level: 9 });
  const payload = { __gzipBase64: gzBuf.toString('base64') };
  return { payload, rawBytes: rawBuf.length, packedBytes: payload.__gzipBase64.length, compressed: true };
}

/**
 * 评估离线内联缩略图总预算并推算降质参数（纯函数，便于自动化单测）
 */
export function evaluateThumbBudget(thumbEntries = [], maxTotalBytes = DEFAULT_OFFLINE_THUMB_BUDGET_MB * 1024 * 1024, baseQuality = 72) {
  const totalBytes = thumbEntries.reduce((sum, e) => sum + Number(e?.bytes || 0), 0);
  if (!(maxTotalBytes > 0) || totalBytes <= maxTotalBytes) {
    return {
      totalBytes,
      maxTotalBytes,
      exceeded: false,
      recommendedQuality: baseQuality,
      ratio: maxTotalBytes > 0 ? totalBytes / maxTotalBytes : 0
    };
  }
  const ratio = maxTotalBytes / totalBytes;
  const recommendedQuality = Math.max(28, Math.min(baseQuality - 8, Math.round(baseQuality * Math.pow(ratio, 0.75))));
  return {
    totalBytes,
    maxTotalBytes,
    exceeded: true,
    recommendedQuality,
    ratio
  };
}

function recompressThumbsToTemp(thumbEntries, { quality, maxWidth = 720, maxHeight = 720 }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-thumb-budget-'));
  const inFile = path.join(tmpDir, 'in.json');
  const outFile = path.join(tmpDir, 'out.json');
  try {
    const tasks = thumbEntries.map((e, idx) => ({
      src: e.absPath,
      dst: path.join(tmpDir, `t-${idx}.jpg`),
      maxWidth,
      maxHeight,
      quality,
      force: true
    }));
    fs.writeFileSync(inFile, JSON.stringify({ tasks }), 'utf8');
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', HELPER_PS1,
        '-Action', 'thumbs',
        '-InputJson', inFile,
        '-OutputJson', outFile
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 32 * 1024 * 1024 }
    );
    const map = {};
    let totalBytes = 0;
    for (let i = 0; i < thumbEntries.length; i++) {
      const dst = tasks[i].dst;
      const srcBuf = fs.existsSync(dst) ? fs.readFileSync(dst) : fs.readFileSync(thumbEntries[i].absPath);
      map[thumbEntries[i].itemId] = `data:image/jpeg;base64,${srcBuf.toString('base64')}`;
      totalBytes += srcBuf.length;
    }
    return { thumbsMap: map, totalBytes };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export function buildHtml(template, {
  title,
  indexData,
  introsData,
  thumbsMap,
  meta,
  prepackedIndex,
  prepackedIntros,
  gzipIndexThresholdBytes = DEFAULT_GZIP_THRESHOLD_BYTES
}) {
  const indexPayload = prepackedIndex !== undefined
    ? prepackedIndex
    : compressJsonPayload(indexData, { thresholdBytes: gzipIndexThresholdBytes }).payload;
  const introsPayload = prepackedIntros !== undefined
    ? prepackedIntros
    : compressJsonPayload(introsData).payload;

  const indexJson = safeJsonForScript(indexPayload);
  const introsJson = safeJsonForScript(introsPayload);
  const thumbsJson = safeJsonForScript(thumbsMap);
  const metaJson = safeJsonForScript(meta);
  const safeTitle = escapeHtml(title);
  const values={__PORTAL_TITLE__:safeTitle,__LIBRARY_INDEX_JSON__:indexJson,__MANGA_INTROS_JSON__:introsJson,__MANGA_THUMBS_JSON__:thumbsJson,__PORTAL_META_JSON__:metaJson};
  return template.replace(/__PORTAL_TITLE__|__LIBRARY_INDEX_JSON__|__MANGA_INTROS_JSON__|__MANGA_THUMBS_JSON__|__PORTAL_META_JSON__/g,k=>values[k]);
}

function loadReadonlyUserMarksMap(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return {};
  try {
    const db = openLibraryDb(dbPath, { readonly: true });
    try {
      const list = db.listUserMarks();
      const map = {};
      for (const m of list) {
        if (isEffectiveUserMark(m)) {
          map[m.workKey] = m;
        }
      }
      return map;
    } finally {
      db.close();
    }
  } catch(error) {throw new Error('读取个人标注失败，已停止生成快照',{cause:error});
  }
}

export function runBuild({portalRoot=DEFAULT_PORTAL_ROOT,templateRoot=portalRoot,skipMirrors=false,quiet=false,projection=null}={}){
  const t0 = Date.now();
  const log = (...args) => { if (!quiet) console.log(...args); };
  const warn = (...args) => { if (!quiet) console.warn(...args); };

  const absRoot = path.resolve(portalRoot);
  const absTemplateRoot = path.resolve(templateRoot || absRoot);
  const configPath = path.join(absRoot, 'config.json');
  const templatePath = path.join(absTemplateRoot, 'template', 'portal.html');
  const indexPath = path.join(absRoot, 'data', 'library-index.json');
  const introsPath = path.join(absRoot, 'data', 'manga-intros.json');
  const dbPath = path.join(absRoot, 'data', 'library.db');
  const primaryHtmlPath = path.join(absRoot, '3.个人图书馆（纯离线备用版）.html');

  log('=== 个人图书馆离线门户构建开始（V2 Gzip 轻快照模式）===');
  if (!fs.existsSync(configPath)) {
    const examplePath = path.join(absRoot, 'config.example.json');
    const hint = fs.existsSync(examplePath) ? '（可先复制 config.example.json 为 config.json 并完成配置）' : '';
    throw new Error(`缺少必需文件：${configPath}${hint}`);
  }
  const hasInlineTemplate = typeof projection?.templateText === 'string';
  for (const p of projection ? (hasInlineTemplate ? [] : [templatePath]) : [templatePath, indexPath, introsPath]) {
    if (!fs.existsSync(p)) {
      throw new Error(`缺少必需文件：${p}`);
    }
  }

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  let template;
  let templateId;
  if (hasInlineTemplate) {
    template = projection.templateText;
    templateId = typeof projection.templateId === 'string' && projection.templateId
      ? projection.templateId.slice(0, 12)
      : hash(Buffer.from(template, 'utf8')).slice(0, 12);
  } else {
    const tplBuf = fs.readFileSync(templatePath);
    template = tplBuf.toString('utf8');
    templateId = hash(tplBuf).slice(0, 12);
  }
  const templateCompat = checkPortalTemplateCompatibility(template);
  if (!templateCompat.compatible) {
    const err = new Error(
      templateCompat.reason === 'template-schema-newer'
        ? `门户模板契约版本（${templateCompat.schemaVersion}）高于当前构建器支持上限（${templateCompat.supportedSchema}），已停止生成以避免写出残缺页面。`
        : '门户模板契约版本标注非法，已停止生成离线页面。'
    );
    err.code = 'PORTAL_TEMPLATE_SCHEMA_UNSUPPORTED';
    err.schemaVersion = templateCompat.schemaVersion;
    err.supportedSchema = templateCompat.supportedSchema;
    throw err;
  }
  const indexData = projection ? structuredClone(projection.index) : JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  if(config.libraryId && !indexPolicyMatches(indexData.policy,config))throw Error('隐私策略已改变，请先刷新目录');
  delete indexData.userMarks;
  const blocked = filterPublicCatalog(indexData,config);
  const allowed=new Set(indexData.items.map(i=>i.workKey));
  const ids=new Set(indexData.items.filter(i=>i.meta?.hasIntro).map(i=>i.id));
  const introsData=Object.fromEntries(Object.entries(projection ? projection.intros : JSON.parse(fs.readFileSync(introsPath,'utf8'))).filter(([k])=>ids.has(k)));
  const userMarks=Object.fromEntries(Object.entries(loadReadonlyUserMarksMap(dbPath)).filter(([k,m])=>
    allowed.has(k)&&(!m.lastTargetRel||!blocked('',m.lastTargetRel))));
  const enrichedIndexData={...indexData,userMarks};

  // 收集漫画缩略图并执行总预算护栏校验
  const thumbEntries = [];
  for (const item of enrichedIndexData.items || []) {
    const rel = item.meta && item.meta.thumbRelPath;
    if (!rel) continue;
    const abs=safeThumb(absRoot,rel);
    if (!fs.existsSync(abs)) continue;
    const st = fs.statSync(abs);
    thumbEntries.push({
      itemId: item.id,
      absPath: abs,
      ext: path.extname(abs).toLowerCase(),
      bytes: st.size
    });
  }

  const baseTitle = `${config.libraryTitle || '个人图书馆'} · 全媒体离线总览门户`;
  const indexPack = compressJsonPayload(enrichedIndexData);
  const introsPack = compressJsonPayload(introsData);

  // 加载画集纯文本轻元数据（不含图、经隐私/分级过滤后强制 Gzip Level 9 + Base64 打包）
  let galleryMetaLight = {};
  try {
    const galleryMetaStorage = resolveGalleryMetaStoragePaths(absRoot, config);
    if (galleryMetaStorage?.metadataFile) {
      const loadedGalleryMeta = loadGalleryMetadata(galleryMetaStorage.metadataFile, {
        strict: false,
        allowBakFallback: true
      });
      if (loadedGalleryMeta?.warning) {
        warn(`  - [画集元数据告警] ${loadedGalleryMeta.warning}`);
      }
      const diskUids = Array.from(new Set(['', ...(config.drives || []).map((d) => String(d?.diskUid || '').trim()).filter(Boolean)]));
      galleryMetaLight = extractOfflineGalleryMetadataLight(loadedGalleryMeta?.entries, { blocked, diskUids });
    }
  } catch (err) {
    warn(`  - [画集元数据告警] 读取画集外部元数据失败，已跳过离线内联：${err?.message || err}`);
    galleryMetaLight = {};
  }
  const galleryMetaCount = Object.keys(galleryMetaLight).length;
  const galleryMetaPack = galleryMetaCount > 0
    ? compressJsonPayload(galleryMetaLight, { force: true })
    : { payload: null, rawBytes: 0, packedBytes: 0, compressed: false };
  const offlineGalleryMetaFields = galleryMetaCount > 0
    ? { galleryMetadata: galleryMetaPack.payload, galleryMetadataCount: galleryMetaCount }
    : {};

  const budgetMB = Number(config.thumbnails?.offlineMaxInlineTotalMB ?? DEFAULT_OFFLINE_THUMB_BUDGET_MB);
  const baseQuality = Number(config.thumbnails?.quality || 88);
  const rawMaxW = Number(config.thumbnails?.maxWidth || 720);
  const rawMaxH = Number(config.thumbnails?.maxHeight || 720);
  const htmlOverheadBytes = Buffer.byteLength(template, 'utf8') + (indexPack.packedBytes || 0) + (introsPack.packedBytes || 0) + (galleryMetaPack.packedBytes || 0) + 128 * 1024;
  // Base64 编码会使二进制缩略图体积膨胀约 4/3，扣掉 HTML 与索引自身开销后再留安全余量
  const maxInlineBinaryBytes = budgetMB > 0
    ? Math.max(512 * 1024, Math.floor((budgetMB * 1024 * 1024 - htmlOverheadBytes) * 0.72))
    : 0;
  const budgetEval = evaluateThumbBudget(thumbEntries, maxInlineBinaryBytes, baseQuality);

  let thumbsMap = {};
  let thumbBytes = 0;
  const thumbCount = thumbEntries.length;

  if (budgetEval.exceeded && thumbEntries.length > 0) {
    const scale = Math.max(0.45, Math.min(0.85, Math.sqrt(budgetEval.ratio * 1.15)));
    let offlineW = Math.max(320, Math.min(560, Math.round(rawMaxW * scale)));
    let offlineH = Math.max(320, Math.min(560, Math.round(rawMaxH * scale)));
    let offlineQ = Math.max(56, Math.min(78, budgetEval.recommendedQuality));
    warn(
      `  - [预算告警] 离线内联漫画封面原图合计 ${formatBytes(budgetEval.totalBytes)}，超出离线内联净预算 ${formatBytes(maxInlineBinaryBytes)}；正仅对离线副本调整为 ${offlineW}x${offlineH} Q${offlineQ}（原始高清缩略图不受影响）...`
    );
    try {
      let recompressed = recompressThumbsToTemp(thumbEntries, {
        quality: offlineQ,
        maxWidth: offlineW,
        maxHeight: offlineH
      });
      if (maxInlineBinaryBytes > 0 && recompressed.totalBytes > maxInlineBinaryBytes) {
        const ratio2 = maxInlineBinaryBytes / recompressed.totalBytes;
        offlineW = Math.max(280, Math.round(offlineW * Math.max(0.65, Math.sqrt(ratio2))));
        offlineH = Math.max(280, Math.round(offlineH * Math.max(0.65, Math.sqrt(ratio2))));
        offlineQ = Math.max(42, Math.round(offlineQ * Math.max(0.7, ratio2)));
        recompressed = recompressThumbsToTemp(thumbEntries, {
          quality: offlineQ,
          maxWidth: offlineW,
          maxHeight: offlineH
        });
      }
      thumbsMap = recompressed.thumbsMap;
      thumbBytes = recompressed.totalBytes;
    } catch (err) {
      warn(`  - [预算告警] 离线降质失败，回退原图内联：${err.message}`);
    }
  }

  if (Object.keys(thumbsMap).length === 0) {
    for (const e of thumbEntries) {
      const buf = fs.readFileSync(e.absPath);
      const mime = e.ext === '.png' ? 'image/png' : (e.ext === '.webp' ? 'image/webp' : 'image/jpeg');
      thumbsMap[e.itemId] = `data:${mime};base64,${buf.toString('base64')}`;
      thumbBytes += buf.length;
    }
  }

  const serverUrl='http://127.0.0.1:'+(Number(config.server?.port)||18420);

  // 1. 在内存完整构建主场离线门户 HTML 并前置校验预算（超限零磁盘写入）
  const generatorCodeId = projection?.generatorCodeId || computeServerCodeFingerprint(DEFAULT_PORTAL_ROOT);
  const targetCodeId = projection?.targetCodeId || computeServerCodeFingerprint(absRoot);
  const versions = {
    appVersion: APP_VERSION,
    codeId: targetCodeId !== 'no-scripts' ? targetCodeId : generatorCodeId,
    generatorCodeId,
    templateId,
    templateSchema: templateCompat.schemaVersion,
    generationId: indexData.generationId || null
  };
  const primaryHtml = buildHtml(template, {
    title: baseTitle,
    indexData: enrichedIndexData,
    introsData,
    prepackedIndex: indexPack.payload,
    prepackedIntros: introsPack.payload,
    thumbsMap,
    meta: {
      ...versions,
      ...offlineGalleryMetaFields,
      isMirror: false,
      serverUrl,
      readOnly: true,
      builtAt: new Date().toISOString()
    }
  });
  const primarySize = Buffer.byteLength(primaryHtml);
  if (budgetMB > 0 && primarySize > budgetMB * 1024 * 1024) {
    throw new Error('离线文件超过配置预算，已保留上版');
  }
  const primaryOutput = [primaryHtmlPath, primaryHtml];

  // 2. 外部只读镜像预构建（彻底解耦：任一镜像路径非法或超预算仅记入 mirrorResults 告警，绝不连坐主馆）
  const mirrorOutputs = [];
  const mirrorResults = [];
  const protectedMirrorTargets = new Set([
    path.resolve(primaryHtmlPath).toLowerCase(),
    path.resolve(absRoot, 'template', 'portal.html').toLowerCase(),
    path.resolve(absRoot, 'template', 'pdf-viewer.html').toLowerCase()
  ]);
  const seenMirrorTargets = new Set();

  if (!skipMirrors) {
    for (const mirrorPath of config.offlineMirrorPaths || []) {
      if (!mirrorPath) continue;
      if (typeof mirrorPath !== 'string' || path.extname(mirrorPath).toLowerCase() !== '.html' || !path.isAbsolute(mirrorPath)) {
        mirrorResults.push({ path: String(mirrorPath), ok: false, error: '离线镜像路径不合法' });
        continue;
      }
      const normKey = path.resolve(mirrorPath).toLowerCase();
      if (protectedMirrorTargets.has(normKey) || seenMirrorTargets.has(normKey)) {
        mirrorResults.push({ path: mirrorPath, ok: false, error: '离线镜像路径冲突' });
        continue;
      }
      seenMirrorTargets.add(normKey);
      try {
        const mirrorHtml = buildHtml(template, {
          title: `${config.libraryTitle || '个人图书馆'} · 离线快照`,
          indexData: enrichedIndexData,
          introsData,
          prepackedIndex: indexPack.payload,
          prepackedIntros: introsPack.payload,
          thumbsMap,
          meta: {
            ...versions,
            ...offlineGalleryMetaFields,
            isMirror: true,
            serverUrl,
            readOnly: true,
            builtAt: new Date().toISOString()
          }
        });
        const sz = Buffer.byteLength(mirrorHtml);
        if (budgetMB > 0 && sz > budgetMB * 1024 * 1024) {
          mirrorResults.push({ path: mirrorPath, ok: false, error: '离线镜像超过配置预算，已保留上版' });
          continue;
        }
        mirrorOutputs.push([mirrorPath, mirrorHtml, sz]);
      } catch (err) {
        mirrorResults.push({ path: mirrorPath, ok: false, error: err?.message || '镜像构建失败' });
      }
    }
  }

  if (projection) {
    if (projection.returnDetails) {
      return {
        primaryOutput,
        primarySize,
        mirrorOutputs,
        mirrorResults,
        templateId,
        templateSchema: templateCompat.schemaVersion
      };
    }
    return [primaryOutput, ...mirrorOutputs.map(([p, h]) => [p, h])];
  }

  // 独立 runBuild 模式：主 HTML 先原子落盘，外部镜像随后尽力同步（绝不回滚主 HTML）
  commitPublication(absRoot, [primaryOutput]);
  for (const [mirrorPath, mirrorHtml, sz] of mirrorOutputs) {
    try {
      const st = fs.lstatSync(mirrorPath, { throwIfNoEntry: false });
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        throw new Error('离线镜像目标不是普通文件');
      }
      writeFileAtomic(mirrorPath, mirrorHtml, 'utf8');
      mirrorResults.push({ path: mirrorPath, ok: true, size: sz });
    } catch (err) {
      mirrorResults.push({ path: mirrorPath, ok: false, error: err?.message || String(err) });
      warn(`  - [镜像告警] 外部离线镜像同步失败（不影响主馆）：${mirrorPath} -> ${err?.message || err}`);
    }
  }
  const okMirrorCount = mirrorResults.filter((r) => r.ok).length;
  log(`已发布主页面及 ${okMirrorCount}/${mirrorResults.length} 个镜像。`);

  const idxNote = indexPack.compressed
    ? `｜索引压缩 ${formatBytes(indexPack.rawBytes)} -> ${formatBytes(indexPack.packedBytes)}`
    : '';
  const introNote = introsPack.compressed
    ? `｜漫画介绍压缩 ${formatBytes(introsPack.rawBytes)} -> ${formatBytes(introsPack.packedBytes)}`
    : '';
  const galleryMetaNote = galleryMetaCount > 0
    ? `｜画集轻元数据 ${galleryMetaCount} 本 ${formatBytes(galleryMetaPack.rawBytes)} -> ${formatBytes(galleryMetaPack.packedBytes)}`
    : '';
  log(
    `=== 构建完成（耗时 ${((Date.now() - t0) / 1000).toFixed(2)} 秒｜内联封面 ${thumbCount} 张，合计 ${formatBytes(thumbBytes)}${idxNote}${introNote}${galleryMetaNote}）===`
  );

  return {
    primaryHtmlPath,
    primarySize,
    mirrorResults,
    indexPack,
    introsPack,
    galleryMetaPack,
    galleryMetaCount,
    thumbCount,
    thumbBytes,
    budgetEval
  };
}

function main() {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--portal-root' && args[i + 1]) opts.portalRoot = args[++i];
    else if (args[i] === '--skip-mirrors') opts.skipMirrors = true;
  }
  const release=lockHomes([opts.portalRoot||DEFAULT_PORTAL_ROOT]);
  try{const res=runBuild(opts);if(res.mirrorResults.some(r=>!r.ok))throw Error('镜像未全部发布');}finally{release()}
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  try {
    main();
  } catch (err) {
    console.error(`[错误] ${err?.message || err}`);
    process.exit(1);
  }
}
