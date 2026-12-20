/**
 * 个人图书馆 V2.3 照片工作台自动化端到端测试
 * 覆盖：
 * 1) JPEG EXIF 拍摄时间、相机型号与旋转方向轻量解析
 * 2) RAW（NEF / DNG）内嵌最大合法 JPEG 预览提取
 * 3) 照片目录扫描：时代卷/相册/子目录归类 + 自动过滤旧缓存（iPod Photo Cache / .ithmb / .thm / .thumbdata3-*）与隐私路径
 * 4) 服务端 /api/photos/* 五重安全门禁（403）、原图与 RAW 预览缓存、206 Range 视频流、红心标签备注持久化与本机打开路由
 * 5) 前端 template/portal.html 照片工作台与灯箱脚本零语法错误校验
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  PHOTOS_INDEX_SCHEMA,
  probePhotoMetaFromBuffer,
  extractEmbeddedJpegFromRaw,
  scanPhotosIndex,
  buildPhotoAssetWorkKey,
  isPhotoAssetWorkKey,
  computePhotoCoverScore
} from './photos.mjs';
import { createServer } from './server.mjs';
import { stripLeadingNumber } from './gallery.mjs';
import { openLibraryDb } from './db.mjs';
import { publish } from './projection.mjs';
import { createNewDiskIdentity, writeDiskIdentity } from './disk-id.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_PORTAL_ROOT = path.resolve(__dirname, '..');

function makeValidJpegBuffer(width, height, { orientation = 1, make = '', model = '', dateStr = '', padBytes = 0 } = {}) {
  // 构造带完整 APP1(EXIF IFD0 + ExifSubIFD) + SOF0 + SOS + EOI 的合法 JPEG
  const tiffParts = [];
  const entries0 = [];
  const extraData = [];

  // 先预留 IFD0 头部与条目区，稍后回填偏移
  const hasSubIfd = Boolean(dateStr);
  const entryCount0 = 1 + (make ? 1 : 0) + (model ? 1 : 0) + (hasSubIfd ? 1 : 0);
  const ifd0Start = 8;
  const ifd0Size = 2 + entryCount0 * 12 + 4;
  const subIfdStart = ifd0Start + ifd0Size;
  const subIfdSize = hasSubIfd ? (2 + 1 * 12 + 4) : 0;
  let dataCursor = subIfdStart + subIfdSize;

  function allocAscii(str) {
    const b = Buffer.from(`${str}\0`, 'latin1');
    const off = dataCursor;
    dataCursor += b.length;
    extraData.push(b);
    return { off, len: b.length };
  }

  // Orientation (0x0112)
  entries0.push({ tag: 0x0112, type: 3, count: 1, valOrOff: orientation });
  if (make) {
    const a = allocAscii(make);
    entries0.push({ tag: 0x010F, type: 2, count: a.len, valOrOff: a.off });
  }
  if (model) {
    const a = allocAscii(model);
    entries0.push({ tag: 0x0110, type: 2, count: a.len, valOrOff: a.off });
  }
  let dateAlloc = null;
  if (hasSubIfd) {
    dateAlloc = allocAscii(dateStr);
    entries0.push({ tag: 0x8769, type: 4, count: 1, valOrOff: subIfdStart });
  }

  const tiff = Buffer.alloc(dataCursor);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(ifd0Start, 4);
  tiff.writeUInt16LE(entries0.length, ifd0Start);
  entries0.forEach((e, idx) => {
    const p = ifd0Start + 2 + idx * 12;
    tiff.writeUInt16LE(e.tag, p);
    tiff.writeUInt16LE(e.type, p + 2);
    tiff.writeUInt32LE(e.count, p + 4);
    if (e.type === 3) tiff.writeUInt16LE(e.valOrOff, p + 8);
    else tiff.writeUInt32LE(e.valOrOff, p + 8);
  });

  if (hasSubIfd && dateAlloc) {
    tiff.writeUInt16LE(1, subIfdStart);
    const p = subIfdStart + 2;
    tiff.writeUInt16LE(0x9003, p); // DateTimeOriginal
    tiff.writeUInt16LE(2, p + 2);
    tiff.writeUInt32LE(dateAlloc.len, p + 4);
    tiff.writeUInt32LE(dateAlloc.off, p + 8);
  }

  let writePos = subIfdStart + subIfdSize;
  for (const chunk of extraData) {
    chunk.copy(tiff, writePos);
    writePos += chunk.length;
  }

  const app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const app1 = Buffer.alloc(4 + app1Payload.length);
  app1[0] = 0xFF; app1[1] = 0xE1;
  app1.writeUInt16BE(app1Payload.length + 2, 2);
  app1Payload.copy(app1, 4);

  const sof0 = Buffer.from([
    0xFF, 0xC0, 0x00, 0x0B, 0x08,
    (height >> 8) & 0xFF, height & 0xFF,
    (width >> 8) & 0xFF, width & 0xFF,
    0x01, 0x01, 0x11, 0x00
  ]);
  const sos = Buffer.from([0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00]);
  const entropy = Buffer.alloc(Math.max(16, padBytes), 0x42);
  return Buffer.concat([Buffer.from([0xFF, 0xD8]), app1, sof0, sos, entropy, Buffer.from([0xFF, 0xD9])]);
}

test('V2.3-PHO-1: EXIF 拍摄时间、相机机型、方向旋转与 RAW 内嵌最大 JPEG 提取', async () => {
  const jpg = makeValidJpegBuffer(4000, 3000, {
    orientation: 6,
    make: 'FUJIFILM',
    model: 'X-T5',
    dateStr: '2026:09:10 14:25:30',
    padBytes: 6000
  });
  const meta = probePhotoMetaFromBuffer(jpg, 'image');
  // orientation=6 为顺时针 90°，宽高应自动互换
  assert.equal(meta.width, 3000);
  assert.equal(meta.height, 4000);
  assert.equal(meta.camera, 'FUJIFILM X-T5');
  assert.equal(new Date(meta.takenMs).getFullYear(), 2026);
  assert.equal(new Date(meta.takenMs).getMonth() + 1, 9);

  // 模拟 NEF（TIFF 头 + 小缩略图 + 大高清预览 + 传感器数据尾部）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-pho-raw-'));
  try {
    const tiffHeader = Buffer.from([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const smallThumb = makeValidJpegBuffer(320, 240, { padBytes: 5000 });
    const bigPreview = makeValidJpegBuffer(3000, 2000, { padBytes: 20000 });
    const rawTail = Buffer.alloc(8192, 0x11);
    const nefPath = path.join(tmpDir, 'DSC_0001.NEF');
    fs.writeFileSync(nefPath, Buffer.concat([tiffHeader, smallThumb, Buffer.alloc(128), bigPreview, rawTail]));

    const extracted = await extractEmbeddedJpegFromRaw(nefPath);
    assert.ok(extracted, '应成功抽出 NEF 内嵌 JPEG');
    assert.equal(extracted.length, bigPreview.length, '应精准选择体积最大的全尺寸预览');
    assert.equal(extracted[0], 0xFF);
    assert.equal(extracted[1], 0xD8);

    // 直接就是 JPEG 的手机 .dng
    const dngPath = path.join(tmpDir, 'IMG_0002.dng');
    fs.writeFileSync(dngPath, smallThumb);
    const extractedDng = await extractEmbeddedJpegFromRaw(dngPath);
    assert.equal(extractedDng.length, smallThumb.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2.3-PHO-2: 照片扫描过滤旧缓存垃圾与隐私目录，并端到端校验 /api/photos/* 全部接口与安全门禁', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-pho-e2e-'));
  const diskRoot = path.join(tmpRoot, 'DiskF');
  const portalRoot = path.join(tmpRoot, 'PortalHome');
  fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
  fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
  fs.writeFileSync(path.join(portalRoot, 'template', 'portal.html'), '<html><body><!-- __PORTAL_DATA__ --></body></html>');

  try {
    const photosRoot = path.join(diskRoot, '7.照片');
    const volOld = path.join(photosRoot, '0.2024年之前的所有照片');
    const volNew = path.join(photosRoot, '1.2024年，我开始了自己的摄影，照片记录');
    fs.mkdirSync(path.join(volOld, '2010.08.03贵州旅游'), { recursive: true });
    fs.mkdirSync(path.join(volOld, '2012年相册', 'iPod Photo Cache'), { recursive: true });
    fs.mkdirSync(path.join(volOld, '私密相册夹'), { recursive: true }); // 隐私黑名单目录
    fs.mkdirSync(path.join(volNew, '4.长白山、延吉旅行 - 2026.9.9', '朝鲜族服装拍摄', '精修'), { recursive: true });

    const jpg1 = makeValidJpegBuffer(1920, 1080, { make: 'OnePlus', model: 'OnePlus 13', dateStr: '2026:09:11 10:15:00', padBytes: 5000 });
    const jpgOld = makeValidJpegBuffer(1600, 1200, { make: 'Canon', model: 'EOS 5D Mark II', dateStr: '2010:08:03 09:00:00', padBytes: 5000 });
    const tiffHeader = Buffer.from([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const nefPreview = makeValidJpegBuffer(2400, 1600, { padBytes: 12000 });
    const nefBuf = Buffer.concat([tiffHeader, nefPreview]);
    const mp4Buf = Buffer.from('00000018667479706d703432000000006d70343269736f6d0011223344556677', 'hex');

    fs.writeFileSync(path.join(volOld, '2010.08.03贵州旅游', 'IMG_001.jpg'), jpgOld);
    fs.writeFileSync(path.join(volOld, '2010.08.03贵州旅游', 'MOV_001.mp4'), mp4Buf);
    // 应被静默过滤的旧缓存垃圾
    fs.writeFileSync(path.join(volOld, '2012年相册', 'iPod Photo Cache', 'F1016_1.ithmb'), Buffer.alloc(128, 1));
    fs.writeFileSync(path.join(volOld, '2012年相册', 'iPod Photo Cache', 'Photo Database'), Buffer.alloc(64, 2));
    fs.writeFileSync(path.join(volOld, '2010.08.03贵州旅游', '.thumbdata3--1967290299'), Buffer.alloc(64, 3));
    fs.writeFileSync(path.join(volOld, '2010.08.03贵州旅游', 'clip.thm'), Buffer.alloc(32, 4));
    fs.writeFileSync(path.join(volOld, '2010.08.03贵州旅游', 'eula.2052.txt'), 'license');
    // 隐私目录里的图片绝对不能被扫入
    fs.writeFileSync(path.join(volOld, '私密相册夹', 'secret.jpg'), jpgOld);
    // 2024+ 摄影卷：子目录照片 + RAW
    fs.writeFileSync(path.join(volNew, '4.长白山、延吉旅行 - 2026.9.9', '朝鲜族服装拍摄', '精修', 'P001.jpg'), jpg1);
    fs.writeFileSync(path.join(volNew, '4.长白山、延吉旅行 - 2026.9.9', 'DSC_2130.NEF'), nefBuf);

    const diskId = createNewDiskIdentity({ diskUid: 'disk-f-test', role: 'primary', label: '测试盘' });
    writeDiskIdentity(diskRoot, diskId);

    const cfg = {
      version: '2.1.0',
      libraryTitle: '测试个人图书馆',
      portalDir: portalRoot,
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['私密相册夹', 'Thumbs.db'], excludeNamePatterns: [], excludeRelativePaths: [] },
      drives: [{ id: 'F', diskUid: 'disk-f-test', root: diskRoot, label: '测试盘', role: 'primary', volumeSerial: 'TESTPHO1' }],
      categories: [
        { id: 'photos', order: 7, title: '照片', subtitle: '摄影与相册', icon: 'camera', sources: [{ drive: 'F', path: '7.照片', strategy: 'tree', minShelfDepth: 1, diskUid: 'disk-f-test' }] }
      ]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2));

    // 初始化空白主馆 DB 与最小投影
    const mounts = new Map([['disk-f-test', diskRoot]]);
    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({
      diskUid: 'disk-f-test',
      displayCode: 'F',
      label: '测试盘',
      role: 'primary',
      lastMountRoot: diskRoot,
      volumeSerial: 'TESTPHO1',
      isOnline: true,
      lastScanAtMs: Date.now()
    });
    db.replaceDiskItems('disk-f-test', [{
      id: 'photos-root-dir',
      workKey: 'photos::1.2024年，我开始了自己的摄影，照片记录',
      diskUid: 'disk-f-test',
      categoryId: 'photos',
      subCategory: '照片',
      folderPath: ['1.2024年，我开始了自己的摄影，照片记录'],
      name: '1.2024年，我开始了自己的摄影，照片记录',
      rawName: '1.2024年，我开始了自己的摄影，照片记录',
      relPath: '7.照片\\1.2024年，我开始了自己的摄影，照片记录',
      type: 'dir',
      ext: '',
      sizeBytes: 0,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 2 }
    }]);
    db.close();
    publish(portalRoot, { mounts });

    // 1) 直接扫描验证
    const idx = await scanPhotosIndex({ config: cfg, portalRoot, mounts, writeToDisk: true });
    assert.equal(idx.stats.totalItems, 4, '应精准扫入 2 照 + 1 RAW + 1 视频，过滤全部缓存与隐私');
    assert.equal(idx.stats.imageCount, 2);
    assert.equal(idx.stats.rawCount, 1);
    assert.equal(idx.stats.videoCount, 1);
    assert.equal(idx.stats.volumeCount, 2);
    assert.equal(idx.stats.albumCount, 2);
    assert.equal(idx.volumes[0].name, '1.2024年，我开始了自己的摄影，照片记录', '新时期时代卷应排在最前面');
    assert.equal(idx.volumes[1].name, '0.2024年之前的所有照片', '早期回忆时代卷应排在后面');
    assert.ok(idx.stats.skippedCacheCount >= 4, '应记录过滤掉的缓存项计数');
    assert.ok(!idx.items.some((x) => x.relPath.includes('私密相册夹')), '隐私目录绝不能泄露进索引');
    const subItem = idx.items.find((x) => x.name === 'P001.jpg');
    assert.equal(subItem.subFolder, '朝鲜族服装拍摄 / 精修');
    assert.equal(subItem.camera, 'OnePlus 13');

    // 2) 启动隔离服务验证全链路接口与安全门禁
    const launchedCalls = [];
    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'TESTPHO1', driveType: 'Removable', ready: true }],
      launchPlayerFn: async (info) => { launchedCalls.push(info); return { launched: true }; }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // 无口令跨站必须全部 403
      for (const ep of ['/api/photos/index', '/api/photos/thumb?id=x', '/api/photos/image?id=x', '/api/photos/video?id=x']) {
        const r = await fetch(`${base}${ep}`, { headers: { origin: 'https://evil.example' } });
        assert.equal(r.status, 403, `${ep} 跨站访问必须返回 403`);
      }

      // 握手拿本机 token
      const rc = await fetch(`${base}/api/catalog`, {
        method: 'POST',
        headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
      });
      const jc = await rc.json();
      assert.equal(rc.status, 200);
      const token = jc.session;
      const authHeaders = { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin', 'x-portal-token': token };

      // GET /api/photos/index
      const rIdx = await fetch(`${base}/api/photos/index`, { headers: authHeaders });
      assert.equal(rIdx.status, 200);
      const jIdx = await rIdx.json();
      assert.equal(jIdx.ok, true);
      assert.equal(jIdx.photos.items.length, 4);

      const jpgAsset = jIdx.photos.items.find((x) => x.name === 'P001.jpg');
      const nefAsset = jIdx.photos.items.find((x) => x.name === 'DSC_2130.NEF');
      const vidAsset = jIdx.photos.items.find((x) => x.name === 'MOV_001.mp4');
      assert.ok(isPhotoAssetWorkKey(jpgAsset.workKey));
      assert.equal(jpgAsset.workKey, buildPhotoAssetWorkKey(jpgAsset.relPath));

      // GET /api/photos/image 普通照片与 RAW 内嵌预览
      const rImg = await fetch(`${base}/api/photos/image?id=${encodeURIComponent(jpgAsset.id)}`, { headers: authHeaders });
      assert.equal(rImg.status, 200, rImg.status !== 200 ? await rImg.text() : '');
      assert.equal(rImg.headers.get('content-type'), 'image/jpeg');
      const imgBuf = Buffer.from(await rImg.arrayBuffer());
      assert.equal(imgBuf.length, jpg1.length);

      const rNef = await fetch(`${base}/api/photos/image?id=${encodeURIComponent(nefAsset.id)}`, { headers: authHeaders });
      assert.equal(rNef.status, 200);
      assert.equal(rNef.headers.get('content-type'), 'image/jpeg');
      const nefOutBuf = Buffer.from(await rNef.arrayBuffer());
      assert.equal(nefOutBuf.length, nefPreview.length, 'RAW 灯箱应返回提取的高清内嵌 JPEG');

      // GET /api/photos/video 206 Range 流式播放
      const rVid = await fetch(`${base}/api/photos/video?id=${encodeURIComponent(vidAsset.id)}`, {
        headers: { ...authHeaders, range: 'bytes=0-15' }
      });
      assert.equal(rVid.status, 206);
      assert.equal((await rVid.arrayBuffer()).byteLength, 16);

      // POST /api/photos/mark 红心、标签与备注持久化且清空可删除
      const rMark = await fetch(`${base}/api/photos/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: jpgAsset.workKey, starred: true, tags: ['旅行', '精选'], note: '延吉民俗园', titleSnapshot: jpgAsset.name })
      });
      assert.equal(rMark.status, 200);
      const jMark = await rMark.json();
      assert.equal(jMark.mark.starred, true);
      assert.deepEqual(jMark.mark.tags, ['旅行', '精选']);
      assert.equal(jMark.mark.note, '延吉民俗园');

      const rIdx2 = await fetch(`${base}/api/photos/index`, { headers: authHeaders });
      const jIdx2 = await rIdx2.json();
      assert.equal(jIdx2.marks[jpgAsset.workKey]?.starred, true);
      assert.equal(jIdx2.marks[jpgAsset.workKey]?.note, '延吉民俗园');

      // 清空标注应自动移除记录
      const rClear = await fetch(`${base}/api/photos/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: jpgAsset.workKey, starred: false, tags: [], note: '' })
      });
      assert.equal(rClear.status, 200);
      assert.equal((await rClear.json()).mark, null);

      // 非法 workKey 拦截
      const rBadMark = await fetch(`${base}/api/photos/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: 'gallery-asset::hack', starred: true })
      });
      assert.equal(rBadMark.status, 400);

      // POST /api/photos/album-cover：鉴权、跨相册/视频校验、设定持久化、隔离主馆与恢复自动
      const rCovNoAuth = await fetch(`${base}/api/photos/album-cover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: jpgAsset.albumId, assetId: jpgAsset.id })
      });
      assert.equal(rCovNoAuth.status, 403, '无口令设置相册封面必须 403 拦截');

      const rCovCrossAlbum = await fetch(`${base}/api/photos/album-cover`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: vidAsset.albumId, assetId: jpgAsset.id })
      });
      assert.equal(rCovCrossAlbum.status, 400, '跨相册指定封面资产必须 400 拦截');

      const rCovVideo = await fetch(`${base}/api/photos/album-cover`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: vidAsset.albumId, assetId: vidAsset.id })
      });
      assert.equal(rCovVideo.status, 400, '视频不得设为相册静态封面');

      const rCovSet = await fetch(`${base}/api/photos/album-cover`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: jpgAsset.albumId, assetId: nefAsset.id })
      });
      assert.equal(rCovSet.status, 200);
      assert.equal((await rCovSet.json()).coverAssetId, nefAsset.id);

      const rIdxCov = await fetch(`${base}/api/photos/index`, { headers: authHeaders });
      const jIdxCov = await rIdxCov.json();
      assert.equal(jIdxCov.albumCovers[jpgAsset.albumId], nefAsset.id, '设定后的手动相册封面应持久化返回');

      const rMainMarks = await fetch(`${base}/api/marks`, { headers: authHeaders });
      const jMainMarks = await rMainMarks.json();
      assert.equal(
        Object.keys(jMainMarks.marks || {}).some((k) => k.startsWith('photo-album-cover::')),
        false,
        '相册封面偏好不得污染主馆 /api/marks'
      );

      const rCovReset = await fetch(`${base}/api/photos/album-cover`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: jpgAsset.albumId, assetId: '' })
      });
      assert.equal(rCovReset.status, 200);
      const rIdxCov2 = await fetch(`${base}/api/photos/index`, { headers: authHeaders });
      const jIdxCov2 = await rIdxCov2.json();
      assert.equal(jIdxCov2.albumCovers[jpgAsset.albumId], undefined, '清空后应恢复自动挑图');

      // POST /api/photos/open 视频走 video 槽位，图片走 manga 槽位
      const rOpenVid = await fetch(`${base}/api/photos/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ itemId: vidAsset.id, action: 'player' })
      });
      assert.equal(rOpenVid.status, 200);
      assert.equal(launchedCalls[0].slot, 'video');

      const rOpenImg = await fetch(`${base}/api/photos/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ itemId: jpgAsset.id, action: 'player' })
      });
      assert.equal(rOpenImg.status, 200);
      assert.equal(launchedCalls[1].slot, 'manga');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('V2.3-PHO-3: portal.html 照片工作台与灯箱前端脚本语法完整且关键钩子齐全', () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  assert.ok(html.includes('id="photoLightbox"'), '缺少 #photoLightbox DOM');
  assert.ok(html.includes('id="phoLbCoverBtn"'), '缺少灯箱「设为相册封面」按钮 #phoLbCoverBtn');
  assert.ok(html.includes('/api/photos/album-cover'), '缺少前端调用 /api/photos/album-cover');
  assert.ok(html.includes('function resolvePhotoAlbumCoverAssetId('), '缺少相册封面优先级决议函数');
  assert.ok(html.includes('function renderPhotosStudio()'), '缺少 renderPhotosStudio');

  // 智能默认挑图打分回归：实拍高清风景横图 > 实拍高清竖图 > 低清裁切图 > 白纸文档表格 > 截图
  const scoreScenicLand = computePhotoCoverScore({
    kind: 'image', name: 'IMG20250611073744.jpg', width: 4096, height: 3072, orientation: 'landscape',
    sizeBytes: 6.5 * 1024 * 1024, hasExifDate: true, camera: 'OnePlus 13'
  });
  const scoreScenicPort = computePhotoCoverScore({
    kind: 'image', name: 'IMG20250612183000.jpg', width: 3072, height: 4096, orientation: 'portrait',
    sizeBytes: 4.8 * 1024 * 1024, hasExifDate: true, camera: 'OnePlus 13'
  });
  const scoreSmallCrop = computePhotoCoverScore({
    kind: 'image', name: 'IMG_20260518_141705.jpg', width: 1830, height: 1228, orientation: 'landscape',
    sizeBytes: 660 * 1024, hasExifDate: true, camera: 'OnePlus 13'
  });
  const scorePaperDoc = computePhotoCoverScore({
    kind: 'image', name: 'IMG_20250217_234205.jpg', width: 1440, height: 655, orientation: 'landscape',
    sizeBytes: 160 * 1024, hasExifDate: false, camera: ''
  });
  const scoreScreenshot = computePhotoCoverScore({
    kind: 'image', name: 'Screenshot_2026-09-01.png', width: 2560, height: 1440, orientation: 'landscape',
    sizeBytes: 2.2 * 1024 * 1024, hasExifDate: false, camera: ''
  });
  assert.ok(scoreScenicLand > scoreScenicPort, `实拍风景横图(${scoreScenicLand})应高于竖图(${scoreScenicPort})`);
  assert.ok(scoreScenicPort > scoreSmallCrop, `实拍高清竖图(${scoreScenicPort})应高于低清裁切图(${scoreSmallCrop})`);
  assert.ok(scoreSmallCrop > scorePaperDoc, `裁切图(${scoreSmallCrop})应高于极小文档表格图(${scorePaperDoc})`);
  assert.ok(scoreScenicLand > scoreScreenshot, `实拍风景(${scoreScenicLand})应远高于截图(${scoreScreenshot})`);
  assert.ok(html.includes("pushOverlayLayer('photo-lightbox'"), '照片灯箱未接入侧键返回历史栈');
  assert.ok(html.includes("pushOverlayLayer('photo-album'"), '相册进入未接入侧键返回历史栈');
  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length > 0);
  for (let i = 0; i < scriptMatches.length; i++) {
    const code = scriptMatches[i][1];
    if (!code.trim()) continue;
    // 用占位 JSON 替换模板占位符再做语法解析
    const sanitized = code
      .replace(/__PORTAL_DATA__/g, '{}')
      .replace(/__PORTAL_INTROS__/g, '{}')
      .replace(/__PORTAL_THUMBS__/g, '{}')
      .replace(/__PORTAL_META__/g, '{}');
    assert.doesNotThrow(() => new vm.Script(sanitized, { filename: `portal-script-${i}.js` }), `portal.html 第 ${i} 个 script 存在语法错误`);
  }

  // 防 ReferenceError 回归：照片工作台代码块内严禁调用未声明函数（如误写 formatSize / updatePlayersStatus）
  const mainScript = scriptMatches[scriptMatches.length - 1][1];
  const declared = new Set([
    'window', 'document', 'location', 'history', 'navigator', 'console', 'Math', 'Date', 'Number', 'String', 'Boolean',
    'Array', 'Object', 'Map', 'Set', 'Promise', 'Error', 'RegExp', 'JSON', 'URL', 'URLSearchParams', 'EventSource',
    'AbortController', 'Blob', 'Image', 'Audio', 'Function', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval',
    'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'encodeURIComponent', 'decodeURIComponent',
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'getComputedStyle', 'matchMedia', 'scrollTo', 'performance'
  ]);
  for (const m of mainScript.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) declared.add(m[1]);
  for (const m of mainScript.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/g)) declared.add(m[1]);
  const photoStart = mainScript.indexOf('const PHOTO_PRESET_TAGS');
  assert.ok(photoStart >= 0, '缺少照片工作台脚本段');
  const photoSeg = mainScript.slice(photoStart)
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/'(?:\\.|[^'\\])*'/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'await', 'async', 'function', 'else', 'case', 'throw', 'in', 'of', 'delete', 'void', 'instanceof']);
  const undeclared = [];
  for (const m of photoSeg.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const fn = m[1];
    if (!keywords.has(fn) && !declared.has(fn)) undeclared.push(fn);
  }
  assert.deepEqual([...new Set(undeclared)], [], '照片工作台脚本存在未声明的函数调用');

  // 年份前缀保护：四位年份开头不得误当编号裁掉，普通编号照常剥离
  assert.equal(stripLeadingNumber('2009.10.01'), '2009.10.01');
  assert.equal(stripLeadingNumber('2010.08.03贵州旅游'), '2010.08.03贵州旅游');
  assert.equal(stripLeadingNumber('2015.04'), '2015.04');
  assert.equal(stripLeadingNumber('1.2024.11.24'), '2024.11.24');
  assert.equal(stripLeadingNumber('0.2024年之前的所有照片'), '2024年之前的所有照片');
});

test('NEW-08(photos), NEW-39 & NEW-41: 照片冷增量读取磁盘缓存、schemaVersion 拼写修复、坏索引全盘自愈、断盘护原件与小写盘符源根解析', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-photos-new08-41-'));
  try {
    const fakeDrive = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(tmpBase, 'portal');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    const albumDir = path.join(fakeDrive, '4.照片', '1.2025记录', '1.测试相册');
    fs.mkdirSync(albumDir, { recursive: true });
    const jpgPath = path.join(albumDir, 'IMG_001.jpg');
    fs.writeFileSync(jpgPath, makeValidJpegBuffer(1600, 1200, { make: 'Nikon', model: 'Nikon Z800', dateStr: '2025:06:15 10:20:30' }));

    // NEW-39: drives 注册大写 id='F' + 自定义 diskUid，source 写小写 drive='f' 且省略 diskUid
    const cfg = {
      libraryId: 'lib-photos-new08-41',
      drives: [{ id: 'F', diskUid: 'uid-photo-custom-f', root: fakeDrive, label: 'F盘', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      categories: [{
        id: 'photos',
        title: '照片',
        sources: [{ drive: 'f', path: '4.照片', strategy: 'tree' }]
      }]
    };
    const mountsOnline = new Map([['uid-photo-custom-f', fakeDrive]]);
    const mountsOffline = new Map();
    const idxFile = path.join(portalRoot, 'data', 'photos-index.json');

    // 1) 首次冷扫描成功映射到自定义 diskUid 并写盘
    const first = await scanPhotosIndex({ config: cfg, portalRoot, mounts: mountsOnline, writeToDisk: true });
    assert.equal(first.schemaVersion, PHOTOS_INDEX_SCHEMA);
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].diskUid, 'uid-photo-custom-f');
    assert.equal(first.items[0].width, 1600);

    // 2) NEW-41: 往磁盘缓存写入哨兵 camera 与 width=0（测 schemaVersion 拼写修复），验证冷增量（previousIndex:null, forceReprobe:false）复用磁盘缓存
    const cached = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
    cached.items[0].camera = 'SENTINEL_COLD_CAMERA';
    cached.items[0].width = 0;
    cached.items[0].height = 0;
    fs.writeFileSync(idxFile, JSON.stringify(cached), 'utf8');

    const coldReuse = await scanPhotosIndex({
      config: cfg,
      portalRoot,
      mounts: mountsOnline,
      previousIndex: null,
      forceReprobe: false,
      writeToDisk: true
    });
    assert.equal(coldReuse.items[0].camera, 'SENTINEL_COLD_CAMERA', '冷增量扫描必须读取磁盘缓存并命中 schemaVersion 复用');
    assert.equal(coldReuse.items[0].width, 0);

    // 3) forceReprobe=true 绕过哨兵缓存重新解析真实 EXIF 与尺寸
    const reprobed = await scanPhotosIndex({
      config: cfg,
      portalRoot,
      mounts: mountsOnline,
      previousIndex: null,
      forceReprobe: true,
      writeToDisk: true
    });
    assert.equal(reprobed.items[0].width, 1600);
    assert.equal(reprobed.items[0].camera, first.items[0].camera);
    assert.notEqual(reprobed.items[0].camera, 'SENTINEL_COLD_CAMERA');

    // 4) NEW-08: 截断坏 JSON 与旧 schema 在全盘在线时自动自愈重建（forceReprobe: false/true 均自愈）
    const brokenJson = '{"schemaVersion":"broken';
    for (const forceReprobe of [false, true]) {
      fs.writeFileSync(idxFile, brokenJson, 'utf8');
      const healed = await scanPhotosIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe, writeToDisk: true });
      assert.equal(healed.items.length, 1);
      assert.equal(JSON.parse(fs.readFileSync(idxFile, 'utf8')).items.length, 1);
    }
    fs.writeFileSync(idxFile, JSON.stringify({ schemaVersion: '0.9-legacy', items: [] }), 'utf8');
    const legacyHealed = await scanPhotosIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe: false, writeToDisk: true });
    assert.equal(legacyHealed.items.length, 1);

    // 5) 断盘（scan.partial === true）遇损坏索引必须抛错并保留损坏原件
    fs.writeFileSync(idxFile, brokenJson, 'utf8');
    await assert.rejects(() => scanPhotosIndex({ config: cfg, portalRoot, mounts: mountsOffline, writeToDisk: true }));
    assert.equal(fs.readFileSync(idxFile, 'utf8'), brokenJson, '断盘时不得覆盖损坏的 photos-index.json 原件');
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});
