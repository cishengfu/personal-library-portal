import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeAvatarUrl,
  buildMediaProbeFingerprint,
  buildNfoEnrichPatch,
  buildVideoSearchQueries,
  cacheCastAvatars,
  cleanDescriptionText,
  cleanLegacyEnrichedGenres,
  deriveBroadcastSeason,
  extractBiliExtendedFields,
  extractCluesFromDirNames,
  fetchSafeAvatarBuffer,
  importLocalFanartFile,
  inferIsoMediaInfoFallback,
  isMediaProbeUpToDate,
  isPrivateOrLoopbackIp,
  needsBangumiEnrichment,
  normVideoTitle,
  optimizePosterUrls,
  parseBangumiCharactersToCast,
  parseBangumiPersonsToStaff,
  parseBangumiSubjectEnrichment,
  parseCliArgs,
  runEnrichBangumi,
  runEnrichBili,
  runEnrichFfprobe,
  runEnrichNfo,
  scoreVideoCandidate,
  validateCoverAspect
} from './scrape-video-meta.mjs';
import {
  readVideoMetadataStore,
  resolveSafeVideoAvatarFile,
  resolveSafeVideoCoverFile,
  writeVideoMetadataEntry
} from './videos.mjs';

function makeTinyPngBuffer(seed = 1) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73
  ]);
  const pad = Buffer.alloc(64, seed & 0xff);
  return Buffer.concat([sig, ihdr, pad]);
}

test('parseCliArgs 解析核心参数与非法 scope 拦截', () => {
  const opts = parseCliArgs([
    '--scope=bili',
    '--section=collection',
    '--limit=20',
    '--bili-delay=550',
    '--dry-run',
    '--force',
    '--only=alpha,beta',
    '--proxy=http://127.0.0.1:7890'
  ]);
  assert.equal(opts.scope, 'bili');
  assert.equal(opts.section, 'collection');
  assert.equal(opts.limit, 20);
  assert.equal(opts.biliDelay, 550);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.force, true);
  assert.equal(opts.only, 'alpha,beta');
  assert.equal(opts.proxy, 'http://127.0.0.1:7890');
  assert.equal(opts.overwriteLocked, false);

  assert.throws(() => parseCliArgs(['--scope=invalid']), /无效的 --scope/);
});

test('extractCluesFromDirNames 自动剥离压制组标签并提取外文原名与年份', () => {
  const clues1 = extractCluesFromDirNames([
    '[SampleSub&VCB-Studio] Sample City Animation [Ma10p_1080p]'
  ]);
  assert.ok(clues1.altTitles.some((t) => t.includes('Sample City Animation')));

  const clues2 = extractCluesFromDirNames([
    '[1994] Star Miners_星际采矿工(ほしのたんこうふ)_OVA (enSub)'
  ]);
  assert.equal(clues2.year, 1994);
  assert.equal(clues2.hintMedia, 'ova');
  assert.ok(clues2.altTitles.some((t) => t.includes('Star Miners')));
  assert.ok(clues2.altTitles.some((t) => t.includes('ほしのたんこうふ')));
});

test('buildVideoSearchQueries 正确拆分双译名括号与季号后缀', () => {
  const queries = buildVideoSearchQueries(
    { cleanTitle: '星辰物语（Star Tale）', title: '星辰物语（Star Tale）', originalTitle: '' },
    { altTitles: ['Star Tale Original'] }
  );
  assert.equal(queries[0], '星辰物语');
  assert.ok(queries.includes('Star Tale'));
  assert.ok(queries.includes('Star Tale Original'));

  const qSeason = buildVideoSearchQueries({ cleanTitle: '悠闲假日S1', title: '悠闲假日S1' });
  assert.equal(qSeason[0], '悠闲假日');
});

test('scoreVideoCandidate 严格防御续季/OVA 顶替首季、新作老版混淆与跨年代撞名', () => {
  // 1) 首季 TV 胜过第二季与剧场版
  const s1Score = scoreVideoCandidate({
    targetQueries: ['星尘旅人'],
    targetCleanTitle: '星尘旅人',
    targetSection: 'anime',
    candNames: ['星尘旅人'],
    candPlatform: 'TV',
    candVotes: 1500
  });
  const s2Score = scoreVideoCandidate({
    targetQueries: ['星尘旅人'],
    targetCleanTitle: '星尘旅人',
    targetSection: 'anime',
    candNames: ['星尘旅人 第二季'],
    candPlatform: 'TV',
    candVotes: 1500
  });
  const movieScore = scoreVideoCandidate({
    targetQueries: ['星尘旅人'],
    targetCleanTitle: '星尘旅人',
    targetSection: 'anime',
    candNames: ['剧场版 星尘旅人'],
    candPlatform: '剧场版',
    candVotes: 1500
  });
  assert.ok(s1Score > s2Score + 10);
  assert.ok(s1Score > movieScore + 15);

  // 2) 显式 "新 xxx" 目标优先命中新版而非老版
  const newHit = scoreVideoCandidate({
    targetQueries: ['新 星空天使', 'New Sky Angel'],
    targetCleanTitle: '新 星空天使',
    targetSection: 'anime',
    candNames: ['新 星空天使', 'New Sky Angel'],
    candPlatform: 'TV',
    candVotes: 800
  });
  const oldHit = scoreVideoCandidate({
    targetQueries: ['新 星空天使', 'New Sky Angel'],
    targetCleanTitle: '新 星空天使',
    targetSection: 'anime',
    candNames: ['星空天使', 'Sky Angel'],
    candPlatform: 'TV',
    candVotes: 3000
  });
  assert.ok(newHit > oldHit + 20);

  // 3) 年份大偏差明显降权
  const rightYear = scoreVideoCandidate({
    targetQueries: ['经典影片'],
    targetCleanTitle: '经典影片',
    targetYear: 1994,
    targetSection: 'movie',
    candNames: ['经典影片'],
    candYear: 1994,
    candPlatform: 'movie'
  });
  const wrongYear = scoreVideoCandidate({
    targetQueries: ['经典影片'],
    targetCleanTitle: '经典影片',
    targetYear: 1994,
    targetSection: 'movie',
    candNames: ['经典影片'],
    candYear: 2023,
    candPlatform: 'movie'
  });
  assert.ok(rightYear > wrongYear + 40);

  // 4) 一字异译 LCS 匹配 + 目标带年份时拒收无年份冷门短片
  const fuzzyHit = scoreVideoCandidate({
    targetQueries: ['丽丝与蓝鸟'],
    targetCleanTitle: '丽丝与蓝鸟',
    targetYear: 2018,
    targetSection: 'movie',
    candNames: ['莉丝与蓝鸟'],
    candYear: 2018,
    candPlatform: '剧场版',
    candVotes: 20000
  });
  assert.ok(fuzzyHit >= 90);

  const datelessShort = scoreVideoCandidate({
    targetQueries: ['远航', 'Le Voyage'],
    targetCleanTitle: '远航 Le Voyage',
    targetYear: 2022,
    targetSection: 'movie',
    candNames: ['Le Voyage', '飞跃'],
    candYear: 0,
    candPlatform: '短片',
    candVotes: 5
  });
  assert.ok(datelessShort < 72);
});

test('validateCoverAspect 与 optimizePosterUrls 严格把关竖版画幅与安全 HTTPS 升级', () => {
  assert.equal(validateCoverAspect(600, 900, 'poster'), true);
  assert.equal(validateCoverAspect(500, 680, 'poster'), true);
  assert.equal(validateCoverAspect(1280, 720, 'poster'), false); // 拒绝横图冒充竖版海报
  assert.equal(validateCoverAspect(500, 500, 'poster'), false);  // 拒绝正方形图冒充竖版海报
  assert.equal(validateCoverAspect(1280, 720, 'landscape'), true);

  const urls = optimizePosterUrls([
    'http://example.com/a.jpg',
    'https://m.media-amazon.com/images/M/MV5BTEST._V1_.jpg'
  ]);
  assert.equal(urls[0], 'https://example.com/a.jpg');
  assert.equal(urls[1], 'https://m.media-amazon.com/images/M/MV5BTEST._V1_UX800_.jpg');
  assert.equal(urls[2], 'https://m.media-amazon.com/images/M/MV5BTEST._V1_.jpg');

  assert.equal(normVideoTitle('86—不存在的战区！'), normVideoTitle('86 -不存在的战区-'));
  assert.equal(cleanDescriptionText('<p>测试简介[1][2]</p>'), '测试简介');
});

test('V3.2-S3a: parseCliArgs 正确解析 --enrich 总开关与全部细分富化参数', () => {
  const allOn = parseCliArgs(['--enrich', '--limit=15', '--dry-run']);
  assert.equal(allOn.enrich, true);
  assert.equal(allOn.enrichNfo, true);
  assert.equal(allOn.enrichBangumi, true);
  assert.equal(allOn.enrichAvatars, true);
  assert.equal(allOn.enrichBili, true);
  assert.equal(allOn.enrichFfprobe, true);
  assert.equal(allOn.avatarLimit, 8);
  assert.equal(allOn.limit, 15);
  assert.equal(allOn.dryRun, true);
  assert.equal(allOn.scopeExplicit, false);

  const partial = parseCliArgs([
    '--enrich-nfo',
    '--enrich-ffprobe',
    '--ffprobe-sections=movie,series,anime,live,tech,movie',
    '--avatar-limit=0'
  ]);
  assert.equal(partial.enrich, false);
  assert.equal(partial.enrichNfo, true);
  assert.equal(partial.enrichBangumi, false);
  assert.equal(partial.enrichAvatars, false);
  assert.equal(partial.enrichBili, false);
  assert.equal(partial.enrichFfprobe, true);
  assert.deepEqual(partial.ffprobeSections, ['movie', 'series', 'anime', 'live', 'tech']);
  assert.equal(partial.avatarLimit, 0);

  assert.equal(parseCliArgs(['--avatar-limit=99']).avatarLimit, 12);
  assert.equal(parseCliArgs(['--avatar-limit=-5']).avatarLimit, 0);
  assert.equal(parseCliArgs(['--scope=works', '--enrich-bili']).scopeExplicit, true);
});

test('V3.2-S3a: Bangumi subjects/persons/characters 深度解析、去重上限与断点续跑', async (t) => {
  assert.equal(deriveBroadcastSeason('2023-01-12'), '2023年1月');
  assert.equal(deriveBroadcastSeason('2023-04-06'), '2023年4月');
  assert.equal(deriveBroadcastSeason('2023-08-20'), '2023年7月');
  assert.equal(deriveBroadcastSeason('2023-10-05'), '2023年10月');

  const subjPatch = parseBangumiSubjectEnrichment({
    id: 12345,
    date: '2023-10-06',
    total_episodes: 28,
    rating: { score: 8.64, total: 14500 },
    infobox: [{ key: '动画制作', value: 'Studio Alpha、Studio Beta' }],
    tags: [{ name: '奇幻' }, { name: '冒险' }, { name: '日本' }, { name: '2023年10月' }]
  }, {
    ratings: [{ source: 'tmdb', value: 8.4, votes: 900, isDefault: true }]
  });
  assert.equal(subjPatch.premiered, '2023-10-06');
  assert.equal(subjPatch.episodeTotal, 28);
  assert.equal(subjPatch.broadcastSeason, '2023年10月');
  assert.deepEqual(subjPatch.studios, ['Studio Alpha', 'Studio Beta']);
  assert.deepEqual(subjPatch.genres, ['奇幻', '冒险']);
  assert.equal(subjPatch.ratings.length, 2);
  assert.equal(subjPatch.ratings.find((r) => r.source === 'bangumi')?.votes, 14500);

  const rawPersons = [
    { relation: '原画', name: 'Ignored Painter' },
    { relation: '动画制作', name: 'Studio Alpha' },
    { relation: '原作', name: 'Author One' },
    { relation: '原作', name: 'Author One' },
    { relation: '监督', name: 'Director One' },
    { relation: '系列构成', name: 'Writer One' },
    { relation: '音乐', name: 'Composer One' },
    ...Array.from({ length: 12 }, (_, i) => ({ relation: '制作公司', name: `Maker ${i + 1}` }))
  ];
  const staff = parseBangumiPersonsToStaff(rawPersons, { maxItems: 12 });
  assert.equal(staff.length, 12);
  assert.deepEqual(staff[0], { role: '原作', name: 'Author One' });
  assert.deepEqual(staff[1], { role: '监督', name: 'Director One' });
  assert.ok(!staff.some((s) => s.name === 'Ignored Painter'));

  const rawChars = [
    { relation: '客串', name: 'Cameo', actors: [{ name: 'CV Cameo' }] },
    { relation: '配角', name: 'Support A', images: { medium: 'http://lain.bgm.tv/pic/crt/m/sup.jpg' }, actors: [{ name: 'CV Sup' }] },
    ...Array.from({ length: 11 }, (_, i) => ({
      relation: '主角',
      name: `Hero ${i + 1}`,
      images: { medium: `//lain.bgm.tv/pic/crt/m/h${i + 1}.jpg` },
      actors: [{ name: `CV Hero ${i + 1}` }]
    }))
  ];
  const cast = parseBangumiCharactersToCast(rawChars, { maxItems: 10 });
  assert.equal(cast.length, 10);
  assert.equal(cast[0].name, 'CV Hero 1');
  assert.equal(cast[0].role, 'Hero 1');
  assert.equal(cast[0].avatarUrl, 'https://lain.bgm.tv/pic/crt/m/h1.jpg');

  const tmpPortal = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-s3a-bgm-'));
  t.after(() => fs.rmSync(tmpPortal, { recursive: true, force: true }));
  const workKey = 'work:video:anime/sample-work';
  writeVideoMetadataEntry(tmpPortal, workKey, {
    title: 'Sample Anime',
    externalIds: { bangumi: '778899' }
  });
  const fakeNet = { hostMinDelay: new Map([['api.bgm.tv', 300]]) };
  const store1 = readVideoMetadataStore(tmpPortal, null);
  const res1 = await runEnrichBangumi({
    netClient: fakeNet,
    indexData: { works: [{ workKey, section: 'anime', title: 'Sample Anime', externalIds: { bangumi: '778899' } }] },
    store: store1,
    cfg: {},
    opts: { enrichBangumi: true, enrichAvatars: true, avatarLimit: 2, dryRun: false, force: false, overwriteLocked: false },
    portalRoot: tmpPortal,
    fetchJsonFn: async (url) => {
      if (url.endsWith('/persons')) return { ok: true, data: [{ relation: '监督', name: 'Dir A' }] };
      if (url.endsWith('/characters')) return { ok: true, data: rawChars.slice(1, 5) };
      return { ok: true, data: { id: 778899, date: '2024-04-05', total_episodes: 12, rating: { score: 8.2, total: 500 }, infobox: [], tags: [] } };
    },
    fetchAvatarFn: async (url) => makeTinyPngBuffer(url.length)
  });
  assert.ok(fakeNet.hostMinDelay.get('api.bgm.tv') >= 600);
  assert.equal(res1.updated, 1);
  assert.equal(res1.avatarsDownloaded, 2);

  const savedStore = readVideoMetadataStore(tmpPortal, null);
  const entry = savedStore.entries[workKey];
  assert.equal(entry.episodeTotal, 12);
  assert.equal(entry.broadcastSeason, '2024年4月');
  assert.equal(entry.staff[0].name, 'Dir A');
  assert.equal(entry.cast.every((c) => !Object.prototype.hasOwnProperty.call(c, 'avatarUrl')), true);
  assert.equal(entry.cast.filter((c) => c.avatarHash && c.avatarExt).length, 2);
  assert.equal(needsBangumiEnrichment(entry, { enrichAvatars: true, avatarLimit: 2 }), false);

  const res2 = await runEnrichBangumi({
    netClient: fakeNet,
    indexData: { works: [{ workKey, section: 'anime', title: 'Sample Anime', externalIds: { bangumi: '778899' } }] },
    store: savedStore,
    cfg: {},
    opts: { enrichBangumi: true, enrichAvatars: true, avatarLimit: 2, dryRun: false, force: false, overwriteLocked: false },
    portalRoot: tmpPortal,
    fetchJsonFn: async () => { throw new Error('断点续跑不应重打 API'); }
  });
  assert.equal(res2.targeted, 0);
  assert.equal(res2.apiCalls, 0);
});

test('V3.2-S3a: NFO fanart 安全只读导入去重与英文 tag 清洗（保护 coverHash 与 manualLocked）', async (t) => {
  assert.deepEqual(cleanLegacyEnrichedGenres(['Sci-Fi', 'cyberpunk', 'time travel', '剧情'], []), ['科幻', '剧情']);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-s3a-nfo-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const portalRoot = path.join(tmpRoot, 'portal');
  const diskRoot = path.join(tmpRoot, 'disk');
  const workDir = path.join(diskRoot, '2.影视', '1.电影', 'SampleMovie');
  fs.mkdirSync(portalRoot, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const fanartPath = path.join(workDir, 'fanart.jpg');
  const fanartBytes = makeTinyPngBuffer(42);
  fs.writeFileSync(fanartPath, fanartBytes);
  const fanartStatBefore = fs.statSync(fanartPath);

  const nfoXml = `<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <title>Sample Movie</title>
  <tagline>Beyond the Horizon</tagline>
  <premiered>2022-07-15</premiered>
  <country>Japan</country>
  <mpaa>PG-13</mpaa>
  <genre>Sci-Fi</genre>
  <genre>Drama</genre>
  <tag>cyberpunk</tag>
  <tag>based on novel</tag>
  <credits>Writer A</credits>
  <studio>Studio Horizon</studio>
  <ratings>
    <rating name="imdb" max="10" default="true"><value>8.5</value><votes>23000</votes></rating>
  </ratings>
  <actor><name>Actor Alpha</name><role>Pilot</role><thumb>https://image.tmdb.org/t/p/w185/a.jpg</thumb></actor>
  <fileinfo><streamdetails><video><codec>hevc</codec><width>3840</width><height>2160</height></video></streamdetails></fileinfo>
  <source>BluRay</source>
</movie>`;
  fs.writeFileSync(path.join(workDir, 'movie.nfo'), nfoXml, 'utf8');

  // 预置两条记录：一条普通（含旧英文 tag 与已有 coverHash），一条 manualLocked=true
  const normalKey = 'work:video:movie/sample-movie';
  const lockedKey = 'work:video:movie/locked-movie';
  writeVideoMetadataEntry(portalRoot, normalKey, {
    title: 'Sample Movie',
    genres: ['Sci-Fi', 'cyberpunk', 'based on novel'],
    coverHash: 'aaaaaaaaaaaaaaaaaaaa',
    coverExt: '.jpg',
    coverSource: 'tmdb'
  });
  writeVideoMetadataEntry(portalRoot, lockedKey, {
    title: 'Locked Movie',
    genres: ['CustomKeep', 'cyberpunk'],
    coverHash: 'bbbbbbbbbbbbbbbbbbbb',
    coverExt: '.jpg',
    manualLocked: true
  });

  const mounts = new Map([['disk-test', diskRoot]]);
  const store = readVideoMetadataStore(portalRoot, null);
  const res = await runEnrichNfo({
    indexData: {
      works: [
        {
          workKey: normalKey,
          diskUid: 'disk-test',
          section: 'movie',
          title: 'Sample Movie',
          offline: false,
          localFanartRelPath: '2.影视/1.电影/SampleMovie/fanart.jpg',
          nfoRelPath: '2.影视/1.电影/SampleMovie/movie.nfo'
        },
        {
          workKey: lockedKey,
          diskUid: 'disk-test',
          section: 'movie',
          title: 'Locked Movie',
          offline: false,
          localFanartRelPath: '2.影视/1.电影/SampleMovie/fanart.jpg',
          nfoRelPath: '2.影视/1.电影/SampleMovie/movie.nfo'
        }
      ]
    },
    store,
    cfg: {},
    mounts,
    opts: { enrichNfo: true, enrichAvatars: false, avatarLimit: 8, dryRun: false, force: false, overwriteLocked: false },
    portalRoot
  });

  assert.equal(res.updated, 1);
  assert.equal(res.fanartImported, 1);
  assert.equal(res.skippedLocked, 1);

  // 原盘 fanart 文件未被修改，且重复导入内容哈希一致去重
  const fanartStatAfter = fs.statSync(fanartPath);
  assert.equal(fanartStatAfter.size, fanartStatBefore.size);
  assert.equal(fs.readFileSync(fanartPath).equals(fanartBytes), true);
  const dupImport = importLocalFanartFile(portalRoot, fanartPath, null);

  const finalStore = readVideoMetadataStore(portalRoot, null);
  const norm = finalStore.entries[normalKey];
  assert.equal(norm.coverHash, 'aaaaaaaaaaaaaaaaaaaa');
  assert.equal(norm.coverExt, '.jpg');
  assert.equal(norm.coverSource, 'tmdb');
  assert.equal(norm.fanartHash, dupImport.fanartHash);
  assert.ok(resolveSafeVideoCoverFile(portalRoot, norm.fanartHash, norm.fanartExt, null));
  assert.equal(norm.tagline, 'Beyond the Horizon');
  assert.equal(norm.premiered, '2022-07-15');
  assert.equal(norm.mpaa, 'PG-13');
  assert.deepEqual(norm.genres, ['科幻', '剧情']);
  assert.deepEqual(norm.writers, ['Writer A']);
  assert.deepEqual(norm.studios, ['Studio Horizon']);
  assert.equal(norm.mediaInfo?.sourceType, 'BluRay');
  assert.equal(norm.cast[0].name, 'Actor Alpha');
  assert.equal(Object.prototype.hasOwnProperty.call(norm.cast[0], 'avatarUrl'), false);

  // manualLocked 条目完全未被修改
  const locked = finalStore.entries[lockedKey];
  assert.deepEqual(locked.genres, ['CustomKeep', 'cyberpunk']);
  assert.equal(locked.fanartHash, undefined);
  assert.equal(locked.coverHash, 'bbbbbbbbbbbbbbbbbbbb');
  assert.deepEqual(buildNfoEnrichPatch({ genres: ['喜剧'] }, { manualLocked: true }).patch, {});
});

test('V3.2-S3a: B 站扩展字段提取与 -412/429 风控立即熔断保护已完成进度', async (t) => {
  const fields = extractBiliExtendedFields({
    pubdate: 1700000000, // 2023-11-14T22:13:20Z -> 东八区 2023-11-15
    stat: { danmaku: 0 },
    owner: { name: 'Creator Alpha' },
    videos: 3
  });
  assert.equal(fields.pubDate, '2023-11-15');
  assert.equal(fields.danmakuCount, 0);
  assert.equal(fields.biliOwner, 'Creator Alpha');
  assert.equal(fields.biliPages, 3);

  for (const trigger of [
    { label: 'HTTP 429', mockResp: { ok: false, status: 429, data: null } },
    { label: 'BILI -412', mockResp: { ok: true, status: 200, data: { code: -412, message: 'risk control' } } }
  ]) {
    const tmpPortal = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-s3a-bili-'));
    t.after(() => fs.rmSync(tmpPortal, { recursive: true, force: true }));
    const works = [
      { workKey: 'work:video:collection/bv-1', bvId: 'BV1xx411c7mD', section: 'collection', title: 'Clip 1' },
      { workKey: 'work:video:collection/bv-2', bvId: 'BV1yy411c7mE', section: 'collection', title: 'Clip 2' },
      { workKey: 'work:video:collection/bv-3', bvId: 'BV1zz411c7mF', section: 'collection', title: 'Clip 3' }
    ];
    writeVideoMetadataEntry(tmpPortal, works[0].workKey, { title: 'Clip 1', coverHash: 'cccccccccccccccccccc', coverExt: '.jpg' });
    const calledBvids = [];
    const store = readVideoMetadataStore(tmpPortal, null);
    const res = await runEnrichBili({
      netClient: null,
      indexData: { works },
      store,
      cfg: {},
      opts: { enrichBili: true, biliDelay: 450, dryRun: false, force: false, overwriteLocked: false },
      portalRoot: tmpPortal,
      fetchViewFn: async (bvid) => {
        calledBvids.push(bvid);
        if (bvid === works[0].bvId) {
          return {
            ok: true,
            status: 200,
            data: { code: 0, data: { pubdate: 1700000000, stat: { danmaku: 520 }, owner: { name: 'UP One' }, videos: 2 } }
          };
        }
        return trigger.mockResp;
      }
    });

    assert.equal(res.rateLimited, true, `${trigger.label} 应触发风控熔断`);
    assert.equal(res.updated, 1);
    assert.deepEqual(calledBvids, [works[0].bvId, works[1].bvId], `${trigger.label} 熔断后不应继续请求后续 BV`);
    const persisted = readVideoMetadataStore(tmpPortal, null);
    assert.equal(persisted.entries[works[0].workKey].pubDate, '2023-11-15');
    assert.equal(persisted.entries[works[0].workKey].danmakuCount, 520);
    assert.equal(persisted.entries[works[0].workKey].biliOwner, 'UP One');
    assert.equal(persisted.entries[works[0].workKey].biliPages, 2);
    assert.equal(persisted.entries[works[0].workKey].coverHash, 'cccccccccccccccccccc');
    assert.equal(persisted.entries[works[1].workKey], undefined);
  }
});

test('V3.2-S3a: ffprobe 指纹跳过、分区过滤、保留 NFO sourceType 与分批原子落盘', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-s3a-ffp-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const portalRoot = path.join(tmpRoot, 'portal');
  const diskRoot = path.join(tmpRoot, 'disk');
  fs.mkdirSync(portalRoot, { recursive: true });
  fs.mkdirSync(path.join(diskRoot, '2.影视', '1.电影'), { recursive: true });
  fs.mkdirSync(path.join(diskRoot, '2.影视', '3.动漫'), { recursive: true });
  fs.mkdirSync(path.join(diskRoot, '2.影视', '4.收藏'), { recursive: true });

  const f1 = path.join(diskRoot, '2.影视', '1.电影', 'm1.mkv');
  const f2 = path.join(diskRoot, '2.影视', '3.动漫', 'a1.mkv');
  const f3 = path.join(diskRoot, '2.影视', '4.收藏', 'c1.mp4');
  fs.writeFileSync(f1, Buffer.alloc(128, 1));
  fs.writeFileSync(f2, Buffer.alloc(256, 2));
  fs.writeFileSync(f3, Buffer.alloc(512, 3));

  const fp1 = buildMediaProbeFingerprint(fs.statSync(f1));
  assert.equal(fp1.sizeBytes, 128);
  assert.equal(isMediaProbeUpToDate({ mediaInfo: { resolution: '4K' }, mediaProbeFingerprint: fp1 }, fp1), true);
  assert.equal(isMediaProbeUpToDate({ mediaInfo: { resolution: '4K' }, mediaProbeFingerprint: { ...fp1, sizeBytes: 999 } }, fp1), false);

  // 预置 NFO 已有 sourceType: 'BluRay'，确保 ffprobe 不会覆盖清空
  writeVideoMetadataEntry(portalRoot, 'work:video:movie/m1', {
    title: 'Movie 1',
    mediaInfo: { sourceType: 'BluRay' }
  });

  const mounts = new Map([['disk-ffp', diskRoot]]);
  const works = [
    { workKey: 'work:video:movie/m1', diskUid: 'disk-ffp', section: 'movie', mediaKind: 'work', offline: false, title: 'Movie 1', primaryVideoRelPath: '2.影视/1.电影/m1.mkv' },
    { workKey: 'work:video:anime/a1', diskUid: 'disk-ffp', section: 'anime', mediaKind: 'work', offline: false, title: 'Anime 1', primaryVideoRelPath: '2.影视/3.动漫/a1.mkv' },
    { workKey: 'work:video:collection/c1', diskUid: 'disk-ffp', section: 'collection', mediaKind: 'video', offline: false, title: 'Clip 1', primaryVideoRelPath: '2.影视/4.收藏/c1.mp4' }
  ];

  let probeCalls = 0;
  const mockProbe = () => {
    probeCalls++;
    return {
      resolution: '4K',
      width: 3840,
      height: 2160,
      videoCodec: 'HEVC',
      hdr: 'HDR10',
      fps: 23.976,
      durationSeconds: 7200,
      audioTracks: [{ codec: 'TrueHD Atmos', channels: 8, language: 'eng' }],
      subtitleLangs: ['chi'],
      sourceType: ''
    };
  };

  const store1 = readVideoMetadataStore(portalRoot, null);
  const res1 = await runEnrichFfprobe({
    indexData: { works },
    store: store1,
    cfg: {},
    mounts,
    opts: { enrichFfprobe: true, ffprobeSections: ['movie', 'anime'], dryRun: false, force: false, overwriteLocked: false },
    portalRoot,
    probeFn: mockProbe,
    batchSize: 1
  });
  assert.equal(res1.targeted, 2);
  assert.equal(res1.probed, 2);
  assert.equal(res1.flushedBatches, 2);
  assert.equal(probeCalls, 2);

  const persisted = readVideoMetadataStore(portalRoot, null);
  assert.equal(persisted.entries['work:video:movie/m1'].mediaInfo.sourceType, 'BluRay');
  assert.equal(persisted.entries['work:video:movie/m1'].mediaInfo.hdr, 'HDR10');
  assert.equal(persisted.entries['work:video:movie/m1'].mediaProbeFingerprint.sizeBytes, 128);
  assert.equal(persisted.entries['work:video:collection/c1'], undefined);

  // 第二次运行：指纹一致全部跳过不重跑 ffprobe
  const res2 = await runEnrichFfprobe({
    indexData: { works },
    store: persisted,
    cfg: {},
    mounts,
    opts: { enrichFfprobe: true, ffprobeSections: ['movie', 'anime'], dryRun: false, force: false, overwriteLocked: false },
    portalRoot,
    probeFn: mockProbe
  });
  assert.equal(res2.probed, 0);
  assert.equal(res2.skippedUpToDate, 2);
  assert.equal(probeCalls, 2);

  // 修改文件体积后指纹变化，自动触发重检
  fs.writeFileSync(f1, Buffer.alloc(200, 9));
  const res3 = await runEnrichFfprobe({
    indexData: { works },
    store: persisted,
    cfg: {},
    mounts,
    opts: { enrichFfprobe: true, ffprobeSections: ['movie', 'anime'], dryRun: false, force: false, overwriteLocked: false },
    portalRoot,
    probeFn: mockProbe
  });
  assert.equal(res3.probed, 1);
  assert.equal(res3.skippedUpToDate, 1);
  assert.equal(readVideoMetadataStore(portalRoot, null).entries['work:video:movie/m1'].mediaProbeFingerprint.sizeBytes, 200);
});

test('V3.2-S3a: 头像安全下载 SSRF 防护与单张失败优雅降级', async (t) => {
  assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIp('10.0.0.5'), true);
  assert.equal(isPrivateOrLoopbackIp('192.168.1.1'), true);
  assert.equal(isPrivateOrLoopbackIp('::1'), true);
  assert.equal(isPrivateOrLoopbackIp('93.184.216.34'), false);

  const pubLookup = async () => [{ address: '93.184.216.34' }];
  const privLookup = async () => [{ address: '127.0.0.1' }];

  await assert.rejects(() => assertSafeAvatarUrl('http://lain.bgm.tv/a.jpg', { lookupFn: pubLookup }), /仅允许 HTTPS/);
  await assert.rejects(() => assertSafeAvatarUrl('https://127.0.0.1/a.jpg', { lookupFn: pubLookup }), /私网或回环/);
  await assert.rejects(() => assertSafeAvatarUrl('https://untrusted.example.org/a.jpg', { lookupFn: pubLookup }), /非受信任公开图床/);
  await assert.rejects(() => assertSafeAvatarUrl('https://lain.bgm.tv/a.jpg', { lookupFn: privLookup }), /解析到私网或回环/);
  await assert.doesNotReject(() => assertSafeAvatarUrl('https://lain.bgm.tv/pic/crt/m/ok.jpg', { lookupFn: pubLookup }));

  // 手动重定向逐跳复核：拦截跳转到内网地址的 302
  await assert.rejects(
    () => fetchSafeAvatarBuffer('https://lain.bgm.tv/pic/crt/m/redir.jpg', {
      lookupFn: pubLookup,
      fetchFn: async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.png' } })
    }),
    /私网或回环/
  );

  // 单张失败优雅跳过保留姓名角色，其余合法图片去重落盘并受 avatarLimit 限制
  const tmpPortal = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-s3a-av-'));
  t.after(() => fs.rmSync(tmpPortal, { recursive: true, force: true }));
  const sameImg = makeTinyPngBuffer(77);
  const avRes = await cacheCastAvatars([
    { name: 'CV Fail', role: 'Char Fail', avatarUrl: 'https://lain.bgm.tv/fail.jpg' },
    { name: 'CV One', role: 'Char One', avatarUrl: 'https://lain.bgm.tv/ok1.png' },
    { name: 'CV Two', role: 'Char Two', avatarUrl: 'https://lain.bgm.tv/ok2.png' },
    { name: 'CV Three', role: 'Char Three', avatarUrl: 'https://lain.bgm.tv/ok3.png' }
  ], [], {
    portalRoot: tmpPortal,
    avatarLimit: 2,
    fetchAvatarFn: async (url) => {
      if (url.includes('fail')) throw new Error('network timeout');
      return sameImg;
    }
  });
  assert.equal(avRes.failed, 1);
  assert.equal(avRes.downloaded, 2);
  assert.equal(avRes.cast.length, 4);
  assert.deepEqual(avRes.cast[0], { name: 'CV Fail', role: 'Char Fail' });
  assert.ok(avRes.cast[1].avatarHash && avRes.cast[1].avatarExt === '.png');
  assert.equal(avRes.cast[1].avatarHash, avRes.cast[2].avatarHash); // 相同图片内容去重
  assert.equal(avRes.cast[3].avatarHash, undefined); // 受 avatarLimit=2 限制
  assert.ok(resolveSafeVideoAvatarFile(tmpPortal, avRes.cast[1].avatarHash, avRes.cast[1].avatarExt, null));
  assert.equal(avRes.cast.every((c) => !Object.prototype.hasOwnProperty.call(c, 'avatarUrl')), true);
});

test('V3.2-S3b: 蓝光原盘 .iso 文件名兜底规格解析与 ffprobe 断点复用', async (t) => {
  assert.equal(inferIsoMediaInfoFallback('G:\\1.电影\\test.mkv'), null);

  const up = inferIsoMediaInfoFallback('G:\\1.电影\\[飞屋环游记][Up 2009 UHD BluRay 2160p HEVC TrueHD Atmos 7 1-demo].iso');
  assert.equal(up.resolution, '4K');
  assert.equal(up.videoCodec, 'HEVC');
  assert.equal(up.sourceType, 'BluRay');
  assert.deepEqual(up.audioTracks, [{ codec: 'TrueHD Atmos', channels: 8, language: '' }]);

  const akira = inferIsoMediaInfoFallback('G:\\1.电影\\[阿基拉 1988][4K 原盘][HDR10 TrueHD 5.1].iso');
  assert.equal(akira.resolution, '4K');
  assert.equal(akira.hdr, 'HDR10');
  assert.deepEqual(akira.audioTracks, [{ codec: 'TrueHD', channels: 6, language: '' }]);

  const dv = inferIsoMediaInfoFallback('G:\\1.电影\\[夺宝奇兵 1981][4K 原盘 保留Dolby Vision].iso');
  assert.equal(dv.resolution, '4K');
  assert.equal(dv.hdr, 'Dolby Vision');

  const minimal = inferIsoMediaInfoFallback('G:\\1.电影\\[千与千寻 2001][DIY 双语字幕].iso');
  assert.equal(minimal.resolution, '');
  assert.equal(minimal.sourceType, 'BluRay');
  assert.deepEqual(minimal.audioTracks, []);

  // 集成验证：ffprobe 返回 null 时 .iso 优雅降级落库并记指纹，非 .iso 仍记入异常
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-s3b-iso-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const portalRoot = path.join(tmpDir, 'portal');
  const diskRoot = path.join(tmpDir, 'disk');
  fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
  fs.mkdirSync(path.join(diskRoot, '1.电影'), { recursive: true });
  const isoFile = path.join(diskRoot, '1.电影', '[阿基拉][4K][HDR10 TrueHD 5.1].iso');
  const brokenMkv = path.join(diskRoot, '1.电影', 'broken.mkv');
  fs.writeFileSync(isoFile, Buffer.alloc(64, 1));
  fs.writeFileSync(brokenMkv, Buffer.alloc(64, 2));

  const works = [
    { workKey: 'work:video:movie/iso1', section: 'movie', mediaKind: 'work', diskUid: 'disk-g', primaryVideoRelPath: '1.电影/[阿基拉][4K][HDR10 TrueHD 5.1].iso', title: '阿基拉', offline: false },
    { workKey: 'work:video:movie/mkv1', section: 'movie', mediaKind: 'work', diskUid: 'disk-g', primaryVideoRelPath: '1.电影/broken.mkv', title: '损坏文件', offline: false }
  ];
  const mounts = new Map([['disk-g', diskRoot]]);
  const store1 = readVideoMetadataStore(portalRoot, null);
  const res = await runEnrichFfprobe({
    indexData: { works },
    store: store1,
    cfg: {},
    mounts,
    opts: { enrichFfprobe: true, ffprobeSections: ['movie'], dryRun: false, force: false, overwriteLocked: false },
    portalRoot,
    probeFn: () => null
  });
  assert.equal(res.probed, 1);
  assert.equal(res.failed.length, 1);
  const saved = readVideoMetadataStore(portalRoot, null);
  assert.equal(saved.entries['work:video:movie/iso1'].mediaInfo.hdr, 'HDR10');
  assert.equal(saved.entries['work:video:movie/iso1'].mediaInfo.sourceType, 'BluRay');
  assert.equal(saved.entries['work:video:movie/iso1'].mediaProbeFingerprint.sizeBytes, 64);

  // 二次运行自动指纹跳过
  const res2 = await runEnrichFfprobe({
    indexData: { works: [works[0]] },
    store: saved,
    cfg: {},
    mounts,
    opts: { enrichFfprobe: true, ffprobeSections: ['movie'], dryRun: false, force: false, overwriteLocked: false },
    portalRoot,
    probeFn: () => { throw new Error('should not call ffprobe again'); }
  });
  assert.equal(res2.skippedUpToDate, 1);
});
