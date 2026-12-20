import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLibraryDb } from './db.mjs';
import { LibraryScanner } from './scan.mjs';
import { runBuild, checkPortalTemplateCompatibility } from './build-portal.mjs';
import { commitPublication, writeFileAtomic, cleanupStalePublicationArtifacts } from './lib-utils.mjs';
import { APP_VERSION, computeServerCodeFingerprint, hash, canonicalPolicyKey, isDiskPolicyValid, isDiskPolicyOutdated, publishable, tieLibrary, lockHomes } from './guard.mjs';

const __filename = fileURLToPath(import.meta.url);
const lastPublishResults = new Map();

export function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); }

export function getLastPublishResult(root) {
  if (!root) return null;
  return lastPublishResults.get(path.resolve(root).toLowerCase()) || null;
}

export function findPolicyOutdatedDisks(root) {
  const absRoot = path.resolve(root);
  const cfgPath = path.join(absRoot, 'config.json');
  const dbFile = path.join(absRoot, 'data', 'library.db');
  if (!fs.existsSync(cfgPath) || !fs.existsSync(dbFile)) return [];
  const cfg = readJson(cfgPath);
  const db = openLibraryDb(dbFile, { readonly: true });
  try {
    tieLibrary(db, cfg);
    return db.listDisks()
      .filter((d) => isDiskPolicyOutdated(db, d.diskUid, cfg))
      .map((d) => ({
        diskUid: d.diskUid,
        displayCode: d.displayCode || '',
        label: d.label || d.diskUid,
        isOnline: Boolean(d.isOnline),
        reason: 'policy-changed'
      }));
  } finally {
    db.close();
  }
}

function mirrorsUpToDate(receiptData, desiredMirrors) {
  if (!desiredMirrors.length) return true;
  const recorded = Array.isArray(receiptData?.mirrors) ? receiptData.mirrors : null;
  if (!recorded) return false;
  const okSet = new Set(
    recorded
      .filter((m) => m && m.ok && typeof m.path === 'string')
      .map((m) => path.resolve(m.path).toLowerCase())
  );
  for (const mp of desiredMirrors) {
    if (typeof mp !== 'string' || !path.isAbsolute(mp) || path.extname(mp).toLowerCase() !== '.html') {
      return false;
    }
    const key = path.resolve(mp).toLowerCase();
    if (!okSet.has(key) || !fs.existsSync(mp)) return false;
  }
  return true;
}

function syncExternalMirrors(mirrorOutputs, initialMirrorResults = []) {
  const mirrorResults = [...initialMirrorResults];
  for (const [mirrorPath, mirrorHtml, sz] of mirrorOutputs) {
    try {
      const st = fs.lstatSync(mirrorPath, { throwIfNoEntry: false });
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        throw new Error('离线镜像目标不是普通文件');
      }
      writeFileAtomic(mirrorPath, mirrorHtml, 'utf8');
      mirrorResults.push({ path: mirrorPath, ok: true, size: sz ?? Buffer.byteLength(mirrorHtml) });
    } catch (err) {
      mirrorResults.push({ path: mirrorPath, ok: false, error: err?.message || String(err) });
    }
  }
  return mirrorResults;
}

// 轻量 3 步发布：内存全量预构并前置校验预算（零盘改）-> 主馆 5 件套原子切换（published.json 末步提交）-> 外部镜像尽力同步（绝不连坐主馆）
export function publish(root, { mirror = false, templateRoot = root, mounts = null, detailed = false } = {}) {
  const absRoot = path.resolve(root);
  const absTemplateRoot = path.resolve(templateRoot || absRoot);
  const cfg = readJson(path.join(absRoot, 'config.json'));
  if (cfg.categories !== undefined && !Array.isArray(cfg.categories)) {
    throw Error('配置格式非法：categories 必须为数组');
  }
  const data = path.join(absRoot, 'data');
  const dbFile = path.join(data, 'library.db');
  const tplFile = path.join(absTemplateRoot, 'template', 'portal.html');
  if (!fs.existsSync(dbFile)) throw Error('缺少馆藏数据库（data/library.db），无法发布目录');
  if (!fs.existsSync(tplFile)) throw Error('缺少门户模板（template/portal.html），无法发布目录');

  // 仅读取 1 次模板并完成契约校验与 12 位 templateId 统一计算
  const tplBuf = fs.readFileSync(tplFile);
  const tplStatBefore = fs.statSync(tplFile);
  const templateText = tplBuf.toString('utf8');
  const tplCompat = checkPortalTemplateCompatibility(templateText);
  if (!tplCompat.compatible) {
    const err = new Error(
      tplCompat.reason === 'template-schema-newer'
        ? `门户模板契约版本（${tplCompat.schemaVersion}）高于当前构建器支持上限（${tplCompat.supportedSchema}），已停止发布以避免写出残缺页面。`
        : '门户模板契约版本标注非法，已停止发布。'
    );
    err.code = 'PORTAL_TEMPLATE_SCHEMA_UNSUPPORTED';
    err.schemaVersion = tplCompat.schemaVersion;
    err.supportedSchema = tplCompat.supportedSchema;
    throw err;
  }
  const templateId = hash(tplBuf).slice(0, 12);

  const db = openLibraryDb(dbFile, { readonly: true });
  const ix = path.join(data, 'library-index.json');
  const introFile = path.join(data, 'manga-intros.json');
  const receipt = path.join(data, 'published.json');
  const html = path.join(absRoot, '3.个人图书馆（纯离线备用版）.html');
  const mdPath = path.join(absRoot, '4.全馆目录清单.md');

  let items, disks, intros = {}, marks, rev, stats = {};
  const policy = canonicalPolicyKey(cfg);
  try {
    tieLibrary(db, cfg);
    db.db.exec('BEGIN');
    disks = db.listDisks();
    const uidAllowed = new Set(disks.filter((d) => isDiskPolicyValid(db, d.diskUid, cfg)).map((d) => d.diskUid));
    const allIntro = db.getAllMangaIntros();
    items = db.queryItems({ mountMap: mounts }).filter((r) => uidAllowed.has(r.diskUid) && publishable(r, cfg)).map((r) => {
      const { itemId, updatedAtMs, thumbRelPath, companions, hasIntro, userMark, sortOrder, ...it } = r;
      Object.assign(it, {
        group: r.meta.group || '',
        fileCount: r.meta.fileCount ?? (r.type === 'file' ? 1 : null),
        localizedFromDesktopIni: !!r.meta.localizedFromDesktopIni
      });
      if (r.hasIntro && allIntro[r.workKey]?.itemId === itemId) intros[itemId] = allIntro[r.workKey].introText;
      return { ...it, sortOrder };
    }).sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    marks = db.listUserMarks();
    rev = disks.map((d) => [d.diskUid, d.lastScanAtMs, d.isOnline, d.displayCode]);
    db.db.exec('COMMIT');
  } finally {
    db.close();
  }

  const generatorCodeId = computeServerCodeFingerprint(path.resolve(path.dirname(__filename), '..'));
  const targetCodeId = computeServerCodeFingerprint(absRoot);
  // generationId 剔除运行端 codeId，彻底杜绝双端交替发布无限乒乓重打 HTML
  const generationId = hash(JSON.stringify([APP_VERSION, policy, rev, items, intros, marks, templateId, cfg.libraryTitle, cfg.server]));

  const coreFiles = [ix, introFile, html, mdPath];
  const desiredMirrors = mirror ? (cfg.offlineMirrorPaths || []).filter(Boolean) : [];
  const hasLegacyPending = fs.existsSync(path.join(data, '.publication-pending.json'));

  if (!hasLegacyPending && fs.existsSync(receipt) && coreFiles.every((p) => fs.existsSync(p))) {
    try {
      const r = readJson(receipt);
      if (
        r.generationId === generationId &&
        Array.isArray(r.checksums) &&
        r.checksums.length === coreFiles.length &&
        JSON.stringify(r.checksums) === JSON.stringify(coreFiles.map((f) => hash(fs.readFileSync(f)))) &&
        (!mirror || mirrorsUpToDate(r, desiredMirrors))
      ) {
        cleanupStalePublicationArtifacts(absRoot);
        const skippedResult = {
          published: false,
          coreOk: true,
          mirrorResults: mirror
            ? desiredMirrors.map((mp) => ({ path: mp, ok: true, skipped: true }))
            : [],
          generationId
        };
        lastPublishResults.set(absRoot.toLowerCase(), skippedResult);
        return detailed ? skippedResult : false;
      }
    } catch {}
  }

  try { stats = readJson(ix).summary || {}; } catch {}
  const tally = (rows, get) => {
    const t = Object.create(null);
    for (const it of rows) {
      const k = get(it);
      t[k] = (t[k] || 0) + 1;
    }
    return t;
  };
  const sum = (rows, key) => rows.reduce((n, x) => n + (x[key] || 0), 0);
  const drives = disks.map((d) => {
    const actual = mounts?.get(d.diskUid);
    const ready = mounts ? !!actual : d.isOnline;
    return {
      ...d,
      id: actual?.length === 3 ? actual[0] : d.displayCode,
      root: actual || d.lastMountRoot,
      ready,
      isOnline: ready,
      offlineSnapshot: !ready,
      usedPercent: d.totalBytes ? Number((d.usedBytes * 100 / d.totalBytes).toFixed(2)) : 0,
      retainedItemCount: ready ? 0 : items.filter((i) => i.diskUid === d.diskUid).length
    };
  });
  const categories = (cfg.categories || []).map(({ sources, ...c }) => {
    const group = items.filter((it) => it.categoryId === c.id);
    return {
      ...c,
      browseMode: c.browseMode || 'tree',
      itemCount: group.length,
      totalSizeBytes: sum(group, 'sizeBytes'),
      driveCounts: tally(group, (i) => i.drive),
      subCategories: Object.entries(tally(group, (i) => i.subCategory || '其他')).map(([name, count]) => ({ name, count }))
    };
  }).sort((a, b) => a.order - b.order);
  const video = items.filter((i) => i.categoryId === 'video');
  const anime = video.filter((i) => i.subCategory === '动漫' && !i.pinned);
  const manga = items.filter((i) => i.categoryId === 'manga' && !i.pinned);
  const summary = {
    ...stats,
    totalItems: items.length,
    totalCategories: categories.length,
    totalUsedBytes: sum(drives, 'usedBytes'),
    totalFreeBytes: sum(drives, 'freeBytes'),
    totalCapacityBytes: sum(drives, 'totalBytes'),
    offlineDriveIds: drives.filter((d) => !d.ready).map((d) => d.id),
    retainedOfflineItemCount: items.filter((i) => i.offlineSnapshot).length,
    desktopIniLocalizedCount: items.filter((i) => i.localizedFromDesktopIni).length,
    highlights: {
      movies: video.filter((i) => i.subCategory === '电影').length,
      tvShows: video.filter((i) => i.subCategory === '电视剧').length,
      animeTotal: anime.length,
      animeByDrive: tally(anime, (i) => i.drive),
      collectedVideos: video.filter((i) => i.subCategory?.startsWith('收藏的视频')).length,
      mangaWorks: manga.length,
      mangaWithCover: manga.filter((i) => i.meta.hasCover).length,
      mangaWithIntro: manga.filter((i) => i.meta.hasIntro).length,
      musicTracks: items.filter((i) => i.categoryId === 'music').length
    }
  };

  // 阶段 1：内存完整预构并前置校验预算（失败零磁盘写入）
  const now = new Date();
  const payload = {
    generationId,
    policy,
    schemaVersion: '2.1.0',
    generatedAt: now.toISOString(),
    generatedAtLocal: now.toLocaleString('sv-SE'),
    libraryTitle: cfg.libraryTitle || '个人图书馆',
    drives,
    categories,
    summary,
    items
  };
  const introsJson = JSON.stringify(intros);
  const payloadJson = JSON.stringify(payload);
  const md = LibraryScanner.prototype.renderMarkdown(payload);
  const built = runBuild({
    portalRoot: absRoot,
    templateRoot: absTemplateRoot,
    skipMirrors: !mirror,
    quiet: true,
    projection: {
      index: payload,
      intros,
      templateText,
      templateId,
      templateSchema: tplCompat.schemaVersion,
      targetCodeId,
      generatorCodeId,
      returnDetails: true
    }
  });

  // 仅当模板文件 stat 变化时才重读校验，零无意义 10MB 重读与重哈希
  const tplStatAfter = fs.statSync(tplFile);
  if (tplStatAfter.size !== tplStatBefore.size || tplStatAfter.mtimeMs !== tplStatBefore.mtimeMs) {
    if (hash(fs.readFileSync(tplFile)).slice(0, 12) !== templateId) {
      throw Error('模板在生成时已变化，已保留上版。');
    }
  }

  // 阶段 2：主馆 5 件套轻原子切换（每件内存仅算 1 次 SHA-256，published.json 末步提交）
  const coreOutputs = [
    [introFile, introsJson],
    [ix, payloadJson],
    [mdPath, md],
    built.primaryOutput
  ];
  const checksumByPath = new Map(coreOutputs.map(([f, content]) => [f, hash(content)]));
  const receiptData = {
    generationId,
    appVersion: APP_VERSION,
    codeId: targetCodeId !== 'no-scripts' ? targetCodeId : generatorCodeId,
    generatorCodeId,
    templateId,
    templateSchema: tplCompat.schemaVersion,
    at: now.toISOString(),
    count: items.length,
    checksums: coreFiles.map((f) => checksumByPath.get(f))
  };
  commitPublication(absRoot, [...coreOutputs, [receipt, JSON.stringify(receiptData)]]);

  // 阶段 3：外部镜像解耦尽力同步（单镜像失败仅记录 mirrorResults 告警，绝不回滚主馆、绝不阻断服务）
  const mirrorResults = mirror
    ? syncExternalMirrors(built.mirrorOutputs, built.mirrorResults)
    : [];
  if (mirror && mirrorResults.length > 0) {
    const receiptWithMirrors = {
      ...receiptData,
      mirrors: mirrorResults.map((r) => ({ path: r.path, ok: Boolean(r.ok), ...(r.error ? { error: r.error } : {}) }))
    };
    try {
      writeFileAtomic(receipt, JSON.stringify(receiptWithMirrors), 'utf8');
    } catch {
      // 回执附加镜像状态写入失败不得影响已提交的主馆核心件
    }
  }

  const finalResult = {
    published: true,
    coreOk: true,
    mirrorResults,
    generationId
  };
  lastPublishResults.set(absRoot.toLowerCase(), finalResult);
  return detailed ? finalResult : true;
}

export function publishDetailed(root, options = {}) {
  return publish(root, { ...options, detailed: true });
}

/**
 * 在独立子进程中异步执行 publish()，把 Gzip 压缩与大文件落盘完全移出常驻服务主线程
 */
export function publishAsync(root, { mirror = false, templateRoot = root, mounts = null, withLock = true, timeoutMs = 300000, detailed = false } = {}) {
  const absRoot = path.resolve(root);
  const absTemplateRoot = path.resolve(templateRoot || root);
  const args = [__filename, '--publish', '--root', absRoot, '--template-root', absTemplateRoot];
  if (mirror) args.push('--mirror');
  if (withLock) args.push('--lock');
  if (mounts instanceof Map) {
    args.push('--mounts-json', JSON.stringify(Array.from(mounts.entries())));
  }
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd: absRoot, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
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
          if (parsed?.code) outErr.code = parsed.code;
          reject(outErr);
          return;
        }
        if (parsed && parsed.ok) {
          const detailObj = {
            published: Boolean(parsed.published),
            coreOk: parsed.coreOk !== false,
            mirrorResults: Array.isArray(parsed.mirrorResults) ? parsed.mirrorResults : [],
            generationId: parsed.generationId || null
          };
          lastPublishResults.set(absRoot.toLowerCase(), detailObj);
          resolve(detailed ? detailObj : detailObj.published);
          return;
        }
        reject(new Error(parsed?.error || '异步发布子进程未返回有效回执'));
      }
    );
  });
}

export function publishAsyncDetailed(root, options = {}) {
  return publishAsync(root, { ...options, detailed: true });
}

function runCli() {
  const argv = process.argv.slice(2);
  if (!argv.includes('--publish')) return;
  let root = '';
  let templateRoot = '';
  let mirror = false;
  let withLock = false;
  let mounts = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) root = argv[++i];
    else if (a === '--template-root' && argv[i + 1]) templateRoot = argv[++i];
    else if (a === '--mirror') mirror = true;
    else if (a === '--lock') withLock = true;
    else if (a === '--mounts-json' && argv[i + 1]) {
      const pairs = JSON.parse(argv[++i]);
      if (Array.isArray(pairs)) mounts = new Map(pairs);
    }
  }
  if (!root) throw new Error('缺少 --root 参数');
  const absRoot = path.resolve(root);
  const absTemplateRoot = templateRoot ? path.resolve(templateRoot) : absRoot;
  const release = withLock ? lockHomes([absRoot]) : () => {};
  try {
    const result = publish(absRoot, { mirror, templateRoot: absTemplateRoot, mounts, detailed: true });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
  } finally {
    release();
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  try {
    runCli();
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err), statusCode: err?.statusCode || 0, code: err?.code || '' })}\n`);
    process.exit(1);
  }
}
