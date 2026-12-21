import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkWorkbenchCoverage,
  currentWorkbenchIndex,
  finishRefresh,
  listCoreRuntimeFiles,
  newRefreshStages,
  tieLibrary,
  workbenchStage
} from './guard.mjs';
import { openLibraryDb } from './db.mjs';
import { getOrCreateLocalToken } from './lib-utils.mjs';
import { createServer } from './server.mjs';
import {
  WORKBENCH_INDEX_SPECS,
  deployCodeToLocalHome,
  syncAndDeploy,
  syncVideoCoversBidirectional,
  syncVideoMetadataBidirectional,
  syncWorkbenchIndexesBidirectional
} from './sync-home.mjs';
import { refreshWorkbenches } from './maintenance.mjs';
import { runBuild } from './build-portal.mjs';
import { runScan } from './scan.mjs';
import {
  VIDEOS_INDEX_SCHEMA,
  VIDEO_METADATA_SCHEMA,
  MAX_VIDEO_AVATAR_UPLOAD_BYTES,
  classifyVideoSection,
  isPosterSection,
  getSectionAspect,
  makeVideoWorkId,
  makeVideoEpisodeId,
  isVideoWorkKey,
  extractBilibiliIds,
  cleanVideoDisplayTitle,
  parseVideoFolderMeta,
  parseVideoGroupHierarchy,
  normalizeVideoGenres,
  parseNfoXml,
  detectVideoCoverFormat,
  getVideoConfig,
  folderMatchesVideoAuxNames,
  isVideoAuxRelPath,
  resolveVideoMetaStoragePaths,
  readVideoMetadataStore,
  writeVideoMetadataEntry,
  chooseVideoMetadataEntry,
  syncVideoMetadataFiles,
  recoverVideoMetadata,
  saveVideoCoverToCache,
  resolveSafeVideoCoverFile,
  saveVideoAvatarFile,
  resolveSafeVideoAvatarFile,
  mergeVideoExternalMetadata,
  mergeVideoMetadataIntoWork,
  scanVideosIndex,
  buildVideosLookup,
  inspectVideoWorkDetail,
  getVideoWorkDetail,
  probeVideoMediaInfo,
  buildMediaBadges,
  detectSubtitleTags,
  detectEpisodeEditionTags,
  computeRelatedVideoWorks,
  formatCoverSourceLabel,
  checkVideoIndexCoverage,
  resolveVideoWorkDiskPath,
  isRelPathWithinWork,
  resolveFfmpegExe,
  extractVideoFrameCover,
  extractVideoMarkView,
  isEffectiveVideoMark
} from './videos.mjs';

function makeTempDir(prefix = 'lib-videos-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileDeep(filePath, content = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

// 构造最小合法 JPEG / PNG / WebP 二进制 Buffer（带真实魔数与宽高头信息，供魔数与尺寸单测使用）
function makeFakeJpegBuffer(width = 600, height = 900) {
  // SOI + APP0 + SOF0(width, height) + SOS + payload + EOI（> 64 字节）
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01
  ]);
  const body = Buffer.alloc(96, 0x42);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    sof0,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    body,
    Buffer.from([0xff, 0xd9])
  ]);
}

function makeFakePngBuffer(width = 320, height = 180) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunkLen = Buffer.from([0x00, 0x00, 0x00, 0x0d]);
  const chunkType = Buffer.from('IHDR', 'ascii');
  const crcAndPad = Buffer.alloc(80, 0x11);
  return Buffer.concat([header, chunkLen, chunkType, ihdr, crcAndPad]);
}

function makeFakeWebpBuffer() {
  const buf = Buffer.alloc(96, 0x22);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(88, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  return buf;
}

function buildTestConfig({ primaryUid = 'disk-primary', overflowUid = 'disk-overflow' } = {}) {
  return {
    version: '3.1.0',
    libraryId: 'test-lib-video-001',
    privacy: {
      skipHidden: true,
      skipSystem: true,
      excludeNames: ['$RECYCLE.BIN', 'System Volume Information', 'PrivateDiary'],
      excludeNamePatterns: ['绝密备忘'],
      excludeRelativePaths: [],
      ignorePlaceholderNames: ['内容已移至副盘.txt']
    },
    matureVault: {
      enabled: true,
      categoryId: 'mature-vault',
      folderNames: ['成人视频', 'PrivateCollection'],
      sources: [
        { drive: 'A', diskUid: primaryUid, path: '99.限制级私密库' }
      ]
    },
    drives: [
      { id: 'A', diskUid: primaryUid, root: 'A:\\', role: 'primary', label: '主盘' },
      { id: 'B', diskUid: overflowUid, root: 'B:\\', role: 'media-overflow', label: '影视副盘' }
    ],
    categories: [
      {
        id: 'video',
        order: 2,
        title: '影视',
        sources: [
          {
            drive: 'A',
            diskUid: primaryUid,
            path: '2.影视',
            strategy: 'tree',
            minShelfDepth: 1,
            skipRootFiles: true,
            expandChildrenOf: ['收藏的视频（大多是B站扒下来的）', '演唱会、live等', '技术知识类视频'],
            expandSubtreeOf: ['收藏的视频（大多是B站扒下来的）'],
            pinnedPatternsByFolder: { 动漫: '^1\\.【' }
          },
          {
            drive: 'B',
            diskUid: overflowUid,
            path: '',
            strategy: 'tree',
            minShelfDepth: 1,
            skipRootFiles: true,
            expandChildrenOf: ['收藏的视频（大多是B站扒下来的）', '演唱会、live等', '技术知识类视频'],
            expandSubtreeOf: ['收藏的视频（大多是B站扒下来的）']
          }
        ]
      }
    ]
  };
}

// ============================================================================
// 1. 6 大子分区识别与双画幅归类
// ============================================================================

test('6 大子分区识别与 poster/landscape 双画幅分类', () => {
  assert.equal(classifyVideoSection('1.电影'), 'movie');
  assert.equal(classifyVideoSection('Movies'), 'movie');
  assert.equal(classifyVideoSection('2.电视剧'), 'series');
  assert.equal(classifyVideoSection('TV Series'), 'series');
  assert.equal(classifyVideoSection('3.动漫'), 'anime');
  assert.equal(classifyVideoSection('Anime'), 'anime');
  assert.equal(classifyVideoSection('4.收藏的视频（大多是B站扒下来的）'), 'collection');
  assert.equal(classifyVideoSection('5.演唱会、live等'), 'live');
  assert.equal(classifyVideoSection('6.技术知识类视频'), 'tech');
  assert.equal(classifyVideoSection('其他未分类目录'), 'other');

  for (const sec of ['movie', 'series', 'anime']) {
    assert.equal(isPosterSection(sec), true);
    assert.equal(getSectionAspect(sec), 'poster');
  }
  for (const sec of ['collection', 'live', 'tech', 'other']) {
    assert.equal(isPosterSection(sec), false);
    assert.equal(getSectionAspect(sec), 'landscape');
  }
});

// ============================================================================
// 2. B 站 BV/cid 提取、分组层级与标题清洗
// ============================================================================

test('精准提取 B 站大小写敏感 BV 号、cid 与多级 UP 主合集路径', () => {
  const b1 = extractBilibiliIds('01.【演示节目01】标题示例.BV17s411D7CL.3502884.mp4');
  assert.equal(b1.bvId, 'BV17s411D7CL');
  assert.equal(b1.cid, '3502884');
  assert.equal(b1.avId, '');

  // 小写前缀 bv 规范成 BV，后 10 位保持原始大小写
  const b2 = extractBilibiliIds('演示视频.bv1FCVAzZEcE.29790373093.mkv');
  assert.equal(b2.bvId, 'BV1FCVAzZEcE');
  assert.equal(b2.cid, '29790373093');

  // 无 BV 号但末尾含长数字 cid
  const b3 = extractBilibiliIds('【4K】纯音乐欣赏.30174546610.mp4');
  assert.equal(b3.bvId, '');
  assert.equal(b3.cid, '30174546610');

  assert.equal(
    cleanVideoDisplayTitle('01.【演示节目01】标题示例.BV17s411D7CL.3502884.mp4', { isFile: true }),
    '01.【演示节目01】标题示例'
  );

  const fm = parseVideoFolderMeta('示例科幻番 (2021) - 「BDrip 1080p」');
  assert.equal(fm.cleanTitle, '示例科幻番');
  assert.equal(fm.year, 2021);
  assert.equal(fm.editionNote, 'BDrip 1080p');

  const grp = parseVideoGroupHierarchy('collection', [
    '4.收藏的视频（大多是B站扒下来的）',
    'B站 - up主合集',
    '示例工作室',
    '示例周报',
    'SE01'
  ]);
  assert.equal(grp.collectionSource, 'B站 - up主合集');
  assert.equal(grp.uploader, '示例工作室');
  assert.equal(grp.seriesGroup, '示例周报');
  assert.equal(grp.groupPath, 'B站 - up主合集 / 示例工作室 / 示例周报 / SE01');
});

// ============================================================================
// 3. .nfo 轻量安全 XML 解析（含防 XXE 与防 ReDoS）
// ============================================================================

test('.nfo 安全解析：支持 Kodi/TMM/Emby 字段、CDATA、实体转义并免疫 XXE 与 ReDoS', () => {
  const sampleXml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE movie [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
  <!ENTITY boom "SHOULD_NOT_EXPAND">
]>
<!-- created by media manager -->
<movie>
  <title>星际旅人 &amp; 远方</title>
  <originaltitle>Interstellar &quot;Demo&quot;</originaltitle>
  <year>2014</year>
  <ratings>
    <rating default="false" max="10" name="tmdb"><value>8.2</value></rating>
    <rating default="true" max="10" name="imdb"><value>8.76</value></rating>
  </ratings>
  <runtime>169</runtime>
  <plot><![CDATA[穿越虫洞寻找人类新家园。\n&xxe; 与 &boom; 绝不展开。]]></plot>
  <genre>科幻</genre>
  <genre>冒险</genre>
  <genre>科幻</genre>
  <director>导演甲</director>
  <actor><name>演员一</name></actor>
  <actor><name>演员二</name></actor>
  <uniqueid type="tmdb">157336</uniqueid>
  <uniqueid type="imdb">tt0816692</uniqueid>
</movie>`;

  const parsed = parseNfoXml(sampleXml);
  assert.equal(parsed.rootType, 'movie');
  assert.equal(parsed.title, '星际旅人 & 远方');
  assert.equal(parsed.originalTitle, 'Interstellar "Demo"');
  assert.equal(parsed.year, 2014);
  assert.equal(parsed.rating, 8.8);
  assert.equal(parsed.runtimeMinutes, 169);
  assert.deepEqual(parsed.genres, ['科幻', '冒险']);
  assert.deepEqual(parsed.directors, ['导演甲']);
  assert.deepEqual(parsed.actors, ['演员一', '演员二']);
  assert.equal(parsed.externalIds.tmdb, '157336');
  assert.equal(parsed.externalIds.imdb, 'tt0816692');
  assert.ok(parsed.description.includes('穿越虫洞寻找人类新家园'));
  assert.ok(!parsed.description.includes('SHOULD_NOT_EXPAND'));

  // 防 ReDoS：构造大体积畸形未闭合注释与重复标签，验证线性耗时
  const evilXml = `<movie><title>正常标题</title><!-- ${'a'.repeat(40000)} ${'<plot>'.repeat(5000)}</movie>`;
  const t0 = Date.now();
  const resEvil = parseNfoXml(evilXml);
  assert.equal(resEvil.title, '正常标题');
  assert.ok(Date.now() - t0 < 200, '畸形超大 XML 解析耗时超出线性预期');
});

// ============================================================================
// 4. 跨盘完整扫描 + 动漫正片/特典/BDMV/字幕配对 + 离线盘快照保留 + 隐私零泄露
// ============================================================================

test('跨双盘扫描：6 分区识别、动漫正片/特典/BDMV/伴随配对、同名消歧、离线快照保留与隐私私密区零泄露', async () => {
  const rootTmp = makeTempDir('lib-videos-scan-');
  const portalRoot = path.join(rootTmp, 'portal');
  const diskA = path.join(rootTmp, 'diskA');
  const diskB = path.join(rootTmp, 'diskB');
  fs.mkdirSync(portalRoot, { recursive: true });
  fs.mkdirSync(diskA, { recursive: true });
  fs.mkdirSync(diskB, { recursive: true });

  const cfg = buildTestConfig();
  const posterJpg = makeFakeJpegBuffer(600, 900);

  // --- 盘 B：电影、电视剧、动漫、演出、技术 ---
  // 1.电影：带本地 -poster.jpg 与 .nfo + Extras 子目录
  writeFileDeep(path.join(diskB, '1.电影', '示例电影 (2015)', '示例电影 (2015)-poster.jpg'), posterJpg);
  writeFileDeep(path.join(diskB, '1.电影', '示例电影 (2015)', '示例电影 (2015).nfo'),
    '<movie><title>示例电影中文名</title><originaltitle>Demo Movie</originaltitle><year>2015</year><plot>精彩剧情简介</plot><genre>剧情</genre><rating>8.5</rating></movie>'
  );
  writeFileDeep(path.join(diskB, '1.电影', '示例电影 (2015)', 'Demo.Movie.2015.mkv'), 'video-main');
  writeFileDeep(path.join(diskB, '1.电影', '示例电影 (2015)', 'Demo.Movie.2015.chs.ass'), 'subtitle');
  writeFileDeep(path.join(diskB, '1.电影', '示例电影 (2015)', 'Movie Extras Pack', 'MakingOf.mkv'), 'extra');

  // 2.电视剧：含 Season 1 / Season 2 + tvshow.nfo + poster.jpg
  writeFileDeep(path.join(diskB, '2.电视剧', '示例剧集 (2006)', 'poster.jpg'), posterJpg);
  writeFileDeep(path.join(diskB, '2.电视剧', '示例剧集 (2006)', 'tvshow.nfo'),
    '<tvshow><title>示例剧集</title><year>2006</year><plot>经典多季剧集</plot></tvshow>'
  );
  writeFileDeep(path.join(diskB, '2.电视剧', '示例剧集 (2006)', 'Season 1', 'S01E01.mp4'), 'ep1');
  writeFileDeep(path.join(diskB, '2.电视剧', '示例剧集 (2006)', 'Season 1', 'S01E02.mp4'), 'ep2');
  writeFileDeep(path.join(diskB, '2.电视剧', '示例剧集 (2006)', 'Season 2', 'S02E01.mp4'), 'ep3');

  // 5.演唱会、live等：1 个单文件 MV + 1 个 ISO 光盘 + 1 个演唱会目录
  writeFileDeep(path.join(diskB, '5.演唱会、live等', '歌曲MV相关', 'OpeningMV.mp4'), 'mv');
  writeFileDeep(path.join(diskB, '5.演唱会、live等', '歌曲MV相关', 'LiveDisc.iso'), 'iso');
  writeFileDeep(path.join(diskB, '5.演唱会、live等', '演唱会', 'Live 2021', 'MainLive.mkv'), 'live-main');
  writeFileDeep(path.join(diskB, '5.演唱会、live等', '演唱会', 'Live 2021', 'SPs', 'Making.mkv'), 'live-sp');

  // 6.技术知识类视频：1 个纯说明 txt + 1 个多集教程文件夹
  writeFileDeep(path.join(diskB, '6.技术知识类视频', '0.阅读说明', '阅读说明.txt'), 'readme');
  writeFileDeep(path.join(diskB, '6.技术知识类视频', '1.视频教程', '1.基础篇', '01.入门.mp4'), 'tut1');
  writeFileDeep(path.join(diskB, '6.技术知识类视频', '1.视频教程', '1.基础篇', '02.进阶.mp4'), 'tut2');

  // 盘 B 根目录隐私文件（必须被过滤，绝不泄露）
  writeFileDeep(path.join(diskB, '我的绝密备忘.txt'), 'secret');
  writeFileDeep(path.join(diskB, '1.电影', 'PrivateDiary', 'secret.mp4'), 'secret-video');
  writeFileDeep(path.join(diskB, '3.动漫', '成人视频', 'nsfw.mp4'), 'mature-video');

  // --- 盘 A：动漫（含正片/自然序/SPs/CDs/Scans/Fonts/BDMV/单集nfo）+ B站收藏 + 占位目录 ---
  // 占位目录（仅有 ignorePlaceholderNames，不得变成脏条目）
  writeFileDeep(path.join(diskA, '2.影视', '1.电影', '内容已移至副盘.txt'), 'moved');

  // 3.动漫：置顶说明夹 + 复杂动漫作品
  writeFileDeep(path.join(diskA, '2.影视', '3.动漫', '1.【观看说明】', '说明.txt'), 'info');
  const animeDir = path.join(diskA, '2.影视', '3.动漫', '测试番剧 (2022) - 「原盘」');
  // 正片乱序创建，验证自然序排序 01 -> 02 -> 10
  writeFileDeep(path.join(animeDir, 'Vol.1', 'EP10.mkv'), 'ep10');
  writeFileDeep(path.join(animeDir, 'Vol.1', 'EP02.mkv'), 'ep02');
  writeFileDeep(path.join(animeDir, 'Vol.1', 'EP01.mkv'), 'ep01');
  writeFileDeep(path.join(animeDir, 'Vol.1', 'EP01.chs.ass'), 'sub-chs');
  writeFileDeep(path.join(animeDir, 'Vol.1', 'EP01.xml'), '<i/>');
  // 子目录单集空 .nfo：绝不能污染整部动漫标题！
  writeFileDeep(path.join(animeDir, 'Vol.1', 'DemoAnime [01].nfo'), '<movie><title>WRONG_EPISODE_TITLE</title></movie>');
  // 特典与非视频素材
  writeFileDeep(path.join(animeDir, 'SPs', 'NCOP01.mkv'), 'ncop');
  writeFileDeep(path.join(animeDir, 'CDs', 'OST.flac'), 'audio');
  writeFileDeep(path.join(animeDir, 'Scans', 'Booklet01.jpg'), posterJpg);
  writeFileDeep(path.join(animeDir, 'Fonts', 'font.ttf'), 'ttf');
  // BDMV 蓝光原盘（多个 m2ts，必须合并为 1 条原盘条目）
  writeFileDeep(path.join(animeDir, 'Disc1', 'BDMV', 'STREAM', '00001.m2ts'), 'small');
  writeFileDeep(path.join(animeDir, 'Disc1', 'BDMV', 'STREAM', '00002.m2ts'), 'largest-bdmv-stream-payload');

  // 4.收藏的视频：多级 UP 主合集 + 同名双 BV 消歧 + 伴随 xml/txt + 独立说明 md
  const colUpDir = path.join(diskA, '2.影视', '4.收藏的视频（大多是B站扒下来的）', 'B站 - up主合集', '测试UP', '系列A');
  writeFileDeep(path.join(colUpDir, '01.第一期测试.BV17s411D7CL.3502884.mp4'), 'v1');
  writeFileDeep(path.join(colUpDir, '01.第一期测试.BV17s411D7CL.3502884.xml'), '<i/>');
  writeFileDeep(path.join(colUpDir, '01.第一期测试.BV17s411D7CL.3502884.txt'), 'note-for-v1');
  writeFileDeep(path.join(colUpDir, '00_合集总览.md'), '# summary');
  // 同名但不同 BV 号的两个文件 -> 触发 workKey 消歧
  const favDir = path.join(diskA, '2.影视', '4.收藏的视频（大多是B站扒下来的）', 'B站 - 我的收藏夹');
  writeFileDeep(path.join(favDir, '同名视频.BV1aa411A1AA.1000001.mp4'), 'dup1');
  writeFileDeep(path.join(favDir, '同名视频.BV1bb411B2BB.1000002.mp4'), 'dup2');

  const bothMounts = new Map([
    ['disk-primary', diskA],
    ['disk-overflow', diskB]
  ]);

  try {
    // --- 首次双盘在线扫描 ---
    const idx1 = await scanVideosIndex({
      config: cfg,
      portalRoot,
      mounts: bothMounts,
      writeToDisk: true,
      skipHiddenCheck: true
    });

    assert.equal(idx1.schemaVersion, VIDEOS_INDEX_SCHEMA);
    assert.equal(checkVideoIndexCoverage(idx1, cfg), 'complete');

    // 验证隐私与分级私密区零泄露
    assert.equal(idx1.works.some((w) => w.relPath.includes('PrivateDiary') || w.relPath.includes('绝密备忘') || w.relPath.includes('成人视频')), false);

    // 验证 6 大分区计数精确
    assert.equal(idx1.stats.sectionCounts.movie, 1);
    assert.equal(idx1.stats.sectionCounts.series, 1);
    assert.equal(idx1.stats.sectionCounts.anime, 2); // 1 置顶说明 + 1 测试番剧
    assert.equal(idx1.stats.sectionCounts.collection, 4); // 1 up主视频 + 1 md说明 + 2 同名双BV
    assert.equal(idx1.stats.sectionCounts.live, 3); // mv + iso + 演唱会目录
    assert.equal(idx1.stats.sectionCounts.tech, 2); // txt + 教程目录
    assert.equal(idx1.stats.withBvCount, 3);
    assert.equal(idx1.stats.withCoverCount, 2); // movie + series 本地 poster.jpg 已自动导入缓存

    // 验证电影 .nfo 与本地海报自动入缓存
    const movieWork = idx1.works.find((w) => w.section === 'movie');
    assert.equal(movieWork.title, '示例电影中文名');
    assert.equal(movieWork.originalTitle, 'Demo Movie');
    assert.equal(movieWork.year, 2015);
    assert.equal(movieWork.aspect, 'poster');
    assert.equal(movieWork.coverSource, 'local-poster');
    assert.ok(movieWork.coverHash);
    assert.equal(movieWork.episodeCount, 1);
    assert.equal(movieWork.extraCount, 1);
    assert.ok(resolveSafeVideoCoverFile(portalRoot, movieWork.coverHash, movieWork.coverExt, cfg));

    // 验证动漫：置顶优先、单集 nfo 不覆写标题、正片/特典/BDMV/自然序/伴随精准
    const animeWorks = idx1.works.filter((w) => w.section === 'anime');
    assert.equal(animeWorks[0].pinned, true);
    const mainAnime = animeWorks[1];
    assert.equal(mainAnime.title, '测试番剧 (2022) - 「原盘」');
    assert.equal(mainAnime.hasNfo, false);
    assert.equal(mainAnime.hasBdmv, true);
    assert.equal(mainAnime.episodeCount, 4); // EP01, EP02, EP10 + 1 BDMV
    assert.equal(mainAnime.extraCount, 1); // SPs/NCOP01
    assert.ok(mainAnime.primaryVideoRelPath.endsWith('EP01.mkv'), '主视频应为正片第 1 集而非 SPs');

    const animeDetail = await inspectVideoWorkDetail(mainAnime, { config: cfg, mounts: bothMounts, skipHiddenCheck: true });
    assert.equal(animeDetail.offline, false);
    const regularEps = animeDetail.mainEpisodes.filter((e) => !e.isBdmv);
    assert.deepEqual(
      regularEps.map((e) => e.rawName),
      ['EP01.mkv', 'EP02.mkv', 'EP10.mkv']
    );
    assert.equal(regularEps[0].subtitles.length, 1);
    assert.equal(regularEps[0].subtitles[0].lang, 'chs');
    assert.equal(regularEps[0].danmaku.length, 1);
    assert.equal(animeDetail.extras.length, 1);
    assert.equal(animeDetail.bdmvEntries.length, 1);
    assert.ok(animeDetail.bdmvEntries[0].relPath.endsWith('00002.m2ts'), 'BDMV 应选体积最大的主 m2ts 流');

    // 验证 B 站收藏视频：伴随归并、分组路径、同名双 BV workKey 消歧
    const colWorks = idx1.works.filter((w) => w.section === 'collection');
    const upVid = colWorks.find((w) => w.bvId === 'BV17s411D7CL');
    assert.equal(upVid.uploader, '测试UP');
    assert.equal(upVid.seriesGroup, '系列A');
    assert.equal(upVid.hasDanmaku, true);
    assert.deepEqual(upVid.companions.sort(), ['弹幕', '考据']);
    assert.equal(upVid.browserPlayable, true);
    const upVidDetail = await inspectVideoWorkDetail(upVid, { config: cfg, mounts: bothMounts, skipHiddenCheck: true });
    assert.equal(upVidDetail.offline, false);
    assert.equal(upVidDetail.mainEpisodes.length, 1);
    assert.equal(upVidDetail.mainEpisodes[0].danmaku.length, 1);
    assert.equal(upVidDetail.companionNotes.length, 1);

    const dupVideos = colWorks.filter((w) => w.cleanTitle === '同名视频');
    assert.equal(dupVideos.length, 2);
    assert.notEqual(dupVideos[0].workKey, dupVideos[1].workKey);
    assert.ok(dupVideos[0].workKey.includes('#'));
    assert.ok(dupVideos[1].workKey.includes('#'));

    // --- 模拟盘 B（电影/剧集/live/tech）离线拔盘 ---
    const onlyAMounts = new Map([['disk-primary', diskA]]);
    const idxOffline = await scanVideosIndex({
      config: cfg,
      portalRoot,
      mounts: onlyAMounts,
      writeToDisk: true,
      skipHiddenCheck: true
    });

    assert.equal(checkVideoIndexCoverage(idxOffline, cfg), 'partial');
    assert.equal(idxOffline.stats.totalWorks, idx1.stats.totalWorks, '拔掉副盘绝不能清空离线盘条目');
    const offlineMovie = idxOffline.works.find((w) => w.id === movieWork.id);
    assert.equal(offlineMovie.offline, true);
    assert.equal(offlineMovie.hasCover, true);
    assert.equal(offlineMovie.coverHash, movieWork.coverHash, '离线后外挂缓存封面哈希完整保留');
    assert.equal(offlineMovie.description, '精彩剧情简介');

    const offlineDetail = await inspectVideoWorkDetail(offlineMovie, { config: cfg, mounts: onlyAMounts, skipHiddenCheck: true });
    assert.equal(offlineDetail.offline, true);
    assert.equal(offlineDetail.totalEpisodes, 1);

    // 验证 buildVideosLookup 双向映射完整
    const lookup = buildVideosLookup(idxOffline);
    assert.equal(lookup.workById.get(movieWork.id)?.workKey, movieWork.workKey);
    assert.equal(lookup.workByKey.get(movieWork.workKey)?.id, movieWork.id);
    assert.equal(lookup.workByLibraryItemId.get(movieWork.libraryItemId)?.id, movieWork.id);
    assert.equal(lookup.visibleWorkKeys.has(movieWork.workKey), true);

    // 离线状态下目录配置变更（policy/scope 变化）：拒绝复用不匹配旧快照
    const changedCfg = structuredClone(cfg);
    changedCfg.categories[0].sources[1].skipRootFiles = false;
    await assert.rejects(
      () => scanVideosIndex({ config: changedCfg, portalRoot, mounts: onlyAMounts, writeToDisk: true, skipHiddenCheck: true }),
      /规则已变化/
    );

    // 离线状态下旧索引 JSON 损坏：必须抛出错误保护原件，绝不清空
    fs.writeFileSync(path.join(portalRoot, 'data', 'videos-index.json'), '{CORRUPTED_JSON', 'utf8');
    await assert.rejects(
      () => scanVideosIndex({ config: cfg, portalRoot, mounts: onlyAMounts, writeToDisk: true, skipHiddenCheck: true }),
      SyntaxError
    );
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. 外挂元数据优先级、manualLocked 锁定、LWW 交换律、双端同步与备份恢复
// ============================================================================

test('外挂元数据优先级、manualLocked 防刮削覆盖、LWW 交换律与 .bak 恢复', () => {
  const rootTmp = makeTempDir('lib-videos-meta-');
  const portalA = path.join(rootTmp, 'portalA');
  const portalB = path.join(rootTmp, 'portalB');
  fs.mkdirSync(portalA, { recursive: true });
  fs.mkdirSync(portalB, { recursive: true });

  const workKey = 'work:video:电影:测试影片 (2020)';
  const jpegA = makeFakeJpegBuffer(600, 900);
  const pngB = makeFakePngBuffer(1280, 720);

  try {
    // 1. 封面缓存保存与去重
    const savedA1 = saveVideoCoverToCache(portalA, jpegA);
    const savedA2 = saveVideoCoverToCache(portalA, jpegA);
    assert.equal(savedA1.hash, savedA2.hash);
    assert.equal(savedA1.ext, '.jpg');
    assert.equal(savedA1.width, 600);
    assert.equal(savedA1.height, 900);

    const savedB = saveVideoCoverToCache(portalA, pngB);
    assert.equal(savedB.ext, '.png');
    assert.equal(savedB.width, 1280);

    // 2. 封面与元数据优先级：盘内海报 -> 外挂刮削 -> manualLocked 手动锁定
    const baseWork = {
      id: makeVideoWorkId('disk-1', '1.电影/测试影片 (2020)'),
      workKey,
      title: '测试影片',
      hasNfo: true,
      description: '盘内 NFO 简介',
      genres: ['剧情'],
      hasCover: true,
      coverHash: 'aaaaaaaaaaaaaaaaaaaa',
      coverExt: '.jpg',
      coverSource: 'local-poster',
      manualLocked: false
    };

    const scrapedSnap = readVideoMetadataStore(portalA);
    const scrapedEntry = writeVideoMetadataEntry(portalA, workKey, {
      coverHash: savedA1.hash,
      coverExt: savedA1.ext,
      coverSource: 'tmdb',
      description: 'TMDB 简介',
      genres: ['科幻']
    }, { scrapedFrom: scrapedSnap });
    assert.ok(scrapedEntry);
    assert.equal(scrapedEntry.scrapedAfterReset, 0);

    const mergedScraped = mergeVideoExternalMetadata(baseWork, scrapedEntry);
    assert.equal(mergedScraped.coverHash, savedA1.hash, '外挂缓存封应优先于盘内本地海报');
    assert.equal(mergedScraped.coverSource, 'tmdb');
    assert.equal(mergedScraped.description, '盘内 NFO 简介', '非锁定时保留已有 NFO 简介');
    assert.deepEqual(mergedScraped.genres, ['科幻', '剧情']);

    // 3. 手动锁定封面与修改简介后，自动刮削绝不能覆盖
    const lockedEntry = writeVideoMetadataEntry(portalA, workKey, {
      title: '用户自定义译名',
      description: '用户手写简介',
      coverHash: savedB.hash,
      coverExt: savedB.ext,
      coverSource: 'manual',
      manualLocked: true
    });
    assert.equal(lockedEntry.manualLocked, true);
    assert.equal(lockedEntry.scrapedAfterReset, undefined);

    const mergedLocked = mergeVideoExternalMetadata(mergedScraped, lockedEntry);
    assert.equal(mergedLocked.title, '用户自定义译名');
    assert.equal(mergedLocked.description, '用户手写简介');
    assert.equal(mergedLocked.coverHash, savedB.hash);
    assert.equal(mergedLocked.manualLocked, true);

    const snapAfterLock = readVideoMetadataStore(portalA);
    const blockedScrape = writeVideoMetadataEntry(portalA, workKey, {
      coverHash: savedA1.hash,
      coverExt: '.jpg',
      coverSource: 'tmdb'
    }, { scrapedFrom: snapAfterLock });
    assert.equal(blockedScrape, null, '已 manualLocked 的条目必须拒绝自动刮削覆写');

    // 4. LWW 交换律与异机旧刮削防护验证
    const manualRec = { coverHash: savedB.hash, manualLocked: true, updatedAtMs: 5000 };
    const laterStaleScrape = { coverHash: savedA1.hash, scrapedAfterReset: 1000, updatedAtMs: 9000 };
    assert.deepEqual(chooseVideoMetadataEntry(manualRec, laterStaleScrape), manualRec);
    assert.deepEqual(chooseVideoMetadataEntry(laterStaleScrape, manualRec), manualRec);

    // 5. 双端合并 syncVideoMetadataFiles
    writeVideoMetadataEntry(portalB, 'work:video:动漫:另一部番', {
      title: '另一部番',
      coverHash: savedA1.hash,
      coverExt: '.jpg',
      coverSource: 'bangumi'
    });
    const fileA = resolveVideoMetaStoragePaths(portalA).metadataFile;
    const fileB = resolveVideoMetaStoragePaths(portalB).metadataFile;
    const syncRes = syncVideoMetadataFiles(fileA, fileB);
    assert.equal(syncRes.merged, 2);
    assert.equal(syncRes.wroteA, true);
    assert.equal(syncRes.wroteB, true);
    assert.equal(readVideoMetadataStore(portalB).entries[workKey].title, '用户自定义译名');

    // 6. 主文件损坏后通过 .bak 恢复
    fs.writeFileSync(fileA, '{BROKEN_JSON', 'utf8');
    assert.throws(() => readVideoMetadataStore(portalA), /无法解析/);
    const rec = recoverVideoMetadata(portalA, null, { restore: true });
    assert.equal(rec.state, 'invalid');
    assert.equal(rec.restored, true);
    assert.ok(readVideoMetadataStore(portalA).entries[workKey]);

    // 7. 便携外置路径安全校验（拒绝越界与非移动盘外置）
    const pUnsafe = resolveVideoMetaStoragePaths(portalA, { video: { metadataRelDir: '../outside' } });
    assert.equal(pUnsafe.external, false);
    const pNoDiskId = resolveVideoMetaStoragePaths(portalA, { video: { metadataRelDir: '2.影视/meta' } });
    assert.equal(pNoDiskId.external, false);
    writeFileDeep(path.join(rootTmp, '.library-disk.json'), JSON.stringify({ diskUid: 'disk-1' }));
    const pWithDiskId = resolveVideoMetaStoragePaths(portalA, { video: { metadataRelDir: '2.影视/meta' } });
    assert.equal(pWithDiskId.external, true);
    assert.ok(pWithDiskId.coversDir.endsWith(path.join('2.影视', 'meta', 'video-covers')));
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. 路径遍历与魔数安全拦截测试
// ============================================================================

test('魔数校验与路径遍历安全拦截', () => {
  const rootTmp = makeTempDir('lib-videos-sec-');
  const portalRoot = path.join(rootTmp, 'portal');
  const diskA = path.join(rootTmp, 'diskA');
  fs.mkdirSync(portalRoot, { recursive: true });
  fs.mkdirSync(diskA, { recursive: true });

  try {
    // 魔数拒绝 SVG/HTML 伪装图与过小数据
    assert.equal(detectVideoCoverFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(detectVideoCoverFormat(Buffer.from('<html><script>alert(1)</script></html>')), null);
    assert.equal(detectVideoCoverFormat(makeFakeWebpBuffer())?.ext, '.webp');

    assert.throws(
      () => saveVideoCoverToCache(portalRoot, Buffer.from('<svg>' + 'x'.repeat(200) + '</svg>')),
      /JPEG \/ PNG \/ WebP/
    );
    assert.throws(
      () => saveVideoCoverToCache(portalRoot, Buffer.alloc(32, 0xff)),
      /体积过小/
    );

    // resolveSafeVideoCoverFile 拒绝穿越、非法扩展名与非法哈希
    assert.equal(resolveSafeVideoCoverFile(portalRoot, '../config', '.json'), null);
    assert.equal(resolveSafeVideoCoverFile(portalRoot, '0123456789abcdef', '.svg'), null);
    assert.equal(resolveSafeVideoCoverFile(portalRoot, 'not-hex-hash', '.jpg'), null);

    // 作品路径边界与盘内安全解析
    assert.equal(isRelPathWithinWork('1.电影/A/ep1.mp4', '1.电影/A'), true);
    assert.equal(isRelPathWithinWork('1.电影/A/../B/ep1.mp4', '1.电影/A'), false);
    assert.equal(isRelPathWithinWork('1.电影/AB/ep1.mp4', '1.电影/A'), false);
    assert.equal(isVideoWorkKey('work:video:电影:片名'), true);
    assert.equal(isVideoWorkKey('book::a/b'), false);
    assert.equal(isVideoWorkKey('work:video:bad\nkey'), false);

    const cfg = buildTestConfig();
    const mounts = new Map([['disk-primary', diskA]]);
    writeFileDeep(path.join(diskA, '2.影视', '1.电影', '正常.mp4'), 'ok');
    writeFileDeep(path.join(diskA, '2.影视', 'PrivateDiary', '偷窥.mp4'), 'secret');
    writeFileDeep(path.join(diskA, '99.限制级私密库', '私密.mp4'), 'vault');

    assert.ok(resolveVideoWorkDiskPath('disk-primary', '2.影视/1.电影/正常.mp4', { config: cfg, mounts }));
    assert.equal(resolveVideoWorkDiskPath('disk-primary', '2.影视/../secret.txt', { config: cfg, mounts }), null);
    assert.equal(resolveVideoWorkDiskPath('disk-primary', '2.影视/PrivateDiary/偷窥.mp4', { config: cfg, mounts }), null);
    assert.equal(resolveVideoWorkDiskPath('disk-primary', '99.限制级私密库/私密.mp4', { config: cfg, mounts }), null);
    assert.equal(resolveVideoWorkDiskPath('disk-primary', '2.影视/1.电影/正常.mp4::$DATA', { config: cfg, mounts }), null);

    // 标注视图与有效判定
    const emptyMark = extractVideoMarkView(null);
    assert.equal(emptyMark.status, 'unwatched');
    assert.equal(isEffectiveVideoMark(emptyMark), false);
    const activeMark = extractVideoMarkView({
      status: 'watching',
      rating: 5,
      lastPosition: { episodeId: makeVideoEpisodeId('disk-1', 'a.mp4'), currentTimeSec: 123.45, durationSec: 1400 }
    });
    assert.equal(activeMark.status, 'watching');
    assert.equal(activeMark.lastPosition.currentTimeSec, 123.5);
    assert.equal(isEffectiveVideoMark(activeMark), true);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. 真实本机 ffmpeg 智能避黑帧抽帧测试（临时目录合成测试视频，零污染正式库）
// ============================================================================

test('真实 ffmpeg 智能避黑帧抽帧：输出 <=640px 清晰 JPG、内容哈希命名与异常容错', async (t) => {
  const ffmpegExe = resolveFfmpegExe();
  if (!ffmpegExe) {
    t.skip('本机未安装 ffmpeg，跳过真实抽帧集成测试');
    return;
  }

  const rootTmp = makeTempDir('lib-videos-ffmpeg-');
  const sampleVideo = path.join(rootTmp, 'sample-black-then-color.mp4');
  const outDir = path.join(rootTmp, 'covers');

  try {
    // 合成 4 秒 960x540 (16:9) 测试视频：前 1.5s 纯黑，后 2.5s 彩色测试图，验证跳过片头黑屏与缩放 <=640px
    execFileSync(
      ffmpegExe,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=960x540:d=1.5:r=10',
        '-f', 'lavfi', '-i', 'testsrc2=s=960x540:d=2.5:r=10',
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
        '-map', '[v]',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        sampleVideo
      ],
      { timeout: 20000, windowsHide: true }
    );

    const res = await extractVideoFrameCover(sampleVideo, outDir, { maxWidth: 640 });
    assert.equal(res.ok, true);
    assert.equal(res.ext, '.jpg');
    assert.match(res.fileName, /^[a-f0-9]{20}\.jpg$/);
    assert.ok(fs.existsSync(res.filePath));
    assert.ok(res.width > 0 && res.width <= 640, `期望宽度 <= 640，实际 ${res.width}`);
    assert.ok(res.height > 0 && res.height <= 360, `期望 16:9 高度 <= 360，实际 ${res.height}`);
    assert.ok(res.durationSec >= 3.5 && res.durationSec <= 4.5);
    assert.ok(res.sizeBytes >= 2560, '跳过片头黑屏后应输出高信息量画面帧');

    // 支持手动指定时间点重抽帧
    const resManual = await extractVideoFrameCover(sampleVideo, outDir, { seekSec: 2.8, maxWidth: 480 });
    assert.equal(resManual.ok, true);
    assert.ok(resManual.width <= 480);

    // 不存在的视频文件明确抛 404
    await assert.rejects(
      () => extractVideoFrameCover(path.join(rootTmp, 'non-existent.mp4'), outDir),
      (err) => err?.statusCode === 404
    );
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// S2 后端集成测试：guard.mjs 注册 / /api/videos/* 全路由安全门禁 /
// sync-home.mjs 双向同步 / maintenance.mjs / build-portal.mjs 离线预算守卫
// ============================================================================

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function makeMinimalTemplateHtml() {
  return '<!doctype html><!-- portal-template-schema: 1 --><html><head><title>__PORTAL_TITLE__</title></head><body><script>window.__IDX=__LIBRARY_INDEX_JSON__;window.__INTROS=__MANGA_INTROS_JSON__;window.__THUMBS=__MANGA_THUMBS_JSON__;window.__META=__PORTAL_META_JSON__;</script></body></html>';
}

function createVideoPortalSandbox(prefix = 'lib-videos-s2-') {
  const rootTmp = makeTempDir(prefix);
  const diskA = path.join(rootTmp, 'disk-primary');
  const diskB = path.join(rootTmp, 'disk-overflow');
  const portalRoot = path.join(diskA, '0.个人图书馆门户');
  const uidA = 'disk-s2-primary';
  const uidB = 'disk-s2-overflow';
  const serialA = 'A1B2C3D4';
  const serialB = 'E5F60718';

  fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
  fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
  fs.writeFileSync(path.join(portalRoot, 'template', 'portal.html'), makeMinimalTemplateHtml(), 'utf8');

  writeJsonFile(path.join(diskA, '.library-disk.json'), { diskUid: uidA, role: 'primary', label: '测试主盘' });
  writeJsonFile(path.join(diskB, '.library-disk.json'), { diskUid: uidB, role: 'media-overflow', label: '测试副盘' });

  // 副盘（电影：带本地 poster + NFO + 多文件 + 字幕）
  const movieDir = path.join(diskB, '1.电影', '测试电影 (2024)');
  writeFileDeep(path.join(movieDir, 'Test.Movie.2024.mp4'), Buffer.concat([Buffer.from('0123456789ABCDEF'), Buffer.alloc(1024, 0x55)]));
  writeFileDeep(path.join(movieDir, 'Test.Movie.2024.srt'), '1\n00:00:01,000 --> 00:00:03,000\n你好，字幕测试\n');
  writeFileDeep(path.join(movieDir, 'poster.jpg'), makeFakeJpegBuffer(600, 900));
  writeFileDeep(path.join(movieDir, 'movie.nfo'), '<movie><title>测试电影原名</title><year>2024</year><plot>盘内简介文本</plot><genre>剧情</genre></movie>');
  writeFileDeep(path.join(movieDir, 'readme-note.txt'), '影片幕后考据说明');
  writeFileDeep(path.join(movieDir, 'tool.exe'), 'MZfake-exe');

  // 副盘另一部电影（用于跨目录越权读取测试）
  const otherMovieDir = path.join(diskB, '1.电影', '另一部电影 (2025)');
  writeFileDeep(path.join(otherMovieDir, 'Other.Movie.2025.mp4'), Buffer.alloc(512, 0x77));

  // 主盘（动漫 + B站收藏单文件 + 弹幕 + 同目录另一文件防越权 + 隐私排除目录）
  const animeDir = path.join(diskA, '2.影视', '3.动漫', '星际物语');
  writeFileDeep(path.join(animeDir, 'Season 1', 'EP01.mp4'), Buffer.alloc(512, 0x33));
  writeFileDeep(path.join(animeDir, 'Season 1', 'EP02.mkv'), Buffer.alloc(512, 0x44));
  writeFileDeep(path.join(animeDir, 'SPs', 'PV01.mp4'), Buffer.alloc(256, 0x22));

  const biliDir = path.join(diskA, '2.影视', '4.收藏的视频', 'B站 - up主合集', '测试UP');
  writeFileDeep(path.join(biliDir, '精彩片段.BV1Ab2Cd3Ef4.mp4'), Buffer.concat([Buffer.from('BILI_HEADER_0001'), Buffer.alloc(512, 0x66)]));
  writeFileDeep(path.join(biliDir, '精彩片段.BV1Ab2Cd3Ef4.xml'), '<i><d p="1.0,1,25,16777215,0,0,0,0">高能预警</d></i>');
  writeFileDeep(path.join(biliDir, '精彩片段.BV1Ab2Cd3Ef4.srt'), '1\n00:00:00,000 --> 00:00:02,000\nB站字幕\n');
  writeFileDeep(path.join(biliDir, '另一支视频.BV1Zz9Yy8Xx7.mp4'), Buffer.alloc(256, 0x88));
  writeFileDeep(path.join(biliDir, '另一支视频.BV1Zz9Yy8Xx7.txt'), '不能被相邻单文件视频越权读取的笔记');

  // 隐私与私密区文件（绝不可泄露）
  writeFileDeep(path.join(diskA, '2.影视', '3.动漫', 'PrivateDiary', 'secret.mp4'), Buffer.alloc(128, 0x99));
  writeFileDeep(path.join(diskA, '2.影视', '3.动漫', '成人视频', 'vault.mp4'), Buffer.alloc(128, 0x99));

  const config = {
    version: '3.1.0',
    libraryId: 's2-video-test-lib',
    libraryTitle: '测试个人图书馆',
    server: { port: 0 },
    offlineMirrorPaths: [],
    privacy: {
      skipHidden: true,
      skipSystem: true,
      excludeNames: ['$RECYCLE.BIN', 'System Volume Information', '.library-disk.json', '0.个人图书馆门户', 'PrivateDiary'],
      excludeNamePatterns: ['绝密备忘'],
      excludeRelativePaths: [],
      ignorePlaceholderNames: ['内容已移至副盘.txt']
    },
    matureVault: {
      enabled: true,
      categoryId: 'mature-vault',
      folderNames: ['成人视频'],
      sources: []
    },
    drives: [
      { id: 'P', diskUid: uidA, root: diskA, volumeLabel: '测试主盘', volumeSerial: serialA, role: 'primary', label: '测试主盘' },
      { id: 'O', diskUid: uidB, root: diskB, volumeLabel: '测试副盘', volumeSerial: serialB, role: 'media-overflow', label: '测试副盘' }
    ],
    categories: [
      {
        id: 'video',
        title: '影视',
        order: 2,
        sources: [
          {
            drive: 'P',
            diskUid: uidA,
            path: '2.影视',
            strategy: 'tree',
            minShelfDepth: 1,
            skipRootFiles: true,
            expandChildrenOf: ['演唱会', '技术知识'],
            expandSubtreeOf: ['收藏的视频'],
            stopNames: []
          },
          {
            drive: 'O',
            diskUid: uidB,
            path: '',
            strategy: 'tree',
            minShelfDepth: 1,
            skipRootFiles: true,
            expandChildrenOf: ['演唱会', '技术知识'],
            expandSubtreeOf: ['收藏的视频'],
            stopNames: []
          }
        ]
      }
    ]
  };

  writeJsonFile(path.join(portalRoot, 'config.json'), config);
  const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
  try {
    tieLibrary(db, config, true);
  } finally {
    db.close();
  }

  const mountA = { driveLetter: 'P', root: diskA, volumeLabel: '测试主盘', volumeSerial: serialA, ready: true };
  const mountB = { driveLetter: 'O', root: diskB, volumeLabel: '测试副盘', volumeSerial: serialB, ready: true };

  return { rootTmp, diskA, diskB, portalRoot, uidA, uidB, config, mountA, mountB, movieDir, biliDir };
}

test('guard.mjs 注册 videos 工作台：覆盖校验、隐私辅助路径阻断与 finishRefresh 告警联动', async () => {
  const sb = createVideoPortalSandbox('lib-videos-guard-');
  try {
    const mountsFull = new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]);
    const idx = await scanVideosIndex({
      config: sb.config,
      portalRoot: sb.portalRoot,
      mounts: mountsFull,
      writeToDisk: true,
      skipHiddenCheck: true
    });

    assert.equal(checkWorkbenchCoverage('videos', idx, sb.config), 'complete');
    assert.equal(currentWorkbenchIndex('videos', idx, sb.config), true);

    const stages = newRefreshStages();
    assert.ok(Object.prototype.hasOwnProperty.call(stages, 'videos'), 'newRefreshStages 应包含 videos 阶段');
    const stInfo = workbenchStage('videos', idx);
    assert.equal(stInfo.status, 'success');
    assert.equal(stInfo.count, idx.works.length);

    // 伪造受禁辅助路径（primaryVideoRelPath / localPosterRelPath）必须被 checkWorkbenchCoverage 拒为 invalid
    const tampered = structuredClone(idx);
    tampered.works[0].localPosterRelPath = '2.影视/3.动漫/PrivateDiary/leak.jpg';
    assert.equal(checkWorkbenchCoverage('videos', tampered, sb.config), 'invalid');

    const tamperedPrimary = structuredClone(idx);
    tamperedPrimary.works[0].primaryVideoRelPath = '2.影视/3.动漫/成人视频/leak.mp4';
    assert.equal(checkWorkbenchCoverage('videos', tamperedPrimary, sb.config), 'invalid');

    // 拔掉副盘重扫 -> guard 准确识别为 partial
    const idxPartial = await scanVideosIndex({
      config: sb.config,
      portalRoot: sb.portalRoot,
      mounts: new Map([[sb.uidA, sb.diskA]]),
      writeToDisk: false,
      skipHiddenCheck: true
    });
    assert.equal(checkWorkbenchCoverage('videos', idxPartial, sb.config), 'partial');
    assert.equal(workbenchStage('videos', idxPartial).status, 'deferred');

    // finishRefresh 必须将 videoMetadataWarning 记入 deferred 与 stages.sync
    const okStages = Object.fromEntries(Object.keys(newRefreshStages()).map((k) => [k, { status: 'success' }]));
    const summary = finishRefresh(
      okStages,
      {
        primaryOnline: true,
        dbRes: { backedUp: true },
        videoMetadataWarning: 'video-metadata.json 已损坏，同步已跳过'
      },
      true
    );
    assert.equal(summary.stages.sync.status, 'deferred');
    assert.equal(summary.stages.sync.videoMetadataWarning, 'video-metadata.json 已损坏，同步已跳过');
    assert.equal(summary.outcome, 'deferred');
    assert.equal(summary.ok, true);

    // 核心运行时白名单包含 scripts/videos.mjs
    const coreFiles = listCoreRuntimeFiles(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
    assert.ok(coreFiles.some((f) => f.relPath === 'scripts/videos.mjs'));
  } finally {
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

test('server.mjs /api/videos/* 全路由端到端集成测试：鉴权、离线封面、206 Range、越权/SSRF 拦截、标注、换封与 ffmpeg 抽帧', async () => {
  const sb = createVideoPortalSandbox('lib-videos-http-');
  const ffmpegExe = resolveFfmpegExe();
  let realVideoPath = '';
  if (ffmpegExe) {
    // 同步合成一支真实 2 秒测试视频放进电影目录，用于 /api/videos/cover/extract-frame 真机端到端测试
    realVideoPath = path.join(sb.movieDir, 'Test.Movie.2024.mp4');
    execFileSync(
      ffmpegExe,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=2:r=10',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        realVideoPath
      ],
      { timeout: 20000, windowsHide: true }
    );
  }

  let onlineMounts = [sb.mountA, sb.mountB];
  const launchedCalls = [];
  const revealCalls = [];
  const fakePlayerExe = path.join(sb.rootTmp, 'fake-mpvnet.exe');
  fs.writeFileSync(fakePlayerExe, 'fake-player-bin', 'utf8');
  let playerHashMismatch = false;

  // 先跑一次主扫描和离线构建，保证 library-index.json 与 SQLite 完备
  await runScan({
    portalRoot: sb.portalRoot,
    mountedDrives: onlineMounts,
    quiet: true,
    autoIssueIdentity: false
  });
  await scanVideosIndex({
    config: sb.config,
    portalRoot: sb.portalRoot,
    mounts: new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]),
    writeToDisk: true,
    skipHiddenCheck: true
  });

  const token = getOrCreateLocalToken(sb.portalRoot);
  const srv = createServer({
    portalRoot: sb.portalRoot,
    port: 0,
    attrCheckRoots: [sb.rootTmp],
    mountedDrivesProvider: () => onlineMounts,
    syncPrimaryFn: async () => ({ primaryOnline: false }),
    launchPlayerFn: async (info) => {
      launchedCalls.push(info);
      return { launched: true, slot: info.slot };
    },
    revealFileFn: async (info) => {
      revealCalls.push(info);
      return { revealed: true, targetPath: info.targetPath };
    },
    playersConfig: {
      video: { label: 'mpv.net', candidates: [fakePlayerExe] }
    }
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'X-Portal-Token': token, 'Content-Type': 'application/json' };

  try {
    // 1) 未授权鉴权拦截（isSensitiveApi & isMediaGetApi）
    const rUnauthIdx = await fetch(`${base}/api/videos/index`);
    assert.equal(rUnauthIdx.status, 403, '未带 Token 访问 /api/videos/index 必须返回 403');
    const rUnauthCover = await fetch(`${base}/api/videos/cover?id=vid-0000000000000000`);
    assert.equal(rUnauthCover.status, 403, '未带同源 Referer 或 Token 访问 /api/videos/cover 必须返回 403');
    const rUnauthStream = await fetch(`${base}/api/videos/stream?id=vid-0000000000000000`);
    assert.equal(rUnauthStream.status, 403, '未带同源 Referer 或 Token 访问 /api/videos/stream 必须返回 403');

    // 2) /api/health（带鉴权口令）与 /api/bootstrap 暴露 videos 能力
    const rHealth = await fetch(`${base}/api/health`, { headers: { 'X-Portal-Token': token } });
    const jHealth = await rHealth.json();
    assert.ok(Array.isArray(jHealth.capabilities) && jHealth.capabilities.includes('videos'), '/api/health capabilities 应包含 videos');
    const rBoot = await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });
    const jBoot = await rBoot.json();
    assert.ok(Array.isArray(jBoot.capabilities) && jBoot.capabilities.includes('videos'), '/api/bootstrap capabilities 应包含 videos');

    // 3) GET /api/videos/index
    const rIdx = await fetch(`${base}/api/videos/index`, { headers: { 'X-Portal-Token': token } });
    assert.equal(rIdx.status, 200);
    const jIdx = await rIdx.json();
    assert.equal(jIdx.ok, true);
    assert.equal(jIdx.index.schemaVersion, VIDEOS_INDEX_SCHEMA);
    assert.equal(jIdx.index.works.length, 5, '应包含 2电影 + 1动漫 + 2B站收藏 = 5项，隐私/私密目录被排除');
    assert.equal(typeof jIdx.ffmpegAvailable, 'boolean');

    const movieWork = jIdx.index.works.find((w) => w.rawName === '测试电影 (2024)');
    const otherMovieWork = jIdx.index.works.find((w) => w.rawName === '另一部电影 (2025)');
    const animeWork = jIdx.index.works.find((w) => w.rawName === '星际物语');
    const biliWork = jIdx.index.works.find((w) => w.bvId === 'BV1Ab2Cd3Ef4');
    assert.ok(movieWork && otherMovieWork && animeWork && biliWork);

    // 4) GET /api/videos/detail
    const rDet = await fetch(`${base}/api/videos/detail?id=${encodeURIComponent(animeWork.id)}`, {
      headers: { 'X-Portal-Token': token }
    });
    assert.equal(rDet.status, 200);
    const jDet = await rDet.json();
    assert.equal(jDet.detail.offline, false);
    assert.equal(jDet.detail.totalEpisodes, 2);
    assert.equal(jDet.detail.totalExtras, 1);

    // 5) GET/HEAD /api/videos/cover（本地缓存 + ETag 304 + 按 workKey 解析）
    const rCovHead = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(movieWork.id)}&token=${token}`, { method: 'HEAD' });
    assert.equal(rCovHead.status, 200);
    assert.equal(rCovHead.headers.get('cross-origin-resource-policy'), 'same-origin');
    const etag = rCovHead.headers.get('etag');
    assert.ok(etag);
    const rCov304 = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(movieWork.id)}&token=${token}`, {
      headers: { 'If-None-Match': etag }
    });
    assert.equal(rCov304.status, 304);
    const rCovByKey = await fetch(`${base}/api/videos/cover?workKey=${encodeURIComponent(movieWork.workKey)}&token=${token}`);
    assert.equal(rCovByKey.status, 200);

    // 6) GET /api/videos/stream：206 Range + 按 episodeId + 跨作品越权拦截 + 非视频格式拦截
    const rRange = await fetch(`${base}/api/videos/stream?id=${encodeURIComponent(biliWork.id)}&token=${token}`, {
      headers: { Range: 'bytes=0-15' }
    });
    assert.equal(rRange.status, 206, '视频流 Range 请求必须返回 206 Partial Content');
    assert.equal(rRange.headers.get('accept-ranges'), 'bytes');
    assert.match(rRange.headers.get('content-range') || '', /^bytes 0-15\//);
    const chunkText = Buffer.from(await rRange.arrayBuffer()).toString('utf8');
    assert.equal(chunkText, 'BILI_HEADER_0001');

    // 按 episodeId 流式播放动漫分集
    const ep1Id = jDet.detail.mainEpisodes[0].id;
    const rEpStream = await fetch(`${base}/api/videos/stream?id=${encodeURIComponent(animeWork.id)}&ep=${encodeURIComponent(ep1Id)}&token=${token}`, {
      headers: { Range: 'bytes=0-7' }
    });
    assert.equal(rEpStream.status, 206);

    // 跨作品目录越权请求必须返回 403
    const rCross = await fetch(
      `${base}/api/videos/stream?id=${encodeURIComponent(movieWork.id)}&ep=${encodeURIComponent(otherMovieWork.primaryVideoRelPath)}&token=${token}`
    );
    assert.equal(rCross.status, 403, '跨作品路径播放必须被 403 拦截');
    const rTrav = await fetch(
      `${base}/api/videos/stream?id=${encodeURIComponent(movieWork.id)}&ep=${encodeURIComponent('1.电影/测试电影 (2024)/../另一部电影 (2025)/Other.Movie.2025.mp4')}&token=${token}`
    );
    assert.equal(rTrav.status, 403, '含 .. 的路径穿越必须被 403 拦截');

    // 非视频格式（.txt / .exe）走 /api/videos/stream 必须 403
    const rNonVid = await fetch(
      `${base}/api/videos/stream?id=${encodeURIComponent(movieWork.id)}&ep=${encodeURIComponent('1.电影/测试电影 (2024)/readme-note.txt')}&token=${token}`
    );
    assert.equal(rNonVid.status, 403, '非视频扩展名走 /api/videos/stream 必须被 403 拦截');

    // 7) GET /api/videos/subtitle：正常读字幕/弹幕 + 防 XSS 响应头 + 单文件跨同目录越权拦截
    const rSubOk = await fetch(
      `${base}/api/videos/subtitle?id=${encodeURIComponent(biliWork.id)}&sub=${encodeURIComponent('2.影视/4.收藏的视频/B站 - up主合集/测试UP/精彩片段.BV1Ab2Cd3Ef4.xml')}&token=${token}`
    );
    assert.equal(rSubOk.status, 200);
    assert.equal(rSubOk.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(rSubOk.headers.get('content-security-policy'), 'sandbox');
    assert.ok((await rSubOk.text()).includes('高能预警'));

    // 单文件作品试图越权读取同目录邻居 .txt 必须 403
    const rSubSibling = await fetch(
      `${base}/api/videos/subtitle?id=${encodeURIComponent(biliWork.id)}&sub=${encodeURIComponent('2.影视/4.收藏的视频/B站 - up主合集/测试UP/另一支视频.BV1Zz9Yy8Xx7.txt')}&token=${token}`
    );
    assert.equal(rSubSibling.status, 403, '单文件作品读取同目录其他视频笔记必须被 403 拦截');

    const rSubExe = await fetch(
      `${base}/api/videos/subtitle?id=${encodeURIComponent(movieWork.id)}&sub=${encodeURIComponent('1.电影/测试电影 (2024)/tool.exe')}&token=${token}`
    );
    assert.equal(rSubExe.status, 403, '非字幕扩展名必须被 403 拦截');

    // 8) POST /api/videos/mark + SQLite 读写与 /api/marks/clear-history 兼容
    const rMark = await fetch(`${base}/api/videos/mark`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workKey: animeWork.workKey,
        status: 'watching',
        starred: true,
        rating: 5,
        tags: ['科幻', '神作'],
        note: '第一集作画炸裂',
        lastPosition: {
          episodeId: ep1Id,
          episodeRel: jDet.detail.mainEpisodes[0].relPath,
          episodeLabel: 'EP01',
          currentTimeSec: 128.5,
          durationSec: 1440
        },
        touchOpen: true
      })
    });
    assert.equal(rMark.status, 200);
    const jMark = await rMark.json();
    assert.equal(jMark.mark.status, 'watching');
    assert.equal(jMark.mark.rating, 5);
    assert.equal(jMark.mark.openCount, 1);
    assert.equal(jMark.mark.lastPosition.episodeId, ep1Id);
    assert.equal(jMark.mark.lastPosition.currentTimeSec, 128.5);
    assert.deepEqual(jMark.mark.tags, ['科幻', '神作']);

    // 在 /api/videos/index 回读 mark 确认已持久化融合
    const rIdx2 = await fetch(`${base}/api/videos/index`, { headers: { 'X-Portal-Token': token } });
    const jIdx2 = await rIdx2.json();
    assert.equal(jIdx2.marks[animeWork.workKey]?.rating, 5);

    // 9) POST /api/videos/open：mpv.net 播放 + 伴随弹幕/字幕回传 + reveal + 可执行文件拦截
    const rOpenPlayer = await fetch(`${base}/api/videos/open`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: biliWork.id, action: 'player' })
    });
    assert.equal(rOpenPlayer.status, 200);
    const jOpenPlayer = await rOpenPlayer.json();
    assert.equal(jOpenPlayer.ok, true);
    assert.equal(jOpenPlayer.companions.danmaku.length, 1);
    assert.equal(jOpenPlayer.companions.subtitles.length, 1);
    assert.equal(launchedCalls.length, 1);

    const rOpenReveal = await fetch(`${base}/api/videos/open`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, action: 'reveal' })
    });
    assert.equal(rOpenReveal.status, 200);
    assert.equal(revealCalls.length, 1);

    const rOpenExe = await fetch(`${base}/api/videos/open`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, episodeRelPath: '1.电影/测试电影 (2024)/tool.exe', action: 'player' })
    });
    assert.equal(rOpenExe.status, 403, '打开 .exe 必须被 403 拦截');

    // 10) POST /api/videos/metadata：编辑锁定 + reset 回退
    const rMeta = await fetch(`${base}/api/videos/metadata`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workId: movieWork.id,
        title: '人工精修电影名',
        year: 2023,
        description: '人工精修高清简介',
        genres: ['科幻', '悬疑'],
        rating: 9.2
      })
    });
    assert.equal(rMeta.status, 200);
    const jMeta = await rMeta.json();
    assert.equal(jMeta.work.title, '人工精修电影名');
    assert.equal(jMeta.work.year, 2023);
    assert.equal(jMeta.work.rating, 9.2);
    assert.equal(jMeta.work.manualLocked, true);

    const rMetaReset = await fetch(`${base}/api/videos/metadata`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, reset: true })
    });
    assert.equal(rMetaReset.status, 200);
    const jMetaReset = await rMetaReset.json();
    assert.equal(jMetaReset.work.title, '测试电影原名');
    assert.equal(jMetaReset.work.manualLocked, false);

    // 11) POST /api/videos/cover/upload：合法 PNG 上传 + 魔数伪装拦截 + SSRF 拦截
    const pngBuf = makeFakePngBuffer(400, 600);
    const rUpOk = await fetch(`${base}/api/videos/cover/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workId: movieWork.id,
        dataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`
      })
    });
    assert.equal(rUpOk.status, 200);
    const jUpOk = await rUpOk.json();
    assert.equal(jUpOk.coverExt, '.png');
    assert.equal(jUpOk.work.manualLocked, true);
    assert.equal(jUpOk.work.coverHash, jUpOk.coverHash);

    // 伪装 SVG 必须被魔数拦截 400
    const fakeSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'.repeat(4)).toString('base64');
    const rFakeSvg = await fetch(`${base}/api/videos/cover/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, dataUrl: `data:image/jpeg;base64,${fakeSvgB64}` })
    });
    assert.equal(rFakeSvg.status, 400, '伪装 SVG 必须被魔数校验 400 拦截');

    // SSRF 防护拦截回环/云元数据/file协议
    const rSsrfLoop = await fetch(`${base}/api/videos/cover/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, imageUrl: `http://127.0.0.1:${port}/api/health` })
    });
    assert.equal(rSsrfLoop.status, 403, '回环地址 SSRF 必须被 403 拦截');
    const rSsrfMeta = await fetch(`${base}/api/videos/cover/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, imageUrl: 'http://169.254.169.254/latest/meta-data/' })
    });
    assert.equal(rSsrfMeta.status, 403, '链路本地元数据 IP SSRF 必须被 403 拦截');
    const rSsrfFile = await fetch(`${base}/api/videos/cover/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, imageUrl: 'file:///C:/Windows/win.ini' })
    });
    assert.equal(rSsrfFile.status, 400, 'file:// 协议必须被 400 拦截');

    // 12) POST /api/videos/cover/extract-frame（有本机 ffmpeg 时实测真实抽帧）
    if (ffmpegExe) {
      const rFrame = await fetch(`${base}/api/videos/cover/extract-frame`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workId: movieWork.id, seekSec: 1.0, lock: true })
      });
      assert.equal(rFrame.status, 200);
      const jFrame = await rFrame.json();
      assert.equal(jFrame.ok, true);
      assert.equal(jFrame.coverExt, '.jpg');
      assert.equal(jFrame.work.coverSource, 'manual-frame');
      assert.equal(jFrame.work.manualLocked, true);
    }

    // 13) 模拟拔掉副盘（O 盘离线）：离线封面缓存照常 200，detail 优雅 offline:true，stream/open/extract-frame 返回 409！
    onlineMounts = [sb.mountA];
    // 触发一次 bootstrap 刷新在线盘列表
    await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });

    const rCovOffline = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(movieWork.id)}&token=${token}`);
    assert.equal(rCovOffline.status, 200, '拔掉副盘后，本地缓存封面必须依然返回 200 亮图！');

    const rDetOffline = await fetch(`${base}/api/videos/detail?id=${encodeURIComponent(movieWork.id)}`, {
      headers: { 'X-Portal-Token': token }
    });
    assert.equal(rDetOffline.status, 200);
    const jDetOffline = await rDetOffline.json();
    assert.equal(jDetOffline.detail.offline, true, '离线作品详情应优雅返回 offline: true');

    const rOpenOffline = await fetch(`${base}/api/videos/open`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workId: movieWork.id, action: 'player' })
    });
    assert.equal(rOpenOffline.status, 409, '离线作品播放必须明确返回 409');

    const rStreamOffline = await fetch(`${base}/api/videos/stream?id=${encodeURIComponent(movieWork.id)}&token=${token}`);
    assert.equal(rStreamOffline.status, 409, '离线作品播流必须明确返回 409');

    if (ffmpegExe) {
      const rFrameOffline = await fetch(`${base}/api/videos/cover/extract-frame`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ workId: movieWork.id, seekSec: 0.5 })
      });
      assert.equal(rFrameOffline.status, 409, '离线作品抽帧必须明确返回 409');
    }

    // 14) 恢复双盘在线并实测 POST /api/rescan 全馆刷新联动刷新 videos-index.json
    onlineMounts = [sb.mountA, sb.mountB];
    const rRescan = await fetch(`${base}/api/rescan`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'incremental' })
    });
    assert.equal(rRescan.status, 200);
    const jRescan = await rRescan.json();
    assert.equal(jRescan.stages.videos.status, 'success', '/api/rescan 必须成功刷新 stages.videos');
    assert.equal(jRescan.stages.videos.count, 5);
    assert.equal(playerHashMismatch, false);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

test('sync-home.mjs 双端同步（videos-index / video-covers / video-metadata LWW）、maintenance.mjs 与 build-portal.mjs 离线零膨胀', async () => {
  const sb = createVideoPortalSandbox('lib-videos-sync-');
  const localHome = path.join(sb.rootTmp, 'local-home');

  try {
    // 1) WORKBENCH_INDEX_SPECS 包含 videos-index.json
    const vidSpec = WORKBENCH_INDEX_SPECS.find((s) => s.key === 'videos');
    assert.ok(vidSpec && vidSpec.file === 'videos-index.json' && vidSpec.arrayField === 'works');

    // 2) syncVideoCoversBidirectional 白名单过滤与安全同步
    const covA = path.join(sb.rootTmp, 'cov-a');
    const covB = path.join(sb.rootTmp, 'cov-b');
    const validNameA = 'abcdef0123456789abcd.jpg';
    const validNameB = '1234567890abcdef1234.webp';
    writeFileDeep(path.join(covA, validNameA), makeFakeJpegBuffer(300, 450));
    writeFileDeep(path.join(covA, 'bad-name.svg'), '<svg/>');
    writeFileDeep(path.join(covA, 'not-hex-xyz.jpg'), makeFakeJpegBuffer(100, 100));
    writeFileDeep(path.join(covB, validNameB), makeFakeWebpBuffer());

    const covRes = syncVideoCoversBidirectional(covA, covB);
    assert.equal(covRes.aToB, 1, '仅允许合法哈希图片从 A 同步到 B');
    assert.equal(covRes.bToA, 1, '仅允许合法哈希图片从 B 同步到 A');
    assert.equal(fs.existsSync(path.join(covB, validNameA)), true);
    assert.equal(fs.existsSync(path.join(covA, validNameB)), true);
    assert.equal(fs.existsSync(path.join(covB, 'bad-name.svg')), false);
    assert.equal(fs.existsSync(path.join(covB, 'not-hex-xyz.jpg')), false);

    // 3) 端到端：主盘扫描 + 首次部署到本机 + 双端 LWW 元数据合并 + 损坏不阻断降级
    await runScan({
      portalRoot: sb.portalRoot,
      mountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      autoIssueIdentity: false
    });
    const wbStages = await refreshWorkbenches(
      sb.portalRoot,
      { indexPayload: { drives: [{ diskUid: sb.uidA, ready: true, root: sb.diskA }, { diskUid: sb.uidB, ready: true, root: sb.diskB }] } },
      false,
      { quiet: true }
    );
    assert.equal(wbStages.videos.status, 'success', 'maintenance.refreshWorkbenches 应成功刷新 videos 工作台');
    assert.equal(wbStages.videos.count, 5);

    const peerIdx = JSON.parse(fs.readFileSync(path.join(sb.portalRoot, 'data', 'videos-index.json'), 'utf8'));
    const targetMovie = peerIdx.works.find((w) => w.rawName === '测试电影 (2024)');
    const targetAnime = peerIdx.works.find((w) => w.rawName === '星际物语');

    // 在主盘先写入一条人工锁定元数据与封面
    const savedPeerCov = saveVideoCoverToCache(sb.portalRoot, makeFakeJpegBuffer(600, 900), sb.config);
    writeVideoMetadataEntry(sb.portalRoot, targetMovie.workKey, {
      title: '主盘锁定名',
      coverHash: savedPeerCov.hash,
      coverExt: savedPeerCov.ext,
      coverSource: 'manual',
      manualLocked: true
    }, { config: sb.config });

    // 首次部署到本机常驻目录
    const firstSync = await syncAndDeploy({
      sourcePortalDir: sb.portalRoot,
      localHomeDir: localHome,
      firstInstall: true,
      rawMountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      publishMode: 'light'
    });
    assert.equal(fs.existsSync(path.join(localHome, 'data', 'videos-index.json')), true);
    assert.equal(fs.existsSync(path.join(localHome, 'data', 'video-metadata.json')), true);
    assert.equal(fs.existsSync(path.join(localHome, 'data', 'video-covers', savedPeerCov.fileName)), true);
    assert.ok(firstSync.workbenchIndexesSynced);

    // 本机新增动漫元数据 + 封面，验证双向同步回写主盘且不丢失主盘已锁定电影
    const savedLocalCov = saveVideoCoverToCache(localHome, makeFakePngBuffer(500, 750), sb.config);
    writeVideoMetadataEntry(localHome, targetAnime.workKey, {
      title: '本机编辑动漫名',
      coverHash: savedLocalCov.hash,
      coverExt: savedLocalCov.ext,
      coverSource: 'manual',
      manualLocked: true
    }, { config: sb.config });

    const secondSync = await syncAndDeploy({
      sourcePortalDir: sb.portalRoot,
      localHomeDir: localHome,
      rawMountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      publishMode: 'light'
    });
    assert.equal(secondSync.videoMetadataWarning, undefined);
    const peerMerged = readVideoMetadataStore(sb.portalRoot, sb.config);
    const localMerged = readVideoMetadataStore(localHome, sb.config);
    assert.equal(peerMerged.entries[targetMovie.workKey]?.title, '主盘锁定名');
    assert.equal(peerMerged.entries[targetAnime.workKey]?.title, '本机编辑动漫名');
    assert.equal(localMerged.entries[targetAnime.workKey]?.title, '本机编辑动漫名');
    assert.equal(fs.existsSync(path.join(sb.portalRoot, 'data', 'video-covers', savedLocalCov.fileName)), true);

    // 损坏本机 video-metadata.json -> 同步不阻断主流程，返回 videoMetadataWarning
    fs.writeFileSync(path.join(localHome, 'data', 'video-metadata.json'), '{corrupted-video-meta', 'utf8');
    const warnSync = await syncAndDeploy({
      sourcePortalDir: sb.portalRoot,
      localHomeDir: localHome,
      rawMountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      publishMode: 'light'
    });
    assert.ok(typeof warnSync.videoMetadataWarning === 'string' && warnSync.videoMetadataWarning.includes('video-metadata.json'));

    // 4) build-portal.mjs 离线快照严禁内联 videos-index.json 与 data/video-covers/（零膨胀守住 12 MB 硬预算）
    // 在 data/video-covers 放入 1.5 MB 占位封面，并在 library.db 写入影视个人标注
    const bigCoverMarker = 'VIDEO_COVER_MUST_NOT_INLINE_MARKER_999';
    const bigJpg = Buffer.concat([makeFakeJpegBuffer(800, 1200), Buffer.from(bigCoverMarker), Buffer.alloc(1500 * 1024, 0x3a)]);
    writeFileDeep(path.join(sb.portalRoot, 'data', 'video-covers', 'deadbeef1234567890ab.jpg'), bigJpg);
    const db = openLibraryDb(path.join(sb.portalRoot, 'data', 'library.db'));
    try {
      db.upsertUserMark(targetMovie.workKey, { categoryId: 'video', status: 'completed', rating: 5, note: '离线快照可读标注' });
    } finally {
      db.close();
    }

    const buildRes = runBuild({ portalRoot: sb.portalRoot, skipMirrors: true, quiet: true });
    assert.ok(buildRes.primarySize < 12 * 1024 * 1024, '离线快照体积必须严格低于 12 MB');
    assert.ok(buildRes.primarySize < 512 * 1024, `未内联 1.5MB 视频封面时离线快照应极轻量（实际 ${buildRes.primarySize} 字节）`);
    const htmlContent = fs.readFileSync(buildRes.primaryHtmlPath, 'utf8');
    assert.equal(htmlContent.includes(bigCoverMarker), false, '离线 HTML 绝不可内联 data/video-covers 任何内容');
    assert.equal(htmlContent.includes('deadbeef1234567890ab'), false, '离线 HTML 绝不可内联 videos-index 封面哈希');
    assert.equal(htmlContent.includes('离线快照可读标注'), true, '影视 workKey 标注应无缝出现在离线快照 userMarks 中');

    // 验证 syncWorkbenchIndexesBidirectional 独立双向拉齐 videos-index.json
    const wbA = path.join(sb.rootTmp, 'wb-vid-a');
    const wbB = path.join(sb.rootTmp, 'wb-vid-b');
    const idxCopy = structuredClone(peerIdx);
    idxCopy.generatedAtMs = Date.now() + 5000;
    writeJsonFile(path.join(wbA, 'videos-index.json'), idxCopy);
    const wbSyncRes = syncWorkbenchIndexesBidirectional(wbA, wbB, { writeBackToPrimary: true, config: sb.config });
    assert.deepEqual(wbSyncRes.peerToLocal, ['videos']);
    assert.equal(fs.existsSync(path.join(wbB, 'videos-index.json')), true);
  } finally {
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// S4b 前端 VM / DOM 行为回归测试（严格脱敏、不依赖浏览器与真实硬盘）
// ============================================================================

const PORTAL_HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'template', 'portal.html');

function createMiniElement(id = '', tagName = 'DIV') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const el = {
    id,
    tagName,
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    open: false,
    src: '',
    paused: true,
    currentTime: 0,
    duration: 0,
    pauseCalls: 0,
    loadCalls: 0,
    removedAttrs: [],
    dataset: {},
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) classes.add(c);
        else classes.delete(c);
      },
      contains: (c) => classes.has(c)
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => {
      attrs.delete(k);
      el.removedAttrs.push(k);
      if (k === 'src') el.src = '';
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch: async (ev, eventObj = {}) => {
      const fns = listeners.get(ev) || [];
      for (const fn of fns) {
        await fn(eventObj);
      }
    },
    showModal: () => { el.open = true; },
    close: () => {
      if (!el.open) return;
      el.open = false;
      for (const fn of (listeners.get('close') || [])) fn();
    },
    pause: () => { el.paused = true; el.pauseCalls++; },
    play: async () => { el.paused = false; },
    load: () => { el.loadCalls++; },
    click: () => el.dispatch('click', { target: el })
  };
  return el;
}

function makeClickEvent(selectorMap, targetEl = null) {
  const matched = (sel) => (Object.prototype.hasOwnProperty.call(selectorMap, sel) ? selectorMap[sel] : null);
  return {
    target: targetEl || { closest: matched },
    preventDefault: () => {}
  };
}

function bootVideoFrontendVm(fetchImpl) {
  const html = fs.readFileSync(PORTAL_HTML_PATH, 'utf8');
  const slice = (startMarker, endMarker) => {
    const a = html.indexOf(startMarker);
    const b = html.indexOf(endMarker, a);
    assert.ok(a >= 0 && b > a, `未能在 portal.html 中定位片段：${startMarker} -> ${endMarker}`);
    return html.slice(a, b);
  };

  // 先确认整份 template/portal.html 的全部 <script> 块 0 语法错误
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let sm;
  let scriptCount = 0;
  while ((sm = scriptRe.exec(html))) {
    new vm.Script(sm[1], { filename: `portal.html#script-${scriptCount}` });
    scriptCount++;
  }
  assert.ok(scriptCount >= 2, 'portal.html 至少应包含首屏脚本与主应用脚本');

  const elements = new Map();
  const reg = (id, tag = 'DIV') => {
    const el = createMiniElement(id, tag);
    elements.set(id, el);
    return el;
  };
  const $vidDlg = reg('videoDetailDialog', 'DIALOG');
  reg('vidDlgTitle', 'H2');
  reg('vidDlgHeadBadge', 'SPAN');
  reg('vidDlgPrevBtn', 'BUTTON');
  reg('vidDlgNextBtn', 'BUTTON');
  reg('vidDlgCloseBtn', 'BUTTON');
  reg('vidDlgBody', 'DIV');
  const $vidEditDlg = reg('videoEditDialog', 'DIALOG');
  reg('vidEditTitle', 'H2');
  reg('vidEditCloseBtn', 'BUTTON');
  reg('vidEditTabCover', 'BUTTON');
  reg('vidEditTabMeta', 'BUTTON');
  reg('vidEditBody', 'DIV');
  const $vidLbDlg = reg('videoLightboxDialog', 'DIALOG');
  reg('vidLbTitle', 'DIV');
  reg('vidLbSub', 'DIV');
  reg('vidLbPrevBtn', 'BUTTON');
  reg('vidLbNextBtn', 'BUTTON');
  reg('vidLbMpvBtn', 'BUTTON');
  reg('vidLbCloseBtn', 'BUTTON');
  const $vidLbPlayer = reg('vidLbPlayer', 'VIDEO');
  reg('vidLbFootMeta', 'SPAN');
  const $vidNoteDlg = reg('videoNoteDialog', 'DIALOG');
  reg('vidNoteTitle', 'H2');
  reg('vidNotePre', 'PRE');
  reg('vidNoteCopyBtn', 'BUTTON');
  reg('vidNoteCloseBtn', 'BUTTON');
  const $main = reg('mainView', 'MAIN');

  // 动态输入字段与卡片 DOM 模拟表
  const dynamicInputs = new Map();
  const cardDomMap = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const toasts = [];
  const appliedPlayers = [];
  const copiedTexts = [];
  const historyEntries = [{ state: null, url: 'http://127.0.0.1:18420/#cat=video' }];
  let historyIdx = 0;

  const mockHistory = {
    get state() { return historyEntries[historyIdx]?.state ?? null; },
    pushState: (st, _t, url) => {
      historyEntries.splice(historyIdx + 1);
      historyEntries.push({ state: st, url });
      historyIdx = historyEntries.length - 1;
    },
    replaceState: (st, _t, url) => {
      historyEntries[historyIdx] = { state: st, url };
    },
    back: () => {
      if (historyIdx > 0) {
        historyIdx--;
        if (ctx.__s4bExports && typeof ctx.__s4bExports.onPopState === 'function') {
          ctx.__s4bExports.onPopState({ state: historyEntries[historyIdx]?.state ?? null });
        }
      }
    },
    go: (delta) => {
      historyIdx = Math.max(0, Math.min(historyEntries.length - 1, historyIdx + delta));
      if (ctx.__s4bExports && typeof ctx.__s4bExports.onPopState === 'function') {
        ctx.__s4bExports.onPopState({ state: historyEntries[historyIdx]?.state ?? null });
      }
    }
  };

  let cmdPaletteOpened = 0;

  const ctx = {
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { protocol: 'http:', href: 'http://127.0.0.1:18420/#cat=video', hash: '#cat=video', pathname: '/', search: '' },
    history: mockHistory,
    window: {
      addEventListener: (ev, fn) => {
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev).push(fn);
      }
    },
    document: {
      activeElement: null,
      getElementById: (id) => elements.get(id) || dynamicInputs.get(id) || null,
      querySelector: (sel) => {
        const m = String(sel).match(/\[data-vid-card-id="([^"]+)"\]/);
        if (!m) return null;
        return cardDomMap.get(m[1]) || null;
      },
      createElement: () => {
        const holder = {
          _html: '',
          set innerHTML(v) { this._html = String(v); },
          get firstElementChild() { return { html: this._html }; }
        };
        return holder;
      },
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      }
    },
    PORTAL_META: { localToken: 'tok-s4b-demo' },
    USER_MARKS: Object.create(null),
    ITEMS_BY_ID: new Map(),
    TOTAL_OFFLINE_ITEMS: 0,
    ICONS: {
      play: '<i/>', film: '<i/>', filmSm: '<i/>', folderOpen: '<i/>', note: '<i/>',
      copy: '<i/>', hardDrive: '<i/>', fileTextSm: '<i/>', grid: '<i/>', list: '<i/>'
    },
    state: {
      serverOnline: true,
      serverBase: 'http://127.0.0.1:18420',
      serverCapabilities: ['videos'],
      activeCategory: 'video',
      videoView: 'studio',
      showOfflineDrives: true,
      mobileSidebarOpen: false,
      players: { video: { label: 'mpv.net', available: true, hashMismatch: false } }
    },
    $main,
    $cmdDialog: { open: false },
    $dialog: { open: false },
    $execDialog: { open: false },
    $adoptDialog: { open: false },
    $settingsDlg: { open: false },
    $programDiffModal: { open: false },
    $drawerBackdrop: { hidden: true },
    $search: { value: '', focus: () => {}, select: () => {} },
    $clearBtn: { classList: { remove: () => {} } },
    loreState: { open: false },
    mangaState: { open: false },
    galleryState: { lbOpen: false },
    photoState: { lbOpen: false },
    audioState: { popOpen: false, current: null },
    bookReaderState: { open: false, lightboxOpen: false },
    musicState: { immOpen: false },
    isApplyingHash: false,
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatBytes: (b) => `${Math.round(Number(b || 0) / (1024 * 1024))} MB`,
    winNaturalCompare: (a, b) => String(a || '').localeCompare(String(b || ''), 'zh-Hans-CN', { numeric: true }),
    apiHeaders: (isJson) => (isJson ? { 'Content-Type': 'application/json', 'X-Portal-Token': 'tok-s4b-demo' } : { 'X-Portal-Token': 'tok-s4b-demo' }),
    isEffectiveMark: (m) => Boolean(m && (m.status !== 'unwatched' || m.starred || m.rating || m.note || (m.tags && m.tags.length) || m.lastPosition || m.openCount)),
    rebuildSearchForWorkKey: () => {},
    createSkeletonDelayGuard: () => ({ arm: () => {}, disarm: () => {} }),
    showToast: (msg) => toasts.push(String(msg)),
    copyText: async (txt, msg) => { copiedTexts.push(txt); toasts.push(msg || 'copied'); },
    getPlayerLabel: (slot) => (slot === 'video' ? 'mpv.net' : slot),
    applyPlayersStatus: (p) => appliedPlayers.push(p),
    isDriveOffline: () => false,
    driveClass: (d) => (d === 'F' ? 'drive-f' : (d === 'G' ? 'drive-g' : '')),
    renderOfflineToggleBtn: () => '',
    buildHashFromState: () => '#cat=video',
    onHashChange: () => {},
    onRouteChange: () => {},
    openCommandPalette: () => { cmdPaletteOpened++; },
    closeCommandPalette: () => {},
    closeMobileSidebar: () => {},
    toggleSidebarCollapsed: () => {},
    fetch: fetchImpl
  };

  const refreshNoticeCode = slice('function refreshStageNotice(result) {', '$rescanBtn.addEventListener');
  const overlayStackCode = slice('// ================= 全站浮层分层历史栈', 'function syncHash(pushHistory)');
  const popStateCode = slice('function onPopState(e) {', 'let detailReqSeq = 0;');
  const videoCode = slice(
    '// ================= V3.1 影视工作台（Video Studio）双画幅高清封面墙 =================',
    '// 初始化标题、主题与 URL Hash 路由状态'
  );

  vm.createContext(ctx);
  vm.runInContext(
    refreshNoticeCode + '\n' + overlayStackCode + '\n' + popStateCode + '\n' + videoCode +
    '\n;globalThis.__s4bExports = { videoState, overlayHistoryStack, onPopState, refreshStageNotice, rebuildVideoWorkMaps, openVideoWorkDetail, closeVideoDetail, openVideoLightbox, closeVideoLightbox, openVideoEditDialog, closeVideoEditDialog, openVideoNoteDialog, closeVideoNoteDialog, patchVideoWorkInState, syncVideoMarkInState, buildVideoCoverUrl, buildVideoAvatarUrl, buildVideoStreamUrl, buildVideoExternalLinks, getFilteredVideoWorks, renderVideoStudio };',
    ctx
  );

  return {
    exports: ctx.__s4bExports,
    elements,
    dynamicInputs,
    cardDomMap,
    toasts,
    appliedPlayers,
    copiedTexts,
    historyEntries,
    getHistoryIdx: () => historyIdx,
    getCmdPaletteOpened: () => cmdPaletteOpened,
    dispatchDocKeydown: async (keyOpts) => {
      for (const fn of (docListeners.get('keydown') || [])) {
        await fn(Object.assign({ preventDefault: () => {} }, keyOpts));
      }
    },
    triggerBrowserBack: () => {
      if (historyIdx > 0) historyIdx--;
      const st = historyEntries[historyIdx]?.state ?? null;
      ctx.__s4bExports.onPopState({ state: st });
    },
    $vidDlg,
    $vidEditDlg,
    $vidLbDlg,
    $vidLbPlayer,
    $vidNoteDlg
  };
}

test('S4b 前端 VM/DOM 回归：详情抽屉（在线多季+离线降级）、mpv.net 播放与 409 校验兜底、轻预览灯箱释流、换封/重抽帧热刷、追番标记、侧键逐层退栈与刷新告警', async () => {
  const animeWork = {
    id: 'vid-anime-demo',
    workKey: 'work:video:动漫:星海奇旅',
    section: 'anime',
    sectionLabel: '动漫',
    aspect: 'poster',
    entryKind: 'dir',
    mediaKind: 'work',
    diskUid: 'disk-primary',
    drive: 'A',
    relPath: '2.影视/3.动漫/星海奇旅',
    rawName: '星海奇旅',
    title: '星海奇旅',
    originalTitle: 'Star Voyage',
    year: 2024,
    rating: 9.1,
    genres: ['科幻', '冒险'],
    directors: ['导演甲'],
    actors: ['声优乙'],
    description: '第一段测试简介。' + '剧情展开非常精彩。'.repeat(20),
    sizeBytes: 12 * 1024 * 1024 * 1024,
    episodeCount: 3,
    extraCount: 1,
    seasonCount: 2,
    primaryVideoRelPath: '2.影视/3.动漫/星海奇旅/Season 1/EP01.mp4',
    primaryVideoExt: '.mp4',
    browserPlayable: true,
    hasSubtitles: true,
    hasDanmaku: true,
    hasBdmv: true,
    hasCover: true,
    coverHash: 'aaaa1111bbbb2222cccc',
    coverExt: '.jpg',
    fanartHash: 'ffff9999eeee8888dddd',
    fanartExt: '.jpg',
    manualLocked: false,
    offline: false
  };

  const offlineMovie = {
    id: 'vid-movie-offline',
    workKey: 'work:video:电影:远方来信',
    section: 'movie',
    sectionLabel: '电影',
    aspect: 'poster',
    entryKind: 'dir',
    mediaKind: 'work',
    diskUid: 'disk-overflow',
    drive: 'B',
    relPath: '1.电影/远方来信 (2020)',
    rawName: '远方来信 (2020)',
    title: '远方来信',
    year: 2020,
    description: '离线电影简介应照常展示',
    sizeBytes: 8 * 1024 * 1024 * 1024,
    episodeCount: 1,
    extraCount: 0,
    seasonCount: 1,
    primaryVideoRelPath: '1.电影/远方来信 (2020)/main.mkv',
    primaryVideoExt: '.mkv',
    browserPlayable: false,
    hasCover: true,
    coverHash: '1234abcd5678ef012345',
    coverExt: '.jpg',
    offline: true
  };

  const detailPayload = {
    offline: false,
    totalEpisodes: 3,
    totalExtras: 1,
    seasons: [
      {
        label: 'Season 1',
        count: 2,
        episodes: [
          {
            id: 'vep-s1e1',
            relPath: '2.影视/3.动漫/星海奇旅/Season 1/EP01.mp4',
            name: '第 01 话 启程',
            rawName: 'EP01.mp4',
            ext: '.mp4',
            sizeBytes: 512 * 1024 * 1024,
            browserPlayable: true,
            danmaku: [{ name: 'EP01.xml', relPath: '2.影视/3.动漫/星海奇旅/Season 1/EP01.xml' }],
            subtitles: [{ name: 'EP01.chs.ass', relPath: '2.影视/3.动漫/星海奇旅/Season 1/EP01.chs.ass' }]
          },
          {
            id: 'vep-s1e2',
            relPath: '2.影视/3.动漫/星海奇旅/Season 1/EP02.mp4',
            name: '第 02 话 跃迁',
            rawName: 'EP02.mp4',
            ext: '.mp4',
            sizeBytes: 540 * 1024 * 1024,
            browserPlayable: true,
            danmaku: [],
            subtitles: []
          }
        ]
      },
      {
        label: 'Season 2',
        count: 1,
        episodes: [
          {
            id: 'vep-s2e1',
            relPath: '2.影视/3.动漫/星海奇旅/Season 2/EP01.mkv',
            name: '第二季第 01 话',
            rawName: 'EP01.mkv',
            ext: '.mkv',
            sizeBytes: 980 * 1024 * 1024,
            browserPlayable: false,
            danmaku: [],
            subtitles: []
          }
        ]
      }
    ],
    mainEpisodes: [],
    extras: [
      {
        id: 'vep-sp1',
        relPath: '2.影视/3.动漫/星海奇旅/SPs/NCOP.mp4',
        name: 'NCOP 无字幕片头',
        rawName: 'NCOP.mp4',
        ext: '.mp4',
        sizeBytes: 120 * 1024 * 1024,
        browserPlayable: true,
        danmaku: [],
        subtitles: []
      }
    ],
    bdmvEntries: [
      {
        id: 'vep-bdmv-1',
        relPath: '2.影视/3.动漫/星海奇旅/Disc1/BDMV/STREAM/00001.m2ts',
        name: 'Disc1 (BDMV 蓝光原盘)',
        sizeBytes: 4096 * 1024 * 1024,
        isBdmv: true,
        m2tsCount: 12
      }
    ],
    companionNotes: [
      { relPath: '2.影视/3.动漫/星海奇旅/考据说明.txt', name: '考据说明.txt', ext: '.txt' }
    ]
  };
  detailPayload.mainEpisodes = detailPayload.seasons.flatMap((s) => s.episodes);

  const calls = [];
  let openMode = 'ok';
  let currentWorkState = structuredClone(animeWork);
  let currentMarkState = {
    status: 'unwatched',
    starred: false,
    rating: null,
    tags: [],
    note: '',
    lastPosition: null,
    openCount: 0,
    updatedAtMs: 100
  };

  const vmEnv = bootVideoFrontendVm(async (url, opts = {}) => {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: u, method: opts.method || 'GET', body });

    if (u.includes('/api/videos/detail')) {
      if (u.includes(offlineMovie.id)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            work: offlineMovie,
            detail: { offline: true, seasons: [], mainEpisodes: [], extras: [], bdmvEntries: [], companionNotes: [], totalEpisodes: 1, totalExtras: 0 },
            mark: null
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, work: currentWorkState, detail: detailPayload, mark: currentMarkState })
      };
    }

    if (u.includes('/api/videos/subtitle')) {
      return { ok: true, status: 200, text: async () => '【考据】本集致敬经典科幻设定。' };
    }

    if (u.includes('/api/videos/open')) {
      if (openMode === 'hash_mismatch') {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            ok: false,
            code: 'PLAYER_HASH_MISMATCH',
            error: 'mpv.net 校验值变化',
            players: { video: { label: 'mpv.net', available: false, hashMismatch: true } }
          })
        };
      }
      if (openMode === 'offline') {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: '目标硬盘当前离线' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          action: body.action,
          playerLabel: 'mpv.net',
          companions: { danmaku: ['EP01.xml'], subtitles: ['EP01.chs.ass'] },
          detail: { launched: true }
        })
      };
    }

    if (u.includes('/api/videos/mark')) {
      currentMarkState = Object.assign({}, currentMarkState, {
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.starred !== undefined ? { starred: body.starred } : {}),
        ...(body.rating !== undefined ? { rating: body.rating } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.lastPosition ? { lastPosition: Object.assign({}, currentMarkState.lastPosition || {}, body.lastPosition) } : {}),
        ...(body.touchOpen ? { openCount: (currentMarkState.openCount || 0) + 1, lastOpenedAtMs: Date.now() } : {}),
        updatedAtMs: Date.now() + 10
      });
      return { ok: true, status: 200, json: async () => ({ ok: true, workKey: body.workKey, mark: currentMarkState }) };
    }

    if (u.includes('/api/videos/cover/upload')) {
      currentWorkState = Object.assign({}, currentWorkState, {
        hasCover: true,
        coverHash: '99887766554433221100',
        coverExt: '.jpg',
        coverSource: 'manual-url',
        manualLocked: true
      });
      return { ok: true, status: 200, json: async () => ({ ok: true, coverHash: currentWorkState.coverHash, work: currentWorkState }) };
    }

    if (u.includes('/api/videos/cover/extract-frame')) {
      const nextHash = body.seekSec === 90
        ? 'feedface009000900090'
        : (body.frameIndex === 0 ? 'frame000000000000000' : 'frame111111111111111');
      currentWorkState = Object.assign({}, currentWorkState, {
        hasCover: true,
        coverHash: nextHash,
        coverExt: '.jpg',
        coverSource: 'manual-frame',
        manualLocked: true
      });
      return { ok: true, status: 200, json: async () => ({ ok: true, coverHash: nextHash, seekSec: body.seekSec ?? (body.frameIndex === 0 ? 18 : 45), work: currentWorkState }) };
    }

    if (u.includes('/api/videos/metadata')) {
      if (body.reset) {
        currentWorkState = Object.assign({}, animeWork, { manualLocked: false });
      } else {
        currentWorkState = Object.assign({}, currentWorkState, {
          title: body.title || currentWorkState.title,
          description: body.description ?? currentWorkState.description,
          manualLocked: true
        });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, work: currentWorkState }) };
    }

    throw new Error('Unexpected fetch url: ' + u);
  });

  const { exports: ex, $vidDlg, $vidEditDlg, $vidLbDlg, $vidLbPlayer, $vidNoteDlg, elements, dynamicInputs, cardDomMap, toasts, appliedPlayers } = vmEnv;
  const stackKeys = () => Array.from(ex.overlayHistoryStack, (x) => x.key);
  ex.videoState.ffmpegAvailable = true;
  ex.videoState.data = { stats: { totalWorks: 2, withCoverCount: 2 }, sections: [], groups: [], works: [animeWork, offlineMovie] };
  ex.videoState.lastFilteredWorks = [animeWork, offlineMovie];
  ex.rebuildVideoWorkMaps();

  // 注册模拟卡片 DOM，验证 patchVideoWorkInState / syncVideoMarkInState 原地替换
  let latestCardHtml = '';
  cardDomMap.set(animeWork.id, {
    replaceWith: (nextEl) => { latestCardHtml = nextEl.html; }
  });

  // 1) 打开在线多季作品详情抽屉：验证封面、柔光、多季 Tab、分集、特典展开、考据文档只读查看
  ex.openVideoWorkDetail(animeWork.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal($vidDlg.open, true);
  assert.deepEqual(stackKeys(), ['video-detail']);
  const dlgHtml1 = elements.get('vidDlgBody').innerHTML;
  assert.match(dlgHtml1, /vid-detail-backdrop/, '应渲染顶部柔光氛围背景');
  assert.match(dlgHtml1, /Season 1/);
  assert.match(dlgHtml1, /Season 2/);
  assert.match(dlgHtml1, /第 01 话 启程/);
  assert.match(dlgHtml1, /弹幕/);
  assert.match(dlgHtml1, /BDMV 蓝光原盘/);
  assert.match(dlgHtml1, /考据说明\.txt/);

  // 切到 Season 2 与展开特典
  await $vidDlg.dispatch('click', makeClickEvent({ '[data-vid-season]': { dataset: { vidSeason: 'Season 2' } } }));
  assert.match(elements.get('vidDlgBody').innerHTML, /第二季第 01 话/);
  await $vidDlg.dispatch('click', makeClickEvent({ '#vidDlgToggleExtrasBtn': {} }));
  assert.match(elements.get('vidDlgBody').innerHTML, /NCOP 无字幕片头/);

  // 点击伴随考据文档 -> 弹出只读文本查看器（双层叠栈）
  await $vidDlg.dispatch('click', makeClickEvent({
    '[data-vid-open-note]': { dataset: { vidOpenNote: '2.影视/3.动漫/星海奇旅/考据说明.txt', vidNoteName: '考据说明.txt' } }
  }));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal($vidNoteDlg.open, true);
  assert.match(elements.get('vidNotePre').textContent, /致敬经典科幻设定/);
  assert.deepEqual(stackKeys(), ['video-detail', 'video-note']);
  // 鼠标后退侧键先关考据弹窗，不误关详情抽屉
  vmEnv.triggerBrowserBack();
  assert.equal($vidNoteDlg.open, false);
  assert.equal($vidDlg.open, true);
  assert.deepEqual(stackKeys(), ['video-detail']);

  // 2) 点击分集播放 -> /api/videos/open + 伴随弹幕提示 + 自动记录进度；再验证 409 PLAYER_HASH_MISMATCH
  const epPlayTarget = { dataset: { vidEpPlay: 'vep-s1e1', vidEpRel: detailPayload.seasons[0].episodes[0].relPath, vidEpLabel: '第 01 话 启程' }, disabled: false };
  await $vidDlg.dispatch('click', makeClickEvent({ '[data-vid-ep-play]': epPlayTarget }));
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(calls.some((c) => c.url.includes('/api/videos/open') && c.body.episodeId === 'vep-s1e1'));
  assert.ok(calls.some((c) => c.url.includes('/api/videos/mark') && c.body.touchOpen === true && c.body.lastPosition.episodeId === 'vep-s1e1'));
  assert.ok(toasts.some((t) => t.includes('1 个伴随弹幕') && t.includes('1 个外挂字幕')));

  openMode = 'hash_mismatch';
  await $vidDlg.dispatch('click', makeClickEvent({ '[data-vid-ep-play]': epPlayTarget }));
  assert.equal(appliedPlayers.length, 1);
  assert.ok(toasts.some((t) => t.includes('信任新版播放器')));
  openMode = 'ok';

  // 3) 页内 <video> 轻预览灯箱：打开 -> 弹幕提示 -> Ctrl+K 守卫拦截 -> 关闭自动保存进度并释放流连接
  ex.openVideoLightbox(animeWork.id, 'vep-s1e1');
  assert.equal($vidLbDlg.open, true);
  assert.match($vidLbPlayer.src, /\/api\/videos\/stream\?id=vid-anime-demo&ep=vep-s1e1&token=tok-s4b-demo/);
  assert.match(elements.get('vidLbSub').innerHTML, /检测到本地 XML 弹幕/);
  assert.deepEqual(stackKeys(), ['video-detail', 'video-lightbox']);

  // Ctrl+K 在轻预览灯箱打开时必须被 blockedByFullscreen 拦截
  await vmEnv.dispatchDocKeydown({ ctrlKey: true, key: 'k' });
  assert.equal(vmEnv.getCmdPaletteOpened(), 0, '轻预览灯箱打开时 Ctrl+K 不得弹出命令面板');

  $vidLbPlayer.currentTime = 42.5;
  $vidLbPlayer.duration = 120;
  ex.closeVideoLightbox();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal($vidLbDlg.open, false);
  assert.equal(ex.videoState.lightboxWorkId, '');
  assert.ok($vidLbPlayer.pauseCalls >= 1, '关闭灯箱必须 pause() 停止播放');
  assert.ok($vidLbPlayer.removedAttrs.includes('src'), '关闭灯箱必须移除 src 释放 HTTP Range 流连接');
  assert.ok($vidLbPlayer.loadCalls >= 2, '关闭灯箱必须调用 load() 重置媒体管线');
  assert.ok(calls.some((c) => c.url.includes('/api/videos/mark') && c.body.lastPosition?.currentTimeSec === 42.5 && c.body.lastPosition?.durationSec === 120));

  // 4) 网页一键换封 / ffmpeg 循环重抽帧 / 编辑简介 + overlayHistoryStack 逐层返回 + 热刷新卡片 URL 破缓存
  ex.openVideoEditDialog(animeWork.id, 'cover');
  assert.equal($vidEditDlg.open, true);
  assert.deepEqual(stackKeys(), ['video-detail', 'video-edit']);

  // 4a. 贴链接换封
  dynamicInputs.set('vidEditCoverUrlInput', { value: 'https://example.com/poster-new.jpg' });
  await $vidEditDlg.dispatch('click', makeClickEvent({ '#vidEditApplyUrlBtn': {} }));
  assert.ok(calls.some((c) => c.url.includes('/api/videos/cover/upload') && c.body.imageUrl === 'https://example.com/poster-new.jpg'));
  assert.match(latestCardHtml, /v=998877665544/, '换封后卡片 DOM 应原地热更新并带新 coverHash 破缓存参数');

  // 4b. 连续点击两次 ffmpeg 换一帧封面（验证 frameIndex 0 -> 1 循环递增）
  await $vidEditDlg.dispatch('click', makeClickEvent({ '#vidEditNextFrameBtn': {} }));
  await $vidEditDlg.dispatch('click', makeClickEvent({ '#vidEditNextFrameBtn': {} }));
  const frameCalls = calls.filter((c) => c.url.includes('/api/videos/cover/extract-frame'));
  assert.equal(frameCalls.length, 2);
  assert.equal(frameCalls[0].body.frameIndex, 0);
  assert.equal(frameCalls[1].body.frameIndex, 1);
  assert.match(latestCardHtml, /v=frame1111111/);

  // 4c. 自定义秒数 01:30 抽帧 -> 解析为 seekSec = 90
  dynamicInputs.set('vidEditSeekInput', { value: '01:30' });
  await $vidEditDlg.dispatch('click', makeClickEvent({ '#vidEditSeekFrameBtn': {} }));
  const seekCall = calls.filter((c) => c.url.includes('/api/videos/cover/extract-frame')).at(-1);
  assert.equal(seekCall.body.seekSec, 90);
  assert.match(latestCardHtml, /v=feedface0090/);

  // 4d. 切到编辑资料 Tab 保存并锁定，再测试恢复默认（reset: true）
  await $vidEditDlg.dispatch('click', makeClickEvent({ '[data-vid-edit-tab]': { dataset: { vidEditTab: 'meta' } } }));
  dynamicInputs.set('vidEditTitleInput', { value: '星海奇旅·精校译名' });
  dynamicInputs.set('vidEditOrigTitleInput', { value: 'Star Voyage' });
  dynamicInputs.set('vidEditYearInput', { value: '2024' });
  dynamicInputs.set('vidEditRatingInput', { value: '9.4' });
  dynamicInputs.set('vidEditGenresInput', { value: '科幻、冒险' });
  dynamicInputs.set('vidEditDirectorsInput', { value: '导演甲' });
  dynamicInputs.set('vidEditActorsInput', { value: '声优乙' });
  dynamicInputs.set('vidEditDescInput', { value: '用户手写修订简介' });
  await $vidEditDlg.dispatch('click', makeClickEvent({ '#vidEditSaveMetaBtn': {} }));
  assert.ok(calls.some((c) => c.url.includes('/api/videos/metadata') && c.body.title === '星海奇旅·精校译名'));
  assert.equal(elements.get('vidDlgTitle').textContent, '星海奇旅·精校译名');
  assert.match(latestCardHtml, /星海奇旅·精校译名/);

  await $vidEditDlg.dispatch('click', makeClickEvent({ '#vidEditResetMetaBtn': {} }));
  assert.ok(calls.some((c) => c.url.includes('/api/videos/metadata') && c.body.reset === true));
  assert.equal(elements.get('vidDlgTitle').textContent, '星海奇旅');

  // 4e. 侧键逐层返回：先关编辑弹窗，再保留详情抽屉
  vmEnv.triggerBrowserBack();
  assert.equal($vidEditDlg.open, false);
  assert.equal($vidDlg.open, true);
  assert.deepEqual(stackKeys(), ['video-detail']);

  // 5) 追番标记 POST /api/videos/mark（状态/星标/快捷标签想看）同步刷新卡片
  await $vidDlg.dispatch('click', makeClickEvent({ '[data-vid-dlg-status]': { dataset: { vidDlgStatus: 'completed' } } }));
  await $vidDlg.dispatch('click', makeClickEvent({ '#vidDlgStarBtn': {} }));
  await $vidDlg.dispatch('click', makeClickEvent({ '[data-vid-toggle-tag]': { dataset: { vidToggleTag: '想看' } } }));
  assert.match(latestCardHtml, /已看/);
  assert.match(latestCardHtml, /is-star/);
  assert.ok(currentMarkState.tags.includes('想看'));

  // 5b) 上下部快速切换：从在线动漫切至下一部离线电影，验证离线优雅降级
  await elements.get('vidDlgNextBtn').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ex.videoState.detailWorkId, offlineMovie.id);
  const offHtml = elements.get('vidDlgBody').innerHTML;
  assert.match(offHtml, /硬盘未连接（离线浏览态）/);
  assert.match(offHtml, /\/api\/videos\/cover\?id=vid-movie-offline/);
  assert.match(offHtml, /id="vidDlgPlayBtn"[^>]*disabled/);
  assert.match(offHtml, /id="vidDlgRevealBtn"[^>]*disabled/);

  // 再次侧键关闭详情抽屉，栈彻底归零
  vmEnv.triggerBrowserBack();
  assert.equal($vidDlg.open, false);
  assert.equal(ex.overlayHistoryStack.length, 0);

  // 6) refreshStageNotice 透传 videoMetadataWarning 与 stages.videos 阶段名称
  const noticeTxt = ex.refreshStageNotice({
    ok: true,
    stages: { videos: { status: 'failed', error: '索引暂忙' } },
    primarySync: {
      bookMetadataWarning: 'book-metadata 待修复',
      videoMetadataWarning: 'video-metadata.json 校验异常，已保留原件'
    }
  });
  assert.match(noticeTxt, /影视（索引暂忙）未完成/);
  assert.match(noticeTxt, /文学资料提醒：book-metadata 待修复/);
  assert.match(noticeTxt, /影视资料提醒：video-metadata\.json 校验异常，已保留原件/);
});

// ============================================================================
// V3.2-S1：影视封面与元数据外置（metadataRelDir）、auxFolderNames 防误扫、
// 以及 sync-home.mjs 外置目录 <-> 本机 data/ 双向无损同步
// ============================================================================

test('V3.2-S1: video.metadataRelDir 合法外置 / 非法路径回退 / 无盘身份证主场回退', () => {
  const rootTmp = makeTempDir('lib-videos-v32-paths-');
  const fakeDisk = path.join(rootTmp, 'portable-disk');
  const primaryPortal = path.join(fakeDisk, '0.个人图书馆门户');
  const localPortal = path.join(rootTmp, 'local-appdata', 'PersonalLibraryPortal');
  fs.mkdirSync(path.join(primaryPortal, 'data'), { recursive: true });
  fs.mkdirSync(path.join(localPortal, 'data'), { recursive: true });

  try {
    const extCfg = {
      video: {
        metadataRelDir: '2.影视/7.影视缓存目录',
        auxFolderNames: ['7.影视缓存目录']
      }
    };

    // 1) 父目录无 .library-disk.json -> 本机常驻主场必须自动回退至本地 data/
    const localRes = resolveVideoMetaStoragePaths(localPortal, extCfg);
    assert.equal(localRes.external, false);
    assert.equal(path.resolve(localRes.coversDir), path.resolve(localPortal, 'data', 'video-covers'));
    assert.equal(path.resolve(localRes.metadataFile), path.resolve(localPortal, 'data', 'video-metadata.json'));

    const primaryWithoutId = resolveVideoMetaStoragePaths(primaryPortal, extCfg);
    assert.equal(primaryWithoutId.external, false);

    // 2) 写入 .library-disk.json 硬盘身份证后 -> 合法相对路径启用外置
    writeJsonFile(path.join(fakeDisk, '.library-disk.json'), { diskUid: 'disk-ext-test', role: 'primary' });
    const primaryRes = resolveVideoMetaStoragePaths(primaryPortal, extCfg);
    assert.equal(primaryRes.external, true);
    const expectedBase = path.join(fakeDisk, '2.影视', '7.影视缓存目录');
    assert.equal(path.resolve(primaryRes.baseDir), path.resolve(expectedBase));
    assert.equal(path.resolve(primaryRes.coversDir), path.resolve(expectedBase, 'video-covers'));
    assert.equal(path.resolve(primaryRes.metadataFile), path.resolve(expectedBase, 'video-metadata.json'));

    // 未显式传 config 时应从 <portalRoot>/config.json 自动读取
    writeJsonFile(path.join(primaryPortal, 'config.json'), extCfg);
    const autoReadRes = resolveVideoMetaStoragePaths(primaryPortal);
    assert.equal(autoReadRes.external, true);
    assert.equal(path.resolve(autoReadRes.coversDir), path.resolve(expectedBase, 'video-covers'));

    // 3) 非法绝对路径、盘符路径、UNC 路径、路径穿越与非法字符全部安全回退本地 data/
    const badRelCases = [
      '../escape',
      '2.影视/../../escape',
      'Z:\\2.影视\\cache',
      'C:/video-cache',
      '/abs/unix/path',
      '\\\\server\\share\\cache',
      '2.影视/bad:name',
      '2.影视/bad*name',
      './same-dir'
    ];
    for (const badRel of badRelCases) {
      const badRes = resolveVideoMetaStoragePaths(primaryPortal, { video: { metadataRelDir: badRel } });
      assert.equal(badRes.external, false, `非法 metadataRelDir "${badRel}" 必须回退本地 data/`);
      assert.equal(path.resolve(badRes.coversDir), path.resolve(primaryPortal, 'data', 'video-covers'));
    }

    // 4) getVideoConfig / folderMatchesVideoAuxNames / isVideoAuxRelPath 基础校验
    const vCfg = getVideoConfig(extCfg);
    assert.equal(vCfg.metadataRelDir, '2.影视/7.影视缓存目录');
    assert.deepEqual(vCfg.auxFolderNames, ['7.影视缓存目录']);
    assert.equal(folderMatchesVideoAuxNames('7.影视缓存目录', vCfg.auxFolderNames), true);
    assert.equal(folderMatchesVideoAuxNames('影视缓存目录', vCfg.auxFolderNames), true);
    assert.equal(folderMatchesVideoAuxNames('1.电影', vCfg.auxFolderNames), false);
    assert.equal(isVideoAuxRelPath('2.影视/7.影视缓存目录/sample.mp4', extCfg), true);
    assert.equal(isVideoAuxRelPath('2.影视/1.电影/正常片/movie.mp4', extCfg), false);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('V3.2-S1: video.auxFolderNames 全链路防误扫（即使未配置 privacy.excludeNames 且含 .mp4/.nfo/.txt 也不入影视索引与全馆索引）', async () => {
  const sb = createVideoPortalSandbox('lib-videos-v32-aux-');
  try {
    const auxDirName = '7.视频缓存资料';
    const auxDir = path.join(sb.diskA, '2.影视', auxDirName);
    // 在辅助缓存目录内放入 .mp4 / .nfo / .txt / 封面图与子目录，验证全链路 0 误扫
    writeFileDeep(path.join(auxDir, 'decoy-video.mp4'), Buffer.alloc(512, 0xaa));
    writeFileDeep(path.join(auxDir, 'movie.nfo'), '<movie><title>不应入库</title></movie>');
    writeFileDeep(path.join(auxDir, 'readme-cache.txt'), '外置缓存说明');
    writeFileDeep(path.join(auxDir, 'video-covers', 'abcdef0123456789abcd.jpg'), makeFakeJpegBuffer(300, 450));
    writeFileDeep(path.join(auxDir, 'nested-sub', 'deep.mkv'), Buffer.alloc(256, 0xbb));
    // 同时在某作品子目录内放入同名辅助夹（不带序号前缀测试 stripOrderPrefix 匹配）
    writeFileDeep(path.join(sb.diskA, '2.影视', '3.动漫', '星际物语', '视频缓存资料', 'fake-ep.mp4'), Buffer.alloc(256, 0xcc));

    // 刻意不将 auxDirName 加入 privacy.excludeNames，单独验证 video.auxFolderNames + video.metadataRelDir 过滤
    const cfg = structuredClone(sb.config);
    cfg.video = {
      metadataRelDir: `2.影视/${auxDirName}`,
      auxFolderNames: [auxDirName]
    };
    writeJsonFile(path.join(sb.portalRoot, 'config.json'), cfg);

    const mounts = new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]);
    const vidIdx = await scanVideosIndex({
      config: cfg,
      portalRoot: sb.portalRoot,
      mounts,
      writeToDisk: true,
      skipHiddenCheck: true
    });

    assert.equal(
      vidIdx.works.some((w) => String(w.relPath || '').includes(auxDirName) || String(w.rawName || '').includes('decoy')),
      false,
      '影视索引 videos-index.json 绝不可包含 video.auxFolderNames 目录或内部 .mp4/.nfo/.txt'
    );
    assert.equal(vidIdx.works.length, 5, '有效影视作品数量应维持 5 项不受辅助目录干扰');

    // 验证作品详情展开也过滤嵌套的同名辅助夹，不把 fake-ep.mp4 扫入分集
    const animeWork = vidIdx.works.find((w) => w.rawName === '星际物语');
    assert.ok(animeWork);
    const animeDetail = await inspectVideoWorkDetail(animeWork, { config: cfg, mounts, skipHiddenCheck: true });
    assert.equal(animeDetail.totalEpisodes, 2, '作品内同名辅助夹里的 fake-ep.mp4 不得混入正片分集');

    // 验证 resolveVideoWorkDiskPath 拒绝直接解析辅助目录内路径
    assert.equal(
      resolveVideoWorkDiskPath(sb.uidA, `2.影视/${auxDirName}/decoy-video.mp4`, { config: cfg, mounts }),
      null,
      'resolveVideoWorkDiskPath 必须拒绝解析辅助缓存目录内文件'
    );

    // 验证全馆扫描 scan.mjs（library-index.json / 目录树 / Ctrl+K 搜索数据源）同样 0 条误扫
    const scanRes = await runScan({
      portalRoot: sb.portalRoot,
      mountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      autoIssueIdentity: false
    });
    const allItems = scanRes.indexPayload.items || [];
    assert.equal(
      allItems.some((it) => String(it.relPath || '').includes(auxDirName) || String(it.rawName || '').includes('decoy')),
      false,
      '全馆扫描 library-index.json 绝不可包含 video.auxFolderNames 目录及内部文件'
    );
  } finally {
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

test('V3.2-S1: sync-home.mjs 主盘外置目录 (video.metadataRelDir) <-> 本机 data/ 双向无损同步', async () => {
  const sb = createVideoPortalSandbox('lib-videos-v32-extsync-');
  const localHome = path.join(sb.rootTmp, 'local-appdata', 'PersonalLibraryPortal');

  try {
    const auxDirName = '7.视频缓存资料';
    const cfg = structuredClone(sb.config);
    cfg.privacy.excludeNames = [...cfg.privacy.excludeNames, auxDirName];
    cfg.video = {
      metadataRelDir: `2.影视/${auxDirName}`,
      auxFolderNames: [auxDirName]
    };
    writeJsonFile(path.join(sb.portalRoot, 'config.json'), cfg);

    // 确认主盘命中外置目录，本机主场回落本地 data/
    const peerPaths = resolveVideoMetaStoragePaths(sb.portalRoot, cfg);
    const localPaths = resolveVideoMetaStoragePaths(localHome, cfg);
    assert.equal(peerPaths.external, true);
    assert.equal(localPaths.external, false);
    assert.equal(
      path.resolve(peerPaths.coversDir),
      path.resolve(sb.diskA, '2.影视', auxDirName, 'video-covers')
    );
    assert.equal(
      path.resolve(localPaths.coversDir),
      path.resolve(localHome, 'data', 'video-covers')
    );

    // 1) 在主盘写入一条外置元数据与一张封面图 -> 必须落入外置目录而非 portal/data/
    const peerCov = saveVideoCoverToCache(sb.portalRoot, makeFakeJpegBuffer(400, 600), cfg);
    const keyPeer = 'work:video:电影:外置测试片A';
    writeVideoMetadataEntry(sb.portalRoot, keyPeer, {
      title: '外置测试片A',
      description: '写入主盘外置目录',
      coverHash: peerCov.hash,
      coverExt: peerCov.ext,
      coverSource: 'manual',
      manualLocked: true
    }, { config: cfg });

    assert.equal(fs.existsSync(path.join(peerPaths.coversDir, peerCov.fileName)), true);
    assert.equal(fs.existsSync(peerPaths.metadataFile), true);
    assert.equal(fs.existsSync(path.join(sb.portalRoot, 'data', 'video-covers')), false, '主盘启用外置后 portal/data/video-covers 不应被写入');
    assert.equal(fs.existsSync(path.join(sb.portalRoot, 'data', 'video-metadata.json')), false, '主盘启用外置后 portal/data/video-metadata.json 不应被写入');

    // 先跑一次主扫描与影视扫描，准备首次同步所需索引与 DB
    await runScan({
      portalRoot: sb.portalRoot,
      mountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      autoIssueIdentity: false
    });
    await scanVideosIndex({
      config: cfg,
      portalRoot: sb.portalRoot,
      mounts: new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]),
      writeToDisk: true,
      skipHiddenCheck: true
    });

    // 2) 首次部署（主盘外置目录 -> 本机 data/）
    const deployRes = deployCodeToLocalHome({ sourcePortalDir: sb.portalRoot, localHomeDir: localHome });
    assert.equal(deployRes.skipped, false);
    assert.ok(deployRes.videoCoversSynced.aToB >= 1);
    assert.equal(fs.existsSync(path.join(localPaths.coversDir, peerCov.fileName)), true);
    assert.equal(readVideoMetadataStore(localHome, cfg).entries[keyPeer]?.title, '外置测试片A');

    // 初始化本机 DB 与同步基线，以便测试完整双向 syncAndDeploy
    fs.copyFileSync(path.join(sb.portalRoot, 'data', 'library.db'), path.join(localHome, 'data', 'library.db'));

    // 3) 在本机新增一条元数据与一张新封面 -> 跑 syncAndDeploy 反向回写到主盘外置目录
    const localCov = saveVideoCoverToCache(localHome, makeFakePngBuffer(640, 360), cfg);
    const keyLocal = 'work:video:动漫:本机新片B';
    writeVideoMetadataEntry(localHome, keyLocal, {
      title: '本机新片B',
      description: '由本机写入后同步回主盘外置目录',
      coverHash: localCov.hash,
      coverExt: localCov.ext,
      coverSource: 'manual',
      manualLocked: true
    }, { config: cfg });

    const syncRes = await syncAndDeploy({
      sourcePortalDir: sb.portalRoot,
      localHomeDir: localHome,
      writeBackToPrimary: true,
      quiet: true,
      mounts: new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]),
      rawMountedDrives: [sb.mountA, sb.mountB]
    });
    assert.equal(syncRes.videoMetadataWarning, undefined);
    assert.equal(syncRes.deployRes.videoCoversSynced.bToA, 1, '本机新封面应双向回写至主盘外置目录');
    assert.equal(fs.existsSync(path.join(peerPaths.coversDir, localCov.fileName)), true);
    assert.equal(readVideoMetadataStore(sb.portalRoot, cfg).entries[keyLocal]?.title, '本机新片B');
    assert.equal(readVideoMetadataStore(localHome, cfg).entries[keyPeer]?.title, '外置测试片A');

    // 验证主盘 portal/data/ 始终保持清爽，绝不再生冗余残留
    assert.equal(fs.existsSync(path.join(sb.portalRoot, 'data', 'video-covers')), false);
    assert.equal(fs.existsSync(path.join(sb.portalRoot, 'data', 'video-metadata.json')), false);

    // 验证再次幂等同步零变更
    const covIdem = syncVideoCoversBidirectional(peerPaths.coversDir, localPaths.coversDir);
    assert.deepEqual(covIdem, { aToB: 0, bToA: 0 });
    const metaIdem = syncVideoMetadataBidirectional(peerPaths.metadataFile, localPaths.metadataFile);
    assert.equal(metaIdem.wroteA, false);
    assert.equal(metaIdem.wroteB, false);
  } finally {
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// V3.2-S2a 专项回归：avatarsDir/头像安全存储 + 头像双向同步 + parseNfoXml + Metadata Schema
// ============================================================================

test('V3.2-S2a: avatarsDir 路径解析、saveVideoAvatarFile/resolveSafeVideoAvatarFile 安全防穿越与头像双向同步', async () => {
  // 1) 空 fallback 补 avatarsDir: ''
  const emptyPaths = resolveVideoMetaStoragePaths('');
  assert.deepEqual(emptyPaths, { baseDir: '', coversDir: '', avatarsDir: '', metadataFile: '', external: false });

  const sb = createVideoPortalSandbox('lib-videos-v32-s2a-avatars-');
  try {
    const auxDirName = '7.影视缓存目录';
    const extRel = `2.影视/${auxDirName}`;
    const cfg = structuredClone(sb.config);
    cfg.privacy.excludeNames = [...cfg.privacy.excludeNames, auxDirName];
    cfg.video = { metadataRelDir: extRel, auxFolderNames: [auxDirName] };
    fs.writeFileSync(path.join(sb.portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');

    // 外置路径与本机主场路径均返回 avatarsDir
    const peerPaths = resolveVideoMetaStoragePaths(sb.portalRoot, cfg);
    assert.equal(peerPaths.external, true);
    assert.equal(peerPaths.avatarsDir, path.join(peerPaths.baseDir, 'video-avatars'));

    const localHome = path.join(sb.rootTmp, 'LocalHomeS2aAvatars');
    fs.mkdirSync(localHome, { recursive: true });
    const localPaths = resolveVideoMetaStoragePaths(localHome, cfg);
    assert.equal(localPaths.external, false);
    assert.equal(localPaths.avatarsDir, path.join(localHome, 'data', 'video-avatars'));

    // 2) 空目录与不存在目录调用 syncVideoCoversBidirectional 优雅跳过返回 { aToB: 0, bToA: 0 }
    assert.deepEqual(syncVideoCoversBidirectional(peerPaths.avatarsDir, localPaths.avatarsDir), { aToB: 0, bToA: 0 });
    fs.mkdirSync(peerPaths.avatarsDir, { recursive: true });
    assert.deepEqual(syncVideoCoversBidirectional(peerPaths.avatarsDir, localPaths.avatarsDir), { aToB: 0, bToA: 0 });
    assert.equal(fs.existsSync(localPaths.avatarsDir), false, '源目录为空时不应盲建多余空目标目录');

    // 3) saveVideoAvatarFile：魔数校验、SHA-256 前 20 位命名、幂等去重、4 MB 上限拦截
    const jpgBuf = makeFakeJpegBuffer(200, 200);
    const expectedHash = crypto.createHash('sha256').update(jpgBuf).digest('hex').slice(0, 20);
    const saved1 = saveVideoAvatarFile(sb.portalRoot, jpgBuf, cfg);
    const saved2 = saveVideoAvatarFile(sb.portalRoot, jpgBuf, cfg);
    assert.equal(saved1.hash, expectedHash);
    assert.equal(saved1.ext, '.jpg');
    assert.equal(saved1.fileName, `${expectedHash}.jpg`);
    assert.equal(saved2.filePath, saved1.filePath);
    assert.equal(fs.existsSync(path.join(peerPaths.avatarsDir, saved1.fileName)), true);

    assert.throws(
      () => saveVideoAvatarFile(sb.portalRoot, Buffer.from('<svg>' + 'x'.repeat(120) + '</svg>'), cfg),
      /仅支持有效/
    );
    assert.throws(
      () => saveVideoAvatarFile(sb.portalRoot, Buffer.alloc(32, 0xff), cfg),
      /数据无效|过小/
    );
    const overLimitJpg = Buffer.concat([makeFakeJpegBuffer(100, 100), Buffer.alloc(MAX_VIDEO_AVATAR_UPLOAD_BYTES, 0)]);
    assert.throws(
      () => saveVideoAvatarFile(sb.portalRoot, overLimitJpg, cfg),
      /4 MB/
    );

    // 4) resolveSafeVideoAvatarFile：合法定位、路径穿越拦截、非法扩展名拦截、超大文件拦截
    const okFile = resolveSafeVideoAvatarFile(sb.portalRoot, saved1.hash, saved1.ext, cfg);
    assert.ok(okFile && okFile.mime === 'image/jpeg' && okFile.sizeBytes === jpgBuf.length);
    assert.equal(resolveSafeVideoAvatarFile(sb.portalRoot, '../secret', '.jpg', cfg), null);
    assert.equal(resolveSafeVideoAvatarFile(sb.portalRoot, saved1.hash, '.svg', cfg), null);
    assert.equal(resolveSafeVideoAvatarFile(sb.portalRoot, 'short', '.jpg', cfg), null);
    const fakeBigHash = 'a'.repeat(20);
    fs.writeFileSync(path.join(peerPaths.avatarsDir, `${fakeBigHash}.jpg`), overLimitJpg);
    assert.equal(resolveSafeVideoAvatarFile(sb.portalRoot, fakeBigHash, '.jpg', cfg), null, '超过 4 MB 的头像应被安全拦截');
    fs.unlinkSync(path.join(peerPaths.avatarsDir, `${fakeBigHash}.jpg`));

    // 5) deployCodeToLocalHome + syncAndDeploy 双向同步 videoAvatarsSynced
    await runScan({
      portalRoot: sb.portalRoot,
      mountedDrives: [sb.mountA, sb.mountB],
      quiet: true,
      autoIssueIdentity: false
    });
    const deployRes = deployCodeToLocalHome({
      sourcePortalDir: sb.portalRoot,
      localHomeDir: localHome
    });
    assert.equal(deployRes.videoAvatarsSynced.aToB, 1);
    assert.equal(deployRes.videoAvatarsSynced.bToA, 0);
    assert.ok(resolveSafeVideoAvatarFile(localHome, saved1.hash, saved1.ext, cfg));

    fs.copyFileSync(path.join(sb.portalRoot, 'data', 'library.db'), path.join(localHome, 'data', 'library.db'));
    const pngAvatar = saveVideoAvatarFile(localHome, makeFakePngBuffer(180, 180), cfg);
    const syncRes = await syncAndDeploy({
      sourcePortalDir: sb.portalRoot,
      localHomeDir: localHome,
      writeBackToPrimary: true,
      quiet: true,
      mounts: new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]),
      rawMountedDrives: [sb.mountA, sb.mountB]
    });
    assert.equal(syncRes.deployRes.videoAvatarsSynced.bToA, 1, '本机新头像应双向回写至主盘外置目录');
    assert.ok(resolveSafeVideoAvatarFile(sb.portalRoot, pngAvatar.hash, pngAvatar.ext, cfg));
  } finally {
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

test('V3.2-S2a: parseNfoXml 剥离 <tag>、中英文类型规范映射与新增 8 个详情字段', () => {
  const richXml = `<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <title>银翼杀手 2049</title>
  <originaltitle>Blade Runner 2049</originaltitle>
  <tagline>More human than human is our motto.</tagline>
  <premiered>2017-10-06</premiered>
  <country>United States / Canada</country>
  <country>英国</country>
  <mpaa>US:PG-13 / US:Rated PG-13</mpaa>
  <ratings>
    <rating name="imdb" max="10" default="true"><value>8.04</value><votes>654,321</votes></rating>
    <rating name="themoviedb" max="10" default="false"><value>7.6</value><votes>12000</votes></rating>
    <rating name="douban" max="10"><value>8.3</value><votes>320000</votes></rating>
    <rating name="rotten" max="100"><value>88</value><votes>400</votes></rating>
    <rating name="metacritic" max="100"><value>81</value><votes>54</votes></rating>
    <rating name="extra_ignored" max="10"><value>9.5</value><votes>10</votes></rating>
  </ratings>
  <genre>Sci-Fi</genre>
  <genre>Science Fiction</genre>
  <genre>Drama</genre>
  <genre>Mystery</genre>
  <genre>Sci-Fi &amp; Fantasy</genre>
  <genre>War &amp; Politics</genre>
  <genre>Sports</genre>
  <genre>Comedy</genre>
  <genre>Action</genre>
  <genre>Horror</genre>
  <tag>反乌托邦杂碎标签绝不能进genres</tag>
  <tag>4K原盘收藏</tag>
  <credits>汉普顿·范彻</credits>
  <credits>迈克尔·格林</credits>
  <director>丹尼斯·维伦纽瓦</director>
  <studio>Alcon Entertainment</studio>
  <actor>
    <name>瑞恩·高斯林</name>
    <role>Officer K</role>
    <thumb>https://image.tmdb.org/t/p/w185/gosling.jpg</thumb>
  </actor>
  <actor>
    <name>哈里森·福特</name>
    <role>Rick Deckard</role>
    <thumb>file:///C:/Windows/win.ini</thumb>
  </actor>
  <actor>
    <name>安娜·德·阿玛斯</name>
    <role>Joi</role>
    <thumb>javascript:alert(1)</thumb>
  </actor>
  <source>REMUX</source>
  <fileinfo>
    <streamdetails>
      <video>
        <codec>hevc</codec>
        <width>3840</width>
        <height>2160</height>
        <hdrtype>dolbyvision</hdrtype>
        <framerate>23.976</framerate>
      </video>
      <audio><codec>truehd</codec><channels>8</channels><language>eng</language></audio>
      <audio><codec>dts-hd ma</codec><channels>6</channels><language>jpn</language></audio>
      <audio><codec>ac3</codec><channels>6</channels><language>chi</language></audio>
      <audio><codec>aac</codec><channels>2</channels><language>eng</language></audio>
      <audio><codec>flac</codec><channels>2</channels><language>jpn</language></audio>
      <audio><codec>opus</codec><channels>2</channels><language>fre</language></audio>
      <audio><codec>mp3</codec><channels>2</channels><language>ger</language></audio>
      <subtitle><language>chi</language></subtitle>
      <subtitle><language>eng</language></subtitle>
      <subtitle><language>chi</language></subtitle>
      <subtitle><language>jpn</language></subtitle>
    </streamdetails>
  </fileinfo>
</movie>`;

  const parsed = parseNfoXml(richXml);
  assert.equal(parsed.tagline, 'More human than human is our motto.');
  assert.equal(parsed.premiered, '2017-10-06');
  assert.equal(parsed.year, 2017);
  assert.deepEqual(parsed.country, ['United States', 'Canada', '英国']);
  assert.equal(parsed.mpaa, 'PG-13');
  assert.deepEqual(parsed.writers, ['汉普顿·范彻', '迈克尔·格林']);

  // 剥离 <tag> + 英文中文化 + 去重限 8 项
  assert.equal(parsed.genres.length, 8);
  assert.deepEqual(parsed.genres, ['科幻', '剧情', '悬疑', '科幻奇幻', '战争政治', '运动', '喜剧', '动作']);
  assert.ok(!parsed.genres.some((g) => g.includes('杂碎') || g.includes('4K')));
  assert.deepEqual(
    normalizeVideoGenres(['Comedy', 'Romance', '赛博朋克', 'Sci-Fi', '科幻', 'Documentary', 'Musical', 'Reality', 'Talk', 'Kids']),
    ['喜剧', '爱情', '赛博朋克', '科幻', '纪录片', '歌舞', '真人秀', '脱口秀']
  );

  // ratings 最多 5 条 + 顶层 rating 兼容
  assert.equal(parsed.rating, 8);
  assert.equal(parsed.ratings.length, 5);
  assert.deepEqual(parsed.ratings[0], { source: 'imdb', value: 8, votes: 654321, isDefault: true });
  assert.equal(parsed.ratings[3].value, 8.8);

  // cast 仅放行 http(s):// + actors 保留兼容
  assert.equal(parsed.cast.length, 3);
  assert.deepEqual(parsed.cast[0], { name: '瑞恩·高斯林', role: 'Officer K', avatarUrl: 'https://image.tmdb.org/t/p/w185/gosling.jpg' });
  assert.equal(parsed.cast[1].avatarUrl, '', 'file:// 头像链接必须被拦截');
  assert.equal(parsed.cast[2].avatarUrl, '', 'javascript: 头像链接必须被拦截');
  assert.deepEqual(parsed.actors, ['瑞恩·高斯林', '哈里森·福特', '安娜·德·阿玛斯']);

  // mediaInfo：分辨率/编码/HDR/帧率/audioTracks(<=6)/subtitleLangs 去重/sourceType
  assert.ok(parsed.mediaInfo);
  assert.equal(parsed.mediaInfo.resolution, '4K');
  assert.equal(parsed.mediaInfo.width, 3840);
  assert.equal(parsed.mediaInfo.height, 2160);
  assert.equal(parsed.mediaInfo.videoCodec, 'HEVC');
  assert.equal(parsed.mediaInfo.hdr, 'Dolby Vision');
  assert.equal(parsed.mediaInfo.fps, 23.976);
  assert.equal(parsed.mediaInfo.sourceType, 'REMUX');
  assert.equal(parsed.mediaInfo.audioTracks.length, 6);
  assert.deepEqual(parsed.mediaInfo.audioTracks[0], { codec: 'TrueHD', channels: 8, language: 'eng' });
  assert.deepEqual(parsed.mediaInfo.audioTracks[1], { codec: 'DTS-HD MA', channels: 6, language: 'jpn' });
  assert.deepEqual(parsed.mediaInfo.subtitleLangs, ['chi', 'eng', 'jpn']);
});

test('V3.2-S2a: video-metadata Schema 1.0.0 扩展校验、LWW 兼容老记录与主索引零膨胀防线', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-v32-s2a-meta-'));
  try {
    const portalA = path.join(tmpDir, 'portalA');
    const portalB = path.join(tmpDir, 'portalB');
    fs.mkdirSync(path.join(portalA, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalB, 'data'), { recursive: true });

    const workKeyNew = 'work:video:动漫:葬送的芙莉莲';
    const workKeyLegacy = 'work:video:电影:阿基拉 (1988)';

    // 1) 在 portalA 写入一条老格式记录（缺省全部 18 个新增字段）
    const legacyFile = path.join(portalA, 'data', 'video-metadata.json');
    fs.writeFileSync(legacyFile, JSON.stringify({
      schemaVersion: VIDEO_METADATA_SCHEMA,
      updatedAtMs: 1700000001000,
      entries: {
        [workKeyLegacy]: {
          title: '阿基拉',
          originalTitle: 'AKIRA',
          rating: 7.8,
          genres: ['科幻', '末日'],
          directors: ['大友克洋'],
          coverHash: '578227cda4d035b1fb0b',
          coverExt: '.jpg',
          updatedAtMs: 1700000001000
        }
      }
    }, null, 2), 'utf8');
    const loadedLegacy = readVideoMetadataStore(portalA);
    assert.equal(loadedLegacy.schemaVersion, '1.0.0');
    assert.equal(loadedLegacy.entries[workKeyLegacy].title, '阿基拉');

    // 2) 在 portalB 写入包含全部 18 个新增字段的新记录，验证清洗与上限裁切
    const cast15 = Array.from({ length: 15 }, (_, i) => ({
      name: `声优${i + 1}`,
      role: `角色${i + 1}`,
      avatarHash: `${'a'.repeat(18)}${String(i).padStart(2, '0')}`,
      avatarExt: '.jpg'
    }));
    const stills6 = Array.from({ length: 6 }, (_, i) => ({
      hash: `${'b'.repeat(18)}${String(i).padStart(2, '0')}`,
      ext: '.jpg'
    }));
    const ratings5 = [
      { source: 'bangumi', value: 8.6, votes: 22000, isDefault: true },
      { source: 'imdb', value: 8.9, votes: 54000, isDefault: false },
      { source: 'themoviedb', value: 8.8, votes: 1800, isDefault: false },
      { source: 'douban', value: 9.5, votes: 150000, isDefault: false },
      { source: 'mal', value: 9.3, votes: 400000, isDefault: false }
    ];
    const savedNew = writeVideoMetadataEntry(portalB, workKeyNew, {
      title: '葬送的芙莉莲',
      tagline: '在勇者逝去之后开启的漫长旅途',
      premiered: '2023-09-29',
      country: ['日本'],
      mpaa: 'US:TV-14',
      writers: ['铃木智寻'],
      studios: ['MADHOUSE'],
      ratings: ratings5,
      cast: cast15,
      staff: [{ role: '原作', name: '山田钟人' }, { role: '监督', name: '斋藤圭一郎' }],
      mediaInfo: {
        resolution: '1080p', width: 1920, height: 1080, videoCodec: 'hevc', hdr: '', fps: 23.976,
        audioTracks: [{ codec: 'flac', channels: 2, language: 'jpn' }],
        subtitleLangs: ['chi', 'jpn'],
        sourceType: 'BluRay'
      },
      stills: stills6,
      episodeTotal: 28,
      broadcastSeason: '2023年10月',
      pubDate: '2023-09-29',
      danmakuCount: 123456,
      biliOwner: '哔哩哔哩番剧',
      biliPages: 28,
      mediaProbeFingerprint: { sizeBytes: 104857600, mtimeMs: 1700000123456 },
      fanartHash: 'c'.repeat(20),
      fanartExt: '.jpg'
    });
    assert.equal(savedNew.cast.length, 12, 'cast 应截断至最多 12 位');
    assert.equal(savedNew.stills.length, 4, 'stills 应截断至最多 4 张');
    assert.equal(savedNew.ratings.length, 5);
    assert.equal(savedNew.mpaa, 'TV-14');
    assert.equal(savedNew.mediaInfo.videoCodec, 'HEVC');
    assert.deepEqual(savedNew.mediaProbeFingerprint, { sizeBytes: 104857600, mtimeMs: 1700000123456 });

    // 3) 双向 LWW 合并新老记录 + 交换律校验
    const syncRes = syncVideoMetadataFiles(
      path.join(portalA, 'data', 'video-metadata.json'),
      path.join(portalB, 'data', 'video-metadata.json')
    );
    assert.equal(syncRes.merged, 2);
    const mergedA = readVideoMetadataStore(portalA);
    assert.equal(mergedA.entries[workKeyLegacy].title, '阿基拉');
    assert.equal(mergedA.entries[workKeyNew].broadcastSeason, '2023年10月');
    assert.equal(mergedA.entries[workKeyNew].cast.length, 12);

    const entryOld = { ...mergedA.entries[workKeyLegacy], updatedAtMs: 100 };
    const entryRich = { ...mergedA.entries[workKeyNew], updatedAtMs: 200 };
    assert.deepEqual(chooseVideoMetadataEntry(entryOld, entryRich), chooseVideoMetadataEntry(entryRich, entryOld));

    // 4) 防膨胀铁律：主索引融合 mergeVideoExternalMetadata / mergeVideoMetadataIntoWork 绝不塞入重型明细
    assert.equal(mergeVideoMetadataIntoWork, mergeVideoExternalMetadata);
    const card = mergeVideoMetadataIntoWork({
      workKey: workKeyNew,
      title: '芙莉莲',
      genres: ['Fantasy'],
      hasNfo: false,
      cast: [{ name: '残留应剥离' }],
      audioTracks: [{ codec: 'AAC' }]
    }, mergedA.entries[workKeyNew]);
    assert.equal(card.tagline, '在勇者逝去之后开启的漫长旅途');
    assert.equal(card.premiered, '2023-09-29');
    assert.deepEqual(card.country, ['日本']);
    assert.equal(card.mpaa, 'TV-14');
    assert.deepEqual(card.studios, ['MADHOUSE']);
    assert.deepEqual(card.writers, ['铃木智寻']);
    assert.equal(card.ratings.length, 3, '主索引摘要卡 ratings 最多保留 3 条');
    assert.equal(card.ratings[0].source, 'bangumi');
    assert.equal(card.fanartHash, 'c'.repeat(20));
    assert.equal(card.pubDate, '2023-09-29');
    assert.equal(card.danmakuCount, 123456);
    assert.equal(card.episodeTotal, 28);
    assert.equal(card.broadcastSeason, '2023年10月');
    assert.equal(card.biliOwner, '哔哩哔哩番剧');
    assert.equal(card.cast, undefined, '主索引严禁包含完整 cast');
    assert.equal(card.staff, undefined, '主索引严禁包含 staff');
    assert.equal(card.stills, undefined, '主索引严禁包含 stills');
    assert.equal(card.mediaInfo, undefined, '主索引严禁包含 mediaInfo');
    assert.equal(card.audioTracks, undefined, '主索引严禁包含 audioTracks');
    assert.equal(card.biliPages, undefined, '主索引严禁包含 biliPages');
    assert.equal(card.mediaProbeFingerprint, undefined, '主索引严禁包含 mediaProbeFingerprint');

    // 5) 非法新字段类型应被 validateVideoMetadata 拒绝
    const badPortal = path.join(tmpDir, 'badPortal');
    fs.mkdirSync(path.join(badPortal, 'data'), { recursive: true });
    fs.writeFileSync(path.join(badPortal, 'data', 'video-metadata.json'), JSON.stringify({
      schemaVersion: VIDEO_METADATA_SCHEMA,
      updatedAtMs: 1,
      entries: {
        [workKeyNew]: { title: 'x', mediaProbeFingerprint: { sizeBytes: -1, mtimeMs: 10 }, updatedAtMs: 1 }
      }
    }), 'utf8');
    assert.throws(() => readVideoMetadataStore(badPortal), /结构异常/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// V3.2-S2b 专项回归：ffprobe 体检、规格徽章、字幕/版本标签、本地推荐与详情融合
// ============================================================================

test('V3.2-S2b: probeVideoMediaInfo 实探合成视频与异常/缺失优雅返回 null', () => {
  const tmpDir = makeTempDir('lib-videos-v32-s2b-probe-');
  try {
    // 1) 不存在路径 / 目录 / 损坏文件 / 无效 ffprobe 路径均返回 null
    assert.equal(probeVideoMediaInfo(path.join(tmpDir, 'missing.mp4')), null);
    assert.equal(probeVideoMediaInfo(tmpDir), null);
    const brokenFile = path.join(tmpDir, 'broken.mp4');
    fs.writeFileSync(brokenFile, 'not-a-valid-video-stream', 'utf8');
    assert.equal(probeVideoMediaInfo(brokenFile), null);
    assert.equal(probeVideoMediaInfo(brokenFile, { ffprobeExe: path.join(tmpDir, 'no-such-ffprobe.exe') }), null);

    // 2) 用本机 ffmpeg 合成 1 秒 1920x1080 60fps H.264 + AAC(jpn) 测试视频实探
    const ffmpeg = resolveFfmpegExe();
    assert.ok(ffmpeg, '本机应能探测到 ffmpeg 以执行 S2b ffprobe 实探测试');
    const sampleMp4 = path.join(tmpDir, 'sample-1080p-60fps.mp4');
    execFileSync(
      ffmpeg,
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ac', '2',
        '-metadata:s:a:0', 'language=jpn',
        sampleMp4
      ],
      { stdio: 'ignore', timeout: 20000, windowsHide: true }
    );

    const probed = probeVideoMediaInfo(sampleMp4, { timeoutMs: 8000 });
    assert.ok(probed, 'probeVideoMediaInfo 应对合法合成视频返回结构体');
    assert.equal(probed.resolution, '1080p');
    assert.equal(probed.width, 1920);
    assert.equal(probed.height, 1080);
    assert.equal(probed.videoCodec, 'H.264');
    assert.equal(probed.hdr, '');
    assert.ok(probed.fps >= 59 && probed.fps <= 61, `fps 应接近 60，实得 ${probed.fps}`);
    assert.ok(Number.isInteger(probed.durationSeconds) && probed.durationSeconds >= 1);
    assert.equal(probed.audioTracks.length, 1);
    assert.deepEqual(probed.audioTracks[0], { codec: 'AAC', channels: 2, language: 'jpn' });
    assert.deepEqual(probed.subtitleLangs, []);
    assert.equal(probed.sourceType, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V3.2-S2b: buildMediaBadges 优先级/去重/7 枚上限与主索引 6 枚稀疏挂载', () => {
  const fullMedia = {
    resolution: '4K',
    width: 3840,
    height: 2160,
    videoCodec: 'HEVC',
    hdr: 'Dolby Vision',
    fps: 60,
    audioTracks: [
      { codec: 'AAC', channels: 2, language: 'eng' },
      { codec: 'TrueHD Atmos', channels: 8, language: 'eng' }
    ],
    subtitleLangs: ['chi', 'eng'],
    sourceType: 'REMUX'
  };
  const workWithAll = {
    hasBdmv: true,
    hasSubtitles: true,
    hasAssSubtitle: true,
    hasDanmaku: true
  };
  const badges7 = buildMediaBadges(fullMedia, workWithAll);
  assert.equal(badges7.length, 7, '最多保留 7 枚硬件规格徽章');
  assert.deepEqual(badges7, ['4K UHD', 'BDMV 原盘', '60fps', '杜比视界', 'HEVC', 'TrueHD Atmos 7.1', '外挂 ASS']);
  assert.equal(new Set(badges7).size, badges7.length, '徽章必须去重');

  const dtsFlac = buildMediaBadges(
    {
      resolution: '8K',
      videoCodec: 'AV1',
      hdr: 'HDR10+',
      fps: 120,
      sourceType: 'REMUX',
      audioTracks: [{ codec: 'DTS-HD MA', channels: 8, language: 'jpn' }]
    },
    { hasSubtitles: true, hasDanmaku: true }
  );
  assert.deepEqual(dtsFlac, ['8K', 'REMUX', '120fps', 'HDR10+', 'AV1', 'DTS-HD MA 7.1', '外挂字幕']);

  const flacOnly = buildMediaBadges(
    { resolution: '1080p', videoCodec: 'H.264', hdr: 'HLG', fps: 23.976, audioTracks: [{ codec: 'FLAC', channels: 2, language: 'jpn' }] },
    { hasDanmaku: true }
  );
  assert.deepEqual(flacOnly, ['1080P', 'HLG', 'FLAC', '含弹幕']);

  // 主索引摘要卡最多稀疏挂载 6 枚 mediaBadges，严禁泄漏 mediaInfo / audioTracks
  const summaryCard = mergeVideoExternalMetadata(
    { workKey: 'work:video:badge-test', title: '测试片', hasBdmv: true, hasSubtitles: true, hasDanmaku: true },
    { mediaInfo: fullMedia, updatedAtMs: 1000 }
  );
  assert.ok(Array.isArray(summaryCard.mediaBadges));
  assert.equal(summaryCard.mediaBadges.length, 6, '主索引摘要卡 mediaBadges 最多 6 枚');
  assert.equal(summaryCard.mediaInfo, undefined);
  assert.equal(summaryCard.audioTracks, undefined);
});

test('V3.2-S2b: detectSubtitleTags & detectEpisodeEditionTags 覆盖《86》原盘 vs 60fps 场景', () => {
  assert.deepEqual(detectSubtitleTags('86 -Eighty Six- [01].JPSC.ass'), ['简中', '双语', '特效ASS']);
  assert.deepEqual(detectSubtitleTags('86 -Eighty Six- [01].JPTC.srt'), ['繁中', '双语', 'SRT']);
  assert.deepEqual(detectSubtitleTags('Movie.2024.简繁双语.vtt'), ['简繁', '双语', 'VTT']);
  assert.deepEqual(detectSubtitleTags('Anime.E01.jpn.ass'), ['日文', '特效ASS']);
  assert.deepEqual(detectSubtitleTags('Film.2024.eng.srt'), ['英文', 'SRT']);
  assert.ok(detectSubtitleTags('Movie.chs.cht.eng.jpn.ass').length <= 3);

  // 《86》蓝光压制 vs 60fps 补帧版 vs 原盘 vs 4K REMUX 杜比视界
  assert.deepEqual(
    detectEpisodeEditionTags('[VCB-Studio] 86 -Eighty Six- [01][Ma10p_1080p][x265_flac].mkv'),
    ['1080P', 'Hi10P', 'FLAC']
  );
  assert.deepEqual(
    detectEpisodeEditionTags('86 -Eighty Six- S01E01 4K 60fps HDR 补帧版.mp4'),
    ['4K', '60fps', 'HDR']
  );
  assert.deepEqual(
    detectEpisodeEditionTags('86 -Eighty Six- Vol.1 BDMV 原盘.m2ts'),
    ['原盘']
  );
  const fullEd = detectEpisodeEditionTags('Dune.2021.2160p.UHD.REMUX.DV.HDR10.Hi10P.FLAC.mkv');
  assert.equal(fullEd.length, 4, '版本标签最多 4 枚');
  assert.deepEqual(fullEd, ['4K', '杜比', 'HDR', 'REMUX']);
  assert.deepEqual(detectEpisodeEditionTags('Demo.1440p.2K.mp4'), ['2K']);
});

test('V3.2-S2b: computeRelatedVideoWorks 权重/reason/排除自身与 2,041 条规模 < 15ms 性能', () => {
  const target = {
    id: 'w-86-s1',
    workKey: 'work:video:86-s1',
    title: '86 -不存在的战区- 第一季',
    cleanTitle: '86 -不存在的战区- 第一季',
    section: 'anime',
    sectionLabel: '动漫',
    aspect: 'poster',
    year: 2021,
    rating: 9.1,
    directors: ['石井俊匡'],
    studios: ['A-1 Pictures'],
    uploader: '泛式',
    genres: ['科幻', '战争', '机战']
  };

  const candidates = [
    target, // 自身必须排除
    {
      id: 'w-86-s2', workKey: 'work:video:86-s2', title: '86 -不存在的战区- 第二季',
      cleanTitle: '86 -不存在的战区- 第二季', section: 'anime', sectionLabel: '动漫', aspect: 'poster',
      year: 2021, rating: 9.3, coverHash: 'a'.repeat(20), coverExt: '.jpg',
      directors: ['石井俊匡'], studios: ['A-1 Pictures'], genres: ['科幻', '机战']
    },
    {
      id: 'w-dir', workKey: 'work:video:dir', title: '同监督作品',
      cleanTitle: '同监督作品', section: 'anime', sectionLabel: '动漫', aspect: 'poster',
      year: 2020, rating: 8.2, directors: ['石井俊匡'], studios: ['MAPPA'], genres: ['日常']
    },
    {
      id: 'w-up', workKey: 'work:video:up', title: '泛式新番吐槽',
      cleanTitle: '泛式新番吐槽', section: 'collection', sectionLabel: '收藏视频', aspect: 'landscape',
      year: 2024, rating: 8.8, uploader: '泛式', genres: ['杂谈']
    },
    {
      id: 'w-studio', workKey: 'work:video:studio', title: '莉可丽丝',
      cleanTitle: '莉可丽丝', section: 'anime', sectionLabel: '动漫', aspect: 'poster',
      year: 2022, rating: 8.0, studios: ['A-1 Pictures'], genres: ['动作']
    },
    {
      id: 'w-genre', workKey: 'work:video:genre', title: '机动战士高达 闪光的哈萨维',
      cleanTitle: '机动战士高达 闪光的哈萨维', section: 'anime', sectionLabel: '动漫', aspect: 'poster',
      year: 2021, rating: 8.4, genres: ['科幻', '战争', '机战']
    },
    {
      id: 'w-unrelated', workKey: 'work:video:unrelated', title: '舌尖上的中国',
      cleanTitle: '舌尖上的中国', section: 'series', sectionLabel: '电视剧', aspect: 'poster',
      year: 2012, rating: 9.4, genres: ['纪录片', '美食']
    }
  ];

  // 扩容到 2,041 条模拟规模
  for (let i = candidates.length; i < 2041; i++) {
    candidates.push({
      id: `w-pad-${i}`,
      workKey: `work:video:pad-${i}`,
      title: `独立影片样本 ${i}`,
      cleanTitle: `独立影片样本 ${i}`,
      section: i % 2 === 0 ? 'movie' : 'collection',
      sectionLabel: i % 2 === 0 ? '电影' : '收藏视频',
      aspect: i % 2 === 0 ? 'poster' : 'landscape',
      year: 2000 + (i % 25),
      rating: 7.0,
      directors: [`导演${i}`],
      studios: [`公司${i % 80}`],
      genres: i % 97 === 0 ? ['科幻'] : ['纪录片']
    });
  }
  assert.equal(candidates.length, 2041);

  // 预热一次消除 V8 冷启动抖动后计时
  computeRelatedVideoWorks(target, candidates, 6);
  const t0 = performance.now();
  const rel = computeRelatedVideoWorks(target, candidates, 6);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 15, `2,041 条规模推荐耗时应 < 15ms，实测 ${elapsedMs.toFixed(2)}ms`);
  assert.equal(rel.length, 6);
  assert.ok(rel.every((item) => item.id !== target.id && item.workKey !== target.workKey), '必须排除自身');
  assert.equal(rel[0].id, 'w-86-s2');
  assert.equal(rel[0].reason, '同系列');
  assert.equal(rel[0].coverHash, 'a'.repeat(20));
  assert.equal(rel[0].coverExt, '.jpg');

  const reasonById = new Map(rel.map((r) => [r.id, r.reason]));
  assert.equal(reasonById.get('w-dir'), '同导演');
  assert.equal(reasonById.get('w-up'), '同 UP 主');
  assert.equal(reasonById.get('w-studio'), '同制作');
  assert.equal(reasonById.get('w-genre'), '相似题材');
  assert.equal(reasonById.has('w-unrelated'), false, '毫无交集的条目不得入选');
});

test('V3.2-S2b: formatCoverSourceLabel 映射与 getVideoWorkDetail 完整融合检查', async () => {
  assert.equal(formatCoverSourceLabel('local-poster'), '本地原封');
  assert.equal(formatCoverSourceLabel('bangumi'), 'Bangumi 官封');
  assert.equal(formatCoverSourceLabel('bilibili'), 'B 站原封');
  assert.equal(formatCoverSourceLabel('imdb'), 'IMDb');
  assert.equal(formatCoverSourceLabel('douban'), '豆瓣');
  assert.equal(formatCoverSourceLabel('wikipedia'), '维基百科');
  assert.equal(formatCoverSourceLabel('ffmpeg'), '自动抽帧');
  assert.equal(formatCoverSourceLabel('ffmpeg-frame'), '自动抽帧');
  assert.equal(formatCoverSourceLabel('manual'), '手动指定');
  assert.equal(formatCoverSourceLabel('upload'), '本地上传');
  assert.equal(formatCoverSourceLabel('url'), '网页换封');
  assert.equal(formatCoverSourceLabel(''), '');

  const sb = createVideoPortalSandbox('lib-videos-v32-s2b-detail-');
  try {
    const workDir = path.join(sb.diskA, '2.影视', '3.动漫', '86 -Eighty Six-');
    writeFileDeep(path.join(workDir, '[VCB-Studio] 86 -Eighty Six- [01][Ma10p_1080p][x265_flac].mkv'), 'v1');
    writeFileDeep(path.join(workDir, '[VCB-Studio] 86 -Eighty Six- [01][Ma10p_1080p][x265_flac].JPSC.ass'), '[Script Info]');
    writeFileDeep(path.join(workDir, '86 -Eighty Six- [02] 4K 60fps HDR.mp4'), 'v2');
    writeFileDeep(path.join(sb.diskA, '2.影视', '3.动漫', '86 -Eighty Six- 第二季', 'EP01.mkv'), 's2');

    const cfg = sb.config;
    const mounts = new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]);
    const idx = await scanVideosIndex({
      config: cfg,
      portalRoot: sb.portalRoot,
      mounts,
      writeToDisk: true,
      skipHiddenCheck: true,
      ingestLocalPosters: false
    });
    const w86 = idx.works.find((w) => w.rawName === '86 -Eighty Six-');
    assert.ok(w86);

    const metaEntry = {
      coverHash: 'b'.repeat(20),
      coverExt: '.jpg',
      coverSource: 'bangumi',
      studios: ['A-1 Pictures'],
      directors: ['石井俊匡'],
      cast: [{ name: '千叶翔也', role: '辛耶·诺赞', avatarHash: 'd'.repeat(20), avatarExt: '.jpg' }],
      staff: [{ role: '监督', name: '石井俊匡' }],
      stills: [{ hash: 'e'.repeat(20), ext: '.jpg' }],
      mediaInfo: {
        resolution: '4K',
        width: 3840,
        height: 2160,
        videoCodec: 'HEVC',
        hdr: 'HDR10',
        fps: 60,
        durationSeconds: 1440,
        audioTracks: [{ codec: 'FLAC', channels: 2, language: 'jpn' }],
        subtitleLangs: ['chi'],
        sourceType: 'REMUX'
      },
      updatedAtMs: Date.now()
    };

    // 使用扫描后自动缓存的 allWorks（无需显式传 allWorks）
    const det = await getVideoWorkDetail(w86, {
      config: cfg,
      mounts,
      skipHiddenCheck: true,
      metaEntry
    });

    assert.equal(det.offline, false);
    assert.equal(det.coverSourceLabel, 'Bangumi 官封');
    assert.equal(det.work.coverSourceLabel, 'Bangumi 官封');
    assert.equal(det.work.cast.length, 1);
    assert.equal(det.work.staff.length, 1);
    assert.equal(det.work.stills.length, 1);
    assert.equal(det.work.mediaInfo.durationSeconds, 1440);
    assert.deepEqual(det.mediaBadges, ['4K UHD', 'REMUX', '60fps', 'HDR10', 'HEVC', 'FLAC', '外挂 ASS']);
    assert.equal(det.mainEpisodes.length, 2);
    assert.deepEqual(det.mainEpisodes[0].editionTags, ['1080P', 'Hi10P', 'FLAC']);
    assert.equal(det.mainEpisodes[0].subtitles.length, 1);
    assert.deepEqual(det.mainEpisodes[0].subtitles[0].tags, ['简中', '双语', '特效ASS']);
    assert.equal(det.mainEpisodes[0].subtitles[0].kind, 'subtitle');
    assert.deepEqual(det.mainEpisodes[1].editionTags, ['4K', '60fps', 'HDR']);
    assert.ok(det.relatedWorks.some((r) => r.title.includes('第二季') && r.reason === '同系列'));

    // 离线降级时仍完整返回融合详情字段、mediaBadges、coverSourceLabel 与 relatedWorks
    const offlineDet = await getVideoWorkDetail(w86, {
      config: cfg,
      mounts: new Map(),
      skipHiddenCheck: true,
      metaEntry,
      allWorks: idx.works
    });
    assert.equal(offlineDet.offline, true);
    assert.equal(offlineDet.coverSourceLabel, 'Bangumi 官封');
    assert.equal(offlineDet.work.cast.length, 1);
    assert.ok(offlineDet.mediaBadges.includes('4K UHD'));
    assert.ok(offlineDet.relatedWorks.length >= 1);
  } finally {
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

test('V3.2-S4a: GET/HEAD /api/videos/avatar 完整安全门禁（鉴权/白名单/ETag 304/404/符号链接逃逸 403/魔数伪装 403/离线照样 200）', async () => {
  const sb = createVideoPortalSandbox('lib-videos-v32-s4a-avatar-');
  let onlineMounts = [sb.mountA, sb.mountB];
  const outsideDir = path.join(sb.rootTmp, 'outside-secret');
  fs.mkdirSync(outsideDir, { recursive: true });
  const pngBuf = makeFakePngBuffer(160, 160);
  const webpBuf = makeFakeWebpBuffer();
  const savedPng = saveVideoAvatarFile(sb.portalRoot, pngBuf, sb.config);
  const savedWebp = saveVideoAvatarFile(sb.portalRoot, webpBuf, sb.config);
  const { avatarsDir } = resolveVideoMetaStoragePaths(sb.portalRoot, sb.config);

  const token = getOrCreateLocalToken(sb.portalRoot);
  const srv = createServer({
    portalRoot: sb.portalRoot,
    port: 0,
    attrCheckRoots: [sb.rootTmp],
    mountedDrivesProvider: () => onlineMounts,
    syncPrimaryFn: async () => ({ primaryOnline: false })
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  let createdJunction = false;

  try {
    // 1) 无鉴权与跨站请求拦截（403）
    const rUnauth = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=${encodeURIComponent(savedPng.ext)}`);
    assert.equal(rUnauth.status, 403, '未携带同源 Referer 或 Token 访问 /api/videos/avatar 必须返回 403');
    assert.equal(rUnauth.headers.get('cross-origin-resource-policy'), 'same-origin');

    const rCrossOrigin = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=${encodeURIComponent(savedPng.ext)}`, {
      headers: { Origin: 'https://evil.example', Referer: 'https://evil.example/steal' }
    });
    assert.equal(rCrossOrigin.status, 403, '跨站 Origin/Referer 请求 /api/videos/avatar 必须返回 403');

    // 2) 正常 GET 200（支持 ?hash&ext=.png、?hash&ext=png 无前导点、?file=<hash>.webp 与同源 Referer）
    const rGet = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=${encodeURIComponent(savedPng.ext)}&token=${token}`);
    assert.equal(rGet.status, 200);
    assert.equal(rGet.headers.get('content-type'), 'image/png');
    assert.equal(Number(rGet.headers.get('content-length')), pngBuf.length);
    assert.equal(rGet.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(rGet.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rGet.headers.get('cache-control'), 'private, max-age=86400');
    const etag = rGet.headers.get('etag');
    assert.match(etag || '', /^"va-[a-f0-9]{12,40}-\d+-\d+"$/);
    const bodyBuf = Buffer.from(await rGet.arrayBuffer());
    assert.ok(bodyBuf.equals(pngBuf), 'GET /api/videos/avatar 返回内容必须与原图字节一致');

    const rNoDot = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=png&token=${token}`);
    assert.equal(rNoDot.status, 200);

    const rByFile = await fetch(`${base}/api/videos/avatar?file=${savedWebp.hash}${savedWebp.ext}&token=${token}`);
    assert.equal(rByFile.status, 200);
    assert.equal(rByFile.headers.get('content-type'), 'image/webp');

    const rSameOrigin = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=.png`, {
      headers: { Referer: `${base}/`, 'Sec-Fetch-Site': 'same-origin' }
    });
    assert.equal(rSameOrigin.status, 200, '同源 Referer 访问 /api/videos/avatar 应放行 200');

    // 3) HEAD 200 与 If-None-Match 304
    const rHead = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=.png&token=${token}`, { method: 'HEAD' });
    assert.equal(rHead.status, 200);
    assert.equal(rHead.headers.get('etag'), etag);
    assert.equal(rHead.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await rHead.arrayBuffer()).byteLength, 0);

    const r304 = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=.png&token=${token}`, {
      headers: { 'If-None-Match': etag }
    });
    assert.equal(r304.status, 304);

    // 4) 合法格式但文件缺失 -> 404
    const r404 = await fetch(`${base}/api/videos/avatar?hash=${'f'.repeat(20)}&ext=.webp&token=${token}`);
    assert.equal(r404.status, 404);

    // 5) 非法参数 / 路径穿越 / NTFS ADS / 空字节 / 非白名单扩展名 -> 400
    const badQueries = [
      '',
      `hash=${savedPng.hash}`,
      'ext=.png',
      'hash=../outside&ext=.png',
      'file=../../secret.png',
      'hash=aaaa/bbbbccccdddd&ext=.png',
      'file=sub\\aaaaaaaaaaaaaaaaaaaa.png',
      'hash=aaaaaaaaaaaaaaaaaaaa:ads&ext=.png',
      'hash=aaaaaaaaaaaaaaaaaaaa&ext=.png::$DATA',
      'file=aaaaaaaaaaaaaaaaaaaa.png:ads',
      'file=aaaaaaaaaaaaaaaaaaaa.png%00.jpg',
      'hash=aaaaaaaaaaaaaaaaaaaa&ext=.svg',
      'hash=aaaaaaaaaaaaaaaaaaaa&ext=.exe',
      'file=aaaaaaaaaaaaaaaaaaaa.html',
      'hash=short&ext=.png',
      `hash=${savedPng.hash}&ext=.png&file=evil.png`
    ];
    for (const qs of badQueries) {
      const rBad = await fetch(`${base}/api/videos/avatar?${qs}${qs ? '&' : ''}token=${token}`);
      assert.equal(rBad.status, 400, `非法参数 "${qs}" 必须被 400 拦截`);
    }

    // 6) 非图片魔数伪装文件 -> 403
    const fakeHash = '1'.repeat(20);
    fs.writeFileSync(path.join(avatarsDir, `${fakeHash}.jpg`), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const rFakeMagic = await fetch(`${base}/api/videos/avatar?hash=${fakeHash}&ext=.jpg&token=${token}`);
    assert.equal(rFakeMagic.status, 403, '伪装图片的非有效魔数头像文件必须返回 403');

    // 7) 外置媒体盘全部离线后，受管头像依然返回 200
    onlineMounts = [];
    await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });
    const rOffline = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=.png&token=${token}`);
    assert.equal(rOffline.status, 200, '拔盘离线状态下受管头像必须照常返回 200');
    assert.ok(Buffer.from(await rOffline.arrayBuffer()).equals(pngBuf));

    // 8) 符号链接逃逸拦截 -> 403（优先实测单文件 symlink，并始终实测目录 Junction 逃逸）
    const outsidePng = path.join(outsideDir, `${savedPng.hash}.png`);
    fs.writeFileSync(outsidePng, pngBuf);
    const symHash = '2'.repeat(20);
    const symFilePath = path.join(avatarsDir, `${symHash}.png`);
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(outsidePng, symFilePath, 'file');
      fileSymlinkCreated = true;
    } catch {}
    if (fileSymlinkCreated) {
      const rFileSym = await fetch(`${base}/api/videos/avatar?hash=${symHash}&ext=.png&token=${token}`);
      assert.equal(rFileSym.status, 403, '单文件符号链接逃逸头像必须返回 403');
      fs.unlinkSync(symFilePath);
    }

    // 将 avatarsDir 替换为指向外部目录的 NTFS Junction，realpath / lstat 门禁必须返回 403
    fs.rmSync(avatarsDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, avatarsDir, 'junction');
    createdJunction = true;
    const rJunc = await fetch(`${base}/api/videos/avatar?hash=${savedPng.hash}&ext=.png&token=${token}`);
    assert.equal(rJunc.status, 403, '头像缓存目录为符号链接/Junction 逃逸时必须返回 403');
  } finally {
    if (createdJunction) {
      try { fs.unlinkSync(avatarsDir); } catch {}
    }
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

test('V3.2-S4a: /api/videos/cover?kind=fanart 缓存回查与越界拦截 + /api/videos/detail 全量融合 + POST /api/videos/metadata 保留 V3.2 富化字段', async () => {
  const sb = createVideoPortalSandbox('lib-videos-v32-s4a-detail-');
  // 新增同系列续作验证 relatedWorks 推荐，并在星际物语内补充外挂 ASS 字幕验证 mediaBadges
  writeFileDeep(path.join(sb.diskA, '2.影视', '3.动漫', '星际物语 第二季', 'EP01.mkv'), 'season2-ep1');
  writeFileDeep(path.join(sb.diskA, '2.影视', '3.动漫', '星际物语', 'Season 1', 'EP01.JPSC.ass'), '[Script Info]\nTitle: Test');

  let onlineMounts = [sb.mountA, sb.mountB];
  await runScan({
    portalRoot: sb.portalRoot,
    mountedDrives: onlineMounts,
    quiet: true,
    autoIssueIdentity: false
  });
  await scanVideosIndex({
    config: sb.config,
    portalRoot: sb.portalRoot,
    mounts: new Map([[sb.uidA, sb.diskA], [sb.uidB, sb.diskB]]),
    writeToDisk: true,
    skipHiddenCheck: true
  });

  const fanartPng = makeFakePngBuffer(1280, 720);
  const savedFanart = saveVideoCoverToCache(sb.portalRoot, fanartPng, sb.config);
  const avatarPng = makeFakePngBuffer(180, 180);
  const savedAvatar = saveVideoAvatarFile(sb.portalRoot, avatarPng, sb.config);
  const { coversDir } = resolveVideoMetaStoragePaths(sb.portalRoot, sb.config);
  const outsideDir = path.join(sb.rootTmp, 'outside-covers');
  fs.mkdirSync(outsideDir, { recursive: true });
  let createdCoverJunction = false;

  const token = getOrCreateLocalToken(sb.portalRoot);
  const srv = createServer({
    portalRoot: sb.portalRoot,
    port: 0,
    attrCheckRoots: [sb.rootTmp],
    mountedDrivesProvider: () => onlineMounts,
    syncPrimaryFn: async () => ({ primaryOnline: false })
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'X-Portal-Token': token, 'Content-Type': 'application/json' };

  try {
    // 1) 初次拉取主索引（此时尚未写入 fanartHash 与 V3.2 富化字段）
    const rIdx0 = await fetch(`${base}/api/videos/index`, { headers: { 'X-Portal-Token': token } });
    assert.equal(rIdx0.status, 200);
    const jIdx0 = await rIdx0.json();
    const animeWork = jIdx0.index.works.find((w) => w.rawName === '星际物语');
    const movieWork = jIdx0.index.works.find((w) => w.rawName === '测试电影 (2024)');
    assert.ok(animeWork && movieWork);
    assert.ok(!animeWork.fanartHash, '初始主索引不应包含 fanartHash');

    // 2) 写入完整的 V3.2 外置富化元数据（模拟 S3 刮削器写入）
    const richPayload = {
      coverHash: savedFanart.hash,
      coverExt: savedFanart.ext,
      coverSource: 'bangumi',
      fanartHash: savedFanart.hash,
      fanartExt: savedFanart.ext,
      tagline: '跨越群星的终极守望',
      premiered: '2024-04-06',
      country: ['日本'],
      mpaa: 'TV-14',
      writers: ['大河内一楼'],
      studios: ['A-1 Pictures'],
      ratings: [
        { source: 'bangumi', value: 8.9, votes: 15230, isDefault: true },
        { source: 'tmdb', value: 8.6, votes: 4120, isDefault: false }
      ],
      cast: [
        { name: '千叶翔也', role: '男主角', avatarHash: savedAvatar.hash, avatarExt: savedAvatar.ext },
        { name: '长谷川育美', role: '女主角', avatarHash: '', avatarExt: '' }
      ],
      staff: [
        { role: '监督', name: '石井俊匡' },
        { role: '音乐', name: '泽野弘之' }
      ],
      stills: [{ hash: savedFanart.hash, ext: savedFanart.ext }],
      mediaInfo: {
        resolution: '4K',
        width: 3840,
        height: 2160,
        videoCodec: 'HEVC',
        hdr: 'HDR10',
        fps: 60,
        durationSeconds: 1440,
        audioTracks: [{ codec: 'TrueHD Atmos', channels: 8, language: 'jpn' }],
        subtitleLangs: ['chi', 'jpn'],
        sourceType: 'REMUX'
      },
      mediaProbeFingerprint: { sizeBytes: 123456789, mtimeMs: 1734567890123 },
      episodeTotal: 24,
      broadcastSeason: '2024年4月春番',
      pubDate: '2024-04-06',
      danmakuCount: 98765,
      biliOwner: '测试官方号',
      biliPages: 24,
      manualLocked: false
    };
    writeVideoMetadataEntry(sb.portalRoot, animeWork.workKey, richPayload, { config: sb.config });

    // 3) GET/HEAD /api/videos/cover?kind=fanart：外置缓存命中 200 + ETag 304 + 安全响应头
    const rFanHead = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(animeWork.id)}&kind=fanart&token=${token}`, { method: 'HEAD' });
    assert.equal(rFanHead.status, 200);
    assert.equal(rFanHead.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(rFanHead.headers.get('x-content-type-options'), 'nosniff');
    const fanEtag = rFanHead.headers.get('etag');
    assert.match(fanEtag || '', /^"vc-fanart-[a-f0-9]{12,40}-\d+-\d+"$/);

    const rFan304 = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(animeWork.id)}&kind=fanart&token=${token}`, {
      headers: { 'If-None-Match': fanEtag }
    });
    assert.equal(rFan304.status, 304);

    const rFanGet = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(animeWork.id)}&kind=fanart&token=${token}`);
    assert.equal(rFanGet.status, 200);
    assert.ok(Buffer.from(await rFanGet.arrayBuffer()).equals(fanartPng));

    // 4) GET /api/videos/detail 在线全量融合（work 含全部富化字段、detail 不重复塞 work、主索引仍严守零膨胀）
    const rDet = await fetch(`${base}/api/videos/detail?id=${encodeURIComponent(animeWork.id)}`, {
      headers: { 'X-Portal-Token': token }
    });
    assert.equal(rDet.status, 200);
    const jDet = await rDet.json();
    assert.equal(jDet.ok, true);
    assert.equal(jDet.detail.offline, false);
    assert.equal(jDet.detail.work, undefined, 'detail 不应冗余重复塞入第二份 work');
    assert.equal(jDet.detail.coverSourceLabel, 'Bangumi 官封');
    assert.equal(jDet.work.coverSourceLabel, 'Bangumi 官封');
    assert.equal(jDet.work.tagline, '跨越群星的终极守望');
    assert.equal(jDet.work.premiered, '2024-04-06');
    assert.deepEqual(jDet.work.country, ['日本']);
    assert.equal(jDet.work.mpaa, 'TV-14');
    assert.deepEqual(jDet.work.writers, ['大河内一楼']);
    assert.deepEqual(jDet.work.studios, ['A-1 Pictures']);
    assert.equal(jDet.work.ratings.length, 2);
    assert.equal(jDet.work.cast.length, 2);
    assert.equal(jDet.work.cast[0].avatarHash, savedAvatar.hash);
    assert.equal(jDet.work.staff.length, 2);
    assert.equal(jDet.work.stills.length, 1);
    assert.equal(jDet.work.mediaInfo.resolution, '4K');
    assert.equal(jDet.work.episodeTotal, 24);
    assert.equal(jDet.work.broadcastSeason, '2024年4月春番');
    assert.equal(jDet.work.biliPages, 24);
    assert.equal(jDet.work.fanartHash, savedFanart.hash);
    assert.ok(jDet.detail.mediaBadges.includes('4K UHD') && jDet.detail.mediaBadges.includes('HEVC') && jDet.detail.mediaBadges.includes('外挂 ASS'));
    assert.ok(jDet.detail.relatedWorks.some((r) => r.title.includes('第二季') && r.reason === '同系列'));

    // 联动验证：直接拿 detail 返回的 cast[0].avatarHash/avatarExt 请求 /api/videos/avatar -> 200
    const rCastAv = await fetch(
      `${base}/api/videos/avatar?hash=${encodeURIComponent(jDet.work.cast[0].avatarHash)}&ext=${encodeURIComponent(jDet.work.cast[0].avatarExt)}&token=${token}`
    );
    assert.equal(rCastAv.status, 200);

    // 确认 /api/videos/index 主索引严守防膨胀红线，不含重型明细字段
    const rIdx1 = await fetch(`${base}/api/videos/index`, { headers: { 'X-Portal-Token': token } });
    const jIdx1 = await rIdx1.json();
    const idxAnime = jIdx1.index.works.find((w) => w.id === animeWork.id);
    assert.equal(idxAnime.cast, undefined);
    assert.equal(idxAnime.staff, undefined);
    assert.equal(idxAnime.mediaInfo, undefined);
    assert.equal(idxAnime.biliPages, undefined);

    // 5) 拔盘离线双模式验证：fanart 依然 200，detail 优雅 offline: true 且完整保留全部富化字段与推荐
    onlineMounts = [];
    await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });

    const rFanOffline = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(animeWork.id)}&kind=fanart&token=${token}`);
    assert.equal(rFanOffline.status, 200, '离线拔盘状态下受管 fanart 封面必须照常 200');

    const rDetOffline = await fetch(`${base}/api/videos/detail?id=${encodeURIComponent(animeWork.id)}`, {
      headers: { 'X-Portal-Token': token }
    });
    assert.equal(rDetOffline.status, 200);
    const jDetOffline = await rDetOffline.json();
    assert.equal(jDetOffline.detail.offline, true);
    assert.equal(jDetOffline.work.tagline, '跨越群星的终极守望');
    assert.equal(jDetOffline.work.cast.length, 2);
    assert.equal(jDetOffline.work.mediaInfo.videoCodec, 'HEVC');
    assert.equal(jDetOffline.detail.coverSourceLabel, 'Bangumi 官封');
    assert.ok(jDetOffline.detail.mediaBadges.includes('4K UHD'));
    assert.ok(jDetOffline.detail.relatedWorks.some((r) => r.title.includes('第二季')));

    // 6) 恢复在线，验证 POST /api/videos/metadata 修改基础字段不丢失任何 V3.2 富化字段
    onlineMounts = [sb.mountA, sb.mountB];
    await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });

    const rMetaEdit = await fetch(`${base}/api/videos/metadata`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workId: animeWork.id,
        title: '星际物语·人工精修版',
        originalTitle: 'Star Chronicle',
        year: 2024,
        description: '人工精修后的完整简介内容',
        genres: ['科幻', '机战'],
        rating: 9.4,
        runtimeMinutes: 24,
        directors: ['石井俊匡'],
        actors: ['千叶翔也', '长谷川育美']
      })
    });
    assert.equal(rMetaEdit.status, 200);
    const jMetaEdit = await rMetaEdit.json();
    assert.equal(jMetaEdit.work.title, '星际物语·人工精修版');
    assert.equal(jMetaEdit.work.manualLocked, true);

    // 核查外置 video-metadata.json 中全部 V3.2 富化字段 100% 保留
    const persisted = readVideoMetadataStore(sb.portalRoot, sb.config).entries[animeWork.workKey];
    assert.equal(persisted.title, '星际物语·人工精修版');
    assert.equal(persisted.fanartHash, savedFanart.hash);
    assert.equal(persisted.fanartExt, savedFanart.ext);
    assert.equal(persisted.tagline, '跨越群星的终极守望');
    assert.equal(persisted.premiered, '2024-04-06');
    assert.deepEqual(persisted.country, ['日本']);
    assert.equal(persisted.mpaa, 'TV-14');
    assert.deepEqual(persisted.writers, ['大河内一楼']);
    assert.deepEqual(persisted.studios, ['A-1 Pictures']);
    assert.equal(persisted.ratings.length, 2);
    assert.equal(persisted.cast.length, 2);
    assert.equal(persisted.cast[0].avatarHash, savedAvatar.hash);
    assert.equal(persisted.staff.length, 2);
    assert.equal(persisted.stills.length, 1);
    assert.equal(persisted.mediaInfo.videoCodec, 'HEVC');
    assert.deepEqual(persisted.mediaProbeFingerprint, { sizeBytes: 123456789, mtimeMs: 1734567890123 });
    assert.equal(persisted.episodeTotal, 24);
    assert.equal(persisted.broadcastSeason, '2024年4月春番');
    assert.equal(persisted.pubDate, '2024-04-06');
    assert.equal(persisted.danmakuCount, 98765);
    assert.equal(persisted.biliOwner, '测试官方号');
    assert.equal(persisted.biliPages, 24);

    // 再经 POST /api/videos/cover/upload 替换 poster 封面后，fanart 与 V3.2 富化字段同样 100% 保留
    const newPosterPng = makeFakePngBuffer(400, 600);
    const rUpPoster = await fetch(`${base}/api/videos/cover/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workId: animeWork.id,
        dataUrl: `data:image/png;base64,${newPosterPng.toString('base64')}`
      })
    });
    assert.equal(rUpPoster.status, 200);
    const persistedAfterUp = readVideoMetadataStore(sb.portalRoot, sb.config).entries[animeWork.workKey];
    assert.equal(persistedAfterUp.fanartHash, savedFanart.hash);
    assert.equal(persistedAfterUp.cast[0].avatarHash, savedAvatar.hash);
    assert.equal(persistedAfterUp.mediaInfo.resolution, '4K');

    // 再调 /api/videos/detail 确认编辑后的基础字段 + V3.2 富化字段完整融合呈现
    const rDetAfterEdit = await fetch(`${base}/api/videos/detail?id=${encodeURIComponent(animeWork.id)}`, {
      headers: { 'X-Portal-Token': token }
    });
    assert.equal(rDetAfterEdit.status, 200);
    const jDetAfterEdit = await rDetAfterEdit.json();
    assert.equal(jDetAfterEdit.work.title, '星际物语·人工精修版');
    assert.equal(jDetAfterEdit.work.cast[0].avatarHash, savedAvatar.hash);
    assert.equal(jDetAfterEdit.work.staff.length, 2);
    assert.equal(jDetAfterEdit.work.fanartHash, savedFanart.hash);

    // 7) /api/videos/cover?kind=fanart 越界/伪装拦截：非图片魔数 -> 403；coversDir 被替换成外部 Junction -> 403
    const badFanHash = '3'.repeat(20);
    fs.writeFileSync(path.join(coversDir, `${badFanHash}.jpg`), 'NOT_AN_IMAGE_HTML_<script>1</script>', 'utf8');
    writeVideoMetadataEntry(sb.portalRoot, movieWork.workKey, { fanartHash: badFanHash, fanartExt: '.jpg' }, { config: sb.config });
    const rFanBadMagic = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(movieWork.id)}&kind=fanart&token=${token}`);
    assert.equal(rFanBadMagic.status, 403, '伪装图片的 fanart 缓存必须被 403 拦截');

    fs.writeFileSync(path.join(outsideDir, `${savedFanart.hash}${savedFanart.ext}`), fanartPng);
    fs.rmSync(coversDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, coversDir, 'junction');
    createdCoverJunction = true;
    const rFanJunc = await fetch(`${base}/api/videos/cover?id=${encodeURIComponent(animeWork.id)}&kind=fanart&token=${token}`);
    assert.equal(rFanJunc.status, 403, 'coversDir 被替换为外部 Junction 时 fanart 请求必须被 403 拦截');
  } finally {
    if (createdCoverJunction) {
      try { fs.unlinkSync(coversDir); } catch {}
    }
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(sb.rootTmp, { recursive: true, force: true });
  }
});

// ============================================================================
// V3.2-S4b：私人影视厅 #videoDetailDialog 全部三层重构前端 VM/DOM 回归测试
// ============================================================================

test('V3.2-S4b: 私人影视厅详情抽屉三层重构（氛围头图/硬件徽章/多源评分/外链白名单/中文封面来源/折叠标注/三分区信息/演职员头像/全馆反查/分集与字幕标签/相似推荐切换/XSS 防护）', async () => {
  const movieWork = {
    id: 'vid-v32-movie',
    workKey: 'work:video:电影:阿甘正传',
    section: 'movie',
    sectionLabel: '电影',
    aspect: 'poster',
    entryKind: 'dir',
    mediaKind: 'work',
    drive: 'F',
    relPath: '2.影视/1.电影/阿甘正传 (1994)',
    rawName: '阿甘正传 (1994)',
    title: '阿甘正传',
    originalTitle: 'Forrest Gump',
    tagline: '生活就像一盒巧克力，你永远不知道下一颗是什么味道。',
    year: 1994,
    premiered: '1994-07-06',
    country: ['美国'],
    mpaa: 'PG-13',
    runtimeMinutes: 142,
    rating: 8.8,
    ratings: [
      { source: 'imdb', value: 8.8, votes: 2086000, isDefault: true },
      { source: 'tmdb', value: 8.5, votes: 24000 }
    ],
    genres: ['剧情', '爱情'],
    directors: ['罗伯特·泽米吉斯'],
    writers: ['艾瑞克·罗斯'],
    studios: ['派拉蒙影业'],
    cast: [
      { name: 'Tom Hanks', role: 'Forrest Gump', avatarHash: 'a1b2c3d4e5f60718293a', avatarExt: '.webp' },
      { name: 'Robin Wright', role: 'Jenny Curran', avatarHash: '', avatarExt: '' }
    ],
    mediaInfo: {
      resolution: '4K',
      width: 3840,
      height: 2160,
      videoCodec: 'HEVC',
      hdr: 'Dolby Vision',
      fps: 24,
      audioTracks: [{ codec: 'TrueHD Atmos', channels: 8, language: 'eng' }],
      subtitleLangs: ['chi', 'eng'],
      sourceType: 'REMUX'
    },
    mediaBadges: ['4K UHD', 'REMUX', '杜比视界', 'HEVC', 'TrueHD Atmos 7.1', '外挂 ASS'],
    coverSource: 'local-poster-live',
    coverSourceLabel: '本地海报',
    hasCover: true,
    coverHash: '11223344556677889900',
    coverExt: '.jpg',
    fanartHash: 'ffeeddccbbaa99887766',
    fanartExt: '.jpg',
    externalIds: { imdb: 'tt0109830', tmdb: '13', douban: '1292720' },
    sizeBytes: 64 * 1024 * 1024 * 1024,
    episodeCount: 1,
    primaryVideoRelPath: '2.影视/1.电影/阿甘正传 (1994)/Forrest.Gump.2160p.mkv',
    primaryVideoExt: '.mkv',
    offline: false
  };

  const animeWork = {
    id: 'vid-v32-anime',
    workKey: 'work:video:动漫:86不存在的战区',
    section: 'anime',
    sectionLabel: '动漫',
    aspect: 'poster',
    entryKind: 'dir',
    mediaKind: 'work',
    drive: 'F',
    relPath: '2.影视/3.动漫/86-不存在的战区-',
    rawName: '86-不存在的战区-',
    title: '86 -不存在的战区-',
    originalTitle: '86―エイティシックス―',
    year: 2021,
    premiered: '2021-04-11',
    broadcastSeason: '2021年4月春番',
    episodeTotal: 23,
    rating: 8.6,
    ratings: [{ source: 'bangumi', value: 7.6, votes: 17000 }],
    genres: ['科幻', '机战', '剧情'],
    studios: ['A-1 Pictures'],
    staff: [
      { role: '原作', name: '安里アサト' },
      { role: '监督', name: '石井俊匡' },
      { role: '音乐', name: '泽野弘之' }
    ],
    cast: [
      { name: '千叶翔也', role: '辛耶·诺赞', avatarHash: 'b2c3d4e5f60718293a4b', avatarExt: '.jpg' }
    ],
    mediaBadges: ['1080P', 'BDMV 原盘', '60fps', 'HEVC', 'FLAC', '外挂 ASS'],
    coverSource: 'local-poster',
    hasCover: true,
    coverHash: '22334455667788990011',
    coverExt: '.jpg',
    // 无 fanart：验证回退海报高斯模糊柔光层
    externalIds: {
      bangumi: '302189',
      tmdb: '100565',
      imdb: 'javascript:alert(1)',
      douban: '../etc/passwd'
    },
    sizeBytes: 120 * 1024 * 1024 * 1024,
    episodeCount: 2,
    primaryVideoRelPath: '2.影视/3.动漫/86-不存在的战区-/EP01.mkv',
    offline: false
  };

  const biliWork = {
    id: 'vid-v32-bili',
    workKey: 'work:video:收藏视频:B站演示',
    section: 'collection',
    sectionLabel: '收藏视频',
    aspect: 'landscape',
    entryKind: 'dir',
    mediaKind: 'work',
    drive: 'G',
    relPath: '2.影视/4.收藏视频/B站/硬核拆解/BV1xx411c7mD',
    rawName: 'BV1xx411c7mD',
    title: '4K60 摄影棚实测演示',
    year: 2025,
    pubDate: '2025-03-18',
    biliOwner: '影视飓风',
    uploader: '影视飓风',
    bvId: 'BV1xx411c7mD',
    danmakuCount: 98765,
    biliPages: 4,
    genres: ['科技', '剧情'],
    directors: ['罗伯特·泽米吉斯'],
    mediaInfo: { resolution: '4K', width: 3840, height: 2160, videoCodec: 'AV1', hdr: 'HDR10', fps: 60 },
    mediaBadges: ['4K UHD', '60fps', 'HDR10', 'AV1', '含弹幕'],
    coverSource: 'ffmpeg-frame',
    hasCover: false,
    sizeBytes: 3 * 1024 * 1024 * 1024,
    episodeCount: 4,
    offline: false
  };

  const xssWork = {
    id: 'vid-v32-xss',
    workKey: 'work:video:电影:XSS测试',
    section: 'movie',
    sectionLabel: '电影',
    aspect: 'poster',
    entryKind: 'file',
    mediaKind: 'work',
    drive: 'F',
    relPath: '2.影视/1.电影/xss.mp4',
    rawName: 'xss.mp4',
    title: '恶意片名<script>alert(1)</script>',
    tagline: '"><img src=x onerror=alert(9)>',
    mpaa: '<svg onload=alert(2)>',
    genres: ['科幻" onclick="alert(3)'],
    directors: ['导演<img src=x onerror=alert(4)>'],
    writers: ['编剧<b>bold</b>'],
    studios: ['公司"><script>x</script>'],
    cast: [{ name: '演员<script>1</script>', role: '角色" onfocus="alert(5)', avatarHash: 'not-a-valid-hash!<>', avatarExt: '.svg' }],
    mediaBadges: ['4K<script>alert(6)</script>'],
    externalIds: { imdb: 'tt123" onclick="x', tmdb: 'javascript:alert(1)', bangumi: '123<script>', douban: '999\'"', bvid: 'BV123<script>' },
    bvId: 'BV123<script>',
    hasCover: false,
    sizeBytes: 1024 * 1024,
    offline: false
  };

  const detailMap = {
    [movieWork.id]: {
      work: movieWork,
      detail: {
        offline: false,
        seasons: [],
        mainEpisodes: [
          {
            id: 'ep-fg-1',
            relPath: movieWork.primaryVideoRelPath,
            name: '阿甘正传 4K REMUX',
            rawName: 'Forrest.Gump.2160p.mkv',
            ext: '.mkv',
            sizeBytes: 64 * 1024 * 1024 * 1024,
            editionTags: ['4K', 'REMUX', 'HDR'],
            danmaku: [],
            subtitles: [
              { name: 'Forrest.chs_eng.ass', relPath: 'sub/fg.ass', tags: ['简中', '双语', '特效ASS'] }
            ]
          }
        ],
        extras: [],
        bdmvEntries: [],
        companionNotes: [],
        totalEpisodes: 1,
        totalExtras: 0,
        mediaBadges: movieWork.mediaBadges,
        coverSourceLabel: '本地海报',
        relatedWorks: [
          {
            id: animeWork.id,
            workKey: animeWork.workKey,
            title: animeWork.title,
            section: animeWork.section,
            sectionLabel: animeWork.sectionLabel,
            aspect: 'poster',
            year: 2021,
            rating: 8.6,
            coverHash: animeWork.coverHash,
            coverExt: animeWork.coverExt,
            reason: '同系列'
          }
        ]
      },
      mark: { status: 'unwatched', starred: false, rating: null, tags: [], note: '', updatedAtMs: 100 }
    },
    [animeWork.id]: {
      work: animeWork,
      detail: {
        offline: false,
        seasons: [],
        mainEpisodes: [
          {
            id: 'ep-86-bd',
            relPath: '2.影视/3.动漫/86-不存在的战区-/EP01_BD.mkv',
            name: '第 01 话 送葬者（原盘版）',
            rawName: 'EP01_BD.mkv',
            ext: '.mkv',
            sizeBytes: 2 * 1024 * 1024 * 1024,
            editionTags: ['1080P', '原盘', 'FLAC'],
            danmaku: [],
            subtitles: [{ name: 'EP01.sc.ass', relPath: 'sub/ep01.ass', tags: ['简中', '特效ASS'] }]
          },
          {
            id: 'ep-86-60',
            relPath: '2.影视/3.动漫/86-不存在的战区-/EP01_60fps.mkv',
            name: '第 01 话 送葬者（补帧版）',
            rawName: 'EP01_60fps.mkv',
            ext: '.mkv',
            sizeBytes: 1.4 * 1024 * 1024 * 1024,
            editionTags: ['1080P', '60fps', 'HDR'],
            danmaku: [],
            subtitles: [{ name: 'EP01.srt', relPath: 'sub/ep01.srt', tags: ['繁中', 'SRT'] }]
          }
        ],
        extras: [],
        bdmvEntries: [
          { id: 'bdmv-86-1', relPath: 'disc1/00001.m2ts', name: 'Vol.1 BDMV', sizeBytes: 40 * 1024 * 1024 * 1024, editionTags: ['原盘', 'BDMV'] }
        ],
        companionNotes: [],
        totalEpisodes: 2,
        totalExtras: 0,
        mediaBadges: animeWork.mediaBadges,
        coverSourceLabel: 'Bangumi 官方',
        relatedWorks: []
      },
      mark: { status: 'completed', starred: true, rating: 5, tags: ['神回'], note: '第 22 话分镜封神', updatedAtMs: 200 }
    },
    [biliWork.id]: {
      work: biliWork,
      detail: {
        offline: false,
        seasons: [],
        mainEpisodes: [],
        extras: [],
        bdmvEntries: [],
        companionNotes: [],
        totalEpisodes: 4,
        totalExtras: 0,
        mediaBadges: biliWork.mediaBadges,
        relatedWorks: []
      },
      mark: null
    },
    [xssWork.id]: {
      work: xssWork,
      detail: {
        offline: false,
        seasons: [],
        mainEpisodes: [
          {
            id: 'ep-xss',
            relPath: 'xss.mp4',
            name: '分集<script>7</script>',
            rawName: 'xss.mp4',
            ext: '.mp4',
            editionTags: ['HDR<img src=x onerror=alert(8)>'],
            danmaku: [],
            subtitles: [{ name: 'sub.ass', relPath: 'sub.ass', tags: ['简中<script>9</script>'] }]
          }
        ],
        extras: [],
        bdmvEntries: [],
        companionNotes: [],
        totalEpisodes: 1,
        totalExtras: 0,
        mediaBadges: xssWork.mediaBadges,
        relatedWorks: [
          { id: movieWork.id, title: '推荐<script>10</script>', reason: '同系列<img src=x onerror=alert(11)>', year: 1994, rating: 8.8 }
        ]
      },
      mark: null
    }
  };

  const vmEnv = bootVideoFrontendVm(async (url) => {
    const u = String(url);
    if (u.includes('/api/videos/detail')) {
      const m = u.match(/[?&]id=([^&]+)/);
      const wid = m ? decodeURIComponent(m[1]) : '';
      const hit = detailMap[wid];
      assert.ok(hit, '应命中模拟作品详情：' + wid);
      return { ok: true, status: 200, json: async () => Object.assign({ ok: true }, hit) };
    }
    throw new Error('Unexpected fetch url: ' + u);
  });

  const { exports: ex, $vidDlg, elements, toasts } = vmEnv;
  ex.videoState.loaded = true;
  ex.videoState.data = {
    stats: { totalWorks: 4, withCoverCount: 2 },
    sections: [],
    groups: [],
    works: [movieWork, animeWork, biliWork, xssWork]
  };
  ex.videoState.lastFilteredWorks = [movieWork, animeWork, biliWork, xssWork];
  ex.rebuildVideoWorkMaps();

  // 1) 电影分区：fanart 氛围头图 + 斜体 tagline + 硬件徽章 + 多源评分 + 外链白名单 + 去英文代号 + 空白备注折叠 + 演职员头像 + 推荐切换
  ex.openVideoWorkDetail(movieWork.id);
  await new Promise((r) => setTimeout(r, 20));
  const movieHtml = elements.get('vidDlgBody').innerHTML;

  assert.match(movieHtml, /class="vid-hero-fanart"[^>]*src="[^"]*\/api\/videos\/cover\?id=vid-v32-movie&amp;kind=fanart/);
  assert.match(movieHtml, /class="vid-hero-poster-fallback"[^>]*src="[^"]*\/api\/videos\/cover\?id=vid-v32-movie/);
  assert.match(movieHtml, /class="vid-tagline">生活就像一盒巧克力，你永远不知道下一颗是什么味道。<\/p>/);
  assert.match(movieHtml, /vid-hw-badge is-hi">4K UHD</);
  assert.match(movieHtml, /vid-hw-badge is-hi">杜比视界</);
  assert.match(movieHtml, /vid-hw-badge is-audio">TrueHD Atmos 7\.1</);
  assert.match(movieHtml, /vid-rating-src">IMDb<\/span><strong>8\.8<\/strong><span class="vid-rating-votes">· 208\.6万人<\/span>/);
  assert.match(movieHtml, /vid-rating-src">TMDB<\/span><strong>8\.5<\/strong><span class="vid-rating-votes">· 2\.4万人<\/span>/);
  assert.match(movieHtml, /href="https:\/\/www\.imdb\.com\/title\/tt0109830\/" target="_blank" rel="noopener noreferrer"[^>]*>IMDb ↗<\/a>/);
  assert.match(movieHtml, /href="https:\/\/www\.themoviedb\.org\/movie\/13" target="_blank" rel="noopener noreferrer"[^>]*>TMDB ↗<\/a>/);
  assert.match(movieHtml, /href="https:\/\/movie\.douban\.com\/subject\/1292720\/" target="_blank" rel="noopener noreferrer"[^>]*>豆瓣 ↗<\/a>/);
  assert.doesNotMatch(movieHtml, /local-poster-live/);
  assert.match(movieHtml, /本地海报/);
  assert.match(movieHtml, /<details class="vid-detail-notes-fold" id="vidDlgNotesFold">/);
  assert.match(movieHtml, /首映日期/);
  assert.match(movieHtml, /1994-07-06/);
  assert.match(movieHtml, /PG-13/);
  assert.match(movieHtml, /罗伯特·泽米吉斯/);
  assert.match(movieHtml, /艾瑞克·罗斯/);
  assert.match(movieHtml, /派拉蒙影业/);
  assert.match(movieHtml, /4K \(3840×2160\)/);
  assert.match(movieHtml, /\/api\/videos\/avatar\?hash=a1b2c3d4e5f60718293a&amp;ext=\.webp&amp;token=tok-s4b-demo/);
  assert.match(movieHtml, /饰 Forrest Gump/);
  assert.match(movieHtml, /Robin Wright/);
  assert.match(movieHtml, /饰 Jenny Curran/);
  assert.match(movieHtml, /vid-cast-initial"[^>]*>R<\/span>/);
  assert.match(movieHtml, /馆内同系列 \/ 相似推荐/);
  assert.match(movieHtml, /data-vid-open-related="vid-v32-anime"/);
  assert.match(movieHtml, /vid-related-reason is-series">同系列</);

  elements.get('vidDlgBody').scrollTop = 480;
  await $vidDlg.dispatch('click', makeClickEvent({
    '[data-vid-open-related]': { dataset: { vidOpenRelated: animeWork.id } }
  }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal($vidDlg.open, true, '点击底部推荐切换作品时详情抽屉应保持开启');
  assert.equal(ex.videoState.detailWorkId, animeWork.id);
  assert.equal(elements.get('vidDlgBody').scrollTop, 0, '切换关联作品后应滚动回抽屉顶部');
  assert.equal(ex.overlayHistoryStack.length, 1, '推荐切换不应重复压入 overlayHistoryStack');

  // 2) 动漫分区：无 fanart 海报柔光兜底 + 无 tagline 隐藏 + 非法外链拦截 + 有备注默认展开 + 动漫专属信息 + 分集与字幕标签
  const animeHtml = elements.get('vidDlgBody').innerHTML;
  assert.match(animeHtml, /vid-detail-backdrop is-poster-blur/);
  assert.doesNotMatch(animeHtml, /class="vid-tagline"/);
  assert.match(animeHtml, /Bangumi<\/span><strong>7\.6<\/strong><span class="vid-rating-votes">· 1\.7万人<\/span>/);
  assert.match(animeHtml, /href="https:\/\/bgm\.tv\/subject\/302189" target="_blank" rel="noopener noreferrer"/);
  assert.match(animeHtml, /href="https:\/\/www\.themoviedb\.org\/tv\/100565" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(animeHtml, /javascript:alert|etc\/passwd/);
  assert.doesNotMatch(animeHtml, /local-poster/);
  assert.match(animeHtml, /Bangumi 官方/);
  assert.match(animeHtml, /<details class="vid-detail-notes-fold" id="vidDlgNotesFold" open>/);
  assert.match(animeHtml, /首播季/);
  assert.match(animeHtml, /2021年4月春番/);
  assert.match(animeHtml, /23 话/);
  assert.match(animeHtml, /A-1 Pictures/);
  assert.match(animeHtml, /石井俊匡/);
  assert.match(animeHtml, /泽野弘之/);
  assert.match(animeHtml, /vid-ep-badge is-edition is-hi">原盘</);
  assert.match(animeHtml, /vid-ep-badge is-edition is-hi">60fps</);
  assert.match(animeHtml, /vid-sub-tag">简中</);
  assert.match(animeHtml, /vid-sub-tag">特效ASS</);
  assert.match(animeHtml, /vid-sub-tag">繁中</);
  assert.match(animeHtml, /vid-sub-tag">SRT</);

  // 3) B 站 / 收藏视频分区：无图纯渐变兜底 + UP 主/发布日期/BV 号/弹幕数/分 P 数 + B 站外链 + 去 ffmpeg-frame
  ex.openVideoWorkDetail(biliWork.id);
  await new Promise((r) => setTimeout(r, 20));
  const biliHtml = elements.get('vidDlgBody').innerHTML;
  assert.match(biliHtml, /vid-detail-backdrop is-gradient-only/);
  assert.match(biliHtml, /影视飓风/);
  assert.match(biliHtml, /2025-03-18/);
  assert.match(biliHtml, /BV1xx411c7mD/);
  assert.match(biliHtml, /9\.9万 条/);
  assert.match(biliHtml, /4 P/);
  assert.match(biliHtml, /href="https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD" target="_blank" rel="noopener noreferrer"[^>]*>B站原页 ↗<\/a>/);
  assert.doesNotMatch(biliHtml, /ffmpeg-frame/);
  assert.match(biliHtml, /视频抽帧/);

  // 4) 全馆点击联动反查筛选：点击导演 / 演员头像卡 / 类型标签 -> 关闭抽屉并实时过滤命中目标作品
  ex.videoState.section = 'collection';
  await $vidDlg.dispatch('click', makeClickEvent({
    '[data-vid-filter-val]': { dataset: { vidFilterType: 'director', vidFilterVal: '罗伯特·泽米吉斯' } }
  }));
  assert.equal($vidDlg.open, false);
  assert.equal(ex.videoState.section, 'all');
  assert.equal(ex.videoState.search, '罗伯特·泽米吉斯');
  assert.equal(ex.getFilteredVideoWorks().works.length, 2);
  assert.ok(toasts.some((t) => t.includes('已筛选：罗伯特·泽米吉斯（命中 2 部）')));

  ex.openVideoWorkDetail(movieWork.id);
  await new Promise((r) => setTimeout(r, 15));
  await $vidDlg.dispatch('click', makeClickEvent({
    '[data-vid-filter-val]': { dataset: { vidFilterType: 'actor', vidFilterVal: 'Tom Hanks' } }
  }));
  assert.equal($vidDlg.open, false);
  assert.equal(ex.videoState.search, 'Tom Hanks');
  assert.equal(ex.getFilteredVideoWorks().works.length, 1);
  assert.ok(toasts.some((t) => t.includes('已筛选：Tom Hanks（命中 1 部）')));

  ex.openVideoWorkDetail(animeWork.id);
  await new Promise((r) => setTimeout(r, 15));
  await $vidDlg.dispatch('click', makeClickEvent({
    '[data-vid-filter-val]': { dataset: { vidFilterType: 'genre', vidFilterVal: '剧情' } }
  }));
  assert.equal($vidDlg.open, false);
  assert.equal(ex.videoState.search, '剧情');
  assert.equal(ex.getFilteredVideoWorks().works.length, 3);
  assert.ok(toasts.some((t) => t.includes('已筛选：剧情（命中 3 部）')));

  // 5) 恶意字段值 XSS 转义验证 + 非法头像/外链全拦截
  ex.openVideoWorkDetail(xssWork.id);
  await new Promise((r) => setTimeout(r, 20));
  const xssHtml = elements.get('vidDlgBody').innerHTML;
  assert.doesNotMatch(xssHtml, /<script|<svg|<img[^>]*onerror=alert/i, '不得存在未转义的危险标签或图片事件注入');
  assert.doesNotMatch(xssHtml, /"\s+on(?:click|focus|load)=/i, '属性值中的双引号不得逃逸为裸事件属性');
  assert.doesNotMatch(xssHtml, /\/api\/videos\/avatar/, '非法 avatarHash/ext 不得拼出头像请求 URL');
  assert.doesNotMatch(xssHtml, /data-vid-ext-link/, '全部非法外链 ID 均应被白名单拦截');
  assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(xssHtml, /&quot;&gt;&lt;img src=x onerror=alert\(9\)&gt;/);
  assert.match(xssHtml, /&quot; onclick=&quot;alert\(3\)/);
  assert.match(xssHtml, /&quot; onfocus=&quot;alert\(5\)/);
  ex.closeVideoDetail();
});
