/**
 * 个人图书馆 V2.2 画廊工作台自动化单测
 * 覆盖：
 * 1) 零依赖图片头尺寸探测（PNG / JPEG + EXIF Orientation 旋转 / GIF / BMP / WebP）
 * 2) ArtStation 分类归属、福利向锁定、早期封存箱与暂存区隔离
 * 3) 画师作品集一等展区（直览 ZIP 画集 / 多卷 .7z 归档合集 / 普通画师目录）
 * 4) 服务端画廊 API 安全门禁（403）、缩略图缓存、原图直出、单图/批量打标、JSON 导入与隐私隔离
 * 5) 画廊标注存入 user_marks 不污染主馆 /api/marks 与离线快照，且双栖同步两端无损互通
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  GALLERY_INDEX_SCHEMA,
  probeImageDimensionsFromBuffer,
  classifyGalleryRelSegments,
  isArtistsCollectionTopDir,
  computeResolutionTier,
  computeOrientation,
  scanGalleryIndex,
  readArtistCollectionPages,
  buildGalleryAssetWorkKey,
  buildArtistPageWorkKey,
  parseArtistPageWorkKey,
  lookupArtistCollectionByKey,
  buildGalleryLookup,
  filterGalleryIndexForLockedView,
  resolveGalleryMetaStoragePaths,
  loadGalleryMetadata,
  readGalleryMetadataStore,
  updateGalleryMetadataEntry,
  chooseGalleryMetadataEntry,
  mergeGalleryMetadataLWW,
  syncGalleryMetadataFiles,
  recoverGalleryMetadata,
  detectGalleryCoverFormat,
  writeGalleryCoverFile,
  readGalleryCoverFile
} from './gallery.mjs';
import {
  extractOfflineGalleryMetadataLight,
  runBuild
} from './build-portal.mjs';
import {
  isSafeWeScenePreviewRelPath,
  checkWorkbenchCoverage,
  workbenchPathFilter,
  publishable,
  legacyPolicyKey,
  canonicalPolicyKey,
  indexPolicyMatches,
  isDiskPolicyValid,
  isDiskPolicyOutdated,
  upgradeDiskPolicyCanonicalIfEquivalent,
  resolveSourceDiskUid,
  buildWorkbenchFallbackMountMap,
  resolveWorkbenchSourceRoot
} from './guard.mjs';
import {
  isMatureVaultPath,
  isMatureVaultRelPath,
  findMatchingHiddenAllowedRoot,
  buildMatureVaultCatalog,
  getVaultCatalog
} from './vault.mjs';
import { scanBooksIndex } from './books.mjs';
import { createServer, ensureAsciiWallpaperProjectPath } from './server.mjs';
import { buildFfmpegCaptureArgs, setVirtualDisplayActive } from './we-capture.mjs';
import { openLibraryDb } from './db.mjs';
import { publish } from './projection.mjs';
import { createNewDiskIdentity, writeDiskIdentity } from './disk-id.mjs';
import { getOrCreateLocalToken } from './lib-utils.mjs';

function makePngBuffer(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpegHeaderBuffer(width, height, orientation = 1) {
  const app1Payload = Buffer.alloc(32);
  app1Payload.write('Exif\0\0', 0, 'ascii');
  app1Payload.write('II', 6, 'ascii');
  app1Payload.writeUInt16LE(42, 8);
  app1Payload.writeUInt32LE(8, 10);
  app1Payload.writeUInt16LE(1, 14); // 1 IFD entry
  app1Payload.writeUInt16LE(0x0112, 16); // Orientation tag
  app1Payload.writeUInt16LE(3, 18); // SHORT
  app1Payload.writeUInt32LE(1, 20);
  app1Payload.writeUInt16LE(orientation, 24);

  const app1 = Buffer.alloc(4 + app1Payload.length);
  app1[0] = 0xff; app1[1] = 0xe1;
  app1.writeUInt16BE(app1Payload.length + 2, 2);
  app1Payload.copy(app1, 4);

  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof0, Buffer.from([0xff, 0xd9])]);
}

function makeStoredZip(entries) {
  // 最小无压缩 STORE ZIP 构造器（带 CRC32）
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const dataBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data || '');
    const crc = crc32(dataBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(0, 8);      // STORE
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, dataBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('V2.2-G1 图片头尺寸探测（PNG / JPEG EXIF 旋转 / GIF / BMP / 分辨率与方向分级）', () => {
  assert.deepEqual(probeImageDimensionsFromBuffer(makePngBuffer(3840, 2160)), { width: 3840, height: 2160 });
  assert.equal(computeResolutionTier(3840, 2160), '4k+');
  assert.equal(computeOrientation(3840, 2160), 'landscape');
  assert.equal(computeOrientation(3440, 1440), 'ultrawide');
  assert.equal(computeOrientation(1080, 2400), 'portrait');
  assert.equal(computeOrientation(1024, 1024), 'square');

  // EXIF Orientation = 6 (顺时针旋转90度)：原始 2400x1080 应自动修正为竖屏 1080x2400
  const rotJpg = makeJpegHeaderBuffer(2400, 1080, 6);
  assert.deepEqual(probeImageDimensionsFromBuffer(rotJpg), { width: 1080, height: 2400 });

  const gif = Buffer.from('GIF89a\x20\x03\x58\x02', 'binary'); // 800x600
  assert.deepEqual(probeImageDimensionsFromBuffer(gif), { width: 800, height: 600 });
});

test('V2.2-G2 ArtStation 归类、福利向安全标记、早期封存箱与暂存区判定', () => {
  const matureCls = classifyGalleryRelSegments([
    '1.视觉艺术（ArtStation标准）',
    '8.分级、原创与教程 (Special Collections)',
    '1.福利向 (Mature Content)',
    'sample.jpg'
  ]);
  assert.equal(matureCls.hall, 'art');
  assert.equal(matureCls.mature, true);
  assert.equal(matureCls.frozenArchive, false);

  const frozenCls = classifyGalleryRelSegments([
    '4.日常与实用图片',
    '6.以前的一些，不想分类了，就在这里放着吧，也不是很好看。',
    'old.jpg'
  ]);
  assert.equal(frozenCls.hall, 'daily');
  assert.equal(frozenCls.frozenArchive, true);

  const stageCls = classifyGalleryRelSegments(['_待确认清理', 'dup.jpg']);
  assert.equal(stageCls.hall, 'staging');
  assert.equal(stageCls.staging, true);
});

test('V2.2-G3 端到端画廊扫描、画师作品集双形态解析、API 安全门禁与标注隔离闭环', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-gallery-test-'));
  const diskRoot = path.join(tmpBase, 'diskF');
  const portalRoot = path.join(tmpBase, 'portal');
  const galRoot = path.join(diskRoot, '6.画廊');

  try {
    // 构造模拟画廊目录
    const artDir = path.join(galRoot, '1.视觉艺术（ArtStation标准）', '2.插画与绘画成品 (Illustration & Painting)', '1.二次元插画 (Anime & Manga)');
    const matureDir = path.join(galRoot, '1.视觉艺术（ArtStation标准）', '8.分级、原创与教程 (Special Collections)', '1.福利向 (Mature Content)');
    const artistDir = path.join(galRoot, '2.画师与作品集');
    const privacyBackupDir = path.join(galRoot, '_private_backup_test');
    for (const d of [artDir, matureDir, artistDir, privacyBackupDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(artDir, 'hero_4k.png'), makePngBuffer(3840, 2160));
    fs.writeFileSync(path.join(matureDir, 'mature_only.png'), makePngBuffer(1920, 1080));
    fs.writeFileSync(path.join(privacyBackupDir, 'secret_backup.png'), makePngBuffer(1200, 800));

    // 画师 ZIP 1：直接可流式浏览画集
    const streamZip = makeStoredZip([
      { name: 'Vol1/001.png', data: makePngBuffer(1600, 1200) },
      { name: 'Vol1/002.png', data: makePngBuffer(1600, 1200) }
    ]);
    fs.writeFileSync(path.join(artistDir, 'DemoArtist_画集.zip'), streamZip);

    // 画师 ZIP 2：内嵌 .7z 多卷珍藏包
    const bundleZip = makeStoredZip([
      { name: '合集/Book_01.7z', data: Buffer.from('dummy-7z-1') },
      { name: '合集/Book_02.7z', data: Buffer.from('dummy-7z-2') }
    ]);
    fs.writeFileSync(path.join(artistDir, 'MultiVol_合集.zip'), bundleZip);

    // 构造隔离门户环境
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    fs.copyFileSync(path.join(realPortalRoot, 'template', 'portal.html'), path.join(portalRoot, 'template', 'portal.html'));

    const cfg = {
      version: '2.1.0',
      libraryTitle: '测试图书馆',
      server: { host: '127.0.0.1', port: 0 },
      privacy: {
        skipHidden: true,
        skipSystem: true,
        excludeNames: ['_private_backup_test'],
        excludeNamePatterns: [],
        excludeRelativePaths: []
      },
      drives: [
        { id: 'F', diskUid: 'disk-f-test', root: diskRoot, label: '测试盘', role: 'primary', volumeSerial: 'TEST1234' }
      ],
      categories: [
        {
          id: 'gallery',
          order: 1,
          title: '画廊',
          subtitle: '测试画廊',
          icon: 'image',
          sources: [{ drive: 'F', path: '6.画廊', strategy: 'tree', minShelfDepth: 1, diskUid: 'disk-f-test' }]
        }
      ]
    };
    const wid = writeDiskIdentity(diskRoot, createNewDiskIdentity({
      diskUid: 'disk-f-test',
      label: '测试盘',
      role: 'primary'
    }));
    assert.equal(wid.ok, true, wid.error);
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // 初始化空白 SQLite 与最小索引（用于启动 server）
    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({
      diskUid: 'disk-f-test',
      displayCode: 'F',
      label: '测试盘',
      role: 'primary',
      lastMountRoot: diskRoot,
      volumeSerial: 'TEST1234',
      isOnline: true,
      lastScanAtMs: Date.now()
    });
    db.replaceDiskItems('disk-f-test', [{
      id: 'gallery-root-dir',
      workKey: 'gallery::1.视觉艺术（ArtStation标准）',
      diskUid: 'disk-f-test',
      categoryId: 'gallery',
      subCategory: '视觉艺术',
      folderPath: ['1.视觉艺术（ArtStation标准）'],
      name: '1.视觉艺术（ArtStation标准）',
      rawName: '1.视觉艺术（ArtStation标准）',
      relPath: '6.画廊\\1.视觉艺术（ArtStation标准）',
      type: 'dir',
      ext: '',
      sizeBytes: 66,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 2 }
    }]);
    db.close();
    publish(portalRoot, { mounts: new Map([['disk-f-test', diskRoot]]) });

    // 1) 直接扫描校验
    const scanned = await scanGalleryIndex({
      config: cfg,
      portalRoot,
      mounts: new Map([['disk-f-test', diskRoot]]),
      writeToDisk: true
    });
    assert.equal(scanned.assets.length, 2, '隐私备份图绝不可入画廊索引');
    assert.equal(scanned.stats.matureCount, 1);
    assert.equal(scanned.artistCollections.length, 2);
    const streamCol = scanned.artistCollections.find((c) => c.mode === 'streamable-zip');
    const bundleCol = scanned.artistCollections.find((c) => c.mode === 'archive-bundle');
    assert.ok(streamCol && streamCol.pageCount === 2);
    assert.ok(bundleCol && bundleCol.nestedArchives.length === 2);

    // 2) 启动隔离 HTTP 服务校验接口与门禁
    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'TEST1234', driveType: 'Removable', ready: true }]
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // 无口令访问必须 403
      const rNoAuth = await fetch(`${base}/api/gallery/index`, { headers: { origin: 'https://evil.example' } });
      assert.equal(rNoAuth.status, 403);

      // 正常握手拿 token
      const rc = await fetch(`${base}/api/catalog`, {
        method: 'POST',
        headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
      });
      const jc = await rc.json();
      assert.equal(rc.status, 200);
      const tok = jc.session;
      const hdrs = { 'x-portal-token': tok, origin: base, referer: base + '/', 'sec-fetch-site': 'same-origin' };

      // 未解锁时后端强隔离：仅返回 1 张非限制级图片
      const rIdxLocked = await fetch(`${base}/api/gallery/index`, { headers: hdrs });
      const jIdxLocked = await rIdxLocked.json();
      assert.equal(rIdxLocked.status, 200);
      assert.equal(jIdxLocked.gallery.assets.length, 1);

      // 设置密码解锁后携带 X-Vault-Token 读取完整画廊索引
      const rVaultSetup = await fetch(`${base}/api/vault/setup`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-gallery-vault-1' })
      });
      const jVaultSetup = await rVaultSetup.json();
      assert.equal(rVaultSetup.status, 200);
      const vaultHdrs = { ...hdrs, 'x-vault-token': jVaultSetup.vaultToken };

      const rIdx = await fetch(`${base}/api/gallery/index`, { headers: vaultHdrs });
      const jIdx = await rIdx.json();
      assert.equal(rIdx.status, 200);
      assert.equal(jIdx.gallery.assets.length, 2);

      // 散图与画师 ZIP 单页获取（校验 CORP 与 nosniff）
      const hero = jIdx.gallery.assets.find((a) => a.name === 'hero_4k.png');
      const rThumb = await fetch(`${base}/api/gallery/thumb?id=${encodeURIComponent(hero.id)}`, { headers: hdrs });
      assert.equal(rThumb.status, 200, await rThumb.clone().text());
      assert.equal(rThumb.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.equal(rThumb.headers.get('x-content-type-options'), 'nosniff');

      const rZipPage = await fetch(`${base}/api/gallery/image?collectionId=${encodeURIComponent(streamCol.id)}&page=0`, { headers: hdrs });
      assert.equal(rZipPage.status, 200);
      assert.equal((await rZipPage.arrayBuffer()).byteLength, 33);

      // 单图红心 + ArtStation 多维标签写入
      const rMark = await fetch(`${base}/api/gallery/mark`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({
          workKey: hero.workKey,
          starred: true,
          tags: ['Fantasy', 'Stylized', '测试自定义'],
          note: '构图很棒'
        })
      });
      const jMark = await rMark.json();
      assert.equal(rMark.status, 200);
      assert.equal(jMark.mark.starred, true);
      assert.deepEqual(jMark.mark.tags, ['Fantasy', 'Stylized', '测试自定义']);

      // 未授权 workKey 必 403
      const rBadKey = await fetch(`${base}/api/gallery/mark`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: buildGalleryAssetWorkKey('6.画廊\\_private_backup_test\\secret_backup.png'), starred: true })
      });
      assert.equal(rBadKey.status, 403);

      // JSON 批量导入（预留 AI 打标导入接口）
      const rImport = await fetch(`${base}/api/gallery/tags/batch`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'import',
          merge: true,
          entries: [
            { relPath: hero.relPath, tags: ['Cyberpunk'], starred: true },
            { relPath: '6.画廊\\_private_backup_test\\secret_backup.png', tags: ['Hacker'] }
          ]
        })
      });
      const jImport = await rImport.json();
      assert.equal(rImport.status, 200);
      assert.equal(jImport.matched, 1);
      assert.equal(jImport.skipped, 1);
      assert.ok(jImport.updatedMarks[hero.workKey].tags.includes('Cyberpunk'));
      assert.ok(jImport.updatedMarks[hero.workKey].tags.includes('Fantasy'));

      // 确认画廊标注已持久化，且不会污染离线 HTML 主馆导出
      const rIdx2 = await fetch(`${base}/api/gallery/index`, { headers: hdrs });
      const jIdx2 = await rIdx2.json();
      assert.equal(jIdx2.marks[hero.workKey].starred, true);
      assert.ok(jIdx2.customTags.includes('测试自定义'));

      const readClock = () => {
        const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'), { readonly: true });
        try { return JSON.parse(db.getMeta('fields:' + hero.workKey)); } finally { db.close(); }
      };
      const batch = async (patch) => {
        const res = await fetch(base + '/api/gallery/tags/batch', {
          method: 'POST', headers: { ...hdrs, 'content-type': 'application/json' },
          body: JSON.stringify({ items: [hero.workKey], ...patch })
        });
        assert.equal(res.status, 200);
        return (await res.json()).updatedMarks[hero.workKey];
      };
      const before = readClock();
      const tagged = await batch({ addTags: ['新标签'] });
      assert.equal(tagged.note, '构图很棒');
      assert.equal(readClock().note, before.note);
      assert.equal(readClock().starred, before.starred);
      const noTags = await batch({ removeTags: tagged.tags });
      assert.deepEqual(noTags.tags, []);
      await batch({ mode: 'import', merge: false, entries: [{ workKey: hero.workKey, note: '' }] });
      const last = readClock();
      assert.equal(await batch({ starred: false }), null);
      assert.equal(readClock().note, last.note, '取消最后一项不能把未提交的字段全部清空');
      assert.equal(readClock().position, last.position);
      assert.ok(readClock().starred > last.starred);
    } finally {
      srv.close();
    }
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V2.3-UI1 前端契约：画集章节折叠、全站浮层侧键逐层返回栈与左下角设置收拢（主界面零显眼锁）', () => {
  const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(realPortalRoot, 'template', 'portal.html'), 'utf8');

  // 1) 主脚本语法完整无误
  const start = html.lastIndexOf('<script>');
  const end = html.lastIndexOf('</script>');
  assert.ok(start >= 0 && end > start, '应包含主内联脚本');
  assert.doesNotThrow(() => new Function(html.slice(start + 8, end)));

  // 2) 画集章节折叠与快捷过滤
  assert.ok(html.includes('GAL_CHAPTER_COLLAPSE_THRESHOLD'));
  assert.ok(html.includes('renderArtistChaptersSection'));
  assert.ok(html.includes('galChapterSearchInput'));
  assert.ok(html.includes('data-gal-chapter-toggle'));

  // 3) 全站浮层分层历史栈（鼠标侧键逐层返回）
  assert.ok(html.includes('pushOverlayLayer'));
  assert.ok(html.includes('popOverlayLayer'));
  assert.ok(html.includes('function onPopState'));
  assert.ok(html.includes("pushOverlayLayer('gallery-lightbox'"));
  assert.ok(html.includes("pushOverlayLayer('gallery-artist'"));
  assert.ok(html.includes("pushOverlayLayer('manga-reader'"));
  assert.ok(html.includes("pushOverlayLayer('portal-settings'"));

  // 4) 左下角设置面板收拢隐私与辅助开关，主界面无显眼绿锁与泄露文案
  assert.ok(html.includes('openPortalSettingsBtn'));
  assert.ok(html.includes('portalSettingsDialog'));
  assert.ok(html.includes('settingShowMature'));
  assert.ok(html.includes('settingShowFrozen'));
  assert.ok(html.includes('settingShowStaging'));
  assert.equal(html.includes('galMatureToggleBtn'), false, '主界面不应保留显眼的福利向切换按钮');
  assert.equal(html.includes('已隐藏 1.福利向'), false, '主界面不应显露「已隐藏 1.福利向」字样');
  assert.equal(html.includes('已安全隐藏福利向'), false, '画廊副标题不应显露「已安全隐藏福利向」字样');

  // 5) Wallpaper Engine 动态壁纸一等展区契约
  assert.ok(html.includes("id: 'wallpaper-engine'"));
  assert.ok(html.includes('renderWallpaperEngineFeaturedSection'));
  assert.ok(html.includes('galLbVideo'));
  assert.ok(html.includes('/api/gallery/video'));
});

test('V2.3-WE1 Wallpaper Engine 一等展区：目录解析、封面与视频 206 Range 流式预览、分级标记与路径逃逸拦截', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-we-test-'));
  try {
    const diskRoot = path.join(tmpBase, 'diskF');
    const portalRoot = path.join(tmpBase, 'portal');
    const weDir = path.join(diskRoot, '6.画廊', '3.壁纸库', '3.动态壁纸_WallpaperEngine');
    const sceneDir = path.join(weDir, 'Forest_1001');
    const videoDir = path.join(weDir, 'Hanabi_1002');
    const matureDir = path.join(weDir, 'Secret_1003');
    const webDir = path.join(weDir, 'Parallax_1004');
    const appDir = path.join(weDir, 'App_1005');
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.mkdirSync(videoDir, { recursive: true });
    fs.mkdirSync(matureDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(path.join(sceneDir, 'preview.gif'), Buffer.from('47494638396101000100800000ffffff0000002c00000000010001000002024401003b', 'hex'));
    fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({ file: 'scene.json', type: 'scene' }), 'utf8');
    fs.writeFileSync(path.join(videoDir, 'preview.jpg'), makePngBuffer(640, 360));
    fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify({ file: 'Wallpaper.mp4', type: 'video' }), 'utf8');
    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d1122334455667788', 'hex');
    fs.writeFileSync(path.join(videoDir, 'Wallpaper.mp4'), fakeMp4);
    fs.writeFileSync(path.join(matureDir, 'preview.jpg'), makePngBuffer(640, 360));
    fs.writeFileSync(path.join(webDir, 'preview.jpg'), makePngBuffer(512, 512));
    fs.writeFileSync(path.join(webDir, 'project.json'), JSON.stringify({ file: 'index.html', type: 'web' }), 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body>Parallax OK</body></html>', 'utf8');
    fs.writeFileSync(path.join(webDir, 'helper.exe'), Buffer.from('MZ'), 'binary');
    fs.writeFileSync(path.join(appDir, 'preview.jpg'), makePngBuffer(512, 512));
    fs.writeFileSync(path.join(appDir, 'project.json'), JSON.stringify({ file: 'app.exe', type: 'application' }), 'utf8');
    fs.writeFileSync(path.join(weDir, '0.动态壁纸离线索引.html'), '<html><body>WE</body></html>', 'utf8');

    const catalog = {
      summary: { total_items: 4, total_bytes: 2048000 },
      items: [
        {
          workshop_id: '1001',
          title: 'Forest River',
          folder_name: 'Forest_1001',
          display_type: 'scene',
          content_rating: 'Everyone',
          tags: ['Nature', 'Relaxing'],
          playlists: ['喜欢的壁纸'],
          description: 'Calm river',
          entry_file: 'scene.json',
          preview_rel: 'preview.gif',
          file_count: 3,
          total_bytes: 512000,
          latest_mtime: 1700000000,
          has_executable: false
        },
        {
          workshop_id: '1002',
          title: 'Hanabi Night',
          folder_name: 'Hanabi_1002',
          display_type: 'video',
          content_rating: 'Unrated',
          tags: ['Anime'],
          playlists: [],
          description: 'Fireworks video wallpaper',
          entry_file: 'Wallpaper.mp4',
          preview_rel: 'preview.jpg',
          file_count: 2,
          total_bytes: 1024000,
          latest_mtime: 1710000000,
          has_executable: false,
          steam_url: 'https://steamcommunity.com/sharedfiles/filedetails/?id=1002'
        },
        {
          workshop_id: '1003',
          title: 'Mature Test',
          folder_name: 'Secret_1003',
          display_type: 'scene',
          content_rating: 'Mature',
          tags: ['Anime'],
          playlists: [],
          entry_file: 'scene.json',
          preview_rel: 'preview.jpg',
          file_count: 2,
          total_bytes: 256000,
          latest_mtime: 1720000000,
          has_executable: true
        },
        {
          workshop_id: '1004',
          title: 'Parallax Mountains',
          folder_name: 'Parallax_1004',
          display_type: 'web',
          content_rating: 'Everyone',
          tags: ['Anime'],
          playlists: [],
          description: '[b]Interactive[/b] web wallpaper',
          entry_file: 'index.html',
          preview_rel: 'preview.jpg',
          file_count: 3,
          total_bytes: 128000,
          latest_mtime: 1725000000,
          has_executable: false
        },
        {
          workshop_id: '1005',
          title: 'Unsafe App Wallpaper',
          folder_name: 'App_1005',
          display_type: 'application',
          content_rating: 'Everyone',
          tags: ['Game'],
          playlists: [],
          description: 'App exe wallpaper',
          entry_file: 'app.exe',
          preview_rel: 'preview.jpg',
          file_count: 2,
          total_bytes: 64000,
          latest_mtime: 1726000000,
          has_executable: true
        },
        {
          workshop_id: '9999',
          title: 'Evil Escape',
          folder_name: '..\\..\\Windows',
          display_type: 'video',
          content_rating: 'Everyone',
          entry_file: '..\\..\\secret.mp4',
          preview_rel: '..\\..\\secret.jpg'
        }
      ]
    };
    fs.writeFileSync(path.join(weDir, 'wallpaper_catalog.json'), JSON.stringify(catalog, null, 2), 'utf8');

    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    fs.copyFileSync(path.join(realPortalRoot, 'template', 'portal.html'), path.join(portalRoot, 'template', 'portal.html'));

    const cfg = {
      version: '2.1.0',
      libraryTitle: '测试图书馆',
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['0.个人图书馆门户'], excludeNamePatterns: [], excludeRelativePaths: [] },
      drives: [{ id: 'F', diskUid: 'disk-f-we', root: diskRoot, label: '测试盘', role: 'primary', volumeSerial: 'WE1234' }],
      categories: [
        {
          id: 'gallery',
          order: 1,
          title: '画廊',
          subtitle: '测试画廊',
          icon: 'image',
          sources: [{ drive: 'F', path: '6.画廊', strategy: 'tree', minShelfDepth: 1, diskUid: 'disk-f-we' }]
        }
      ]
    };
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid: 'disk-f-we', label: '测试盘', role: 'primary' }));
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({ diskUid: 'disk-f-we', displayCode: 'F', label: '测试盘', role: 'primary', lastSeenMs: Date.now() });
    db.replaceDiskItems('disk-f-we', [{
      id: 'gallery-wallpapers-dir',
      workKey: 'gallery::3.壁纸库',
      diskUid: 'disk-f-we',
      categoryId: 'gallery',
      subCategory: '壁纸库',
      folderPath: ['3.壁纸库'],
      name: '3.壁纸库',
      rawName: '3.壁纸库',
      relPath: '6.画廊\\3.壁纸库',
      type: 'dir',
      ext: '',
      sizeBytes: 2048000,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 6 }
    }]);
    db.close();
    publish(portalRoot, { mounts: new Map([['disk-f-we', diskRoot]]) });

    const weLaunchCalls = [];
    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      launchWallpaperEngineFn: async (info) => {
        weLaunchCalls.push(info);
        return { kind: 'wallpaper-engine', launched: true, projectPath: info.projectPath };
      },
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'WE1234', driveType: 'Removable', ready: true }]
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const rc = await fetch(`${base}/api/catalog`, {
        method: 'POST',
        headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
      });
      const jc = await rc.json();
      assert.equal(rc.status, 200);
      const token = jc.session;
      const hdrs = { 'x-portal-token': token, origin: base, referer: base + '/', 'sec-fetch-site': 'same-origin' };

      // 未解锁时后端强隔离：应过滤掉 1 个分级动态壁纸，仅返回 4 个常规壁纸
      const rIdxLocked = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: hdrs });
      assert.equal(rIdxLocked.status, 200);
      const jIdxLocked = await rIdxLocked.json();
      assert.equal(jIdxLocked.gallery.wallpaperEngine.items.length, 4, '未解锁时不得下发分级动态壁纸');
      assert.equal(jIdxLocked.gallery.wallpaperEngine.matureCount, 0);

      // 密码解锁后携带 X-Vault-Token 应返回全部 5 个合法动态壁纸
      const rVaultSetup = await fetch(`${base}/api/vault/setup`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-we-vault-1' })
      });
      const jVaultSetup = await rVaultSetup.json();
      assert.equal(rVaultSetup.status, 200);
      const vaultHdrs = { ...hdrs, 'x-vault-token': jVaultSetup.vaultToken };

      const rIdx = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: vaultHdrs });
      assert.equal(rIdx.status, 200);
      const jIdx = await rIdx.json();
      const we = jIdx.gallery.wallpaperEngine;
      assert.ok(we && Array.isArray(we.items));
      assert.equal(we.items.length, 5, '应丢弃路径逃逸条目并保留 5 个合法动态壁纸');
      assert.equal(we.matureCount, 1);
      assert.deepEqual(we.playlists, ['喜欢的壁纸']);

      const sceneItem = we.items.find((x) => x.workshopId === '1001');
      const videoItem = we.items.find((x) => x.workshopId === '1002');
      const matureItem = we.items.find((x) => x.workshopId === '1003');
      const webItem = we.items.find((x) => x.workshopId === '1004');
      const appItem = we.items.find((x) => x.workshopId === '1005');
      assert.ok(sceneItem && sceneItem.previewExt === '.gif' && sceneItem.projectRelPath);
      assert.ok(videoItem && videoItem.videoRelPath && videoItem.videoExt === '.mp4' && videoItem.projectRelPath);
      assert.ok(webItem && webItem.webEntryRelPath && webItem.projectRelPath);
      assert.equal(appItem.projectRelPath, null, 'application 类型不得暴露可直接启动的 projectRelPath');
      assert.equal(matureItem.mature, true);
      assert.equal(matureItem.hasExecutable, true);

      // 封面原图（GIF）与红心标注解锁测试
      const rImg = await fetch(`${base}/api/gallery/image?weId=${encodeURIComponent(sceneItem.id)}`, { headers: hdrs });
      assert.equal(rImg.status, 200);
      assert.equal(rImg.headers.get('content-type'), 'image/gif');

      // 视频动态壁纸 206 Range 流式播放测试
      const rVid = await fetch(`${base}/api/gallery/video?weId=${encodeURIComponent(videoItem.id)}`, {
        headers: { ...hdrs, Range: 'bytes=0-15' }
      });
      assert.equal(rVid.status, 206);
      assert.equal(rVid.headers.get('content-type'), 'video/mp4');
      assert.equal(rVid.headers.get('content-range'), `bytes 0-15/${fakeMp4.length}`);
      const chunk = Buffer.from(await rVid.arrayBuffer());
      assert.equal(chunk.length, 16);

      // 无口令访问视频接口必拦 403
      const rVidNoAuth = await fetch(`${base}/api/gallery/video?weId=${encodeURIComponent(videoItem.id)}`, {
        headers: { origin: 'https://evil.example' }
      });
      assert.equal(rVidNoAuth.status, 403);

      // 动态壁纸红心收藏复用 user_marks 且正常落盘
      const rMark = await fetch(`${base}/api/gallery/mark`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: videoItem.workKey, starred: true, tags: ['Anime'], titleSnapshot: videoItem.title })
      });
      assert.equal(rMark.status, 200);
      const jMark = await rMark.json();
      assert.equal(jMark.mark.starred, true);

      // 一键在 Wallpaper Engine 中打开：合法 Scene/Web 成功传递 project.json，application 类型必拦 403
      const rWeOpen = await fetch(`${base}/api/gallery/open`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ weId: sceneItem.id, action: 'wallpaper-engine' })
      });
      assert.equal(rWeOpen.status, 200);
      assert.equal(weLaunchCalls.length, 1);
      assert.equal(path.basename(weLaunchCalls[0].projectPath).toLowerCase(), 'project.json');

      const rAppBlocked = await fetch(`${base}/api/gallery/open`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ weId: appItem.id, action: 'wallpaper-engine' })
      });
      assert.equal(rAppBlocked.status, 403);

      // Web 网页壁纸沙盒路由：合法口令放行且返回严格 CSP，错口令/可执行文件必拦 403
      const rWebOk = await fetch(`${base}/api/gallery/we-web/${encodeURIComponent(token)}/${encodeURIComponent(webItem.id)}/index.html`);
      assert.equal(rWebOk.status, 200);
      assert.match(rWebOk.headers.get('content-type') || '', /text\/html/i);
      assert.match(rWebOk.headers.get('content-security-policy') || '', /connect-src 'none'/i);
      assert.match(await rWebOk.text(), /Parallax OK/);

      const rWebBadToken = await fetch(`${base}/api/gallery/we-web/wrong-token/${encodeURIComponent(webItem.id)}/index.html`);
      assert.equal(rWebBadToken.status, 403);

      const rWebExeBlocked = await fetch(`${base}/api/gallery/we-web/${encodeURIComponent(token)}/${encodeURIComponent(webItem.id)}/helper.exe`);
      assert.equal(rWebExeBlocked.status, 403);
    } finally {
      srv.close();
    }
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V2.3-WE2 动态壁纸前端视口GIF与视频悬停预览契约及脚本语法校验', async () => {
  const vm = await import('node:vm');
  const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(realPortalRoot, 'template', 'portal.html'), 'utf8');

  // 1) 提取全部内联 <script> 并通过 Node vm.Script 严格校验无语法错误
  const scriptMatches = [...html.matchAll(/<script(?![^>]*\btype\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length > 0, 'portal.html 应包含主脚本块');
  for (let i = 0; i < scriptMatches.length; i++) {
    const code = scriptMatches[i][1];
    assert.doesNotThrow(() => new vm.Script(code, { filename: `portal-inline-${i}.js` }), `portal.html 第 ${i + 1} 个脚本块存在语法错误`);
  }

  // 2) 校验动态壁纸方案 A 与门户/WE双选详情舞台关键钩子完整存在
  for (const token of [
    '[hidden] { display: none !important; }',
    'weMotionMode',
    'galWeMotionSelect',
    'data-we-static-src',
    'data-we-live-src',
    'data-we-video-src',
    'syncWeMotionPreviews',
    'cleanupWeMotionPreviews',
    'startWeHoverVideo',
    'stopWeHoverVideo',
    'IntersectionObserver',
    'visibilitychange',
    'gal-we-hover-video',
    'galLbWeStage',
    'galLbWebStage',
    'galLbWebFrame',
    'galLbWeAppBtn',
    'galLbWeWebBtn',
    'galLbWeWinBtn',
    'galLbWeCaptureBtn',
    'galLbWeCaptureStageBtn',
    'galLbWeWinStageBtn',
    'triggerWeCapture',
    'triggerWeWindowPreview',
    '/api/gallery/we-capture',
    'wallpaper-engine-window',
    'data-gal-we-app-id',
    'formatWeDescription',
    '/api/gallery/we-web/'
  ]) {
    assert.ok(html.includes(token), `portal.html 缺少动态壁纸预览契约标识: ${token}`);
  }
});

test('V2.3-WE4 动态壁纸 2K 实景按需录制、独立窗试看、206 Range 回放与重扫自动关联闭环', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-we-scene-cap-'));
  try {
    const diskRoot = path.join(tmpBase, 'diskF');
    const portalRoot = path.join(tmpBase, 'portal');
    const weDir = path.join(diskRoot, '6.画廊', '3.壁纸库', '3.动态壁纸_WallpaperEngine');
    const sceneDir = path.join(weDir, 'Someday_2025206419');
    const videoDir = path.join(weDir, 'Video_200001');
    const appDir = path.join(weDir, 'App_200002');
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.mkdirSync(videoDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    fs.writeFileSync(path.join(portalRoot, 'template', 'portal.html'), '<html></html>', 'utf8');

    fs.writeFileSync(path.join(sceneDir, 'preview.png'), makePngBuffer(256, 256));
    fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({ title: 'Someday', type: 'scene', file: 'scene.json' }), 'utf8');
    fs.writeFileSync(path.join(videoDir, 'preview.png'), makePngBuffer(256, 256));
    fs.writeFileSync(path.join(videoDir, 'clip.mp4'), Buffer.alloc(1024, 0x22));
    fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify({ title: 'Clip', type: 'video', file: 'clip.mp4' }), 'utf8');
    fs.writeFileSync(path.join(appDir, 'project.json'), JSON.stringify({ title: 'BadApp', type: 'application', file: 'run.exe' }), 'utf8');

    fs.writeFileSync(path.join(weDir, 'wallpaper_catalog.json'), JSON.stringify({
      items: [
        { workshop_id: '2025206419', title: 'Someday', folder_name: 'Someday_2025206419', display_type: 'scene', preview_rel: 'preview.png', entry_file: 'scene.json' },
        { workshop_id: '200001', title: 'Clip', folder_name: 'Video_200001', display_type: 'video', preview_rel: 'preview.png', entry_file: 'clip.mp4' },
        { workshop_id: '200002', title: 'BadApp', folder_name: 'App_200002', display_type: 'application', entry_file: 'run.exe', has_executable: true }
      ]
    }), 'utf8');

    const diskUid = 'disk-f-we-cap';
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid, label: '测试盘F', role: 'primary' }));
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify({
      version: '2.1.0',
      libraryTitle: '测试门户',
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['0.个人图书馆门户'], excludeNamePatterns: [], excludeRelativePaths: [] },
      drives: [{ id: 'F', label: '测试盘F', diskUid, root: diskRoot, role: 'primary', volumeSerial: 'WE9999' }],
      categories: [{ id: 'gallery', order: 1, title: '画廊', sources: [{ drive: 'F', diskUid, path: '6.画廊', strategy: 'tree', minShelfDepth: 1 }] }]
    }, null, 2), 'utf8');

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({ diskUid, displayCode: 'F', label: '测试盘F', role: 'primary', lastSeenMs: Date.now() });
    db.replaceDiskItems(diskUid, [{
      id: 'gallery-wallpapers-dir',
      workKey: 'gallery::3.壁纸库',
      diskUid,
      categoryId: 'gallery',
      subCategory: '壁纸库',
      folderPath: ['3.壁纸库'],
      name: '3.壁纸库',
      rawName: '3.壁纸库',
      relPath: '6.画廊\\3.壁纸库',
      type: 'dir',
      ext: '',
      sizeBytes: 2048000,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 3 }
    }]);
    db.close();
    publish(portalRoot, {
      templateRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      mounts: new Map([[diskUid, diskRoot]])
    });

    const fakeMp4 = Buffer.concat([Buffer.from('00000018667479706d703432', 'hex'), Buffer.alloc(64 * 1024, 0x5A)]);
    const captureCalls = [];
    const windowCalls = [];

    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      captureWallpaperPreviewFn: async (info) => {
        captureCalls.push(info);
        fs.mkdirSync(path.dirname(info.outputPath), { recursive: true });
        fs.writeFileSync(info.outputPath, fakeMp4);
        return { ok: true, outputPath: info.outputPath, width: info.width, height: info.height, fps: info.fps, durationSec: info.durationSec, sizeBytes: fakeMp4.length, elapsedMs: 120 };
      },
      openWallpaperWindowFn: async (info) => {
        windowCalls.push(info);
        return { kind: 'wallpaper-engine-window', launched: true, projectPath: info.projectPath };
      },
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘F', volumeSerial: 'WE9999', driveType: 'Removable', ready: true }]
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const rc = await fetch(`${base}/api/catalog`, {
        method: 'POST',
        headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
      });
      const token = (await rc.json()).session;
      const hdrs = { 'x-portal-token': token, origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin' };

      const rIdx1 = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: hdrs });
      const jIdx1 = await rIdx1.json();
      const we1 = jIdx1.gallery.wallpaperEngine;
      assert.equal(we1.sceneCount, 1);
      assert.equal(we1.scenePreviewCount, 0);
      const sceneItem = we1.items.find((x) => x.workshopId === '2025206419');
      const videoItem = we1.items.find((x) => x.workshopId === '200001');
      const appItem = we1.items.find((x) => x.workshopId === '200002');
      assert.equal(sceneItem.hasScenePreview, false);

      // 1) 未录制前 /api/gallery/video 对 scene 返回 404
      const rVidBefore = await fetch(`${base}/api/gallery/video?weId=${encodeURIComponent(sceneItem.id)}&token=${encodeURIComponent(token)}`, { headers: hdrs });
      assert.equal(rVidBefore.status, 404);

      // 2) 安全拦截：application 返回 403，原生 video 返回 400
      const rCapApp = await fetch(`${base}/api/gallery/we-capture`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ weId: appItem.id })
      });
      assert.equal(rCapApp.status, 403);
      const rCapVid = await fetch(`${base}/api/gallery/we-capture`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ weId: videoItem.id })
      });
      assert.equal(rCapVid.status, 400);

      // 3) 录制 scene：成功落盘至 F 盘缓存目录，立即返回 2K 60fps 规格与更新后的计数
      const rCapOk = await fetch(`${base}/api/gallery/we-capture`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ weId: sceneItem.id, durationSec: 10, fps: 60, width: 2560, height: 1440 })
      });
      const jCapOk = await rCapOk.json();
      assert.equal(rCapOk.status, 200, JSON.stringify(jCapOk));
      assert.equal(jCapOk.ok, true);
      assert.equal(jCapOk.width, 2560);
      assert.equal(jCapOk.height, 1440);
      assert.equal(jCapOk.fps, 60);
      assert.equal(jCapOk.scenePreviewCount, 1);
      assert.equal(captureCalls.length, 1);

      // 4) 录完后 /api/gallery/video 立即支持 206 Range 流式播放该 2K 实景视频
      const rVidAfter = await fetch(`${base}/api/gallery/video?weId=${encodeURIComponent(sceneItem.id)}&token=${encodeURIComponent(token)}`, {
        headers: { ...hdrs, range: 'bytes=0-1023' }
      });
      assert.equal(rVidAfter.status, 206);
      assert.match(rVidAfter.headers.get('content-type') || '', /video\/mp4/i);
      assert.equal((await rVidAfter.arrayBuffer()).byteLength, 1024);

      // 5) 独立窗口实时试看 action='wallpaper-engine-window' 正常触发
      const rWin = await fetch(`${base}/api/gallery/open`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ weId: sceneItem.id, action: 'wallpaper-engine-window' })
      });
      assert.equal(rWin.status, 200);
      assert.equal(windowCalls.length, 1);

      // 6) 重新扫描画廊：自动发现 F 盘缓存的 we_2025206419.mp4 并关联
      const rIdx2 = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: hdrs });
      const jIdx2 = await rIdx2.json();
      const we2 = jIdx2.gallery.wallpaperEngine;
      assert.equal(we2.scenePreviewCount, 1);
      const sceneAfter = we2.items.find((x) => x.workshopId === '2025206419');
      assert.equal(sceneAfter.hasScenePreview, true);
      assert.match(sceneAfter.scenePreviewRelPath, /we_2025206419\.mp4$/);
    } finally {
      srv.close();
    }
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V2.3-WE3 Wallpaper Engine 中文路径纯 ASCII Junction 桥接：自动建链、复用、防误删与纯 ASCII 直通', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-we-bridge-test-'));
  try {
    const bridgeRoot = path.join(tmpBase, 'ascii_bridge');
    const cnDir = path.join(tmpBase, '6.画廊', '3.壁纸库', '测试壁纸_2025206419');
    const cnProj = path.join(cnDir, 'project.json');
    fs.mkdirSync(cnDir, { recursive: true });
    fs.writeFileSync(cnProj, JSON.stringify({ title: 'Someday', type: 'scene', file: 'scene.json' }), 'utf8');

    // 1) 中文路径应建立纯 ASCII Junction 桥接，并能直接读取到同一份 project.json
    const r1 = ensureAsciiWallpaperProjectPath(cnProj, { bridgeRoot, workshopId: '2025206419' });
    assert.equal(r1.bridged, true);
    assert.match(r1.projectPath, /^[\x20-\x7E]+$/);
    assert.equal(path.basename(r1.projectPath).toLowerCase(), 'project.json');
    assert.equal(fs.lstatSync(r1.bridgeDir).isSymbolicLink(), true);
    assert.equal(JSON.parse(fs.readFileSync(r1.projectPath, 'utf8')).title, 'Someday');

    // 2) 二次调用应稳定复用同一 Junction
    const r2 = ensureAsciiWallpaperProjectPath(cnProj, { bridgeRoot, workshopId: '2025206419' });
    assert.equal(r2.bridged, true);
    assert.equal(r2.projectPath, r1.projectPath);

    // 3) 另一目录若遇到旧联接被普通目录占坑，不得覆盖普通目录，自动顺延换名
    const cnDir2 = path.join(tmpBase, '6.画廊', '另一个目录_999888');
    const cnProj2 = path.join(cnDir2, 'project.json');
    fs.mkdirSync(cnDir2, { recursive: true });
    fs.writeFileSync(cnProj2, JSON.stringify({ title: 'Second', type: 'scene', file: 'scene.json' }), 'utf8');
    const r3 = ensureAsciiWallpaperProjectPath(cnProj2, { bridgeRoot, workshopId: '999888' });
    assert.equal(r3.bridged, true);
    assert.match(r3.projectPath, /^[\x20-\x7E]+$/);
    assert.equal(JSON.parse(fs.readFileSync(r3.projectPath, 'utf8')).title, 'Second');

    // 4) 纯 ASCII 路径应直接透传，不建多余联接
    const asciiDir = path.join(tmpBase, 'plain_ascii_wall');
    const asciiProj = path.join(asciiDir, 'project.json');
    fs.mkdirSync(asciiDir, { recursive: true });
    fs.writeFileSync(asciiProj, JSON.stringify({ title: 'Plain', type: 'scene', file: 'scene.json' }), 'utf8');
    const r4 = ensureAsciiWallpaperProjectPath(asciiProj, { bridgeRoot, workshopId: '777777' });
    assert.equal(r4.bridged, false);
    assert.equal(r4.projectPath.toLowerCase(), fs.realpathSync.native(asciiProj).toLowerCase());

    // 5) 清理联接后，原始中文目录内的文件必须 100% 完好
    fs.rmdirSync(r1.bridgeDir);
    fs.rmdirSync(r3.bridgeDir);
    assert.equal(fs.existsSync(cnProj), true);
    assert.equal(fs.existsSync(cnProj2), true);
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V2.3-WE4 浮层分层历史栈防连退回归（单层返回/双层关闭原子回收/前进脏槽位清洗/ghost 不覆盖底层专馆）', () => {
  const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(realPortalRoot, 'template', 'portal.html'), 'utf8');
  const startMarker = '// ================= 全站浮层分层历史栈（鼠标侧键逐层返回） =================';
  const endMarker = 'function applyStateFromHash() {';
  const sIdx = html.indexOf(startMarker);
  const eIdx = html.indexOf(endMarker, sIdx);
  assert.ok(sIdx > 0 && eIdx > sIdx, 'portal.html 必须包含浮层历史栈实现区段');

  const popStart = html.indexOf('function onHashChange() {', eIdx);
  const popEnd = html.indexOf("window.addEventListener('hashchange'", popStart);
  assert.ok(popStart > eIdx && popEnd > popStart, 'portal.html 必须包含 onHashChange / onPopState 实现');

  const snippet = html.slice(sIdx, eIdx) + '\n' + html.slice(popStart, popEnd);

  // 构造贴近真实 Chrome 的会话历史模拟器（含 pushState / replaceState / go / back / forward / popstate / hashchange）
  const entries = [{ hash: '#cat=gallery', state: null }];
  let cursor = 0;
  let routeChanges = 0;
  let desiredHash = '#cat=gallery';

  const location = {
    protocol: 'http:',
    pathname: '/',
    search: '',
    get hash() { return entries[cursor].hash; },
    get href() { return 'http://127.0.0.1:18420/' + entries[cursor].hash; }
  };

  function parseHashFromUrl(url) {
    const str = String(url || '');
    const hIdx = str.indexOf('#');
    return hIdx >= 0 ? str.slice(hIdx) : '';
  }

  let onPopStateFn = null;
  let onHashChangeFn = null;

  function navigateDelta(delta) {
    const next = cursor + delta;
    if (next < 0 || next >= entries.length) return;
    const prevHash = entries[cursor].hash;
    cursor = next;
    const cur = entries[cursor];
    onPopStateFn({ state: cur.state });
    if (cur.hash !== prevHash) {
      onHashChangeFn();
    }
  }

  const history = {
    get length() { return entries.length; },
    get state() { return entries[cursor].state; },
    pushState(state, _title, url) {
      entries.splice(cursor + 1);
      entries.push({ hash: parseHashFromUrl(url), state: state ? structuredClone(state) : null });
      cursor = entries.length - 1;
    },
    replaceState(state, _title, url) {
      entries[cursor] = { hash: parseHashFromUrl(url), state: state ? structuredClone(state) : null };
    },
    back() { navigateDelta(-1); },
    forward() { navigateDelta(1); },
    go(delta) { navigateDelta(delta); }
  };

  const sandbox = {
    location,
    history,
    isApplyingHash: false,
    setTimeout,
    clearTimeout,
    buildHashFromState: () => desiredHash,
    onRouteChange: () => { routeChanges++; }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    snippet + '\nthis.__exports = { overlayHistoryStack, pushOverlayLayer, popOverlayLayer, popOverlayLayersFrom, dismissAllOverlayLayersForNavigation, syncHash, onHashChange, onPopState };',
    sandbox
  );
  const api = sandbox.__exports;
  onPopStateFn = api.onPopState;
  onHashChangeFn = api.onHashChange;

  let lbOpen = false;
  let webOpen = false;
  const closeWeb = (opts) => {
    webOpen = false;
    api.popOverlayLayer('gallery-we-web', opts);
  };
  const closeLb = (opts) => {
    const options = (opts && typeof opts === 'object') ? opts : {};
    lbOpen = false;
    api.popOverlayLayersFrom('gallery-lightbox', options);
    closeWeb({ fromPopState: true });
  };
  const openLb = () => {
    lbOpen = true;
    api.pushOverlayLayer('gallery-lightbox', (opts) => closeLb(opts));
  };
  const openWeb = () => {
    webOpen = true;
    api.pushOverlayLayer('gallery-we-web', (opts) => closeWeb(opts));
  };

  // 场景 1：画廊总览 -> 动态壁纸专馆 -> 打开视频灯箱 -> 侧键返回 1 次，必须只关灯箱并停留在动态壁纸专馆
  desiredHash = '#cat=gallery&ghall=wallpaper-engine';
  api.syncHash(true);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');
  assert.equal(entries.length, 2);

  openLb();
  assert.equal(lbOpen, true);
  assert.equal(entries.length, 3);

  history.back();
  assert.equal(lbOpen, false);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');
  assert.equal(api.overlayHistoryStack.length, 0);

  // 场景 2：侧键误按前进落到旧灯箱槽位 -> 再开视频灯箱 -> 侧键返回 1 次，不得清洗失效或连退回画廊总览
  history.forward();
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');
  assert.equal(history.state, null, '前进落入已关闭的旧浮层槽位时必须自动清洗残余 state');

  openLb();
  assert.equal(lbOpen, true);
  history.back();
  assert.equal(lbOpen, false);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');

  // 场景 3：双层浮层（灯箱 + 网页壁纸交互预览）直接点击「关闭 / Esc」，必须原子退 2 步且零 ghost 残留
  openLb();
  openWeb();
  assert.equal(api.overlayHistoryStack.length, 2);
  const idxBeforeClose = cursor;
  closeLb();
  assert.equal(lbOpen, false);
  assert.equal(webOpen, false);
  assert.equal(api.overlayHistoryStack.length, 0);
  assert.equal(cursor, idxBeforeClose - 2);
  assert.equal(history.state, null);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');

  // 双层关闭后再开视频壁纸，侧键返回 1 次仍停在动态壁纸专馆
  openLb();
  history.back();
  assert.equal(lbOpen, false);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');

  // 场景 4：双层浮层下侧键逐层返回（第 1 下退网页预览、第 2 下关灯箱、第 3 下才回画廊总览）
  openLb();
  openWeb();
  history.back();
  assert.equal(webOpen, false);
  assert.equal(lbOpen, true);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');

  history.back();
  assert.equal(lbOpen, false);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');

  // 场景 5：即便当前专馆槽位意外带有 __portalOverlayGhost，pushOverlayLayer 也绝不可 replaceState 覆盖底层专馆
  entries.splice(0, entries.length,
    { hash: '#cat=gallery', state: null },
    { hash: '#cat=gallery&ghall=wallpaper-engine', state: { __portalOverlayGhost: true, __portalOverlayGhostHash: '#cat=gallery&ghall=wallpaper-engine' } }
  );
  cursor = 1;
  openLb();
  assert.equal(entries.length, 3, 'pushOverlayLayer 必须独立 pushState 而不覆盖底层专馆槽位');
  history.back();
  assert.equal(lbOpen, false);
  assert.equal(location.hash, '#cat=gallery&ghall=wallpaper-engine');
  assert.ok(routeChanges >= 1);
});

test('V2.3-G13 作品集目录改名兼容（2.作品集、设定集）与 /api/rescan 联动重建画廊索引', async () => {
  assert.equal(isArtistsCollectionTopDir('2.画师与作品集'), true);
  assert.equal(isArtistsCollectionTopDir('2.作品集、设定集'), true);
  assert.equal(isArtistsCollectionTopDir('2.原画设定集'), true);
  assert.equal(isArtistsCollectionTopDir('作品集、设定集'), true);
  assert.equal(isArtistsCollectionTopDir('1.视觉艺术（ArtStation标准）'), false);
  assert.equal(isArtistsCollectionTopDir('3.壁纸库'), false);
  assert.equal(isArtistsCollectionTopDir('_待确认清理'), false);

  const renamedCls = classifyGalleryRelSegments(['2.作品集、设定集', '轻音少女', '001.jpg']);
  assert.equal(renamedCls.hall, 'artists');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-gallery-rescan-'));
  const diskRoot = path.join(tmpBase, 'diskF');
  const portalRoot = path.join(tmpBase, 'portal');
  const galRoot = path.join(diskRoot, '6.画廊');
  const oldArtistDir = path.join(galRoot, '2.画师与作品集');
  const newArtistDir = path.join(galRoot, '2.作品集、设定集');

  try {
    fs.mkdirSync(oldArtistDir, { recursive: true });
    const zipV1 = makeStoredZip([
      { name: 'Ch1/001.png', data: makePngBuffer(640, 480) },
      { name: 'Ch1/002.png', data: makePngBuffer(640, 480) }
    ]);
    fs.writeFileSync(path.join(oldArtistDir, 'KOn_画集.zip'), zipV1);

    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    fs.copyFileSync(path.join(realPortalRoot, 'template', 'portal.html'), path.join(portalRoot, 'template', 'portal.html'));

    const cfg = {
      version: '2.1.0',
      libraryTitle: '测试图书馆',
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [], excludeNamePatterns: [], excludeRelativePaths: [] },
      drives: [{ id: 'F', diskUid: 'disk-f-rescan', root: diskRoot, label: '测试盘', role: 'primary', volumeSerial: 'RSC12345' }],
      categories: [{
        id: 'gallery',
        order: 1,
        title: '画廊',
        subtitle: '测试画廊',
        icon: 'image',
        sources: [{ drive: 'F', path: '6.画廊', strategy: 'tree', minShelfDepth: 1, diskUid: 'disk-f-rescan' }]
      }]
    };
    const wid = writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid: 'disk-f-rescan', label: '测试盘', role: 'primary' }));
    assert.equal(wid.ok, true, wid.error);
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({
      diskUid: 'disk-f-rescan',
      displayCode: 'F',
      label: '测试盘',
      role: 'primary',
      lastMountRoot: diskRoot,
      volumeSerial: 'RSC12345',
      isOnline: true,
      lastScanAtMs: Date.now()
    });
    db.replaceDiskItems('disk-f-rescan', [{
      id: 'gallery-rescan-dir',
      workKey: 'gallery::2.作品集、设定集',
      diskUid: 'disk-f-rescan',
      categoryId: 'gallery',
      subCategory: '作品集',
      folderPath: ['2.作品集、设定集'],
      name: '2.作品集、设定集',
      rawName: '2.作品集、设定集',
      relPath: '6.画廊\\2.作品集、设定集',
      type: 'dir',
      ext: '',
      sizeBytes: 100,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 1 }
    }]);
    db.close();
    publish(portalRoot, { mounts: new Map([['disk-f-rescan', diskRoot]]) });

    // 先生成旧版 gallery-index.json（指向旧目录 2.画师与作品集、2 页）
    const initScan = await scanGalleryIndex({
      config: cfg,
      portalRoot,
      mounts: new Map([['disk-f-rescan', diskRoot]]),
      writeToDisk: true
    });
    assert.equal(initScan.artistCollections.length, 1);
    assert.equal(initScan.artistCollections[0].pageCount, 2);

    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      runScanFn: async () => ({}),
      runBuildFn: async () => ({}),
      syncPrimaryFn: async () => ({ skipped: true }),
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'RSC12345', driveType: 'Removable', ready: true }]
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const rc = await fetch(`${base}/api/catalog`, {
        method: 'POST',
        headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
      });
      const jc = await rc.json();
      assert.equal(rc.status, 200);
      const token = jc.session;
      assert.ok(token);
      const hdrs = { 'x-portal-token': token, origin: base, referer: base + '/', 'sec-fetch-site': 'same-origin' };

      // 模拟用户把 2.画师与作品集 改名成 2.作品集、设定集，并重打包扩展到 4 页
      fs.renameSync(oldArtistDir, newArtistDir);
      const zipV2 = makeStoredZip([
        { name: 'Ch1/001.png', data: makePngBuffer(640, 480) },
        { name: 'Ch1/002.png', data: makePngBuffer(640, 480) },
        { name: 'Ch2/003.png', data: makePngBuffer(800, 600) },
        { name: 'Ch2/004.png', data: makePngBuffer(800, 600) }
      ]);
      fs.writeFileSync(path.join(newArtistDir, 'KOn_画集.zip'), zipV2);

      // 点击顶栏「刷新索引」(/api/rescan) 必须同步重建 gallery-index.json
      const rescanRes = await fetch(`${base}/api/rescan`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'incremental' })
      });
      assert.equal(rescanRes.status, 200);

      // 不带 ?refresh=1 直接请求 /api/gallery/index，必须立即反映新路径与 4 页
      const gRes = await fetch(`${base}/api/gallery/index`, { headers: hdrs });
      assert.equal(gRes.status, 200);
      const gData = await gRes.json();
      const cols = gData.gallery.artistCollections;
      assert.equal(cols.length, 1);
      assert.equal(cols[0].pageCount, 4);
      assert.ok(cols[0].relPath.includes('2.作品集、设定集'));

      // 验证新增的第 3 页（page=2）能正常流式读取出图
      const colId = cols[0].id;
      const imgRes = await fetch(`${base}/api/gallery/image?collectionId=${encodeURIComponent(colId)}&page=2`, {
        headers: hdrs
      });
      assert.equal(imgRes.status, 200, await imgRes.clone().text());
      assert.equal(imgRes.headers.get('content-type'), 'image/png');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('V2.3-WE4 虚拟副屏后台录制 ffmpeg 参数构建与设备令牌防注入守卫', () => {
  // 1) 虚拟副屏 ddagrab 模式：应正确携带 output_idx 与主卡 d3d11va 参数
  const vddArgs = buildFfmpegCaptureArgs({
    width: 2560,
    height: 1440,
    fps: 60,
    durationSec: 10,
    encoder: 'h264_nvenc',
    hasDdagrab: true,
    outputPath: 'F:\\out.mp4',
    outputIdx: 1,
    dxgiAdapterIdx: 0
  });
  const fcIdx = vddArgs.indexOf('-filter_complex');
  assert.ok(fcIdx > 0);
  assert.match(vddArgs[fcIdx + 1], /^ddagrab=output_idx=1:framerate=60:video_size=2560x1440:offset_x=0:offset_y=0:draw_mouse=0/);
  assert.equal(vddArgs[vddArgs.indexOf('-init_hw_device') + 1], 'd3d11va');

  // 2) 多卡副屏场景：dxgiAdapterIdx > 0 时显式指定 d3d11va=vdd:<idx>
  const multiGpuArgs = buildFfmpegCaptureArgs({
    width: 2560,
    height: 1440,
    fps: 60,
    durationSec: 10,
    encoder: 'h264_nvenc',
    hasDdagrab: true,
    outputPath: 'F:\\out2.mp4',
    outputIdx: 2,
    dxgiAdapterIdx: 1
  });
  assert.equal(multiGpuArgs[multiGpuArgs.indexOf('-init_hw_device') + 1], 'd3d11va=vdd:1');
  assert.match(multiGpuArgs[multiGpuArgs.indexOf('-filter_complex') + 1], /output_idx=2:/);

  // 3) gdigrab 回退模式：使用虚拟副屏的物理桌面偏移 (offsetX, offsetY)
  const gdiArgs = buildFfmpegCaptureArgs({
    width: 2560,
    height: 1440,
    fps: 60,
    durationSec: 10,
    encoder: 'libx264',
    hasDdagrab: false,
    outputPath: 'F:\\out3.mp4',
    offsetX: 2560,
    offsetY: 0
  });
  assert.equal(gdiArgs[gdiArgs.indexOf('-offset_x') + 1], '2560');
  assert.equal(gdiArgs[gdiArgs.indexOf('-offset_y') + 1], '0');

  // 4) 安全守卫：恶意构造的 vddToken 必须直接拒绝，不拼接执行 PowerShell
  const badRes = setVirtualDisplayActive(true, { vddToken: 'ROOT#0"; calc.exe; #' });
  assert.equal(badRes.ok, false);
});

test('V3.0.1 文件夹形态设定集：完整统计多层 subFolders、标记 artistCollectionId 与 subGroup 并计入可直览页数', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-gal-folder-col-'));
  try {
    const fakeDrive = path.join(tmpBase, 'driveZ');
    const galRoot = path.join(fakeDrive, '6.画廊');
    const colRoot = path.join(galRoot, '2.作品集、设定集', '示例动画设定集');
    const subA = path.join(colRoot, '1.画册单行本', '官方', 'Mini Book');
    const subB = path.join(colRoot, '1.画册单行本', '同人', 'Doujin A');
    const subC = path.join(colRoot, '2.图库收集', '角色原画');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.mkdirSync(subC, { recursive: true });

    const png1 = makePngBuffer(1600, 1200);
    const png2 = makePngBuffer(1200, 1800);
    fs.writeFileSync(path.join(colRoot, '000_cover.png'), png1);
    fs.writeFileSync(path.join(subA, '001.png'), png1);
    fs.writeFileSync(path.join(subA, '002.png'), png2);
    fs.writeFileSync(path.join(subB, '001.png'), png2);
    fs.writeFileSync(path.join(subC, '001.png'), png1);
    fs.writeFileSync(path.join(subC, '002.png'), png1);
    fs.writeFileSync(path.join(subC, '003.png'), png2);

    const cfg = {
      drives: [{ id: 'Z', diskUid: 'disk-z-folder-test', root: fakeDrive, label: '测试盘', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      categories: [{
        id: 'gallery',
        title: '画廊',
        sources: [{ drive: 'Z', diskUid: 'disk-z-folder-test', path: '6.画廊', strategy: 'tree' }]
      }]
    };
    const scanned = await scanGalleryIndex({
      portalRoot: tmpBase,
      config: cfg,
      resolvedDriveRoots: { 'disk-z-folder-test': fakeDrive },
      writeToDisk: false
    });

    assert.equal(scanned.artistCollections.length, 1);
    const col = scanned.artistCollections[0];
    assert.equal(col.mode, 'folder');
    assert.equal(col.pageCount, 7);
    assert.equal(scanned.stats.artistStreamablePages, 7, '文件夹形态设定集页数应计入可直览页数');

    assert.deepEqual(col.subFolders, [
      { name: '(根目录)', count: 1 },
      { name: '1.画册单行本/官方/Mini Book', count: 2 },
      { name: '1.画册单行本/同人/Doujin A', count: 1 },
      { name: '2.图库收集/角色原画', count: 3 }
    ]);

    const colAssets = scanned.assets.filter((a) => a.artistCollectionId === col.id);
    assert.equal(colAssets.length, 7, '每张文件夹设定集内页均应标记 artistCollectionId');
    assert.ok(colAssets.some((a) => a.subGroup === '1.画册单行本/官方/Mini Book'));
    assert.ok(colAssets.some((a) => a.subGroup === '2.图库收集/角色原画'));
    assert.ok(colAssets.some((a) => a.subGroup === '(根目录)'));
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('NEW-01: WE 实景预览缓存走独立白名单 isSafeWeScenePreviewRelPath，不被默认排除名误杀且拦截篡改路径', async () => {
  // 1) 白名单正反边界（斜杠/大小写兼容，严禁 ..、盘符、UNC、额外子目录与非 we_*.mp4）
  assert.equal(isSafeWeScenePreviewRelPath('0.个人图书馆门户\\data\\we-scene-previews\\we_2025206419.mp4'), true);
  assert.equal(isSafeWeScenePreviewRelPath('0.个人图书馆门户/DATA/WE-Scene-Previews/WE_f_0123456789ab.MP4'), true);
  assert.equal(isSafeWeScenePreviewRelPath('0.个人图书馆门户/data/we-scene-previews/../secret.mp4'), false);
  assert.equal(isSafeWeScenePreviewRelPath('F:\\0.个人图书馆门户\\data\\we-scene-previews\\we_123456.mp4'), false);
  assert.equal(isSafeWeScenePreviewRelPath('\\\\server\\share\\0.个人图书馆门户\\data\\we-scene-previews\\we_123456.mp4'), false);
  assert.equal(isSafeWeScenePreviewRelPath('0.个人图书馆门户/data/we-scene-previews/sub/we_123456.mp4'), false);
  assert.equal(isSafeWeScenePreviewRelPath('0.个人图书馆门户/data/we-scene-previews/other_123.mp4'), false);
  assert.equal(isSafeWeScenePreviewRelPath('0.个人图书馆门户/data/we-scene-previews/we_123.mkv'), false);

  // 2) 带默认 privacy.excludeNames: ['0.个人图书馆门户'] 扫描含 2K 实景预览缓存的画廊不再崩溃
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-new01-we-'));
  try {
    const fakeDrive = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(tmpBase, 'portal');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    const weRoot = path.join(fakeDrive, '6.画廊', '3.壁纸库', '3.动态壁纸_WallpaperEngine');
    const itemDir = path.join(weRoot, 'Someday_2025206419');
    fs.mkdirSync(itemDir, { recursive: true });
    fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'Someday', type: 'scene', file: 'scene.json' }), 'utf8');
    fs.writeFileSync(path.join(weRoot, 'wallpaper_catalog.json'), JSON.stringify({
      items: [{ workshop_id: '2025206419', title: 'Someday', display_type: 'scene', folder_name: 'Someday_2025206419', entry_file: 'scene.json' }]
    }), 'utf8');
    const previewDir = path.join(fakeDrive, '0.个人图书馆门户', 'data', 'we-scene-previews');
    fs.mkdirSync(previewDir, { recursive: true });
    fs.writeFileSync(path.join(previewDir, 'we_2025206419.mp4'), Buffer.alloc(64 * 1024, 0x33));

    const cfg = {
      libraryId: 'lib-new01-test',
      drives: [{ id: 'F', diskUid: 'disk-new01-f', root: fakeDrive, label: 'F盘', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['0.个人图书馆门户'] },
      categories: [{
        id: 'gallery',
        title: '画廊',
        sources: [{ drive: 'F', diskUid: 'disk-new01-f', path: '6.画廊', strategy: 'tree' }]
      }]
    };

    const scanned = await scanGalleryIndex({
      config: cfg,
      portalRoot,
      mounts: new Map([['disk-new01-f', fakeDrive]]),
      writeToDisk: true
    });
    assert.equal(scanned.wallpaperEngine?.items?.length, 1);
    assert.match(scanned.wallpaperEngine.items[0].scenePreviewRelPath, /we_2025206419\.mp4$/);
    assert.equal(checkWorkbenchCoverage('gallery', scanned, cfg), 'complete');

    // 3) 篡改 scenePreviewRelPath 为越界/非白名单路径必须被 checkWorkbenchCoverage 拦截
    const tampered = structuredClone(scanned);
    tampered.wallpaperEngine.items[0].scenePreviewRelPath = '0.个人图书馆门户/data/vault-auth.json';
    assert.equal(checkWorkbenchCoverage('gallery', tampered, cfg), 'invalid');
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('NEW-02(lookup) & NEW-19: buildGalleryLookup 输出 matureWorkKeys，上锁视图重算混含福利向的文件夹画集且隐藏纯限制级画集', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-new02-new19-'));
  try {
    const fakeDrive = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(tmpBase, 'portal');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    const galRoot = path.join(fakeDrive, '6.画廊');

    // 公开单图 + 限制级单图
    const singlePubDir = path.join(galRoot, '1.单图', '风景');
    const singleMatDir = path.join(galRoot, '1.单图', '福利向');
    // 混合文件夹画集：刻意让 01.福利向 排在 02.常规 前面，验证上锁态封面 ID 切换到公开图
    const mixMatDir = path.join(galRoot, '2.作品集、设定集', 'ArtistMix', '01.福利向');
    const mixPubDir = path.join(galRoot, '2.作品集、设定集', 'ArtistMix', '02.常规');
    // 纯限制级文件夹画集：上锁态应整体隐藏且 workKey 进入 matureWorkKeys
    const pureMatDir = path.join(galRoot, '2.作品集、设定集', 'ArtistPureNSFW', '福利向');
    // 含一条限制级壁纸与一条公开壁纸的 Wallpaper Engine
    const weRoot = path.join(galRoot, '3.壁纸库', '3.动态壁纸_WallpaperEngine');
    for (const d of [singlePubDir, singleMatDir, mixMatDir, mixPubDir, pureMatDir, path.join(weRoot, 'SafeWP_10001'), path.join(weRoot, 'MatureWP_10002')]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const pngSmall = makePngBuffer(1920, 1080);
    const pngBig = Buffer.concat([makePngBuffer(2560, 1440), Buffer.alloc(128, 0x11)]);
    fs.writeFileSync(path.join(singlePubDir, 'sky.png'), pngSmall);
    fs.writeFileSync(path.join(singleMatDir, 'secret-single.png'), pngSmall);
    fs.writeFileSync(path.join(mixMatDir, '001-secret.png'), pngBig);
    fs.writeFileSync(path.join(mixPubDir, '002-public.png'), pngSmall);
    fs.writeFileSync(path.join(pureMatDir, 'only-secret.png'), pngSmall);
    fs.writeFileSync(path.join(weRoot, 'SafeWP_10001', 'project.json'), JSON.stringify({ title: 'SafeWP', type: 'scene', contentrating: 'Everyone' }), 'utf8');
    fs.writeFileSync(path.join(weRoot, 'MatureWP_10002', 'project.json'), JSON.stringify({ title: 'MatureWP', type: 'scene', contentrating: 'Mature' }), 'utf8');
    fs.writeFileSync(path.join(weRoot, 'wallpaper_catalog.json'), JSON.stringify({
      items: [
        { workshop_id: '10001', title: 'SafeWP', display_type: 'scene', folder_name: 'SafeWP_10001', content_rating: 'Everyone' },
        { workshop_id: '10002', title: 'MatureWP', display_type: 'scene', folder_name: 'MatureWP_10002', content_rating: 'Mature' }
      ]
    }), 'utf8');

    const cfg = {
      drives: [{ id: 'F', diskUid: 'disk-new19-f', root: fakeDrive, label: 'F盘', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      categories: [{
        id: 'gallery',
        title: '画廊',
        sources: [{ drive: 'F', diskUid: 'disk-new19-f', path: '6.画廊', strategy: 'tree' }]
      }]
    };

    const scanned = await scanGalleryIndex({
      config: cfg,
      portalRoot,
      mounts: new Map([['disk-new19-f', fakeDrive]]),
      writeToDisk: false
    });

    // 验证 NEW-02: buildGalleryLookup 导出并精准收集 matureWorkKeys
    const lookup = buildGalleryLookup(scanned);
    assert.ok(lookup.matureWorkKeys instanceof Set, 'buildGalleryLookup 必须返回 matureWorkKeys Set');

    const pubSingle = scanned.assets.find((a) => a.name === 'sky.png');
    const matSingle = scanned.assets.find((a) => a.name === 'secret-single.png');
    const mixMatImg = scanned.assets.find((a) => a.name === '001-secret.png');
    const mixPubImg = scanned.assets.find((a) => a.name === '002-public.png');
    const pureMatImg = scanned.assets.find((a) => a.name === 'only-secret.png');
    const mixCol = scanned.artistCollections.find((c) => c.name === 'ArtistMix');
    const pureCol = scanned.artistCollections.find((c) => c.name === 'ArtistPureNSFW');
    const safeWe = scanned.wallpaperEngine.items.find((w) => w.workshopId === '10001');
    const matWe = scanned.wallpaperEngine.items.find((w) => w.workshopId === '10002');

    assert.equal(lookup.matureWorkKeys.has(matSingle.workKey), true);
    assert.equal(lookup.matureWorkKeys.has(mixMatImg.workKey), true);
    assert.equal(lookup.matureWorkKeys.has(pureMatImg.workKey), true);
    assert.equal(lookup.matureWorkKeys.has(pureCol.workKey), true, '纯限制级文件夹画集自身 workKey 应归入 matureWorkKeys');
    assert.equal(lookup.matureWorkKeys.has(matWe.workKey), true);
    assert.equal(lookup.matureWorkKeys.has(pubSingle.workKey), false);
    assert.equal(lookup.matureWorkKeys.has(mixPubImg.workKey), false);
    assert.equal(lookup.matureWorkKeys.has(mixCol.workKey), false, '混含公开页的文件夹画集本身不应误判为全限制级');
    assert.equal(lookup.matureWorkKeys.has(safeWe.workKey), false);

    // 原始扫描中混合画集首位是限制级图（01.福利向 排在 02.常规 前面）
    assert.equal(mixCol.pageCount, 2);
    assert.equal(mixCol.coverAssetId, mixMatImg.id);

    // 验证 NEW-19: 上锁态过滤后绝不泄露 福利向 子目录与页数，且封面切换为公开图、纯限制级画集彻底隐藏
    const { galleryView, hiddenMatureWorkKeys } = filterGalleryIndexForLockedView(scanned);
    assert.equal(galleryView.assets.some((a) => a.mature), false);
    assert.equal(galleryView.artistCollections.length, 1, '纯限制级文件夹画集上锁态应隐藏');
    const lockedMix = galleryView.artistCollections[0];
    assert.equal(lockedMix.name, 'ArtistMix');
    assert.equal(lockedMix.pageCount, 1);
    assert.equal(lockedMix.sizeBytes, mixPubImg.sizeBytes);
    assert.equal(lockedMix.coverAssetId, mixPubImg.id, '上锁态封面 ID 必须切换为过滤后的公开图');
    assert.deepEqual(lockedMix.subFolders, [{ name: '02.常规', count: 1 }]);
    assert.equal(JSON.stringify(galleryView.artistCollections).includes('福利向'), false, '上锁态画集不得泄露限制级子目录名');
    assert.equal(galleryView.stats.artistStreamablePages, 1);
    assert.equal(galleryView.wallpaperEngine.items.length, 1);
    assert.equal(hiddenMatureWorkKeys.has(pureCol.workKey), true);
    assert.equal(hiddenMatureWorkKeys.has(mixMatImg.workKey), true);
    assert.equal(hiddenMatureWorkKeys.has(matWe.workKey), true);
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('NEW-20, NEW-21 & NEW-24: 启用 matureVault 禁 legacyPolicyKey 静默升级、按 (diskUid,relPath) 判权防跨盘误杀、vault 热插拔刷新与离线 allowHiddenRoot 收紧', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-new20-21-24-'));
  try {
    const driveQ = path.join(tmpBase, 'driveQ');
    const driveR = path.join(tmpBase, 'driveR');
    const portalRoot = path.join(tmpBase, 'portal');
    fs.mkdirSync(path.join(driveQ, 'PrivateBox', 'VaultShelf'), { recursive: true });
    fs.writeFileSync(path.join(driveQ, 'PrivateBox', 'VaultShelf', 'secret-doc.txt'), 'secret-content', 'utf8');
    fs.mkdirSync(path.join(driveR, 'PrivateBox', 'VaultShelf'), { recursive: true });
    fs.writeFileSync(path.join(driveR, 'PrivateBox', 'VaultShelf', 'stranger-file.txt'), 'stranger-content', 'utf8');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });

    const baseCfg = {
      libraryId: 'lib-vault-guard-test',
      drives: [
        { id: 'Q', diskUid: 'disk-q', root: 'Q:\\', label: '盘Q', role: 'primary' },
        { id: 'R', diskUid: 'disk-r', root: 'R:\\', label: '盘R', role: 'media-overflow' }
      ],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      categories: [{
        id: 'literature',
        title: '文学',
        sources: [
          { drive: 'Q', diskUid: 'disk-q', path: 'literature', strategy: 'tree' },
          { drive: 'R', diskUid: 'disk-r', path: 'literature', strategy: 'tree' }
        ]
      }]
    };
    const vaultEnabledCfg = {
      ...baseCfg,
      matureVault: {
        enabled: true,
        folderNames: ['R18Zone'],
        sources: [
          { drive: 'Q', diskUid: 'disk-q', path: 'literature/private-zone', strategy: 'tree', allowHiddenRoot: true },
          { drive: 'Q', diskUid: 'disk-q', path: 'PrivateBox', strategy: 'tree', allowHiddenRoot: true }
        ]
      }
    };
    const implicitVaultCfg = {
      ...baseCfg,
      matureVault: {
        folderNames: ['R18Zone']
      }
    };

    // === NEW-20: 启用 matureVault 时禁止 legacyPolicyKey 与新策略静默等价或自动升级 ===
    const oldLegacy = legacyPolicyKey(baseCfg);
    assert.equal(indexPolicyMatches(oldLegacy, baseCfg), true, '未启用 matureVault 时保持旧库兼容');
    assert.equal(indexPolicyMatches(oldLegacy, vaultEnabledCfg), false, '启用 matureVault 后禁止 legacyPolicyKey 等价');
    assert.equal(indexPolicyMatches(oldLegacy, implicitVaultCfg), false, '含有效分级规则时禁止 legacyPolicyKey 等价');

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    try {
      db.upsertDisk({ diskUid: 'disk-q', displayCode: 'Q', label: '盘Q', role: 'primary' });
      db.setMeta('policy:disk-q', oldLegacy);
      db.setMeta('scan_policy', oldLegacy);

      assert.equal(isDiskPolicyValid(db, 'disk-q', vaultEnabledCfg), false);
      assert.equal(isDiskPolicyOutdated(db, 'disk-q', vaultEnabledCfg), true);
      assert.equal(upgradeDiskPolicyCanonicalIfEquivalent(db, vaultEnabledCfg), 0, '启用 matureVault 时严禁静默盖新章');
      assert.equal(db.getMeta('policy_canonical:disk-q'), null);
      assert.equal(db.getMeta('scan_policy'), oldLegacy);

      // 未启用 matureVault 的配置才允许等价升级
      assert.equal(isDiskPolicyValid(db, 'disk-q', baseCfg), true);
      assert.equal(isDiskPolicyOutdated(db, 'disk-q', baseCfg), false);
      assert.ok(upgradeDiskPolicyCanonicalIfEquivalent(db, baseCfg) >= 1);
      assert.equal(db.getMeta('policy_canonical:disk-q'), canonicalPolicyKey(baseCfg));
    } finally {
      db.close();
    }

    // === NEW-21: 统一按 (diskUid, relPath) 判权，防跨盘同名路径与换盘符误杀 ===
    const blocked = workbenchPathFilter(vaultEnabledCfg);
    assert.equal(blocked('disk-q', 'literature/private-zone/secret-q.txt'), true);
    assert.equal(blocked('disk-r', 'literature/private-zone/public-r.txt'), false, '跨盘同名相对路径不得误杀盘R公开书');
    assert.equal(isMatureVaultRelPath('disk-q', 'literature/private-zone/secret-q.txt', vaultEnabledCfg), true);
    assert.equal(isMatureVaultRelPath('disk-r', 'literature/private-zone/public-r.txt', vaultEnabledCfg), false);

    // 即使盘 R 换盘符挂载到原盘 Q 的盘符 Q:\，publishable 与 isMatureVaultPath(带 liveDisks) 也不得误杀盘 R 公开书
    const pubBookOnRAtQ = {
      categoryId: 'literature',
      diskUid: 'disk-r',
      relPath: 'literature/private-zone/public-r.txt',
      path: 'Q:\\literature\\private-zone\\public-r.txt'
    };
    const secretBookOnQAtZ = {
      categoryId: 'literature',
      diskUid: 'disk-q',
      relPath: 'literature/private-zone/secret-q.txt',
      path: 'Z:\\literature\\private-zone\\secret-q.txt'
    };
    assert.equal(publishable(pubBookOnRAtQ, vaultEnabledCfg, blocked), true, '换盘符后盘R公开书不应被 publishable 误杀');
    assert.equal(publishable(secretBookOnQAtZ, vaultEnabledCfg, blocked), false, '盘Q私密书无论挂到哪个盘符都必须拦截');

    const liveSwapped = [
      { diskUid: 'disk-r', displayCode: 'Q', currentRoot: 'Q:\\', isOnline: true },
      { diskUid: 'disk-q', displayCode: 'Z', currentRoot: 'Z:\\', isOnline: true }
    ];
    assert.equal(isMatureVaultPath('Q:\\literature\\private-zone\\public-r.txt', vaultEnabledCfg, liveSwapped), false);
    assert.equal(isMatureVaultPath('Z:\\literature\\private-zone\\secret-q.txt', vaultEnabledCfg, liveSwapped), true);

    // === NEW-24: getVaultCatalog refresh=true 刷新 liveDisks + 禁盘符串扫陌生盘 + 收紧离线 allowHiddenRoot ===
    const cache = { policy: 'p1', data: null, builtAtMs: 0 };
    let onlineNow = false;
    let refreshProbeCalls = 0;
    const refreshLiveDisks = () => {
      refreshProbeCalls++;
      return onlineNow
        ? [{ diskUid: 'disk-q', displayCode: 'Q', currentRoot: driveQ, isOnline: true }]
        : [];
    };

    // 1) 离线启动：初始 0 项
    const catCold = getVaultCatalog({
      config: vaultEnabledCfg,
      liveDisks: [],
      refresh: false,
      refreshLiveDisks,
      cache,
      policy: 'p1',
      nowMs: 1000
    });
    assert.equal(catCold.items.length, 0);
    assert.equal(refreshProbeCalls, 0);

    // 2) 热插拔盘 Q 上线：refresh=false 命中旧缓存仍 0 项；refresh=true 强制刷新 liveDisks 立即扫出私密项
    onlineNow = true;
    const catCached = getVaultCatalog({
      config: vaultEnabledCfg,
      liveDisks: [],
      refresh: false,
      refreshLiveDisks,
      cache,
      policy: 'p1',
      nowMs: 2000
    });
    assert.equal(catCached.items.length, 0);

    const catRefreshed = getVaultCatalog({
      config: vaultEnabledCfg,
      liveDisks: [],
      refresh: true,
      refreshLiveDisks,
      cache,
      policy: 'p1',
      nowMs: 2500
    });
    assert.equal(refreshProbeCalls, 1, 'refresh=true 必须触发强制刷新 liveDisks');
    assert.equal(catRefreshed.items.length, 1);
    assert.equal(catRefreshed.items[0].name, 'secret-doc.txt');
    assert.equal(catRefreshed.liveDisks.length, 1);

    // 3) 盘 Q 离线而陌生盘占用了盘符 Q：严禁回落盘符串扫陌生盘
    const strangerOnly = [{ diskUid: 'disk-stranger', displayCode: 'Q', id: 'Q', currentRoot: driveR, isOnline: true }];
    const catStranger = buildMatureVaultCatalog({ config: vaultEnabledCfg, disks: strangerOnly });
    assert.equal(catStranger.items.length, 0, 'diskUid 缺席时严禁回落盘符串扫陌生盘');

    // 配对库若来源未写 diskUid 且 drives 无匹配，同样拒绝盲扫
    const missingUidCfg = {
      ...vaultEnabledCfg,
      drives: [{ id: 'F', diskUid: 'disk-f-only', root: 'F:\\', role: 'primary' }],
      matureVault: {
        enabled: true,
        sources: [{ drive: 'Q', path: 'PrivateBox', strategy: 'tree', allowHiddenRoot: true }]
      }
    };
    assert.equal(buildMatureVaultCatalog({ config: missingUidCfg, disks: strangerOnly }).items.length, 0);

    // 4) 离线或配对未传 liveDisks 时严格收紧 allowHiddenRoot；仅目标盘在线且 diskUid 匹配才放行
    const targetFile = path.join(driveQ, 'PrivateBox', 'VaultShelf', 'secret-doc.txt');
    assert.equal(findMatchingHiddenAllowedRoot(targetFile, vaultEnabledCfg, []), '', '无在线盘时必须收紧 allowHiddenRoot');
    assert.equal(
      findMatchingHiddenAllowedRoot(targetFile, vaultEnabledCfg, [{ diskUid: 'disk-q', displayCode: 'Q', currentRoot: driveQ, isOnline: false }]),
      '',
      '目标盘离线时必须收紧 allowHiddenRoot'
    );
    assert.equal(
      findMatchingHiddenAllowedRoot(targetFile, vaultEnabledCfg, strangerOnly),
      '',
      '陌生盘占盘符时必须收紧 allowHiddenRoot'
    );
    assert.equal(
      findMatchingHiddenAllowedRoot(targetFile, vaultEnabledCfg, null),
      '',
      '已配对库未传入实时挂载列表时必须收紧 allowHiddenRoot'
    );
    assert.equal(
      findMatchingHiddenAllowedRoot(targetFile, vaultEnabledCfg, [{ diskUid: 'disk-q', displayCode: 'Q', currentRoot: driveQ, isOnline: true }]).toLowerCase(),
      path.join(driveQ, 'PrivateBox').toLowerCase(),
      '仅目标盘确认在线且 diskUid 匹配时放行 allowHiddenRoot'
    );
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('NEW-08(gallery/books) & NEW-39: 损坏/旧 schema 索引全盘在线自动自愈、断盘保留原件，以及大小写不敏感共享源根解析', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-new08-new39-gb-'));
  try {
    const fakeDrive = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(tmpBase, 'portal');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(fakeDrive, '6.画廊', '1.单图'), { recursive: true });
    fs.mkdirSync(path.join(fakeDrive, '5.文学', '1.小说'), { recursive: true });
    fs.writeFileSync(path.join(fakeDrive, '6.画廊', '1.单图', 'sample.png'), makePngBuffer(1280, 720));
    fs.writeFileSync(path.join(fakeDrive, '5.文学', '1.小说', '测试小说.txt'), '第一章 开始\n这是一段用于自愈回归测试的正文。\n', 'utf8');

    // NEW-39: drives 注册大写 id='F' 与自定义 diskUid，来源故意写小写 drive='f' 且省略 diskUid
    const cfg = {
      libraryId: 'lib-new08-39-test',
      drives: [{ id: 'F', diskUid: 'uid-custom-f', root: fakeDrive, label: '主盘F', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      categories: [
        { id: 'gallery', title: '画廊', sources: [{ drive: 'f', path: '6.画廊', strategy: 'tree' }] },
        { id: 'literature', title: '文学', sources: [{ drive: 'f', path: '5.文学', strategy: 'tree' }] }
      ]
    };

    // 验证共享大小写不敏感 helper
    assert.equal(resolveSourceDiskUid({ drive: 'f', path: '6.画廊' }, cfg), 'uid-custom-f');
    const resolvedGal = resolveWorkbenchSourceRoot({ drive: 'f', path: '6.画廊' }, cfg, new Map([['uid-custom-f', fakeDrive]]));
    assert.ok(resolvedGal && resolvedGal.diskUid === 'uid-custom-f');
    const untiedFallback = buildWorkbenchFallbackMountMap({ ...cfg, libraryId: '' }, null);
    assert.equal(untiedFallback.get('uid-custom-f'), fakeDrive);

    const galleryIdxFile = path.join(portalRoot, 'data', 'gallery-index.json');
    const booksIdxFile = path.join(portalRoot, 'data', 'books-index.json');
    const mountsOnline = new Map([['uid-custom-f', fakeDrive]]);
    const mountsOffline = new Map();

    // 1) 截断坏 JSON：全盘在线（普通扫描 & forceReprobe）均自愈覆盖重建
    const brokenJson = '{"schemaVersion":"broken';
    for (const forceReprobe of [false, true]) {
      fs.writeFileSync(galleryIdxFile, brokenJson, 'utf8');
      fs.writeFileSync(booksIdxFile, brokenJson, 'utf8');
      const gRes = await scanGalleryIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe, writeToDisk: true });
      const bRes = await scanBooksIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe, writeToDisk: true });
      assert.equal(gRes.assets.length, 1);
      assert.equal(gRes.assets[0].diskUid, 'uid-custom-f');
      assert.equal(bRes.books.length, 1);
      assert.equal(bRes.books[0].diskUid, 'uid-custom-f');
      assert.equal(JSON.parse(fs.readFileSync(galleryIdxFile, 'utf8')).assets.length, 1);
      assert.equal(JSON.parse(fs.readFileSync(booksIdxFile, 'utf8')).books.length, 1);
    }

    // 2) 旧 schema 版本：全盘在线同样自愈覆盖重建
    const legacySchemaJson = JSON.stringify({ schemaVersion: '0.9-legacy', assets: [], books: [] });
    fs.writeFileSync(galleryIdxFile, legacySchemaJson, 'utf8');
    fs.writeFileSync(booksIdxFile, legacySchemaJson, 'utf8');
    const gLegacyHealed = await scanGalleryIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe: true, writeToDisk: true });
    const bLegacyHealed = await scanBooksIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe: true, writeToDisk: true });
    assert.equal(gLegacyHealed.assets.length, 1);
    assert.equal(bLegacyHealed.books.length, 1);

    // 3) 断盘（scan.partial === true）遇损坏索引必须抛错且原封不动保留坏原件字节
    fs.writeFileSync(galleryIdxFile, brokenJson, 'utf8');
    fs.writeFileSync(booksIdxFile, brokenJson, 'utf8');
    await assert.rejects(() => scanGalleryIndex({ config: cfg, portalRoot, mounts: mountsOffline, writeToDisk: true }));
    await assert.rejects(() => scanBooksIndex({ config: cfg, portalRoot, mounts: mountsOffline, writeToDisk: true }));
    assert.equal(fs.readFileSync(galleryIdxFile, 'utf8'), brokenJson, '断盘时不得覆盖损坏的 gallery-index.json 原件');
    assert.equal(fs.readFileSync(booksIdxFile, 'utf8'), brokenJson, '断盘时不得覆盖损坏的 books-index.json 原件');
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('W5 NEW-02 & NEW-19: 上锁态 /api/gallery/mark 403、/api/gallery/tags/batch 零回显零写库、混合画集投影与限制级 no-store 零缩略图写盘', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-w5-gal-sec-'));
  const diskRoot = path.join(tmpBase, 'drive-f');
  const portalRoot = path.join(tmpBase, 'portal');
  let srv = null;
  try {
    const pubImg = path.join(diskRoot, '6.画廊', '2.作品集', '混合画师', '日常', 'pub1.png');
    const matImg = path.join(diskRoot, '6.画廊', '2.作品集', '混合画师', '福利向', 'secret1.png');
    const pureMatImg = path.join(diskRoot, '6.画廊', '2.作品集', '纯限制画师', '福利向', 'only_secret.png');
    const largeMatImg = path.join(diskRoot, '6.画廊', '1.壁纸与同人图', '福利向', 'big_secret.png');
    const weRoot = path.join(diskRoot, '6.画廊', '3.壁纸库', '3.动态壁纸_WallpaperEngine');
    const matWeDir = path.join(weRoot, 'SecretWeb_998877');
    fs.mkdirSync(path.dirname(pubImg), { recursive: true });
    fs.mkdirSync(path.dirname(matImg), { recursive: true });
    fs.mkdirSync(path.dirname(pureMatImg), { recursive: true });
    fs.mkdirSync(path.dirname(largeMatImg), { recursive: true });
    fs.mkdirSync(matWeDir, { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });

    const smallPng = makePngBuffer(800, 600);
    // 构造 >170KB 的大 PNG 确保正常图片会进入缩略图生成路径，用来实证限制级图片零落盘 data/gallery-thumbs/
    const largePng = Buffer.concat([makePngBuffer(1920, 1080), Buffer.alloc(180 * 1024, 0x41)]);
    fs.writeFileSync(pubImg, smallPng);
    fs.writeFileSync(matImg, smallPng);
    fs.writeFileSync(pureMatImg, smallPng);
    fs.writeFileSync(largeMatImg, largePng);
    fs.writeFileSync(path.join(matWeDir, 'project.json'), JSON.stringify({ title: '限制动态壁纸', type: 'web', file: 'index.html', preview: 'preview.png' }), 'utf8');
    fs.writeFileSync(path.join(matWeDir, 'preview.png'), largePng);
    fs.writeFileSync(path.join(matWeDir, 'index.html'), '<!doctype html><html><body>secret-we</body></html>', 'utf8');
    fs.writeFileSync(path.join(weRoot, 'wallpaper_catalog.json'), JSON.stringify({
      summary: { total_items: 1, total_bytes: largePng.length + 100 },
      items: [{
        workshop_id: '998877',
        title: '限制动态壁纸',
        folder_name: 'SecretWeb_998877',
        display_type: 'web',
        content_rating: 'Mature',
        tags: ['Anime'],
        playlists: [],
        entry_file: 'index.html',
        preview_rel: 'preview.png',
        file_count: 3,
        total_bytes: largePng.length + 100,
        latest_mtime: 1720000000,
        has_executable: false
      }]
    }, null, 2), 'utf8');

    const diskUid = 'disk-w5-gal-sec';
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid, label: '画廊测试盘', role: 'primary' }));
    const cfg = {
      libraryId: 'lib-w5-gal-sec',
      drives: [{ id: 'F', diskUid, root: diskRoot, label: '画廊测试盘', role: 'primary', volumeSerial: 'W5GAL001' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
      matureVault: { enabled: true, folderNames: ['R18分级密室'], sources: [] },
      categories: [
        { id: 'gallery', order: 1, title: '画廊', sources: [{ drive: 'F', diskUid, path: '6.画廊', strategy: 'tree', minShelfDepth: 1 }] }
      ]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    try {
      db.setMeta('library_id', cfg.libraryId);
      db.upsertDisk({ diskUid, displayCode: 'F', label: '画廊测试盘', role: 'primary', lastSeenMs: Date.now() });
      db.replaceDiskItems(diskUid, [{
        id: 'gal-root',
        workKey: 'w:gallery:root',
        categoryId: 'gallery',
        subCategory: '',
        folderPath: [],
        name: '6.画廊',
        diskUid,
        relPath: '6.画廊',
        path: path.join(diskRoot, '6.画廊'),
        type: 'dir',
        ext: '',
        sizeBytes: 100,
        mtimeMs: Date.now(),
        pinned: false,
        sortOrder: 0,
        meta: {}
      }]);
    } finally {
      db.close();
    }
    publish(portalRoot, {
      templateRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      mounts: new Map([[diskUid, diskRoot]])
    });

    srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '画廊测试盘', volumeSerial: 'W5GAL001', driveType: 'Removable', ready: true }]
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const rc = await fetch(`${base}/api/catalog`, {
      method: 'POST',
      headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
    });
    const token = (await rc.json()).session;
    const hdrs = { 'x-portal-token': token, origin: base, 'sec-fetch-site': 'same-origin' };

    // 设置并解锁分级区，先给限制级资产写入私密笔记与标签，再上锁验证越权零回显
    const rSetup = await fetch(`${base}/api/vault/setup`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'w5-secret-pass' })
    });
    assert.equal(rSetup.status, 200);
    const vt = (await rSetup.json()).vaultToken;
    assert.ok(vt);
    const vaultHdrs = { ...hdrs, 'x-vault-token': vt };

    const rIdxUnlocked = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: vaultHdrs });
    assert.equal(rIdxUnlocked.status, 200);
    const jUnlocked = await rIdxUnlocked.json();
    const pubAsset = jUnlocked.gallery.assets.find((a) => /pub1\.png$/i.test(a.relPath));
    const matAsset = jUnlocked.gallery.assets.find((a) => /big_secret\.png$/i.test(a.relPath));
    const pureMatCol = jUnlocked.gallery.artistCollections.find((c) => c.name.includes('纯限制画师'));
    const matWe = jUnlocked.gallery.wallpaperEngine.items.find((w) => w.mature);
    assert.ok(pubAsset && matAsset && pureMatCol && matWe);

    // 解锁态给限制级作品写入私密标签与私密笔记
    const rSeedMat = await fetch(`${base}/api/gallery/mark`, {
      method: 'POST',
      headers: { ...vaultHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ workKey: matAsset.workKey, starred: true, tags: ['绝密标签'], note: '绝密私房笔记' })
    });
    assert.equal(rSeedMat.status, 200);

    // 验证 NEW-19：解锁态请求限制级缩略图、原图与网页壁纸均返回 Cache-Control: private, no-store 且零写入 data/gallery-thumbs/
    const thumbsDir = path.join(portalRoot, 'data', 'gallery-thumbs');
    const rMatThumb = await fetch(`${base}/api/gallery/thumb?id=${encodeURIComponent(matAsset.id)}`, { headers: vaultHdrs });
    assert.equal(rMatThumb.status, 200);
    assert.equal(rMatThumb.headers.get('cache-control'), 'private, no-store');
    await rMatThumb.arrayBuffer();

    const rMatImg = await fetch(`${base}/api/gallery/image?id=${encodeURIComponent(matAsset.id)}`, { headers: vaultHdrs });
    assert.equal(rMatImg.status, 200);
    assert.equal(rMatImg.headers.get('cache-control'), 'private, no-store');
    await rMatImg.arrayBuffer();

    const rMatWeThumb = await fetch(`${base}/api/gallery/thumb?weId=${encodeURIComponent(matWe.id)}`, { headers: vaultHdrs });
    assert.equal(rMatWeThumb.status, 200);
    assert.equal(rMatWeThumb.headers.get('cache-control'), 'private, no-store');
    await rMatWeThumb.arrayBuffer();

    const rMatWeWeb = await fetch(`${base}/api/gallery/we-web/${encodeURIComponent(token)}/${encodeURIComponent(matWe.id)}/index.html`, {
      headers: { 'x-vault-token': vt }
    });
    assert.equal(rMatWeWeb.status, 200);
    assert.equal(rMatWeWeb.headers.get('cache-control'), 'private, no-store');
    await rMatWeWeb.text();

    const thumbFiles = fs.existsSync(thumbsDir) ? fs.readdirSync(thumbsDir) : [];
    assert.equal(thumbFiles.length, 0, '限制级画廊资产缩略图严禁落盘 data/gallery-thumbs/');

    // 上锁会话
    const rLock = await fetch(`${base}/api/vault/lock`, { method: 'POST', headers: vaultHdrs });
    assert.equal(rLock.status, 200);

    // 验证 NEW-19 上锁态混合文件夹画集视图投影：隐藏纯限制画集，重算混合画集且零暴露「福利向」
    const rIdxLocked = await fetch(`${base}/api/gallery/index`, { headers: hdrs });
    assert.equal(rIdxLocked.status, 200);
    const jLocked = await rIdxLocked.json();
    assert.equal(jLocked.gallery.artistCollections.some((c) => c.name.includes('纯限制画师')), false);
    const mixedLocked = jLocked.gallery.artistCollections.find((c) => c.name.includes('混合画师'));
    assert.ok(mixedLocked, '混合画集公开页应保留');
    assert.equal(mixedLocked.pageCount, 1);
    assert.equal(mixedLocked.coverAssetId, pubAsset.id);
    assert.equal(mixedLocked.subFolders.some((sf) => /福利向/.test(sf.name)), false);
    assert.equal(jLocked.marks[matAsset.workKey], undefined, '上锁态索引不得返回限制级标注');

    // 验证 NEW-02：上锁态 POST /api/gallery/mark 命中限制级资产/画集/壁纸均返回 403 { ok:false, locked:true }，绝不回显私密笔记
    for (const wk of [matAsset.workKey, pureMatCol.workKey, matWe.workKey]) {
      const rDen = await fetch(`${base}/api/gallery/mark`, {
        method: 'POST',
        headers: { ...hdrs, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: wk, tags: ['探测'] })
      });
      assert.equal(rDen.status, 403);
      const jDen = await rDen.json();
      assert.equal(jDen.ok, false);
      assert.equal(jDen.locked, true);
      assert.equal(JSON.stringify(jDen).includes('绝密'), false);
    }

    // 验证 NEW-02：上锁态 POST /api/gallery/tags/batch（batch 与 import 双模式）对限制级项静默跳过，零写库、零计入 matched、零回显私密标签/笔记
    const rBatchLocked = await fetch(`${base}/api/gallery/tags/batch`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'batch', items: [matAsset.workKey, pubAsset.workKey], addTags: ['公开标签'] })
    });
    assert.equal(rBatchLocked.status, 200);
    const jBatchLocked = await rBatchLocked.json();
    assert.equal(jBatchLocked.matched, 1);
    assert.equal(jBatchLocked.skipped, 1);
    assert.equal(jBatchLocked.updatedMarks[matAsset.workKey], undefined);
    assert.ok(jBatchLocked.updatedMarks[pubAsset.workKey]);
    assert.equal(JSON.stringify(jBatchLocked).includes('绝密'), false);

    const rImportLocked = await fetch(`${base}/api/gallery/tags/batch`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'import',
        entries: [
          { workKey: matAsset.workKey, tags: ['篡改导入'], note: '篡改笔记' },
          { relPath: matAsset.relPath, tags: ['按路径探测'] }
        ]
      })
    });
    assert.equal(rImportLocked.status, 200);
    const jImportLocked = await rImportLocked.json();
    assert.equal(jImportLocked.matched, 0);
    assert.equal(jImportLocked.skipped, 2);
    assert.deepEqual(jImportLocked.updatedMarks, {});

    // 核查 DB：限制级原私密标注原封不动未被篡改
    const checkDb = openLibraryDb(path.join(portalRoot, 'data', 'library.db'), { readonly: true });
    try {
      const stored = checkDb.getUserMark(matAsset.workKey);
      assert.equal(stored.note, '绝密私房笔记');
      assert.deepEqual(stored.lastPosition?.galleryTags, ['绝密标签']);
    } finally {
      checkDb.close();
    }
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('W5 NEW-23, NEW-24 & NEW-38: 缺主索引/改策略单刷工作台在线、离线启动热插拔 /api/vault/catalog?refresh=1 与分级裸图漫画 reqState', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-w5-hotplug-'));
  const diskRoot = path.join(tmpBase, 'drive-f');
  const portalRoot = path.join(tmpBase, 'portal');
  let srv = null;
  try {
    const pubGal = path.join(diskRoot, '6.画廊', '1.壁纸与同人图', 'online_ok.png');
    const vaultMangaDir = path.join(diskRoot, '2.漫画', '福利向', '私密裸图漫');
    const vaultPage0 = path.join(vaultMangaDir, '001.png');
    fs.mkdirSync(path.dirname(pubGal), { recursive: true });
    fs.mkdirSync(vaultMangaDir, { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.writeFileSync(pubGal, makePngBuffer(640, 480));
    fs.writeFileSync(vaultPage0, makePngBuffer(500, 700));

    const diskUid = 'disk-w5-hotplug';
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid, label: '热插拔盘', role: 'primary' }));
    const cfg = {
      libraryId: 'lib-w5-hotplug',
      drives: [{ id: 'F', diskUid, root: diskRoot, label: '热插拔盘', role: 'primary', volumeSerial: 'W5HOT001' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
      matureVault: {
        enabled: true,
        folderNames: ['福利向'],
        sources: [{ drive: 'F', diskUid, path: '2.漫画\\福利向', strategy: 'tree' }]
      },
      categories: [
        { id: 'manga', order: 1, title: '漫画', sources: [{ drive: 'F', diskUid, path: '2.漫画', strategy: 'tree' }] },
        { id: 'gallery', order: 2, title: '画廊', sources: [{ drive: 'F', diskUid, path: '6.画廊', strategy: 'tree', minShelfDepth: 1 }] }
      ]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    try {
      db.setMeta('library_id', cfg.libraryId);
      db.upsertDisk({ diskUid, displayCode: 'F', label: '热插拔盘', role: 'primary', lastSeenMs: Date.now() });
    } finally {
      db.close();
    }

    // 1) 故意不生成 library-index.json，并且启动时模拟硬盘处于离线状态
    let pluggedIn = false;
    const driveEntry = { root: diskRoot, driveLetter: 'F', volumeLabel: '热插拔盘', volumeSerial: 'W5HOT001', driveType: 'Removable', ready: true };
    srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => (pluggedIn ? [driveEntry] : [])
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const token = getOrCreateLocalToken(portalRoot);
    const hdrs = { 'x-portal-token': token, origin: base, 'sec-fetch-site': 'same-origin' };

    const rSetup = await fetch(`${base}/api/vault/setup`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'hotplug-pass' })
    });
    const vt = (await rSetup.json()).vaultToken;
    const vaultHdrs = { ...hdrs, 'x-vault-token': vt };

    // 离线态 /api/vault/catalog 为 0
    const rVaultOff = await fetch(`${base}/api/vault/catalog`, { headers: vaultHdrs });
    assert.equal(rVaultOff.status, 200);
    assert.equal((await rVaultOff.json()).items.length, 0);

    // 2) 热插拔接入移动硬盘（仍缺 library-index.json！）
    pluggedIn = true;

    // NEW-24: /api/vault/catalog?refresh=1 强制刷新 liveDisks 并识别热插拔内容
    const rVaultOn = await fetch(`${base}/api/vault/catalog?refresh=1`, { headers: vaultHdrs });
    assert.equal(rVaultOn.status, 200);
    const jVaultOn = await rVaultOn.json();
    assert.ok(jVaultOn.items.length >= 1, '热插拔后 /api/vault/catalog?refresh=1 应识别私密区作品');

    // NEW-38: 解锁态访问分级裸图漫画目录 /api/manga/toc 与 /api/manga/page（走 reqState 而非 ctx）
    const rMangaToc = await fetch(`${base}/api/manga/toc`, {
      method: 'POST',
      headers: { ...vaultHdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ path: vaultMangaDir })
    });
    assert.equal(rMangaToc.status, 200);
    const jMangaToc = await rMangaToc.json();
    assert.equal(jMangaToc.ok, true);
    assert.ok(jMangaToc.volumes.length >= 1 && jMangaToc.volumes[0].kind === 'images');

    const rMangaPage = await fetch(`${base}/api/manga/page?path=${encodeURIComponent(vaultMangaDir)}&page=0`, {
      headers: vaultHdrs
    });
    assert.equal(rMangaPage.status, 200, '裸图分级漫画读页传入 reqState 必须返回 200 而非 403');
    const pageBuf = Buffer.from(await rMangaPage.arrayBuffer());
    assert.equal(pageBuf[0], 0x89);

    // NEW-23a: 缺 library-index.json 时单刷画廊仍识别在线盘，不再假离线返回 0
    const rGalMissingIdx = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: hdrs });
    assert.equal(rGalMissingIdx.status, 200);
    const jGalMissingIdx = await rGalMissingIdx.json();
    assert.equal(jGalMissingIdx.gallery.assets.length, 1, '缺主索引时单刷画廊必须识别在线盘');

    // NEW-23b: 存在旧策略不匹配的 library-index.json 时，单刷画廊仍识别在线盘
    fs.writeFileSync(path.join(portalRoot, 'data', 'library-index.json'), JSON.stringify({
      generatedAtLocal: '2026-01-01',
      policy: 'outdated-policy-hash',
      drives: [],
      items: []
    }), 'utf8');
    const rGalStalePolicy = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: hdrs });
    assert.equal(rGalStalePolicy.status, 200);
    const jGalStalePolicy = await rGalStalePolicy.json();
    assert.equal(jGalStalePolicy.gallery.assets.length, 1, '主索引策略失效时单刷画廊仍须正常在线');
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V3.3-S2a-1: Schema 2.4.0 瘦身剥离内联 pages[]、生成混合/纯限制级安全摘要且上锁态零泄露', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-v33-schema240-'));
  try {
    const diskRoot = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(tmpBase, 'portal');
    const colDir = path.join(diskRoot, '6.画廊', '2.作品集、设定集');
    const auxDir = path.join(diskRoot, '6.画廊', '画集元数据目录');
    fs.mkdirSync(colDir, { recursive: true });
    fs.mkdirSync(auxDir, { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });

    // 1) 混合流式 ZIP：刻意把「01.福利向」排在「02.常规」之前，校验 publicCoverPageIndex 跳过敏感页
    const mixedZip = makeStoredZip([
      { name: '01.福利向/001_secret.png', data: makePngBuffer(800, 600) },
      { name: '02.常规/002_public.png', data: makePngBuffer(1200, 900) },
      { name: '02.常规/003_public.png', data: makePngBuffer(1200, 900) }
    ]);
    fs.writeFileSync(path.join(colDir, 'Mixed_Artbook.zip'), mixedZip);

    // 2) 纯限制级流式 ZIP：全在福利向子目录
    const pureSecretZip = makeStoredZip([
      { name: '福利向/001_nsfw.png', data: makePngBuffer(900, 600) },
      { name: '福利向/002_nsfw.png', data: makePngBuffer(900, 600) }
    ]);
    fs.writeFileSync(path.join(colDir, 'PureSecret_Artbook.zip'), pureSecretZip);

    // 3) 辅助目录放一张封面图：验证 gallery.auxFolderNames 防误扫
    fs.writeFileSync(path.join(auxDir, 'should_ignore_aux.png'), makePngBuffer(480, 640));

    const diskUid = 'disk-v33-s2a';
    const cfg = {
      libraryId: 'lib-v33-s2a',
      drives: [{ id: 'F', diskUid, root: diskRoot, label: '测试盘', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      gallery: { metadataRelDir: '6.画廊/画集元数据目录', auxFolderNames: ['画集元数据目录'] },
      categories: [{ id: 'gallery', title: '画廊', sources: [{ drive: 'F', diskUid, path: '6.画廊', strategy: 'tree' }] }]
    };

    const scanned = await scanGalleryIndex({
      config: cfg,
      portalRoot,
      mounts: new Map([[diskUid, diskRoot]]),
      writeToDisk: true
    });
    assert.equal(scanned.schemaVersion, GALLERY_INDEX_SCHEMA);
    assert.equal(scanned.schemaVersion, '2.4.0');
    assert.equal(scanned.assets.length, 0, 'auxFolderNames 内辅助图绝不可误入画廊索引');
    assert.equal(scanned.artistCollections.length, 2);

    const diskJson = JSON.parse(fs.readFileSync(path.join(portalRoot, 'data', 'gallery-index.json'), 'utf8'));
    for (const col of diskJson.artistCollections) {
      assert.equal(col.pages, undefined, 'Schema 2.4.0 落盘索引禁止内嵌全量 pages[]');
    }

    const mixCol = scanned.artistCollections.find((c) => c.name.includes('Mixed_Artbook'));
    const pureCol = scanned.artistCollections.find((c) => c.name.includes('PureSecret_Artbook'));
    assert.ok(mixCol && pureCol);
    assert.equal(mixCol.pageCount, 3);
    assert.equal(mixCol.hasMaturePages, true);
    assert.equal(mixCol.publicPageCount, 2);
    assert.equal(mixCol.publicCoverPageIndex, 1, 'publicCoverPageIndex 应指向首个公开页索引 1');
    assert.deepEqual(mixCol.publicSubFolders, [{ name: '02.常规', count: 2 }]);

    assert.equal(pureCol.pageCount, 2);
    assert.equal(pureCol.hasMaturePages, true);
    assert.equal(pureCol.publicPageCount, 0);
    assert.equal(pureCol.publicCoverPageIndex, -1);

    // 上锁态投影：纯限制级隐藏，混合画集仅保留公开页且零泄露「福利向」
    const { galleryView, hiddenMatureWorkKeys } = filterGalleryIndexForLockedView(scanned);
    assert.equal(galleryView.artistCollections.length, 1);
    const lockedMix = galleryView.artistCollections[0];
    assert.equal(lockedMix.id, mixCol.id);
    assert.equal(lockedMix.pageCount, 2);
    assert.equal(lockedMix.coverPageIndex, 1);
    assert.equal(lockedMix.hasMaturePages, false);
    assert.deepEqual(lockedMix.subFolders, [{ name: '02.常规', count: 2 }]);
    assert.equal(JSON.stringify(galleryView).includes('福利向'), false);
    assert.equal(hiddenMatureWorkKeys.has(pureCol.workKey), true);
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V3.3-S2a-2: readArtistCollectionPages 按需读页（混合/纯限制级/PDF archive-bundle）与 collectionByRelKey O(1) 查找', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-v33-on-demand-'));
  try {
    const mixPath = path.join(tmpBase, 'Mixed_Book.zip');
    const purePath = path.join(tmpBase, 'Pure_NSFW.zip');
    const pdfBundlePath = path.join(tmpBase, 'PDF_SettingBook.zip');

    fs.writeFileSync(mixPath, makeStoredZip([
      { name: '01.福利向/p0.png', data: makePngBuffer(640, 480) },
      { name: '02.常规/p1.png', data: makePngBuffer(800, 600) },
      { name: '02.常规/p2.png', data: makePngBuffer(800, 600) }
    ]));
    fs.writeFileSync(purePath, makeStoredZip([
      { name: '福利向/secret.png', data: makePngBuffer(640, 480) }
    ]));
    fs.writeFileSync(pdfBundlePath, makeStoredZip([
      { name: '设定集正文.pdf', data: Buffer.from('%PDF-1.4\n%demo\n%%EOF') }
    ]));

    const mixRel = '6.画廊\\2.作品集、设定集\\Mixed_Book.zip';
    const lockedMix = await readArtistCollectionPages(mixPath, { unlocked: false, relPath: mixRel, diskUid: 'd1' });
    assert.equal(lockedMix.mode, 'streamable-zip');
    assert.equal(lockedMix.locked, false);
    assert.equal(lockedMix.pageCount, 2);
    assert.equal(lockedMix.totalPages, 2, '上锁态 totalPages 不得泄露隐藏敏感页数');
    assert.equal(lockedMix.hasMaturePages, false);
    assert.equal(lockedMix.pages[0].pageIndex, 1, '公开页保留原始 ZIP 自然序页码');
    assert.equal(lockedMix.pages[0].workKey, buildArtistPageWorkKey(mixRel, '02.常规/p1.png'));

    const unlockedMix = await readArtistCollectionPages(mixPath, { unlocked: true, relPath: mixRel, diskUid: 'd1' });
    assert.equal(unlockedMix.pageCount, 3);
    assert.equal(unlockedMix.hasMaturePages, true);
    assert.equal(unlockedMix.publicPageCount, 2);
    assert.equal(unlockedMix.publicCoverPageIndex, 1);

    const lockedPure = await readArtistCollectionPages(purePath, { unlocked: false, relPath: '6.画廊\\2.作品集、设定集\\Pure_NSFW.zip', diskUid: 'd1' });
    assert.equal(lockedPure.locked, true);
    assert.equal(lockedPure.pageCount, 0);
    assert.deepEqual(lockedPure.pages, []);

    const pdfRes = await readArtistCollectionPages(pdfBundlePath, { unlocked: false, relPath: '6.画廊\\2.作品集、设定集\\PDF_SettingBook.zip', diskUid: 'd1' });
    assert.equal(pdfRes.mode, 'archive-bundle');
    assert.equal(pdfRes.archiveBundle, true);
    assert.equal(pdfRes.pages.length, 0);
    assert.equal(pdfRes.nestedArchives.length, 1);
    assert.match(pdfRes.nestedArchives[0].name, /\.pdf$/i);

    // O(1) collectionByRelKey 与三段式 workKey 解析验证
    const parsedPage = parseArtistPageWorkKey(lockedMix.pages[0].workKey);
    assert.ok(parsedPage);
    assert.equal(parsedPage.entryName, '02.常规/p1.png');
    const lookup = buildGalleryLookup({
      assets: [],
      artistCollections: [{
        id: 'ac-demo-1',
        relPath: mixRel,
        workKey: buildGalleryAssetWorkKey(mixRel),
        mode: 'streamable-zip',
        pageCount: 3,
        publicPageCount: 2
      }]
    });
    assert.equal(lookupArtistCollectionByKey(lookup, parsedPage.collectionWorkKey)?.id, 'ac-demo-1');
    assert.equal(lookupArtistCollectionByKey(lookup, '6.画廊/2.作品集、设定集/MIXED_BOOK.ZIP')?.id, 'ac-demo-1');
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V3.3-S3-1: 画集新 4 接口端到端（按需读页/三段式内页红心鉴权/离线 409/封面缓存离线 200+ETag/PDF 404/手动编辑与重置）', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-v33-api-e2e-'));
  const diskRoot = path.join(tmpBase, 'driveF');
  const portalRoot = path.join(diskRoot, '0.个人图书馆门户');
  const colDir = path.join(diskRoot, '6.画廊', '2.作品集、设定集');
  const folderColDir = path.join(colDir, 'Folder_Artbook', 'Ch1');
  const metaDir = path.join(diskRoot, '6.画廊', '画集元数据目录');
  let srv = null;
  try {
    fs.mkdirSync(folderColDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });

    // 4 种代表性画集：混合流式 ZIP、文件夹画集、PDF archive-bundle、无元数据老画集、纯限制级 ZIP
    fs.writeFileSync(path.join(colDir, 'ArtSee_Hero.zip'), makeStoredZip([
      { name: '01.福利向/000_secret.png', data: makePngBuffer(640, 480) },
      { name: '02.常规/001_cover.png', data: makePngBuffer(800, 600) },
      { name: '02.常规/002_page.png', data: makePngBuffer(800, 600) }
    ]));
    fs.writeFileSync(path.join(folderColDir, '01.png'), makePngBuffer(800, 600));
    fs.writeFileSync(path.join(colDir, 'PDF_Bundle_Artbook.zip'), makeStoredZip([
      { name: '美术设定集.pdf', data: Buffer.from('%PDF-1.4\n%bundle\n%%EOF') }
    ]));
    fs.writeFileSync(path.join(colDir, 'Legacy_NoMeta.zip'), makeStoredZip([
      { name: 'p1.png', data: makePngBuffer(640, 480) }
    ]));
    fs.writeFileSync(path.join(colDir, 'Pure_Secret_Col.zip'), makeStoredZip([
      { name: '福利向/secret.png', data: makePngBuffer(640, 480) }
    ]));

    const diskUid = 'disk-v33-e2e';
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid, label: '画集主盘', role: 'primary' }));
    const cfg = {
      libraryId: 'lib-v33-e2e',
      drives: [{ id: 'F', diskUid, root: diskRoot, label: '画集主盘', role: 'primary', volumeSerial: 'V33E2E01' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['0.个人图书馆门户', '.library-disk.json'] },
      gallery: { metadataRelDir: '6.画廊/画集元数据目录', auxFolderNames: ['画集元数据目录'] },
      categories: [{ id: 'gallery', order: 1, title: '画廊', sources: [{ drive: 'F', diskUid, path: '6.画廊', strategy: 'tree', minShelfDepth: 1 }] }]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // 预置外置元数据（ArtSee 常规条目 + PDF archive-bundle 105 页）
    const storage = resolveGalleryMetaStoragePaths(portalRoot, cfg);
    assert.equal(storage.external, true);
    const heroWk = buildGalleryAssetWorkKey('6.画廊\\2.作品集、设定集\\ArtSee_Hero.zip');
    const pdfWk = buildGalleryAssetWorkKey('6.画廊\\2.作品集、设定集\\PDF_Bundle_Artbook.zip');
    updateGalleryMetadataEntry(storage, heroWk, {
      title: '英雄设定集',
      originalTitle: 'Hero Artworks',
      category: 'game',
      categoryLabel: '游戏设定集',
      year: 2024,
      creators: ['画师甲', '画师乙'],
      publisher: '测试出版社',
      isbn: '978-4-0000-0001-0',
      officialPageCount: 240,
      description: '完整官方画集简介正文。',
      source: 'artsee',
      sourceId: '101'
    }, { manual: false });
    updateGalleryMetadataEntry(storage, pdfWk, {
      title: 'PDF 设定集样例',
      category: 'movie',
      categoryLabel: '影视与动画设定集',
      year: 2022,
      officialPageCount: 105,
      description: '内嵌单份 PDF 的设定集。',
      source: 'artsee',
      sourceId: '529'
    }, { manual: false });

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    try {
      db.setMeta('library_id', cfg.libraryId);
      db.upsertDisk({ diskUid, displayCode: 'F', label: '画集主盘', role: 'primary', lastSeenMs: Date.now() });
    } finally { db.close(); }

    let diskOnline = true;
    const driveEntry = { root: diskRoot, driveLetter: 'F', volumeLabel: '画集主盘', volumeSerial: 'V33E2E01', driveType: 'Removable', ready: true };
    srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      syncPrimaryFn: async () => ({ skipped: true }),
      mountedDrivesProvider: () => (diskOnline ? [driveEntry] : [])
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const token = getOrCreateLocalToken(portalRoot);
    const hdrs = { 'x-portal-token': token, origin: base, 'sec-fetch-site': 'same-origin' };

    const rSetup = await fetch(`${base}/api/vault/setup`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'v33-vault-pass' })
    });
    const vt = (await rSetup.json()).vaultToken;
    const vaultHdrs = { ...hdrs, 'x-vault-token': vt };

    // 1) 解锁态刷索引拿到全部 5 个画集，写入 Hero 封面缓存后上锁
    const rIdxUnlock = await fetch(`${base}/api/gallery/index?refresh=1`, { headers: vaultHdrs });
    assert.equal(rIdxUnlock.status, 200);
    const colsAll = (await rIdxUnlock.json()).gallery.artistCollections;
    assert.equal(colsAll.length, 5);
    const heroCol = colsAll.find((c) => c.workKey === heroWk);
    const folderCol = colsAll.find((c) => c.mode === 'folder');
    const pdfCol = colsAll.find((c) => c.workKey === pdfWk);
    const legacyCol = colsAll.find((c) => c.name.includes('Legacy_NoMeta'));
    const pureCol = colsAll.find((c) => c.name.includes('Pure_Secret_Col'));
    assert.ok(heroCol && folderCol && pdfCol && legacyCol && pureCol);
    assert.equal(heroCol.hasMetadata, true);
    assert.equal(legacyCol.hasMetadata, false);

    // 预写入 Hero 封面缓存（有效 JPG 魔数）
    const miniJpg = makeJpegHeaderBuffer(480, 640, 1);
    writeGalleryCoverFile(storage.coversDir, heroCol.id, miniJpg);

    // 2) 上锁态接口契约校验
    const rPagesLocked = await fetch(`${base}/api/gallery/artist-pages?id=${encodeURIComponent(heroCol.id)}`, { headers: hdrs });
    assert.equal(rPagesLocked.status, 200);
    const jPagesLocked = await rPagesLocked.json();
    assert.equal(jPagesLocked.pageCount, 2, '上锁态仅返回 2 张公开页');
    assert.equal(jPagesLocked.hasMaturePages, false);
    assert.equal(jPagesLocked.pages[0].pageIndex, 1);

    const rFolderPages = await fetch(`${base}/api/gallery/artist-pages?id=${encodeURIComponent(folderCol.id)}`, { headers: hdrs });
    assert.equal(rFolderPages.status, 200);
    assert.equal((await rFolderPages.json()).mode, 'folder');

    const rPdfPages = await fetch(`${base}/api/gallery/artist-pages?id=${encodeURIComponent(pdfCol.id)}`, { headers: hdrs });
    assert.equal(rPdfPages.status, 200);
    const jPdfPages = await rPdfPages.json();
    assert.equal(jPdfPages.archiveBundle, true);
    assert.equal(jPdfPages.officialPageCount, 105);
    assert.equal(jPdfPages.pages.length, 0);
    assert.equal(jPdfPages.nestedArchives.length, 1);

    // 纯限制级画集上锁态 403（pages/detail/cover/metadata 四接口全拦）
    for (const url of [
      `${base}/api/gallery/artist-pages?id=${encodeURIComponent(pureCol.id)}`,
      `${base}/api/gallery/artist-detail?id=${encodeURIComponent(pureCol.id)}`,
      `${base}/api/gallery/artist-cover?id=${encodeURIComponent(pureCol.id)}`
    ]) {
      const r403 = await fetch(url, { headers: hdrs });
      assert.equal(r403.status, 403);
      assert.equal((await r403.json()).locked, true);
    }
    const rPureMeta403 = await fetch(`${base}/api/gallery/artist-metadata`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ id: pureCol.id, title: '越权编辑' })
    });
    assert.equal(rPureMeta403.status, 403);

    // 纯限制级画集解锁态读封面：返回 200 + private, no-store 且严禁写盘封面缓存
    const rPureCoverUnlock = await fetch(`${base}/api/gallery/artist-cover?id=${encodeURIComponent(pureCol.id)}`, { headers: vaultHdrs });
    assert.equal(rPureCoverUnlock.status, 200);
    assert.equal(rPureCoverUnlock.headers.get('cache-control'), 'private, no-store');
    await rPureCoverUnlock.arrayBuffer();
    assert.equal(readGalleryCoverFile(storage.coversDir, pureCol.id, { includeBuffer: false }), null, '纯限制级封面严禁写盘');

    // 3) 三段式画集内页 workKey O(1) 鉴权与红心回显
    const pubPageWk = jPagesLocked.pages[0].workKey;
    const secretPageWk = buildArtistPageWorkKey(heroCol.relPath, '01.福利向/000_secret.png');
    const ghostPageWk = buildArtistPageWorkKey('6.画廊\\2.作品集、设定集\\Ghost.zip', '001.png');

    const rMarkPub = await fetch(`${base}/api/gallery/mark`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ workKey: pubPageWk, starred: true, tags: ['构图参考'] })
    });
    assert.equal(rMarkPub.status, 200);
    assert.equal((await fetch(`${base}/api/gallery/mark`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ workKey: secretPageWk, starred: true })
    })).status, 403, '上锁态禁止给限制级内页写标');
    assert.equal((await fetch(`${base}/api/gallery/mark`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ workKey: ghostPageWk, starred: true })
    })).status, 403, '不存在画集的三段式 workKey 必拦 403');

    const rPagesWithMarks = await fetch(`${base}/api/gallery/artist-pages?id=${encodeURIComponent(heroCol.id)}`, { headers: hdrs });
    const jPagesWithMarks = await rPagesWithMarks.json();
    assert.equal(jPagesWithMarks.marks[pubPageWk]?.starred, true);
    assert.deepEqual(jPagesWithMarks.marks[pubPageWk]?.tags, ['构图参考']);

    // 4) archive-bundle 封面 404；老无元数据画集 detail 兜底；拔盘离线：pages 409、封面缓存仍 200 + ETag + 304
    const rPdfCover = await fetch(`${base}/api/gallery/artist-cover?id=${encodeURIComponent(pdfCol.id)}`, { headers: hdrs });
    assert.equal(rPdfCover.status, 404);
    assert.equal((await rPdfCover.json()).archiveBundle, true);

    const rLegacyDetail = await fetch(`${base}/api/gallery/artist-detail?id=${encodeURIComponent(legacyCol.id)}`, { headers: hdrs });
    assert.equal(rLegacyDetail.status, 200);
    assert.equal((await rLegacyDetail.json()).hasMetadata, false);

    diskOnline = false;
    const rOfflinePages = await fetch(`${base}/api/gallery/artist-pages?id=${encodeURIComponent(heroCol.id)}`, { headers: hdrs });
    assert.equal(rOfflinePages.status, 409);
    assert.equal((await rOfflinePages.json()).offline, true);

    const rOfflineCover = await fetch(`${base}/api/gallery/artist-cover?id=${encodeURIComponent(heroCol.id)}`, { headers: hdrs });
    assert.equal(rOfflineCover.status, 200);
    assert.equal(rOfflineCover.headers.get('content-type'), 'image/jpeg');
    const etag = rOfflineCover.headers.get('etag');
    assert.ok(etag, '封面缓存必须返回 ETag');
    await rOfflineCover.arrayBuffer();
    const rCover304 = await fetch(`${base}/api/gallery/artist-cover?id=${encodeURIComponent(heroCol.id)}`, {
      headers: { ...hdrs, 'if-none-match': etag }
    });
    assert.equal(rCover304.status, 304);

    // 5) POST /api/gallery/artist-metadata 手动编辑、乐观锁冲突 409 与重置墓碑
    const rEdit = await fetch(`${base}/api/gallery/artist-metadata`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        id: legacyCol.id,
        title: '手工补录老画集',
        creators: '作者A、作者B',
        category: 'artwork',
        year: 2019,
        officialPageCount: 128,
        description: '人工补录说明',
        manualLocked: true
      })
    });
    assert.equal(rEdit.status, 200);
    const jEdit = await rEdit.json();
    assert.equal(jEdit.collection.title, '手工补录老画集');
    assert.equal(jEdit.collection.manualLocked, true);
    assert.deepEqual(jEdit.collection.creators, ['作者A', '作者B']);
    assert.ok(jEdit.revision);

    const rConflict = await fetch(`${base}/api/gallery/artist-metadata`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ id: legacyCol.id, title: '过期版本写入', expectedRevision: 'stale-rev' })
    });
    assert.equal(rConflict.status, 409);

    const rReset = await fetch(`${base}/api/gallery/artist-metadata`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ id: legacyCol.id, reset: true, expectedRevision: jEdit.revision })
    });
    assert.equal(rReset.status, 200);
    const rLegacyAfterReset = await fetch(`${base}/api/gallery/artist-detail?id=${encodeURIComponent(legacyCol.id)}`, { headers: hdrs });
    assert.equal((await rLegacyAfterReset.json()).hasMetadata, false);
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V3.3-S2b-1: 外置元数据路径解析、LWW 交换律、manualLocked 防覆写、.bak 损坏恢复与封面魔数安全校验', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-v33-meta-cover-'));
  try {
    const diskRoot = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(diskRoot, '0.个人图书馆门户');
    const localHome = path.join(tmpBase, 'local-home');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(localHome, 'data'), { recursive: true });

    const cfg = { gallery: { metadataRelDir: '6.画廊/画集元数据目录' } };
    // 无 .library-disk.json 时回退本机 data/
    assert.equal(resolveGalleryMetaStoragePaths(portalRoot, cfg).external, false);
    assert.equal(resolveGalleryMetaStoragePaths(localHome, cfg).external, false);
    // 写入 .library-disk.json 后走外置目录；越界路径仍强回退
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid: 'disk-v33-meta', label: '测试盘', role: 'primary' }));
    const extPaths = resolveGalleryMetaStoragePaths(portalRoot, cfg);
    assert.equal(extPaths.external, true);
    assert.ok(extPaths.metadataFile.includes('画集元数据目录'));
    assert.equal(resolveGalleryMetaStoragePaths(portalRoot, { gallery: { metadataRelDir: '../escape' } }).external, false);

    // LWW 交换律与 manualLocked 保护
    const k1 = 'gallery-asset::6.画廊\\2.作品集、设定集\\book_a.zip';
    const k2 = 'gallery-asset::6.画廊\\2.作品集、设定集\\book_b.zip';
    const lockedOld = { title: '人工精修版', manualLocked: true, updatedAtMs: 1000 };
    const autoNewer = { title: '自动抓取覆盖版', manualLocked: false, updatedAtMs: 999999 };
    assert.deepEqual(chooseGalleryMetadataEntry(lockedOld, autoNewer), lockedOld);
    assert.deepEqual(chooseGalleryMetadataEntry(autoNewer, lockedOld), lockedOld);

    const docA = { schemaVersion: '1.0.0', updatedAtMs: 5000, entries: { [k1]: lockedOld, [k2]: { title: '旧版B', updatedAtMs: 2000 } } };
    const docB = { schemaVersion: '1.0.0', updatedAtMs: 999999, entries: { [k1]: autoNewer, [k2]: { title: '新版B', updatedAtMs: 4000 } } };
    assert.deepEqual(mergeGalleryMetadataLWW(docA, docB), mergeGalleryMetadataLWW(docB, docA));
    assert.equal(mergeGalleryMetadataLWW(docA, docB).entries[k1].title, '人工精修版');
    assert.equal(mergeGalleryMetadataLWW(docA, docB).entries[k2].title, '新版B');

    // 写入两次以生成 .bak -> 破坏主 JSON -> loadGalleryMetadata 兜底告警 + recoverGalleryMetadata 恢复并留存 .damaged-*
    updateGalleryMetadataEntry(extPaths, k1, { title: '第一版', manualLocked: true }, { manual: true });
    updateGalleryMetadataEntry(extPaths, k2, { title: '第二版', manualLocked: true }, { manual: true });
    assert.equal(fs.existsSync(extPaths.metadataBakPath), true);
    fs.writeFileSync(extPaths.metadataFile, '{"broken_json":', 'utf8');

    const fallbackLoaded = loadGalleryMetadata(extPaths.metadataFile, { strict: false, allowBakFallback: true });
    assert.ok(fallbackLoaded.warning && fallbackLoaded.entries[k1]?.title === '第一版');
    const probe = recoverGalleryMetadata(extPaths.metadataFile, null, { restore: false });
    assert.equal(probe.state, 'invalid');
    assert.equal(probe.restored, false);
    const restored = recoverGalleryMetadata(extPaths.metadataFile, null, { restore: true });
    assert.equal(restored.restored, true);
    assert.equal(readGalleryMetadataStore(portalRoot, cfg).entries[k1].title, '第一版');
    const damagedFiles = fs.readdirSync(extPaths.baseDir).filter((n) => n.includes('.damaged-'));
    assert.equal(damagedFiles.length, 1, '恢复损坏主文件前必须留存 .damaged-* 证据副本');

    // syncGalleryMetadataFiles 双向同步
    const peerMeta = path.join(localHome, 'data', 'gallery-metadata.json');
    const syncRes = syncGalleryMetadataFiles(extPaths.metadataFile, peerMeta);
    assert.equal(syncRes.wroteB, true);
    assert.equal(readGalleryMetadataStore(localHome, cfg).entries[k1].title, '第一版');

    // 封面二进制魔数校验与非法路径/伪装图拦截
    const validJpg = makeJpegHeaderBuffer(320, 480, 1);
    const validPng = makePngBuffer(320, 480);
    const validWebp = Buffer.concat([Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 ', 'binary'), Buffer.alloc(16)]);
    assert.equal(detectGalleryCoverFormat(validJpg)?.ext, '.jpg');
    assert.equal(detectGalleryCoverFormat(validPng)?.ext, '.png');
    assert.equal(detectGalleryCoverFormat(validWebp)?.ext, '.webp');
    assert.equal(detectGalleryCoverFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(detectGalleryCoverFormat(Buffer.from('<html>not an image</html>')), null);

    const written = writeGalleryCoverFile(extPaths.coversDir, 'ac-0123456789ab', validJpg);
    assert.equal(written.fileName, 'ac-0123456789ab.jpg');
    assert.ok(readGalleryCoverFile(extPaths.coversDir, 'ac-0123456789ab')?.buffer.equals(validJpg));
    assert.throws(() => writeGalleryCoverFile(extPaths.coversDir, 'ac-0123456789ac', Buffer.from('<svg>fake-jpg</svg>')), /魔数/);
    assert.throws(() => writeGalleryCoverFile(extPaths.coversDir, '../escape', validJpg), /非法/);
    assert.throws(() => writeGalleryCoverFile(extPaths.coversDir, 'ac-0123456789ad', Buffer.concat([validPng, Buffer.alloc(4096)]), { maxBytes: 1024 }), /体积上限/);
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V3.3-S3-2: 离线单文件快照 PORTAL_META.galleryMetadata Gzip L9 轻元数据内联、隐私过滤、12 MB 预算与无损查回', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-v33-offline-meta-'));
  try {
    const diskRoot = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(diskRoot, '0.个人图书馆门户');
    const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    fs.copyFileSync(path.join(realPortalRoot, 'template', 'portal.html'), path.join(portalRoot, 'template', 'portal.html'));

    const diskUid = 'disk-v33-offline';
    writeDiskIdentity(diskRoot, createNewDiskIdentity({ diskUid, label: '测试盘', role: 'primary' }));
    const cfg = {
      libraryTitle: 'V3.3离线验证馆',
      server: { host: '127.0.0.1', port: 18420 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['_私密跳过'], excludeNamePatterns: [], excludeRelativePaths: [] },
      thumbnails: { enabled: false, offlineMaxInlineTotalMB: 12 },
      offlineMirrorPaths: [],
      gallery: { metadataRelDir: '6.画廊/画集元数据目录', auxFolderNames: ['画集元数据目录'] },
      drives: [{ id: 'F', diskUid, root: diskRoot, label: '测试盘', role: 'primary' }],
      categories: [{ id: 'gallery', order: 1, title: '画廊', sources: [{ drive: 'F', diskUid, path: '6.画廊', strategy: 'tree' }] }]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
    fs.writeFileSync(path.join(portalRoot, 'data', 'library-index.json'), JSON.stringify({
      generatedAtLocal: '2026-12-22',
      drives: [],
      categories: [{ id: 'gallery', title: '画廊', count: 1 }],
      items: [{
        id: 'item-gal-1',
        workKey: 'gallery::2.作品集、设定集',
        categoryId: 'gallery',
        name: 'Sample_Artbook.zip',
        relPath: '6.画廊\\2.作品集、设定集\\Sample_Artbook.zip',
        type: 'file',
        ext: '.zip',
        sizeBytes: 1024
      }],
      summary: { totalItems: 1 }
    }), 'utf8');
    fs.writeFileSync(path.join(portalRoot, 'data', 'manga-intros.json'), '{}', 'utf8');

    const storage = resolveGalleryMetaStoragePaths(portalRoot, cfg);
    const pubWk = buildGalleryAssetWorkKey('6.画廊\\2.作品集、设定集\\Sample_Artbook.zip');
    const matureWk = buildGalleryAssetWorkKey('6.画廊\\2.作品集、设定集\\福利向\\Secret_Book.zip');
    const privWk = buildGalleryAssetWorkKey('6.画廊\\_私密跳过\\Hidden_Book.zip');
    const delWk = buildGalleryAssetWorkKey('6.画廊\\2.作品集、设定集\\Deleted_Book.zip');

    updateGalleryMetadataEntry(storage, pubWk, {
      title: '样例设定集',
      creators: ['宫崎骏'],
      publisher: '测试文库',
      isbn: '978-4-1111-2222-3',
      year: 2021,
      officialPageCount: 160,
      description: '用于离线 Gzip L9 解压核验的完整简介正文。',
      source: 'artsee',
      sourceId: '619',
      manualLocked: true
    }, { manual: true });
    updateGalleryMetadataEntry(storage, matureWk, { title: '限制级绝密画集', description: '严禁入离线快照' }, { manual: true });
    updateGalleryMetadataEntry(storage, privWk, { title: '隐私跳过画集', description: '严禁入离线快照' }, { manual: true });
    updateGalleryMetadataEntry(storage, delWk, { title: '将被重置' }, { manual: true });
    updateGalleryMetadataEntry(storage, delWk, {}, { reset: true });

    // 纯函数校验过滤与字段瘦身
    const slim = extractOfflineGalleryMetadataLight({
      [pubWk]: { title: '样例设定集', manualLocked: true, coverFile: 'ac-1.jpg', description: '正文', year: 2021 },
      [matureWk]: { title: '限制级' },
      [delWk]: { deleted: true, updatedAtMs: 123 }
    });
    assert.deepEqual(Object.keys(slim), [pubWk]);
    assert.equal(slim[pubWk].coverFile, undefined, '离线轻元数据严禁内联封面字段');
    assert.equal(slim[pubWk].manualLocked, undefined);

    // 执行 runBuild 生成真实离线 HTML 并校验体积 < 12 MB、零占位符与无损解压
    const buildRes = runBuild({ portalRoot, skipMirrors: true, quiet: true });
    assert.equal(buildRes.galleryMetaCount, 1);
    assert.ok(buildRes.primarySize < 12 * 1024 * 1024, '离线快照必须严格小于 12 MB');
    const html = fs.readFileSync(buildRes.primaryHtmlPath, 'utf8');
    for (const ph of ['__PORTAL_TITLE__', '__LIBRARY_INDEX_JSON__', '__MANGA_INTROS_JSON__', '__MANGA_THUMBS_JSON__', '__PORTAL_META_JSON__']) {
      assert.equal(html.includes(ph), false, `离线 HTML 不得残留占位符 ${ph}`);
    }
    const metaMatch = html.match(/id="portalMetaJson" type="application\/json">([\s\S]+?)<\/script>/);
    assert.ok(metaMatch, '离线 HTML 应包含 portalMetaJson 脚本标签');
    const parsedMeta = JSON.parse(metaMatch[1]);
    assert.equal(parsedMeta.galleryMetadataCount, 1);
    assert.ok(typeof parsedMeta.galleryMetadata?.__gzipBase64 === 'string' && parsedMeta.galleryMetadata.__gzipBase64.length > 0);
    const decoded = JSON.parse(zlib.gunzipSync(Buffer.from(parsedMeta.galleryMetadata.__gzipBase64, 'base64')).toString('utf8'));
    assert.equal(decoded[pubWk]?.title, '样例设定集');
    assert.equal(decoded[pubWk]?.isbn, '978-4-1111-2222-3');
    assert.equal(decoded[matureWk], undefined, '限制级元数据严禁泄露至离线快照');
    assert.equal(decoded[privWk], undefined, '隐私排除目录元数据严禁泄露至离线快照');
    assert.equal(decoded[delWk], undefined, '已重置墓碑严禁泄露至离线快照');
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});

test('V3.3-S4-UI: S4a/S4b 前端契约、规范化离线 key、双层浮层历史栈与 applyVaultLockedLocally 关窗清缓存回归', () => {
  const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(realPortalRoot, 'template', 'portal.html'), 'utf8');

  // 1) 全量内联 <script> 零语法错
  const scriptMatches = [...html.matchAll(/<script(?![^>]*\btype\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length > 0);
  for (let i = 0; i < scriptMatches.length; i++) {
    assert.doesNotThrow(() => new vm.Script(scriptMatches[i][1], { filename: `v33-portal-${i}.js` }));
  }

  // 2) S4a 画集大厅预览上限（<=8）与专馆常亮分页（48/36）+ 多维筛选条 + 离线目录列表对接
  assert.ok(html.includes('const GAL_ARTIST_HOME_PREVIEW_COUNT = 8;'));
  assert.ok(html.includes('const GAL_ARTIST_INITIAL_BATCH = 48;'));
  assert.ok(html.includes('const GAL_ARTIST_PAGE_BATCH = 36;'));
  for (const token of [
    'data-gal-artist-id',
    'data-gal-artist-work-key',
    'data-gal-artist-detail',
    'data-gal-open-artist',
    'data-gal-love-artist-id',
    'gal-artist-facet-row',
    'ensureOfflineGalleryMetaLoaded',
    'getOfflineGalleryMetaForItem',
    'buildOfflineGalleryMetaKey'
  ]) {
    assert.ok(html.includes(token), `portal.html 缺少 S4a 契约标记: ${token}`);
  }

  // 3) S4b 详情弹窗与按需翻阅顶栏简介条 DOM/JS 钩子与 overlayHistoryStack 接入
  for (const token of [
    'id="galleryArtistDetailDialog"',
    'id="galArtDlgTitle"',
    'id="galArtDlgCloseBtn"',
    'id="galArtDlgPrevBtn"',
    'id="galArtDlgNextBtn"',
    'id="galArtDlgCopyIsbnBtn"',
    'data-gal-art-quick-kind',
    'id="galArtDlgEditBtn"',
    'id="galArtDlgEmptyEditBtn"',
    'id="galArtMetaEditForm"',
    'id="galArtInManualLock"',
    'id="galArtMetaSaveBtn"',
    'id="galArtMetaResetBtn"',
    'id="galArtistReaderBrief"',
    'id="galArtistBriefToggleBtn"',
    "pushOverlayLayer('gallery-artist-detail'",
    "popOverlayLayer('gallery-artist-detail'",
    'window.__openGalleryArtistDetail = openGalleryArtistDetailDialog',
    'window.__openGalleryArtistReader = openGalleryArtistCollectionReader'
  ]) {
    assert.ok(html.includes(token), `portal.html 缺少 S4b 契约标记: ${token}`);
  }

  // 4) 离线 key 规范化函数与后端 buildGalleryAssetWorkKey 严格对齐
  const keyFnMatch = html.match(/function buildOfflineGalleryMetaKey\(relPath\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(keyFnMatch, '应存在 buildOfflineGalleryMetaKey 函数');
  const keyBox = {};
  vm.runInNewContext(keyFnMatch[0] + '\nthis.fn = buildOfflineGalleryMetaKey;', keyBox);
  assert.equal(
    keyBox.fn('F:\\6.画廊/2.作品集、设定集/Sample_Artbook.ZIP'),
    buildGalleryAssetWorkKey('6.画廊\\2.作品集、设定集\\Sample_Artbook.ZIP')
  );

  // 5) applyVaultLockedLocally 行为实测：上锁立即关闭画集详情窗并清空全部画集按需缓存
  const lockFnMatch = html.match(/^      async function applyVaultLockedLocally\([^\n]*\{[\s\S]*?^      \}/m);
  assert.ok(lockFnMatch, '应存在 applyVaultLockedLocally 函数');
  let detailClosedOpts = null;
  const lockSandbox = {
    state: { vaultUnlocked: true, vaultToken: 'vt-1', vaultData: { embeddedFolders: [] }, activeCategory: 'gallery', galleryView: 'studio', navPath: [] },
    galleryState: {
      showMature: true,
      artChannel: '1.福利向',
      data: { artistCollections: [{ id: 'ac-1' }] },
      loaded: true,
      activeArtistId: 'ac-1',
      artistSubFolder: '福利向',
      artistPagesCache: { 'ac-1': { pages: [{ id: 'p0' }] } },
      artistPagesLoadingId: 'ac-1',
      artistPagesError: { id: 'ac-1' },
      artistPagesReqSeq: 3,
      artistReaderBriefExpanded: true,
      artistDetailCache: { 'ac-1': { metadata: { title: 'secret' } } },
      selectedKeys: new Set(['k1']),
      batchDialogSelectedTags: new Set(['t1'])
    },
    CATS_BY_ID: new Map([['gallery', { id: 'gallery' }]]),
    $settingsDlg: null,
    saveVaultSessionToken() {},
    syncVaultRegistries() {},
    closeGalleryLightbox() {},
    closeGalleryArtistDetail(opts) { detailClosedOpts = opts; },
    render() {},
    ensureGalleryLoaded() {},
    clearBrowseState() {},
    showToast() {}
  };
  vm.runInNewContext(lockFnMatch[0], lockSandbox);
  lockSandbox.applyVaultLockedLocally(false);
  assert.deepEqual({ ...detailClosedOpts }, { silent: true, skipHistoryBack: true });
  assert.equal(lockSandbox.galleryState.activeArtistId, '');
  assert.deepEqual(Object.keys(lockSandbox.galleryState.artistPagesCache), []);
  assert.deepEqual(Object.keys(lockSandbox.galleryState.artistDetailCache), []);
  assert.equal(lockSandbox.galleryState.artistReaderBriefExpanded, false);
  assert.equal(lockSandbox.galleryState.artistPagesReqSeq, 4);
});
