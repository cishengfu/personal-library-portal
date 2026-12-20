/**
 * 个人图书馆 音乐工作台自动化端到端测试
 * 覆盖：
 * 1) 双语歌词解析器同时兼容「双行同时间戳 .lrc」与「单行混排（日+中/英+中/韩+中）」，零误拆纯日文与元信息行
 * 2) 纯 Node.js 二进制解析 FLAC / MP3 / OGG 元数据、Hi-Res 判定、封面哈希去重与专辑聚合
 * 3) 服务端 /api/music/* 五重安全门禁（403）、206 Range 流式播放、去重封面缓存、星标/评分/短评持久化、foobar2000 唤起与 /api/rescan 联动
 * 4) 前端 template/portal.html 音乐工作台、沉浸面板、overlayHistoryStack 与 parseLrcText 独立提取校验
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  MUSIC_INDEX_SCHEMA,
  extractAudioEmbeddedCover,
  extractAudioEmbeddedLyrics,
  formatAudioSpecLabel,
  parseAudioMetadataSync,
  parseLrcLyrics,
  scanMusicIndex,
  splitInlineBilingualLyric
} from './music.mjs';
import {
  buildExternalPlayerArgs,
  createServer,
  detectOpticalDiscIsoType
} from './server.mjs';
import { openLibraryDb } from './db.mjs';
import { publish } from './projection.mjs';
import { createNewDiskIdentity, writeDiskIdentity } from './disk-id.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_PORTAL_ROOT = path.resolve(__dirname, '..');

function buildSyntheticFlac({ sampleRate = 96000, bitDepth = 24, channels = 2, totalSamples = 96000 * 12, tags = {}, coverBytes = null } = {}) {
  // STREAMINFO (34 bytes)
  const si = Buffer.alloc(34, 0);
  // bytes 10..13 encode sampleRate(20b) | channels-1(3b) | bitDepth-1(5b) | totalSamples_hi(4b)
  const sr = sampleRate & 0xfffff;
  const ch = (channels - 1) & 0x07;
  const bd = (bitDepth - 1) & 0x1f;
  const tsHi = Math.floor(totalSamples / 4294967296) & 0x0f;
  const tsLo = totalSamples >>> 0;
  si[10] = (sr >> 12) & 0xff;
  si[11] = (sr >> 4) & 0xff;
  si[12] = ((sr & 0x0f) << 4) | (ch << 1) | ((bd >> 4) & 0x01);
  si[13] = ((bd & 0x0f) << 4) | tsHi;
  si.writeUInt32BE(tsLo, 14);

  const blocks = [{ type: 0, payload: si }];

  // VORBIS_COMMENT
  const vendor = Buffer.from('test-flac', 'utf8');
  const entries = Object.entries(tags).map(([k, v]) => Buffer.from(`${k}=${v}`, 'utf8'));
  const vcParts = [Buffer.alloc(4), vendor, Buffer.alloc(4)];
  vcParts[0].writeUInt32LE(vendor.length, 0);
  vcParts[2].writeUInt32LE(entries.length, 0);
  for (const eb of entries) {
    const lb = Buffer.alloc(4);
    lb.writeUInt32LE(eb.length, 0);
    vcParts.push(lb, eb);
  }
  blocks.push({ type: 4, payload: Buffer.concat(vcParts) });

  // PICTURE
  if (coverBytes) {
    const mime = Buffer.from('image/jpeg', 'ascii');
    const picParts = [
      Buffer.alloc(8),
      mime,
      Buffer.alloc(24),
      coverBytes
    ];
    picParts[0].writeUInt32BE(3, 0); // Cover (front)
    picParts[0].writeUInt32BE(mime.length, 4);
    picParts[2].writeUInt32BE(0, 0); // descLen
    picParts[2].writeUInt32BE(500, 4);
    picParts[2].writeUInt32BE(500, 8);
    picParts[2].writeUInt32BE(24, 12);
    picParts[2].writeUInt32BE(0, 16); // colors
    picParts[2].writeUInt32BE(coverBytes.length, 20); // dataLen
    blocks.push({ type: 6, payload: Buffer.concat(picParts) });
  }

  const out = [Buffer.from('fLaC', 'ascii')];
  for (let i = 0; i < blocks.length; i++) {
    const { type, payload } = blocks[i];
    const isLast = i === blocks.length - 1;
    const hdr = Buffer.from([
      (isLast ? 0x80 : 0x00) | (type & 0x7f),
      (payload.length >> 16) & 0xff,
      (payload.length >> 8) & 0xff,
      payload.length & 0xff
    ]);
    out.push(hdr, payload);
  }
  out.push(Buffer.alloc(512, 0xaa)); // dummy audio frames
  return Buffer.concat(out);
}

function buildSyntheticMp3({ title = '', artist = '', album = '', year = '', genre = '', lyrics = '', coverBytes = null } = {}) {
  const frames = [];
  const pushTextFrame = (id, text) => {
    if (!text) return;
    const body = Buffer.concat([Buffer.from([0x03]), Buffer.from(text, 'utf8')]);
    const hdr = Buffer.alloc(10);
    hdr.write(id, 0, 'ascii');
    hdr.writeUInt32BE(body.length, 4);
    frames.push(hdr, body);
  };
  pushTextFrame('TIT2', title);
  pushTextFrame('TPE1', artist);
  pushTextFrame('TALB', album);
  pushTextFrame('TYER', year);
  pushTextFrame('TCON', genre);
  if (lyrics) {
    const body = Buffer.concat([Buffer.from([0x03]), Buffer.from('eng', 'ascii'), Buffer.from([0x00]), Buffer.from(lyrics, 'utf8')]);
    const hdr = Buffer.alloc(10);
    hdr.write('USLT', 0, 'ascii');
    hdr.writeUInt32BE(body.length, 4);
    frames.push(hdr, body);
  }
  if (coverBytes) {
    const body = Buffer.concat([Buffer.from([0x00]), Buffer.from('image/jpeg\0', 'ascii'), Buffer.from([0x03, 0x00]), coverBytes]);
    const hdr = Buffer.alloc(10);
    hdr.write('APIC', 0, 'ascii');
    hdr.writeUInt32BE(body.length, 4);
    frames.push(hdr, body);
  }
  const framesBuf = Buffer.concat(frames);
  const tagSize = framesBuf.length;
  const id3Hdr = Buffer.from([
    0x49, 0x44, 0x33, 0x03, 0x00, 0x00,
    (tagSize >> 21) & 0x7f, (tagSize >> 14) & 0x7f, (tagSize >> 7) & 0x7f, tagSize & 0x7f
  ]);
  // MPEG1 Layer3 320kbps 44100Hz Stereo frame header: FF FB E0 00
  const mpegFrame = Buffer.alloc(1045, 0x00);
  mpegFrame[0] = 0xff; mpegFrame[1] = 0xfb; mpegFrame[2] = 0xe0; mpegFrame[3] = 0x00;
  return Buffer.concat([id3Hdr, framesBuf, mpegFrame]);
}

test('MUS-1: 双语歌词解析同时兼容双行同轴 .lrc 与单行混排内嵌歌词，不误拆纯外文与元信息', () => {
  // 1. 双行同时间戳格式（阶段 A3 生成 .lrc）
  const dualLine = parseLrcLyrics([
    '[00:00.00]作词 : 40mP',
    '[00:24.10]ちょっと魔がさしたんだ',
    '[00:24.10]有点鬼迷心窍了',
    '[00:40.53]もう、金輪際　心入れ替えるよ'
  ].join('\n'));
  assert.equal(dualLine.hasTimestamps, true);
  assert.equal(dualLine.isBilingual, true);
  assert.equal(dualLine.lines[1].text, 'ちょっと魔がさしたんだ');
  assert.equal(dualLine.lines[1].translation, '有点鬼迷心窍了');
  assert.deepEqual(dualLine.lines[1].subLines, ['有点鬼迷心窍了']);
  assert.equal(dualLine.lines[2].text, 'もう、金輪際　心入れ替えるよ');
  assert.equal(dualLine.lines[2].translation, '', '纯日文含全角空格不得误拆');

  // 2. 单行混排格式（宇多田光 / Taylor Swift 原有内嵌双语）
  const inlineMix = parseLrcLyrics([
    '[00:00.00]One Last Kiss - 宇多田光 (宇多田ヒカル)',
    '[00:09.57]词：宇多田ヒカル',
    '[00:20.69]初めてのルーブルは 第一次参观卢浮宫',
    '[00:23.01]なんてことはなかったわ 却并不觉得震撼',
    '[00:32.64]We were both young when I first saw you 第一次见到你的时候我们都很年轻',
    '[00:36.95]Oh! Jesus!'
  ].join('\n'));
  assert.equal(inlineMix.isBilingual, true);
  assert.equal(inlineMix.lines[0].translation, '', '标题 - 歌手行不得误拆');
  assert.equal(inlineMix.lines[1].translation, '', '词：作者行不得误拆');
  assert.equal(inlineMix.lines[2].text, '初めてのルーブルは');
  assert.equal(inlineMix.lines[2].translation, '第一次参观卢浮宫');
  assert.equal(inlineMix.lines[3].text, 'なんてことはなかったわ');
  assert.equal(inlineMix.lines[3].translation, '却并不觉得震撼');
  assert.equal(inlineMix.lines[4].text, 'We were both young when I first saw you');
  assert.equal(inlineMix.lines[4].translation, '第一次见到你的时候我们都很年轻');
  assert.equal(inlineMix.lines[5].text, 'Oh! Jesus!');
  assert.equal(inlineMix.lines[5].translation, '');

  // 韩+中单行混排
  assert.deepEqual(splitInlineBilingualLyric('사랑해요 我爱你'), { text: '사랑해요', translation: '我爱你' });
});

test('MUS-2: 纯 Node.js FLAC / MP3 二进制元数据、Hi-Res 判定、封面去重哈希与扫描聚合', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-music-unit-'));
  try {
    const coverA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 0x33), Buffer.from([0xff, 0xd9])]);
    const flac1 = buildSyntheticFlac({
      sampleRate: 192000,
      bitDepth: 24,
      totalSamples: 192000 * 180,
      tags: { TITLE: '七里香', ARTIST: '周杰伦', ALBUM: '七里香', DATE: '2004', GENRE: 'Mandopop', TRACKNUMBER: '2' },
      coverBytes: coverA
    });
    const flac2 = buildSyntheticFlac({
      sampleRate: 44100,
      bitDepth: 16,
      totalSamples: 44100 * 210,
      tags: { TITLE: '园游会', ARTIST: '周杰伦', ALBUM: '七里香', DATE: '2004', GENRE: 'Mandopop', TRACKNUMBER: '6' },
      coverBytes: coverA
    });
    const mp3 = buildSyntheticMp3({
      title: 'Love Story',
      artist: 'Taylor Swift',
      album: 'Fearless',
      year: '2008',
      genre: 'Country',
      lyrics: '[00:16.92]We were both young when I first saw you 第一次见到你的时候我们都很年轻\n[00:20.56]I close my eyes 闭上眼睛',
      coverBytes: coverA
    });

    const f1 = path.join(tmpRoot, '02. 七里香.flac');
    const f2 = path.join(tmpRoot, '06. 园游会.flac');
    const m1 = path.join(tmpRoot, 'Taylor Swift - Love Story.mp3');
    fs.writeFileSync(f1, flac1);
    fs.writeFileSync(f2, flac2);
    fs.writeFileSync(m1, mp3);

    const meta1 = parseAudioMetadataSync(f1, '.flac', flac1.length);
    assert.equal(meta1.title, '七里香');
    assert.equal(meta1.sampleRate, 192000);
    assert.equal(meta1.bitDepth, 24);
    assert.equal(meta1.isHiRes, true);
    assert.equal(meta1.durationSec, 180);
    assert.equal(formatAudioSpecLabel(meta1), 'FLAC 24bit/192kHz');

    const meta2 = parseAudioMetadataSync(f2, '.flac', flac2.length);
    assert.equal(meta2.isHiRes, false);
    assert.equal(meta2.coverHash, meta1.coverHash, '相同内嵌封面的曲目应产出一致 coverHash 以便去重缓存');

    const cov = extractAudioEmbeddedCover(f1, '.flac');
    assert.ok(cov && cov.buffer.length === coverA.length);

    const mp3Meta = parseAudioMetadataSync(m1, '.mp3', mp3.length);
    assert.equal(mp3Meta.title, 'Love Story');
    assert.equal(mp3Meta.artist, 'Taylor Swift');
    assert.equal(mp3Meta.sampleRate, 44100);
    assert.equal(mp3Meta.embeddedLyricsType, 'bilingual');
    assert.ok(extractAudioEmbeddedLyrics(m1, '.mp3').includes('第一次见到你的时候'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('MUS-3: /api/music/* 全链路端到端（安全门禁 403、去重封面缓存、206 Range 流式播放、双语歌词、评分与 /api/rescan）', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-music-srv-'));
  try {
    const portalRoot = path.join(tmpRoot, 'portal');
    const diskRoot = path.join(tmpRoot, 'diskF');
    const musicDir = path.join(diskRoot, '3.音乐');
    const cnAlbumDir = path.join(musicDir, '中文', '周杰伦10周年专辑', '周杰伦 - 七里香（10周年珍藏版）');
    const jpDir = path.join(musicDir, '日语');
    const privDir = path.join(musicDir, '99.隐私测试');
    fs.mkdirSync(cnAlbumDir, { recursive: true });
    fs.mkdirSync(jpDir, { recursive: true });
    fs.mkdirSync(privDir, { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    fs.copyFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), path.join(portalRoot, 'template', 'portal.html'));

    const coverShared = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(160, 0x55), Buffer.from([0xff, 0xd9])]);
    const flacA = buildSyntheticFlac({
      sampleRate: 44100, bitDepth: 16, totalSamples: 44100 * 100,
      tags: { TITLE: '七里香', ARTIST: '周杰伦', ALBUM: '七里香（10周年珍藏版）', DATE: '2004', GENRE: 'Mandopop', TRACKNUMBER: '2' },
      coverBytes: coverShared
    });
    const flacB = buildSyntheticFlac({
      sampleRate: 44100, bitDepth: 16, totalSamples: 44100 * 110,
      tags: { TITLE: '借口', ARTIST: '周杰伦', ALBUM: '七里香（10周年珍藏版）', DATE: '2004', GENRE: 'Mandopop', TRACKNUMBER: '3' },
      coverBytes: coverShared
    });
    const flacJp = buildSyntheticFlac({
      sampleRate: 96000, bitDepth: 24, totalSamples: 96000 * 200,
      tags: {
        TITLE: 'One Last Kiss', ARTIST: '宇多田ヒカル', ALBUM: 'One Last Kiss', DATE: '2021', GENRE: 'J-Pop',
        LYRICS: '[00:20.69]初めてのルーブルは 第一次参观卢浮宫\n[00:23.01]なんてことはなかったわ 却并不觉得震撼'
      },
      coverBytes: coverShared
    });
    fs.writeFileSync(path.join(cnAlbumDir, '02. 七里香.flac'), flacA);
    fs.writeFileSync(path.join(cnAlbumDir, '03. 借口.flac'), flacB);
    fs.writeFileSync(path.join(cnAlbumDir, '02. 七里香.lrc'), '[00:05.00]窗外的麻雀 在电线杆上多嘴\n', 'utf8');
    fs.writeFileSync(path.join(jpDir, '宇多田光 - One Last Kiss.flac'), flacJp);
    fs.writeFileSync(path.join(privDir, 'secret.flac'), flacA);

    const idObj = createNewDiskIdentity({ diskUid: 'disk-f-test', role: 'primary', label: '测试盘' });
    writeDiskIdentity(diskRoot, idObj);
    const cfg = {
      version: '2.1.0',
      libraryTitle: '音乐测试馆',
      portalDir: portalRoot,
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json', '99.隐私测试'] },
      drives: [{ id: 'F', diskUid: 'disk-f-test', root: diskRoot, volumeLabel: '测试盘', volumeSerial: 'TESTMUS1', role: 'primary', label: '测试盘' }],
      categories: [{ id: 'music', order: 1, title: '音乐', sources: [{ drive: 'F', path: '3.音乐', strategy: 'music', diskUid: 'disk-f-test' }] }]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2));

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({ diskUid: 'disk-f-test', displayCode: 'F', label: '测试盘', role: 'primary', lastMountRoot: diskRoot, volumeSerial: 'TESTMUS1', isOnline: true, lastScanAtMs: Date.now() });
    db.replaceDiskItems('disk-f-test', [{
      id: 'music-root-dir',
      workKey: 'music::中文',
      diskUid: 'disk-f-test',
      categoryId: 'music',
      subCategory: '中文',
      folderPath: ['中文'],
      name: '中文',
      rawName: '中文',
      relPath: '3.音乐\\中文',
      type: 'dir',
      ext: '',
      sizeBytes: 0,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 2 }
    }]);
    db.close();
    const mounts = new Map([[idObj.diskUid, diskRoot]]);
    publish(portalRoot, { mounts });

    const idx = await scanMusicIndex({ config: cfg, portalRoot, mounts, writeToDisk: true });
    assert.equal(idx.schemaVersion, MUSIC_INDEX_SCHEMA);
    assert.equal(idx.stats.totalTracks, 3, '应仅扫描 3 首合法曲目并过滤隐私目录');
    assert.equal(idx.stats.hiResCount, 1);
    assert.equal(idx.stats.bilingualCount, 1);

    const launchedCalls = [];
    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'TESTMUS1', driveType: 'Removable', ready: true }],
      launchPlayerFn: async (info) => { launchedCalls.push(info); return { launched: true }; },
      runScanFn: async () => ({ ok: true }),
      runBuildFn: async () => true
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      for (const ep of ['/api/music/index', '/api/music/cover?id=x', '/api/music/lyrics?id=x', '/api/music/stream?id=x']) {
        const r = await fetch(`${base}${ep}`, { headers: { origin: 'https://evil.example' } });
        assert.equal(r.status, 403, `${ep} 跨站访问必须拦截 403`);
      }

      const rc = await fetch(`${base}/api/catalog`, { method: 'POST', headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' } });
      const token = (await rc.json()).session;
      const authHeaders = { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin', 'x-portal-token': token };

      // 1. 索引接口
      const rIdx = await fetch(`${base}/api/music/index`, { headers: authHeaders });
      assert.equal(rIdx.status, 200);
      const jIdx = await rIdx.json();
      assert.equal(jIdx.music.tracks.length, 3);
      const trCn = jIdx.music.tracks.find((t) => t.title === '七里香');
      const trJp = jIdx.music.tracks.find((t) => t.title === 'One Last Kiss');
      assert.ok(trCn && trJp);

      // 2. 封面接口 + 按 hash 去重缓存
      const rCov1 = await fetch(`${base}/api/music/cover?id=${encodeURIComponent(trCn.id)}`, { headers: authHeaders });
      assert.equal(rCov1.status, 200, `cover 1 unexpected status ${rCov1.status}: ${rCov1.status !== 200 ? await rCov1.text() : ''}`);
      assert.equal((await rCov1.arrayBuffer()).byteLength, coverShared.length);
      const rCov2 = await fetch(`${base}/api/music/cover?id=${encodeURIComponent(trJp.id)}`, { headers: authHeaders });
      assert.equal(rCov2.status, 200);
      const coverCacheFiles = fs.readdirSync(path.join(portalRoot, 'data', 'music-covers'));
      assert.equal(coverCacheFiles.length, 1, '相同封面的两首曲目应去重共享 1 份封面缓存文件');

      // 3. 歌词接口：外置 .lrc 与 内嵌单行混排双语
      const rLrcCn = await fetch(`${base}/api/music/lyrics?id=${encodeURIComponent(trCn.id)}`, { headers: authHeaders });
      const jLrcCn = await rLrcCn.json();
      assert.equal(jLrcCn.found, true);
      assert.equal(jLrcCn.source, 'lrc');
      assert.equal(jLrcCn.lines[0].text, '窗外的麻雀 在电线杆上多嘴');

      const rLrcJp = await fetch(`${base}/api/music/lyrics?id=${encodeURIComponent(trJp.id)}`, { headers: authHeaders });
      const jLrcJp = await rLrcJp.json();
      assert.equal(jLrcJp.found, true);
      assert.equal(jLrcJp.source, 'embedded');
      assert.equal(jLrcJp.isBilingual, true);
      assert.equal(jLrcJp.lines[0].text, '初めてのルーブルは');
      assert.equal(jLrcJp.lines[0].translation, '第一次参观卢浮宫');

      // 4. 206 Range 无损流式播放
      const rStream = await fetch(`${base}/api/music/stream?id=${encodeURIComponent(trJp.id)}`, {
        headers: { ...authHeaders, range: 'bytes=0-15' }
      });
      assert.equal(rStream.status, 206);
      assert.equal(rStream.headers.get('content-type'), 'audio/flac');
      const streamHead = Buffer.from(await rStream.arrayBuffer());
      assert.equal(streamHead.subarray(0, 4).toString('ascii'), 'fLaC');

      // 5. 星标 / 评分 / 短评持久化与清除
      const rMark = await fetch(`${base}/api/music/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: trJp.workKey, starred: true, rating: 5, note: '神曲百听不厌', titleSnapshot: trJp.title })
      });
      assert.equal(rMark.status, 200);
      const jMark = await rMark.json();
      assert.equal(jMark.mark.starred, true);
      assert.equal(jMark.mark.rating, 5);
      assert.equal(jMark.mark.note, '神曲百听不厌');

      const rClear = await fetch(`${base}/api/music/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ workKey: trJp.workKey, starred: false, rating: null, note: '' })
      });
      assert.equal(rClear.status, 200);
      assert.equal((await rClear.json()).mark, null);

      // 6. foobar2000 唤起
      const rOpen = await fetch(`${base}/api/music/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ trackId: trJp.id, action: 'player' })
      });
      assert.equal(rOpen.status, 200);
      assert.equal(launchedCalls[0].slot, 'audio');

      // 7. 新增歌曲并调用 /api/rescan 联动刷新音乐索引
      const flacNew = buildSyntheticFlac({
        sampleRate: 44100, bitDepth: 16, totalSamples: 44100 * 60,
        tags: { TITLE: '新歌试听', ARTIST: '测试歌手', ALBUM: '新专辑', DATE: '2026' }
      });
      fs.writeFileSync(path.join(jpDir, '新歌.flac'), flacNew);
      const rRescan = await fetch(`${base}/api/rescan`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: '{}'
      });
      assert.equal(rRescan.status, 200);
      const rIdxAfter = await fetch(`${base}/api/music/index`, { headers: authHeaders });
      assert.equal((await rIdxAfter.json()).music.tracks.length, 4, '/api/rescan 应联动刷新音乐索引');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
test('MUS-4: portal.html 音乐工作台、沉浸面板、overlayHistoryStack 与 parseLrcText 前端契约自检', () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  for (const hook of [
    'id="musicImmersiveOverlay"',
    'id="audioImmersiveBtn"',
    'function renderMusicStudio()',
    'function openMusicImmersive(',
    "pushOverlayLayer('music-immersive'",
    "pushOverlayLayer('music-album'",
    "pushOverlayLayer('music-artist'",
    '/api/music/index',
    '/api/music/cover',
    '/api/music/lyrics',
    '/api/music/stream',
    '/api/music/mark',
    '/api/music/open',
    '/api/music/album-readme',
    'id="muAlbumReadmeDialog"',
    'data-mu-extra-open',
    'readSavedMusicSort',
    'value="artist-asc"',
    '按歌手排序（默认）'
  ]) {
    assert.ok(html.includes(hook), `portal.html 缺少音乐工作台关键钩子：${hook}`);
  }

  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 2);
  for (let i = 0; i < scriptMatches.length; i++) {
    const code = scriptMatches[i][1];
    if (!code.trim()) continue;
    assert.doesNotThrow(() => new vm.Script(code, { filename: `portal-script-${i}.js` }), `第 ${i} 个内联脚本语法错误`);
  }

  // 验证 portal.html 内的 parseLrcText 同样兼容单行混排与双行同轴格式
  const mainScript = scriptMatches[scriptMatches.length - 1][1];
  const parseLrcMatch = mainScript.match(/function parseLrcText\(rawText\)\s*\{[\s\S]*?\n      \}/);
  assert.ok(parseLrcMatch, 'portal.html 应完整保留 parseLrcText 提取点');
  // eslint-disable-next-line no-new-func
  const parseLrcText = new Function(`${parseLrcMatch[0]}\nreturn parseLrcText;`)();
  const res = parseLrcText([
    '[00:20.69]初めてのルーブルは 第一次参观卢浮宫',
    '[00:24.10]ちょっと魔がさしたんだ',
    '[00:24.10]有点鬼迷心窍了'
  ].join('\n'));
  assert.equal(res.lines.length, 2);
  assert.equal(res.lines[0].text, '初めてのルーブルは');
  assert.equal(res.lines[0].translation, '第一次参观卢浮宫');
  assert.equal(res.lines[1].text, 'ちょっと魔がさしたんだ');
  assert.equal(res.lines[1].translation, '有点鬼迷心窍了');
});

test('MUS-5: 实体专辑 _附带资料 探测隔离、画册/DVD 快捷打开与处理复原说明接口验收', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-music-extras-'));
  try {
    const driveRoot = path.join(tmpRoot, 'driveF');
    const albumDir = path.join(driveRoot, '3.音乐', '3.日韩', '[2016] 测试实体典藏专辑');
    const extraDir = path.join(albumDir, '_附带资料');
    const bkDir = path.join(extraDir, 'BK');
    const dvdDir = path.join(extraDir, 'DVDISO');
    const logDir = path.join(extraDir, 'RipLog');
    const portalDir = path.join(tmpRoot, 'portal');
    fs.mkdirSync(bkDir, { recursive: true });
    fs.mkdirSync(dvdDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.copyFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), path.join(portalDir, 'template', 'portal.html'));

    const idObj = createNewDiskIdentity({ label: '测试盘', role: 'primary' });
    writeDiskIdentity(driveRoot, idObj);
    const diskUid = idObj.diskUid;

    const flacBuf = buildSyntheticFlac({
      sampleRate: 44100, bitDepth: 16, totalSamples: 44100 * 180,
      tags: { TITLE: '测试曲目1', ARTIST: '八王子P/初音ミク', ALBUMARTIST: '八王子P', ALBUM: '测试典藏专', DATE: '2016', DISCNUMBER: '1', TRACKNUMBER: '1' }
    });
    fs.writeFileSync(path.join(albumDir, '1-01. 测试曲目1.flac'), flacBuf);
    // 故意在 _附带资料 里放一个假音频，验证不会被误扫进正篇曲目
    fs.writeFileSync(path.join(extraDir, 'bonus_hidden.flac'), flacBuf);
    fs.writeFileSync(path.join(bkDir, 'scan0001.tif'), Buffer.from('FAKE_TIF_1'));
    fs.writeFileSync(path.join(bkDir, 'scan0002.tif'), Buffer.from('FAKE_TIF_2'));
    fs.writeFileSync(path.join(dvdDir, 'DISC_MV.ISO'), Buffer.from('FAKE_DVD_ISO_DATA'));
    fs.writeFileSync(path.join(dvdDir, 'DISC_MV.MDS'), Buffer.from('FAKE_MDS'));
    fs.writeFileSync(path.join(logDir, 'Disc1.log'), 'EAC OK', 'utf8');
    fs.writeFileSync(path.join(logDir, 'Disc1.cue'), 'REM TEST', 'utf8');
    fs.writeFileSync(path.join(extraDir, '处理与复原说明.md'), '# 处理说明\n\n- 100% 比特级一致\n', 'utf8');

    const cfg = {
      version: '2.1.0',
      libraryTitle: '测试图书馆',
      portalDir,
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'], excludeNamePatterns: [] },
      drives: [{ id: 'F', diskUid, root: driveRoot, volumeLabel: '测试盘', label: '主馆区', role: 'primary', volumeSerial: 'TESTEXT1' }],
      categories: [
        {
          id: 'music',
          order: 3,
          title: '音乐',
          sources: [{ drive: 'F', path: '3.音乐', strategy: 'music', diskUid }]
        }
      ],
      players: {
        audio: { label: 'foobar2000', candidates: [] },
        manga: { label: 'NeeView', candidates: [] },
        video: { label: 'mpv.net', candidates: [] }
      }
    };
    fs.writeFileSync(path.join(portalDir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

    const db = openLibraryDb(path.join(portalDir, 'data', 'library.db'));
    db.upsertDisk({ diskUid, displayCode: 'F', label: '测试盘', role: 'primary', lastMountRoot: driveRoot, volumeSerial: 'TESTEXT1', isOnline: true, lastScanAtMs: Date.now() });
    db.replaceDiskItems(diskUid, [{
      id: 'music-root-dir',
      workKey: 'music::3.日韩',
      diskUid,
      categoryId: 'music',
      subCategory: '日韩',
      folderPath: ['3.日韩'],
      name: '3.日韩',
      rawName: '3.日韩',
      relPath: '3.音乐\\3.日韩',
      type: 'dir',
      ext: '',
      sizeBytes: 0,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 1 }
    }]);
    db.close();
    const mounts = new Map([[diskUid, driveRoot]]);
    publish(portalDir, { mounts });
    await scanMusicIndex({ config: cfg, portalRoot: portalDir, mounts, writeToDisk: true });

    const launchedCalls = [];
    const srv = createServer({
      portalRoot: portalDir,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: driveRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'TESTEXT1', driveType: 'Removable', ready: true }],
      launchPlayerFn: async (call) => {
        launchedCalls.push(call);
        return { method: 'mock', slot: call.slot, targetPath: call.targetPath };
      },
      runScanFn: async () => ({ ok: true }),
      runBuildFn: async () => true
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    const rc = await fetch(`${base}/api/catalog`, { method: 'POST', headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' } });
    const token = (await rc.json()).session;
    const authHeaders = { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin', 'x-portal-token': token };

    try {
      const rIdx = await fetch(`${base}/api/music/index?refresh=1`, { headers: authHeaders });
      assert.equal(rIdx.status, 200);
      const jIdx = await rIdx.json();
      assert.equal(jIdx.music.tracks.length, 1, '_附带资料 内的音频不应被误扫进曲目列表');
      assert.equal(jIdx.music.albums.length, 1);
      const alb = jIdx.music.albums[0];
      assert.ok(alb.extras, '实体专辑应携带 extras 元数据');
      assert.equal(alb.extras.bkCount, 2);
      assert.equal(alb.extras.dvdItems.length, 1);
      assert.equal(alb.extras.dvdItems[0].name, 'DISC_MV.ISO');
      assert.equal(alb.extras.ripLogCount, 2);
      assert.ok(alb.extras.readmeRelPath.endsWith('处理与复原说明.md'));

      // 1. 唤起 NeeView 看画册
      const rBk = await fetch(`${base}/api/music/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: alb.id, extraType: 'booklet', action: 'player' })
      });
      assert.equal(rBk.status, 200, await rBk.clone().text());
      assert.equal(launchedCalls[0].slot, 'manga');
      assert.equal(launchedCalls[0].targetType, 'dir');
      assert.ok(launchedCalls[0].targetPath.endsWith('BK'));

      // 2. 唤起 mpv.net 播 DVD ISO
      const rDvd = await fetch(`${base}/api/music/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: alb.id, extraType: 'dvd', itemIndex: 0, action: 'player' })
      });
      assert.equal(rDvd.status, 200, await rDvd.clone().text());
      assert.equal(launchedCalls[1].slot, 'video');
      assert.equal(launchedCalls[1].targetType, 'file');
      assert.ok(launchedCalls[1].targetPath.endsWith('DISC_MV.ISO'));

      // 3. 非法 extraType 返回 400
      const rBad = await fetch(`${base}/api/music/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: alb.id, extraType: 'shell-exec', action: 'player' })
      });
      assert.equal(rBad.status, 400);

      // 4. 读取处理与复原说明（无口令 403，有口令 200）
      const rReadmeNoAuth = await fetch(`${base}/api/music/album-readme?albumId=${encodeURIComponent(alb.id)}`);
      assert.equal(rReadmeNoAuth.status, 403);
      const rReadme = await fetch(`${base}/api/music/album-readme?albumId=${encodeURIComponent(alb.id)}`, { headers: authHeaders });
      assert.equal(rReadme.status, 200);
      const jReadme = await rReadme.json();
      assert.equal(jReadme.fileName, '处理与复原说明.md');
      assert.ok(jReadme.content.includes('100% 比特级一致'));
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
test('V3-A1/A3 日漫右开进度条 RTL 契约、ISO 光盘类型探测与 mpv.net 免弹窗参数构建', () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  assert.ok(html.includes('#mrPageSlider.is-rtl'), '应存在日漫右开进度条 RTL 样式规则');
  assert.ok(html.includes('.mr-slider-wrap.is-rtl'), '日漫右开进度条容器应联动翻转页码显示侧');
  assert.ok(html.includes('flex-direction: row-reverse;'), 'RTL 进度条容器应使用 row-reverse 将第XX页移至右侧');
  assert.ok(html.includes('id="mrSliderWrap"'), '底部进度条外层应具备 mrSliderWrap 锚点');
  assert.ok(html.includes('direction: rtl;'), '日漫右开进度条应启用原生 direction: rtl');
  assert.ok(html.includes('function syncMangaPageSliderVisual('), '应存在进度条视觉方向与填充同步函数');
  assert.ok(html.includes("sliderWrap.classList.toggle('is-rtl', isRtlBar)"), '进度条同步函数应联动切换容器 is-rtl 状态');
  assert.ok(html.includes('data-mu-booklet-read='), '实体附带栏应提供网页直看画册入口');
  assert.ok(html.includes('async function openMusicBookletReader('), '应存在音乐实体画册网页阅读器入口');
  assert.match(
    html,
    /\$mrStage\.addEventListener\('wheel'[\s\S]{0,400}vol\.kind\s*!==\s*'booklet'/,
    '阅读器舞台滚轮翻页监听应放行 booklet 画册模式'
  );
  assert.match(
    html,
    /function preloadMangaPages\([\s\S]{0,220}vol\.kind\s*!==\s*'booklet'/,
    '相邻页预加载应覆盖 booklet 画册模式'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-v3-iso-'));
  try {
    const dvdIso = path.join(tmpDir, 'LIVE_DVD.ISO');
    const bdAsciiIso = path.join(tmpDir, 'CONCERT_BD.ISO');
    const bdUdf16Iso = path.join(tmpDir, 'CONCERT_BD_UDF16.ISO');
    const unknownIso = path.join(tmpDir, 'DATA.ISO');

    fs.writeFileSync(dvdIso, Buffer.concat([Buffer.alloc(1024), Buffer.from('CD001...AUDIO_TS...VIDEO_TS\\VIDEO_TS.IFO', 'latin1')]));
    fs.writeFileSync(bdAsciiIso, Buffer.concat([Buffer.alloc(1024), Buffer.from('NSR03...BDMV\\index.bdmv', 'latin1')]));
    fs.writeFileSync(bdUdf16Iso, Buffer.concat([Buffer.alloc(1024), Buffer.from('\x00B\x00D\x00M\x00V\x00', 'latin1')]));
    fs.writeFileSync(unknownIso, Buffer.from('PLAIN_DATA_DISC_IMAGE', 'latin1'));

    assert.equal(detectOpticalDiscIsoType(dvdIso), 'dvd');
    assert.equal(detectOpticalDiscIsoType(bdAsciiIso), 'bluray');
    assert.equal(detectOpticalDiscIsoType(bdUdf16Iso), 'bluray');
    assert.equal(detectOpticalDiscIsoType(unknownIso), 'unknown');

    const mpvExe = 'D:\\PortalDemo\\runtime\\mpvnet\\mpvnet.exe';
    const dvdCall = buildExternalPlayerArgs(mpvExe, dvdIso);
    assert.equal(dvdCall.discType, 'dvd');
    assert.deepEqual(dvdCall.args, [`--dvd-device=${path.win32.normalize(dvdIso)}`, 'dvd://']);

    const bdCall = buildExternalPlayerArgs(mpvExe, bdUdf16Iso);
    assert.equal(bdCall.discType, 'bluray');
    assert.deepEqual(bdCall.args, [`--bluray-device=${path.win32.normalize(bdUdf16Iso)}`, 'bd://']);

    const unkCall = buildExternalPlayerArgs(mpvExe, unknownIso);
    assert.equal(unkCall.discType, null);
    assert.deepEqual(unkCall.args, [path.win32.normalize(unknownIso)]);

    // 非 mpv 播放器或普通视频不受影响
    const mkvPath = path.join(tmpDir, 'mv.mkv');
    assert.deepEqual(buildExternalPlayerArgs(mpvExe, mkvPath).args, [path.win32.normalize(mkvPath)]);
    assert.deepEqual(buildExternalPlayerArgs('D:\\Tools\\NeeView\\NeeView.exe', dvdIso).args, [path.win32.normalize(dvdIso)]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V3-A2 /api/music/booklet/pages 与 /page：网页直看原生图、门禁 403、越界 404 及 DVD ISO 直传参数', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-v3-booklet-'));
  try {
    const portalRoot = path.join(tmpRoot, 'portal');
    const driveRoot = path.join(tmpRoot, 'driveF');
    const musicDir = path.join(driveRoot, '3.音乐');
    const albDir = path.join(musicDir, '3.日韩', '[2016] TestArtist - Limited Album');
    const bkDir = path.join(albDir, '_附带资料', 'BK');
    const dvdDir = path.join(albDir, '_附带资料', 'DVDISO');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    fs.mkdirSync(bkDir, { recursive: true });
    fs.mkdirSync(dvdDir, { recursive: true });
    fs.writeFileSync(path.join(portalRoot, 'template', 'portal.html'), '<html><body>__LIBRARY_DATA__</body></html>');

    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+1fUAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(path.join(albDir, '1-01 Track.flac'), buildSyntheticFlac({
      title: 'Track One', artist: 'TestArtist', album: 'Limited Album', date: '2016', trackNumber: '1'
    }));
    fs.writeFileSync(path.join(bkDir, 'page001.png'), tinyPng);
    fs.writeFileSync(path.join(bkDir, 'page002.png'), tinyPng);
    fs.writeFileSync(path.join(dvdDir, 'BONUS.ISO'), Buffer.concat([Buffer.alloc(256), Buffer.from('VIDEO_TS\\VIDEO_TS.IFO', 'latin1')]));

    const diskId = createNewDiskIdentity({ role: 'primary', label: '测试主盘', legacyDriveId: 'F' });
    writeDiskIdentity(driveRoot, diskId);

    const fakeMpv = path.join(tmpRoot, 'mpvnet.exe');
    fs.writeFileSync(fakeMpv, Buffer.from('FAKE_MPVNET_BINARY'));
    const fakeMpvHash = crypto.createHash('sha256').update(Buffer.from('FAKE_MPVNET_BINARY')).digest('hex').toUpperCase();

    const cfg = {
      libraryTitle: '画册测试馆',
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [], excludeNamePatterns: [], excludeRelativePaths: [] },
      players: {
        video: { label: 'mpv.net', candidates: [fakeMpv], sha256: fakeMpvHash },
        manga: { label: 'NeeView', candidates: [] }
      },
      drives: [{ id: 'F', diskUid: diskId.diskUid, root: driveRoot, volumeLabel: '测试盘', volumeSerial: 'TESTV3A2', role: 'primary' }],
      categories: [{ id: 'music', order: 1, title: '音乐', sources: [{ drive: 'F', diskUid: diskId.diskUid, path: '3.音乐', strategy: 'music' }] }]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2));
    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({ diskUid: diskId.diskUid, displayCode: 'F', label: '测试盘', role: 'primary', lastMountRoot: driveRoot, volumeSerial: 'TESTV3A2', isOnline: true, lastScanAtMs: Date.now() });
    db.replaceDiskItems(diskId.diskUid, [{
      id: 'music-v3a2-root-dir',
      workKey: 'music::3.日韩',
      diskUid: diskId.diskUid,
      categoryId: 'music',
      subCategory: '日韩',
      folderPath: ['3.日韩'],
      name: '3.日韩',
      rawName: '3.日韩',
      relPath: '3.音乐\\3.日韩',
      type: 'dir',
      ext: '',
      sizeBytes: 0,
      mtimeMs: Date.now(),
      pinned: false,
      sortOrder: 0,
      meta: { group: '', fileCount: 1 }
    }]);
    db.close();
    const mounts = new Map([[diskId.diskUid, driveRoot]]);
    publish(portalRoot, { mounts });
    await scanMusicIndex({ config: cfg, portalRoot, mounts, writeToDisk: true });

    const launchedCalls = [];
    const srv = createServer({
      portalRoot,
      config: cfg,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: driveRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'TESTV3A2', driveType: 'Removable', ready: true }],
      launchPlayerFn: async (call) => {
        launchedCalls.push(call);
        return { method: 'mock', slot: call.slot, targetPath: call.targetPath, discType: call.discType, launchArgs: call.launchArgs };
      },
      runScanFn: async () => ({ ok: true }),
      runBuildFn: async () => true
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const rc = await fetch(`${base}/api/catalog`, { method: 'POST', headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' } });
    const token = (await rc.json()).session;
    const authHeaders = { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin', 'x-portal-token': token };

    try {
      const rIdx = await fetch(`${base}/api/music/index?refresh=1`, { headers: authHeaders });
      const alb = (await rIdx.json()).music.albums[0];

      // 1. 门禁拦截无口令请求
      const rNoAuth = await fetch(`${base}/api/music/booklet/pages?albumId=${encodeURIComponent(alb.id)}`);
      assert.equal(rNoAuth.status, 403);

      // 2. 获取画册页表
      const rPages = await fetch(`${base}/api/music/booklet/pages?albumId=${encodeURIComponent(alb.id)}`, { headers: authHeaders });
      assert.equal(rPages.status, 200);
      const jPages = await rPages.json();
      assert.equal(jPages.pageCount, 2);
      assert.equal(jPages.pages[0].name, 'page001.png');
      assert.equal(jPages.pages[1].name, 'page002.png');

      // 3. 拉取第 0 页图片（PNG 原图直出）
      const rImg = await fetch(`${base}/api/music/booklet/page?albumId=${encodeURIComponent(alb.id)}&page=0&token=${encodeURIComponent(token)}`, { headers: { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin' } });
      assert.equal(rImg.status, 200);
      assert.equal(rImg.headers.get('content-type'), 'image/png');
      const imgBuf = Buffer.from(await rImg.arrayBuffer());
      assert.deepEqual(imgBuf, tinyPng);

      // 4. 越界页码返回 404
      const rOob = await fetch(`${base}/api/music/booklet/page?albumId=${encodeURIComponent(alb.id)}&page=99&token=${encodeURIComponent(token)}`, { headers: { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin' } });
      assert.equal(rOob.status, 404);

      // 5. DVD ISO 唤起携带 --dvd-device 与 dvd://
      const rDvd = await fetch(`${base}/api/music/open`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ albumId: alb.id, extraType: 'dvd', itemIndex: 0, action: 'player' })
      });
      assert.equal(rDvd.status, 200);
      assert.equal(launchedCalls.length, 1);
      assert.equal(launchedCalls[0].discType, 'dvd');
      assert.equal(launchedCalls[0].launchArgs[1], 'dvd://');
      assert.ok(launchedCalls[0].launchArgs[0].startsWith('--dvd-device='));
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('音乐实体画册阅读器：首次默认双页不劈宽图、6项偏好独立持久化且不污染漫画阅读器', async () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const startMarker = '      const MANGA_WIDE_RATIO = 1.1;';
  const endMarker = "      if ($mrTopHotzone) $mrTopHotzone.addEventListener('mouseenter'";
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker, startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, '应能在 template/portal.html 定位漫画/画册阅读器代码块');
  const readerCode = html.slice(startIdx, endIdx);

  const createEl = () => {
    const listeners = {};
    const classes = new Set();
    return {
      textContent: '',
      innerHTML: '',
      value: '',
      max: '',
      dir: '',
      title: '',
      hidden: true,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      style: { display: '', setProperty() {} },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, force) {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
        contains(c) { return classes.has(c); }
      },
      addEventListener(ev, fn) { (listeners[ev] ??= []).push(fn); },
      click() { for (const fn of listeners.click || []) fn({ target: this, preventDefault() {} }); },
      focus() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      parentElement: null
    };
  };

  async function bootReader(initialStorage = {}) {
    const store = new Map(Object.entries(initialStorage));
    const localStorage = {
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { store.set(k, String(v)); },
      removeItem(k) { store.delete(k); }
    };
    const els = new Map();
    const getEl = (name) => {
      if (!els.has(name)) els.set(name, createEl());
      return els.get(name);
    };
    const toasts = [];
    const albums = [
      { id: 'alb-1', title: 'Eight -THE BEST OF-', extras: { bkCount: 12, bkRelDir: 'Album1/BK' } },
      { id: 'alb-2', title: 'Second Disc', extras: { bkCount: 8, bkRelDir: 'Album2/BK' } }
    ];
    const items = new Map([
      ['manga-1', { id: 'manga-1', workKey: 'work:manga::m1', categoryId: 'manga', name: 'Test Manga', path: 'X:\\Manga\\Test', drive: 'X', relPath: 'Test' }],
      ['vol-1', { id: 'vol-1', workKey: 'work:manga::v1', categoryId: 'manga', name: 'SingleVol.zip', path: 'X:\\Manga\\SingleVol.zip', drive: 'X', relPath: 'SingleVol.zip' }]
    ]);

    const sandbox = {
      console,
      Map,
      Set,
      Array,
      Object,
      Number,
      Boolean,
      String,
      Math,
      Date,
      JSON,
      localStorage,
      setTimeout: () => 1,
      clearTimeout: () => {},
      Image: class { constructor() { this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0; } },
      window: { innerWidth: 1280, scrollY: 0, scrollTo() {}, addEventListener() {}, open() {}, confirm: () => true, location: { origin: 'http://127.0.0.1:18420' } },
      document: { activeElement: null, body: { style: { overflow: '' } }, getElementById: getEl },
      state: { serverOnline: true, serverBase: 'http://127.0.0.1:18420' },
      musicState: { data: { albums } },
      ITEMS_BY_ID: items,
      $dialog: { open: false },
      $drawerBackdrop: { hidden: true },
      $loreDrawerBackdrop: { hidden: true },
      $mrOverlay: getEl('$mrOverlay'),
      $mrCloseBtn: getEl('$mrCloseBtn'),
      $mrTocToggleBtn: getEl('$mrTocToggleBtn'),
      $mrTocToggleLabel: getEl('$mrTocToggleLabel'),
      $mrTocDrawer: getEl('$mrTocDrawer'),
      $mrTocCloseBtn: getEl('$mrTocCloseBtn'),
      $mrTocCount: getEl('$mrTocCount'),
      $mrTocTabs: getEl('$mrTocTabs'),
      $mrTocTabVols: getEl('$mrTocTabVols'),
      $mrTocTabOutline: getEl('$mrTocTabOutline'),
      $mrTocList: getEl('$mrTocList'),
      $mrTitle: getEl('$mrTitle'),
      $mrVolSelect: getEl('$mrVolSelect'),
      $mrPrevVolBtn: getEl('$mrPrevVolBtn'),
      $mrNextVolBtn: getEl('$mrNextVolBtn'),
      $mrPdfModeBtn: getEl('$mrPdfModeBtn'),
      $mrLayoutBtn: getEl('$mrLayoutBtn'),
      $mrReadDirBtn: getEl('$mrReadDirBtn'),
      $mrCoverOffsetBtn: getEl('$mrCoverOffsetBtn'),
      $mrSplitWideBtn: getEl('$mrSplitWideBtn'),
      $mrPdfZoomGroup: getEl('$mrPdfZoomGroup'),
      $mrPdfZoomOutBtn: getEl('$mrPdfZoomOutBtn'),
      $mrPdfZoomResetBtn: getEl('$mrPdfZoomResetBtn'),
      $mrPdfZoomInBtn: getEl('$mrPdfZoomInBtn'),
      $mrFitBtn: getEl('$mrFitBtn'),
      $mrPdfNewTabBtn: getEl('$mrPdfNewTabBtn'),
      $mrPdfSystemOpenBtn: getEl('$mrPdfSystemOpenBtn'),
      $mrNeeViewBtn: getEl('$mrNeeViewBtn'),
      $mrStage: getEl('$mrStage'),
      $mrTopbar: getEl('$mrTopbar'),
      $mrTopHotzone: getEl('$mrTopHotzone'),
      $mrBottomHotzone: getEl('$mrBottomHotzone'),
      $mrHudToggleBtn: getEl('$mrHudToggleBtn'),
      $mrBottombar: getEl('$mrBottombar'),
      $mrPrevPageBtn: getEl('$mrPrevPageBtn'),
      $mrNextPageBtn: getEl('$mrNextPageBtn'),
      $mrSliderWrap: getEl('$mrSliderWrap'),
      $mrPageLabel: getEl('$mrPageLabel'),
      $mrPageSlider: getEl('$mrPageSlider'),
      $mrPageJumpInput: getEl('$mrPageJumpInput'),
      $mrHint: getEl('$mrHint'),
      esc: (s) => String(s ?? ''),
      apiHeaders: () => ({}),
      buildMediaUrl: (p, q) => p + '?' + new URLSearchParams(q).toString(),
      getPlayerLabel: () => 'NeeView',
      isItemOffline: () => false,
      getMark: () => null,
      getMarkForItem: () => null,
      saveUserMark: async () => ({ ok: true }),
      closeDialog() {},
      pushOverlayLayer() {},
      popOverlayLayer() {},
      showToast: (msg) => { toasts.push(msg); },
      openInExternalPlayer() {},
      openMusicTargetApi() {},
      launchTargetFile() {},
      getExtLower: (p) => path.extname(p || '').toLowerCase(),
      isPdfExt: (e) => e === '.pdf',
      isMangaExtArchiveExt: (e) => e === '.rar' || e === '.7z',
      fetch: async (url) => {
        if (String(url).includes('/api/music/booklet/pages')) {
          return { ok: true, json: async () => ({ ok: true, pageCount: 6, pages: Array.from({ length: 6 }, (_, i) => ({ name: `p${i}.png` })) }) };
        }
        if (String(url).includes('/api/manga/toc')) {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              volumes: [{ kind: 'zip', readable: true, name: 'Vol 1.zip', relPath: 'Vol 1.zip', path: 'X:\\Manga\\Test\\Vol 1.zip', pageCount: 10 }],
              volume: { pageCount: 10, pages: Array.from({ length: 10 }, (_, i) => `p${i}.jpg`) }
            })
          };
        }
        throw new Error('unexpected fetch: ' + url);
      }
    };

    vm.runInNewContext(
      `${readerCode}\nglobalThis.__reader = { mangaState, readMangaReaderPrefs, openMusicBookletReader, openMangaReaderForWork, openMangaReaderForVolume, computeSpreadIndices };`,
      sandbox,
      { timeout: 2500 }
    );
    return { ...sandbox.__reader, store, getEl, toasts };
  }

  // 1) 全新空存储：漫画仍默认单页+宽图拆分；画册默认右开双页+封面单页+不劈跨页宽图
  const fresh = await bootReader();
  assert.equal(fresh.mangaState.layout, 'single');
  assert.equal(fresh.mangaState.splitWide, true);
  assert.equal(fresh.mangaState.readDir, 'rtl');
  assert.equal(fresh.mangaState.coverSingle, true);
  assert.equal(fresh.mangaState.fit, 'height');
  assert.equal(fresh.mangaState.hudPinned, false);

  await fresh.openMusicBookletReader('alb-1');
  assert.equal(fresh.mangaState.layout, 'double-rtl');
  assert.equal(fresh.mangaState.readDir, 'rtl');
  assert.equal(fresh.mangaState.coverSingle, true);
  assert.equal(fresh.mangaState.splitWide, false);
  assert.equal(fresh.mangaState.fit, 'height');
  assert.equal(fresh.mangaState.hudPinned, false);
  assert.equal(fresh.getEl('$mrLayoutBtn').textContent, '右开双页');
  assert.deepEqual(Array.from(fresh.computeSpreadIndices(0, 6, fresh.mangaState.layout, fresh.mangaState.coverSingle, new Map())), [0]);
  assert.deepEqual(Array.from(fresh.computeSpreadIndices(1, 6, fresh.mangaState.layout, fresh.mangaState.coverSingle, new Map())), [1, 2]);
  assert.equal(fresh.store.size, 0, '仅打开画册不应提前写入偏好');

  // 2) C02 首次打开或只有部分画册偏好时，漫画设置不参与回退。
  const comicOnly = {
    'personal-library-manga-layout': 'single',
    'personal-library-manga-read-dir': 'ltr',
    'personal-library-manga-cover-single': '0',
    'personal-library-manga-split-wide': '1',
    'personal-library-manga-fit': 'width',
    'personal-library-manga-hud-pinned': '1'
  };
  const independent = await bootReader(comicOnly);
  await independent.openMusicBookletReader('alb-1');
  assert.equal(independent.mangaState.layout, 'double-rtl');
  assert.equal(independent.mangaState.readDir, 'rtl');
  assert.equal(independent.mangaState.coverSingle, true);
  assert.equal(independent.mangaState.splitWide, false);
  assert.equal(independent.mangaState.fit, 'height');
  assert.equal(independent.mangaState.hudPinned, false);
  assert.equal(independent.getEl('$mrLayoutBtn').textContent, '右开双页');
  assert.equal(independent.getEl('$mrHudToggleBtn').textContent, '自动隐栏');
  assert.deepEqual(Object.fromEntries(independent.store), comicOnly);
  const partial = await bootReader({
    ...comicOnly,
    'personal-library-booklet-read-dir': 'ltr',
    'personal-library-booklet-split-wide': 'invalid'
  });
  await partial.openMusicBookletReader('alb-1');
  assert.equal(partial.mangaState.layout, 'double-ltr');
  assert.equal(partial.mangaState.splitWide, false);
  assert.equal(partial.mangaState.fit, 'height');
  assert.equal(partial.mangaState.hudPinned, false);

  // 3) 在画册内切换阅读方向（双页下联动 layout）、封面单页、切单页、宽图拆单页、适应窗口、隐栏 -> 仅写 booklet 键，重开另一张专辑画册完整恢复
  await fresh.openMusicBookletReader('alb-1');
  fresh.getEl('$mrReadDirBtn').click(); // double-rtl -> double-ltr
  assert.equal(fresh.store.get('personal-library-booklet-read-dir'), 'ltr');
  assert.equal(fresh.store.get('personal-library-booklet-layout'), 'double-ltr');
  fresh.getEl('$mrCoverOffsetBtn').click(); // true -> false
  fresh.getEl('$mrFitBtn').click(); // height -> width
  fresh.getEl('$mrHudToggleBtn').click(); // false -> true
  assert.equal(fresh.store.get('personal-library-booklet-cover-single'), '0');
  assert.equal(fresh.store.get('personal-library-booklet-fit'), 'width');
  assert.equal(fresh.store.get('personal-library-booklet-hud-pinned'), '1');

  // 再切到单页并开启宽图拆单页，且验证 manga 键零污染
  fresh.getEl('$mrLayoutBtn').click(); // double-ltr -> single
  fresh.getEl('$mrSplitWideBtn').click(); // false -> true
  assert.equal(fresh.store.get('personal-library-booklet-layout'), 'single');
  assert.equal(fresh.store.get('personal-library-booklet-split-wide'), '1');
  for (const k of fresh.store.keys()) {
    assert.ok(k.startsWith('personal-library-booklet-'), `画册内切换设置不应污染漫画偏好键：${k}`);
  }

  // 重开另一本画册（以及模拟整页刷新重启）：全部 6 项偏好完整还原
  const reloaded = await bootReader(Object.fromEntries(fresh.store.entries()));
  await reloaded.openMusicBookletReader('alb-2');
  assert.equal(reloaded.mangaState.layout, 'single');
  assert.equal(reloaded.mangaState.readDir, 'ltr');
  assert.equal(reloaded.mangaState.coverSingle, false);
  assert.equal(reloaded.mangaState.splitWide, true);
  assert.equal(reloaded.mangaState.fit, 'width');
  assert.equal(reloaded.mangaState.hudPinned, true);
  assert.equal(reloaded.getEl('$mrHudToggleBtn').textContent, '栏常驻');

  // 4) 同会话内从画册切回漫画作品 / 单卷打开：严格还原漫画偏好，绝不串味
  await reloaded.openMangaReaderForWork('manga-1');
  assert.equal(reloaded.mangaState.layout, 'single');
  assert.equal(reloaded.mangaState.readDir, 'rtl');
  assert.equal(reloaded.mangaState.coverSingle, true);
  assert.equal(reloaded.mangaState.splitWide, true);
  assert.equal(reloaded.mangaState.fit, 'height');
  assert.equal(reloaded.mangaState.hudPinned, false);

  await reloaded.openMusicBookletReader('alb-1');
  assert.equal(reloaded.mangaState.readDir, 'ltr');
  assert.equal(reloaded.mangaState.fit, 'width');
  await reloaded.openMangaReaderForVolume({ itemId: 'vol-1', path: 'X:\\Manga\\SingleVol.zip', name: 'SingleVol.zip' });
  assert.equal(reloaded.mangaState.readDir, 'rtl');
  assert.equal(reloaded.mangaState.fit, 'height');
  assert.equal(reloaded.mangaState.coverSingle, true);
  assert.equal(reloaded.mangaState.hudPinned, false);

  // 5) 漫画内操作仅写 personal-library-manga-*，不覆盖画册偏好
  reloaded.getEl('$mrLayoutBtn').click(); // single -> double-rtl
  assert.equal(reloaded.store.get('personal-library-manga-layout'), 'double-rtl');
  assert.equal(reloaded.store.get('personal-library-booklet-layout'), 'single');

  // 6) 异常/脏 localStorage 值安全回退到画册默认 double
  const corrupt = await bootReader({
    'personal-library-booklet-layout': 'bogus-value',
    'personal-library-booklet-read-dir': 'weird'
  });
  await corrupt.openMusicBookletReader('alb-1');
  assert.equal(corrupt.mangaState.layout, 'double-rtl');
  assert.equal(corrupt.mangaState.readDir, 'rtl');
});

test('NEW-08(music) & NEW-39: 音乐坏索引/旧 schema 全盘在线自动自愈、断盘护原件与小写盘符源根解析', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-music-new08-39-'));
  try {
    const fakeDrive = path.join(tmpBase, 'driveF');
    const portalRoot = path.join(tmpBase, 'portal');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    const albumDir = path.join(fakeDrive, '3.音乐', '1.日音', 'Test Album');
    fs.mkdirSync(albumDir, { recursive: true });
    const flacBuf = buildSyntheticFlac({
      sampleRate: 96000,
      bitDepth: 24,
      tags: { TITLE: 'Healing Track', ARTIST: 'Test Artist', ALBUM: 'Test Album', TRACKNUMBER: '1' }
    });
    fs.writeFileSync(path.join(albumDir, '01. Healing Track.flac'), flacBuf);

    // NEW-39: drives 注册大写 id='F' + 自定义 diskUid，source 故意写小写 drive='f'
    const cfg = {
      libraryId: 'lib-music-new08-39',
      drives: [{ id: 'F', diskUid: 'uid-music-custom-f', root: fakeDrive, label: 'F盘', role: 'primary' }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [] },
      categories: [{
        id: 'music',
        title: '音乐',
        sources: [{ drive: 'f', path: '3.音乐', strategy: 'music' }]
      }]
    };
    const mountsOnline = new Map([['uid-music-custom-f', fakeDrive]]);
    const mountsOffline = new Map();
    const idxFile = path.join(portalRoot, 'data', 'music-index.json');

    // 1) 截断坏 JSON：全盘在线（forceReprobe=false/true）均自愈覆写并正确映射自定义 diskUid
    const brokenJson = '{"schemaVersion":"broken';
    for (const forceReprobe of [false, true]) {
      fs.writeFileSync(idxFile, brokenJson, 'utf8');
      const healed = await scanMusicIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe, writeToDisk: true });
      assert.equal(healed.schemaVersion, MUSIC_INDEX_SCHEMA);
      assert.equal(healed.tracks.length, 1);
      assert.equal(healed.tracks[0].diskUid, 'uid-music-custom-f');
      assert.equal(JSON.parse(fs.readFileSync(idxFile, 'utf8')).tracks.length, 1);
    }

    // 2) 旧 schema 版本：全盘在线自愈覆写
    fs.writeFileSync(idxFile, JSON.stringify({ schemaVersion: '0.9-legacy', tracks: [] }), 'utf8');
    const legacyHealed = await scanMusicIndex({ config: cfg, portalRoot, mounts: mountsOnline, forceReprobe: true, writeToDisk: true });
    assert.equal(legacyHealed.tracks.length, 1);

    // 3) 断盘（scan.partial === true）遇损坏索引必须抛错并保留损坏原件
    fs.writeFileSync(idxFile, brokenJson, 'utf8');
    await assert.rejects(() => scanMusicIndex({ config: cfg, portalRoot, mounts: mountsOffline, writeToDisk: true }));
    assert.equal(fs.readFileSync(idxFile, 'utf8'), brokenJson, '断盘时不得覆盖损坏的 music-index.json 原件');
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }
});
