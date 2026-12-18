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
import {escapeHtml,safeJsonForScript,writeFileAtomic,isPrivacyPath} from './lib-utils.mjs';
import {indexPolicyMatches,publishable,safeThumb,lockHomes} from './guard.mjs';
import { openLibraryDb, isEffectiveUserMark } from './db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORTAL_ROOT = path.resolve(__dirname, '..');
const HELPER_PS1 = path.join(__dirname, 'win-helper.ps1');

export const DEFAULT_GZIP_THRESHOLD_BYTES = 32 * 1024;
export const DEFAULT_OFFLINE_THUMB_BUDGET_MB = 12;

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

export function runBuild({portalRoot=DEFAULT_PORTAL_ROOT,templateRoot=portalRoot,skipMirrors=false,quiet=false}={}){
  const t0 = Date.now();
  const log = (...args) => { if (!quiet) console.log(...args); };
  const warn = (...args) => { if (!quiet) console.warn(...args); };

  const absRoot = path.resolve(portalRoot);
  const configPath = path.join(absRoot, 'config.json');
  const templatePath=path.join(templateRoot,'template','portal.html');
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
  for (const p of [templatePath, indexPath, introsPath]) {
    if (!fs.existsSync(p)) {
      throw new Error(`缺少必需文件：${p}`);
    }
  }

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  const template = fs.readFileSync(templatePath, 'utf8');
  const indexData = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  if(config.libraryId && !indexPolicyMatches(indexData.policy,config))throw Error('隐私策略已改变，请先刷新目录');
  delete indexData.userMarks;
  indexData.items=(indexData.items||[]).filter(it=>publishable(it,config));
  const allowed=new Set(indexData.items.map(i=>i.workKey));
  const ids=new Set(indexData.items.filter(i=>i.meta?.hasIntro).map(i=>i.id));
  const introsData=Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(introsPath,'utf8'))).filter(([k])=>ids.has(k)));
  const userMarks=Object.fromEntries(Object.entries(loadReadonlyUserMarksMap(dbPath)).filter(([k,m])=>allowed.has(k)&&(!m.lastTargetRel||!isPrivacyPath(path.resolve('C:/',m.lastTargetRel),config.privacy))));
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

  const budgetMB = Number(config.thumbnails?.offlineMaxInlineTotalMB ?? DEFAULT_OFFLINE_THUMB_BUDGET_MB);
  const baseQuality = Number(config.thumbnails?.quality || 88);
  const rawMaxW = Number(config.thumbnails?.maxWidth || 720);
  const rawMaxH = Number(config.thumbnails?.maxHeight || 720);
  const htmlOverheadBytes = Buffer.byteLength(template, 'utf8') + (indexPack.packedBytes || 0) + (introsPack.packedBytes || 0) + 128 * 1024;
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

  // 1. 生成主场离线门户 HTML（原子落盘）
  const primaryHtml = buildHtml(template, {
    title: baseTitle,
    indexData: enrichedIndexData,
    introsData,
    prepackedIndex: indexPack.payload,
    prepackedIntros: introsPack.payload,
    thumbsMap,
    meta: {
      isMirror: false,
      serverUrl,
      readOnly:true,
      builtAt: new Date().toISOString()
    }
  });
  if(budgetMB>0 && Buffer.byteLength(primaryHtml)>budgetMB*1024*1024)throw Error('离线文件超过配置预算，已保留上版');
  writeFileAtomic(primaryHtmlPath, primaryHtml, 'utf8');
  const primarySize = fs.statSync(primaryHtmlPath).size;
  log(`  - 已生成主场门户：${primaryHtmlPath} (${formatBytes(primarySize)})`);

  // 2. 同步本机离线快照镜像（原子落盘）
  const mirrorResults = [];
  if (!skipMirrors) {
    for (const mirrorPath of config.offlineMirrorPaths || []) {
      if(!mirrorPath)continue;
      if(path.extname(mirrorPath).toLowerCase()!=='.html'||!path.isAbsolute(mirrorPath))throw Error('离线镜像路径不合法');
      try {
        const mirrorHtml = buildHtml(template, {
          title: `${config.libraryTitle || '个人图书馆'} · 离线快照`,
          indexData: enrichedIndexData,
          introsData,
          prepackedIndex: indexPack.payload,
          prepackedIntros: introsPack.payload,
          thumbsMap,
          meta: {
            isMirror: true,
            serverUrl,
          readOnly:true,
            builtAt: new Date().toISOString()
          }
        });
        writeFileAtomic(mirrorPath, mirrorHtml, 'utf8');
        const sz = fs.statSync(mirrorPath).size;
        mirrorResults.push({ path: mirrorPath, ok: true, size: sz });
        log(`  - 已同步本机离线快照：${mirrorPath} (${formatBytes(sz)})`);
      } catch (err) {
        mirrorResults.push({ path: mirrorPath, ok: false, error: err.message });
        warn(`  - [警告] 同步快照失败 (${mirrorPath}): ${err.message}`);
      }
    }
  }

  const idxNote = indexPack.compressed
    ? `｜索引压缩 ${formatBytes(indexPack.rawBytes)} -> ${formatBytes(indexPack.packedBytes)}`
    : '';
  const introNote = introsPack.compressed
    ? `｜漫画介绍压缩 ${formatBytes(introsPack.rawBytes)} -> ${formatBytes(introsPack.packedBytes)}`
    : '';
  log(
    `=== 构建完成（耗时 ${((Date.now() - t0) / 1000).toFixed(2)} 秒｜内联封面 ${thumbCount} 张，合计 ${formatBytes(thumbBytes)}${idxNote}${introNote}）===`
  );

  return {
    primaryHtmlPath,
    primarySize,
    mirrorResults,
    indexPack,
    introsPack,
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
