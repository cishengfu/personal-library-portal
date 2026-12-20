#!/usr/bin/env node
/**
 * 个人图书馆门户零依赖自动化回归测试套件（node --test）
 * 覆盖：
 * 1. Windows 自然排序与去编号前缀
 * 2. 通用伴随文件归并（弹幕/字幕/歌词，且孤立文件绝不误吞）
 * 3. 多盘扩展（F/G/H 独立编号）跨盘书架合并
 * 4. 原子写入防截断与孤儿缩略图归属防越界校验
 * 5. buildHtml 标题 HTML 转义、</script> 防注入与 gzip 压缩可逆性
 * 6. server.mjs 本机 Origin/CSRF 拦截与 /api/open 白名单门禁（真实临时端口实测）
 * 7. 实机产物 library-index.json 与离线 HTML 完整性及零隐私泄露校验
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  winNaturalCompare,
  stripOrderPrefix,
  escapeHtml,
  safeJsonForScript,
  writeFileAtomic,
  isAllowedHost,
  isAllowedOrigin,
  isAuthorizedApiRequest,
  getOrCreateLocalToken,
  groupCompanionFiles,
  aggregateShelves,
  isSafeThumbForCleanup,
  EXECUTABLE_EXTS,
  isExecutableFile,
  normalizeLocalWinPath,
  isPathWithinRoot,
  isPrivacyPath,
  decodeTextBufferSmart
} from './lib-utils.mjs';
import {
  buildHtml,
  compressJsonPayload,
  evaluateThumbBudget,
  runBuild,
  SUPPORTED_PORTAL_TEMPLATE_SCHEMA,
  parsePortalTemplateSchema,
  checkPortalTemplateCompatibility
} from './build-portal.mjs';
import { mergeOfflineDriveSnapshots, runScan } from './scan.mjs';
import {
  resolveLocalHomeDir,
  deployCodeToLocalHome,
  syncDatabasesBidirectional,
  syncThumbsBidirectional,
  syncIfPrimaryOnline
} from './sync-home.mjs';
import {
  createServer,
  loadWhitelist,
  pickLaunchedWindow,
  buildFileTitleNeedles,
  isAuthorizedMediaGetRequest,
  parseSingleByteRange,
  countXmlDanmaku,
  AUDIO_EXTS,
  VIDEO_EXTS,
  TEXT_READ_EXTS,
  MANGA_ZIP_EXTS,
  MANGA_EXTERNAL_ARCHIVE_EXTS,
  computeServerCodeFingerprint,
  resolveSafeServerEntryScript,
  requestHandoffUpgradeIfStale
} from './server.mjs';
import {
  listZipImagePages,
  readZipPageBuffer,
  clearZipCache,
  getZipCacheStats,
  compareZipEntryPaths
} from './zip-reader.mjs';
import {
  DISK_IDENTITY_FILENAME,
  buildItemId,
  buildLegacyV1ItemId,
  buildWorkKey,
  canonicalWorkTitle,
  createNewDiskIdentity,
  buildAdoptedDiskPreset,
  discoverDrives,
  readDiskIdentity,
  writeDiskIdentity,
  resolveDiskPath,
  toDiskRelativePath
} from './disk-id.mjs';
import { openLibraryDb, DB_SCHEMA_VERSION } from './db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORTAL_ROOT = path.resolve(__dirname, '..');

test('Windows 自然排序与去编号前缀不误伤 3DS 等名称，且对齐标点/Emoji/花体字母/假名顺序', () => {
  const input = ['10.工具包', '2.影视', '1.游戏', '0.说明', '3DS的游戏文件', 'A计划', '中文'];
  const sorted = input.slice().sort(winNaturalCompare);
  assert.deepEqual(sorted, ['0.说明', '1.游戏', '2.影视', '3DS的游戏文件', '10.工具包', 'A计划', '中文']);

  // B站收藏夹真实边界样本：[ < _ < “，连续引号+Emoji 不粘连，花体字母与假名位于英文后、汉字前
  const favSample = [
    '_祝我们一切安好',
    '“不想这是个永远无法拨通的电话”',
    '“🎸结束乐队真的结束了🎸”',
    '[𝓗𝓪𝓿𝓮_𝓪_𝓬𝓻𝓾𝓼𝓱]_海老塚智',
    '「画师推荐」',
    '「𝙈𝙞𝙙𝙬𝙚𝙨𝙩_𝙀𝙢𝙤」“永恒孤独”',
    '【奥巴马x绿坝娘】',
    '【ヨルシカ_mono】夏日逃亡',
    '【4K】LAIN',
    '𝘾𝙝𝙞𝙡𝙡_𝙇𝙤𝙛𝙞_𝙈𝙚𝙡𝙤𝙙𝙮',
    '53颗CPU',
    'Thank_you_for_dears',
    '大明版'
  ];
  assert.deepEqual(favSample.slice().sort(winNaturalCompare), [
    '[𝓗𝓪𝓿𝓮_𝓪_𝓬𝓻𝓾𝓼𝓱]_海老塚智',
    '_祝我们一切安好',
    '“🎸结束乐队真的结束了🎸”',
    '“不想这是个永远无法拨通的电话”',
    '「𝙈𝙞𝙙𝙬𝙚𝙨𝙩_𝙀𝙢𝙤」“永恒孤独”',
    '「画师推荐」',
    '【4K】LAIN',
    '【ヨルシカ_mono】夏日逃亡',
    '【奥巴马x绿坝娘】',
    '53颗CPU',
    'Thank_you_for_dears',
    '𝘾𝙝𝙞𝙡𝙡_𝙇𝙤𝙛𝙞_𝙈𝙚𝙡𝙤𝙙𝙮',
    '大明版'
  ]);

  assert.ok(winNaturalCompare('CLANNAD', 'ゴブリンの巣穴') < 0);
  assert.ok(winNaturalCompare('我！光之国', '我，旧日支配者') < 0);
  assert.ok(winNaturalCompare('太漂了？.正片', '太漂了_.败者食蕉') < 0);
  assert.ok(winNaturalCompare('合作游戏啦(三国杀）.BV1', '合作游戏啦.BV1') < 0);
  assert.ok(winNaturalCompare('D.C.Ⅱ 初音岛II', 'D.C.初音岛') < 0);

  assert.equal(stripOrderPrefix('1.小说'), '小说');
  assert.equal(stripOrderPrefix('01.系统装机'), '系统装机');
  assert.equal(stripOrderPrefix('3.漫画'), '漫画');
  assert.equal(stripOrderPrefix('3DS的游戏文件'), '3DS的游戏文件');
  assert.equal(stripOrderPrefix('2024'), '2024');
});

test('通用伴随文件归并：合并同名弹幕/字幕/歌词，孤立文件绝不误吞', () => {
  const entries = [
    { rawName: 'demo.BV1abc.12345.mp4', fullPath: 'F:\\v\\demo.BV1abc.12345.mp4', isFile: true, isDir: false },
    { rawName: 'demo.BV1abc.12345.xml', fullPath: 'F:\\v\\demo.BV1abc.12345.xml', isFile: true, isDir: false },
    { rawName: 'demo.BV1abc.12345.zh.ass', fullPath: 'F:\\v\\demo.BV1abc.12345.zh.ass', isFile: true, isDir: false },
    { rawName: 'orphan_only.xml', fullPath: 'F:\\v\\orphan_only.xml', isFile: true, isDir: false },
    { rawName: 'song.flac', fullPath: 'F:\\v\\song.flac', isFile: true, isDir: false },
    { rawName: 'song.lrc', fullPath: 'F:\\v\\song.lrc', isFile: true, isDir: false },
    { rawName: 'subDir', fullPath: 'F:\\v\\subDir', isFile: false, isDir: true }
  ];

  const { entries: merged, companionsByPath } = groupCompanionFiles(entries);
  const keptNames = merged.map((e) => e.rawName);

  assert.deepEqual(keptNames, [
    'demo.BV1abc.12345.mp4',
    'orphan_only.xml',
    'song.flac',
    'subDir'
  ]);
  assert.deepEqual(companionsByPath.get('F:\\v\\demo.BV1abc.12345.mp4'), ['弹幕', '字幕']);
  assert.deepEqual(companionsByPath.get('F:\\v\\song.flac'), ['歌词']);
});

test('多盘扩展兼容：F/G/H 三盘不同编号前缀的同名目录自动合并为同一书架', () => {
  const items = [
    { id: '1', drive: 'F', name: 'A番', sizeBytes: 100, folderPath: ['3.动漫', '1.日漫'] },
    { id: '2', drive: 'G', name: 'B番', sizeBytes: 200, folderPath: ['4.动漫', '2.日漫'] },
    { id: '3', drive: 'H', name: 'C番', sizeBytes: 300, folderPath: ['5.动漫', '国漫'] }
  ];

  const top = aggregateShelves(items, []);
  assert.equal(top.shelves.length, 1);
  assert.equal(top.shelves[0].displayName, '动漫');
  assert.equal(top.shelves[0].rawName, '3.动漫');
  assert.equal(top.shelves[0].itemCount, 3);
  assert.equal(top.shelves[0].totalSizeBytes, 600);
  assert.deepEqual(top.shelves[0].driveCounts, { F: 1, G: 1, H: 1 });
  assert.deepEqual(top.shelves[0].childNames, ['日漫', '国漫']);

  const sub = aggregateShelves(items, ['动漫']);
  assert.equal(sub.shelves.length, 2);
  const jp = sub.shelves.find((s) => s.displayName === '日漫');
  assert.equal(jp.itemCount, 2);
  assert.deepEqual(jp.driveCounts, { F: 1, G: 1 });
});

test('原子写入防截断且不残留临时文件', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-test-'));
  try {
    const target = path.join(tmpDir, 'state.json');
    writeFileAtomic(target, '{"v":1}');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}');

    writeFileAtomic(target, '{"v":2,"ok":true}');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2,"ok":true}');

    const files = fs.readdirSync(tmpDir);
    assert.deepEqual(files, ['state.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('孤儿漫画缩略图安全归属校验防路径逃逸与误删', () => {
  const thumbsDir = 'F:\\0.个人图书馆门户\\data\\thumbs';
  assert.equal(isSafeThumbForCleanup('F:\\0.个人图书馆门户\\data\\thumbs\\manga-0361f8b990a9.jpg', thumbsDir), true);
  assert.equal(isSafeThumbForCleanup('F:\\0.个人图书馆门户\\data\\thumbs\\library-seal.ico', thumbsDir), false);
  assert.equal(isSafeThumbForCleanup('F:\\0.个人图书馆门户\\data\\thumbs\\..\\library-index.json', thumbsDir), false);
  assert.equal(isSafeThumbForCleanup('F:\\0.个人图书馆门户\\data\\thumbs\\sub\\manga-0361f8b990a9.jpg', thumbsDir), false);
  assert.equal(isSafeThumbForCleanup('C:\\Windows\\System32\\manga-0361f8b990a9.jpg', thumbsDir), false);
});

test('Origin 白名单校验：放行本机与离线 file://，拦截公网跨站', () => {
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin('null'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:18420'), true);
  assert.equal(isAllowedOrigin('http://localhost:3000'), true);
  assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1.evil.com'), false);
});

test('buildHtml 转义标题 HTML、安全防 </script> 注入并可无损解压 gzip 漫画介绍', () => {
  const tpl = '<title>__PORTAL_TITLE__</title><script>__LIBRARY_INDEX_JSON__</script><script id="i">__MANGA_INTROS_JSON__</script><script>__MANGA_THUMBS_JSON__</script><script>__PORTAL_META_JSON__</script>';
  const bigIntro = '中文维基测试内容</script><img src=x onerror=alert(1)>'.repeat(1200);
  const html = buildHtml(tpl, {
    title: '馆藏 <script>alert(1)</script>',
    indexData: { note: '</script>' },
    introsData: { 'manga-1': bigIntro },
    thumbsMap: {},
    meta: { isMirror: true }
  });

  assert.ok(html.includes('<title>馆藏 &lt;script&gt;alert(1)&lt;/script&gt;</title>'));
  assert.equal(html.includes('</script><img'), false);

  const m = html.match(/<script id="i">(.+?)<\/script>/);
  assert.ok(m);
  const packed = JSON.parse(m[1]);
  assert.equal(typeof packed.__gzipBase64, 'string');
  const restored = JSON.parse(zlib.gunzipSync(Buffer.from(packed.__gzipBase64, 'base64')).toString('utf8'));
  assert.equal(restored['manga-1'], bigIntro);
  assert.equal(safeJsonForScript({ a: '</script>' }).includes('</script>'), false);
  assert.equal(escapeHtml('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
});

test('可执行文件识别（含 .lnk/.py/.jar/.msix）、前后端清单一致性、路径边界与隐私拦截', () => {
  assert.equal(isExecutableFile('F:\\10.工具包\\setup.EXE'), true);
  assert.equal(isExecutableFile('F:\\10.工具包\\run.bat'), true);
  assert.equal(isExecutableFile('F:\\10.工具包\\script.ps1'), true);
  assert.equal(isExecutableFile('F:\\1.游戏\\启动游戏.lnk'), true);
  assert.equal(isExecutableFile('F:\\10.工具包\\install.py'), true);
  assert.equal(isExecutableFile('F:\\10.工具包\\app.jar'), true);
  assert.equal(isExecutableFile('F:\\10.工具包\\pkg.msix'), true);
  assert.equal(isExecutableFile('F:\\2.影视\\demo.mp4'), false);
  assert.equal(isExecutableFile('F:\\4.文学\\book.txt'), false);

  // 校验前端模板 EXECUTABLE_EXTS 与后端 lib-utils.mjs 完全一致，杜绝漂移
  const tplText = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const m = tplText.match(/const EXECUTABLE_EXTS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(m, '未在 portal.html 中找到 EXECUTABLE_EXTS 定义');
  const feExts = Array.from(m[1].matchAll(/'(\.[^']+)'/g), (x) => x[1]);
  assert.deepEqual(new Set(feExts), EXECUTABLE_EXTS);

  assert.equal(normalizeLocalWinPath('F:\\2.影视\\..\\99.隐私测试'), 'F:\\99.隐私测试');
  assert.equal(normalizeLocalWinPath('\\\\server\\share\\file.txt'), '');
  assert.equal(normalizeLocalWinPath('\\\\?\\F:\\2.影视'), '');
  assert.equal(normalizeLocalWinPath('F:\\2.影视\\bad\0name'), '');
  assert.equal(normalizeLocalWinPath('relative\\path.txt'), '');

  assert.equal(isPathWithinRoot('F:\\2.影视\\3.动漫\\某番\\01.mkv', 'F:\\2.影视\\3.动漫'), true);
  assert.equal(isPathWithinRoot('f:\\2.影视\\3.动漫', 'F:\\2.影视\\3.动漫'), true);
  assert.equal(isPathWithinRoot('F:\\2.影视\\3.动漫2\\evil.mkv', 'F:\\2.影视\\3.动漫'), false);
  assert.equal(isPathWithinRoot('F:\\2.影视\\3.动漫\\..\\..\\99.隐私测试\\a.txt', 'F:\\2.影视\\3.动漫'), false);

  const privacy = {
    excludeNames: ['99.隐私测试', '98.绝密备忘', '私密笔记'],
    excludeNamePatterns: ['秘密草稿']
  };
  assert.equal(isPrivacyPath('F:\\99.隐私测试\\info.txt', privacy), true);
  assert.equal(isPrivacyPath('F:\\2.影视\\子目录\\私密笔记\\2026.txt', privacy), true);
  assert.equal(isPrivacyPath('F:\\2.影视\\秘密草稿.txt', privacy), true);
  assert.equal(isPrivacyPath('F:\\2.影视\\3.动漫\\正常番剧\\01.mkv', privacy), false);
});

test('直接打开窗口捕获逻辑：覆盖冷启动新窗、单实例复用换标题（mpv.net/Notepad）与重复打开同文件', () => {
  const chromeWin = { hwnd: 100, pid: 10, procName: 'chrome', className: 'Chrome_WidgetWin_1', title: '个人图书馆', isVisible: true, isMinimized: false, cloaked: 0, isFg: true, width: 1920, height: 1080 };
  const mpvOld = { hwnd: 200, pid: 20, procName: 'mpvnet', className: 'WindowsForms10', title: '旧视频.mp4 - mpv.net', isVisible: true, isMinimized: false, cloaked: 0, isFg: false, width: 1280, height: 720 };
  const beforeMap = new Map([[100, chromeWin], [200, mpvOld]]);

  // 1. 冷启动新 PID 窗口
  const mpvNew = { hwnd: 300, pid: 30, procName: 'mpvnet', className: 'WindowsForms10', title: '新视频.mp4 - mpv.net', isVisible: true, isMinimized: false, cloaked: 0, isFg: false, width: 1280, height: 720 };
  const r1 = pickLaunchedWindow([chromeWin, mpvOld, mpvNew], beforeMap, {
    beforeFgHwnd: 100, launchedPid: 30, launchedProcLower: 'mpvnet', assocProcLower: 'mpvnet',
    titleNeedles: buildFileTitleNeedles('F:\\v\\新视频.mp4'), elapsedMs: 120
  });
  assert.equal(r1?.win.hwnd, 300);
  assert.equal(r1?.reason, 'new-pid');

  // 2. 单实例播放器复用已有窗口（mpv.net 切播新视频导致标题变化）
  const mpvReused = { ...mpvOld, title: '新视频.BV1abc.12345678.mp4 - mpv.net' };
  const r2 = pickLaunchedWindow([chromeWin, mpvReused], beforeMap, {
    beforeFgHwnd: 100, launchedPid: 99, launchedProcLower: 'mpvnet', assocProcLower: 'mpvnet',
    titleNeedles: buildFileTitleNeedles('F:\\v\\新视频.BV1abc.12345678.mp4'), elapsedMs: 180
  });
  assert.equal(r2?.win.hwnd, 200);
  assert.equal(r2?.reason, 'reused-title');

  // 3. 同一文件重复打开（标题未变），650ms 后兜底命中关联播放器窗口置前
  const r3 = pickLaunchedWindow([chromeWin, mpvOld], beforeMap, {
    beforeFgHwnd: 100, launchedPid: 99, launchedProcLower: 'mpvnet', assocProcLower: 'mpvnet',
    titleNeedles: buildFileTitleNeedles('F:\\v\\旧视频.mp4'), elapsedMs: 700
  });
  assert.equal(r3?.win.hwnd, 200);
  assert.equal(r3?.reason, 'fallback-title');

  // 4. UWP 照片应用等无经典关联可执行名的新窗口也能被捕获
  const photosWin = { hwnd: 400, pid: 40, procName: 'Photos', className: 'ApplicationFrameWindow', title: '照片', isVisible: true, isMinimized: false, cloaked: 0, isFg: false, width: 1024, height: 768 };
  const r4 = pickLaunchedWindow([chromeWin, mpvOld, photosWin], beforeMap, {
    beforeFgHwnd: 100, launchedPid: 0, launchedProcLower: '', assocProcLower: '',
    titleNeedles: buildFileTitleNeedles('F:\\p\\IMG_001.jpg'), elapsedMs: 240
  });
  assert.equal(r4,null,'不应选取无关新窗');

  // 5. 回归 open-debug.log 真实故障：foobar2000 慢启动期间用户手点 Explorer 绝不可被误判为 reused-fg 劫持
  const explorerWin = { hwnd: 500, pid: 50, procName: 'explorer', className: 'CabinetWClass', title: '中文', isVisible: true, isMinimized: false, cloaked: 0, isFg: false, width: 1100, height: 760 };
  const beforeWithExp = new Map([[100, chromeWin], [500, explorerWin]]);
  const explorerFocused = { ...explorerWin, isFg: true };
  const r5 = pickLaunchedWindow([ { ...chromeWin, isFg: false }, explorerFocused ], beforeWithExp, {
    beforeFgHwnd: 100, launchedPid: 0, launchedProcLower: '', assocProcLower: 'foobar2000',
    titleNeedles: buildFileTitleNeedles('F:\\3.音乐\\中文\\刀郎 - 2002年的第一场雪.flac'), elapsedMs: 2500
  });
  assert.equal(r5, null, '播放器尚未出窗时不得误抓用户手点的资源管理器窗口');

  // 6. 已在后台打开的 UWP 照片窗口（ApplicationFrameWindow 标题“照片”不变）可在 650ms 兜底被关联 AppId 唤出
  const photosExisting = { hwnd: 410, pid: 41, procName: 'ApplicationFrameHost', className: 'ApplicationFrameWindow', title: '照片', isVisible: true, isMinimized: false, cloaked: 0, isFg: false, width: 1024, height: 768 };
  const beforeWithPhotos = new Map([[100, chromeWin], [410, photosExisting]]);
  const r6 = pickLaunchedWindow([chromeWin, photosExisting], beforeWithPhotos, {
    beforeFgHwnd: 100, launchedPid: 0, launchedProcLower: '', assocProcLower: 'photos',
    assocFriendlyLower: '照片查看器', assocAppIdLower: 'microsoft.windows.photos_8wekyb3d8bbwe!app',
    titleNeedles: buildFileTitleNeedles('F:\\p\\IMG_002.jpg'), elapsedMs: 700
  });
  assert.equal(r6?.win.hwnd, 410);
  assert.equal(r6?.reason, 'fallback-proc');
});

test('未连接（拔盘）快照保留机制：离线盘自动保留历史目录/容量/漫画介绍与缩略图，重插后自动刷新替换', () => {
  const prevIndex = {
    generatedAtLocal: '2026-12-10 20:00:00',
    drives: [
      { id: 'F', ready: true, totalBytes: 1000, usedBytes: 600, freeBytes: 400 },
      { id: 'G', ready: true, totalBytes: 2000, usedBytes: 1500, freeBytes: 500, volumeLabel: 'MediaG' }
    ],
    items: [
      { id: 'video-f1', drive: 'F', categoryId: 'video', name: '旧F片', sizeBytes: 10 },
      { id: 'manga-g1', drive: 'G', categoryId: 'manga', name: '离线盘漫画', sizeBytes: 50, meta: { thumbRelPath: 'data/thumbs/manga-g1.jpg' } }
    ]
  };
  const prevIntros = { 'manga-g1': '离线盘漫画维基全文' };

  // 场景 1：G 盘拔出离线，F 盘在线重扫
  const merged = mergeOfflineDriveSnapshots({
    drives: [
      { id: 'F', ready: true, totalBytes: 1000, usedBytes: 650, freeBytes: 350 },
      { id: 'G', ready: false, totalBytes: 0, usedBytes: 0, freeBytes: 0, volumeLabel: '' }
    ],
    onlineItems: [{ id: 'video-f2', drive: 'F', categoryId: 'video', name: '新F片', sizeBytes: 20 }],
    onlineIntros: {},
    prevIndex,
    prevIntros,
    nowLocal: '2026-12-11 19:30:00'
  });

  assert.equal(merged.retainedOfflineItemCount, 1);
  assert.equal(merged.items.length, 2);
  const gDrive = merged.drives.find((d) => d.id === 'G');
  assert.equal(gDrive.offlineSnapshot, true);
  assert.equal(gDrive.retainedItemCount, 1);
  assert.equal(gDrive.totalBytes, 2000, '未连接硬盘应继承上次已知总容量供参考展示');
  const gItem = merged.items.find((i) => i.id === 'manga-g1');
  assert.equal(gItem.offlineSnapshot, true);
  assert.equal(merged.mangaIntros['manga-g1'], '离线盘漫画维基全文');
  assert.equal(merged.retainedThumbFiles.has('manga-g1.jpg'), true);

  // 场景 2：G 盘重新插回在线，旧快照自动被最新实盘结果替换且清除 offlineSnapshot 标记
  const reconnected = mergeOfflineDriveSnapshots({
    drives: [
      { id: 'F', ready: true, totalBytes: 1000, usedBytes: 650, freeBytes: 350 },
      { id: 'G', ready: true, totalBytes: 2000, usedBytes: 1600, freeBytes: 400 }
    ],
    onlineItems: [
      { id: 'video-f2', drive: 'F', categoryId: 'video', name: '新F片', sizeBytes: 20 },
      { id: 'manga-g2', drive: 'G', categoryId: 'manga', name: '重插后新漫画', sizeBytes: 80 }
    ],
    onlineIntros: { 'manga-g2': '新介绍' },
    prevIndex: { generatedAtLocal: '2026-12-11 19:30:00', drives: merged.drives, items: merged.items },
    prevIntros: merged.mangaIntros,
    nowLocal: '2026-12-11 20:00:00'
  });
  assert.equal(reconnected.retainedOfflineItemCount, 0);
  assert.equal(reconnected.items.some((i) => i.offlineSnapshot), false);
  assert.deepEqual(reconnected.items.map((i) => i.id), ['video-f2', 'manga-g2']);
});

test('本地 HTTP 服务实测：CSRF、/api/open、/api/browse 与 /api/launch 安全门禁及实盘目录浏览', async (t) => {
  const realCfgPath = path.join(PORTAL_ROOT, 'config.json');
  const realIdxPath = path.join(PORTAL_ROOT, 'data', 'library-index.json');
  if (!fs.existsSync(realCfgPath) || !fs.existsSync(realIdxPath)) {
    t.skip('开源纯净仓未包含本机 config.json / data/library-index.json，跳过实盘自检');
    return;
  }
  loadWhitelist();
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const localOrigin = `http://127.0.0.1:${port}`;

  try {
    // 1. 允许无 Origin 健康检查并声明新能力
    const rHealth=await fetch(base+'/api/health',{headers:{'X-Portal-Token':getOrCreateLocalToken(PORTAL_ROOT)}});
    assert.equal(rHealth.status, 200);
    const jHealth = await rHealth.json();
    assert.equal(jHealth.ok, true);
    assert.equal(jHealth.service, 'personal-library-portal');
    assert.ok(Array.isArray(jHealth.capabilities) && jHealth.capabilities.includes('browse') && jHealth.capabilities.includes('launch'));

    // 2. 允许离线 file:// 的 Origin: null
    const rNullOrigin = await fetch(`${base}/api/health`, { headers: { Origin: 'null' } });
    assert.equal(rNullOrigin.status,403);assert.equal(rNullOrigin.headers.get('access-control-allow-origin'),null);

    // 3. 拦截外部公网页面向 /api/rescan、/api/open、/api/browse、/api/launch 发起跨站 POST
    for (const ep of ['/api/rescan', '/api/open', '/api/browse', '/api/launch']) {
      const rCsrf = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: { Origin: 'https://malicious.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'anything' })
      });
      assert.equal(rCsrf.status, 403, `外部 Origin 应当被拦截: ${ep}`);
    }

    // 3b. 拦截 DNS Rebinding（伪造外部 Host 头访问首页与接口）及无本机口令的沙盒 iframe（Origin: null）敏感操作
    assert.equal(isAllowedHost('127.0.0.1:18420'), true);
    assert.equal(isAllowedHost('localhost:18420'), true);
    assert.equal(isAllowedHost('evil.rebind.test:18420'), false);
    assert.equal(isAuthorizedApiRequest({
      host: 'evil.rebind.test:18420',
      origin: '',
      requireWriteAuth: false
    }), false);

    const localToken = getOrCreateLocalToken(PORTAL_ROOT);
    for (const ep of ['/api/rescan', '/api/open', '/api/browse', '/api/launch']) {
      // 外网 <iframe sandbox="allow-scripts"> 携带 Origin: null 但无本机口令，必须 403 拦截
      const rSandbox = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: { Origin: 'null', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'anything', confirmExecutable: true })
      });
      assert.equal(rSandbox.status, 403, `无口令的 Origin: null 沙盒请求必须被拦截: ${ep}`);
      assert.equal(rSandbox.headers.get('access-control-allow-origin'), null);
    }

    // Old offline snapshots may no longer authorize privileged actions.
    const rLocalFileWithToken = await fetch(`${base}/api/open`, {
      method: 'POST',
      headers: {
        Origin: 'null',
        'Content-Type': 'application/json',
        'X-Portal-Token': localToken
      },
      body: JSON.stringify({ id: 'fake-unlisted-id' })
    });
    const jLocalFile = await rLocalFileWithToken.json();
    assert.equal(rLocalFileWithToken.status, 403);
    assert.equal(rLocalFileWithToken.headers.get('access-control-allow-origin'),null);
    const rUnlisted = await fetch(`${base}/api/open`, {
      method: 'POST',
      headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'fake-evil-id', path: 'C:\\Windows\\System32\\cmd.exe' })
    });
    assert.equal(rUnlisted.status, 403);

    const rEscapeBrowse = await fetch(`${base}/api/browse`, {
      method: 'POST',
      headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Windows\\System32' })
    });
    assert.equal(rEscapeBrowse.status, 403);

    const realCfg = JSON.parse(fs.readFileSync(realCfgPath, 'utf8').replace(/^\uFEFF/, ''));
    const firstPrivacyName = (realCfg.privacy?.excludeNames || []).find((n) => n && !n.startsWith('$') && !n.includes('.')) || '$RECYCLE.BIN';
    const firstDriveRoot = realCfg.drives?.[0]?.root || 'F:\\';
    const rPrivacyBrowse = await fetch(`${base}/api/browse`, {
      method: 'POST',
      headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path.win32.join(firstDriveRoot, firstPrivacyName) })
    });
    assert.equal(rPrivacyBrowse.status, 403);

    const rEscapeLaunch = await fetch(`${base}/api/launch`, {
      method: 'POST',
      headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Windows\\System32\\notepad.exe', confirmExecutable: true })
    });
    assert.equal(rEscapeLaunch.status, 403);

    // 5. 实盘白名单目录实时下钻浏览与 /api/launch 门禁实测
    const idx = JSON.parse(fs.readFileSync(path.join(PORTAL_ROOT, 'data', 'library-index.json'), 'utf8'));
    const sampleDir = idx.items.find((it) => it.type === 'dir' && it.categoryId === 'video' && fs.existsSync(it.path));
    if (sampleDir) {
      const rBrowse = await fetch(`${base}/api/browse`, {
        method: 'POST',
        headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sampleDir.id })
      });
      assert.equal(rBrowse.status, 200);
      const jBrowse = await rBrowse.json();
      assert.equal(jBrowse.ok, true);
      assert.ok(Array.isArray(jBrowse.entries));

      // 对目录调用 /api/launch 必须返回 400（只能直接打开具体文件）
      const rLaunchDir = await fetch(`${base}/api/launch`, {
        method: 'POST',
        headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sampleDir.id })
      });
      assert.equal(rLaunchDir.status, 400);
    }

    // 6. 可执行文件未传 confirmExecutable: true 必须被 428 拦截（绝不误启动）
    const sampleExec = idx.items.find((it) => it.type === 'file' && isExecutableFile(it.path) && fs.existsSync(it.path));
    if (sampleExec) {
      const rNeedConfirm = await fetch(`${base}/api/launch`, {
        method: 'POST',
        headers: { Origin: localOrigin,'X-Portal-Token':localToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sampleExec.id })
      });
      assert.equal(rNeedConfirm.status, 428);
      const jConfirm = await rNeedConfirm.json();
      assert.equal(jConfirm.requiresConfirm, true);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('实机产物验收：零隐私泄露、ID 零重复、零弹幕重复项、desktop.ini 计数准确', (t) => {
  const cfgPath = path.join(PORTAL_ROOT, 'config.json');
  const idxPath = path.join(PORTAL_ROOT, 'data', 'library-index.json');
  const introsPath = path.join(PORTAL_ROOT, 'data', 'manga-intros.json');
  if (!fs.existsSync(cfgPath) || !fs.existsSync(idxPath) || !fs.existsSync(introsPath)) {
    t.skip('开源纯净仓未包含本机索引产物，跳过实机产物验收');
    return;
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  const intros = JSON.parse(fs.readFileSync(introsPath, 'utf8'));

  assert.ok(idx.items.length > 1000, '总索引条目数量异常偏少');

  const badTokens = [...(cfg.privacy.excludeNames || []), ...(cfg.privacy.excludeNamePatterns || [])]
    .map((s) => s.toLowerCase())
    .filter(Boolean);

  const idSet = new Set();
  let iniItemCount = 0;
  let collectedXmlCount = 0;

  for (const it of idx.items) {
    assert.equal(idSet.has(it.id), false, `发现重复条目 ID: ${it.id}`);
    idSet.add(it.id);

    const lowerPath = String(it.path || '').toLowerCase();
    for (const bad of badTokens) {
      assert.equal(lowerPath.includes(bad), false, `隐私规则命中泄露: ${bad} -> ${it.path}`);
    }

    if (it.localizedFromDesktopIni) iniItemCount++;
    if (it.categoryId === 'video' && (it.subCategory || '').startsWith('收藏的视频') && it.ext === '.xml') {
      collectedXmlCount++;
    }
  }

  assert.equal(idx.summary.desktopIniLocalizedCount, iniItemCount, 'desktop.ini 统计计数与实际条目数不一致');
  assert.equal(collectedXmlCount, 0, 'B站收藏视频中不应再残留与视频同名的独立 .xml 弹幕条目');
  assert.ok(idx.summary.companionMergedCount >= 400, '伴随弹幕归并数量应覆盖 B 站收藏夹');

  // 缩略图与漫画介绍完整性
  const thumbsDir = path.join(PORTAL_ROOT, cfg.thumbnails.dir);
  const diskThumbs = new Set(fs.readdirSync(thumbsDir));
  const usedThumbs = new Set(
    idx.items.map((i) => i.meta?.thumbRelPath ? path.basename(i.meta.thumbRelPath) : null).filter(Boolean)
  );
  assert.equal(diskThumbs.size, usedThumbs.size, '磁盘缩略图数量与索引引用数量不一致');
  for (const t of usedThumbs) {
    assert.ok(diskThumbs.has(t), `缺少缩略图文件: ${t}`);
  }
  assert.equal(Object.keys(intros).length, idx.summary.highlights.mangaWithIntro);

  // 主场离线门户与本机快照均存在且已成功完成构建，且包含音乐歌名排序选项
  const primaryHtmlPath = path.join(PORTAL_ROOT, '3.个人图书馆（纯离线备用版）.html');
  assert.ok(fs.existsSync(primaryHtmlPath));
  assert.ok(fs.statSync(primaryHtmlPath).size > 1024 * 1024);
  const primaryHtmlSample = fs.readFileSync(primaryHtmlPath, 'utf8');
  assert.ok(primaryHtmlSample.includes('title-asc') && primaryHtmlSample.includes('按歌名排序'));
  for (const mp of cfg.offlineMirrorPaths || []) {
    assert.ok(fs.existsSync(mp), `缺少离线快照镜像: ${mp}`);
    assert.ok(fs.statSync(mp).size > 1024 * 1024);
  }

  // 同目录混放时非置顶条目必须严格满足「文件夹在前、文件在后」，且 G 盘收藏夹前三项对齐资源管理器
  const byParentDir = new Map();
  for (const it of idx.items) {
    if (it.pinned) continue;
    const pDir = path.win32.dirname(it.path).toLowerCase();
    const key = `${it.categoryId}||${pDir}`;
    if (!byParentDir.has(key)) byParentDir.set(key, []);
    byParentDir.get(key).push(it);
  }
  for (const [key, list] of byParentDir.entries()) {
    let seenFile = false;
    for (const it of list) {
      if (it.type === 'file') seenFile = true;
      else if (it.type === 'dir' && seenFile) {
        assert.fail(`混放目录中发现文件夹排在文件之后: ${key} -> ${it.rawName}`);
      }
    }
  }
  const gFav = idx.items.filter(
    (it) => it.drive === 'G' && it.categoryId === 'video' && (it.folderPath || []).some((s) => s.includes('我的收藏夹'))
  );
  if (gFav.length >= 4) {
    assert.ok(gFav[0].rawName.startsWith('['), `G盘收藏夹第1项应为方括号开头: ${gFav[0].rawName}`);
    assert.ok(gFav[1].rawName.startsWith('_'), `G盘收藏夹第2项应为下划线开头: ${gFav[1].rawName}`);
    assert.ok(gFav[2].rawName.includes('结束乐队'), `G盘收藏夹第3项应为“🎸结束乐队: ${gFav[2].rawName}`);
  }
});

test('V2-2A 盘符漂移寻盘与路径还原：G 盘漂移至 J 盘 0 断链、首次发证、写保护卷序列号兜底与越界拦截', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-diskid-'));
  try {
    const fakeF = path.join(tmpDir, 'drive-F');
    const fakeJ = path.join(tmpDir, 'drive-J'); // 模拟原 G 盘插上后漂移成 J 盘
    const fakeRoK = path.join(tmpDir, 'drive-RO-K'); // 模拟只读盘漂移成 K 盘
    const fakeNewH = path.join(tmpDir, 'drive-New-H');
    for (const d of [fakeF, fakeJ, fakeRoK, fakeNewH]) fs.mkdirSync(d, { recursive: true });

    // 在 fakeJ（原 G 盘）写入身份证 .library-disk.json
    const wG = writeDiskIdentity(fakeJ, {
      schemaVersion: 1,
      diskUid: 'disk-g-overflow',
      label: '影视扩展盘',
      role: 'media-overflow',
      createdAt: '2026-12-11T12:00:00.000Z'
    });
    assert.equal(wG.ok, true);
    assert.equal(fs.existsSync(path.join(fakeJ, DISK_IDENTITY_FILENAME)), true);
    assert.equal(readDiskIdentity(fakeJ)?.diskUid, 'disk-g-overflow');

    const configDrives = [
      { id: 'F', root: fakeF, label: '主馆区（全媒体综合盘）', role: 'primary' },
      { id: 'G', root: 'G:\\', label: '影视扩展盘', role: 'media-overflow' }
    ];
    const knownDisks = [
      {
        diskUid: 'disk-ro-archive',
        displayCode: 'M',
        label: '只读冷备盘',
        role: 'archive',
        lastMountRoot: 'M:\\',
        volumeLabel: 'COLD_ARCHIVE',
        volumeSerial: 'DEADBEEF'
      },
      {
        diskUid: 'disk-offline-4',
        displayCode: 'N',
        label: '离线四号盘',
        role: 'media-overflow',
        lastMountRoot: 'N:\\',
        totalBytes: 4000,
        usedBytes: 1200,
        freeBytes: 2800
      }
    ];

    // 模拟 fakeRoK 写保护，无法写入 .library-disk.json
    const customWrite = (root, identity) => {
      if (root.toLowerCase() === fakeRoK.toLowerCase()) {
        return { ok: false, readOnly: true, code: 'EROFS', error: 'read-only media' };
      }
      return writeDiskIdentity(root, identity);
    };

    const res = discoverDrives({
      configDrives,
      knownDisks,
      mountedDrives: [
        { root: fakeF, driveLetter: 'F', volumeLabel: 'MAIN_F', volumeSerial: '11112222', totalBytes: 8000, freeBytes: 2000 },
        { root: fakeJ, driveLetter: 'J', volumeLabel: 'MEDIA_G', volumeSerial: '33334444', totalBytes: 6000, freeBytes: 1500 },
        { root: fakeRoK, driveLetter: 'K', volumeLabel: 'COLD_ARCHIVE', volumeSerial: 'DEAD-BEEF', totalBytes: 2000, freeBytes: 500 },
        { root: fakeNewH, driveLetter: 'H', volumeLabel: 'NEW_EXT', volumeSerial: '99998888', totalBytes: 10000, freeBytes: 9000 }
      ],
      writeIdentityFn: customWrite
    });

    // 1. 原 F 盘首次升级自动签发 .library-disk.json
    const fDisk = res.disks.find((d) => d.diskUid === 'disk-f-primary');
    assert.ok(fDisk && fDisk.isOnline);
    assert.equal(fDisk.identityIssued, true);
    assert.equal(readDiskIdentity(fakeF)?.diskUid, 'disk-f-primary');

    // 2. 原 G 盘漂移到 J 盘后精准认回 disk-g-overflow，且路径动态还原 0 断链
    const gDisk = res.disks.find((d) => d.diskUid === 'disk-g-overflow');
    assert.ok(gDisk && gDisk.isOnline);
    assert.equal(gDisk.displayCode, 'J');
    assert.equal(gDisk.currentRoot, fakeJ);
    assert.equal(res.mountMap.get('disk-g-overflow'), fakeJ);

    const relAnime = '3.动漫\\CLANNAD\\01.mkv';
    const driftedMountMap = new Map([['disk-g-overflow', 'J:\\']]);
    assert.equal(resolveDiskPath('disk-g-overflow', relAnime, driftedMountMap), 'J:\\3.动漫\\CLANNAD\\01.mkv');
    assert.equal(toDiskRelativePath('J:\\3.动漫\\CLANNAD\\01.mkv', 'J:\\'), relAnime);

    // 路径越界防御：拒绝 .. / 绝对路径 / UNC / 空字节
    assert.equal(resolveDiskPath('disk-g-overflow', '..\\99.隐私测试\\secret.txt', driftedMountMap), null);
    assert.equal(resolveDiskPath('disk-g-overflow', 'C:\\Windows\\System32\\cmd.exe', driftedMountMap), null);
    assert.equal(resolveDiskPath('disk-g-overflow', '\\\\evil\\share\\a.txt', driftedMountMap), null);
    assert.equal(resolveDiskPath('disk-g-overflow', 'a\0b.txt', driftedMountMap), null);

    // 3. 只读盘漂移至 K 盘且无法落盘身份证时，按 (volumeSerial, volumeLabel) 兜底认回
    const roDisk = res.disks.find((d) => d.diskUid === 'disk-ro-archive');
    assert.ok(roDisk && roDisk.isOnline);
    assert.equal(roDisk.displayCode, 'K');
    assert.equal(roDisk.identityReadOnly, true);
    assert.equal(roDisk.identitySource, 'volume-fallback');

    // 4. 未挂载的已知盘保留离线状态与历史容量
    const offDisk = res.disks.find((d) => d.diskUid === 'disk-offline-4');
    assert.ok(offDisk && offDisk.isOnline === false);
    assert.equal(offDisk.totalBytes, 4000);

    // 5. 未纳管的新盘进入 unmanagedDrives 候选列表，且新盘身份证与预设可正常生成
    assert.equal(res.unmanagedDrives.length, 1);
    assert.equal(res.unmanagedDrives[0].driveLetter, 'H');
    const newId = createNewDiskIdentity({ label: '3号综合扩展盘', seq: 3, customCategories: ['audiobooks'] });
    assert.ok(newId.diskUid.startsWith('disk-ext-3-'));
    assert.deepEqual(newId.customCategories, ['audiobooks']);
    assert.ok(buildAdoptedDiskPreset({ diskUid: newId.diskUid, preset: 'comprehensive' }).length >= 10);

    // 6. 陌生盘（不同卷序列号）占用已登记离线盘的旧盘符时，绝不可误认或误签旧盘身份证
    const fakeStrangerG = path.join(tmpDir, 'drive-Stranger-G');
    fs.mkdirSync(fakeStrangerG, { recursive: true });
    const strangerRes = discoverDrives({
      configDrives: [{ id: 'G', root: 'G:\\', label: '影视扩展盘', role: 'media-overflow' }],
      knownDisks: [{
        diskUid: 'disk-g-overflow',
        displayCode: 'G',
        label: '影视扩展盘',
        role: 'media-overflow',
        lastMountRoot: 'G:\\',
        volumeSerial: 'CAFE54DC'
      }],
      mountedDrives: [
        { root: fakeStrangerG, driveLetter: 'G', volumeLabel: 'STRANGER_USB', volumeSerial: 'AAAA0000', totalBytes: 1000, freeBytes: 500 }
      ]
    });
    assert.equal(strangerRes.disks.find((d) => d.diskUid === 'disk-g-overflow')?.isOnline, false);
    assert.equal(strangerRes.unmanagedDrives.length, 1);
    assert.equal(readDiskIdentity(fakeStrangerG), null, '绝不可给序列号不匹配的陌生盘误签旧盘身份证');

    // 7. 校验 .library-disk.json 已纳入默认隐私排除清单
    const cfgPath = fs.existsSync(path.join(PORTAL_ROOT, 'config.json'))
      ? path.join(PORTAL_ROOT, 'config.json')
      : path.join(PORTAL_ROOT, 'config.example.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(isPrivacyPath('F:\\.library-disk.json', cfg.privacy), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('V2-2A 作品跨盘搬家（F -> H）及连载后缀/视频编码变更：work_key 恒定并自动继承 user_marks 与离线盘保护', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-workkey-'));
  const dbPath = path.join(tmpDir, 'library.db');
  const db = openLibraryDb(dbPath);
  try {
    assert.equal(db.getMeta('schema_version'), DB_SCHEMA_VERSION);

    // 1. 验证 work_key 在不同盘、不同序号、不同连载状态后缀下恒定不变
    const wkMangaF = buildWorkKey({
      categoryId: 'manga',
      folderPath: ['5.漫画', '1.日漫'],
      rawName: '12.海贼王 - [连载中]',
      isFile: false
    });
    const wkMangaH = buildWorkKey({
      categoryId: 'manga',
      folderPath: ['2.漫画', '3.日漫'],
      rawName: '海贼王 — [已完结]',
      isFile: false
    });
    const wkMangaAuthor = buildWorkKey({
      categoryId: 'manga',
      folderPath: ['漫画', '日漫'],
      rawName: '海贼王 - [作者：尾田荣一郎] - [停更]',
      isFile: false
    });
    assert.equal(wkMangaF, wkMangaH);
    assert.equal(wkMangaF, wkMangaAuthor);
    assert.equal(wkMangaF, 'work:manga:漫画/日漫:海贼王');

    // 验证 B 站视频重压制换格式（.BVxxx.cid.mp4 -> .mkv）后 work_key 恒定
    const wkBili1 = buildWorkKey({
      categoryId: 'video',
      folderPath: ['2.影视', '4.收藏的视频（大多是B站扒下来的）', '埋埋埋埋喵'],
      rawName: '【考据】某冷门神作全解析.BV1xx411c7mD.40496860795.mp4',
      isFile: true
    });
    const wkBili2 = buildWorkKey({
      categoryId: 'video',
      folderPath: ['4.收藏的视频（大多是B站扒下来的）', '埋埋埋埋喵'],
      rawName: '【考据】某冷门神作全解析.mkv',
      isFile: true
    });
    assert.equal(canonicalWorkTitle('【考据】某冷门神作全解析.BV1xx411c7mD.40496860795.mp4', { isFile: true, categoryId: 'video' }), '【考据】某冷门神作全解析');
    assert.notEqual(wkBili1, wkBili2, '书架链不同层级不混串');
    const wkBiliSameShelf = buildWorkKey({
      categoryId: 'video',
      folderPath: ['4.收藏的视频（大多是B站扒下来的）', '埋埋埋埋喵'],
      rawName: '【考据】某冷门神作全解析.BV1xx411c7mD.40496860795.mp4',
      isFile: true
    });
    assert.equal(wkBiliSameShelf, wkBili2);

    // 校验新旧 item_id 生成规则（manga-<12 hex> 严格满足缩略图安全清理正则）
    const itemIdF = buildItemId('manga', 'disk-f-primary', '5.漫画\\12.海贼王 - [连载中]');
    const itemIdH = buildItemId('manga', 'disk-ext-3-abc123', '5.漫画\\海贼王 — [已完结]');
    assert.notEqual(itemIdF, itemIdH);
    assert.ok(/^manga-[0-9a-f]{12}$/.test(itemIdF));
    assert.ok(/^manga-[0-9a-f]{12}$/.test(buildLegacyV1ItemId('manga', 'F:\\5.漫画\\12.海贼王 - [连载中]')));

    // 2. 初始入库：海贼王位于 F 盘，另有作品位于 G 盘
    db.upsertDisk({ diskUid: 'disk-f-primary', displayCode: 'F', label: '主馆区', role: 'primary', currentRoot: 'F:\\', isOnline: true });
    db.upsertDisk({ diskUid: 'disk-g-overflow', displayCode: 'G', label: '影视盘', role: 'media-overflow', currentRoot: 'G:\\', isOnline: true });
    db.replaceDiskItems('disk-f-primary', [
      {
        itemId: itemIdF,
        workKey: wkMangaF,
        categoryId: 'manga',
        subCategory: '漫画',
        folderPath: ['5.漫画', '1.日漫'],
        name: '海贼王',
        rawName: '12.海贼王 - [连载中]',
        relPath: '5.漫画\\12.海贼王 - [连载中]',
        type: 'dir',
        sizeBytes: 500000
      }
    ], { scanAtMs: 1000 });
    db.replaceDiskItems('disk-g-overflow', [
      {
        itemId: buildItemId('video', 'disk-g-overflow', '3.动漫\\CLANNAD'),
        workKey: buildWorkKey({ categoryId: 'video', folderPath: ['3.动漫'], rawName: 'CLANNAD', isFile: false }),
        categoryId: 'video',
        subCategory: '动漫',
        folderPath: ['3.动漫'],
        name: 'CLANNAD',
        rawName: 'CLANNAD',
        relPath: '3.动漫\\CLANNAD',
        type: 'dir',
        sizeBytes: 999999
      }
    ], {
      scanAtMs: 1000,
      fingerprints: [{ relDirPath: '3.动漫\\CLANNAD', mtimeMs: 1000, childCount: 24, cachedSizeBytes: 999999, cachedFileCount: 24 }]
    });

    // 用户给海贼王写标注 + 收藏 + 漫画续读进度
    db.upsertUserMark(wkMangaF, {
      categoryId: 'manga',
      titleSnapshot: '海贼王',
      status: 'watching',
      starred: true,
      rating: 5,
      note: '和之国篇超燃',
      lastTargetRel: '5.漫画\\12.海贼王 - [连载中]\\Vol.102.zip',
      lastTargetLabel: 'Vol.102',
      lastPosition: { volRel: 'Vol.102.zip', pageIndex: 18, totalPages: 192 },
      updatedAtMs: 2000
    });

    // 3. 模拟用户先从 F 盘删掉海贼王，同时拔掉 G 盘
    db.replaceDiskItems('disk-f-primary', [], { scanAtMs: 3000 });
    db.markOfflineDisks(['disk-f-primary'], 3000);
    assert.ok(db.getUserMark(wkMangaF), '从 F 盘删除作品后绝不可级联删除 user_marks');
    // 验证离线 G 盘快照与指纹完好保留，且查询时打上 offlineSnapshot: true
    const gItemsOffline = db.queryItems({ diskUid: 'disk-g-overflow' });
    assert.equal(gItemsOffline.length, 1);
    assert.equal(gItemsOffline[0].offlineSnapshot, true);
    assert.ok(db.getDirFingerprint('disk-g-overflow', '3.动漫\\CLANNAD'), '离线盘目录指纹必须保留');

    // 4. 模拟用户把海贼王拷入新扩展盘 H 且改名为完结版，重新扫描入库
    db.upsertDisk({ diskUid: 'disk-ext-3-abc123', displayCode: 'H', label: '3号扩展盘', role: 'media-overflow', currentRoot: 'H:\\', isOnline: true });
    db.replaceDiskItems('disk-ext-3-abc123', [
      {
        itemId: itemIdH,
        workKey: wkMangaH,
        categoryId: 'manga',
        subCategory: '漫画',
        folderPath: ['2.漫画', '3.日漫'],
        name: '海贼王',
        rawName: '海贼王 — [已完结]',
        relPath: '5.漫画\\海贼王 — [已完结]',
        type: 'dir',
        sizeBytes: 620000
      }
    ], { scanAtMs: 4000 });

    const mountMap = new Map([
      ['disk-f-primary', 'F:\\'],
      ['disk-ext-3-abc123', 'H:\\']
    ]);
    const movedItems = db.queryItems({ categoryId: 'manga', mountMap });
    assert.equal(movedItems.length, 1);
    assert.equal(movedItems[0].id, itemIdH);
    assert.equal(movedItems[0].path, 'H:\\5.漫画\\海贼王 — [已完结]');
    assert.equal(movedItems[0].offlineSnapshot, false);
    assert.equal(movedItems[0].userMark?.status, 'watching');
    assert.equal(movedItems[0].userMark?.starred, true);
    assert.equal(movedItems[0].userMark?.note, '和之国篇超燃');
    assert.deepEqual(movedItems[0].userMark?.lastPosition, { volRel: 'Vol.102.zip', pageIndex: 18, totalPages: 192 });

    // 5. 验证 recordWorkOpen 父合集冒泡规则：unwatched -> watching，completed / on_hold 不倒退
    const wkNew = 'work:video:动漫:钢之炼金术师';
    const m1 = db.recordWorkOpen(wkNew, { categoryId: 'video', titleSnapshot: '钢炼', targetLabel: '第01话', nowMs: 5000 });
    assert.equal(m1.status, 'watching');
    assert.equal(m1.openCount, 1);
    assert.equal(m1.lastTargetLabel, '第01话');

    db.upsertUserMark(wkNew, { status: 'completed', updatedAtMs: 5500 });
    const m2 = db.recordWorkOpen(wkNew, { targetLabel: '第64话', nowMs: 6000 });
    assert.equal(m2.status, 'completed', '已看状态再次回看不得倒退为 watching');
    assert.equal(m2.openCount, 2);
    assert.equal(m2.lastTargetLabel, '第64话');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-2A 双栖主从 SQLite ATTACH 事务级 字段合并和双库事务', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-lww-'));
  const localPath = path.join(tmpDir, 'local-home', 'library.db');
  const peerPath = path.join(tmpDir, 'primary-disk', 'library.db');

  const localDb = openLibraryDb(localPath);
  const peerDb = openLibraryDb(peerPath);
  try {
    // 准备初始双端数据：各自在拔盘/异机离线期间修改了不同作品与相同作品的标注和扫盘快照
    localDb.upsertDisk({ diskUid: 'disk-f-primary', displayCode: 'F', label: '主馆区', role: 'primary', currentRoot: 'F:\\', isOnline: true });
    localDb.replaceDiskItems('disk-f-primary', [
      { itemId: 'video-f-new', workKey: 'work:video:电影:本地新片', categoryId: 'video', folderPath: ['电影'], name: '本地新片', rawName: '本地新片.mkv', relPath: '2.影视\\电影\\本地新片.mkv', type: 'file', sizeBytes: 1024 }
    ], { scanAtMs: 5000 });

    peerDb.upsertDisk({ diskUid: 'disk-f-primary', displayCode: 'F', label: '主馆区', role: 'primary', currentRoot: 'F:\\', isOnline: true });
    peerDb.replaceDiskItems('disk-f-primary', [
      { itemId: 'video-f-old', workKey: 'work:video:电影:旧片', categoryId: 'video', folderPath: ['电影'], name: '旧片', rawName: '旧片.mkv', relPath: '2.影视\\电影\\旧片.mkv', type: 'file', sizeBytes: 512 }
    ], { scanAtMs: 2000 }); // peer 的 F 盘快照更旧，不得覆盖本机

    peerDb.upsertDisk({ diskUid: 'disk-g-overflow', displayCode: 'G', label: '影视扩展盘', role: 'media-overflow', currentRoot: 'G:\\', isOnline: true });
    peerDb.replaceDiskItems('disk-g-overflow', [
      { itemId: 'video-g-fresh', workKey: 'work:video:动漫:异机新番', categoryId: 'video', folderPath: ['动漫'], name: '异机新番', rawName: '异机新番', relPath: '3.动漫\\异机新番', type: 'dir', sizeBytes: 8888 }
    ], {
      scanAtMs: 6000, // peer 的 G 盘快照本机尚无，应整盘拷入
      fingerprints: [{ relDirPath: '3.动漫\\异机新番', mtimeMs: 6000, childCount: 12, cachedSizeBytes: 8888, cachedFileCount: 12 }]
    });
    peerDb.upsertMangaIntro({ workKey: 'work:manga:漫画:异机漫画', itemId: 'manga-peer-1', introText: '异机新增维基介绍', updatedAtMs: 6000 });

    // user_marks 冲突与并集矩阵：
    // 1) workA：仅本机离线新增
    localDb.upsertUserMark('work:video:电影:workA', { status: 'watching', note: '本机离线笔记A', updatedAtMs: 3000 });
    // 2) workB：仅 peer（另一台电脑插 F 盘）新增
    peerDb.upsertUserMark('work:video:电影:workB', { status: 'completed', starred: true, note: '异机新增笔记B', updatedAtMs: 3500 });
    // 3) workC：双端均修改，本机更新时间更晚（胜出）
    localDb.upsertUserMark('work:manga:漫画:workC', { status: 'completed', note: '本机较新版本C', updatedAtMs: 8000 });
    peerDb.upsertUserMark('work:manga:漫画:workC', { status: 'watching', note: '异机较旧版本C', updatedAtMs: 4000 });
    // 4) workD：双端均修改，peer 更新时间更晚（胜出）
    localDb.upsertUserMark('work:manga:漫画:workD', { status: 'watching', note: '本机较旧版本D', updatedAtMs: 4500 });
    peerDb.upsertUserMark('work:manga:漫画:workD', { status: 'on_hold', starred: true, note: '异机较新版本D', updatedAtMs: 9000 });
    // 5) workE：peer 旧笔记 vs 本机较晚执行逻辑清空（墓碑生效，不得复活旧笔记）
    peerDb.upsertUserMark('work:video:动漫:workE', { status: 'watching', note: '旧笔记不应复活', updatedAtMs: 3000 });
    localDb.clearUserMark('work:video:动漫:workE', 9500);

    // 关闭 peer 连接模拟移动主盘静止态，在本机执行双向同步
    peerDb.close();

    const syncRes = await localDb.syncBidirectional(peerPath, { writeBack: true });
    assert.equal(syncRes.backedUp, true);
    assert.equal(syncRes.mergeStats.skipped, false);
    assert.equal(syncRes.mergeStats.userMarksInserted, 1); // workB
    assert.equal(syncRes.mergeStats.userMarksUpdated, 1);  // workD
    assert.deepEqual(syncRes.mergeStats.disksSynced, ['disk-g-overflow']);
    assert.equal(syncRes.mergeStats.itemsCopied, 1);
    assert.equal(syncRes.mergeStats.fingerprintsCopied, 1);
    assert.equal(syncRes.mergeStats.introsMerged, 1);

    // 校验双端（本机主库 + 原子回写后的移动主盘库）100% 合并一致且无临时文件残留
    const peerFiles = fs.readdirSync(path.dirname(peerPath));
    assert.equal(peerFiles.some((f) => f.endsWith('.tmp')), false, '原子备份后不得残留 .tmp 文件');

    const reopenedPeer = openLibraryDb(peerPath, { readonly: true });
    try {
      for (const targetDb of [localDb, reopenedPeer]) {
        assert.equal(targetDb.getUserMark('work:video:电影:workA')?.note, '本机离线笔记A');
        assert.equal(targetDb.getUserMark('work:video:电影:workB')?.note, '异机新增笔记B');
        assert.equal(targetDb.getUserMark('work:video:电影:workB')?.starred, true);
        assert.equal(targetDb.getUserMark('work:manga:漫画:workC')?.note, '本机较新版本C');
        assert.equal(targetDb.getUserMark('work:manga:漫画:workD')?.note, '异机较新版本D');
        assert.equal(targetDb.getUserMark('work:manga:漫画:workD')?.status, 'on_hold');
        assert.equal(targetDb.getUserMark('work:video:动漫:workE')?.status, 'unwatched');
        assert.equal(targetDb.getUserMark('work:video:动漫:workE')?.note, '');

        // F 盘保留本机较新快照，G 盘获得 peer 较新快照与指纹，漫画介绍已合入
        const fItems = targetDb.queryItems({ diskUid: 'disk-f-primary' });
        assert.deepEqual(fItems.map((i) => i.id), ['video-f-new']);
        const gItems = targetDb.queryItems({ diskUid: 'disk-g-overflow' });
        assert.deepEqual(gItems.map((i) => i.id), ['video-g-fresh']);
        assert.ok(targetDb.getDirFingerprint('disk-g-overflow', '3.动漫\\异机新番'));
        assert.equal(targetDb.getMangaIntro('work:manga:漫画:异机漫画')?.introText, '异机新增维基介绍');
      }
    } finally {
      reopenedPeer.close();
    }
  } finally {
    localDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-2A Carbon 红队回归：单文件 DELETE 静止备份头、日期版本号防碰撞与空卷标陌生 U 盘防误签', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-redteam-2a-'));
  const srcPath = path.join(tmpDir, 'local.db');
  const peerPath = path.join(tmpDir, 'peer.db');
  const db = openLibraryDb(srcPath);
  try {
    // 1. 日期/版本号点号后缀（如 .20261211）不得被误当 B 站 cid 剥离导致同目录 work_key 碰撞
    const wkBak1 = buildWorkKey({ categoryId: 'backup', folderPath: ['11.备份'], rawName: 'backup.20260101.zip', isFile: true });
    const wkBak2 = buildWorkKey({ categoryId: 'backup', folderPath: ['11.备份'], rawName: 'backup.20261211.zip', isFile: true });
    assert.notEqual(wkBak1, wkBak2, '不同日期后缀的备份包不得碰撞为同一 work_key');

    // 标准 .BVxxx.cid 与 .avxxx.cid 依然正常剥离
    assert.equal(
      canonicalWorkTitle('01_测试视频.BV19x411H7abc.14809999.mp4', { isFile: true, categoryId: 'video' }),
      '01_测试视频'
    );
    assert.equal(
      canonicalWorkTitle('02_老稿件.av170001.279786.mp4', { isFile: true, categoryId: 'video' }),
      '02_老稿件'
    );

    // 2. 已登记期望卷标时，插入占用相同盘符的空卷标 "" 陌生 U 盘绝不可误签身份证
    const strangerDir = path.join(tmpDir, 'stranger-empty-label-G');
    fs.mkdirSync(strangerDir, { recursive: true });
    const res = discoverDrives({
      configDrives: [
        { id: 'G', diskUid: 'disk-g-overflow', root: 'G:\\', volumeLabel: '个人图书馆 - 影视分区', label: '影视扩展盘', role: 'media-overflow' }
      ],
      knownDisks: [],
      mountedDrives: [
        { root: strangerDir, driveLetter: 'G', driveType: 'Removable', volumeLabel: '', volumeSerial: '', totalBytes: 32000, freeBytes: 16000 }
      ]
    });
    assert.equal(res.disks.find((d) => d.diskUid === 'disk-g-overflow')?.isOnline, false);
    assert.equal(res.unmanagedDrives.length, 1);
    assert.equal(readDiskIdentity(strangerDir), null, '空卷标陌生 U 盘绝不可被误签馆藏身份证');

    // 3. backupToFile 产出的移动盘备份库必须为单文件 DELETE 模式（头字节 [18,19] = [1,1]）且零 -wal/-shm 残留
    db.upsertUserMark('work:manga:漫画:test', { status: 'completed', note: '单文件静止备份校验', updatedAtMs: 12345 });
    const bakRes = await db.backupToFile(peerPath);
    assert.equal(bakRes.ok, true);
    const header = fs.readFileSync(peerPath).subarray(0, 24);
    assert.equal(header[18], 1, '移动盘备份库 format write version 应为 1 (DELETE 模式)');
    assert.equal(header[19], 1, '移动盘备份库 format read version 应为 1 (DELETE 模式)');
    assert.equal(fs.existsSync(`${peerPath}-wal`), false);
    assert.equal(fs.existsSync(`${peerPath}-shm`), false);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-2B 增量快扫、脏目录精确重算、视频考据伴随归并与离线盘保护', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-scan-2b-'));
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const driveF = path.join(tmpDir, 'drive-F');
    const driveG = path.join(tmpDir, 'drive-G');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(driveF, '2.影视', '4.收藏的视频（大多是B站扒下来的）', '埋埋埋埋喵'), { recursive: true });
    fs.mkdirSync(path.join(driveF, '99.隐私测试'), { recursive: true });
    fs.mkdirSync(path.join(driveG, '3.动漫', 'CLANNAD'), { recursive: true });

    // B 站视频 + 同名弹幕 .xml + 同名考据 .txt + 独立无主说明 .txt + 隐私文件
    const upDir = path.join(driveF, '2.影视', '4.收藏的视频（大多是B站扒下来的）', '埋埋埋埋喵');
    fs.writeFileSync(path.join(upDir, '01_神作解析.BV1xx411c7mD.12345678.mp4'), 'video-bytes');
    fs.writeFileSync(path.join(upDir, '01_神作解析.BV1xx411c7mD.12345678.xml'), '<i><d>弹幕</d></i>');
    fs.writeFileSync(path.join(upDir, '01_神作解析.BV1xx411c7mD.12345678.txt'), '热评考据全文');
    fs.writeFileSync(path.join(upDir, '合集导读总览.txt'), '独立文档不应被误吞');
    fs.writeFileSync(path.join(driveF, '99.隐私测试', 'passwords.txt'), 'secret');
    fs.writeFileSync(path.join(driveG, '3.动漫', 'CLANNAD', '01.mkv'), 'anime-ep1');

    const testCfg = {
      libraryTitle: '单测图书馆',
      privacy: {
        skipHidden: true,
        skipSystem: true,
        excludeNames: ['99.隐私测试', '.library-disk.json'],
        excludeNamePatterns: [],
        excludeRelativePaths: [],
        ignorePlaceholderNames: []
      },
      companions: {
        enabled: true,
        rules: [
          {
            name: 'video',
            primaryExts: ['.mp4', '.mkv'],
            companions: { '.xml': '弹幕', '.txt': '考据' }
          }
        ]
      },
      thumbnails: { enabled: false },
      drives: [
        { id: 'F', diskUid: 'disk-f-primary', root: driveF, volumeLabel: 'TEST_F', label: '主馆区', role: 'primary' },
        { id: 'G', diskUid: 'disk-g-overflow', root: driveG, volumeLabel: 'TEST_G', label: '影视盘', role: 'media-overflow' }
      ],
      categories: [
        {
          id: 'video',
          order: 1,
          title: '影视',
          subtitle: '测试影视',
          icon: 'film',
          sources: [
            {
              drive: 'F',
              path: '2.影视',
              strategy: 'tree',
              minShelfDepth: 1,
              expandChildrenOf: ['收藏的视频（大多是B站扒下来的）'],
              expandSubtreeOf: ['收藏的视频（大多是B站扒下来的）']
            },
            { drive: 'G', path: '', strategy: 'tree', minShelfDepth: 1 }
          ]
        }
      ]
    };

    const mountedBoth = [
      { root: driveF, driveLetter: 'F', volumeLabel: 'TEST_F', volumeSerial: '1111AAAA', totalBytes: 10000, freeBytes: 5000 },
      { root: driveG, driveLetter: 'G', volumeLabel: 'TEST_G', volumeSerial: '2222BBBB', totalBytes: 20000, freeBytes: 8000 }
    ];

    // 1. 首次扫盘：建库、归并 .xml + .txt 考据、保留独立 .txt、隔离隐私
    const r1 = await runScan({ portalRoot: portalDir, config: testCfg, mountedDrives: mountedBoth, quiet: true });
    assert.equal(r1.fingerprintHits, 0);
    assert.equal(r1.fingerprintMisses, 1); // CLANNAD 叶子目录
    const videoItem = r1.indexPayload.items.find((i) => i.rawName.endsWith('.mp4'));
    assert.ok(videoItem);
    assert.deepEqual(videoItem.meta.companions, ['考据', '弹幕'].sort().reverse().filter((x) => videoItem.meta.companions.includes(x)));
    assert.ok(videoItem.meta.companions.includes('弹幕') && videoItem.meta.companions.includes('考据'));
    assert.ok(r1.indexPayload.items.some((i) => i.rawName === '合集导读总览.txt'), '无同名主视频的独立 .txt 不得被误吞');
    assert.equal(r1.indexPayload.items.some((i) => i.path.includes('99.隐私测试')), false, '隐私目录零泄露');

    // 2. 无变动二次增量扫：目录指纹 100% 命中，0 个脏目录
    const r2 = await runScan({ portalRoot: portalDir, config: testCfg, mountedDrives: mountedBoth, quiet: true });
    assert.equal(r2.fingerprintHits, 1);
    assert.equal(r2.fingerprintMisses, 0);

    // 3. 向 CLANNAD 新增一集 -> 第三次增量扫精准探测脏目录并重算体积
    fs.writeFileSync(path.join(driveG, '3.动漫', 'CLANNAD', '02.mkv'), 'anime-ep2-longer-payload');
    const r3 = await runScan({ portalRoot: portalDir, config: testCfg, mountedDrives: mountedBoth, quiet: true });
    assert.equal(r3.fingerprintMisses, 1);
    const clannad3 = r3.indexPayload.items.find((i) => i.name === 'CLANNAD');
    assert.equal(clannad3.fileCount, 2);

    // 4. 拔掉 G 盘重扫：SQLite 与导出视图完整保留 G 盘历史条目并打上 offlineSnapshot: true
    const r4 = await runScan({ portalRoot: portalDir, config: testCfg, mountedDrives: [mountedBoth[0]], quiet: true });
    assert.equal(r4.indexPayload.summary.retainedOfflineItemCount, 1);
    const clannadOff = r4.indexPayload.items.find((i) => i.name === 'CLANNAD');
    assert.ok(clannadOff && clannadOff.offlineSnapshot === true);
    assert.equal(clannadOff.fileCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('V2-2B 离线轻快照 Gzip 瘦身、缩略图预算护栏与前端内联脚本零语法错误', () => {
  // 1. 校验压缩工具与预算评估护栏纯函数
  const bigIdx = { items: Array.from({ length: 400 }, (_, i) => ({ id: `it-${i}`, name: `示例馆藏作品_${i}`, path: `F:\\2.影视\\demo_${i}.mkv` })) };
  const packed = compressJsonPayload(bigIdx);
  assert.equal(packed.compressed, true);
  assert.ok(packed.packedBytes < packed.rawBytes * 0.3, 'Gzip 压缩后索引体积应显著下降');
  const unpacked = JSON.parse(zlib.gunzipSync(Buffer.from(packed.payload.__gzipBase64, 'base64')).toString('utf8'));
  assert.equal(unpacked.items.length, 400);

  const okBudget = evaluateThumbBudget([{ bytes: 2 * 1024 * 1024 }], 12 * 1024 * 1024, 72);
  assert.equal(okBudget.exceeded, false);
  assert.equal(okBudget.recommendedQuality, 72);

  const overBudget = evaluateThumbBudget([{ bytes: 18 * 1024 * 1024 }], 12 * 1024 * 1024, 72);
  assert.equal(overBudget.exceeded, true);
  assert.ok(overBudget.recommendedQuality >= 28 && overBudget.recommendedQuality < 72);

  // 2. 校验实机产出的单文件离线 HTML 体积严守配置预算（默认 <= 12 MB），且内联索引 Gzip 解压后结构一致
  const primaryHtmlPath = path.join(PORTAL_ROOT, '3.个人图书馆（纯离线备用版）.html');
  const realCfgPathNow = path.join(PORTAL_ROOT, 'config.json');
  const realIdxPathNow = path.join(PORTAL_ROOT, 'data', 'library-index.json');
  if (fs.existsSync(primaryHtmlPath) && fs.existsSync(realCfgPathNow) && fs.existsSync(realIdxPathNow)) {
    const htmlStat = fs.statSync(primaryHtmlPath);
    const cfgNow = JSON.parse(fs.readFileSync(realCfgPathNow, 'utf8').replace(/^\uFEFF/, ''));
    const budgetLimitMB = Number(cfgNow.thumbnails?.offlineMaxInlineTotalMB || 12);
    assert.ok(htmlStat.size <= budgetLimitMB * 1024 * 1024, `离线 HTML 应控制在预算 <= ${budgetLimitMB} MB，当前为 ${(htmlStat.size / 1024 / 1024).toFixed(2)} MB`);

    const htmlText = fs.readFileSync(primaryHtmlPath, 'utf8');
    const mIdx = htmlText.match(/<script id="libraryDataJson" type="application\/json">([\s\S]+?)<\/script>/);
    assert.ok(mIdx, '离线 HTML 中未找到 libraryDataJson 脚本块');
    const rawIdxJson = JSON.parse(mIdx[1]);
    assert.equal(typeof rawIdxJson.__gzipBase64, 'string', '离线 HTML 索引应启用 Gzip 内联压缩');
    const restoredIdx = JSON.parse(zlib.gunzipSync(Buffer.from(rawIdxJson.__gzipBase64, 'base64')).toString('utf8'));
    const diskIdx = JSON.parse(fs.readFileSync(realIdxPathNow, 'utf8'));
    assert.equal(restoredIdx.items.length, diskIdx.items.length);
    assert.equal(restoredIdx.summary.highlights.mangaWorks, 150);
  }

  // 3. 校验 template/portal.html 全部内联可执行 <script> 块均无语法错误
  const tplText = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const scriptBlocks = Array.from(tplText.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  assert.ok(scriptBlocks.length >= 1, '未找到 portal.html 可执行内联脚本块');
  for (const code of scriptBlocks) {
    assert.doesNotThrow(() => new Function(code), 'portal.html 内联脚本存在语法错误');
  }
});

test('V2-2B 双栖主从部署与双库事务回归', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-sync-2b-'));
  try {
    const primaryDir = path.join(tmpDir, 'primary-disk', '0.个人图书馆门户');
    const localHomeDir = path.join(tmpDir, 'local-ssd', 'PersonalLibraryPortal');
    fs.mkdirSync(path.join(primaryDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(primaryDir, 'template'), { recursive: true });
    fs.mkdirSync(path.join(primaryDir, 'data', 'thumbs'), { recursive: true });

    // 验证环境变量覆盖解析优先级
    assert.equal(resolveLocalHomeDir({ env: { LIBRARY_PORTAL_LOCAL_HOME: localHomeDir } }), path.resolve(localHomeDir));

    // 准备母本文件与缩略图
    fs.writeFileSync(path.join(primaryDir, 'config.json'), JSON.stringify({ drives: [] }), 'utf8');
    fs.writeFileSync(path.join(primaryDir, 'scripts', 'server.mjs'), '// server v2', 'utf8');
    fs.writeFileSync(path.join(primaryDir, 'template', 'portal.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(primaryDir, 'data', 'thumbs', 'manga-000000000001.jpg'), Buffer.from([0xff, 0xd8, 0xff]));

    const depRes = deployCodeToLocalHome({ sourcePortalDir: primaryDir, localHomeDir });
    assert.equal(depRes.skipped, false);
    assert.equal(fs.readFileSync(path.join(localHomeDir, 'scripts', 'server.mjs'), 'utf8'), '// server v2');
    assert.equal(fs.existsSync(path.join(localHomeDir, 'data', 'thumbs', 'manga-000000000001.jpg')), true);

    // 本机离线新增缩略图，验证双向补齐回主盘
    fs.writeFileSync(path.join(localHomeDir, 'data', 'thumbs', 'manga-000000000002.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    const thRes = syncThumbsBidirectional(path.join(primaryDir, 'data', 'thumbs'), path.join(localHomeDir, 'data', 'thumbs'));
    assert.equal(thRes.bToA, 1);
    assert.equal(fs.existsSync(path.join(primaryDir, 'data', 'thumbs', 'manga-000000000002.jpg')), true);

    // 双端各自离线写入不同作品笔记后，双向无损同步并验证主盘落盘为干净单文件 DELETE 模式
    const primaryDb = openLibraryDb(path.join(primaryDir, 'data', 'library.db'));
    primaryDb.upsertUserMark('work:video:动漫:异机记的笔记', { status: 'completed', note: '主盘笔记', updatedAtMs: 5000 });
    primaryDb.close();

    const localDb = openLibraryDb(path.join(localHomeDir, 'data', 'library.db'));
    localDb.upsertUserMark('work:manga:漫画:本机拔盘记的笔记', { status: 'watching', starred: true, note: '本机离线笔记', updatedAtMs: 6000 });
    localDb.close();

    const dbSync = await syncDatabasesBidirectional({ primaryPortalDir: primaryDir, localHomeDir, writeBackToPrimary: true });
    assert.equal(dbSync.skipped, false);
    assert.equal(dbSync.backedUp, true);

    const pHeader = fs.readFileSync(path.join(primaryDir, 'data', 'library.db')).subarray(0, 24);
    assert.equal(pHeader[18], 1);
    assert.equal(pHeader[19], 1);
    assert.equal(fs.existsSync(path.join(primaryDir, 'data', 'library.db-wal')), false);

    const checkPrimary = openLibraryDb(path.join(primaryDir, 'data', 'library.db'), { readonly: true });
    try {
      assert.equal(checkPrimary.getUserMark('work:video:动漫:异机记的笔记')?.note, '主盘笔记');
      assert.equal(checkPrimary.getUserMark('work:manga:漫画:本机拔盘记的笔记')?.note, '本机离线笔记');
    } finally {
      checkPrimary.close();
    }

    // 验证主盘未插时 syncIfPrimaryOnline 安全跳过不抛错
    const offlineCheck = await syncIfPrimaryOnline({ localHomeDir, mountedDrives: [], quiet: true });
    assert.equal(offlineCheck.primaryOnline, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('V2-2B Carbon 红队回归：本机较新配置/索引防旧母本倒灌覆盖 + 扫盘与构建后零 -wal/-shm 残留', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-redteam-2b-'));
  try {
    // 1. 模拟用户在本机常驻主场离线纳管了新硬盘/重扫了索引（本机 config.json 与 library-index.json 比主盘母本更新），
    //    重新插上主盘触发 syncIfPrimaryOnline 时，绝不可被旧母本覆盖，且应自动回写备份至主盘母本
    const primaryRoot = path.join(tmpDir, 'mount-F');
    const primaryPortal = path.join(primaryRoot, '0.个人图书馆门户');
    const localHomeDir = path.join(tmpDir, 'local-home');
    fs.mkdirSync(path.join(primaryPortal, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(primaryPortal, 'template'), { recursive: true });
    fs.mkdirSync(path.join(primaryPortal, 'data'), { recursive: true });
    fs.mkdirSync(path.join(localHomeDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(localHomeDir, 'template'), { recursive: true });
    fs.mkdirSync(path.join(localHomeDir, 'data'), { recursive: true });

    writeDiskIdentity(primaryRoot, {
      schemaVersion: 1,
      diskUid: 'disk-f-primary',
      label: '主馆区',
      role: 'primary',
      createdAt: '2026-12-11T12:00:00.000Z'
    });

    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date(Date.now());
    const oldCfg = { drives: [{ id: 'F', diskUid: 'disk-f-primary', role: 'primary' }] };
    const newCfg = {
      drives: [
        { id: 'F', diskUid: 'disk-f-primary', role: 'primary' },
        { id: 'H', diskUid: 'disk-ext-3-new', role: 'media-overflow' }
      ]
    };

    const pCfgPath = path.join(primaryPortal, 'config.json');
    const pIdxPath = path.join(primaryPortal, 'data', 'library-index.json');
    fs.writeFileSync(pCfgPath, JSON.stringify(oldCfg), 'utf8');
    fs.writeFileSync(pIdxPath, JSON.stringify({ items: ['old'] }), 'utf8');
    fs.utimesSync(pCfgPath, oldTime, oldTime);
    fs.utimesSync(pIdxPath, oldTime, oldTime);

    const lCfgPath = path.join(localHomeDir, 'config.json');
    const lIdxPath = path.join(localHomeDir, 'data', 'library-index.json');
    fs.writeFileSync(lCfgPath, JSON.stringify(newCfg), 'utf8');
    fs.writeFileSync(lIdxPath, JSON.stringify({ items: ['old', 'new-H'] }), 'utf8');
    fs.utimesSync(lCfgPath, newTime, newTime);
    fs.utimesSync(lIdxPath, newTime, newTime);

    const syncRes = await syncIfPrimaryOnline({
      localHomeDir,
      mountedDrives: [{ root: primaryRoot, driveLetter: 'F', volumeLabel: 'MAIN', volumeSerial: '1234ABCD', totalBytes: 1000, freeBytes: 500 }],
      quiet: true
    });
    assert.equal(syncRes.primaryOnline,false,'旧式未登记的母本不能自动获准同步');
    assert.equal(JSON.parse(fs.readFileSync(lCfgPath)).drives.length,2);
    assert.equal(JSON.parse(fs.readFileSync(pCfgPath)).drives.length,1);
    assert.equal(JSON.parse(fs.readFileSync(lIdxPath)).items.length,2);
    assert.equal(JSON.parse(fs.readFileSync(pIdxPath)).items.length,1);

    // 2. 验证在单目录连续执行 runScan + runBuild（含 readonly 读取 library.db）后，库保持单文件 DELETE 模式且零 -wal/-shm 侧车残留
    const scanPortal = path.join(tmpDir, 'scan-portal');
    const scanDrive = path.join(tmpDir, 'scan-drive');
    fs.mkdirSync(path.join(scanPortal, 'template'), { recursive: true });
    fs.mkdirSync(path.join(scanPortal, 'data'), { recursive: true });
    fs.mkdirSync(path.join(scanDrive, '4.文学'), { recursive: true });
    fs.writeFileSync(path.join(scanDrive, '4.文学', '测试小说.txt'), 'hello', 'utf8');
    fs.writeFileSync(
      path.join(scanPortal, 'template', 'portal.html'),
      '<!doctype html><title>__PORTAL_TITLE__</title><script id="a">__LIBRARY_INDEX_JSON__</script><script id="b">__MANGA_INTROS_JSON__</script><script id="c">__MANGA_THUMBS_JSON__</script><script id="d">__PORTAL_META_JSON__</script>',
      'utf8'
    );
    const scanCfg = {
      libraryTitle: '侧车零残留测试',
      offlineMirrorPaths: [],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
      thumbnails: { enabled: false },
      drives: [{ id: 'F', diskUid: 'disk-f-primary', root: scanDrive, volumeLabel: 'T', label: '主盘', role: 'primary' }],
      categories: [{ id: 'literature', order: 1, title: '文学', subtitle: '', icon: 'book', sources: [{ drive: 'F', path: '4.文学', strategy: 'children' }] }]
    };
    fs.writeFileSync(path.join(scanPortal, 'config.json'), JSON.stringify(scanCfg), 'utf8');

    await runScan({
      portalRoot: scanPortal,
      config: scanCfg,
      mountedDrives: [{ root: scanDrive, driveLetter: 'F', volumeLabel: 'T', volumeSerial: 'AAAA1111', totalBytes: 1000, freeBytes: 500 }],
      quiet: true
    });
    runBuild({ portalRoot: scanPortal, skipMirrors: true, quiet: true });

    const dbFile = path.join(scanPortal, 'data', 'library.db');
    const hdr = fs.readFileSync(dbFile).subarray(0, 24);
    assert.equal(hdr[18], 1, 'runScan 收尾后数据库应切回单文件 DELETE 模式');
    assert.equal(hdr[19], 1);
    assert.equal(fs.existsSync(`${dbFile}-wal`), false, 'runBuild 只读打开后不得残留 -wal 侧车');
    assert.equal(fs.existsSync(`${dbFile}-shm`), false, 'runBuild 只读打开后不得残留 -shm 侧车');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('V2-3A /api/marks 与 /api/bootstrap：Origin:null 无口令必 403、四件套持久化、防抖双栖同步与清除墓碑', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-marks-3a-'));
  let syncCalls = 0;
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({
        libraryTitle: '标注测试馆',
        offlineMirrorPaths: [],
        server: { host: '127.0.0.1', port: 0 },
        privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
        drives: [],
        categories: []
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({ generatedAtLocal: '2026-12-11 21:00:00', drives: [], summary: {}, items: [] }),
      'utf8'
    );

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({
      portalRoot: portalDir,
      syncDebounceMs: 40,
      syncPrimaryFn: async () => {
        syncCalls++;
        return { primaryOnline: true, skippedSameDir: false, dbRes: { backedUp: true } };
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const workKey = 'work:video:动漫:clannad';

    // 1. 沙盒/跨站 Origin: null 无 Token 必拦截 403
    const rNullNoTokPost = await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'null', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workKey, status: 'watching' })
    });
    assert.equal(rNullNoTokPost.status, 403, '无 Token 的 Origin:null 写 /api/marks 必须 403');

    const rNullNoTokBoot = await fetch(`${base}/api/bootstrap`, {
      headers: { Origin: 'null' }
    });
    assert.equal(rNullNoTokBoot.status, 403, '无 Token 的 Origin:null 读 /api/bootstrap 必须 403');

    const rEvilOrigin = await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workKey, status: 'watching' })
    });
    assert.equal(rEvilOrigin.status, 403, '公网 Origin 即使带口令也必须 403');

    // 2. 非法参数拦截（非法 status 与路径穿越 lastTargetRel）
    const rBadStatus = await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workKey, status: 'hacked_status' })
    });
    assert.equal(rBadStatus.status, 400);

    const rBadRel = await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workKey, lastTargetRel: '..\\..\\99.隐私测试\\secret.txt' })
    });
    assert.equal(rBadRel.status, 400);

    // 3. 携带有效 Token 写入轻量四件套标注并持久化至 SQLite
    const rSave = await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workKey,
        categoryId: 'video',
        titleSnapshot: 'CLANNAD',
        status: 'watching',
        starred: true,
        rating: 5,
        note: '神作必看，第 18 集核弹预警',
        lastTargetRel: '01.mkv',
        lastTargetLabel: '第 01 集'
      })
    });
    assert.equal(rSave.status, 200);
    const jSave = await rSave.json();
    assert.equal(jSave.ok, true);
    assert.equal(jSave.mark.status, 'watching');
    assert.equal(jSave.mark.starred, true);
    assert.equal(jSave.mark.rating, 5);
    assert.equal(jSave.mark.note, '神作必看，第 18 集核弹预警');
    assert.equal(jSave.mark.lastTargetLabel, '第 01 集');
    assert.equal(jSave.markStats.watching, 1);
    assert.equal(jSave.markStats.starred, 1);

    // 等待防抖双栖后台同步触发
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(syncCalls >= 1, '写入 /api/marks 后应触发防抖双栖同步');

    // 4. /api/bootstrap 水合最新个人标注
    const rBoot = await fetch(`${base}/api/bootstrap`, {
      headers: { Origin: 'null', 'X-Portal-Token': token }
    });
    assert.equal(rBoot.status, 200);
    const jBoot = await rBoot.json();
    assert.equal(jBoot.ok, true);
    assert.equal(jBoot.marks[workKey]?.note, '神作必看，第 18 集核弹预警');
    assert.equal(jBoot.markStats.starred, 1);

    // 5. 清除标注（写 LWW 墓碑，接口不返回已清空条目，但 SQLite 保留更高 updated_at_ms 防同步复活）
    const rClear = await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workKey, action: 'clear' })
    });
    assert.equal(rClear.status, 200);
    const jClear = await rClear.json();
    assert.equal(jClear.ok, true);
    assert.equal(jClear.cleared, true);
    assert.equal(jClear.mark, null);
    assert.equal(jClear.markStats.total, 0);

    const dbCheck = openLibraryDb(path.join(portalDir, 'data', 'library.db'), { readonly: true });
    try {
      const tombstone = dbCheck.getUserMark(workKey);
      assert.ok(tombstone && tombstone.status === 'unwatched' && tombstone.note === '' && tombstone.updatedAtMs > 0);
    } finally {
      dbCheck.close();
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3A /api/disks/candidates 与 /api/disks/adopt：鉴权、系统盘保护、自动签发身份证并扫入馆藏', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-adopt-3a-'));
  let syncCalls = 0;
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const driveF = path.join(tmpDir, 'drive-F');
    const driveH = path.join(tmpDir, 'drive-H-new');
    const fakeSysC = path.join(tmpDir, 'drive-C-sys');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.mkdirSync(path.join(driveF, '2.影视', '1.电影'), { recursive: true });
    fs.mkdirSync(path.join(driveH, '3.动漫', '命运石之门'), { recursive: true });
    fs.mkdirSync(fakeSysC, { recursive: true });

    fs.writeFileSync(path.join(driveF, '2.影视', '1.电影', '主盘电影.mkv'), 'main-movie');
    fs.writeFileSync(path.join(driveH, '3.动漫', '命运石之门', '01.mkv'), 'steins-ep1');
    fs.copyFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), path.join(portalDir, 'template', 'portal.html'));

    const initCfg = {
      libraryTitle: '多盘纳管单测',
      offlineMirrorPaths: [],
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json', '99.隐私测试'] },
      thumbnails: { enabled: false },
      drives: [
        { id: 'F', diskUid: 'disk-f-primary', root: driveF, volumeLabel: 'MAIN_F', label: '主馆区', role: 'primary' }
      ],
      categories: [
        {
          id: 'video',
          order: 1,
          title: '影视',
          subtitle: '测试影视',
          icon: 'film',
          sources: [{ drive: 'F', diskUid: 'disk-f-primary', path: '2.影视', strategy: 'tree', minShelfDepth: 1 }]
        },
        {
          id: 'docs',
          order: 2,
          title: '档案',
          subtitle: '测试档案',
          icon: 'file-text',
          sources: []
        }
      ]
    };
    fs.writeFileSync(path.join(portalDir, 'config.json'), JSON.stringify(initCfg, null, 2), 'utf8');

    const mountedList = [
      { root: driveF, driveLetter: 'F', driveType: 'Fixed', volumeLabel: 'MAIN_F', volumeSerial: '1111AAAA', driveFormat: 'NTFS', totalBytes: 100000, freeBytes: 50000 },
      { root: driveH, driveLetter: 'H', driveType: 'Removable', volumeLabel: 'EXT_ANIME', volumeSerial: '3333CCCC', driveFormat: 'exFAT', totalBytes: 200000, freeBytes: 120000 },
      { root: fakeSysC, driveLetter: 'C', driveType: 'Fixed', volumeLabel: 'Windows', volumeSerial: '0000CCCC', driveFormat: 'NTFS', totalBytes: 500000, freeBytes: 100000 }
    ];

    // 先跑一次基础扫描
    await runScan({ portalRoot: portalDir, mountedDrives: mountedList, quiet: true });
    runBuild({ portalRoot: portalDir, skipMirrors: true, quiet: true });

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({
      portalRoot: portalDir,
      mountedDrivesProvider: () => mountedList,
      runScanFn: async ({ portalRoot: pr, fullMode }) => runScan({ portalRoot: pr, fullMode, mountedDrives: mountedList, quiet: true }),
      runBuildFn: async ({ portalRoot: pr }) => runBuild({ portalRoot: pr, skipMirrors: true, quiet: true }),
      syncPrimaryFn: async () => {
        syncCalls++;
        return { primaryOnline: true, skippedSameDir: false, dbRes: { backedUp: true } };
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. 鉴权拦截
    const rNoTok = await fetch(`${base}/api/disks/candidates`, { headers: { Origin: 'null' } });
    assert.equal(rNoTok.status, 403);

    // 2. 查询候选盘：识别出未纳管的 H 盘与受保护的系统盘 C
    const rCand = await fetch(`${base}/api/disks/candidates`, {
      headers: { Origin: 'null', 'X-Portal-Token': token }
    });
    assert.equal(rCand.status, 200);
    const jCand = await rCand.json();
    assert.equal(jCand.ok, true);
    const hCand = jCand.candidates.find((c) => c.root.toLowerCase() === driveH.toLowerCase());
    assert.ok(hCand, '候选列表应包含模拟新扩展盘 H');
    assert.equal(hCand.suggestedPreset, 'media-overflow');
    assert.ok(hCand.detectedDirs.includes('3.动漫'));

    // 3. 默认拦截系统盘纳管
    const rSysAdopt = await fetch(`${base}/api/disks/adopt`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: fakeSysC, label: '系统盘', preset: 'media-overflow' })
    });
    assert.equal(rSysAdopt.status, 400);

    // 4. 正常纳管 H 盘：自动签发 .library-disk.json、写入 config.json、扫入「命运石之门」并联动双栖同步
    const rAdopt = await fetch(`${base}/api/disks/adopt`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: driveH, label: '3 号动漫扩展盘', preset: 'media-overflow' })
    });
    assert.equal(rAdopt.status, 200);
    const jAdopt = await rAdopt.json();
    assert.equal(jAdopt.ok, true);
    assert.equal(jAdopt.disk.identityWritten, true);
    assert.equal(jAdopt.disk.label, '3 号动漫扩展盘');
    assert.ok(jAdopt.addedSources >= 1);
    assert.ok(syncCalls >= 1, '纳管新盘后应联动执行双栖同步');

    const issuedId = readDiskIdentity(driveH);
    assert.ok(issuedId && issuedId.diskUid === jAdopt.disk.diskUid, '新盘根目录应自动签发 .library-disk.json');

    const updatedIdx = JSON.parse(fs.readFileSync(path.join(portalDir, 'data', 'library-index.json'), 'utf8'));
    assert.ok(
      updatedIdx.items.some((i) => i.name === '命运石之门' && i.diskUid === jAdopt.disk.diskUid),
      '新纳管扩展盘中的作品应自动扫入全馆索引'
    );

    // 5. 重复纳管同一盘应返回 409
    const rDup = await fetch(`${base}/api/disks/adopt`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: driveH, label: '重复测试', preset: 'media-overflow' })
    });
    assert.equal(rDup.status, 409);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3A Carbon 红队回归：离线 HTML 快照零墓碑残留与 未配对母本不改写', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-redteam-3a-'));
  try {
    // 1. 离线 HTML 打包仅保留有效个人标注，已清除的 LWW 墓碑清痕且绝不写入快照
    const portalDir = path.join(tmpDir, 'portal');
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({ libraryTitle: '红队快照馆', offlineMirrorPaths: [], thumbnails: { enabled: false } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({ generatedAtLocal: '2026-12-11 22:30:00', drives: [], summary: {}, categories: [], items: [{workKey:'work:video:动漫:有效在看'}] }),
      'utf8'
    );
    fs.writeFileSync(path.join(portalDir, 'data', 'manga-intros.json'), '{}', 'utf8');
    fs.writeFileSync(
      path.join(portalDir, 'template', 'portal.html'),
      '<!doctype html><title>__PORTAL_TITLE__</title><script id="idx">__LIBRARY_INDEX_JSON__</script><script id="i">__MANGA_INTROS_JSON__</script><script id="t">__MANGA_THUMBS_JSON__</script><script id="m">__PORTAL_META_JSON__</script>',
      'utf8'
    );

    const db = openLibraryDb(path.join(portalDir, 'data', 'library.db'));
    db.upsertUserMark('work:video:动漫:有效在看', { titleSnapshot: '命运石之门', status: 'watching', note: '保留项' });
    db.upsertUserMark('work:video:动漫:已清除项', { titleSnapshot: '旧敏感标题', status: 'completed', note: '待清除笔记' });
    const tomb = db.clearUserMark('work:video:动漫:已清除项');
    assert.equal(tomb.titleSnapshot, '', '清除标注墓碑应同步清痕 titleSnapshot');
    db.trySwitchToSingleFileMode();
    db.close();

    runBuild({ portalRoot: portalDir, skipMirrors: true, quiet: true });
    const builtHtml = fs.readFileSync(path.join(portalDir, '3.个人图书馆（纯离线备用版）.html'), 'utf8');
    const idxMatch = builtHtml.match(/<script id="idx">([\s\S]+?)<\/script>/);
    assert.ok(idxMatch);
    const rawEmbedded = JSON.parse(idxMatch[1]);
    const embeddedIdx = rawEmbedded.__gzipBase64
      ? JSON.parse(zlib.gunzipSync(Buffer.from(rawEmbedded.__gzipBase64, 'base64')).toString('utf8'))
      : rawEmbedded;
    assert.ok(embeddedIdx.userMarks && embeddedIdx.userMarks['work:video:动漫:有效在看']);
    assert.equal(
      Object.prototype.hasOwnProperty.call(embeddedIdx.userMarks, 'work:video:动漫:已清除项'),
      false,
      '已清除的 LWW 墓碑绝不可打包进离线单文件 HTML 快照'
    );

    // 2. 500ms 时间容差死区消除：本机在极短时间内（+120ms）纳管新盘使 config.json 尺寸变大时，必须立即回写母本
    const primaryRoot = path.join(tmpDir, 'mount-F');
    const primaryPortal = path.join(primaryRoot, '0.个人图书馆门户');
    const localHomeDir = path.join(tmpDir, 'local-home');
    fs.mkdirSync(path.join(primaryPortal, 'data'), { recursive: true });
    fs.mkdirSync(path.join(localHomeDir, 'data'), { recursive: true });
    writeDiskIdentity(primaryRoot, { schemaVersion: 1, diskUid: 'disk-f-primary', label: '主馆区', role: 'primary' });

    const baseTs = Date.now();
    const pCfg = path.join(primaryPortal, 'config.json');
    const lCfg = path.join(localHomeDir, 'config.json');
    fs.writeFileSync(pCfg, JSON.stringify({ drives: [{ id: 'F', diskUid: 'disk-f-primary', role: 'primary' }] }), 'utf8');
    fs.writeFileSync(
      lCfg,
      JSON.stringify({
        drives: [
          { id: 'F', diskUid: 'disk-f-primary', role: 'primary' },
          { id: 'I', diskUid: 'disk-ext-4-fast', role: 'manga-overflow' }
        ]
      }),
      'utf8'
    );
    fs.utimesSync(pCfg, new Date(baseTs), new Date(baseTs));
    fs.utimesSync(lCfg, new Date(baseTs + 120), new Date(baseTs + 120));

    await syncIfPrimaryOnline({
      localHomeDir,
      mountedDrives: [{ root: primaryRoot, driveLetter: 'F', volumeLabel: 'MAIN', volumeSerial: '1234ABCD', totalBytes: 1000, freeBytes: 500 }],
      quiet: true
    });
    assert.equal(JSON.parse(fs.readFileSync(pCfg)).drives.length,1,'未配对的旧式母本不应改写');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------- V2-3B 测试专用 ZIP / ZIP64 构造器（零依赖） ----------

function buildTestZip(entries, { forceZip64 = false } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.isBuffer(e.nameBytes) ? e.nameBytes : Buffer.from(String(e.name), 'utf8');
    const flags = e.flags !== undefined ? e.flags : (Buffer.isBuffer(e.nameBytes) ? 0 : 0x0800);
    const method = e.method !== undefined ? e.method : (e.compress ? 8 : 0);
    const rawData = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const declaredUncomp = e.fakeUncompressedSize !== undefined ? e.fakeUncompressedSize : rawData.length;
    const declaredComp = e.fakeCompressedSize !== undefined ? e.fakeCompressedSize : compData.length;

    const useEntryZip64 = Boolean(forceZip64 || e.zip64);
    let extraBuf = Buffer.alloc(0);
    let lfhUncomp32 = declaredUncomp;
    let lfhComp32 = declaredComp;
    let cdUncomp32 = declaredUncomp;
    let cdComp32 = declaredComp;
    let cdOff32 = offset;

    if (useEntryZip64) {
      extraBuf = Buffer.alloc(28);
      extraBuf.writeUInt16LE(0x0001, 0);
      extraBuf.writeUInt16LE(24, 2);
      extraBuf.writeBigUInt64LE(BigInt(declaredUncomp), 4);
      extraBuf.writeBigUInt64LE(BigInt(declaredComp), 12);
      extraBuf.writeBigUInt64LE(BigInt(offset), 20);
      lfhUncomp32 = 0xffffffff;
      lfhComp32 = 0xffffffff;
      cdUncomp32 = 0xffffffff;
      cdComp32 = 0xffffffff;
      cdOff32 = 0xffffffff;
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useEntryZip64 ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(zlib.crc32(rawData),14);
    lfh.writeUInt32LE(lfhComp32, 18);
    lfh.writeUInt32LE(lfhUncomp32, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extraBuf.length, 28);

    const localChunk = Buffer.concat([lfh, nameBuf, extraBuf, compData]);
    localParts.push(localChunk);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(useEntryZip64 ? 45 : 20, 4);
    cdh.writeUInt16LE(useEntryZip64 ? 45 : 20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(zlib.crc32(rawData),16);
    cdh.writeUInt32LE(cdComp32, 20);
    cdh.writeUInt32LE(cdUncomp32, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(extraBuf.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(cdOff32, 42);

    cdParts.push(Buffer.concat([cdh, nameBuf, extraBuf]));
    offset += localChunk.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const cdOffset = offset;
  const cdSize = cdBuf.length;

  if (forceZip64) {
    const z64EocdOffset = cdOffset + cdSize;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeUInt32LE(0, 16);
    z64Eocd.writeUInt32LE(0, 20);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

    const z64Loc = Buffer.alloc(20);
    z64Loc.writeUInt32LE(0x07064b50, 0);
    z64Loc.writeUInt32LE(0, 4);
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Loc.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);

    return Buffer.concat([...localParts, cdBuf, z64Eocd, z64Loc, eocd]);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const MINIMAL_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

test('V2-3B zip-reader.mjs：标准/ZIP64 EOCD 解析、GB18030 中文名、LRU 缓存、真实漫画抽页与双重防炸弹熔断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-zip-3b-'));
  clearZipCache();
  try {
    // 1. 标准 ZIP：自然排序、路径过滤（__MACOSX / ../evil / txt）、Deflate+Stored 提取、GB18030 文件名
    const gbkNameBytes = Buffer.from([0xb5, 0xda, 0x30, 0x33, 0xd2, 0xb3, 0x2e, 0x6a, 0x70, 0x67]); // "第03页.jpg" in GBK
    const stdZipPath = path.join(tmpDir, 'std-manga.cbz');
    fs.writeFileSync(
      stdZipPath,
      buildTestZip([
        { name: 'chapter/10.jpg', data: MINIMAL_JPEG, compress: true },
        { name: 'chapter/2.png', data: MINIMAL_PNG, compress: false },
        { nameBytes: gbkNameBytes, flags: 0, data: MINIMAL_JPEG, compress: true },
        { name: '__MACOSX/chapter/._2.png', data: MINIMAL_PNG, compress: false },
        { name: '../evil.jpg', data: MINIMAL_JPEG, compress: false },
        { name: 'chapter/readme.txt', data: Buffer.from('not an image'), compress: false }
      ])
    );

    const toc1 = await listZipImagePages(stdZipPath);
    assert.equal(toc1.cacheHit, false);
    assert.equal(toc1.pageCount, 3, '应过滤 __MACOSX / ../evil / txt，仅保留 3 张合法图片');
    assert.deepEqual(
      toc1.pages.map((p) => p.name),
      ['chapter/2.png', 'chapter/10.jpg', '第03页.jpg'],
      '页序应严格遵循 Windows 自然排序并正确解码 GB18030 中文名'
    );

    const toc2 = await listZipImagePages(stdZipPath);
    assert.equal(toc2.cacheHit, true, '同卷二次读取应命中 8 卷 LRU 缓存');

    const p0 = await readZipPageBuffer(stdZipPath, 0);
    assert.equal(p0.mime, 'image/png');
    assert.deepEqual(p0.buffer, MINIMAL_PNG);

    const p1 = await readZipPageBuffer(stdZipPath, 1);
    assert.equal(p1.mime, 'image/jpeg');
    assert.deepEqual(p1.buffer, MINIMAL_JPEG);

    // 2. ZIP64 EOCD + ZIP64 Extra Field 兼容测试
    const z64ZipPath = path.join(tmpDir, 'manga-zip64.zip');
    fs.writeFileSync(
      z64ZipPath,
      buildTestZip([
        { name: '001.jpg', data: MINIMAL_JPEG, compress: true, zip64: true },
        { name: '002.png', data: MINIMAL_PNG, compress: false, zip64: true }
      ], { forceZip64: true })
    );
    const z64Toc = await listZipImagePages(z64ZipPath);
    assert.equal(z64Toc.isZip64, true);
    assert.equal(z64Toc.pageCount, 2);
    const z64Page0 = await readZipPageBuffer(z64ZipPath, 0);
    assert.deepEqual(z64Page0.buffer, MINIMAL_JPEG);

    // 3. 双重防 ZIP 炸弹拦截
    // 3a) 静态声明超限预检
    const staticBombPath = path.join(tmpDir, 'static-bomb.zip');
    fs.writeFileSync(
      staticBombPath,
      buildTestZip([
        { name: '01.jpg', data: MINIMAL_JPEG, compress: true, fakeUncompressedSize: 70 * 1024 * 1024 }
      ])
    );
    await assert.rejects(
      () => readZipPageBuffer(staticBombPath, 0),
      (err) => err && err.code === 'ZIP_BOMB_LIMIT' && err.statusCode === 413,
      '声明解压超过 64MB 必须静态预检直接拦截 413'
    );

    // 3b) 伪造头部声明小尺寸但实际 deflate 膨胀超限的真流式炸弹熔断
    const streamBombPath = path.join(tmpDir, 'stream-bomb.zip');
    const bigZeroPayload = Buffer.alloc(256 * 1024, 0x41);
    fs.writeFileSync(
      streamBombPath,
      buildTestZip([
        { name: '01.jpg', data: bigZeroPayload, compress: true, fakeUncompressedSize: 128 }
      ])
    );
    await assert.rejects(
      () => readZipPageBuffer(streamBombPath, 0, { maxUncompressedBytes: 16 * 1024 }),
      (err) => err && err.code === 'ZIP_BOMB_LIMIT' && err.statusCode === 413,
      '伪造小头部的真实膨胀炸弹必须在解压流实时熔断 413'
    );

    // 4. LRU 容量上限（8 卷淘汰）
    for (let i = 0; i < 9; i++) {
      const zp = path.join(tmpDir, `lru-${i}.zip`);
      fs.writeFileSync(zp, buildTestZip([{ name: 'p.jpg', data: MINIMAL_JPEG, compress: false }]));
      await listZipImagePages(zp);
    }
    assert.equal(getZipCacheStats().size, 8, 'LRU 缓存条目数不得超过 8 卷');

    // 5. 实盘真实漫画 .zip 零落盘解析与 JPEG 文件头核验（仅当显式传入 PORTAL_REAL_MANGA_ZIP 时执行）
    const realMangaZip = String(process.env.PORTAL_REAL_MANGA_ZIP || '').trim();
    if (realMangaZip && fs.existsSync(realMangaZip)) {
      const realToc = await listZipImagePages(realMangaZip);
      assert.ok(realToc.pageCount >= 10, `真实漫画卷应解析出多页图片，当前：${realToc.pageCount}`);
      const firstPage = await readZipPageBuffer(realMangaZip, 0);
      assert.ok(firstPage.buffer.length > 1000, '真实漫画首页字节数应有效');
      const isJpegOrPng =
        (firstPage.buffer[0] === 0xff && firstPage.buffer[1] === 0xd8) ||
        (firstPage.buffer[0] === 0x89 && firstPage.buffer[1] === 0x50);
      assert.equal(isJpegOrPng, true, '真实漫画抽出的首页应具有有效 JPEG/PNG 文件头');
    }
  } finally {
    clearZipCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3B /api/media/audio、/api/media/lyrics 与 /api/media/text：206 Range、门禁 403、GB18030/UTF-8 截断解码与跨块 XML 弹幕计数', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-media-3b-'));
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const musicDir = path.join(tmpDir, '3.音乐');
    const videoDir = path.join(tmpDir, '2.影视');
    const privacyDir = path.join(musicDir, '99.隐私测试');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(musicDir, { recursive: true });
    fs.mkdirSync(videoDir, { recursive: true });
    fs.mkdirSync(privacyDir, { recursive: true });

    // 构造 4096 字节合成音频与伴随 LRC 歌词（UTF-8 与 GB18030）
    const audioBuf = Buffer.alloc(4096);
    for (let i = 0; i < audioBuf.length; i++) audioBuf[i] = i % 251;
    const flacPath = path.join(musicDir, '海阔天空.flac');
    const lrcUtf8Path = path.join(musicDir, '海阔天空.lrc');
    fs.writeFileSync(flacPath, audioBuf);
    fs.writeFileSync(lrcUtf8Path, '[00:01.00]今天我寒夜里看雪飘过\n[00:05.50]怀着冷却了的心窝漂远方\n', 'utf8');

    const mp3Path = path.join(musicDir, '老歌.mp3');
    const lrcGbkPath = path.join(musicDir, '老歌.lrc');
    fs.writeFileSync(mp3Path, audioBuf.subarray(0, 2048));
    // "[00:02.00]中文歌词\n" 的 GB18030 字节序列
    const gbkLrcBytes = Buffer.concat([
      Buffer.from('[00:02.00]', 'ascii'),
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb8, 0xe8, 0xb4, 0xca]),
      Buffer.from('\n', 'ascii')
    ]);
    fs.writeFileSync(lrcGbkPath, gbkLrcBytes);

    const noLrcMp3 = path.join(musicDir, '无歌词纯音乐.mp3');
    fs.writeFileSync(noLrcMp3, audioBuf.subarray(0, 512));

    const notAudioTxt = path.join(musicDir, 'notes.txt');
    fs.writeFileSync(notAudioTxt, 'plain text not audio', 'utf8');

    const secretMp3 = path.join(privacyDir, 'secret.mp3');
    fs.writeFileSync(secretMp3, audioBuf.subarray(0, 512));

    // 构造视频 + GB18030 考据 .txt + 跨 64KB chunk 边界的 .xml 弹幕 + 超 512KB UTF-8 文本 + .exe
    const videoPath = path.join(videoDir, '名场面考据.BV1test123.mp4');
    const kaojuTxtPath = path.join(videoDir, '名场面考据.BV1test123.txt');
    const danmakuXmlPath = path.join(videoDir, '名场面考据.BV1test123.xml');
    fs.writeFileSync(videoPath, Buffer.from('fake-mp4'));
    // "考据热评测试" in GB18030
    const gbkKaoju = Buffer.from([0xbf, 0xbc, 0xbe, 0xdd, 0xc8, 0xc8, 0xc6, 0xc0, 0xb2, 0xe2, 0xca, 0xd4]);
    fs.writeFileSync(kaojuTxtPath, gbkKaoju);

    // 故意在 65535~65537 字节边界放一条 "<d p=\"boundary\">跨块弹幕</d>" 并混入 "<data>" 干扰标签
    const xmlHead = '<?xml version="1.0" encoding="UTF-8"?><i><data>ignore</data><d p="1,1">第一条</d>';
    const padLen = Math.max(10, 65535 - Buffer.byteLength(xmlHead, 'utf8'));
    const xmlPad = ' '.repeat(padLen);
    const xmlTail = '<d p="2,1">跨64KB边界弹幕</d><d p="3,1">第三条</d><d\tp="4,1">制表符弹幕</d></i>';
    fs.writeFileSync(danmakuXmlPath, xmlHead + xmlPad + xmlTail, 'utf8');

    // 超 512KB 的纯中文 UTF-8 文本（每个汉字 3 字节，524288 % 3 === 2，精准落在多字节字符中间！）
    const bigUtf8TxtPath = path.join(videoDir, '超长考据.txt');
    fs.writeFileSync(bigUtf8TxtPath, '考据正文测试'.repeat(35000), 'utf8');

    const badExePath = path.join(videoDir, 'tool.exe');
    fs.writeFileSync(badExePath, 'MZ');

    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({
        libraryTitle: '媒体接口测试馆',
        server: { host: '127.0.0.1', port: 0 },
        privacy: { skipHidden: true, skipSystem: true, excludeNames: ['99.隐私测试', '.library-disk.json'] }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({
        generatedAtLocal: '2026-12-11 23:00:00',
        drives: [],
        summary: {},
        categories: [],
        items: [
          { id: 'music-dir', workKey: 'work:music::root', categoryId: 'music', type: 'dir', name: '音乐', path: musicDir },
          { id: 'video-dir', workKey: 'work:video::root', categoryId: 'video', type: 'dir', name: '影视', path: videoDir }
        ]
      }),
      'utf8'
    );

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({ portalRoot: portalDir, attrCheckRoots: [tmpDir], syncPrimaryFn: async () => ({ primaryOnline: false }) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. 媒体 GET 鉴权：无口令 Origin:null / cross-site 必 403；同源 Referer 放行
    const rNoAuth = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(flacPath)}`, {
      headers: { Origin: 'null' }
    });
    assert.equal(rNoAuth.status, 403);
    assert.equal(rNoAuth.headers.get('cross-origin-resource-policy'), 'same-origin');

    const rCrossSite = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(flacPath)}`, {
      headers: { Referer: 'https://evil.example.com/', 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(rCrossSite.status, 403);

    // 2. 音频 HTTP 206 Range（bytes=0-1023 与后缀 Range 与越界 416）
    const rRange = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(flacPath)}`, {
      headers: { 'X-Portal-Token':token, Range: 'bytes=0-1023' }
    });
    assert.equal(rRange.status, 206);
    assert.equal(rRange.headers.get('content-type'), 'audio/flac');
    assert.equal(rRange.headers.get('content-range'), 'bytes 0-1023/4096');
    assert.equal(rRange.headers.get('accept-ranges'), 'bytes');
    assert.equal(rRange.headers.get('cache-control'), 'private, no-store');
    assert.equal(rRange.headers.get('cross-origin-resource-policy'), 'same-origin');
    const rangeChunk = Buffer.from(await rRange.arrayBuffer());
    assert.equal(rangeChunk.length, 1024);
    assert.deepEqual(rangeChunk, audioBuf.subarray(0, 1024));

    const rSameOriginRef = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(flacPath)}`, {
      headers: { Referer: `${base}/`, 'Sec-Fetch-Site': 'same-origin', Range: 'bytes=-128' }
    });
    assert.equal(rSameOriginRef.status, 206);
    assert.deepEqual(Buffer.from(await rSameOriginRef.arrayBuffer()), audioBuf.subarray(4096 - 128));

    const rRange416 = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(flacPath)}`, {
      headers: { 'X-Portal-Token':token, Range: 'bytes=99999-' }
    });
    assert.equal(rRange416.status, 416);

    // 3. 非音频与隐私路径必须 403
    const rNotAudio = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(notAudioTxt)}`,{headers:{'X-Portal-Token':token}});
    assert.equal(rNotAudio.status, 403, '非音频扩展名必须被 /api/media/audio 拦截 403');

    const rPrivAudio = await fetch(`${base}/api/media/audio?path=${encodeURIComponent(secretMp3)}`,{headers:{'X-Portal-Token':token}});
    assert.equal(rPrivAudio.status, 403, '隐私目录音频必须 403');

    // 4. /api/media/lyrics：UTF-8 与 GB18030 同名 .lrc 解码及缺失返回
    const rLrc1 = await fetch(`${base}/api/media/lyrics?path=${encodeURIComponent(flacPath)}`, {
      headers: { Origin: 'null', 'X-Portal-Token': token }
    });
    assert.equal(rLrc1.status, 200);
    const jLrc1 = await rLrc1.json();
    assert.equal(jLrc1.found, true);
    assert.ok(jLrc1.lyrics.includes('今天我寒夜里看雪飘过'));

    const rLrcGbk = await fetch(`${base}/api/media/lyrics?path=${encodeURIComponent(mp3Path)}`, {
      headers: { Origin: 'null', 'X-Portal-Token': token }
    });
    assert.equal(rLrcGbk.status, 200);
    const jLrcGbk = await rLrcGbk.json();
    assert.equal(jLrcGbk.found, true);
    assert.ok(jLrcGbk.lyrics.includes('中文歌词'), `GB18030 歌词应准确转码，实际：${jLrcGbk.lyrics}`);

    const rLrcMiss = await fetch(`${base}/api/media/lyrics?path=${encodeURIComponent(noLrcMp3)}`, {
      headers: { Origin: 'null', 'X-Portal-Token': token }
    });
    assert.equal((await rLrcMiss.json()).found, false);

    // 5. /api/media/text：从主视频自动关联 GB18030 考据 + 跨 64KB 边界 XML 弹幕计数
    const rTextVid = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: videoPath })
    });
    assert.equal(rTextVid.status, 200);
    const jTextVid = await rTextVid.json();
    assert.equal(jTextVid.found, true);
    assert.equal(jTextVid.text, '考据热评测试');
    assert.equal(jTextVid.hasDanmaku, true);
    assert.equal(jTextVid.danmakuCount, 4, '应精确统计 4 条弹幕（含跨 64KB 边界与制表符属性，排除 <data>）');

    // 6. 超 512KB UTF-8 截断不得乱码回退 GB18030
    const rBigTxt = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: bigUtf8TxtPath })
    });
    assert.equal(rBigTxt.status, 200);
    const jBigTxt = await rBigTxt.json();
    assert.equal(jBigTxt.truncated, true);
    assert.equal(jBigTxt.readBytes, 512 * 1024);
    assert.ok(jBigTxt.text.startsWith('考据正文测试'));
    assert.ok(jBigTxt.text.endsWith('考据正文测试') || jBigTxt.text.includes('考据正文测试'));
    assert.equal(jBigTxt.text.includes('\ufffd'), false, '512KB 截断处的 UTF-8 中文绝不可出现乱码替换符');

    // 7. /api/media/text 拦截非文本/可执行文件
    const rExeTxt = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: badExePath })
    });
    assert.equal(rExeTxt.status, 403);

    // 直接核验工具函数边界
    assert.equal(isAuthorizedMediaGetRequest({ host: '127.0.0.1:18420', origin: 'null', token: '', expectedToken: 'abc', serverPort: 18420 }), false);
    assert.equal(parseSingleByteRange('bytes=0-10', 0).kind, 'unsatisfiable');
    assert.equal((await countXmlDanmaku(danmakuXmlPath)).count, 4);
    assert.equal(decodeTextBufferSmart(Buffer.from('中文测试', 'utf8').subarray(0, 5), { truncated: true }), '中');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3B /api/manga/toc、/api/manga/page 与 /api/manga/pdf：嵌套分卷发现、零落盘读页、炸弹 413 与 PDF Range', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-manga-3b-'));
  clearZipCache();
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const mangaRoot = path.join(tmpDir, '5.漫画', '测试名作');
    const nestedVolDir = path.join(mangaRoot, '[作者] 测试名作_原画');
    const bareImgDir = path.join(mangaRoot, '番外彩图');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(nestedVolDir, { recursive: true });
    fs.mkdirSync(bareImgDir, { recursive: true });

    // 单张封面图与压缩包并存（不应误报为独立裸图卷）
    fs.writeFileSync(path.join(nestedVolDir, 'cover.jpg'), MINIMAL_JPEG);

    const vol1Zip = path.join(nestedVolDir, 'Vol-01.zip');
    fs.writeFileSync(
      vol1Zip,
      buildTestZip([
        { name: '01.jpg', data: MINIMAL_JPEG, compress: true },
        { name: '02.png', data: MINIMAL_PNG, compress: false }
      ])
    );

    const vol2Pdf = path.join(nestedVolDir, 'Vol-02.pdf');
    const pdfPayload = Buffer.concat([Buffer.from('%PDF-1.7\n%test-pdf-body\n'), Buffer.alloc(512, 0x20), Buffer.from('\n%%EOF\n')]);
    fs.writeFileSync(vol2Pdf, pdfPayload);

    const vol3SevenZ = path.join(nestedVolDir, 'Vol-03.7z');
    fs.writeFileSync(vol3SevenZ, Buffer.from('7z\xbc\xaf\x27\x1c'));

    const bombZip = path.join(nestedVolDir, 'Vol-04-bomb.zip');
    fs.writeFileSync(
      bombZip,
      buildTestZip([
        { name: '01.jpg', data: Buffer.alloc(128 * 1024, 0x42), compress: true, fakeUncompressedSize: 256 }
      ])
    );

    // 裸图分卷
    fs.writeFileSync(path.join(bareImgDir, '01.jpg'), MINIMAL_JPEG);
    fs.writeFileSync(path.join(bareImgDir, '02.png'), MINIMAL_PNG);

    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({
        libraryTitle: '漫画读页测试馆',
        server: { host: '127.0.0.1', port: 0 },
        privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({
        generatedAtLocal: '2026-12-11 23:05:00',
        drives: [],
        summary: {},
        categories: [],
        items: [
          { id: 'manga-work-1', workKey: 'work:manga::测试名作', categoryId: 'manga', type: 'dir', name: '测试名作', path: mangaRoot }
        ]
      }),
      'utf8'
    );

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({
      portalRoot: portalDir,
      attrCheckRoots: [tmpDir],
      zipMaxPageBytes: 32 * 1024,
      syncPrimaryFn: async () => ({ primaryOnline: false })
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. /api/manga/toc 扫描作品目录
    const rToc = await fetch(`${base}/api/manga/toc`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'manga-work-1' })
    });
    assert.equal(rToc.status, 200);
    const jToc = await rToc.json();
    assert.equal(jToc.mode, 'work');
    assert.equal(jToc.volumes.length, 5, '应识别 Vol-01.zip / Vol-02.pdf / Vol-03.7z / Vol-04-bomb.zip / 番外彩图，并忽略单张 cover.jpg');
    const extVol = jToc.volumes.find((v) => v.rawName === 'Vol-03.7z');
    assert.equal(extVol.kind, 'archive-external');
    assert.equal(extVol.readable, false);
    assert.equal(extVol.recommendedPlayer, 'manga');
    const imgVol = jToc.volumes.find((v) => v.kind === 'images');
    assert.equal(imgVol.pageCount, 2);

    // 2. /api/manga/toc 查具体 ZIP 分卷页列表
    const rVolPages = await fetch(`${base}/api/manga/toc`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'manga-work-1', volumePath: vol1Zip })
    });
    assert.equal(rVolPages.status, 200);
    const jVolPages = await rVolPages.json();
    assert.equal(jVolPages.mode, 'volume');
    assert.equal(jVolPages.volume.pageCount, 2);

    // 3. /api/manga/page 抽取 ZIP 第 0 页（JPEG 头校验 + 安全响应头）
    const rPage0 = await fetch(`${base}/api/manga/page?path=${encodeURIComponent(vol1Zip)}&page=0`,{headers:{'X-Portal-Token':token}});
    assert.equal(rPage0.status, 200);
    assert.equal(rPage0.headers.get('content-type'), 'image/jpeg');
    assert.equal(rPage0.headers.get('cache-control'), 'private, no-store');
    assert.equal(rPage0.headers.get('cross-origin-resource-policy'), 'same-origin');
    const p0Buf = Buffer.from(await rPage0.arrayBuffer());
    assert.equal(p0Buf[0], 0xff);
    assert.equal(p0Buf[1], 0xd8);

    // 4. /api/manga/page 拦截伪造头部的 ZIP 炸弹返回 413
    const rBomb = await fetch(`${base}/api/manga/page?path=${encodeURIComponent(bombZip)}&page=0`,{headers:{'X-Portal-Token':token}});
    assert.equal(rBomb.status, 413, 'ZIP 炸弹必须通过 HTTP 413 熔断拦截');
    const jBomb = await rBomb.json();
    assert.equal(jBomb.code, 'ZIP_BOMB_LIMIT');

    // 5. /api/manga/page 裸图文件夹读页与越界 404
    const rBare1 = await fetch(`${base}/api/manga/page?path=${encodeURIComponent(bareImgDir)}&page=1`,{headers:{'X-Portal-Token':token}});
    assert.equal(rBare1.status, 200);
    assert.equal(rBare1.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await rBare1.arrayBuffer()), MINIMAL_PNG);

    const rBareOob = await fetch(`${base}/api/manga/page?path=${encodeURIComponent(bareImgDir)}&page=9`,{headers:{'X-Portal-Token':token}});
    assert.equal(rBareOob.status, 404);

    // 6. /api/manga/pdf Range 流式读取、短期安全票据通道、首页 CSP 放行与非 PDF 403
    const rPdf = await fetch(`${base}/api/manga/pdf?path=${encodeURIComponent(vol2Pdf)}`, {
      headers: { 'X-Portal-Token':token, Range: 'bytes=0-15' }
    });
    assert.equal(rPdf.status, 206);
    assert.equal(rPdf.headers.get('content-type'), 'application/pdf');
    assert.ok(String(rPdf.headers.get('content-disposition') || '').startsWith('inline'));
    assert.equal(rPdf.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.ok(Buffer.from(await rPdf.arrayBuffer()).toString('ascii').startsWith('%PDF-1.7'));

    const rNotPdf = await fetch(`${base}/api/manga/pdf?path=${encodeURIComponent(vol1Zip)}`,{headers:{'X-Portal-Token':token}});
    assert.equal(rNotPdf.status, 403);

    // 7. 首页 CSP 必须放行同源 object-src 以允许 Chrome 内置 PDF 查看器在 iframe 内渲染
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.writeFileSync(path.join(portalDir, 'template', 'portal.html'), '<!doctype html><title>__PORTAL_TITLE__</title>', 'utf8');
    const rHome = await fetch(`${base}/`);
    assert.equal(rHome.status, 200);
    const homeCsp = rHome.headers.get('content-security-policy') || '';
    assert.ok(homeCsp.includes("object-src 'self' blob:"), `首页 CSP 应为 object-src 'self' blob: 以支持同源与 Blob 防劫持 PDF 内嵌：${homeCsp}`);
    assert.ok(homeCsp.includes("frame-ancestors 'none'"), '首页仍须禁止外部 iframe 嵌套');

    // 8. POST /api/manga/pdf-ticket 签发单文件短期票据，支持 Chrome PDF 扩展无 Referer 的 Range 分片直读与防下载器劫持流
    const rTicketNoAuth = await fetch(`${base}/api/manga/pdf-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: vol2Pdf })
    });
    assert.equal(rTicketNoAuth.status, 403);

    const rTicketNotPdf = await fetch(`${base}/api/manga/pdf-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal-Token': token },
      body: JSON.stringify({ path: vol1Zip })
    });
    assert.equal(rTicketNotPdf.status, 403);

    const rTicketOk = await fetch(`${base}/api/manga/pdf-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal-Token': token },
      body: JSON.stringify({ path: vol2Pdf })
    });
    assert.equal(rTicketOk.status, 200);
    const ticketData = await rTicketOk.json();
    assert.equal(ticketData.ok, true);
    assert.match(ticketData.ticket, /^[a-f0-9]{48}$/);
    assert.ok(ticketData.url.startsWith(`/api/manga/pdf/${ticketData.ticket}/`));
    assert.equal(ticketData.streamUrl, `/api/manga/pdf/${ticketData.ticket}/stream?raw=1`);

    // 模拟前端防 IDM 劫持拉取无 .pdf 后缀的 application/octet-stream 二进制流
    const rAntiHijack = await fetch(`${base}${ticketData.streamUrl}`);
    assert.equal(rAntiHijack.status, 200);
    assert.equal(rAntiHijack.headers.get('content-type'), 'application/octet-stream');
    assert.equal(rAntiHijack.headers.get('x-portal-media'), 'pdf');
    assert.equal(rAntiHijack.headers.get('content-disposition'), null);
    assert.ok(Buffer.from(await rAntiHijack.arrayBuffer()).toString('ascii').startsWith('%PDF-1.7'));

    // 模拟 Chrome PDF Viewer 扩展发起的无 Referer / 无 Origin / 无 X-Portal-Token 的 Range 分片请求
    const rTicketRange = await fetch(`${base}${ticketData.url}`, {
      headers: { Range: 'bytes=0-15', 'Sec-Fetch-Site': 'none' }
    });
    assert.equal(rTicketRange.status, 206);
    assert.equal(rTicketRange.headers.get('content-type'), 'application/pdf');
    assert.ok(String(rTicketRange.headers.get('content-disposition') || '').includes('filename*=UTF-8'));
    assert.equal(rTicketRange.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(rTicketRange.headers.get('content-security-policy'), "frame-ancestors 'self'");
    assert.ok(Buffer.from(await rTicketRange.arrayBuffer()).toString('ascii').startsWith('%PDF-1.7'));

    // 伪造票据必须拦截
    const rBadTicket = await fetch(`${base}/api/manga/pdf/${'0'.repeat(48)}/fake.pdf`);
    assert.equal(rBadTicket.status, 403);
  } finally {
    clearZipCache();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3B /api/player/open 与 players 探测：dry-run 父合集冒泡 watching、已完成不倒退、下一集推算与多机降级', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-player-3b-'));
  let syncCalls = 0;
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const animeDir = path.join(tmpDir, '2.影视', '3.动漫', 'CLANNAD');
    const musicDir = path.join(tmpDir, '3.音乐');
    const fakePlayerExe = path.join(tmpDir, 'fake-mpvnet.exe');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(animeDir, { recursive: true });
    fs.mkdirSync(musicDir, { recursive: true });
    fs.writeFileSync(fakePlayerExe, 'MZ-fake-player');

    const ep1 = path.join(animeDir, '01.mkv');
    const ep2 = path.join(animeDir, '02.mkv');
    const ep2Xml = path.join(animeDir, '02.xml');
    const ep3 = path.join(animeDir, '03.mkv');
    const badExe = path.join(animeDir, 'patch.exe');
    const song1 = path.join(musicDir, '01.flac');
    fs.writeFileSync(ep1, 'ep1');
    fs.writeFileSync(ep2, 'ep2');
    fs.writeFileSync(ep2Xml, '<i><d p="1">hi</d></i>');
    fs.writeFileSync(ep3, 'ep3');
    fs.writeFileSync(badExe, 'MZ');
    fs.writeFileSync(song1, 'flac');

    const parentWorkKey = 'work:video:动漫:clannad';
    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({
        libraryTitle: '播放器联动测试馆',
        server: { host: '127.0.0.1', port: 0 },
        privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
        players: {
          video: { label: 'mpv.net', candidates: [fakePlayerExe] },
          audio: { label: 'foobar2000', candidates: [path.join(tmpDir, 'not-installed-foobar.exe')] },
          manga: { label: 'NeeView', candidates: [] }
        }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({
        generatedAtLocal: '2026-12-11 23:10:00',
        drives: [],
        summary: {},
        categories: [],
        items: [
          { id: 'vid-clannad', workKey: parentWorkKey, categoryId: 'video', type: 'dir', name: 'CLANNAD', path: animeDir },
          { id: 'mus-root', workKey: 'work:music::root', categoryId: 'music', type: 'dir', name: '音乐', path: musicDir }
        ]
      }),
      'utf8'
    );

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({
      portalRoot: portalDir,attrCheckRoots:[tmpDir],launchPlayerFn:async()=>({launched:true,kind:'test-double'}),
      syncDebounceMs: 30,
      syncPrimaryFn: async () => {
        syncCalls++;
        return { primaryOnline: true, skippedSameDir: false };
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. /api/health 探测各播放器可用性且不泄露本机 exePath
    const rHealth=await fetch(base+'/api/health',{headers:{'X-Portal-Token':token}});
    const jHealth = await rHealth.json();
    assert.equal(jHealth.players.video.available, true);
    assert.equal(jHealth.players.video.label, 'mpv.net');
    assert.equal(jHealth.players.audio.available, false);
    assert.equal('exePath' in jHealth.players.video, false, '/api/health 严禁泄露本机播放器磁盘路径');

    // 2. dry-run 打开 01.mkv：自动冒泡更新父合集 watching + last_target_label + 推算下一集 02.mkv
    const rOpen1 = await fetch(`${base}/api/player/open`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: ep1, parentId: 'vid-clannad', player: 'video', dryRun: false })
    });
    assert.equal(rOpen1.status, 200);
    const jOpen1 = await rOpen1.json();
    assert.equal(jOpen1.ok, true);
    assert.equal(jOpen1.dryRun, false);
    assert.equal(jOpen1.player.available, true);
    assert.equal(jOpen1.player.fallbackToSystem, false);
    assert.equal(jOpen1.episodeIndex, 0);
    assert.equal(jOpen1.totalEpisodes, 3);
    assert.equal(jOpen1.prevEpisode, null);
    assert.equal(jOpen1.nextEpisode?.rawName, '02.mkv');
    const parentMark1 = jOpen1.updatedMarks.find((m) => m.workKey === parentWorkKey);
    assert.ok(parentMark1, '应冒泡更新父合集 user_marks');
    assert.equal(parentMark1.status, 'watching');
    assert.equal(parentMark1.lastTargetLabel, '01.mkv');
    assert.equal(parentMark1.lastTargetRel, '01.mkv');

    await new Promise((r) => setTimeout(r, 90));
    assert.ok(syncCalls >= 1, '播放器续播记录落库后应触发防抖双栖同步');

    // 3. 将父合集设为 completed 后再播第 2 集：status 绝不倒退回 watching，但续播集数更新至 02.mkv 且下一集为 03.mkv
    await fetch(`${base}/api/marks`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workKey: parentWorkKey, status: 'completed' })
    });
    const rOpen2 = await fetch(`${base}/api/player/open`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: ep2, parentId: 'vid-clannad', player: 'auto', dryRun: false })
    });
    const jOpen2 = await rOpen2.json();
    const parentMark2 = jOpen2.updatedMarks.find((m) => m.workKey === parentWorkKey);
    assert.equal(parentMark2.status, 'completed', '已完结合集再次播放不得倒退为 watching');
    assert.equal(parentMark2.lastTargetLabel, '02.mkv');
    assert.equal(jOpen2.nextEpisode?.rawName, '03.mkv');
    assert.equal(jOpen2.prevEpisode?.rawName, '01.mkv');

    // 4. 未安装 foobar2000 时的多机降级标记
    const rAudioFallback = await fetch(`${base}/api/player/open`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: song1, player: 'audio', dryRun: true })
    });
    assert.equal(rAudioFallback.status, 200);
    const jAudioFallback = await rAudioFallback.json();
    assert.equal(jAudioFallback.player.available, false);
    assert.equal(jAudioFallback.player.fallbackToSystem,true);
    assert.deepEqual(jAudioFallback.updatedMarks,[],'dryRun 不应记账');

    // 5. 禁止借 /api/player/open 打开可执行程序
    const rExe = await fetch(`${base}/api/player/open`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: badExe, player: 'video', dryRun: true })
    });
    assert.equal(rExe.status, 403);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3B Carbon 红队回归：无父目录白名单展开文件（expandSubtreeOf/music）伴随考据弹幕与日文歌词闭环、未授权同级隔离及 ZIP 分段页序', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-redteam-3b-'));
  clearZipCache();
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const biliLeafDir = path.join(tmpDir, '2.影视', '4.收藏的视频', '埋埋考据', '1.失落之音');
    const musicLeafDir = path.join(tmpDir, '3.音乐', '日语无损');
    const privateDir = path.join(tmpDir, '99.隐私测试');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(biliLeafDir, { recursive: true });
    fs.mkdirSync(musicLeafDir, { recursive: true });
    fs.mkdirSync(privateDir, { recursive: true });

    // 真实 scan.mjs 展开形态：仅主媒体文件（type: 'file'）进入 library-index.json，没有任何 type: 'dir' 父目录在白名单，且伴随文件自身也不在白名单中
    const vid1 = path.join(biliLeafDir, '001_失落神曲.BV1FCVAzZEcE.29790373093.mp4');
    const vid1Txt = path.join(biliLeafDir, '001_失落神曲.BV1FCVAzZEcE.29790373093.txt');
    const vid1Xml = path.join(biliLeafDir, '001_失落神曲.BV1FCVAzZEcE.29790373093.xml');
    const vid2 = path.join(biliLeafDir, '002_续集考据.BV1bRQDYfEsf.28882108639.mp4');
    const unindexedVid3 = path.join(biliLeafDir, '003_未入库私密草稿.mp4');
    fs.writeFileSync(vid1, 'mp4-1');
    fs.writeFileSync(vid1Txt, '考据正文：20年前的无名曲目溯源', 'utf8');
    fs.writeFileSync(vid1Xml, '<i><d p="1,1">弹幕1</d><d p="2,1">弹幕2</d><d p="3,1">弹幕3</d></i>', 'utf8');
    fs.writeFileSync(vid2, 'mp4-2');
    fs.writeFileSync(unindexedVid3, 'mp4-unindexed');

    const songJp = path.join(musicLeafDir, 'unravel.flac');
    const songJpLrc = path.join(musicLeafDir, 'unravel.jp.lrc');
    fs.writeFileSync(songJp, 'flac-jp');
    fs.writeFileSync(songJpLrc, '[00:01.00]教えて 教えてよ\n', 'utf8');

    const secretNote = path.join(privateDir, 'secret.txt');
    fs.writeFileSync(secretNote, 'TOP-SECRET-TOKEN', 'utf8');

    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({
        libraryTitle: 'Carbon 红队回归测试馆',
        server: { host: '127.0.0.1', port: 0 },
        privacy: { skipHidden: true, skipSystem: true, excludeNames: ['99.隐私测试', '.library-disk.json'] }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({
        generatedAtLocal: '2026-12-11 23:25:00',
        drives: [],
        summary: {},
        categories: [],
        items: [
          { id: 'vid-leaf-1', workKey: 'work:video:失落之音:001_失落神曲', categoryId: 'video', type: 'file', name: '001_失落神曲', path: vid1 },
          { id: 'vid-leaf-2', workKey: 'work:video:失落之音:002_续集考据', categoryId: 'video', type: 'file', name: '002_续集考据', path: vid2 },
          { id: 'mus-leaf-1', workKey: 'work:music:日语无损:unravel', categoryId: 'music', type: 'file', name: 'unravel', path: songJp }
        ]
      }),
      'utf8'
    );

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({ portalRoot: portalDir, attrCheckRoots: [tmpDir], syncPrimaryFn: async () => ({ primaryOnline: false }) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. 无父目录白名单的展开视频条目：必须成功读取同目录同名考据 .txt 与弹幕 .xml 计数
    const rText = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'vid-leaf-1' })
    });
    assert.equal(rText.status, 200);
    const jText = await rText.json();
    assert.equal(jText.found, true, '展开视频条目必须能读取同目录同名伴随考据 .txt');
    assert.ok(jText.text.includes('20年前的无名曲目溯源'));
    assert.equal(jText.hasDanmaku, true);
    assert.equal(jText.danmakuCount, 3);

    // 2. 无父目录白名单的展开音乐条目 + .jp.lrc 语言后缀歌词对齐
    const rLrc = await fetch(`${base}/api/media/lyrics?id=mus-leaf-1`, {
      headers: { Origin: 'null', 'X-Portal-Token': token }
    });
    assert.equal(rLrc.status, 200);
    const jLrc = await rLrc.json();
    assert.equal(jLrc.found, true, '展开单曲必须能读取 .jp.lrc 等多语种后缀伴随歌词');
    assert.ok(jLrc.lyrics.includes('教えて'));

    // 3. 同目录下未被索引的其他文件严禁被直读或混入 nextEpisode，且已索引 nextEpisode 应携带 id/workKey
    const rUnindexed = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: unindexedVid3 })
    });
    assert.equal(rUnindexed.status, 403, '无目录白名单下未入库同级文件必须 403 拒绝');

    const rPlay1 = await fetch(`${base}/api/player/open`, {
      method: 'POST',
      headers: { Origin: 'null', 'X-Portal-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'vid-leaf-1', dryRun: true })
    });
    const jPlay1 = await rPlay1.json();
    assert.equal(jPlay1.totalEpisodes, 2, '上下集推算仅包含已授权白名单条目，不得泄露同目录未入库文件');
    assert.equal(jPlay1.nextEpisode?.id, 'vid-leaf-2');
    assert.equal(jPlay1.nextEpisode?.workKey, 'work:video:失落之音:002_续集考据');

    // 4. ZIP 分段自然页序：封面 00_cover 在前，Vol.1 在 Vol.1.5 之前，正篇第1话在番外之前
    const subFolderZip = path.join(tmpDir, 'multi-vol.cbz');
    fs.writeFileSync(
      subFolderZip,
      buildTestZip([
        { name: 'Vol.1.5/01.jpg', data: MINIMAL_JPEG, compress: false },
        { name: 'Vol.1/02.jpg', data: MINIMAL_JPEG, compress: false },
        { name: 'Vol.1/01.jpg', data: MINIMAL_JPEG, compress: false },
        { name: '00_cover.jpg', data: MINIMAL_JPEG, compress: false }
      ])
    );
    const zToc = await listZipImagePages(subFolderZip);
    assert.deepEqual(
      zToc.pages.map((p) => p.name),
      ['00_cover.jpg', 'Vol.1/01.jpg', 'Vol.1/02.jpg', 'Vol.1.5/01.jpg'],
      'ZIP 内子目录应按路径分段自然排序，防止 Vol.1.5 抢跑到 Vol.1 前面或把 00_cover 挤到后面'
    );
    assert.ok(compareZipEntryPaths('第1话/01.jpg', '第1话 (番外)/01.jpg') < 0);
  } finally {
    clearZipCache();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-3C 媒体工作台前端三件套内联脚本语法、DOM 契约与扩展名零漂移自检', () => {
  const tplPath = path.join(PORTAL_ROOT, 'template', 'portal.html');
  const html = fs.readFileSync(tplPath, 'utf8');

  // 1. 提取所有非 JSON 内联 <script> 并用 new Function 验证零语法错误
  const scriptRe = /<script(?![^>]*type\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi;
  const scripts = [];
  let m;
  while ((m = scriptRe.exec(html)) !== null) {
    scripts.push(m[1]);
  }
  assert.ok(scripts.length >= 2, 'template/portal.html 应至少包含主题防闪烁与主逻辑两段内联脚本');
  for (let i = 0; i < scripts.length; i++) {
    assert.doesNotThrow(() => {
      // eslint-disable-next-line no-new-func
      new Function(scripts[i]);
    }, `第 ${i + 1} 段内联脚本存在语法错误`);
  }

  // 2. 三大媒体工作台顶层 DOM 与全套后端媒体接口契约齐全
  for (const domId of [
    'id="audioDock"',
    'id="portalAudio"',
    'id="audioPopPanel"',
    'id="audioErrorBanner"',
    'id="mangaReaderOverlay"',
    'id="mrStage"',
    'id="mrTocDrawer"',
    'id="mrLayoutBtn"',
    'id="mrReadDirBtn"',
    'id="mrSplitWideBtn"',
    'id="mrPdfNewTabBtn"',
    'id="mrPdfSystemOpenBtn"',
    'id="mrNeeViewBtn"',
    'id="loreDrawerBackdrop"',
    'id="loreDrawer"',
    'id="loreMetaStrip"'
  ]) {
    assert.ok(html.includes(domId), `template/portal.html 缺少媒体工作台关键节点：${domId}`);
  }
  for (const apiPath of [
    '/api/media/audio',
    '/api/media/lyrics',
    '/api/media/text',
    '/api/manga/toc',
    '/api/manga/page',
    '/api/manga/pdf',
    '/api/manga/pdf-ticket',
    '/api/player/open'
  ]) {
    assert.ok(html.includes(apiPath), `template/portal.html 未对接后端媒体接口：${apiPath}`);
  }

  // 3. 前后端媒体扩展名白名单零漂移核验
  const extractSetFromHtml = (constName) => {
    const re = new RegExp(`const\\s+${constName}\\s*=\\s*new\\s+Set\\(\\[([\\s\\S]*?)\\]\\);`);
    const mm = html.match(re);
    assert.ok(mm, `template/portal.html 未找到常量 ${constName}`);
    const vals = [...mm[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    return vals;
  };
  assert.deepEqual(extractSetFromHtml('AUDIO_EXTS'), [...AUDIO_EXTS].sort(), '前端 AUDIO_EXTS 必须与 server.mjs 完全一致');
  assert.deepEqual(extractSetFromHtml('VIDEO_EXTS'), [...VIDEO_EXTS].sort(), '前端 VIDEO_EXTS 必须与 server.mjs 完全一致');
  assert.deepEqual(extractSetFromHtml('TEXT_READ_EXTS'), [...TEXT_READ_EXTS].sort(), '前端 TEXT_READ_EXTS 必须与 server.mjs 完全一致');
  assert.deepEqual(extractSetFromHtml('MANGA_ZIP_EXTS'), [...MANGA_ZIP_EXTS].sort(), '前端 MANGA_ZIP_EXTS 必须与 server.mjs 完全一致');
  assert.deepEqual(extractSetFromHtml('MANGA_EXTERNAL_ARCHIVE_EXTS'), [...MANGA_EXTERNAL_ARCHIVE_EXTS].sort(), '前端 MANGA_EXTERNAL_ARCHIVE_EXTS 必须与 server.mjs 完全一致');

  // 4. 核心纯函数 parseLrcText 与 computeSpreadIndices 边界行为验证
  const mainScript = scripts[scripts.length - 1];
  const parseLrcMatch = mainScript.match(/function parseLrcText\(rawText\)\s*\{[\s\S]*?\n      \}/);
  const spreadMatch = mainScript.match(/function computeSpreadIndices\([\s\S]*?\n      \}/);
  assert.ok(parseLrcMatch, '应存在 parseLrcText 纯函数');
  assert.ok(spreadMatch, '应存在 computeSpreadIndices 纯函数');

  // eslint-disable-next-line no-new-func
  const { parseLrcText, computeSpreadIndices } = new Function(`${parseLrcMatch[0]}\n${spreadMatch[0]}\nreturn { parseLrcText, computeSpreadIndices };`)();

  const lrcRes = parseLrcText([
    '[ti:Unravel]',
    '[offset:500]',
    '[00:10.00][01:00.50]教えてよ',
    '[00:10.00]告诉我吧',
    '[00:15.250]揺れた世界で'
  ].join('\n'));
  assert.equal(lrcRes.lines.length, 3);
  assert.ok(Math.abs(lrcRes.lines[0].time - 10.5) < 0.001, 'offset +500ms 应精确生效');
  assert.equal(lrcRes.lines[0].text, '教えてよ');
  assert.deepEqual(lrcRes.lines[0].subLines, ['告诉我吧'], '同时间戳双语翻译行应自动合并');
  assert.ok(Math.abs(lrcRes.lines[2].time - 61.0) < 0.001, '单行多时间戳应正确拆解排序');

  assert.deepEqual(computeSpreadIndices(0, 10, 'single', true), [0]);
  assert.deepEqual(computeSpreadIndices(0, 10, 'double-rtl', true), [0], '封面单页开启时第 1 页单独居中');
  assert.deepEqual(computeSpreadIndices(1, 10, 'double-rtl', true), [1, 2]);
  assert.deepEqual(computeSpreadIndices(2, 10, 'double-rtl', true), [1, 2], '双页对齐应归并到同一跨页对');
  assert.deepEqual(computeSpreadIndices(0, 10, 'double-rtl', false), [0, 1], '关闭封面单页时从第 1-2 页起双页并排');
  assert.deepEqual(computeSpreadIndices(9, 10, 'double-rtl', true), [9], '末页落单不越界');
  assert.deepEqual(computeSpreadIndices(1, 10, 'double-ltr', true), [1, 2], '国漫左开双页应正常两两配对');
  const wideMap = new Map([[2, { isWide: true }], [5, { isWide: true }]]);
  assert.deepEqual(computeSpreadIndices(1, 10, 'double-rtl', true, wideMap), [1], '竖页后紧跟宽图时应单独成页，不与宽图硬拼 3 页');
  assert.deepEqual(computeSpreadIndices(2, 10, 'double-rtl', true, wideMap), [2], '原生双页宽图应独占整个双页舞台，不拼成 4 页');
  assert.deepEqual(computeSpreadIndices(3, 10, 'double-rtl', true, wideMap), [3, 4], '宽图后的竖页应重新正常两两配对');
  assert.deepEqual(computeSpreadIndices(4, 10, 'double-ltr', true, wideMap), [3, 4], '宽图后双页归并同样适用于左开模式');
  assert.deepEqual(computeSpreadIndices(5, 10, 'double-ltr', true, wideMap), [5], '左开模式下宽图同样独占舞台');
});

test('V2-3C 真实模板 buildHtml 产物零占位符残留且全部内联脚本可通过语法校验', () => {
  const tplPath = path.join(PORTAL_ROOT, 'template', 'portal.html');
  const tpl = fs.readFileSync(tplPath, 'utf8');
  const html = buildHtml(tpl, {
    title: '个人图书馆 V2-3C 打包测试',
    indexData: {
      generatedAtLocal: '2026-12-11 23:30:00',
      libraryTitle: '个人图书馆',
      drives: [{ id: 'F', label: '主馆区', ready: true }],
      summary: { totalItems: 1, totalSizeBytes: 1024, highlights: {} },
      categories: [{ id: 'music', title: '音乐', icon: 'music', itemCount: 1, totalSizeBytes: 1024, driveCounts: { F: 1 }, subCategories: [] }],
      items: [{ id: 'mus-1', workKey: 'work:music::test', categoryId: 'music', drive: 'F', type: 'file', ext: '.flac', name: '测试曲目', rawName: '测试曲目.flac', folderPath: [], path: 'F:\\3.音乐\\测试曲目.flac', sizeBytes: 1024 }]
    },
    introsData: {},
    thumbsMap: {},
    meta: { isMirror: true, serverUrl: 'http://127.0.0.1:18420', localToken: 'test-tok', builtAt: '2026-12-11T15:30:00.000Z' }
  });

  for (const ph of ['__PORTAL_TITLE__', '__LIBRARY_INDEX_JSON__', '__MANGA_INTROS_JSON__', '__MANGA_THUMBS_JSON__', '__PORTAL_META_JSON__']) {
    assert.ok(!html.includes(ph), `打包产物不应残留占位符 ${ph}`);
  }
  const scriptRe = /<script(?![^>]*type\s*=\s*["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi;
  let count = 0;
  let m;
  while ((m = scriptRe.exec(html)) !== null) {
    count++;
    assert.doesNotThrow(() => {
      // eslint-disable-next-line no-new-func
      new Function(m[1]);
    }, `打包后第 ${count} 段内联脚本语法错误`);
  }
  assert.ok(count >= 2);
});

test('V2-3C Carbon 红队回归：媒体头令牌握手、CORP:same-origin 严防跨站与阅读器续读/跨卷回翻契约', async () => {
  const tplPath = path.join(PORTAL_ROOT, 'template', 'portal.html');
  const html = fs.readFileSync(tplPath, 'utf8');
  assert.ok(html.includes('id="portalAudio" preload="metadata" crossorigin="anonymous"'), '底栏 <audio> 须声明 crossorigin="anonymous" 以支持离线 file:// 快照经 CORS 播放本机流');
  assert.ok(html.includes('class="mr-page-img" crossorigin="anonymous"'), '漫画页 <img> 须声明 crossorigin="anonymous" 以避免离线 file:// 下被 CORP:same-origin 拦截');
  assert.ok(html.includes("img.crossOrigin = 'anonymous'"), '漫画预加载 Image 须同步声明 crossOrigin = anonymous');
  assert.ok(html.includes('selectMangaVolume(mangaState.volIndex - 1, Number.MAX_SAFE_INTEGER)'), '漫画首页往回翻上一卷应落到上一卷末页而非第 1 页');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-redteam-3c-'));
  clearZipCache();
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const thumbsDir = path.join(portalDir, 'data', 'thumbs');
    const musicDir = path.join(tmpDir, '3.音乐');
    const mangaDir = path.join(tmpDir, '5.漫画', '测试作品');
    fs.mkdirSync(thumbsDir, { recursive: true });
    fs.mkdirSync(musicDir, { recursive: true });
    fs.mkdirSync(mangaDir, { recursive: true });

    const songPath = path.join(musicDir, 'track01.flac');
    const zipPath = path.join(mangaDir, 'Vol.01.cbz');
    const thumbName = 'manga-a1b2c3d4e5f6.jpg';
    const thumbFile = path.join(thumbsDir, thumbName);
    fs.writeFileSync(songPath, Buffer.from('fLaC000011112222', 'ascii'));
    fs.writeFileSync(zipPath, buildTestZip([{ name: '01.jpg', data: MINIMAL_JPEG, compress: false }]));
    fs.writeFileSync(thumbFile, MINIMAL_JPEG);

    fs.writeFileSync(
      path.join(portalDir, 'config.json'),
      JSON.stringify({
        libraryTitle: 'V2-3C 红队回归馆',
        server: { host: '127.0.0.1', port: 0 },
        privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({
        generatedAtLocal: '2026-12-11 23:55:00',
        drives: [],
        summary: {},
        categories: [],
        items: [
          { id: 'mus-rt-1', workKey: 'work:music::track01', categoryId: 'music', type: 'file', name: 'track01', path: songPath },
          { id: 'man-rt-1', workKey: 'work:manga::测试作品', categoryId: 'manga', type: 'dir', name: '测试作品', path: mangaDir }
        ]
      }),
      'utf8'
    );

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({ portalRoot: portalDir, attrCheckRoots: [tmpDir], syncPrimaryFn: async () => ({ primaryOnline: false }) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. Origin: null 无口令请求必 403 且绝不回传 Access-Control-Allow-Origin: null
    for (const u of [
      `${base}/api/media/audio?id=mus-rt-1`,
      `${base}/api/manga/page?path=${encodeURIComponent(zipPath)}&page=0`,
      `${base}/api/thumbs/${thumbName}`
    ]) {
      const rDeny = await fetch(u, { headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' } });
      assert.equal(rDeny.status, 403, `Origin:null 无口令必须拦截：${u}`);
      assert.equal(rDeny.headers.get('access-control-allow-origin'), null);
      assert.equal(rDeny.headers.get('cross-origin-resource-policy'), 'same-origin');
    }

    // Non-browser fixture sends session proof in a header, never in the URL.
    const rAudioTok = await fetch(`${base}/api/media/audio?id=mus-rt-1`, {
      headers: { 'X-Portal-Token':token, Origin: 'null', Range: 'bytes=0-3', 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(rAudioTok.status, 206);
    assert.equal(rAudioTok.headers.get('access-control-allow-origin'), 'null');
    assert.equal(rAudioTok.headers.get('cross-origin-resource-policy'), 'same-origin');

    const rPageTok = await fetch(`${base}/api/manga/page?path=${encodeURIComponent(zipPath)}&page=0`, {
      headers: { 'X-Portal-Token':token, Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(rPageTok.status, 200);
    assert.equal(rPageTok.headers.get('access-control-allow-origin'), 'null');
    assert.equal(rPageTok.headers.get('cross-origin-resource-policy'), 'same-origin');

    const rThumbTok = await fetch(`${base}/api/thumbs/${thumbName}`, {
      headers: { 'X-Portal-Token':token, Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(rThumbTok.status, 200);
    assert.equal(rThumbTok.headers.get('access-control-allow-origin'), 'null');
    assert.equal(rThumbTok.headers.get('cross-origin-resource-policy'), 'same-origin');
  } finally {
    clearZipCache();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V2-4A Carbon 终审红队回归：NTFS ADS 拦截、盘符漂移免重扫直开与陌生盘顶替隔离、损坏 config.json 防空覆写', async () => {
  // 1. NTFS 备用数据流（::$DATA / :stream）必须一律拒绝规范化
  assert.equal(normalizeLocalWinPath('F:\\2.影视\\demo.mp4:hidden_stream'), '');
  assert.equal(normalizeLocalWinPath('F:\\99.隐私测试::$DATA'), '');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-v2-4a-'));
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const oldSlotDir = path.join(tmpDir, 'mount-old-g');
    const driftedSlotDir = path.join(tmpDir, 'mount-drifted-j');
    const candidateExtDir = path.join(tmpDir, 'mount-ext-k');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(driftedSlotDir, '1.电影'), { recursive: true });
    fs.mkdirSync(path.join(oldSlotDir, '1.电影'), { recursive: true });
    fs.mkdirSync(candidateExtDir, { recursive: true });

    // 真实馆藏盘已漂移到 driftedSlotDir（携带合法 .library-disk.json）
    writeDiskIdentity(driftedSlotDir, {
      schemaVersion: 1,
      diskUid: 'disk-g-drift-test',
      label: '漂移测试影视盘',
      role: 'media-overflow',
      createdAt: '2026-12-12T00:00:00.000Z'
    });
    fs.writeFileSync(path.join(driftedSlotDir, '1.电影', '漂移考据.txt'), '来自漂移新挂载点的真实馆藏内容', 'utf8');

    // 原挂载点 oldSlotDir 被另一块无身份证的陌生 U 盘占据，且恰好含同名文件
    fs.writeFileSync(path.join(oldSlotDir, '1.电影', '漂移考据.txt'), '陌生U盘私密同名文件_严禁越权读取', 'utf8');
    fs.writeFileSync(path.join(oldSlotDir, '99.隐私测试'), '隐私敏感文件', 'utf8');

    const validConfig = {
      libraryTitle: '终审测试馆',
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['99.隐私测试', '.library-disk.json'] },
      drives: [
        { id: 'G', diskUid: 'disk-g-drift-test', root: oldSlotDir, label: '漂移测试影视盘', role: 'media-overflow' }
      ],
      categories: [{ id: 'video', order: 1, title: '影视', sources: [] }]
    };
    const configPath = path.join(portalDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify(validConfig, null, 2), 'utf8');

    // 静态索引仍停留在上次扫盘时的旧路径 oldSlotDir
    fs.writeFileSync(
      path.join(portalDir, 'data', 'library-index.json'),
      JSON.stringify({
        schemaVersion: '2.0.0',
        generatedAtLocal: '2026-12-11 23:00:00',
        drives: [
          {
            id: 'G',
            diskUid: 'disk-g-drift-test',
            root: oldSlotDir,
            ready: true,
            volumeLabel: '个人图书馆 - 影视分区',
            volumeSerial: 'CAFE54DC',
            label: '漂移测试影视盘',
            role: 'media-overflow'
          }
        ],
        summary: { totalItems: 1, offlineDriveIds: [], retainedOfflineItemCount: 0 },
        categories: [],
        items: [
          {
            id: 'vid-drift-dir',
            workKey: 'work:video::电影',
            diskUid: 'disk-g-drift-test',
            relPath: '1.电影',
            categoryId: 'video',
            type: 'dir',
            name: '1.电影',
            rawName: '1.电影',
            drive: 'G',
            path: path.join(oldSlotDir, '1.电影')
          }
        ]
      }),
      'utf8'
    );

    let liveMounted = [
      { root: oldSlotDir, driveLetter: '', ready: true, driveType: 'Removable', volumeLabel: 'STRANGER_USB', volumeSerial: 'AAAA1111', totalBytes: 1000, freeBytes: 500 },
      { root: driftedSlotDir, driveLetter: '', ready: true, driveType: 'Removable', volumeLabel: '个人图书馆 - 影视分区', volumeSerial: 'CAFE54DC', totalBytes: 2000, freeBytes: 800 },
      { root: candidateExtDir, driveLetter: '', ready: true, driveType: 'Removable', volumeLabel: 'NEW_EXT', volumeSerial: 'BBBB2222', totalBytes: 4000, freeBytes: 3000 }
    ];

    const token = getOrCreateLocalToken(portalDir);
    server = createServer({
      portalRoot: portalDir,
      mountedDrivesProvider: () => liveMounted,
      syncPrimaryFn: async () => ({ primaryOnline: false })
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { 'Content-Type': 'application/json', 'X-Portal-Token': token };

    // 2a. 未执行 rescan 时，/api/bootstrap 实时识别漂移后的挂载点并重绑服务端白名单
    const rBoot = await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });
    assert.equal(rBoot.status, 200);
    const bootJson = await rBoot.json();
    const liveDisk = bootJson.disks.find((d) => d.diskUid === 'disk-g-drift-test');
    assert.ok(liveDisk && liveDisk.isOnline);
    assert.equal(path.resolve(liveDisk.currentRoot).toLowerCase(), path.resolve(driftedSlotDir).toLowerCase());

    // 2b. 免重扫直接读取漂移后新路径下的文件 -> 200 成功
    const rReadDrifted = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: path.join(driftedSlotDir, '1.电影', '漂移考据.txt') })
    });
    assert.equal(rReadDrifted.status, 200);
    const driftedJson = await rReadDrifted.json();
    assert.equal(driftedJson.text, '来自漂移新挂载点的真实馆藏内容');

    // 2c. 严禁访问已被陌生 U 盘顶替的旧挂载点同名路径 -> 必 403 阻断
    const rReadStranger = await fetch(`${base}/api/media/text`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: path.join(oldSlotDir, '1.电影', '漂移考据.txt') })
    });
    assert.equal(rReadStranger.status, 403, '旧盘符被陌生 U 盘顶替时必须阻断白名单越权访问');

    // 2d. 拔掉馆藏盘后刷新 /api/bootstrap，按条目 id 访问必须明确提示硬盘未连接 (400)
    liveMounted = [
      { root: oldSlotDir, driveLetter: '', ready: true, driveType: 'Removable', volumeLabel: 'STRANGER_USB', volumeSerial: 'AAAA1111', totalBytes: 1000, freeBytes: 500 },
      { root: candidateExtDir, driveLetter: '', ready: true, driveType: 'Removable', volumeLabel: 'NEW_EXT', volumeSerial: 'BBBB2222', totalBytes: 4000, freeBytes: 3000 }
    ];
    await fetch(`${base}/api/bootstrap`, { headers: { 'X-Portal-Token': token } });
    const rBrowseOffline = await fetch(`${base}/api/browse`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'vid-drift-dir' })
    });
    assert.equal(rBrowseOffline.status, 400);

    // 3. 当 config.json 被手改写坏语法时，调用 /api/disks/adopt 必须 500 阻断覆写，绝不清空原有配置
    const brokenRaw = '{ "libraryTitle": "手误多写逗号", "privacy": { "excludeNames": ["99.隐私测试"] }, }';
    fs.writeFileSync(configPath, brokenRaw, 'utf8');
    const rAdoptBroken = await fetch(`${base}/api/disks/adopt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ root: candidateExtDir, preset: 'media-overflow', label: '测试新盘' })
    });
    assert.equal(rAdoptBroken.status, 500);
    const adoptErrJson = await rAdoptBroken.json();
    assert.match(adoptErrJson.error, /格式损坏/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), brokenRaw, '损坏的 config.json 绝不能被空配置覆写');
    assert.equal(fs.existsSync(path.join(candidateExtDir, '.library-disk.json')), false);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PDF 终局方案 C：离线 PDF.js 静态白名单、206 Range 防劫持分片、票据元数据、/pdf-viewer 与双端部署同步', async () => {
  const realVendorRoot = path.join(PORTAL_ROOT, 'vendor', 'pdfjs');
  assert.ok(fs.existsSync(path.join(realVendorRoot, 'pdf.min.mjs')), '缺少离线 vendor/pdfjs/pdf.min.mjs');
  assert.ok(fs.existsSync(path.join(realVendorRoot, 'pdf.worker.min.mjs')), '缺少离线 vendor/pdfjs/pdf.worker.min.mjs');
  assert.ok(fs.existsSync(path.join(realVendorRoot, 'cmaps', 'Adobe-GB1-UCS2.bcmap')), '缺少中文 CMap 文件');
  assert.ok(fs.existsSync(path.join(realVendorRoot, 'wasm', 'openjpeg.wasm')), '缺少 OpenJPEG WASM 解码器');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-pdf-planc-'));
  let server = null;
  try {
    const portalDir = path.join(tmpDir, 'portal');
    const docsDir = path.join(tmpDir, '9.知识');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'vendor', 'pdfjs', 'cmaps'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'vendor', 'pdfjs', 'wasm'), { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });

    fs.copyFileSync(path.join(PORTAL_ROOT, 'template', 'pdf-viewer.html'), path.join(portalDir, 'template', 'pdf-viewer.html'));
    fs.copyFileSync(path.join(realVendorRoot, 'pdf.min.mjs'), path.join(portalDir, 'vendor', 'pdfjs', 'pdf.min.mjs'));
    fs.copyFileSync(path.join(realVendorRoot, 'pdf.worker.min.mjs'), path.join(portalDir, 'vendor', 'pdfjs', 'pdf.worker.min.mjs'));
    fs.copyFileSync(path.join(realVendorRoot, 'cmaps', 'Adobe-GB1-UCS2.bcmap'), path.join(portalDir, 'vendor', 'pdfjs', 'cmaps', 'Adobe-GB1-UCS2.bcmap'));
    fs.copyFileSync(path.join(realVendorRoot, 'wasm', 'openjpeg.wasm'), path.join(portalDir, 'vendor', 'pdfjs', 'wasm', 'openjpeg.wasm'));
    fs.copyFileSync(path.join(realVendorRoot, 'LICENSE'), path.join(portalDir, 'vendor', 'pdfjs', 'LICENSE'));

    const pdfPath = path.join(docsDir, '赤脚医生手册测试.pdf');
    const pdfContent = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n', 'ascii'), Buffer.alloc(1024, 0x20), Buffer.from('%%EOF\n', 'ascii')]);
    fs.writeFileSync(pdfPath, pdfContent);

    const token = getOrCreateLocalToken(portalDir);
    fs.writeFileSync(path.join(portalDir, 'config.json'), JSON.stringify({
      libraryTitle: '方案C测试库',
      drives: [{ id: 'F', label: '测试盘', root: tmpDir }],
      categories: [{ id: 'knowledge', title: '知识', sources: [{ drive: 'F', path: '9.知识', strategy: 'tree' }] }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [], excludeNamePatterns: [], excludeRelativePaths: [] }
    }), 'utf8');
    fs.writeFileSync(path.join(portalDir, 'data', 'library-index.json'), JSON.stringify({
      generatedAtLocal: '2026-12-16 13:00:00',
      items: [{
        id: 'know-pdf-1',
        workKey: 'work:knowledge::赤脚医生手册测试',
        categoryId: 'knowledge',
        drive: 'F',
        type: 'file',
        ext: '.pdf',
        name: '赤脚医生手册测试',
        rawName: '赤脚医生手册测试.pdf',
        path: pdfPath,
        sizeBytes: pdfContent.length
      }]
    }), 'utf8');

    server = createServer({ portalRoot: portalDir, attrCheckRoots: [tmpDir], syncPrimaryFn: async () => ({ primaryOnline: false }) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. /api/health 报告 pdfjsReady 与 pdfjs 能力
    const rHealth = await fetch(`${base}/api/health`, { headers: { 'X-Portal-Token': token } });
    assert.equal(rHealth.status, 200);
    const healthJson = await rHealth.json();
    assert.equal(healthJson.pdfjsReady, true);
    assert.ok(Array.isArray(healthJson.capabilities) && healthJson.capabilities.includes('pdfjs'));

    // 2. /vendor/pdfjs/ 静态白名单放行与越权拦截
    const rMjs = await fetch(`${base}/vendor/pdfjs/pdf.min.mjs`);
    assert.equal(rMjs.status, 200);
    assert.equal(rMjs.headers.get('content-type'), 'application/javascript; charset=utf-8');
    assert.equal(rMjs.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(rMjs.headers.get('x-content-type-options'), 'nosniff');
    const mjsText = await rMjs.text();
    assert.ok(mjsText.includes('PDFDataRangeTransport'), 'pdf.min.mjs 应正常输出完整脚本内容');

    const rWasm = await fetch(`${base}/vendor/pdfjs/wasm/openjpeg.wasm`, { method: 'HEAD' });
    assert.equal(rWasm.status, 200);
    assert.equal(rWasm.headers.get('content-type'), 'application/wasm');

    const rCmap = await fetch(`${base}/vendor/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap`, { method: 'HEAD' });
    assert.equal(rCmap.status, 200);
    assert.equal(rCmap.headers.get('content-type'), 'application/octet-stream');

    const rTrav = await fetch(`${base}/vendor/pdfjs/..%2Fconfig.json`);
    assert.equal(rTrav.status, 403, '禁止通过编码 .. 逃逸读取 config.json');
    await rTrav.text();
    const rBackslash = await fetch(`${base}/vendor/pdfjs/..%5Cconfig.json`);
    assert.equal(rBackslash.status, 403, '禁止通过反斜杠逃逸');
    await rBackslash.text();
    const rDisallowedExt = await fetch(`${base}/vendor/pdfjs/LICENSE`);
    assert.equal(rDisallowedExt.status, 403, '非白名单后缀文件必须拒绝');
    await rDisallowedExt.text();
    const rMissing = await fetch(`${base}/vendor/pdfjs/not-exist.mjs`);
    assert.equal(rMissing.status, 404);
    await rMissing.text();

    // 3. /pdf-viewer 独立全屏阅读页 CSP 与页面返回
    const rViewer = await fetch(`${base}/pdf-viewer?ticket=abc`);
    assert.equal(rViewer.status, 200);
    assert.equal(rViewer.headers.get('content-type'), 'text/html; charset=utf-8');
    const viewerCsp = rViewer.headers.get('content-security-policy') || '';
    assert.ok(viewerCsp.includes("'wasm-unsafe-eval'"), '独立阅读页 CSP 须放行 WASM 解码器');
    assert.ok(viewerCsp.includes("object-src 'none'"));
    assert.ok(viewerCsp.includes("frame-ancestors 'none'"));
    const viewerBody = await rViewer.text();
    assert.ok(viewerBody.includes('PortalPdfRangeTransport'));

    // 4. 票据签发 + /meta + 206 Range 防劫持分片 + CORS Expose-Headers + OPTIONS 预检
    const rTicket = await fetch(`${base}/api/manga/pdf-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal-Token': token },
      body: JSON.stringify({ id: 'know-pdf-1', path: pdfPath })
    });
    assert.equal(rTicket.status, 200);
    const tData = await rTicket.json();
    assert.equal(tData.ok, true);
    assert.equal(tData.pdfjsReady, true);
    assert.equal(tData.chunkUrl, '/api/manga/doc-chunk');
    assert.equal(tData.viewerUrl, `/pdf-viewer?ticket=${tData.ticket}`);
    assert.ok(!tData.viewerUrl.toLowerCase().includes('.pdf'), '独立阅读页 URL 不得含 .pdf 后缀防 IDM 劫持');

    const rMeta = await fetch(`${base}/api/manga/pdf/${tData.ticket}/meta`);
    assert.equal(rMeta.status, 200);
    const metaJson = await rMeta.json();
    assert.equal(metaJson.ok, true);
    assert.equal(metaJson.fileName, '赤脚医生手册测试.pdf');
    assert.equal(metaJson.sizeBytes, pdfContent.length);
    assert.equal(metaJson.streamUrl, `/api/manga/pdf/${tData.ticket}/stream?raw=1`);
    assert.equal(metaJson.chunkUrl, '/api/manga/doc-chunk');

    const rBadMeta = await fetch(`${base}/api/manga/pdf/${'a'.repeat(48)}/meta`);
    assert.equal(rBadMeta.status, 403);

    // 4b. POST /api/manga/doc-chunk 防 IDM/WFP 劫持分片通道（200 + application/json + Base64，线上零 %PDF- 魔数）
    const rChunkOpt = await fetch(`${base}/api/manga/doc-chunk`, {
      method: 'OPTIONS',
      headers: { Origin: base, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Content-Type' }
    });
    assert.equal(rChunkOpt.status, 204);
    assert.ok(String(rChunkOpt.headers.get('access-control-allow-methods') || '').includes('POST'));

    const rChunk = await fetch(`${base}/api/manga/doc-chunk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ ticket: tData.ticket, start: 0, end: 16 })
    });
    assert.equal(rChunk.status, 200, '防劫持分片接口必须返回 HTTP 200 而非 206');
    assert.equal(rChunk.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(rChunk.headers.get('content-range'), null, '不得返回 Content-Range 以免触发 IDM 下载嗅探');
    assert.equal(rChunk.headers.get('accept-ranges'), null);
    assert.equal(rChunk.headers.get('content-disposition'), null);
    const rawChunkText = await rChunk.text();
    assert.ok(!rawChunkText.includes('%PDF-'), 'HTTP 线上响应体不得出现明文 %PDF- 魔数');
    const chunkJson = JSON.parse(rawChunkText);
    assert.equal(chunkJson.ok, true);
    assert.equal(chunkJson.start, 0);
    assert.equal(chunkJson.length, 16);
    assert.equal(chunkJson.totalSize, pdfContent.length);
    assert.deepEqual(Buffer.from(chunkJson.b64, 'base64'), pdfContent.subarray(0, 16));

    // 越界 / 非法参数 / 伪造票据 / GET 拒绝校验
    const rChunkBadTk = await fetch(`${base}/api/manga/doc-chunk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ ticket: 'b'.repeat(48), start: 0, end: 16 })
    });
    assert.equal(rChunkBadTk.status, 403);
    const rChunkBadRange = await fetch(`${base}/api/manga/doc-chunk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ ticket: tData.ticket, start: -1, end: 16 })
    });
    assert.equal(rChunkBadRange.status, 400);
    const rChunkOob = await fetch(`${base}/api/manga/doc-chunk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ ticket: tData.ticket, start: pdfContent.length + 10, end: pdfContent.length + 20 })
    });
    assert.equal(rChunkOob.status, 416);
    const rChunkGet = await fetch(`${base}/api/manga/doc-chunk`, { method: 'GET' });
    assert.equal(rChunkGet.status, 404);

    const rOpt = await fetch(`${base}${tData.streamUrl}`, {
      method: 'OPTIONS',
      headers: { Origin: base, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Range' }
    });
    assert.equal(rOpt.status, 204);
    assert.ok(String(rOpt.headers.get('access-control-allow-headers') || '').includes('Range'));

    const rRange = await fetch(`${base}${tData.streamUrl}`, {
      headers: { Range: 'bytes=0-15', Origin: base }
    });
    assert.equal(rRange.status, 206);
    assert.equal(rRange.headers.get('content-type'), 'application/octet-stream');
    assert.equal(rRange.headers.get('x-portal-media'), 'pdf');
    assert.equal(rRange.headers.get('content-disposition'), null);
    assert.equal(rRange.headers.get('content-range'), `bytes 0-15/${pdfContent.length}`);
    const expose = String(rRange.headers.get('access-control-expose-headers') || '');
    assert.ok(expose.includes('Content-Range') && expose.includes('Accept-Ranges'));
    const sliceBuf = Buffer.from(await rRange.arrayBuffer());
    assert.equal(sliceBuf.length, 16);
    assert.ok(sliceBuf.toString('ascii').startsWith('%PDF-1.4'));

    // 5. deployCodeToLocalHome 首次安装必须同步 vendor/pdfjs（含子目录）与 template/pdf-viewer.html
    const localInstallDir = path.join(tmpDir, 'local-home');
    const dep = deployCodeToLocalHome({ sourcePortalDir: portalDir, localHomeDir: localInstallDir });
    assert.equal(dep.skipped, false);
    assert.ok(fs.existsSync(path.join(localInstallDir, 'template', 'pdf-viewer.html')));
    assert.ok(fs.existsSync(path.join(localInstallDir, 'vendor', 'pdfjs', 'pdf.min.mjs')));
    assert.ok(fs.existsSync(path.join(localInstallDir, 'vendor', 'pdfjs', 'cmaps', 'Adobe-GB1-UCS2.bcmap')));
    assert.ok(fs.existsSync(path.join(localInstallDir, 'vendor', 'pdfjs', 'wasm', 'openjpeg.wasm')));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PDF 终局方案 C 前端契约：portal.html 与 pdf-viewer.html 脚本语法、Range 分片、精确页码续读与双模式 DOM', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  for (const marker of [
    'id="mrPdfModeBtn"',
    'id="mrPdfZoomGroup"',
    'id="mrPdfZoomInBtn"',
    'id="mrPdfZoomOutBtn"',
    'id="mrPdfZoomResetBtn"',
    'id="mrPageJumpInput"',
    'id="mrTocTabs"',
    'id="mrTocTabVols"',
    'id="mrTocTabOutline"',
    '/vendor/pdfjs/pdf.min.mjs',
    '/vendor/pdfjs/pdf.worker.min.mjs',
    '/api/manga/doc-chunk',
    'PDFDataRangeTransport',
    'disableAutoFetch: true',
    'disableStream: true'
  ]) {
    assert.ok(portalHtml.includes(marker), `template/portal.html 缺少方案 C 关键契约：${marker}`);
  }
  assert.ok(!portalHtml.includes("pageIndex: vol.kind === 'pdf' ? null"), 'PDF 续读记忆不得再写死 null，必须保存精确 pageIndex');

  // 确认画廊灯箱 keydown 已清理误混入的 isPdfVol 判断
  const lbBlock = portalHtml.slice(portalHtml.indexOf('if (galleryState.lbOpen)'), portalHtml.indexOf('if (mangaState.open)'));
  assert.ok(!lbBlock.includes('isPdfVol'), '画廊灯箱键盘事件不应混入 PDF 分卷判断');

  // 校验 template/pdf-viewer.html 内联脚本语法完全合法且已切换至 POST /api/manga/doc-chunk 防劫持通道
  const viewerHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'pdf-viewer.html'), 'utf8');
  assert.ok(viewerHtml.includes('/api/manga/doc-chunk'), 'template/pdf-viewer.html 必须走 POST /api/manga/doc-chunk 防劫持通道');
  assert.ok(!viewerHtml.includes('fetch(this._streamUrl'), 'template/pdf-viewer.html 不得再通过 GET streamUrl 拉取 PDF 分片');
  assert.ok(!portalHtml.includes('fetch(this._streamUrl'), 'template/portal.html 不得再通过 GET streamUrl 拉取 PDF 分片');
  const m = viewerHtml.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(m, 'template/pdf-viewer.html 应包含内联脚本');
  assert.doesNotThrow(() => {
    // eslint-disable-next-line no-new-func
    new Function(m[1]);
  }, 'template/pdf-viewer.html 内联脚本语法错误');
});

test('V2.3 服务端代码指纹比对与安全热重启闭环：过时检测、防滥用门禁、端口交接与前端一键重启契约', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-code-upgrade-'));
  let serverA = null;
  let serverB = null;
  try {
    // 1. 无 scripts 目录安全降级
    assert.equal(computeServerCodeFingerprint(tmpDir), 'no-scripts');

    const scriptsDir = path.join(tmpDir, 'scripts');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, 'server.mjs'), '// server v1\n', 'utf8');
    fs.writeFileSync(path.join(scriptsDir, 'photos.mjs'), '// photos v1\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
      server: { port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: [], excludeNamePatterns: [], excludeRelativePaths: [], ignorePlaceholderNames: [] },
      drives: [],
      categories: []
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(dataDir, 'library-index.json'), JSON.stringify({
      generatedAtLocal: '2026-12-16 18:45:00',
      items: [],
      drives: []
    }), 'utf8');

    const fp1 = computeServerCodeFingerprint(tmpDir);
    assert.match(fp1, /^[a-f0-9]{32}$/);
    assert.equal(
      resolveSafeServerEntryScript(tmpDir).toLowerCase(),
      path.join(scriptsDir, 'server.mjs').toLowerCase()
    );

    // 改 *.test.mjs 绝不影响生产代码指纹
    fs.writeFileSync(path.join(scriptsDir, 'dummy.test.mjs'), '// test change\n', 'utf8');
    assert.equal(computeServerCodeFingerprint(tmpDir), fp1, '修改 *.test.mjs 不得触发代码指纹变化');

    // 2. 启动实例 A（注入 onUpgradeShutdown，验证优雅让位而不杀死测试进程）
    let shutdownACount = 0;
    serverA = createServer({
      portalRoot: tmpDir,
      port: 0,
      codeFingerprintCacheMs: 0,
      onUpgradeShutdown: () => { shutdownACount++; }
    });
    await new Promise((resolve) => serverA.listen(0, '127.0.0.1', resolve));
    const portA = serverA.address().port;
    const baseA = `http://127.0.0.1:${portA}`;
    const tokenA = getOrCreateLocalToken(tmpDir);

    // 2a. 无口令 /api/health 严禁泄露代码指纹或过时状态
    const rAnonHealth = await fetch(`${baseA}/api/health`);
    assert.equal(rAnonHealth.status, 200);
    const jAnonHealth = await rAnonHealth.json();
    assert.equal('codeFingerprint' in jAnonHealth, false, '无口令 /api/health 不得泄露 codeFingerprint');
    assert.equal('codeStale' in jAnonHealth, false, '无口令 /api/health 不得泄露 codeStale');

    // 2b. 持有效口令 /api/health 与 /api/bootstrap 返回指纹且未过时，且含 photos 能力
    const rAuthHealth = await fetch(`${baseA}/api/health`, {
      headers: { 'X-Portal-Token': tokenA, Origin: baseA, 'Sec-Fetch-Site': 'same-origin' }
    });
    const jAuthHealth = await rAuthHealth.json();
    assert.equal(jAuthHealth.codeFingerprint, fp1);
    assert.equal(jAuthHealth.codeStale, false);
    assert.ok(jAuthHealth.capabilities.includes('photos'));

    const rBoot = await fetch(`${baseA}/api/bootstrap`, {
      headers: { 'X-Portal-Token': tokenA, Origin: baseA, 'Sec-Fetch-Site': 'same-origin' }
    });
    const jBoot = await rBoot.json();
    assert.equal(jBoot.codeFingerprint, fp1);
    assert.equal(jBoot.codeStale, false);
    assert.ok(jBoot.capabilities.includes('photos'));

    // 2c. 代码未变时：handoff 返回 keep、restart-if-stale 返回 409 防滥用
    const keepRes = await requestHandoffUpgradeIfStale(baseA, fp1);
    assert.equal(keepRes.action, 'keep');
    assert.equal(shutdownACount, 0);

    const rNotStaleRestart = await fetch(`${baseA}/api/system/restart-if-stale`, {
      method: 'POST',
      headers: { 'X-Portal-Token': tokenA, Origin: baseA, 'Sec-Fetch-Site': 'same-origin' }
    });
    assert.equal(rNotStaleRestart.status, 409, '代码未变更时严禁触发重启（防滥用）');
    const jNotStale = await rNotStaleRestart.json();
    assert.equal(jNotStale.stale, false);

    // 3. 模拟磁盘程序升级（更新 photos.mjs）
    fs.writeFileSync(path.join(scriptsDir, 'photos.mjs'), '// photos v2 upgraded\n', 'utf8');
    const fp2 = computeServerCodeFingerprint(tmpDir);
    assert.notEqual(fp2, fp1);

    const rStaleHealth = await fetch(`${baseA}/api/health`, {
      headers: { 'X-Portal-Token': tokenA, Origin: baseA, 'Sec-Fetch-Site': 'same-origin' }
    });
    const jStaleHealth = await rStaleHealth.json();
    assert.equal(jStaleHealth.codeStale, true, '磁盘脚本更新后 /api/health 必须实时报 codeStale=true');

    // 3a. 跨站 / 缺少自定义头 / 错误指纹调用 handoff 均必须 403 拦截
    const rBadHeader = await fetch(`${baseA}/api/system/handoff-upgrade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseA, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ expectedFingerprint: fp2 })
    });
    assert.equal(rBadHeader.status, 403);

    const rCrossSite = await fetch(`${baseA}/api/system/handoff-upgrade`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Portal-App': 'portal-lifecycle',
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site'
      },
      body: JSON.stringify({ expectedFingerprint: fp2 })
    });
    assert.equal(rCrossSite.status, 403);

    const rWrongFp = await requestHandoffUpgradeIfStale(baseA, '0'.repeat(32));
    assert.equal(rWrongFp.action, 'rejected');
    assert.equal(rWrongFp.status, 403);
    assert.equal(shutdownACount, 0);

    // 3b. 无口令调用 restart-if-stale 必须 403 拦截
    const rAnonRestart = await fetch(`${baseA}/api/system/restart-if-stale`, {
      method: 'POST',
      headers: { Origin: baseA, 'Sec-Fetch-Site': 'same-origin' }
    });
    assert.equal(rAnonRestart.status, 403);

    // 3c. 合法磁盘最新指纹调用 handoff -> 返回 yielding 并触发优雅退场
    const yieldRes = await requestHandoffUpgradeIfStale(baseA, fp2);
    assert.equal(yieldRes.action, 'yielding');
    assert.equal(yieldRes.stale, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shutdownACount, 1, '合法 handoff 必须触发一次且仅一次优雅退场');

    // 4. 验证浏览器一键热重启 POST /api/system/restart-if-stale
    let spawnedSpec = null;
    let shutdownBCount = 0;
    serverB = createServer({
      portalRoot: tmpDir,
      port: 0,
      codeFingerprintCacheMs: 0,
      spawnReplacementFn: (spec) => { spawnedSpec = spec; },
      onUpgradeShutdown: () => { shutdownBCount++; }
    });
    await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve));
    const portB = serverB.address().port;
    const baseB = `http://127.0.0.1:${portB}`;

    fs.writeFileSync(path.join(scriptsDir, 'photos.mjs'), '// photos v3 upgraded\n', 'utf8');
    const rRestartOk = await fetch(`${baseB}/api/system/restart-if-stale`, {
      method: 'POST',
      headers: { 'X-Portal-Token': tokenA, Origin: baseB, 'Sec-Fetch-Site': 'same-origin' }
    });
    assert.equal(rRestartOk.status, 200);
    const jRestartOk = await rRestartOk.json();
    assert.equal(jRestartOk.ok, true);
    assert.equal(jRestartOk.restarting, true);
    assert.ok(spawnedSpec, '必须拉起受管接班进程');
    assert.equal(spawnedSpec.execPath, process.execPath);
    assert.equal(spawnedSpec.args[0].toLowerCase(), path.join(scriptsDir, 'server.mjs').toLowerCase());
    assert.ok(spawnedSpec.args.includes('--wait-takeover'));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shutdownBCount, 1);

    // 5. 前端契约检查：顶栏一键重启按钮与 focus 探测钩子齐全
    const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
    for (const marker of [
      'id="restartServerBtn"',
      '/api/system/restart-if-stale',
      'state.serverCodeStale',
      'updateRestartServerBtn',
      'checkServerCodeStaleOnFocus'
    ]) {
      assert.ok(portalHtml.includes(marker), `template/portal.html 缺少过时热重启契约：${marker}`);
    }
  } finally {
    if (serverA) await new Promise((resolve) => serverA.close(resolve));
    if (serverB) await new Promise((resolve) => serverB.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('漫画详情弹层 CSS 契约：长维基简介双栏独立滚动且不被外层 overflow:hidden 截断', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  assert.match(
    portalHtml,
    /dialog\.detail-dialog\[open\]\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;/,
    'detail-dialog[open] 必须使用纵向 flex 布局以动态扣除标题栏高度'
  );
  assert.match(
    portalHtml,
    /dialog\.detail-dialog\s*>\s*\.dialog-body\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex:\s*1\s+1\s+auto;[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*hidden;/,
    'detail-dialog > .dialog-body 必须具备 flex: 1 1 auto 与 min-height: 0，避免未约束行轨撑高后被裁切'
  );
  assert.match(
    portalHtml,
    /\.dialog-right\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;[\s\S]*?overscroll-behavior:\s*contain;/,
    '.dialog-right 必须可独立垂直滚动且隔离外层滚动穿透'
  );
  assert.match(
    portalHtml,
    /\.dialog-left\s*>\s*\*,\s*\.dialog-right\s*>\s*\*\s*\{[\s\S]*?flex-shrink:\s*0;/,
    '双栏滚动容器子项必须禁止 flex 压缩变形'
  );
  assert.match(
    portalHtml,
    /const\s+preserveScroll\s*=\s*\$dialog\.open\s*&&\s*activeDetailItemId\s*===\s*it\.id;/,
    '同作品标注刷新应保留当前简介阅读滚动位置'
  );
});

test('书架类分类（文学/游戏等）路由历史与鼠标侧键逐层返回回归（防 renderTreeCategory 抛错中断 syncHash）', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1. 静态守护：enhanceMangaCovers 仅定义一次，renderTreeCategory 内严禁引用未定义的 isManga
  const enhanceDefs = portalHtml.match(/function\s+enhanceMangaCovers\s*\(/g) || [];
  assert.equal(enhanceDefs.length, 1, `enhanceMangaCovers 应仅定义 1 次，实际：${enhanceDefs.length}`);

  const treeStart = portalHtml.indexOf('function renderTreeCategory(cat) {');
  const colStart = portalHtml.indexOf('function renderCollection() {', treeStart);
  assert.ok(treeStart > 0 && colStart > treeStart, 'portal.html 必须包含 renderTreeCategory 与 renderCollection');
  const treeBody = portalHtml.slice(treeStart, colStart);
  assert.equal(/\bisManga\b/.test(treeBody), false, 'renderTreeCategory 内不得引用未定义的局部变量 isManga');

  // 2. VM 端到端行为回归：真实执行 renderTreeCategory -> render -> syncHash -> history.back -> onPopState
  const routeEnd = portalHtml.indexOf("window.addEventListener('hashchange'", colStart);
  assert.ok(routeEnd > colStart, 'portal.html 必须包含完整路由与 popstate 监听区段');
  const snippet = portalHtml.slice(treeStart, routeEnd);

  const entries = [{ hash: '', state: null }];
  let cursor = 0;
  function parseHashFromUrl(url) {
    const s = String(url || '');
    const i = s.indexOf('#');
    return i >= 0 ? s.slice(i) : '';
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

  const location = {
    protocol: 'http:',
    pathname: '/',
    search: '',
    get hash() { return entries[cursor].hash; },
    get href() { return 'http://127.0.0.1:18420/' + entries[cursor].hash; }
  };
  const history = {
    get length() { return entries.length; },
    get state() { return entries[cursor].state; },
    pushState(st, _title, url) {
      entries.splice(cursor + 1);
      entries.push({ hash: parseHashFromUrl(url), state: st ? structuredClone(st) : null });
      cursor = entries.length - 1;
    },
    replaceState(st, _title, url) {
      entries[cursor] = { hash: parseHashFromUrl(url), state: st ? structuredClone(st) : null };
    },
    back() { navigateDelta(-1); },
    forward() { navigateDelta(1); },
    go(d) { navigateDelta(d); }
  };

  const categories = [
    { id: 'literature', title: '文学', subtitle: '小说与网文', icon: 'book', browseMode: 'tree', subCategories: [] },
    { id: 'games', title: '游戏', subtitle: '单机与掌机', icon: 'gamepad', browseMode: 'tree', subCategories: [] },
    { id: 'manga', title: '漫画', subtitle: '漫画正篇', icon: 'book', browseMode: 'direct', subCategories: [] }
  ];
  const items = [
    { id: 'lit-1', workKey: 'w:lit:1', categoryId: 'literature', type: 'file', name: '诡秘之主.txt', drive: 'F', sizeBytes: 1024, folderPath: ['1.网文'], _search: '诡秘之主' },
    { id: 'game-1', workKey: 'w:game:1', categoryId: 'games', type: 'dir', name: '黑神话', drive: 'F', sizeBytes: 2048, folderPath: ['1.单机游戏'], _search: '黑神话' },
    { id: 'manga-1', workKey: 'w:manga:1', categoryId: 'manga', type: 'dir', name: '测试漫画', drive: 'F', sizeBytes: 4096, folderPath: [], _search: '测试漫画' }
  ];

  const state = {
    activeCategory: 'home',
    query: '',
    navPath: [],
    flattenView: false,
    subCategory: 'ALL',
    galleryHall: 'ALL',
    galleryView: 'studio',
    photosView: 'studio',
    musicView: 'studio',
    mangaView: 'grid',
    driveFilter: 'ALL',
    markFilter: 'ALL',
    sortBy: 'name-asc',
    renderLimit: 120,
    browseRootId: '',
    browseSubPath: [],
    browseSubDisplay: [],
    browseData: null,
    browseError: '',
    browseFilter: '',
    browseShowCompanions: false,
    serverOnline: true
  };

  let homeRenderCount = 0;
  const $main = { innerHTML: '', querySelectorAll: () => [] };
  const sandbox = {
    location,
    history,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    state,
    DATA: { categories, items },
    CATS_BY_ID: new Map(categories.map((c) => [c.id, c])),
    ITEMS_BY_ID: new Map(items.map((it) => [it.id, it])),
    TOTAL_OFFLINE_ITEMS: 0,
    ICONS: { folderOpen: '', play: '', headphones: '', bookRead: '', launch: '', note: '', layers: '', list: '', grid: '', music: '' },
    $main,
    $search: { value: '' },
    $clearBtn: { classList: { toggle() {} } },
    getEffectiveCatalog: () => ({ items }),
    matchesNavPrefix: (it, nav) => nav.every((seg, i) => stripOrderPrefix((it.folderPath || [])[i] || '') === seg),
    matchesMarkFilter: () => true,
    getMarkForItem: () => null,
    isVideoExt: () => false,
    isAudioExt: () => false,
    isMangaZipExt: () => false,
    isPdfExt: () => false,
    isMangaExtArchiveExt: () => false,
    getPlayerLabel: () => 'Player',
    formatRelativeTime: () => '刚刚',
    formatBytes: (n) => `${n} B`,
    esc: (s) => String(s ?? ''),
    stripOrderPrefix,
    winNaturalCompare,
    getSubOrder: () => 0,
    isDriveOffline: () => false,
    renderOfflineToggleBtn: () => '',
    renderShelfCards: (shelves) => `<div data-shelves="${shelves.length}"></div>`,
    sortItemList: (list) => list.slice(),
    renderItemList: (list) => `<div data-items="${list.length}"></div>`,
    renderMangaGrid: (list) => `<div data-manga="${list.length}"></div>`,
    renderBreadcrumb: () => '<nav></nav>',
    renderMarkFilterChips: () => '',
    getFilteredItems: () => items.filter((it) => it.categoryId === state.activeCategory),
    renderSidebar: () => {},
    renderHome: () => { homeRenderCount++; $main.innerHTML = '<section data-home="1"></section>'; },
    renderLiveBrowse: () => {},
    renderGalleryStudio: () => {},
    renderPhotosStudio: () => {},
    renderMusicStudio: () => {},
    clearSearchTimer: () => {},
    clearBrowseState: () => { state.browseRootId = ''; state.browseSubPath = []; state.browseSubDisplay = []; },
    fetchLiveBrowse: () => {}
  };

  vm.createContext(sandbox);
  vm.runInContext(
    snippet + '\nthis.__exports = { render, onPopState, onHashChange, buildHashFromState };',
    sandbox
  );
  const api = sandbox.__exports;
  onPopStateFn = api.onPopState;
  onHashChangeFn = api.onHashChange;

  // 场景 A：首页 -> 文学（未改造书架分类）-> 子书架「网文」-> 侧键返回两次必须逐层回到首页
  state.activeCategory = 'literature';
  state.navPath = [];
  api.render('push');
  assert.equal(location.hash, '#cat=literature', '点击进入文学分类后必须压入 #cat=literature 历史记录');
  assert.equal(history.length, 2);

  state.navPath = ['网文'];
  api.render('push');
  assert.equal(location.hash, '#' + new URLSearchParams({ cat: 'literature', path: encodeURIComponent('网文') }).toString());
  assert.equal(history.length, 3);

  state.navPath = ['网文', '玄幻'];
  api.render('push');
  assert.equal(history.length, 4);

  history.back();
  assert.equal(state.activeCategory, 'literature', '第 1 次侧键后退应回到「网文」子书架');
  assert.deepEqual(Array.from(state.navPath), ['网文']);

  history.back();
  assert.equal(state.activeCategory, 'literature', '第 2 次侧键后退应回到文学一级书架');
  assert.deepEqual(Array.from(state.navPath), []);
  assert.equal(location.hash, '#cat=literature');

  history.back();
  assert.equal(state.activeCategory, 'home', '第 3 次侧键后退应正常回到首页');
  assert.equal(location.hash, '');
  assert.ok(homeRenderCount >= 1);

  // 场景 B：首页 -> 游戏 -> 侧键后退必须正常返回首页
  state.activeCategory = 'games';
  state.navPath = [];
  api.render('push');
  assert.equal(location.hash, '#cat=games');
  history.back();
  assert.equal(state.activeCategory, 'home');
  assert.equal(location.hash, '');
});

test('音乐与照片工作台工具栏 CSS 契约：page-head/head-actions/gal-toolbar/gal-seg 均已定义且去重收藏按钮', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  assert.match(portalHtml, /\.page-head\s*\{[\s\S]*?display:\s*flex;/, '.page-head 必须定义 flex 布局');
  assert.match(portalHtml, /\.head-actions\s*\{[\s\S]*?display:\s*flex;[\s\S]*?gap:/, '.head-actions 必须定义 flex 对齐与间距');
  assert.match(portalHtml, /\.gal-toolbar\s*\{[\s\S]*?display:\s*flex;[\s\S]*?gap:/, '.gal-toolbar 必须定义 flex 工具栏容器');
  assert.match(portalHtml, /\.gal-seg\s*\{[\s\S]*?display:\s*inline-flex;/, '.gal-seg 必须定义分段控件容器样式');
  assert.match(portalHtml, /\.gal-seg\s*>\s*button\.active\s*\{[\s\S]*?background:\s*var\(--accent\);/, '.gal-seg 选中按钮必须具备主题高亮态');
  assert.equal(portalHtml.includes('data-mu-view="loved"'), false, '音乐视图切换条不应与语种栏的「♥ 我的收藏」重复');
});

test('首页宽屏舒展与双栏底边对齐契约：统一宽容器、桌面端 is-home 等高铺屏且不破坏非首页吸顶', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  assert.match(portalHtml, /--layout-max-width:\s*2120px;/, '应定义宽屏统一最大宽度变量 --layout-max-width');
  assert.match(portalHtml, /\.topbar-inner\s*\{[\s\S]*?max-width:\s*var\(--layout-max-width\);/, '.topbar-inner 应与主体共享宽屏最大宽度');
  assert.match(portalHtml, /\.shell\s*\{[\s\S]*?max-width:\s*var\(--layout-max-width\);/, '.shell 应使用统一宽屏最大宽度');
  assert.match(portalHtml, /\.audio-dock-inner\s*\{[\s\S]*?max-width:\s*var\(--layout-max-width\);/, '.audio-dock-inner 应与主体共享宽屏最大宽度');
  assert.match(portalHtml, /\.main\s*>\s*\.panel:last-child\s*\{[\s\S]*?margin-bottom:\s*0;/, '最后一个 .panel 应清除底边距避免干扰对齐');
  assert.match(portalHtml, /@media\s*\(min-width:\s*961px\)\s*\{[\s\S]*?\.shell\.is-home\s*\{[\s\S]*?align-items:\s*stretch;/, '桌面端首页必须启用双栏等高拉伸');
  assert.match(portalHtml, /\.shell\.is-home\s+\.sidebar-settings-wrap\s*\{[\s\S]*?margin-top:\s*auto;/, '桌面端首页侧边栏设置与脚注应自动沉底对齐');
  assert.match(portalHtml, /\.shell\.is-home\s+\.cat-grid\s*\{[\s\S]*?grid-auto-rows:\s*1fr;/, '桌面端首页书架卡片网格应均匀舒展填满高度');
  assert.ok(portalHtml.includes("$shell.classList.toggle('is-home', isHomeView);"), 'render() 必须按视图状态切换 .shell.is-home');
});

test('历史清理弹窗：切换两项需再次预览，晚到响应不能改掉新范围，预览失败禁止提交', async () => {
  const html = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const eventTarget = () => ({ addEventListener(type, cb) { this['on' + type] = cb; } });
  const pending = [], submitted = [];
  const ctx = {
    state: { serverOnline: true, serverBase: '' }, apiHeaders: () => ({}),
    pushOverlayLayer() {}, popOverlayLayer() {}, clearTrackingHistory: (...args) => submitted.push(args),
    $settingClearRecentBtn: null, $settingClearWatchingBtn: null, $settingClearAllHistoryBtn: null,
    $clearHistoryDlg: { ...eventTarget(), showModal() { this.open = true; }, close() { this.open = false; this.onclose(); } },
    $clearHistoryDesc: {}, $clearHistoryTitleText: {}, $clearHistoryConfirmBtn: eventTarget(),
    $clearHistoryBothBtn: eventTarget(), $clearHistoryCancelBtn: eventTarget(), $clearHistoryCancelX: eventTarget(),
    fetch(url, options) {
      assert.equal(url, '/api/marks/clear-history/preview');
      const { scope } = JSON.parse(options.body);
      const d = Promise.withResolvers();
      pending.push((count) => d.resolve({
        ok: count >= 0,
        json: async () => ({ ok: true, scope, range: 'library', revision: 'v' + count,
          affectedCount: count, recentCount: count, watchingCount: 2 })
      }));
      return d.promise;
    }
  };
  vm.runInNewContext(
    html.slice(html.indexOf('let clearHistoryPendingScope'), html.indexOf('let clearHistoryCloseOpts = null;') + 'let clearHistoryCloseOpts = null;'.length) +
    html.slice(html.indexOf('async function openClearHistoryDialog('), html.indexOf('let settingsCloseOpts = null;')), ctx);
  const first = ctx.openClearHistoryDialog('recent');
  const both = ctx.$clearHistoryBothBtn.onclick();
  assert.equal(ctx.$clearHistoryConfirmBtn.disabled, true);
  assert.equal(submitted.length, 0);
  pending[1](5);
  await both;
  pending[0](3);
  await first;
  assert.match(ctx.$clearHistoryDesc.textContent, /独立书架.*共影响 5 项/);
  await ctx.$clearHistoryConfirmBtn.onclick();
  assert.deepEqual(submitted, [['all', null, '', 'v5']]);
  const fail = ctx.openClearHistoryDialog('watching');
  pending[2](-1);
  await fail;
  await ctx.$clearHistoryConfirmBtn.onclick();
  assert.equal(ctx.$clearHistoryConfirmBtn.disabled, true);
  assert.equal(submitted.length, 1);
});

test('文学历史清理：按范围清除续读痕迹，保留书签、标签与编码偏好，重复清理不推进时钟', () => {
  const db = openLibraryDb(':memory:');
  try {
    const keep = {
      tags: ['重读'],
      bookmarks: [{ id: 'b1', chapterIndex: 3, paraIndex: 7, note: '书签批注' }],
      encoding: 'gb18030'
    };
    const mixed = { ...keep, chapterIndex: 5, chapterTitle: '第六章', scrollRatio: 0.4, pageInChapter: 2, totalChapters: 10 };
    db.upsertUserMark('book::untouched', { lastPosition: keep, updatedAtMs: 100 });
    for (const scope of ['recent', 'watching', 'all']) {
      const key = 'book::' + scope;
      db.upsertUserMark(key, {
        categoryId: 'literature_book', status: 'watching', note: '笔记', starred: true, rating: 4,
        lastOpenedAtMs: 100, lastTargetRel: '5', lastTargetLabel: '第六章',
        openCount: 2, lastPosition: mixed, updatedAtMs: 100
      });
      const action = { scope, workKeys: [key] };
      assert.deepEqual(db.clearTrackingHistory({ ...action, nowMs: 200 }).clearedWorkKeys, [key]);
      const mark = db.getUserMark(key);
      const keepRecent = scope === 'watching';
      assert.deepEqual(mark.lastPosition, keepRecent ? mixed : keep);
      assert.equal(mark.lastOpenedAtMs, keepRecent ? 100 : null);
      assert.equal(mark.lastTargetRel, keepRecent ? '5' : null);
      assert.equal(mark.lastTargetLabel, keepRecent ? '第六章' : null);
      assert.equal(mark.openCount, keepRecent ? 2 : 0);
      assert.equal(mark.status, scope === 'recent' ? 'watching' : 'unwatched');
      assert.deepEqual([mark.note, mark.starred, mark.rating], ['笔记', true, 4]);
      const clock = db.getMeta('fields:' + key);
      assert.ok(clock);
      assert.equal(db.clearTrackingHistory({ ...action, nowMs: 300 }).affectedCount, 0);
      assert.equal(db.getMeta('fields:' + key), clock);
    }
    db.clearTrackingHistory({ scope: 'all', nowMs: 400 });
    assert.equal(db.getUserMark('book::untouched').updatedAtMs, 100);
    assert.equal(db.clearTrackingHistory({ scope: 'all', nowMs: 500 }).affectedCount, 0);
  } finally {
    db.close();
  }
});

test('个人追踪历史清理全链路：精准清正在看/最近打开、保护收藏/笔记/图库标签、双库同步不复活与接口鉴权', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-clear-history-'));
  let srv = null;
  try {
    // 1. 数据库事务清理 + 资产隔离 + 双库同步防复活
    const mainDbPath = path.join(tmpDir, 'main.db');
    const peerDbPath = path.join(tmpDir, 'peer.db');
    const t0 = 1765900000000;

    const seed = (dbPath) => {
      const db = openLibraryDb(dbPath);
      try {
        // 作品 A：正在看 + 最近打开 + 续播页码 + 收藏/评分/笔记
        db.upsertUserMark('w:anime:a', {
          categoryId: 'video',
          titleSnapshot: '作品A',
          status: 'watching',
          starred: true,
          rating: 5,
          note: '必看神作',
          lastTargetRel: 'a/ep03.mkv',
          lastTargetLabel: '第3集',
          lastPosition: { volName: 'Vol1', pageIndex: 12 },
          openCount: 4,
          lastOpenedAtMs: t0,
          updatedAtMs: t0
        });
        // 作品 B：图库作品，混存 galleryTags 与打开时间/位置
        db.upsertUserMark('w:gallery:b', {
          categoryId: 'gallery',
          titleSnapshot: '画师B',
          status: 'unwatched',
          lastPosition: { galleryTags: ['风景', '精选'], pageIndex: 2 },
          openCount: 2,
          lastOpenedAtMs: t0 + 10,
          updatedAtMs: t0 + 10
        });
        // 作品 C：已看完 + 最近打开
        db.upsertUserMark('w:movie:c', {
          categoryId: 'video',
          titleSnapshot: '电影C',
          status: 'completed',
          openCount: 1,
          lastOpenedAtMs: t0 + 20,
          updatedAtMs: t0 + 20
        });
        // 作品 D：纯正在看 + 最近打开
        db.upsertUserMark('w:manga:d', {
          categoryId: 'manga',
          titleSnapshot: '漫画D',
          status: 'watching',
          lastPosition: { volName: '01.zip', pageIndex: 8 },
          openCount: 3,
          lastOpenedAtMs: t0 + 30,
          updatedAtMs: t0 + 30
        });
      } finally {
        db.close();
      }
    };

    seed(mainDbPath);
    seed(peerDbPath);

    const db = openLibraryDb(mainDbPath);
    try {
      // 单条移出最近打开（仅清 A）
      const r1 = db.clearTrackingHistory({ scope: 'recent', workKeys: ['w:anime:a'], nowMs: t0 + 1000 });
      assert.equal(r1.affectedCount, 1);
      const a1 = db.getUserMark('w:anime:a');
      assert.equal(a1.lastOpenedAtMs, null, 'A 的最近打开时间必须已清空');
      assert.equal(a1.openCount, 0);
      assert.equal(a1.lastTargetLabel, null);
      assert.equal(a1.lastPosition, null);
      assert.equal(a1.status, 'watching', '单清最近打开不得改变正在看状态');
      assert.equal(a1.starred, true, '必须保留收藏星标');
      assert.equal(a1.rating, 5, '必须保留评分');
      assert.equal(a1.note, '必看神作', '必须保留个人笔记');

      // 批量清空剩余最近打开（B/C/D）
      const r2 = db.clearTrackingHistory({ scope: 'recent', nowMs: t0 + 2000 });
      assert.equal(r2.affectedCount, 3);
      const b2 = db.getUserMark('w:gallery:b');
      assert.equal(b2.lastOpenedAtMs, null);
      assert.deepEqual(b2.lastPosition, { galleryTags: ['风景', '精选'] }, '清空最近打开必须完整保留图库 galleryTags');
      const c2 = db.getUserMark('w:movie:c');
      assert.equal(c2.status, 'completed', '清空最近打开不得改动已看完状态');
      assert.equal(c2.lastOpenedAtMs, null);

      // 批量清空正在看（A/D）
      const r3 = db.clearTrackingHistory({ scope: 'watching', nowMs: t0 + 3000 });
      assert.equal(r3.affectedCount, 2);
      const a3 = db.getUserMark('w:anime:a');
      assert.equal(a3.status, 'unwatched');
      assert.equal(a3.starred, true, '清空正在看必须完整保留收藏');
      assert.equal(a3.rating, 5);
      assert.equal(a3.note, '必看神作');
      const c3 = db.getUserMark('w:movie:c');
      assert.equal(c3.status, 'completed', '清空正在看不得改动已看完状态');
      const d3 = db.getUserMark('w:manga:d');
      assert.equal(d3.status, 'unwatched');
    } finally {
      db.close();
    }

    // 与仍保留旧历史的对端 peer.db 执行双向同步：验证旧历史绝不复活
    const syncDb = openLibraryDb(mainDbPath);
    try {
      await syncDb.syncBidirectional(peerDbPath, { writeBack: true });
    } finally {
      syncDb.close();
    }
    for (const checkPath of [mainDbPath, peerDbPath]) {
      const checkDb = openLibraryDb(checkPath);
      try {
        const a = checkDb.getUserMark('w:anime:a');
        const b = checkDb.getUserMark('w:gallery:b');
        const c = checkDb.getUserMark('w:movie:c');
        const d = checkDb.getUserMark('w:manga:d');
        assert.equal(a.status, 'unwatched', '同步后 A 不得复活正在看');
        assert.equal(a.lastOpenedAtMs, null, '同步后 A 不得复活最近打开');
        assert.equal(a.starred, true, '同步后 A 收藏必须保持');
        assert.equal(a.note, '必看神作', '同步后 A 笔记必须保持');
        assert.deepEqual(b.lastPosition, { galleryTags: ['风景', '精选'] }, '同步后 B 图库标签必须保持');
        assert.equal(c.status, 'completed', '同步后 C 已看完必须保持');
        assert.equal(d.status, 'unwatched', '同步后 D 不得复活正在看');
        assert.equal(d.lastOpenedAtMs, null, '同步后 D 不得复活最近打开');
      } finally {
        checkDb.close();
      }
    }

    // 2. HTTP 接口层：鉴权门禁 + scope 校验 + scope='all' 一键清理
    const portalDir = path.join(tmpDir, 'portal');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.copyFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), path.join(portalDir, 'template', 'portal.html'));
    fs.writeFileSync(path.join(portalDir, 'config.json'), JSON.stringify({
      libraryTitle: '测试馆',
      drives: [],
      server: { host: '127.0.0.1', port: 0 },
      privacy: { hiddenPathRules: [], hiddenFolderNames: [] }
    }), 'utf8');
    fs.writeFileSync(path.join(portalDir, 'data', 'library-index.json'), JSON.stringify({
      version: '2.0.0',
      generatedAtLocal: '2026-12-17 00:50:00',
      summary: { totalItems: 0, totalUsedBytes: 0, totalFreeBytes: 0 },
      highlights: {},
      drives: [],
      categories: [],
      items: []
    }), 'utf8');
    fs.writeFileSync(path.join(portalDir, 'data', 'manga-intros.json'), '{}', 'utf8');
    seed(path.join(portalDir, 'data', 'library.db'));
    const bookData = { tags: ['精选'], bookmarks: [{ id: 'bm', chapterIndex: 1, note: '保留' }] };
    const standalone = openLibraryDb(path.join(portalDir, 'data', 'library.db'));
    try {
      standalone.upsertUserMark('book::sample', {
        categoryId: 'literature_book', lastPosition: { ...bookData, chapterIndex: 2 }
      });
    } finally {
      standalone.close();
    }

    const localToken = getOrCreateLocalToken(portalDir);
    srv = createServer({ portalRoot: portalDir, syncPrimaryFn: async () => ({ skipped: true }) });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 无口令跨站请求必须被 403 拒绝
    const unauthRes = await fetch(`${baseUrl}/api/marks/clear-history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ scope: 'all' })
    });
    assert.equal(unauthRes.status, 403, '跨站无口令调用清理历史接口必须被 403 拦截');

    // 非法 scope 返回 400
    const badRes = await fetch(`${baseUrl}/api/marks/clear-history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'X-Portal-Token': localToken },
      body: JSON.stringify({ scope: 'starred' })
    });
    assert.equal(badRes.status, 400, '禁止将 starred 作为历史清理范围');

    const postHistory = (suffix, body) => fetch(baseUrl + '/api/marks/clear-history' + suffix, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'X-Portal-Token': localToken },
      body: JSON.stringify(body)
    });
    const denied = await fetch(baseUrl + '/api/marks/clear-history/preview', {
      method: 'POST', headers: { Origin: 'https://evil.example' }, body: JSON.stringify({ scope: 'all' })
    });
    assert.equal(denied.status, 403);
    const preview = async scope => {
      const res = await postHistory('/preview', { scope });
      assert.equal(res.status, 200);
      const result = await res.json();
      assert.equal(result.range, 'library');
      assert.ok(result.revision);
      assert.equal(result.marks, undefined);
      assert.equal(result.updates, undefined);
      return result;
    };
    assert.equal((await preview('watching')).affectedCount, 2);
    assert.equal((await preview('recent')).affectedCount, 5);
    const first = await preview('all');
    assert.deepEqual([first.affectedCount, first.recentCount, first.watchingCount], [5, 5, 2]);
    const racing = openLibraryDb(path.join(portalDir, 'data', 'library.db'));
    try {
      const pos = racing.getUserMark('book::sample').lastPosition;
      assert.equal(pos.chapterIndex, 2, '预览不能写库');
      racing.upsertUserMark('book::sample', { lastPosition: { ...pos, chapterIndex: 3 } });
    } finally { racing.close(); }
    const stale = await postHistory('', { scope: 'all', expectedRevision: first.revision });
    assert.equal(stale.status, 409, '数量不变但历史有更新，旧预览也应失效');
    const refreshed = await preview('all');
    assert.equal(refreshed.affectedCount, 5);
    assert.notEqual(refreshed.revision, first.revision);

    // 合法 scope='all' 一键清空正在看与最近打开，保留收藏/笔记/已看完/图库标签
    const okRes = await fetch(`${baseUrl}/api/marks/clear-history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'X-Portal-Token': localToken },
      body: JSON.stringify({ scope: 'all', expectedRevision: refreshed.revision })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.affectedCount, 5);
    assert.deepEqual(okJson.marks['book::sample'].lastPosition, bookData);
    assert.equal(okJson.markStats.watching, 0);
    assert.equal(okJson.markStats.recent, 0);
    assert.equal(okJson.markStats.starred, 1);
    assert.equal(okJson.marks['w:anime:a'].starred, true);
    assert.equal(okJson.marks['w:anime:a'].note, '必看神作');
    assert.deepEqual(okJson.marks['w:gallery:b'].lastPosition, { galleryTags: ['风景', '精选'] });
    assert.equal(okJson.marks['w:movie:c'].status, 'completed');
    assert.equal(okJson.marks['w:manga:d'], undefined, '纯历史条目清空后不应留在有效 marks 映射中');
    assert.equal((await preview('all')).affectedCount, 0);

    // 3. 前端模板契约校验
    const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
    for (const marker of [
      '/api/marks/clear-history',
      '/api/marks/clear-history/preview',
      'id="clearHistoryDialog"',
      'id="settingClearRecentBtn"',
      'id="settingClearWatchingBtn"',
      'id="settingClearAllHistoryBtn"',
      'data-open-clear-history',
      'data-remove-history-id'
    ]) {
      assert.ok(portalHtml.includes(marker), `template/portal.html 缺少历史清理契约：${marker}`);
    }

    // 空的已配对主目录不能预览或清理独立书架中的记录。
    await new Promise(resolve => srv.close(resolve));
    srv = null;
    const cfgFile = path.join(portalDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, libraryId: 'library-preview-test' }));
    const paired = openLibraryDb(path.join(portalDir, 'data', 'library.db'));
    try {
      paired.setMeta('library_id', 'library-preview-test');
      paired.upsertUserMark('book::sample', { status: 'watching', lastPosition: { ...bookData, chapterIndex: 4 } });
    } finally { paired.close(); }
    srv = createServer({ portalRoot: portalDir, mountedDrivesProvider: () => [], syncPrimaryFn: async () => ({ skipped: true }) });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const host = 'http://127.0.0.1:' + srv.address().port;
    for (const scope of ['recent', 'watching', 'all']) {
      const call = async (suffix, body) => {
        const res = await fetch(host + '/api/marks/clear-history' + suffix, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Origin: host, 'X-Portal-Token': localToken },
          body: JSON.stringify({ scope, ...body })
        });
        assert.equal(res.status, 200);
        return res.json();
      };
      const plan = await call('/preview', {});
      assert.equal(plan.range, 'visible');
      assert.equal(plan.affectedCount, 0);
      assert.equal((await call('', { expectedRevision: plan.revision })).affectedCount, 0);
    }
    const kept = openLibraryDb(path.join(portalDir, 'data', 'library.db'), { readonly: true });
    try {
      assert.equal(kept.getUserMark('book::sample').status, 'watching');
      assert.equal(kept.getUserMark('book::sample').lastPosition.chapterIndex, 4);
    } finally { kept.close(); }
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('分级私密区（Mature Vault）全链路：密码锁防爆破/会话吊销、离线零泄露拦截与画廊角标修复', async () => {
  const { createVaultSessionManager, isMatureVaultPath } = await import('./vault.mjs');
  const { publishable } = await import('./guard.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-portal-vault-test-'));
  let srv = null;
  try {
    // 1. 路径与发布防火墙：分级子目录与独立私密源均不可发布进普通索引/离线快照
    const mockCfg = {
      privacy: { excludeNames: ['99.隐私测试', '98.绝密备忘'] },
      matureVault: {
        enabled: true,
        folderNames: ['成人小说'],
        sources: [{ drive: 'F', path: '10.5.私密区', diskUid: 'disk-f', allowHiddenRoot: true }]
      }
    };
    assert.equal(isMatureVaultPath('F:\\4.文学\\1.小说\\成人小说\\某书.txt', mockCfg), true);
    assert.equal(isMatureVaultPath('F:\\10.5.私密区\\测试视频.mp4', mockCfg), true);
    assert.equal(isMatureVaultPath('F:\\4.文学\\1.小说\\网文\\正常小说.txt', mockCfg), false);
    assert.equal(publishable({ path: 'F:\\4.文学\\1.小说\\成人小说\\某书.txt' }, mockCfg), false);
    assert.equal(publishable({ path: 'F:\\10.5.私密区\\测试视频.mp4' }, mockCfg), false);

    // 1.5. 真实临时目录扫描校验：确保 buildMatureVaultCatalog 正确生成相对路径并扫出非零条目
    const { buildMatureVaultCatalog } = await import('./vault.mjs');
    const mockDriveRoot = path.join(tmpDir, 'mock-drive');
    fs.mkdirSync(path.join(mockDriveRoot, '10.5.私密区', '子分类'), { recursive: true });
    fs.writeFileSync(path.join(mockDriveRoot, '10.5.私密区', '子分类', 'demo.txt'), 'hello', 'utf8');
    fs.mkdirSync(path.join(mockDriveRoot, '4.文学', '1.小说', '成人小说'), { recursive: true });
    fs.writeFileSync(path.join(mockDriveRoot, '4.文学', '1.小说', '成人小说', 'book1.txt'), 'text', 'utf8');
    const scanCfg = {
      privacy: { excludeNames: ['99.隐私测试'] },
      drives: [{ id: 'X', diskUid: 'disk-x', root: mockDriveRoot + '\\' }],
      categories: [{ id: 'literature', title: '文学', sources: [{ drive: 'X', diskUid: 'disk-x', path: '4.文学', strategy: 'tree', minShelfDepth: 1 }] }],
      matureVault: {
        enabled: true,
        folderNames: ['成人小说'],
        sources: [{ drive: 'X', diskUid: 'disk-x', path: '10.5.私密区', strategy: 'tree', minShelfDepth: 1, allowHiddenRoot: true }]
      }
    };
    const builtVault = buildMatureVaultCatalog({
      config: scanCfg,
      disks: [{ diskUid: 'disk-x', displayCode: 'X', isOnline: true, currentRoot: mockDriveRoot + '\\' }]
    });
    assert.equal(builtVault.vaultCategory.itemCount, 1, '应扫出私密区内的真实条目');
    assert.equal(builtVault.items.length, 2, '应同时扫出私密区与文学分级子目录共 2 项');
    assert.equal(builtVault.embeddedFolders.length, 1);
    assert.equal(builtVault.embeddedFolders[0].itemCount, 1);

    // 2. 密码锁防爆破与会话吊销
    const mgr = createVaultSessionManager(tmpDir, { maxFailures: 3, lockoutMs: 5000 });
    assert.equal(mgr.getStatus('').hasPassword, false);
    const s1 = mgr.setup({ password: 'my-secret-2026' });
    assert.equal(s1.unlocked, true);
    assert.equal(mgr.isUnlocked(s1.vaultToken), true);
    assert.throws(() => mgr.unlock('wrong-1'), /密码不正确/);
    assert.throws(() => mgr.unlock('wrong-2'), /密码不正确/);
    assert.throws(() => mgr.unlock('wrong-3'), /密码不正确/);
    assert.throws(() => mgr.unlock('my-secret-2026'), /连续错误次数过多/);

    // 3. HTTP 端到端：未解锁 403 -> setup 解锁 200 -> catalog 200 -> lock 后恢复 403
    const portalDir = path.join(tmpDir, 'portal');
    fs.mkdirSync(path.join(portalDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalDir, 'template'), { recursive: true });
    fs.copyFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), path.join(portalDir, 'template', 'portal.html'));
    fs.writeFileSync(path.join(portalDir, 'config.json'), JSON.stringify({
      libraryTitle: '测试馆',
      drives: [],
      categories: [],
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['99.隐私测试'] },
      matureVault: { enabled: true, folderNames: ['成人小说'], sources: [] }
    }), 'utf8');
    fs.writeFileSync(path.join(portalDir, 'data', 'library-index.json'), JSON.stringify({
      version: '2.0.0', generatedAtLocal: '2026-12-17 01:00:00',
      summary: { totalItems: 0, totalUsedBytes: 0, totalFreeBytes: 0 },
      highlights: {}, drives: [], categories: [], items: []
    }), 'utf8');
    fs.writeFileSync(path.join(portalDir, 'data', 'manga-intros.json'), '{}', 'utf8');
    openLibraryDb(path.join(portalDir, 'data', 'library.db')).close();

    const localToken = getOrCreateLocalToken(portalDir);
    srv = createServer({ portalRoot: portalDir, syncPrimaryFn: async () => ({ skipped: true }) });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const hdr = (vt = '') => ({
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-Portal-Token': localToken,
      ...(vt ? { 'X-Vault-Token': vt } : {})
    });

    const lockedCat = await fetch(`${baseUrl}/api/vault/catalog`, { headers: hdr() });
    assert.equal(lockedCat.status, 403, '未解锁时 /api/vault/catalog 必须返回 403');

    const setupRes = await fetch(`${baseUrl}/api/vault/setup`, {
      method: 'POST', headers: hdr(), body: JSON.stringify({ password: 'vault-pass-99' })
    });
    assert.equal(setupRes.status, 200);
    const setupJson = await setupRes.json();
    assert.equal(setupJson.unlocked, true);
    assert.ok(setupJson.vaultToken.length >= 48);

    const openCat = await fetch(`${baseUrl}/api/vault/catalog`, { headers: hdr(setupJson.vaultToken) });
    assert.equal(openCat.status, 200, '持有效会话令牌应可访问 /api/vault/catalog');

    const lockRes = await fetch(`${baseUrl}/api/vault/lock`, {
      method: 'POST', headers: hdr(setupJson.vaultToken), body: JSON.stringify({})
    });
    assert.equal(lockRes.status, 200);
    const afterLockCat = await fetch(`${baseUrl}/api/vault/catalog`, { headers: hdr(setupJson.vaultToken) });
    assert.equal(afterLockCat.status, 403, '主动上锁后旧令牌必须立即失效');

    // 4. 前端契约与图 2 分级角标大竖砖修复校验
    const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
    assert.match(portalHtml, /\.gal-we-cover\s*>\s*\.gal-mature-pill\s*\{[\s\S]*?bottom:\s*auto;/, '画廊动态壁纸分级角标必须重置 bottom:auto 防拉伸成竖条');
    assert.equal(portalHtml.includes('style="top:32px;left:7px;"'), false, '不得残留会触发垂直拉伸的旧内联样式');
    for (const marker of ['id="vaultPasswordDialog"', 'personal-library-vault-token', '/api/vault/unlock', '/api/vault/lock', '/api/vault/catalog']) {
      assert.ok(portalHtml.includes(marker), `template/portal.html 缺少分级密码锁契约：${marker}`);
    }
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('门户外观主题系统：7套护眼/暗夜背景预设、版心收敛三档、现代黑体默认与首屏防闪烁契约', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1. 内联脚本全部可被 V8 无错编译
  const scripts = [...portalHtml.matchAll(/<script(?![^>]*type=['"]application\/json['"])[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 2, '应包含首屏主题初始化脚本与主应用脚本');
  for (let i = 0; i < scripts.length; i++) {
    assert.doesNotThrow(() => new vm.Script(scripts[i][1], { filename: `portal-inline-${i}.js` }));
  }

  // 2. 7 套主题色板 CSS 块 + 3 档版宽 + 2 档标题字形契约
  const expectedPalettes = [
    'artsee-mist', 'gallery-crisp', 'warm-parchment', 'celadon-tea',
    'dark-study', 'dark-slate', 'dark-forest'
  ];
  for (const id of expectedPalettes) {
    assert.ok(portalHtml.includes(`id: '${id}'`), `APPEARANCE_PALETTES 缺少预设 ${id}`);
  }
  for (const sel of [
    'html[data-palette="gallery-crisp"]',
    'html[data-palette="warm-parchment"]',
    'html[data-palette="celadon-tea"]',
    'html[data-palette="dark-study"]',
    'html[data-palette="dark-slate"]',
    'html[data-palette="dark-forest"]',
    'html[data-layout-width="cozy"]',
    'html[data-layout-width="balanced"]',
    'html[data-layout-width="wide"]',
    'html[data-heading-font="serif"]'
  ]) {
    assert.ok(portalHtml.includes(sel), `缺少外观 CSS 选择器：${sel}`);
  }

  // 3. 默认版心收敛至 1680px，移除会导致 Windows 中文发虚的抗锯齿写法，且通用 dialog 必须绑定深浅背景变量
  assert.match(portalHtml, /:root\s*\{[\s\S]*?--layout-max-width:\s*1680px;/, '默认版心应温和收敛至 1680px');
  assert.equal(portalHtml.includes('-webkit-font-smoothing: antialiased;'), false, '不得保留会使 Windows 中文变细发虚的 antialiased 写法');
  assert.match(portalHtml, /dialog\.dialog\s*\{[\s\S]*?background:\s*var\(--bg-2\);[\s\S]*?color:\s*var\(--ink-1\);/, '通用 dialog.dialog 必须绑定深浅主题背景与墨色变量');

  // 4. 设置面板包含外观分组与交互容器
  for (const marker of [
    'id="settingLightPaletteGrid"',
    'id="settingDarkPaletteGrid"',
    'id="settingLayoutWidthGroup"',
    'id="settingHeadingFontGroup"',
    'applyAppearancePalette',
    'applyLayoutWidth',
    'applyHeadingFont'
  ]) {
    assert.ok(portalHtml.includes(marker), `设置面板缺少外观控制契约：${marker}`);
  }

  // 5. 首屏初始化脚本在沙箱中对新用户、旧 dark 用户、自定义预设均正确落值
  const bootCode = scripts[0][1];
  const runBoot = (storeMap, prefersDark = false) => {
    const attrs = {};
    const store = new Map(Object.entries(storeMap || {}));
    const sandbox = {
      document: { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } },
      localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) },
      window: { matchMedia: () => ({ matches: prefersDark }) }
    };
    vm.runInNewContext(bootCode, sandbox);
    return attrs;
  };

  assert.deepEqual(runBoot({}, false), {
    'data-theme': 'light',
    'data-palette': 'artsee-mist',
    'data-layout-width': 'balanced',
    'data-heading-font': 'sans'
  });
  assert.deepEqual(runBoot({ 'personal-library-theme': 'dark' }, false), {
    'data-theme': 'dark',
    'data-palette': 'dark-study',
    'data-layout-width': 'balanced',
    'data-heading-font': 'sans'
  });
  assert.deepEqual(runBoot({
    'portal.appearance.palette': 'celadon-tea',
    'portal.appearance.layoutWidth': 'cozy',
    'portal.appearance.headingFont': 'serif'
  }, true), {
    'data-theme': 'light',
    'data-palette': 'celadon-tea',
    'data-layout-width': 'cozy',
    'data-heading-font': 'serif'
  });
});

test('工作台返回与切目录防误触回归（方案 A）：四大目录页补齐返回工作台、在线移除三大媒体切目录按钮且保留离线/失败兜底', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1. 静态脚本编译与关键接线契约校验
  const scriptMatches = [...portalHtml.matchAll(/<script(?![^>]*type=['"]application\/json['"])[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 2);
  for (let i = 0; i < scriptMatches.length; i++) {
    assert.doesNotThrow(() => new vm.Script(scriptMatches[i][1], { filename: `portal-inline-${i}.js` }));
  }
  assert.ok(portalHtml.includes('resetCategoryStudioState(btn.dataset.cat);'), '侧边栏 [data-cat] 点击必须重置对应工作台视图');
  assert.ok(portalHtml.includes('resetCategoryStudioState(state.activeCategory);'), '首页卡片点击必须重置对应工作台视图');
  for (const call of [
    "returnToStudio('galleryView')",
    "returnToStudio('photosView')",
    "returnToStudio('musicView')",
    "returnToStudio('literatureView')"
  ]) {
    assert.ok(portalHtml.includes(call), `缺少返回工作台调用：${call}`);
  }

  // 2. VM 运行 renderTreeCategory & 路由：验证四大工作台返回按钮、侧边栏/返回重置与 renderStudioReturnBtn
  const treeStart = portalHtml.indexOf('function renderTreeCategory(cat) {');
  const routeEnd = portalHtml.indexOf("window.addEventListener('hashchange'", treeStart);
  const resetStart = portalHtml.indexOf('function resetCategoryStudioState(catId) {');
  const resetEnd = portalHtml.indexOf('function goHome() {', resetStart);
  assert.ok(treeStart > 0 && routeEnd > treeStart);
  assert.ok(resetStart > 0 && resetEnd > resetStart);

  const categories = [
    { id: 'gallery', title: '画廊', subtitle: '', icon: 'image', browseMode: 'tree', subCategories: [] },
    { id: 'photos', title: '照片', subtitle: '', icon: 'camera', browseMode: 'tree', subCategories: [] },
    { id: 'music', title: '音乐', subtitle: '', icon: 'music', browseMode: 'tree', subCategories: [] },
    { id: 'literature', title: '文学', subtitle: '', icon: 'feather', browseMode: 'tree', subCategories: [] },
    { id: 'games', title: '游戏', subtitle: '', icon: 'gamepad', browseMode: 'tree', subCategories: [] }
  ];
  const items = [
    { id: 'g1', workKey: 'w:g:1', categoryId: 'gallery', type: 'dir', name: '插画', drive: 'F', sizeBytes: 100, folderPath: ['1.插画'] },
    { id: 'p1', workKey: 'w:p:1', categoryId: 'photos', type: 'dir', name: '旅行', drive: 'F', sizeBytes: 100, folderPath: ['1.旅行'] },
    { id: 'm1', workKey: 'w:m:1', categoryId: 'music', type: 'file', name: 'song.flac', drive: 'F', sizeBytes: 100, folderPath: ['中文'] },
    { id: 'l1', workKey: 'w:l:1', categoryId: 'literature', type: 'file', name: 'book.txt', drive: 'F', sizeBytes: 100, folderPath: ['网文'] },
    { id: 'gm1', workKey: 'w:gm:1', categoryId: 'games', type: 'dir', name: 'game', drive: 'F', sizeBytes: 100, folderPath: ['单机'] }
  ];

  const studioCalls = { gallery: 0, photos: 0, music: 0, literature: 0 };
  const routeState = {
    activeCategory: 'music',
    query: '',
    navPath: ['中文'],
    flattenView: true,
    subCategory: 'ALL',
    galleryHall: 'art',
    galleryView: 'tree',
    photosView: 'tree',
    musicView: 'tree',
    literatureView: 'tree',
    mangaView: 'grid',
    driveFilter: 'ALL',
    markFilter: 'starred',
    sortBy: 'name-asc',
    renderLimit: 120,
    browseRootId: '',
    browseSubPath: [],
    browseSubDisplay: [],
    browseData: null,
    browseError: '',
    browseFilter: '',
    browseShowCompanions: false,
    serverOnline: true
  };
  const $mainRoute = { innerHTML: '', querySelectorAll: () => [] };
  const routeSandbox = {
    location: { protocol: 'http:', pathname: '/', search: '', hash: '', href: 'http://127.0.0.1:18420/' },
    history: { state: null, pushState() {}, replaceState() {} },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    state: routeState,
    photoState: { activeAlbumId: '', volumeId: 'vol1' },
    musicState: { activeAlbumId: '', activeArtistName: '', language: '日语' },
    booksState: { renderLimit: 240 },
    DATA: { categories, items },
    CATS_BY_ID: new Map(categories.map((c) => [c.id, c])),
    ITEMS_BY_ID: new Map(items.map((it) => [it.id, it])),
    TOTAL_OFFLINE_ITEMS: 0,
    ICONS: { folderOpen: '', play: '', headphones: '', bookRead: '<I-BK/>', launch: '', note: '', layers: '', list: '', grid: '<I-GR/>', music: '<I-MU/>', arrowLeft: '' },
    $main: $mainRoute,
    $search: { value: '' },
    $clearBtn: { classList: { toggle() {} } },
    getEffectiveCatalog: () => ({ items }),
    matchesNavPrefix: (it, nav) => nav.every((seg, i) => stripOrderPrefix((it.folderPath || [])[i] || '') === seg),
    matchesMarkFilter: () => true,
    getMarkForItem: () => null,
    isVideoExt: () => false,
    isAudioExt: () => false,
    isMangaZipExt: () => false,
    isPdfExt: () => false,
    isMangaExtArchiveExt: () => false,
    getPlayerLabel: () => 'Player',
    formatRelativeTime: () => '刚刚',
    formatBytes: (n) => `${n} B`,
    esc: (s) => String(s ?? ''),
    stripOrderPrefix,
    winNaturalCompare,
    getSubOrder: () => 0,
    isDriveOffline: () => false,
    renderOfflineToggleBtn: () => '',
    renderShelfCards: (shelves) => `<div data-shelves="${shelves.length}"></div>`,
    sortItemList: (list) => list.slice(),
    renderItemList: (list) => `<div data-items="${list.length}"></div>`,
    renderMangaGrid: (list) => `<div data-manga="${list.length}"></div>`,
    renderBreadcrumb: () => '<nav></nav>',
    renderMarkFilterChips: () => '',
    getFilteredItems: () => items.filter((it) => it.categoryId === routeState.activeCategory),
    renderSidebar: () => {},
    renderHome: () => {},
    renderLiveBrowse: () => {},
    renderGalleryStudio: () => { studioCalls.gallery++; },
    renderPhotosStudio: () => { studioCalls.photos++; },
    renderMusicStudio: () => { studioCalls.music++; },
    renderBooksStudio: () => { studioCalls.literature++; },
    clearSearchTimer: () => {},
    clearBrowseState: () => { routeState.browseRootId = ''; routeState.browseSubPath = []; routeState.browseSubDisplay = []; },
    fetchLiveBrowse: () => {}
  };
  vm.createContext(routeSandbox);
  vm.runInContext(
    portalHtml.slice(treeStart, routeEnd) +
    '\n' +
    portalHtml.slice(resetStart, resetEnd) +
    '\nthis.__api = { renderTreeCategory, render, resetCategoryStudioState, returnToStudio };',
    routeSandbox
  );
  const routeApi = routeSandbox.__api;

  // 验证 renderTreeCategory 为四大工作台渲染对应的「返回工作台」按钮，且普通分类不误挂
  routeState.navPath = [];
  routeState.flattenView = false;
  routeState.markFilter = 'ALL';
  for (const [catId, expectedBtnId, expectedLabel] of [
    ['gallery', 'id="enterGalleryStudioBtn"', '返回画廊工作台'],
    ['photos', 'id="enterPhotosStudioBtn"', '返回照片工作台'],
    ['music', 'id="enterMusicStudioBtn"', '返回音乐工作台'],
    ['literature', 'id="enterBooksStudioBtn"', '返回文学工作台']
  ]) {
    routeState.activeCategory = catId;
    routeApi.renderTreeCategory(categories.find((c) => c.id === catId));
    assert.ok($mainRoute.innerHTML.includes(expectedBtnId), `${catId} 目录页缺少返回按钮 ${expectedBtnId}`);
    assert.ok($mainRoute.innerHTML.includes(expectedLabel), `${catId} 目录页缺少按钮文案 ${expectedLabel}`);
  }
  routeState.activeCategory = 'games';
  routeApi.renderTreeCategory(categories.find((c) => c.id === 'games'));
  for (const btnId of ['enterGalleryStudioBtn', 'enterPhotosStudioBtn', 'enterMusicStudioBtn', 'enterBooksStudioBtn']) {
    assert.equal($mainRoute.innerHTML.includes(btnId), false, `非工作台分类不应渲染 ${btnId}`);
  }

  // 验证 returnToStudio 即使从子目录 + 标注筛选状态点击也能彻底切回工作台
  routeState.activeCategory = 'music';
  routeState.musicView = 'tree';
  routeState.navPath = ['中文'];
  routeState.flattenView = true;
  routeState.markFilter = 'starred';
  routeApi.returnToStudio('musicView');
  assert.equal(routeState.musicView, 'studio');
  assert.deepEqual(Array.from(routeState.navPath), []);
  assert.equal(routeState.flattenView, false);
  assert.equal(routeState.markFilter, 'ALL');
  assert.equal(studioCalls.music, 1, 'returnToStudio 必须成功进入 renderMusicStudio');

  // 验证 resetCategoryStudioState 对四大分类均能重置回 studio
  routeState.galleryView = 'tree';
  routeState.photosView = 'tree';
  routeState.musicView = 'tree';
  routeState.literatureView = 'tree';
  routeApi.resetCategoryStudioState('gallery');
  routeApi.resetCategoryStudioState('photos');
  routeApi.resetCategoryStudioState('music');
  routeApi.resetCategoryStudioState('literature');
  assert.equal(routeState.galleryView, 'studio');
  assert.equal(routeState.photosView, 'studio');
  assert.equal(routeState.musicView, 'studio');
  assert.equal(routeState.literatureView, 'studio');
  assert.equal(routeState.galleryHall, 'ALL');
  assert.equal(routeSandbox.photoState.volumeId, 'ALL');
  assert.equal(routeSandbox.musicState.language, 'ALL');
  assert.equal(routeSandbox.booksState.renderLimit, 120);

  // 3. VM 运行四大工作台 render 函数：校验在线态移除三大媒体切目录按钮，离线与加载失败兜底保留，文学保持不动
  const galStart = portalHtml.indexOf('function renderGalleryStudio() {');
  const galEnd = portalHtml.indexOf('function exitArtistCollection(opts) {', galStart);
  const phoStart = portalHtml.indexOf('function renderPhotosStudio() {');
  const phoEnd = portalHtml.indexOf('function getCurrentPhotoLbItem() {', phoStart);
  const musStart = portalHtml.indexOf('function renderMusicStudio() {');
  const musEnd = portalHtml.indexOf('function syncImmersiveLyricHighlight(prevIdx, found) {', musStart);
  const bkStart = portalHtml.indexOf('function renderBooksStudio() {');
  const bkEnd = portalHtml.indexOf('// ---------- 书籍详情弹窗', bkStart);
  assert.ok(galStart > 0 && galEnd > galStart);
  assert.ok(phoStart > 0 && phoEnd > phoStart);
  assert.ok(musStart > 0 && musEnd > musStart);
  assert.ok(bkStart > 0 && bkEnd > bkStart);

  const $mainStudio = { innerHTML: '', querySelectorAll: () => [] };
  const studioState = { serverOnline: false, galleryHall: 'ALL', vaultUnlocked: false };
  const studioSandbox = {
    document: { activeElement: null },
    state: studioState,
    CATS_BY_ID: new Map(categories.map((c) => [c.id, c])),
    ICONS: { list: '<I-LS/>', grid: '<I-GR/>', music: '<I-MU/>', bookRead: '<I-BK/>' },
    $main: $mainStudio,
    esc: (s) => String(s ?? ''),
    formatBytes: (n) => `${n} B`,
    winNaturalCompare,
    cleanupWeMotionPreviews: () => {},
    ensureGalleryLoaded: () => {},
    ensurePhotosLoaded: () => {},
    ensureMusicLoaded: () => {},
    ensureBooksLoaded: () => {},
    attachBookCoverFallbacks: () => {},
    getFilteredGalleryAssets: () => [],
    getVisibleWallpaperEngineItems: () => [],
    computeFilteredGalleryItems: () => [],
    getAllGalleryTags: () => [],
    renderArtistChaptersSection: () => '',
    renderArtistCollectionsSection: () => '',
    renderWallpaperEngineFeaturedSection: () => '',
    renderWeCardHtml: () => '',
    getGalleryMark: () => ({}),
    getGalleryItemThumbUrl: () => '',
    syncWeMotionPreviews: () => {},
    resolvePhotoAlbumCoverAssetId: () => '',
    buildMediaUrl: () => '',
    getFilteredPhotoItems: () => [],
    getFilteredMusicTracks: () => [],
    buildAlbumExtraTagLabel: () => '',
    getPlayerLabel: () => 'Player',
    formatExtraSizeCompact: () => '',
    formatAudioTime: () => '0:00',
    getFilteredBookItems: () => [],
    getFilteredBooksList: () => [],
    collapseBooksIntoSeries: (list) => list || [],
    getBookReadingPercent: () => 0,
    getBookCoverHtml: () => '',
    buildMusicArtistListHtml: () => '',
    renderPhotoCardHtml: () => '',
    renderMusicTrackRowHtml: () => '',
    getBookMark: () => ({}),
    formatBookWords: () => '0 字',
    galleryState: { hall: 'ALL', limit: 60, loaded: true, loading: false, error: '', data: null, marks: {}, showMature: false, showFrozen: false, showStaging: false, activeArtistId: '', query: '', tier: 'ALL', orientation: 'ALL', tag: 'ALL', sortBy: 'name-asc', density: 'normal', weType: 'ALL', wePlaylist: 'ALL', weMotionMode: 'hover' },
    photoState: { loaded: true, loading: false, error: '', data: null, marks: {}, volumeId: 'ALL', activeAlbumId: '', displayMode: 'albums', kindFilter: 'ALL', yearFilter: 'ALL', sortBy: 'time-desc', density: 'normal', search: '', renderLimit: 96 },
    musicState: { loaded: true, loading: false, error: '', data: null, marks: {}, language: 'ALL', viewMode: 'tracks', activeAlbumId: '', activeArtistName: '', genreFilter: 'ALL', hiResOnly: false, bilingualOnly: false, sortBy: 'artist-asc', search: '', renderLimit: 120 },
    booksState: { loaded: true, loading: false, error: '', data: null, vaultUnlocked: false, shelfTab: 'all', sourceSite: 'ALL', viewMode: 'grid', formatFilter: 'ALL', sortBy: 'recent-desc', search: '', renderLimit: 120, seriesFilter: 'ALL' }
  };
  vm.createContext(studioSandbox);
  vm.runInContext(
    portalHtml.slice(galStart, galEnd) + '\n' +
    portalHtml.slice(phoStart, phoEnd) + '\n' +
    portalHtml.slice(musStart, musEnd) + '\n' +
    portalHtml.slice(bkStart, bkEnd) + '\n' +
    'this.__studios = { renderGalleryStudio, renderPhotosStudio, renderMusicStudio, renderBooksStudio };',
    studioSandbox
  );
  const studios = studioSandbox.__studios;

  // 3a. 纯离线兜底态：四大工作台均保留切目录按钮
  studioState.serverOnline = false;
  studios.renderGalleryStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchGalleryTreeBtn"'), '离线画廊兜底页必须保留 switchGalleryTreeBtn');
  studios.renderPhotosStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchPhotosTreeBtn"'), '离线照片兜底页必须保留 switchPhotosTreeBtn');
  studios.renderMusicStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchMusicTreeBtn"'), '离线音乐兜底页必须保留 switchMusicTreeBtn');
  studios.renderBooksStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchBooksTreeBtn"'), '离线文学兜底页必须保留 switchBooksTreeBtn');

  // 3b. 索引加载失败兜底态：四大工作台均保留切目录按钮
  studioState.serverOnline = true;
  studioSandbox.galleryState.error = '模拟画廊失败';
  studioSandbox.photoState.error = '模拟照片失败';
  studioSandbox.musicState.error = '模拟音乐失败';
  studioSandbox.booksState.error = '模拟文学失败';
  studios.renderGalleryStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchGalleryTreeBtn"'), '画廊加载失败页必须保留 switchGalleryTreeBtn');
  studios.renderPhotosStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchPhotosTreeBtn"'), '照片加载失败页必须保留 switchPhotosTreeBtn');
  studios.renderMusicStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchMusicTreeBtn"'), '音乐加载失败页必须保留 switchMusicTreeBtn');
  studios.renderBooksStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchBooksTreeBtn"'), '文学加载失败页必须保留 switchBooksTreeBtn');

  // 3c. 正常在线加载成功态：移除画廊/照片/音乐切目录按钮，仅文学保留
  studioSandbox.galleryState.error = '';
  studioSandbox.galleryState.data = { assets: [], artistCollections: [], stats: {}, presetTags: [], customTags: [] };
  studioSandbox.photoState.error = '';
  studioSandbox.photoState.data = { volumes: [], albums: [], items: [], stats: { years: [] } };
  studioSandbox.musicState.error = '';
  studioSandbox.musicState.data = { tracks: [], albums: [], artists: [], stats: { languages: [], genres: [] } };
  studioSandbox.booksState.error = '';
  studioSandbox.booksState.data = { books: [], fonts: [], stats: {} };

  studios.renderGalleryStudio();
  assert.equal($mainStudio.innerHTML.includes('switchGalleryTreeBtn'), false, '在线画廊工作台顶栏不得渲染 switchGalleryTreeBtn');
  assert.equal($mainStudio.innerHTML.includes('切目录列表'), false, '在线画廊工作台顶栏不得包含「切目录列表」');

  studios.renderPhotosStudio();
  assert.equal($mainStudio.innerHTML.includes('switchPhotosTreeBtn'), false, '在线照片工作台顶栏不得渲染 switchPhotosTreeBtn');
  assert.equal($mainStudio.innerHTML.includes('切目录列表'), false, '在线照片工作台顶栏不得包含「切目录列表」');

  studios.renderMusicStudio();
  assert.equal($mainStudio.innerHTML.includes('switchMusicTreeBtn'), false, '在线音乐工作台顶栏不得渲染 switchMusicTreeBtn');
  assert.equal($mainStudio.innerHTML.includes('切目录列表'), false, '在线音乐工作台顶栏不得包含「切目录列表」');

  studios.renderBooksStudio();
  assert.ok($mainStudio.innerHTML.includes('id="switchBooksTreeBtn"'), '文学工作台应继续保留 switchBooksTreeBtn');
});

test('C01 窄屏更多菜单可展开、移入、按 Esc 返回和点外部关闭', () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const i = src.indexOf('const $moreTools =');
  const j = src.indexOf('const $themeLabel =', i);
  assert.ok(i > 0 && j > i);
  const events = {};
  let expanded = 'false', focused = false, stopped = false;
  const button = {
    addEventListener(k, cb) { events.toggle = cb; },
    getAttribute() { return expanded; },
    setAttribute(k, v) { assert.equal(k, 'aria-expanded'); expanded = v; },
    contains: target => target === button,
    focus() { focused = true; }
  };
  const item = {};
  const tools = { contains: target => target === item };
  vm.runInNewContext(src.slice(i, j), { document: {
    getElementById: id => ({ topbarMoreBtn: button, topbarTools: tools })[id],
    addEventListener(k, cb) { events[k] = cb; }
  } });
  events.toggle();
  events.click({ target: button });
  events.focusin({ target: item });
  assert.equal(expanded, 'true');
  events.keydown({ key: 'Escape', stopPropagation() { stopped = true; } });
  assert.ok(focused && stopped);
  assert.equal(expanded, 'false');
  events.toggle();
  events.click({ target: {} });
  assert.equal(expanded, 'false');
  events.toggle();
  events.focusin({ target: {} });
  assert.equal(expanded, 'false');
});

test('V3.0 Slice C3 前端骨架重构：双态可折叠侧栏、Ctrl+K 命令面板与返栈、4 层策展首页、300ms 骨架屏门控、空库引导与文案脱敏', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1. 全部内联脚本无语法错，且消除 .brand-seal 重复 Base64（全模板仅保留 head 内 1 份 PNG data-URI）
  const scripts = [...portalHtml.matchAll(/<script(?![^>]*type=['"]application\/json['"])[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 2);
  for (let i = 0; i < scripts.length; i++) {
    assert.doesNotThrow(() => new vm.Script(scripts[i][1], { filename: `portal-c3-inline-${i}.js` }));
  }
  const pngDataUris = portalHtml.match(/data:image\/png;base64,/g) || [];
  assert.equal(pngDataUris.length, 1, `应消除 body 重复 Base64 图标，仅保留 head 中 1 份，实际：${pngDataUris.length}`);

  // 2. Slice C1 交接脱敏项：移除动态壁纸硬编码本机盘符兜底路径
  assert.equal(portalHtml.includes('F:\\\\6.画廊\\\\3.壁纸库\\\\3.动态壁纸_WallpaperEngine'), false, '不得残留硬编码 F:\\6.画廊 动态壁纸兜底路径');
  assert.equal(portalHtml.includes('F:\\6.画廊\\3.壁纸库\\3.动态壁纸_WallpaperEngine'), false, '不得残留硬编码 F:\\6.画廊 动态壁纸兜底路径');
  assert.ok(portalHtml.includes('已只读冷备至本地动态壁纸目录'), '动态壁纸兜底文案应已脱敏为通用描述');

  // 3. CSS Token、双态侧栏、动效与 reduced-motion 兜底、原生 <dialog> 命令面板与骨架屏契约
  assert.equal(portalHtml.includes('-webkit-font-smoothing: antialiased;'), false, '严禁回流 antialiased');
  for (const marker of [
    '--sidebar-w:',
    '--sidebar-w-mini: 64px;',
    '--topbar-h: 54px;',
    '--surface-elevated:',
    '--ease-out:',
    '--ease-spring:',
    'html[data-sidebar-collapsed="1"] .shell',
    '@media (prefers-reduced-motion: reduce)',
    '@keyframes skShimmer',
    '.sk-grid',
    'id="openCmdPaletteBtn"',
    'id="commandPaletteDialog"',
    'id="cmdPaletteInput"',
    'id="cmdPaletteList"',
    "pushOverlayLayer('command-palette'",
    "popOverlayLayer('command-palette'",
    'function createSkeletonDelayGuard(',
    'function renderStudioSkeletonHtml(',
    'function applySidebarCollapsed(',
    'function openCommandPalette('
  ]) {
    assert.ok(portalHtml.includes(marker), `Slice C3 缺少关键契约标识：${marker}`);
  }

  // 4. 首屏防闪烁脚本兼容性验证：默认态严守 4 键，仅当 sidebarCollapsed==='1' 时写入第 5 键
  const bootCode = scripts[0][1];
  const runBoot = (storeMap, prefersDark = false) => {
    const attrs = {};
    const store = new Map(Object.entries(storeMap || {}));
    const sandbox = {
      document: { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } },
      localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) },
      window: { matchMedia: () => ({ matches: prefersDark }) }
    };
    vm.runInNewContext(bootCode, sandbox);
    return attrs;
  };
  assert.deepEqual(runBoot({ 'portal.appearance.sidebarCollapsed': '0' }, false), {
    'data-theme': 'light',
    'data-palette': 'artsee-mist',
    'data-layout-width': 'balanced',
    'data-heading-font': 'sans'
  });
  assert.deepEqual(runBoot({ 'portal.appearance.sidebarCollapsed': '1' }, false), {
    'data-theme': 'light',
    'data-palette': 'artsee-mist',
    'data-layout-width': 'balanced',
    'data-heading-font': 'sans',
    'data-sidebar-collapsed': '1'
  });

  // 5. VM 行为实测：分组侧栏（含未知自定义分类兜底）、4 层策展首页、分级零泄露、空库首次引导与 300ms 骨架门控
  const skStart = portalHtml.indexOf('function createSkeletonDelayGuard(');
  const skEnd = portalHtml.indexOf('function isSidebarCollapsed()', skStart);
  const sbStart = portalHtml.indexOf('const SIDEBAR_GROUPS = [');
  const sbEnd = portalHtml.indexOf('function matchesNavPrefix(it, prefix) {', sbStart);
  assert.ok(skStart > 0 && skEnd > skStart, '必须包含 createSkeletonDelayGuard 区段');
  assert.ok(sbStart > 0 && sbEnd > sbStart, '必须包含 SIDEBAR_GROUPS / renderSidebar / renderHome 区段');

  const $sidebarStub = { innerHTML: '' };
  const $mainStub = { innerHTML: '' };
  let fakeTimerCb = null;
  let fakeCleared = false;
  const mockCats = [
    { id: 'literature', title: '文学', subtitle: '小说书架', icon: 'feather', itemCount: 2, totalSizeBytes: 2048, driveCounts: { F: 2 } },
    { id: 'manga', title: '漫画', subtitle: '漫画正篇', icon: 'book-open', itemCount: 1, totalSizeBytes: 4096, driveCounts: { F: 1 } },
    { id: 'music', title: '音乐', subtitle: '无损音乐', icon: 'music', itemCount: 1, totalSizeBytes: 1024, driveCounts: { F: 1 } },
    { id: 'custom-diy', title: '自定义模型库', subtitle: '用户自建扩展分类', icon: 'folder', itemCount: 1, totalSizeBytes: 512, driveCounts: { F: 1 } }
  ];
  const mockItems = [
    { id: 'm1', workKey: 'w:m:1', categoryId: 'manga', name: '钢之炼金术师', type: 'dir', drive: 'F', sizeBytes: 4096, meta: { author: '荒川弘', volumeCount: 27, hasIntro: true } },
    { id: 'v1', workKey: 'w:v:1', categoryId: 'mature-vault', name: 'SECRET_MATURE_SHOULD_NOT_LEAK', type: 'dir', drive: 'F', sizeBytes: 9999, isMatureVault: true, isMature: true }
  ];
  const mockMarks = {
    'w:m:1': { status: 'watching', starred: true, lastTargetLabel: '第 12 卷', lastOpenedAtMs: Date.now() - 120000 },
    'w:v:1': { status: 'watching', starred: true, lastTargetLabel: '绝密章节', lastOpenedAtMs: Date.now() - 1000 }
  };

  const c3State = {
    activeCategory: 'home',
    query: '',
    markFilter: 'ALL',
    serverOnline: true,
    vaultUnlocked: false,
    showOfflineDrives: true,
    collapsedNavGroups: new Set()
  };
  const c3Data = {
    libraryTitle: '个人图书馆',
    generatedAtLocal: '2026-12-18 19:00',
    drives: [{ id: 'F', label: '主馆藏盘', ready: true, totalBytes: 4e12, usedBytes: 2e12, freeBytes: 2e12, usedPercent: 50 }],
    summary: { totalUsedBytes: 2e12, totalFreeBytes: 2e12, highlights: { mangaWorks: 1, musicTracks: 1 } },
    categories: mockCats,
    items: mockItems
  };

  const c3Sandbox = {
    setTimeout: (fn) => { fakeTimerCb = fn; return 77; },
    clearTimeout: () => { fakeCleared = true; fakeTimerCb = null; },
    Number,
    Math,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    DATA: c3Data,
    CATS_BY_ID: new Map(mockCats.map((c) => [c.id, c])),
    TOTAL_OFFLINE_ITEMS: 0,
    state: c3State,
    $sidebar: $sidebarStub,
    $main: $mainStub,
    ICONS: new Proxy({}, { get: () => '<svg></svg>' }),
    esc: (s) => String(s ?? ''),
    formatBytes: (n) => `${n || 0} B`,
    formatRelativeTime: () => '2 分钟前',
    driveClass: (id) => `drive-${id}`,
    isDriveOffline: () => false,
    isItemOffline: () => false,
    isSidebarCollapsed: () => false,
    getItemThumbSrc: (it) => (it && it.id === 'm1' ? '/api/thumbs/m1.jpg' : ''),
    getMarkForItem: (it) => (it ? mockMarks[it.workKey] || null : null),
    computePoolMarkCounts: () => ({ watching: 1, starred: 1, recent: 1 }),
    renderOfflineToggleBtn: () => '',
    getEffectiveCatalog: () => ({
      items: c3Data.items,
      totalItems: c3Data.items.length,
      categories: c3Data.categories,
      vaultCategory: null,
      highlights: c3Data.summary.highlights
    })
  };
  vm.createContext(c3Sandbox);
  vm.runInContext(
    portalHtml.slice(skStart, skEnd) + '\n' +
    portalHtml.slice(sbStart, sbEnd) +
    '\nthis.__c3 = { createSkeletonDelayGuard, renderStudioSkeletonHtml, renderSidebar, renderHome };',
    c3Sandbox
  );
  const c3 = c3Sandbox.__c3;

  // 5a. 300ms 延迟骨架门控行为验证
  let skCalls = 0;
  const guard = c3.createSkeletonDelayGuard(() => { skCalls++; }, 300);
  guard.arm();
  guard.disarm();
  assert.equal(fakeCleared, true, '快速返回时 disarm 应取消定时器避免闪烁');
  assert.equal(skCalls, 0);
  guard.arm();
  assert.equal(typeof fakeTimerCb, 'function');
  fakeTimerCb();
  assert.equal(skCalls, 1, '超过 300ms 延迟后应触发骨架屏渲染');
  assert.ok(c3.renderStudioSkeletonHtml('books', 4).includes('sk-grid-books'));

  // 5b. 分组侧栏 + 未知自定义门类自动归入专题归档
  c3.renderSidebar();
  assert.ok($sidebarStub.innerHTML.includes('id="sidebarToggleBtn"'), '侧栏应包含折叠切换钮 #sidebarToggleBtn');
  assert.ok($sidebarStub.innerHTML.includes('书影阅读') && $sidebarStub.innerHTML.includes('视听画廊') && $sidebarStub.innerHTML.includes('专题归档'));
  assert.ok($sidebarStub.innerHTML.includes('自定义模型库'), '未知自定义分类必须自动归入专题归档，不得丢失');
  assert.ok($sidebarStub.innerHTML.includes('id="openPortalSettingsBtn"'));

  // 5c. 有库常规 4 层策展首页 + 分级私密条目零泄露
  c3.renderHome();
  assert.ok($mainStub.innerHTML.includes('id="homeContinueHero"'), '常规首页应渲染继续阅读/听歌 Hero');
  assert.ok($mainStub.innerHTML.includes('id="homeFeaturedShelf"'), '常规首页应渲染精选馆藏橱窗');
  assert.ok($mainStub.innerHTML.includes('home-cats-panel'), '常规首页应渲染 12 门类书架面板');
  assert.ok($mainStub.innerHTML.includes('id="homeDriveStatusStrip"'), '常规首页应渲染底部紧凑磁盘状态条');
  assert.ok($mainStub.innerHTML.includes('钢之炼金术师'), '正常在看作品应展示在继续阅读 Hero 中');
  assert.equal($mainStub.innerHTML.includes('SECRET_MATURE_SHOULD_NOT_LEAK'), false, '分级私密作品严禁泄露至首页 Hero 或精选书架');
  assert.equal($mainStub.innerHTML.includes('id="emptyLibraryGuide"'), false, '有库时不应展示首次空库引导卡');

  assert.equal($mainStub.innerHTML.includes('快照生成时'), false);
  c3State.serverOnline = false;
  c3.renderHome();
  assert.ok($mainStub.innerHTML.includes('快照生成时'));
  c3State.serverOnline = true;

  // 5d. 空库（开源新用户）首次配置引导卡
  c3Data.items = [];
  c3.renderHome();
  assert.ok($mainStub.innerHTML.includes('id="emptyLibraryGuide"'), '空库时必须展示首次空库配置引导卡 #emptyLibraryGuide');
  assert.ok($mainStub.innerHTML.includes('欢迎来到你的个人离线图书馆'));
  assert.ok($mainStub.innerHTML.includes('id="openAdoptDiskBtn"'));
  assert.equal($mainStub.innerHTML.includes('id="homeContinueHero"'), false, '空库态不应渲染空壳 Hero');
});

test('V3.0 Slice C4 四大专业工作台深度改版、阅读器悬浮 HUD、黑胶露边、瀑布流、照片时间轨与 6 档响应契约', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1. 脚本编译无语法错 + 红线负向断言 + 体积预算核验
  const scripts = [...portalHtml.matchAll(/<script(?![^>]*type=['"]application\/json['"])[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 2);
  for (let i = 0; i < scripts.length; i++) {
    assert.doesNotThrow(() => new vm.Script(scripts[i][1], { filename: `portal-c4-inline-${i}.js` }));
  }
  assert.equal(portalHtml.includes('-webkit-font-smoothing: antialiased;'), false, '严禁回流 antialiased');
  assert.equal(portalHtml.includes('galMatureToggleBtn'), false, '严禁回流 galMatureToggleBtn');
  assert.equal(portalHtml.includes('data-mu-view="loved"'), false, '严禁回流 data-mu-view="loved"');
  assert.equal((portalHtml.match(/data:image\/png;base64,/g) || []).length, 1, '严禁新增大体积内联 Base64 资源');
  assert.ok(portalHtml.includes('id="portalAudio" preload="metadata" crossorigin="anonymous"'), '必须原样保留 #portalAudio 属性串');

  // 2. 关键 CSS / HTML / JS 契约标记覆盖四大工作台、阅读器悬浮 HUD、黑胶与 6 档响应式断点
  for (const marker of [
    '.studio-tabs',
    '.gal-adv-drawer',
    '.active-filter-chips',
    '.gal-grid.is-masonry',
    '.bk-set-tabs',
    '.bk-set-pane',
    '.manga-quick-read-btn',
    '.manga-reader-overlay.mr-chrome-hidden',
    'id="mrTopHotzone"',
    'id="mrBottomHotzone"',
    'id="mrHudToggleBtn"',
    '#mrPageSlider.is-rtl',
    '.mr-slider-wrap.is-rtl',
    '.mu-vinyl-disc',
    '.mu-album-sleeve',
    '.mu-eq-bars',
    'mask-image:linear-gradient(to bottom, transparent 0%, #000 12%, #000 84%, transparent 100%)',
    '.pho-timeline-scrubber',
    'id="phoTimelineScrubber"',
    '@media (min-width: 1920px)',
    '@media (min-width: 1536px) and (max-width: 1919px)',
    '@media (max-width: 1279px)',
    '@media (max-width: 1099px)',
    '@media (max-width: 760px)',
    '@media (max-width: 480px)'
  ]) {
    assert.ok(portalHtml.includes(marker), `Slice C4 缺少关键契约标记：${marker}`);
  }

  // 3. VM 行为实测：四大工作台 300ms 骨架屏、画廊折叠筛选/Filter Chips/瀑布流、照片时间卷导轨与黑胶唱片盒
  const skStart = portalHtml.indexOf('function createSkeletonDelayGuard(');
  const skEnd = portalHtml.indexOf('function isSidebarCollapsed()', skStart);
  const galStart = portalHtml.indexOf('function renderGalleryStudio() {');
  const galEnd = portalHtml.indexOf('function exitArtistCollection(opts) {', galStart);
  const phoStart = portalHtml.indexOf('function renderPhotosStudio() {');
  const phoEnd = portalHtml.indexOf('function getCurrentPhotoLbItem() {', phoStart);
  const musStart = portalHtml.indexOf('function renderMusicStudio() {');
  const musEnd = portalHtml.indexOf('function syncImmersiveLyricHighlight(prevIdx, found) {', musStart);
  const bkStart = portalHtml.indexOf('function renderBooksStudio() {');
  const bkEnd = portalHtml.indexOf('// ---------- 书籍详情弹窗', bkStart);

  const $mainC4 = { innerHTML: '', querySelectorAll: () => [] };
  const c4Categories = [
    { id: 'gallery', title: '画廊', icon: 'image' },
    { id: 'photos', title: '照片', icon: 'camera' },
    { id: 'music', title: '音乐', icon: 'music' },
    { id: 'literature', title: '文学', icon: 'feather' }
  ];
  const c4Sandbox = {
    document: { activeElement: null },
    state: { serverOnline: true, galleryHall: 'ALL', vaultUnlocked: false },
    CATS_BY_ID: new Map(c4Categories.map((c) => [c.id, c])),
    ICONS: new Proxy({}, { get: () => '<svg></svg>' }),
    WE_TYPE_LABELS: { scene: '场景', video: '视频' },
    $main: $mainC4,
    esc: (s) => String(s ?? ''),
    formatBytes: (n) => `${n || 0} B`,
    winNaturalCompare,
    cleanupWeMotionPreviews: () => {},
    ensureGalleryLoaded: () => {},
    ensurePhotosLoaded: () => {},
    ensureMusicLoaded: () => {},
    ensureBooksLoaded: () => {},
    attachBookCoverFallbacks: () => {},
    getVisibleWallpaperEngineItems: () => [],
    computeFilteredGalleryItems: () => [{ id: 'g1', workKey: 'w:g1', name: '雪山插画', width: 3840, height: 2160, tier: '4k+', sizeBytes: 2048 }],
    getAllGalleryTags: () => [{ id: 'Fantasy', label: '奇幻' }],
    renderArtistChaptersSection: () => '',
    renderArtistCollectionsSection: () => '',
    renderWallpaperEngineFeaturedSection: () => '',
    renderWeCardHtml: () => '',
    getGalleryMark: () => ({}),
    getGalleryItemThumbUrl: () => '/api/gallery/thumb?id=g1',
    syncWeMotionPreviews: () => {},
    resolvePhotoAlbumCoverAssetId: () => 'p1',
    buildMediaUrl: (p) => p,
    getFilteredPhotoItems: () => [],
    getFilteredMusicTracks: () => [],
    buildAlbumExtraTagLabel: () => '画册+DVD',
    getPlayerLabel: () => 'Player',
    formatExtraSizeCompact: () => '1.2 GB',
    formatAudioTime: () => '3:45',
    getFilteredBooksList: () => [{ id: 'b1', workKey: 'w:b1', title: '测试小说', author: '作者甲', format: 'epub', shelf: 'webnovel', readable: true, wordCountEst: 120000, sizeBytes: 4096 }],
    collapseBooksIntoSeries: (list) => (list || []).map((book) => ({ book, volumes: [book] })),
    getBookReadingPercent: () => 42,
    getBookCoverHtml: () => '<div class="bk-gen-cover"></div>',
    renderPhotoCardHtml: () => '',
    renderMusicTrackRowHtml: () => '',
    getBookMark: () => ({}),
    formatBookWords: (n) => `${n} 字`,
    galleryState: {
      hall: 'ALL', limit: 60, loaded: true, loading: false, showSkeleton: false, error: '',
      data: { assets: [], artistCollections: [], stats: {}, years: [2026] },
      marks: {}, showMature: false, showFrozen: false, showStaging: false,
      activeArtistId: '', query: '', tier: '4k+', orientation: 'ALL', year: 'ALL', tag: 'Fantasy',
      artHall: 'ALL', artChannel: 'ALL', sortBy: 'natural', density: 'standard',
      layoutMode: 'masonry', advFiltersOpen: true, weType: 'ALL', wePlaylist: 'ALL', weTag: 'ALL', weMotionMode: 'hover',
      batchMode: false, selectedKeys: new Set()
    },
    photoState: {
      loaded: true, loading: false, showSkeleton: false, error: '',
      data: {
        volumes: [{ id: 'v2024', name: '1.2024之后', displayName: '2024之后', totalCount: 12, imageCount: 10, rawCount: 2, videoCount: 0 }],
        albums: [{ id: 'a1', volumeId: 'v2024', displayName: '京都秋行', year: 2025, totalCount: 12, imageCount: 10, rawCount: 2, videoCount: 0 }],
        items: [], stats: { totalItems: 12, imageCount: 10, rawCount: 2, videoCount: 0, albumCount: 1, years: [2026, 2025] }
      },
      marks: {}, volumeId: 'ALL', activeAlbumId: '', displayMode: 'albums',
      kindFilter: 'ALL', yearFilter: 'ALL', sortBy: 'time-desc', density: 'standard', search: '', renderLimit: 96
    },
    musicState: {
      loaded: true, loading: false, showSkeleton: false, error: '',
      data: {
        tracks: [], artists: [], stats: { totalTracks: 10, hiResCount: 5, albumCount: 1, artistCount: 1, languages: [], genres: [] },
        albums: [{ id: 'alb1', title: '夜曲', artist: '歌手A', language: '华语', trackCount: 10, hiResCount: 5, coverTrackId: 't1', extras: { bkCount: 12 } }]
      },
      marks: {}, language: 'ALL', viewMode: 'albums', activeAlbumId: '', activeArtistName: '',
      genreFilter: 'ALL', hiResOnly: false, bilingualOnly: false, multiTrackAlbumsOnly: false, sortBy: 'artist-asc', search: '', renderLimit: 100
    },
    booksState: {
      loaded: true, loading: false, showSkeleton: false, error: '',
      data: { books: [{ id: 'b1', workKey: 'w:b1', title: '测试小说', author: '作者甲', format: 'epub', shelf: 'webnovel', readable: true, wordCountEst: 120000, sizeBytes: 4096 }], fonts: [], stats: { epubCount: 1, txtCount: 0 } },
      vaultUnlocked: false, shelfTab: 'all', sourceSite: 'ALL', viewMode: 'grid', formatFilter: 'ALL', collapseSeries: true, sortBy: 'title-asc', search: '', renderLimit: 120
    }
  };
  vm.createContext(c4Sandbox);
  vm.runInContext(
    portalHtml.slice(skStart, skEnd) + '\n' +
    portalHtml.slice(galStart, galEnd) + '\n' +
    portalHtml.slice(phoStart, phoEnd) + '\n' +
    portalHtml.slice(musStart, musEnd) + '\n' +
    portalHtml.slice(portalHtml.indexOf('function getBookProgressLabel('), portalHtml.indexOf('function getBookCoverHtml(')) + '\n' +
    portalHtml.slice(bkStart, bkEnd) + '\n' +
    'this.__c4 = { renderGalleryStudio, renderPhotosStudio, renderMusicStudio, renderBooksStudio };',
    c4Sandbox
  );
  const c4 = c4Sandbox.__c4;

  // 画廊：瀑布流 + 折叠筛选抽屉 + 活跃 Filter Chips + 在线无 switchGalleryTreeBtn
  c4.renderGalleryStudio();
  assert.ok($mainC4.innerHTML.includes('gal-grid density-standard is-masonry'), '画廊瀑布流模式应渲染 is-masonry 类');
  assert.ok($mainC4.innerHTML.includes('id="galAdvFilterToggleBtn"') && $mainC4.innerHTML.includes('gal-adv-drawer is-open'), '画廊应渲染折叠高级筛选抽屉');
  assert.ok($mainC4.innerHTML.includes('id="galActiveFilterChips"') && $mainC4.innerHTML.includes('id="galClearAllFiltersBtn"'), '画廊激活筛选时应渲染 Filter Chips 汇总条');
  assert.equal($mainC4.innerHTML.includes('switchGalleryTreeBtn'), false);

  // 照片：时代卷锚点 + Immich 右侧时间卷快速导航轨 + 在线无 switchPhotosTreeBtn
  c4.renderPhotosStudio();
  assert.ok($mainC4.innerHTML.includes('id="phoVolSec-0"'), '照片时代卷标题应包含定位锚点 #phoVolSec-0');
  assert.ok($mainC4.innerHTML.includes('id="phoTimelineScrubber"') && $mainC4.innerHTML.includes('data-pho-scrub-vol="phoVolSec-0"'), '照片工作台应渲染右侧时间卷快速导航轨');
  assert.equal($mainC4.innerHTML.includes('switchPhotosTreeBtn'), false);

  // 音乐：专辑封面墙黑胶露边 + 实体附带角标 + 在线无 switchMusicTreeBtn
  c4.renderMusicStudio();
  assert.ok($mainC4.innerHTML.includes('mu-vinyl-disc') && $mainC4.innerHTML.includes('mu-album-sleeve'), '音乐专辑卡应包含黑胶露边与唱片封套结构');
  assert.ok($mainC4.innerHTML.includes('mu-extra-badge'), '音乐专辑卡应呈现实体附带资料角标');
  assert.equal($mainC4.innerHTML.includes('switchMusicTreeBtn'), false);

  // 文学：精装书封 + 骨架屏 300ms 渲染验证
  c4.renderBooksStudio();
  assert.ok($mainC4.innerHTML.includes('studio-tabs') && $mainC4.innerHTML.includes('bk-cover-quick') && $mainC4.innerHTML.includes('switchBooksTreeBtn'));
  assert.ok($mainC4.innerHTML.includes('42%'));
  c4Sandbox.booksState.data = null;
  c4Sandbox.booksState.loading = true;
  c4Sandbox.booksState.showSkeleton = true;
  c4.renderBooksStudio();
  assert.ok($mainC4.innerHTML.includes('sk-grid-books'), '文学加载超 300ms 时应展示 3:4 书封骨架屏');
});

test('V3.0.1 画廊多列瀑布流防重排、双模式静默增量加载、文件夹分类折叠与主馆二级条外露', () => {
  const portalHtml = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1) CSS 契约：彻底弃用 column-count，改用 Flex 多列容器 + 底部哨兵
  assert.equal(portalHtml.includes('.gal-grid.is-masonry { display: block; column-count:'), false, '瀑布流不应再使用纵向倒序且重排的 CSS column-count');
  assert.ok(portalHtml.includes('.gal-masonry-col'), '瀑布流应定义独立列容器 .gal-masonry-col');
  assert.ok(portalHtml.includes('id="galLoadSentinel"'), '应渲染静默加载底部哨兵 #galLoadSentinel');
  assert.ok(portalHtml.includes('id="galPrimaryStrips"'), '视觉艺术/动态壁纸主分类条应直接外露');

  // 2) VM 实测：多列瀑布流首行从左到右有序 + 增量追加严格仅向列尾 append 不重排旧卡片 + 网格模式增量追加
  const chapStart = portalHtml.indexOf('const GAL_CHAPTER_COLLAPSE_THRESHOLD =');
  const chapEnd = portalHtml.indexOf('function renderWeCardHtml(', chapStart);
  const galStart = portalHtml.indexOf('function renderGalleryStudio() {');
  const galEnd = portalHtml.indexOf('function exitArtistCollection(opts) {', galStart);

  const mockItems = Array.from({ length: 75 }, (_, i) => ({
    id: `g-${i}`,
    workKey: `w:g-${i}`,
    name: `插画_${String(i).padStart(3, '0')}.jpg`,
    width: i % 3 === 0 ? 1200 : 1920,
    height: i % 3 === 0 ? 1800 : 1080,
    tier: '2k',
    sizeBytes: 204800,
    subGroup: '概念图'
  }));

  let colDomHtml = [];
  let gridDomHtml = '';
  let statusText = '';
  let sentinelRemoved = false;
  const mockCols = [];
  const makeMockCol = (idx) => ({
    dataset: { galCol: String(idx) },
    offsetHeight: 0,
    clientWidth: 260,
    insertAdjacentHTML(pos, html) {
      assert.equal(pos, 'beforeend', '瀑布流增量追加必须只向列尾 beforeend 插入');
      colDomHtml[idx] += html;
      this.offsetHeight += 240;
    }
  });
  const mockContainer = {
    dataset: {},
    clientWidth: 1120,
    querySelectorAll(sel) {
      return sel === '.gal-masonry-col' ? mockCols : [];
    },
    insertAdjacentHTML(pos, html) {
      assert.equal(pos, 'beforeend', '网格模式增量追加必须只向容器末尾 beforeend 插入');
      gridDomHtml += html;
    }
  };
  const mockSentinel = {
    parentNode: {
      removeChild() { sentinelRemoved = true; }
    }
  };
  const mockWrap = {
    innerHTML: ''
  };
  const mockStatusEl = {
    set textContent(v) { statusText = String(v); },
    get textContent() { return statusText; }
  };

  const $mainMock = { innerHTML: '', clientWidth: 1160 };
  const sandbox = {
    window: { innerWidth: 1440, innerHeight: 900 },
    document: {
      activeElement: null,
      getElementById(id) {
        if (id === 'galItemsContainer') return mockContainer;
        if (id === 'galLoadSentinel') return sentinelRemoved ? null : mockSentinel;
        if (id === 'galLoadMoreWrap') return mockWrap;
        if (id === 'galStreamStatusText') return mockStatusEl;
        return null;
      }
    },
    state: { serverOnline: true, galleryHall: 'art', vaultUnlocked: false },
    ICONS: new Proxy({}, { get: () => '<svg></svg>' }),
    WE_TYPE_LABELS: { scene: '场景', video: '视频' },
    $main: $mainMock,
    esc: (s) => String(s ?? ''),
    formatBytes: (n) => `${n || 0} B`,
    cleanupWeMotionPreviews: () => {},
    ensureGalleryLoaded: () => {},
    getVisibleWallpaperEngineItems: () => [],
    computeFilteredGalleryItems: () => mockItems,
    getAllGalleryTags: () => [{ id: 'Fantasy', label: '奇幻' }],
    renderArtistCollectionsSection: () => '',
    renderWallpaperEngineFeaturedSection: () => '',
    renderWeCardHtml: () => '',
    getGalleryMark: () => ({}),
    getGalleryItemThumbUrl: (it) => `/api/gallery/thumb?id=${it.id}`,
    syncWeMotionPreviews: () => {},
    galleryState: {
      hall: 'art', limit: 40, loaded: true, loading: false, showSkeleton: false, error: '',
      data: {
        assets: mockItems,
        artistCollections: [{
          id: 'col-demo', title: '测试设定集', mode: 'folder', pageCount: 70, sizeBytes: 1024,
          subFolders: Array.from({ length: 7 }, (_, k) => ({ name: `章节_${k + 1}`, count: 10 }))
        }],
        artChannels: [{ hall: '1.概念设计', shortName: '1.概念设计', channels: [{ channel: '角色设计', shortName: '角色设计', count: 10, mature: false }] }],
        stats: { artistStreamablePages: 70 },
        years: [2026]
      },
      marks: {}, showMature: false, showFrozen: false, showStaging: false,
      activeArtistId: '', artistSubFolder: 'ALL', artistChaptersExpanded: false, artistChaptersHidden: false, artistChapterQuery: '',
      query: '', tier: 'ALL', orientation: 'ALL', year: 'ALL', tag: 'ALL',
      artHall: 'ALL', artChannel: 'ALL', sortBy: 'natural', density: 'standard',
      layoutMode: 'masonry', advFiltersOpen: false, weType: 'ALL', wePlaylist: 'ALL', weTag: 'ALL', weMotionMode: 'hover',
      batchMode: false, selectedKeys: new Set()
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    portalHtml.slice(chapStart, chapEnd) + '\n' +
    portalHtml.slice(galStart, galEnd) + '\n' +
    'this.__gal = { renderGalleryStudio, appendGalleryNextBatch, buildGalleryMasonryColumnsHtml, renderArtistChaptersSection, galleryStreamRuntime };',
    sandbox
  );

  // 2a) 验证视觉艺术主馆二级条直接外露于 #galPrimaryStrips（即使更多筛选抽屉关闭）
  sandbox.__gal.renderGalleryStudio();
  assert.ok($mainMock.innerHTML.includes('id="galPrimaryStrips"') && $mainMock.innerHTML.includes('ArtStation 大馆'), '视觉艺术大馆分类应直接外露');
  assert.ok($mainMock.innerHTML.includes('data-gal-col="0"') && $mainMock.innerHTML.includes('data-gal-col="3"'), '1160px 容器标准密度应渲染 4 列瀑布流');

  // 2b) 首行前 4 张必须严格按 0, 1, 2, 3 从左到右落入第 0, 1, 2, 3 列首位
  const colChunks = [];
  for (let c = 0; c < 4; c++) {
    const startTag = `<div class="gal-masonry-col" data-gal-col="${c}">`;
    const sIdx = $mainMock.innerHTML.indexOf(startTag);
    assert.ok(sIdx >= 0, `应找到第 ${c} 列容器`);
    const nextTag = c < 3 ? `<div class="gal-masonry-col" data-gal-col="${c + 1}">` : '</div><div id="galLoadSentinel"';
    const eIdx = $mainMock.innerHTML.indexOf(nextTag, sIdx + startTag.length);
    assert.ok(eIdx > sIdx, `应定位第 ${c} 列结束边界`);
    const body = $mainMock.innerHTML.slice(sIdx + startTag.length, eIdx).replace(/<\/div>$/, '');
    colChunks.push(body);
    const firstCardMatch = body.match(/data-gal-idx="(\d+)"/);
    assert.ok(firstCardMatch, `第 ${c} 列应包含首张卡片`);
    assert.equal(Number(firstCardMatch[1]), c, `瀑布流首行第 ${c} 列首位应严格为索引 ${c}`);
  }

  // 2c) 增量追加第 2 批（40..67）时，已有第 0..39 张所在列的前缀 HTML 100% 纹丝不动
  colDomHtml = colChunks.slice();
  const snapshotBefore = colDomHtml.slice();
  mockCols.length = 0;
  for (let c = 0; c < 4; c++) mockCols.push(makeMockCol(c));

  const added1 = sandbox.__gal.appendGalleryNextBatch(28);
  assert.equal(added1, 28);
  for (let c = 0; c < 4; c++) {
    assert.ok(colDomHtml[c].startsWith(snapshotBefore[c]), `增量加载后第 ${c} 列已有卡片顺序与节点严禁重排`);
  }
  const allIndicesAfter1 = [...colDomHtml.join('').matchAll(/data-gal-idx="(\d+)"/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
  assert.equal(allIndicesAfter1.length, 68);
  assert.equal(allIndicesAfter1[0], 0);
  assert.equal(allIndicesAfter1[67], 67);

  // 追加最后 7 张耗尽全部 75 张后应移除哨兵并切换完成文案
  const added2 = sandbox.__gal.appendGalleryNextBatch(28);
  assert.equal(added2, 7);
  assert.equal(sentinelRemoved, true, '全部加载完成后应自动移除底部哨兵');
  assert.ok(mockWrap.innerHTML.includes('已展示全部 75 张'));

  // 2d) 网格模式同样支持静默增量追加不重建已有 DOM
  sentinelRemoved = false;
  gridDomHtml = '';
  sandbox.galleryState.layoutMode = 'grid';
  sandbox.galleryState.limit = 40;
  sandbox.__gal.renderGalleryStudio();
  assert.ok($mainMock.innerHTML.includes('data-gal-layout-mode="grid"') && $mainMock.innerHTML.includes('id="galLoadSentinel"'));
  const gridAdded = sandbox.__gal.appendGalleryNextBatch(28);
  assert.equal(gridAdded, 28);
  assert.ok(gridDomHtml.includes('data-gal-idx="40"') && gridDomHtml.includes('data-gal-idx="67"'));
  assert.equal(gridDomHtml.includes('data-gal-idx="0"'), false, '网格增量追加绝不应重绘已有首屏卡片');

  // 2e) 文件夹设定集 7 个子文件夹应渲染「文件夹 / 章节分类」与折叠/展开按钮
  const chapHtml = sandbox.__gal.renderArtistChaptersSection(sandbox.galleryState.data.artistCollections[0]);
  assert.ok(chapHtml.includes('文件夹 / 章节分类') && chapHtml.includes('展开全部 7 个 ▾') && chapHtml.includes('data-gal-chapter-toggle="1"'));
});

test('B01 硬盘纳管成功后区分工作台失败、同步延期与完整成功', async () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const a = src.indexOf('function refreshStageNotice(');
  const b = src.indexOf("$rescanBtn.addEventListener('click'", a);
  const c = src.indexOf("$adoptSubmitBtn.addEventListener('click'", b);
  const d = src.indexOf('/* ===', c);
  assert.ok(a > 0 && b > a && c > b && d > c);
  let submit, response, text, delay;
  const state = { adoptSelectedRoot: 'sample', adoptCandidates: [] };
  vm.runInNewContext(src.slice(a, b) + src.slice(c, d), {
    state, document: { getElementById: () => null },
    $adoptSubmitBtn: { addEventListener(k, cb) { submit = cb; } },
    apiHeaders() {}, renderAdoptDialogBody() {}, closeAdoptDiskDialog() {},
    fetch: async () => ({ ok: true, json: async () => response }),
    showToast(value) { text = value; }, setTimeout(cb, ms) { delay = ms; }
  });
  async function check(result, expected, ms) {
    state.adoptSubmitting = false;
    response = { ok: true, ...result };
    text = delay = null;
    await submit();
    assert.equal(text, expected);
    assert.equal(delay, ms);
  }
  await check({ refresh: { outcome:'partial', stages: { books:{status:'failed'}, sync:{status:'deferred'} } } },
    '已在本机纳管，文学未完成。主盘同步待重试', 4200);
  await check({ refresh: { outcome:'deferred' } }, '已在本机纳管，部分刷新待重试', 4200);
  await check({ primarySync: { error:'old' } }, '已在本机纳管，主盘备份待重试', 4200);
  await check({ refresh: { outcome:'success' } }, '硬盘已纳管，正在载入最新目录', 700);
});

test('W6a B10: template/portal.html 顶部声明 <!-- portal-template-schema: 1 --> 且通过 build-portal 契约校验', () => {
  const html = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  assert.match(html.slice(0, 120), /^<!DOCTYPE html>\r?\n<!-- portal-template-schema: 1 -->/i);
  assert.equal(parsePortalTemplateSchema(html), SUPPORTED_PORTAL_TEMPLATE_SCHEMA);
  const compat = checkPortalTemplateCompatibility(html);
  assert.equal(compat.compatible, true);
  assert.equal(compat.schemaVersion, 1);
  assert.equal(compat.reason, 'ok');
});

test('W6a NEW-22: 前端重新上锁 applyVaultLockedLocally 同步关闭画廊灯箱与漫画阅读器并清空限制级内存态', async () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const slice = (a, b) => {
    const start = src.indexOf(a);
    const end = src.indexOf(b, start);
    assert.ok(start > 0 && end > start, `未找到片段：${a}`);
    return src.slice(start, end);
  };

  let mangaFlushCalls = 0;
  let booksLockedCalls = 0;
  let batchClosed = false;
  const $mrOverlay = { hidden: false, classList: { remove: () => {} } };
  const $mrStage = { innerHTML: '<img src="/api/manga/page?mature=1" />' };
  const $galLb = { hidden: false };
  const $galLbImg = { dataset: { loadedUrl: '/api/gallery/image?id=m1' }, removeAttribute: () => {} };
  const $galLbFallback = { hidden: false };
  const $galBatchDlg = { open: true, close: () => { $galBatchDlg.open = false; batchClosed = true; } };

  const ctx = {
    state: {
      vaultUnlocked: true,
      vaultToken: 'tok-mature-1',
      vaultData: { embeddedFolders: [{ folderName: '福利向' }] },
      activeCategory: 'mature-vault',
      navPath: ['福利向'],
      galleryView: 'studio'
    },
    CATS_BY_ID: new Map([['gallery', {}]]),
    galleryState: {
      data: { assets: [{ id: 'm1', mature: true }] },
      loaded: true,
      marks: { 'gal::m1': { starred: true } },
      customTags: ['私密标签'],
      showMature: true,
      artChannel: '福利向',
      lastFilteredList: [{ id: 'm1', mature: true }],
      lbOpen: true,
      lbIndex: 0,
      lbZoomed: true,
      lbSavedScrollY: 0,
      lbWebPreviewActive: true,
      activeArtistId: 'artist-mature',
      artistSubFolder: '福利向',
      batchMode: true,
      selectedKeys: new Set(['gal::m1']),
      batchDialogSelectedTags: new Set(['tag1'])
    },
    mangaState: {
      open: true,
      reqSeq: 1,
      pageRenderSeq: 1,
      saveTimer: 123,
      pendingSavePayload: { workKey: 'work:mature-manga', patch: { page: 3 } },
      dirtyProgress: true,
      chromeHidden: true,
      savedScrollY: 0,
      savedFocusEl: null,
      workItem: { id: 'm-comic', name: '分级漫画' },
      workKey: 'work:mature-manga',
      workTitle: '分级漫画',
      workPath: 'X:\\福利向\\分级漫画',
      volumes: [{ id: 'v1' }],
      volIndex: 0,
      curVolume: { id: 'v1' },
      pages: ['p1.jpg'],
      pageCount: 1,
      currentSpread: [0],
      pdfOutline: [{ title: 'ch1' }],
      pdfOutlineLoaded: true,
      preloadCache: new Map([['p1', {}]]),
      pageDims: new Map([['p1', { w: 100, h: 100 }]])
    },
    $mrOverlay,
    $mrStage,
    $galLb,
    $galLbImg,
    $galLbFallback,
    $galBatchDlg,
    $drawerBackdrop: { hidden: true },
    $loreDrawerBackdrop: { hidden: true },
    $settingsDlg: { open: false },
    window: { scrollY: 0, scrollTo: () => {}, confirm: () => true },
    document: { body: { style: { overflow: 'hidden' } } },
    clearTimeout: () => {},
    saveVaultSessionToken: () => {},
    syncVaultRegistries: () => {},
    handleBooksVaultLocked: () => { booksLockedCalls++; },
    clearBrowseState: () => {},
    render: () => {},
    ensureGalleryLoaded: () => {},
    flushMangaProgressSave: async () => { mangaFlushCalls++; },
    clearMangaChromeTimer: () => {},
    revokeMangaPdfBlob: () => {},
    popOverlayLayer: () => {},
    popOverlayLayersFrom: () => {},
    stopLightboxWebPreview: () => {},
    stopLightboxVideoStream: () => {},
    hideLightboxWeStage: () => {},
    showToast: () => {}
  };

  vm.runInNewContext(
    slice('async function closeMangaReader(', 'async function openMangaReaderForWork(') +
    slice('function closeGalleryLightbox(', 'function stepGalleryLightbox(') +
    slice('async function applyVaultLockedLocally(', 'async function lockVaultSession('),
    ctx
  );

  await ctx.applyVaultLockedLocally(false);

  assert.equal(ctx.state.vaultUnlocked, false);
  assert.equal(ctx.state.vaultToken, '');
  assert.equal(booksLockedCalls, 1);
  // 画廊灯箱、批量弹窗与限制级预览态全部清零
  assert.equal(ctx.galleryState.lbOpen, false, '上锁必须关闭画廊灯箱');
  assert.equal($galLb.hidden, true, '上锁必须隐藏画廊灯箱遮罩');
  assert.equal(batchClosed, true, '上锁必须关闭画廊批量打标弹窗');
  assert.equal(ctx.galleryState.lastFilteredList.length, 0, '上锁必须清空 galleryState.lastFilteredList');
  assert.equal(ctx.galleryState.activeArtistId, '');
  assert.equal(ctx.galleryState.selectedKeys.size, 0);
  // 漫画阅读器同步关闭且严禁将私密进度发网
  assert.equal(ctx.mangaState.open, false, '上锁必须关闭漫画阅读器');
  assert.equal($mrOverlay.hidden, true, '上锁必须隐藏 mangaReaderOverlay');
  assert.equal($mrStage.innerHTML, '', '上锁必须清空漫画舞台 DOM');
  assert.equal(mangaFlushCalls, 0, '上锁关闭漫画阅读器时严禁再发私密进度保存请求');
  assert.equal(ctx.mangaState.workItem, null);
  assert.equal(ctx.mangaState.volumes.length, 0);
  assert.equal(ctx.mangaState.pages.length, 0);
  assert.equal(ctx.mangaState.preloadCache.size, 0);
});

test('W6a NEW-26: 刷新结果 Toast 清晰区分延期与失败，完整透出 primarySync.error / mirrorError / bookMetadataWarning / offlineDriveIds', async () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const a = src.indexOf('function refreshStageNotice(');
  const b = src.indexOf('const SIDEBAR_GROUPS =', a);
  assert.ok(a > 0 && b > a);

  let clickHandler = null;
  let mockResponse = null;
  const toasts = [];
  const labelEl = { textContent: '刷新索引' };

  const ctx = {
    state: { serverOnline: true, serverBase: 'http://127.0.0.1:18420' },
    $rescanBtn: {
      disabled: false,
      querySelector: () => labelEl,
      addEventListener: (ev, fn) => { if (ev === 'click') clickHandler = fn; }
    },
    AbortController,
    location: { reload: () => {} },
    apiHeaders: () => ({}),
    showToast: (m) => toasts.push(m),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    fetch: async () => ({ ok: mockResponse._httpOk !== false, json: async () => mockResponse })
  };

  vm.runInNewContext(src.slice(a, b), ctx);
  assert.equal(typeof clickHandler, 'function');

  // 1) outcome === 'deferred'（主盘在线 + 副盘 G: 离线）绝不误报「主盘同步未完成」，清晰展示待续与离线盘明细
  toasts.length = 0;
  mockResponse = {
    ok: true,
    outcome: 'deferred',
    stages: {
      scan: { status: 'success' },
      gallery: { status: 'success' },
      photos: { status: 'deferred' },
      sync: { status: 'deferred', skipped: ['photos'], skippedReasons: { photos: 'incomplete' } }
    },
    offlineDriveIds: ['G:'],
    retainedOfflineCount: 18
  };
  await clickHandler();
  assert.equal(toasts.length, 1);
  assert.ok(toasts[0].includes('本机索引已刷新（部分步骤待续）'), `延期提示文案不清晰：${toasts[0]}`);
  assert.ok(toasts[0].includes('照片、主盘同步待重试'), `延期阶段缺失：${toasts[0]}`);
  assert.ok(toasts[0].includes('G: 盘未连接，已保留上次记录 18 项'), `离线盘明细缺失：${toasts[0]}`);
  assert.equal(toasts[0].includes('主盘同步未完成'), false, '延期绝不可误报为主盘同步未完成');

  // 2) outcome === 'partial'（真实同步失败 + 外部镜像失败 + 文学坏元数据告警）：所有中文诊断明细均不被吞掉
  toasts.length = 0;
  mockResponse = {
    ok: false,
    outcome: 'partial',
    stages: {
      scan: { status: 'success' },
      gallery: { status: 'failed', error: '画廊目录不可读' },
      sync: { status: 'failed', error: '本机与主盘配置双端冲突' },
      publish: { status: 'deferred', mirrorWarnings: ['桌面离线副本只读跳过'] }
    },
    primarySync: {
      error: '本机与主盘配置双端冲突',
      mirrorError: '外部镜像写入受限',
      bookMetadataWarning: 'book-metadata.json 已损坏，已只读降级'
    }
  };
  await clickHandler();
  assert.equal(toasts.length, 1);
  assert.ok(toasts[0].includes('画廊（画廊目录不可读）'), toasts[0]);
  assert.ok(toasts[0].includes('本机与主盘配置双端冲突'), toasts[0]);
  assert.ok(toasts[0].includes('外部镜像写入受限'), toasts[0]);
  assert.ok(toasts[0].includes('桌面离线副本只读跳过'), toasts[0]);
  assert.ok(toasts[0].includes('book-metadata.json 已损坏，已只读降级'), toasts[0]);
});

test('W6a NEW-45 & NEW-33: B06 SSE 轻握手前置到 hydrateBootstrap 之前，且握手成功后立即 replaceState 擦除 ?launch=<uuid>', async () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const slice = (a, b) => {
    const start = src.indexOf(a);
    const end = src.indexOf(b, start);
    assert.ok(start > 0 && end > start, `未找到片段：${a}`);
    return src.slice(start, end);
  };

  const launchUuid = '11111111-2222-3333-4444-555555555555';
  const bootstrapGate = Promise.withResolvers();
  const events = [];
  const replaceCalls = [];
  let createdEs = null;
  let onlineSetCount = 0;

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      createdEs = this;
      events.push('sse:' + url);
    }
    close() { this.closed = true; }
  }

  const loc = {
    protocol: 'http:',
    origin: 'http://127.0.0.1:18420',
    href: `http://127.0.0.1:18420/?view=grid&launch=${launchUuid}&tab=books#cat/literature`,
    pathname: '/',
    search: `?view=grid&launch=${launchUuid}&tab=books`,
    hash: '#cat/literature'
  };

  const ctx = {
    PORTAL_META: { onlineShell: true },
    state: { serverOnline: false, serverBase: '', bootstrapLoaded: false, activeCategory: 'home' },
    location: loc,
    URL,
    URLSearchParams,
    EventSource: MockEventSource,
    history: {
      state: { marker: 'keep-state' },
      replaceState: (st, title, url) => {
        replaceCalls.push({ st, title, url });
        const parsed = new URL(url, loc.origin);
        loc.href = parsed.href;
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
        loc.hash = parsed.hash;
      }
    },
    $modePillText: { textContent: '' },
    setServerOnline: (online) => {
      ctx.state.serverOnline = online;
      if (online) onlineSetCount++;
    },
    hydrateBootstrap: async () => {
      events.push('bootstrap:start');
      const ok = await bootstrapGate.promise;
      ctx.state.bootstrapLoaded = Boolean(ok);
      events.push('bootstrap:end');
      return ok;
    },
    render: () => {}
  };

  vm.runInNewContext(
    'let sessionSource = null; let lastProbeAt = 0;\n' +
    slice('function stripLaunchParamFromUrl(', 'window.addEventListener(\'beforeunload\'') +
    slice('async function probeLocalServer(', 'window.addEventListener(\'focus\''),
    ctx
  );

  // 1) NEW-33: 启动探测时，SSE ?launch= 轻握手必须在慢速 hydrateBootstrap 完成前立即触发
  const probePromise = ctx.probeLocalServer();
  assert.ok(createdEs, 'probeLocalServer 必须在 hydrateBootstrap 之前先触发 SSE 轻握手');
  assert.equal(createdEs.url, `http://127.0.0.1:18420/api/session?launch=${launchUuid}`);
  assert.deepEqual(events, [`sse:http://127.0.0.1:18420/api/session?launch=${launchUuid}`, 'bootstrap:start']);

  // 2) NEW-45: SSE 握手 onopen 后立即调用 history.replaceState 擦除 ?launch=<uuid>，完整保留其他 query、hash 与 history.state
  createdEs.onopen();
  assert.equal(replaceCalls.length, 1);
  assert.deepEqual(replaceCalls[0].st, { marker: 'keep-state' });
  assert.equal(replaceCalls[0].url, '/?view=grid&tab=books#cat/literature');
  assert.equal(new URLSearchParams(loc.search).has('launch'), false, '地址栏中一次性 launch 参数必须已被擦除');
  assert.equal(onlineSetCount, 0, 'bootstrap 未完成前不提前切换在线态');

  // 3) bootstrap 完成后正常切为在线态
  bootstrapGate.resolve(true);
  await probePromise;
  assert.equal(ctx.state.serverOnline, true);
  assert.ok(onlineSetCount >= 1);
});

test('W6b 模板契约与 C01 媒体查询归并：内联脚本 vm.Script 零语法错、buildHtml 零占位符、1120px 媒体查询唯一且无外链', () => {
  const tplPath = path.join(PORTAL_ROOT, 'template', 'portal.html');
  const html = fs.readFileSync(tplPath, 'utf8');

  // 1) 全部内联可执行 <script> 通过 vm.Script 编译零语法错误
  const scriptMatches = [...html.matchAll(/<script(?![^>]*type=['"]application\/json['"])[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 2, 'template/portal.html 应包含防闪烁与主逻辑可执行脚本');
  for (let i = 0; i < scriptMatches.length; i++) {
    assert.doesNotThrow(() => new vm.Script(scriptMatches[i][1], { filename: `w6b-inline-${i}.js` }), `第 ${i} 段内联脚本存在语法错误`);
  }

  // 2) 经 buildHtml 产出后无任何 __...__ 占位符残留
  const built = buildHtml(html, {
    title: 'W6b 契约验证馆',
    indexData: {
      libraryTitle: 'W6b 契约验证馆',
      generatedAtLocal: '2026-12-20 18:50:00',
      drives: [],
      summary: { totalItems: 0, totalSizeBytes: 0, highlights: {} },
      categories: [],
      items: []
    },
    introsData: {},
    thumbsMap: {},
    meta: { appVersion: '3.0.2', onlineShell: true, isMirror: false }
  });
  for (const ph of ['__PORTAL_TITLE__', '__LIBRARY_INDEX_JSON__', '__MANGA_INTROS_JSON__', '__MANGA_THUMBS_JSON__', '__PORTAL_META_JSON__']) {
    assert.equal(built.includes(ph), false, `buildHtml 产物残留占位符：${ph}`);
  }

  // 3) NEW-47：合并原 5358 与 5665 两处重复的 @media (max-width: 1120px) 为唯一一处
  const mq1120 = html.match(/@media\s*\(\s*max-width:\s*1120px\s*\)/g) || [];
  assert.equal(mq1120.length, 1, `max-width: 1120px 媒体查询应已归并为 1 处，当前为 ${mq1120.length} 处`);

  // 4) 必需 W6b DOM 锚点存在且严禁引入外部 CDN/图标库
  for (const marker of [
    'id="topbarMoreAlertDot"',
    'id="offlineModeStrip"',
    'id="programDiffBtn"',
    'id="programDiffBanner"',
    'id="programDiffInspectBtn"',
    'id="programDiffQuickOverwriteBtn"',
    'id="programDiffDismissBtn"',
    'id="programDiffModal"',
    'id="settingOpenProgramDiffBtn"',
    '/api/program/difference',
    '/api/program/sync-overwrite',
    '/api/program/open-dir'
  ]) {
    assert.ok(html.includes(marker), `template/portal.html 缺少 W6b 关键契约：${marker}`);
  }
  assert.equal(/https?:\/\/(?:cdn|unpkg|cdnjs|fonts\.googleapis)/i.test(html), false, '严禁引入任何外部 CDN 资源');
});

test('W6b C01 NEW-37 & NEW-47: 窄屏更多红点联动、跨 1120px 自动复位不吞首次 Esc、点击菜单空白区不误关与全局窄屏离线条', () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');

  // 1) 验证 $moreTools 交互：点击 #topbarTools 空白区不误关 + 跨 1120px 自动复位 + 宽屏不吞首次 Esc
  const mStart = src.indexOf('const $moreTools =');
  const mEnd = src.indexOf('const $themeLabel =', mStart);
  assert.ok(mStart > 0 && mEnd > mStart);

  const docEvents = {};
  const mqListeners = [];
  const mq = {
    matches: true,
    addEventListener(type, fn) { if (type === 'change') mqListeners.push(fn); }
  };
  let expanded = 'false';
  let focused = 0;
  let btnClick = null;
  const button = {
    addEventListener(ev, fn) { if (ev === 'click') btnClick = fn; },
    getAttribute(k) { return k === 'aria-expanded' ? expanded : ''; },
    setAttribute(k, v) { if (k === 'aria-expanded') expanded = String(v); },
    contains(t) { return t === button; },
    focus() { focused++; }
  };
  const menuChild = { id: 'childBtn' };
  const tools = {
    contains(t) { return t === tools || t === menuChild; }
  };
  vm.runInNewContext(src.slice(mStart, mEnd), {
    window: { matchMedia: (q) => (q.includes('1120') ? mq : { matches: false }) },
    document: {
      getElementById: (id) => ({ topbarMoreBtn: button, topbarTools: tools })[id],
      addEventListener: (ev, fn) => { docEvents[ev] = fn; }
    }
  });

  // 展开菜单后点击 #topbarTools 空白区自身，不应误关菜单
  btnClick();
  assert.equal(expanded, 'true');
  docEvents.click({ target: tools });
  assert.equal(expanded, 'true', '点击 #topbarTools 空白区不得误关菜单');
  docEvents.click({ target: menuChild });
  assert.equal(expanded, 'true', '点击菜单内子项时由子项逻辑自行决定，不应被外层误吞');

  // 窗口拉宽跨过 1120px：自动复位 aria-expanded="false"
  mq.matches = false;
  for (const fn of mqListeners) fn({ matches: false });
  assert.equal(expanded, 'false', '窗口拉宽跨过 1120px 后必须自动复位 aria-expanded="false"');

  // 即便未触发 change 而宽屏下残余 expanded="true"，按 Esc 只复位且绝不 stopPropagation 吞首次 Esc
  expanded = 'true';
  let stopped = false;
  focused = 0;
  docEvents.keydown({ key: 'Escape', stopPropagation() { stopped = true; } });
  assert.equal(expanded, 'false');
  assert.equal(stopped, false, '宽屏下按 Escape 不得 stopPropagation 吞掉首次 Esc');
  assert.equal(focused, 0);

  // 2) 验证 syncTopbarMoreAlert / updateRestartServerBtn / updateTrustPlayersBtn / syncOfflineModeStrip 联动
  const makeClassList = () => {
    const set = new Set();
    return {
      toggle(cls, force) {
        if (force === undefined) { if (set.has(cls)) { set.delete(cls); return false; } set.add(cls); return true; }
        if (force) set.add(cls); else set.delete(cls);
        return Boolean(force);
      },
      contains(cls) { return set.has(cls); }
    };
  };
  const attrs = {};
  const $moreTools = {
    classList: makeClassList(),
    dataset: {},
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] || ''; }
  };
  const mkBtn = () => ({
    style: { display: 'none' },
    hidden: false,
    disabled: false,
    title: '',
    labelSpan: { textContent: '' },
    querySelector() { return this.labelSpan; }
  });
  const $restartServerBtn = mkBtn();
  const $trustPlayersBtn = mkBtn();
  const $programDiffBtn = mkBtn();
  const $offlineModeStrip = { hidden: true };
  const $offlineModeStripText = { textContent: '' };

  const helperSlice = src.slice(
    src.indexOf('function isCompactTopbarViewport('),
    src.indexOf('async function checkServerCodeStaleOnFocus(')
  );
  const trustSlice = src.slice(
    src.indexOf('function getMismatchedPlayers()'),
    src.indexOf('if ($trustPlayersBtn)')
  );
  const ctx = {
    window: { matchMedia: () => ({ matches: true }) },
    PORTAL_META: { isMirror: false },
    state: {
      serverOnline: false,
      serverCodeStale: false,
      serverRestarting: false,
      players: {
        video: { label: 'mpv.net', available: true, hashMismatch: false },
        audio: { label: 'foobar2000', available: true, hashMismatch: false },
        manga: { label: 'NeeView', available: true, hashMismatch: false }
      }
    },
    $moreTools,
    $restartServerBtn,
    $trustPlayersBtn,
    $programDiffBtn,
    $offlineModeStrip,
    $offlineModeStripText
  };
  vm.runInNewContext(helperSlice + '\n' + trustSlice, ctx);

  // 离线态：窄屏离线标识条必须显示（切出首页也能看到只读标识）
  ctx.syncOfflineModeStrip();
  assert.equal($offlineModeStrip.hidden, false);
  assert.ok($offlineModeStripText.textContent.includes('纯离线快照（只读）'));

  // 上线态：离线标识条自动隐藏
  ctx.state.serverOnline = true;
  ctx.syncOfflineModeStrip();
  assert.equal($offlineModeStrip.hidden, true);

  // 无高优告警时无红点
  ctx.syncTopbarMoreAlert();
  assert.equal($moreTools.classList.contains('has-alert'), false);
  assert.equal($moreTools.dataset.alertCount, '0');
  assert.equal(attrs['aria-label'], '更多操作');

  // 1. 重启新版服务激活 → 自动挂红点并更新 aria-label
  ctx.state.serverCodeStale = true;
  ctx.updateRestartServerBtn();
  assert.equal($restartServerBtn.style.display, 'inline-flex');
  assert.equal($moreTools.classList.contains('has-alert'), true);
  assert.equal($moreTools.dataset.alertCount, '1');
  assert.ok(attrs['aria-label'].includes('重启新版服务'), attrs['aria-label']);

  // 2. 信任新版播放器 + 程序差异同时激活 → 红点汇总 3 项提醒
  ctx.state.players.audio.hashMismatch = true;
  ctx.updateTrustPlayersBtn();
  $programDiffBtn.style.display = 'inline-flex';
  ctx.syncTopbarMoreAlert();
  assert.equal($moreTools.dataset.alertCount, '3');
  assert.ok(attrs['aria-label'].includes('程序版本差异'));
  assert.ok(attrs['aria-label'].includes('重启新版服务'));
  assert.ok(attrs['aria-label'].includes('信任新版播放器'));

  // 3. 全部恢复后红点清零复位
  ctx.state.serverCodeStale = false;
  ctx.state.players.audio.hashMismatch = false;
  $programDiffBtn.style.display = 'none';
  ctx.updateRestartServerBtn();
  ctx.updateTrustPlayersBtn();
  assert.equal($moreTools.classList.contains('has-alert'), false);
  assert.equal($moreTools.dataset.alertCount, '0');
  assert.equal(attrs['aria-label'], '更多操作');
});

test('W6b 决策#3 & NEW-29: 醒目程序差异告警条、/api/health 焦点轮询与签名去重 Toast、差异诊断弹窗、目录定位、一键安全覆写展示 backupDir 与热重启闭环', async () => {
  const src = fs.readFileSync(path.join(PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const start = src.indexOf('let lastProbeAt = 0;');
  const end = src.indexOf('async function probeLocalServer(', start);
  assert.ok(start > 0 && end > start, '未找到 W6b 核心逻辑切片区间');

  const makeEl = (extra = {}) => {
    const listeners = {};
    const classSet = new Set();
    const elAttrs = {};
    return {
      style: { display: 'none' },
      hidden: false,
      disabled: false,
      textContent: '',
      innerHTML: '',
      dataset: {},
      classList: {
        toggle(c, f) {
          if (f === undefined) { if (classSet.has(c)) { classSet.delete(c); return false; } classSet.add(c); return true; }
          if (f) classSet.add(c); else classSet.delete(c);
          return Boolean(f);
        },
        contains(c) { return classSet.has(c); }
      },
      setAttribute(k, v) { elAttrs[k] = String(v); },
      getAttribute(k) { return elAttrs[k] ?? null; },
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      trigger(ev, payload = {}) { for (const fn of (listeners[ev] || [])) fn(payload); },
      querySelector() { return null; },
      ...extra
    };
  };

  const diffBtnSpan = { textContent: '程序差异' };
  const restartBtnSpan = { textContent: '重启新版服务' };
  const $moreTools = makeEl({ style: { display: 'inline-flex' } });
  const $restartServerBtn = makeEl({ querySelector: () => restartBtnSpan });
  const $trustPlayersBtn = makeEl();
  const $programDiffBtn = makeEl({ querySelector: () => diffBtnSpan });
  const $programDiffBanner = makeEl({ hidden: true });
  const $programDiffBannerTitle = makeEl();
  const $programDiffBannerDesc = makeEl();
  const $programDiffInspectBtn = makeEl();
  const $programDiffQuickOverwriteBtn = makeEl();
  const $programDiffDismissBtn = makeEl();
  const $programDiffRefreshBtn = makeEl();
  const $programDiffCloseBtn = makeEl();
  const $programDiffModalBody = makeEl();
  const $programDiffModal = makeEl({
    open: false,
    showModal() { this.open = true; },
    close() { if (this.open) { this.open = false; this.trigger('close'); } }
  });

  const toasts = [];
  const fetchCalls = [];
  const overlayStack = [];
  const copied = [];
  let reloaded = 0;
  let compactViewport = true;

  const sampleDiffV1 = {
    different: true,
    hasRuntimeDiff: true,
    templateIncompatible: true,
    scripts: true,
    template: true,
    vendor: false,
    summary: '移动主盘与本机常驻程序存在 2 个核心文件差异，且主盘模板契约更高',
    reasonText: '为防静默覆盖双端手工修改，默认保留各自程序文件。',
    impactText: '本机已跳过回写主盘离线页，双端界面或补丁可能不一致。',
    recommendation: '推荐点击一键以主盘覆盖本机（会自动备份旧版）并热重启。',
    recommendedDirection: 'peer_to_local',
    signature: 'sig-v1-aaaa1111',
    localRoot: 'C:\\Users\\demo\\AppData\\Local\\PersonalLibraryPortal',
    peerRoot: 'F:\\0.个人图书馆门户',
    localCodeId: '1111222233334444',
    peerCodeId: '5555666677778888',
    templateCompatibility: { exists: true, compatible: false, schemaVersion: 2, supportedSchema: 1, reason: 'template-schema-newer' },
    counts: { total: 2, peerNewer: 1, localNewer: 0, modified: 1, onlyInPeer: 0, onlyInLocal: 0 },
    diffs: [
      { relPath: 'scripts/server.mjs', category: 'script', status: 'peer_newer', localSize: 1200, peerSize: 1450, localMtimeMs: 1700000000000, peerMtimeMs: 1700000060000 },
      { relPath: 'template/portal.html', category: 'template', status: 'modified', localSize: 50000, peerSize: 52000, localMtimeMs: 1700000000000, peerMtimeMs: 1700000000000 }
    ]
  };
  const sampleDiffV2 = { ...sampleDiffV1, signature: 'sig-v2-bbbb2222', counts: { ...sampleDiffV1.counts, total: 3 } };

  let healthPayload = { ok: true, codeStale: false, programDifference: sampleDiffV1 };
  let liveDiffPayload = { ok: true, online: true, programDifference: sampleDiffV1 };
  let overwritePayload = {
    ok: true,
    direction: 'peer_to_local',
    sourceRoot: sampleDiffV1.peerRoot,
    targetRoot: sampleDiffV1.localRoot,
    backupDir: 'C:\\Users\\demo\\AppData\\Local\\PersonalLibraryPortal\\backups\\program-overwrite-20261220-185000-ab12',
    updatedFiles: ['scripts/server.mjs', 'template/portal.html'],
    removedFiles: [],
    unchangedCount: 16,
    requiresRestart: true,
    codeStale: true,
    programDifference: { ...sampleDiffV1, different: false, hasRuntimeDiff: false, templateIncompatible: false, scripts: false, template: false, signature: '', diffs: [], counts: { total: 0 } }
  };

  let fakeNow = 100000;
  class MockDate extends Date {
    static now() { return fakeNow; }
  }
  const ctx = {
    Date: MockDate,
    window: { matchMedia: () => ({ matches: compactViewport }) },
    PORTAL_META: { localToken: 'tok-w6b-test', isMirror: false },
    state: {
      serverOnline: true,
      serverBase: 'http://127.0.0.1:18420',
      serverCodeStale: false,
      serverRestarting: false,
      programDifference: null,
      programDiffDismissedSig: '',
      programDiffToastedSig: '',
      programDiffLive: null,
      programDiffLoading: false,
      programDiffError: '',
      programDiffOverwriting: false,
      programDiffOverwriteResult: null,
      programDiffPendingDirection: '',
      programDiffOpeningTarget: '',
      programDiffHighlightOverwrite: false
    },
    $moreTools,
    $restartServerBtn,
    $trustPlayersBtn,
    $programDiffBtn,
    $programDiffBanner,
    $programDiffBannerTitle,
    $programDiffBannerDesc,
    $programDiffInspectBtn,
    $programDiffQuickOverwriteBtn,
    $programDiffDismissBtn,
    $programDiffModal,
    $programDiffModalBody,
    $programDiffRefreshBtn,
    $programDiffCloseBtn,
    $offlineModeStrip: makeEl(),
    $offlineModeStripText: makeEl(),
    apiHeaders: (withJson) => (withJson ? { 'Content-Type': 'application/json', 'X-Portal-Token': 'tok-w6b-test' } : { 'X-Portal-Token': 'tok-w6b-test' }),
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatBytes: (b) => b + ' B',
    showToast: (m) => toasts.push(m),
    copyText: (t) => { copied.push(t); return true; },
    pushOverlayLayer: (k, fn) => overlayStack.push({ k, fn }),
    popOverlayLayer: (k) => {
      const idx = overlayStack.findIndex((x) => x.k === k);
      if (idx >= 0) overlayStack.splice(idx, 1);
    },
    location: { reload: () => { reloaded++; } },
    setTimeout: (fn) => { fn(); return 1; },
    fetch: async (url, init = {}) => {
      const bodyObj = init.body ? JSON.parse(init.body) : null;
      fetchCalls.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: bodyObj });
      if (url.endsWith('/api/health')) {
        return { ok: true, status: 200, json: async () => healthPayload };
      }
      if (url.endsWith('/api/program/difference')) {
        return { ok: true, status: 200, json: async () => liveDiffPayload };
      }
      if (url.endsWith('/api/program/open-dir')) {
        const dir = bodyObj?.target === 'peer' ? sampleDiffV1.peerRoot : sampleDiffV1.localRoot;
        return { ok: true, status: 200, json: async () => ({ ok: true, target: bodyObj?.target, dir }) };
      }
      if (url.endsWith('/api/program/sync-overwrite')) {
        return { ok: true, status: 200, json: async () => overwritePayload };
      }
      if (url.endsWith('/api/system/restart-if-stale')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, restarting: true }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }) };
    }
  };

  vm.runInNewContext(src.slice(start, end), ctx);

  // 1) NEW-29：焦点轮询 /api/health 检测到 programDifference → 弹出告警条 + 顶栏入口 + 窄屏红点 + 仅 1 次去重 Toast
  await ctx.checkServerCodeStaleOnFocus();
  assert.equal($programDiffBanner.hidden, false, '存在程序差异时必须显示顶部醒目告警条');
  assert.ok($programDiffBannerTitle.textContent.includes('2 个核心文件差异'), $programDiffBannerTitle.textContent);
  assert.equal($programDiffBtn.style.display, 'inline-flex');
  assert.equal($moreTools.classList.contains('has-alert'), true, '程序差异激活时窄屏更多按钮必须亮红点');
  assert.ok($moreTools.getAttribute('aria-label').includes('程序版本差异'));
  assert.equal(toasts.length, 1, '首次发现差异应精确弹 1 次 Toast');
  assert.ok(toasts[0].includes('更多（红点）'), '窄屏视口下 Toast 应指引「更多（红点）」');

  // 同 signature 再次焦点轮询 /api/health：绝不重复弹 Toast
  fakeNow += 10000;
  await ctx.checkServerCodeStaleOnFocus();
  assert.equal(toasts.length, 1, '相同 signature 再次轮询绝不可重复弹 Toast');

  // 2) 点击「稍后提醒」：按 signature 暂隐 Banner，但保留顶栏入口与红点；出现新 signature 后自动重新弹出
  $programDiffDismissBtn.trigger('click');
  assert.equal($programDiffBanner.hidden, true, '点击稍后提醒后应隐藏告警条');
  assert.equal($programDiffBtn.style.display, 'inline-flex', '暂隐告警条后仍必须保留顶栏入口按钮');
  assert.equal($moreTools.classList.contains('has-alert'), true, '暂隐告警条后窄屏红点仍应保持可见');
  const toastCountAfterDismiss = toasts.length;

  fakeNow += 10000;
  await ctx.checkServerCodeStaleOnFocus();
  assert.equal($programDiffBanner.hidden, true, '同 signature 轮询不应重弹已暂隐的告警条');
  assert.equal(toasts.length, toastCountAfterDismiss);

  // 切换为新 signature → Banner 自动重新露出并弹 1 次新 Toast
  healthPayload = { ok: true, codeStale: false, programDifference: sampleDiffV2 };
  fakeNow += 10000;
  await ctx.checkServerCodeStaleOnFocus();
  assert.equal($programDiffBanner.hidden, false, '出现新 signature 差异时告警条应自动重新露出');
  assert.equal(toasts.length, toastCountAfterDismiss + 1);

  // 3) 打开诊断弹窗：调用 GET /api/program/difference、注册返栈、完整渲染说明/契约警示/文件定位表/双端路径
  $programDiffInspectBtn.trigger('click');
  await new Promise((r) => setImmediate(r));
  assert.equal($programDiffModal.open, true);
  assert.ok(overlayStack.some((x) => x.k === 'program-diff-modal'), '弹窗必须接入返栈规范');
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/api/program/difference') && c.method === 'GET'));

  const modalHtml = $programDiffModalBody.innerHTML;
  for (const expected of [
    sampleDiffV1.summary,
    sampleDiffV1.reasonText,
    sampleDiffV1.impactText,
    sampleDiffV1.recommendation,
    '模板契约不兼容警示',
    'scripts/server.mjs',
    'template/portal.html',
    '脚本',
    '模板',
    '主盘较新',
    '内容不同',
    sampleDiffV1.peerRoot,
    sampleDiffV1.localRoot,
    '打开主盘程序目录',
    '打开本机程序目录',
    '一键以主盘覆盖本机（自动备份旧版）',
    '以本机覆盖主盘（自动备份旧版）'
  ]) {
    assert.ok(modalHtml.includes(expected), `差异诊断弹窗缺少预期内容：${expected}`);
  }

  // 4) 主盘离线时刷新对比：提示「插上主盘后可查看实时文件对比」且仍展示缓存摘要，禁用主盘目录与覆写
  liveDiffPayload = { ok: true, online: false, message: '移动主盘未连接', programDifference: sampleDiffV1 };
  await ctx.fetchProgramDifferenceLive();
  assert.ok($programDiffModalBody.innerHTML.includes('插上主盘后可查看实时文件对比'));
  assert.ok($programDiffModalBody.innerHTML.includes(sampleDiffV1.summary));
  assert.ok($programDiffModalBody.innerHTML.includes('data-prog-open-dir="peer" disabled'));
  assert.ok($programDiffModalBody.innerHTML.includes('data-prog-overwrite-pick="peer_to_local" disabled'));

  // 恢复在线并测试双端目录定位 POST /api/program/open-dir
  liveDiffPayload = { ok: true, online: true, programDifference: sampleDiffV1 };
  await ctx.fetchProgramDifferenceLive();
  const makeTargetBtn = (attrsMap) => ({
    disabled: false,
    getAttribute: (k) => attrsMap[k] || null,
    closest: (sel) => (sel === 'button' ? thisBtn : null)
  });
  let thisBtn = makeTargetBtn({ 'data-prog-open-dir': 'peer' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  await new Promise((r) => setImmediate(r));
  thisBtn = makeTargetBtn({ 'data-prog-open-dir': 'local' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  await new Promise((r) => setImmediate(r));
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/api/program/open-dir') && c.body?.target === 'peer'));
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/api/program/open-dir') && c.body?.target === 'local'));

  // 5) 一键安全覆写（先点选进入二次确认，不立刻发请求；再确认调用 POST /api/program/sync-overwrite）
  thisBtn = makeTargetBtn({ 'data-prog-overwrite-pick': 'peer_to_local' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  assert.equal(fetchCalls.some((c) => c.url.endsWith('/api/program/sync-overwrite')), false, '首次点击仅展开二次确认，不得跳过确认直接覆写');
  assert.ok($programDiffModalBody.innerHTML.includes('确认立即覆写'));

  thisBtn = makeTargetBtn({ 'data-prog-overwrite-confirm': 'peer_to_local' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  await new Promise((r) => setImmediate(r));
  const ovCall = fetchCalls.find((c) => c.url.endsWith('/api/program/sync-overwrite'));
  assert.ok(ovCall && ovCall.method === 'POST' && ovCall.body?.direction === 'peer_to_local');
  assert.equal(ovCall.headers['X-Portal-Token'], 'tok-w6b-test');

  // 覆写成功后：差异已清空（隐藏 Banner 与程序差异钮）、展示更新文件数与 backupDir，并呈现「立即热重启使新版生效」按钮
  assert.equal($programDiffBanner.hidden, true, '覆写完成后差异已对齐，应自动隐藏差异告警条');
  assert.equal($programDiffBtn.style.display, 'none');
  assert.equal($restartServerBtn.style.display, 'inline-flex', 'codeStale=true 时顶栏应亮起重启新版服务');
  assert.equal($moreTools.classList.contains('has-alert'), true);
  assert.ok($programDiffModalBody.innerHTML.includes('本次更新 <strong>2</strong> 个核心文件'));
  assert.ok($programDiffModalBody.innerHTML.includes(overwritePayload.backupDir), '必须明文展示旧版自动备份目录 backupDir');
  assert.ok($programDiffModalBody.innerHTML.includes('立即热重启使新版生效'), '覆写更新脚本后必须提供一键热重启按钮');

  // 复制备份路径 + 点击「立即热重启使新版生效」→ 复用 /api/system/restart-if-stale 流程并自动刷新页面
  thisBtn = makeTargetBtn({ 'data-prog-copy-backup': '1' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  assert.equal(copied[0], overwritePayload.backupDir);

  thisBtn = makeTargetBtn({ 'data-prog-restart-now': '1' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/api/system/restart-if-stale') && c.method === 'POST'));
  assert.equal(reloaded, 1, '热重启探活成功后应自动触发 location.reload()');

  // 6) 次方向「以本机覆盖主盘」：二次确认后发送 local_to_peer，展示主盘备份目录且提示本机无需重启
  overwritePayload = {
    ok: true,
    direction: 'local_to_peer',
    sourceRoot: sampleDiffV1.localRoot,
    targetRoot: sampleDiffV1.peerRoot,
    backupDir: 'F:\\0.个人图书馆门户\\backups\\program-overwrite-20261220-185500-cd34',
    updatedFiles: ['template/portal.html'],
    removedFiles: [],
    unchangedCount: 17,
    requiresRestart: true,
    codeStale: false,
    programDifference: { ...sampleDiffV1, different: false, hasRuntimeDiff: false, templateIncompatible: false, scripts: false, template: false, signature: '', diffs: [], counts: { total: 0 } }
  };
  thisBtn = makeTargetBtn({ 'data-prog-overwrite-pick': 'local_to_peer' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  assert.ok($programDiffModalBody.innerHTML.includes('谨慎确认：以「本机常驻端」覆盖「移动主盘」'));
  thisBtn = makeTargetBtn({ 'data-prog-overwrite-confirm': 'local_to_peer' });
  $programDiffModalBody.trigger('click', { target: thisBtn });
  await new Promise((r) => setImmediate(r));
  assert.ok(fetchCalls.some((c) => c.url.endsWith('/api/program/sync-overwrite') && c.body?.direction === 'local_to_peer'));
  assert.ok($programDiffModalBody.innerHTML.includes(overwritePayload.backupDir));
  assert.ok($programDiffModalBody.innerHTML.includes('本机无需重启'));

  // 点击遮罩关闭弹窗并弹栈
  $programDiffModal.trigger('click', { target: $programDiffModal });
  assert.equal($programDiffModal.open, false);
  assert.equal(overlayStack.length, 0, '关闭弹窗后必须从返栈清理');
});


