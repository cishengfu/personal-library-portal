/**
 * 个人图书馆 V2.5 文学工作台与网页小说阅读器后端自动化端到端测试
 * 覆盖：
 * 1) BKS-1: 书名/作者/状态标签解析与书架目录分类（网文来源、轻小说、世界文学、草稿/0字节过滤、UTF-8备份、冷备归档隔离）
 * 2) BKS-2: 多编码精准识别（UTF-8/UTF-8-BOM/UTF-16LE/UTF-16BE/GB18030/Big5）、64KB 截断容错与安全数字实体还原
 * 3) BKS-3: 流式 256KB 字节偏移分章（负向前瞻防误伤、刺猬猫/轻库/纯数字自激活、32KB 兜底分段、巨段切块与全书流式搜词）
 * 4) BKS-4: 通用 ZIP 原语安全防线（ZIP Slip / 炸弹熔断）与合成 EPUB 解析、封面去重及强对抗 XHTML/CSS XSS 净化
 * 5) BKS-5: 服务端 /api/books/* 全接口端到端、五重安全门禁（含 symlink 逃逸与 Win32 隐藏属性 403）、TTF 206 Range 字体与分级锁彻底无痕隔离
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import {
  BOOKS_INDEX_SCHEMA,
  buildBooksLookup,
  chooseMetadataEntry,
  classifyLiteratureSegments,
  clearMatureBookTocCache,
  decodeBufferWithEncoding,
  detectEncodingFromBuffer,
  detectFileEncoding,
  detectImageFormatFromBuffer,
  extractBookMarkView,
  getLiteratureConfig,
  matchTxtChapterHeading,
  parseBookFileNameMeta,
  parseEpubPackage,
  parseNcxNavMap,
  parseOpenTypeFontMeta,
  parseTxtTocStream,
  readBookMetadataStore,
  readEpubChapterContent,
  readTxtChapterContent,
  recoverBookMetadata,
  resolveBookMetaStoragePaths,
  restoreSafeNumericEntities,
  sanitizeEpubCss,
  sanitizeEpubXhtml,
  saveBookCoverToCache,
  scanBooksIndex,
  searchTxtBookStream,
  writeBookMetadataEntry,
  writeBookMetadataStore
} from './books.mjs';
import {
  clearZipCache,
  listZipEntries,
  readZipEntryBuffer,
  sanitizeZipEntryName
} from './zip-reader.mjs';
import { createServer } from './server.mjs';
import * as bookMetadata from './books.mjs';
import { syncBookMetadataBidirectional } from './sync-home.mjs';
import { openLibraryDb } from './db.mjs';
import {
  SUPPORTED_PORTAL_TEMPLATE_SCHEMA,
  buildHtml,
  checkPortalTemplateCompatibility,
  checkPortalTemplateFile,
  parsePortalTemplateSchema,
  runBuild
} from './build-portal.mjs';
import { publish, publishDetailed, publishAsyncDetailed } from './projection.mjs';
import {
  assertNoPendingPublication,
  cleanupStalePublicationArtifacts,
  commitPublication,
  writeFileAtomic
} from './lib-utils.mjs';
import { createNewDiskIdentity, writeDiskIdentity } from './disk-id.mjs';
import { setVaultPassword } from './vault.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_PORTAL_ROOT = path.resolve(__dirname, '..');

function buildTestZip(entries) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const ent of entries) {
    const rawName = Buffer.isBuffer(ent.nameBytes) ? ent.nameBytes : Buffer.from(ent.name, 'utf8');
    const flags = ent.flags !== undefined ? ent.flags : 0x0800;
    const data = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data || ''), 'utf8');
    const method = ent.compress ? 8 : 0;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = zlib.crc32(data) >>> 0;
    const declaredUncomp = ent.fakeUncompressedSize !== undefined ? ent.fakeUncompressedSize : data.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(declaredUncomp, 22);
    lfh.writeUInt16LE(rawName.length, 26);
    lfh.writeUInt16LE(0, 28);
    localChunks.push(lfh, rawName, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(declaredUncomp, 24);
    cd.writeUInt16LE(rawName.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdChunks.push(cd, rawName);

    offset += lfh.length + rawName.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function buildSyntheticTtfFont({ enFamily = 'Test Serif', zhFamily = '测试宋体' } = {}) {
  const enBuf = Buffer.from(enFamily, 'utf16le').swap16();
  const zhBuf = Buffer.from(zhFamily, 'utf16le').swap16();
  const recs = [
    { pid: 3, eid: 1, lid: 1033, nid: 1, buf: enBuf },
    { pid: 3, eid: 1, lid: 2052, nid: 1, buf: zhBuf }
  ];
  const strData = Buffer.concat(recs.map((r) => r.buf));
  const strOffset = 6 + recs.length * 12;
  const nameTable = Buffer.alloc(strOffset + strData.length);
  nameTable.writeUInt16BE(0, 0);
  nameTable.writeUInt16BE(recs.length, 2);
  nameTable.writeUInt16BE(strOffset, 4);
  let curStrOff = 0;
  recs.forEach((r, idx) => {
    const p = 6 + idx * 12;
    nameTable.writeUInt16BE(r.pid, p);
    nameTable.writeUInt16BE(r.eid, p + 2);
    nameTable.writeUInt16BE(r.lid, p + 4);
    nameTable.writeUInt16BE(r.nid, p + 6);
    nameTable.writeUInt16BE(r.buf.length, p + 8);
    nameTable.writeUInt16BE(curStrOff, p + 10);
    r.buf.copy(nameTable, strOffset + curStrOff);
    curStrOff += r.buf.length;
  });

  const sfntHdr = Buffer.alloc(12 + 16);
  sfntHdr.writeUInt32BE(0x00010000, 0);
  sfntHdr.writeUInt16BE(1, 4); // numTables
  sfntHdr.write('name', 12, 'ascii');
  sfntHdr.writeUInt32BE(0, 16);
  sfntHdr.writeUInt32BE(28, 20); // offset
  sfntHdr.writeUInt32BE(nameTable.length, 24);
  return Buffer.concat([sfntHdr, nameTable]);
}

function buildSyntheticEpub({ title = '星辰测试集', creator = '测试作者', coverPng, picJpg, extraChapHtml = '' } = {}) {
  const containerXml = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const contentOpf = `<?xml version="1.0" encoding="utf-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>${creator}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <dc:description>合成测试 EPUB 简介</dc:description>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="pic1" href="images/pic1.jpg" media-type="image/jpeg"/>
    <item id="css1" href="styles/main.css" media-type="text/css"/>
    <item id="ch1" href="text/chap1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/chap2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

  const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/chap1.xhtml">第一卷 启程</a>
        <ol>
          <li><a href="text/chap1.xhtml#sec1">第一章 初遇</a></li>
          <li><a href="text/chap2.xhtml">第二章 暗影与红队</a></li>
        </ol>
      </li>
    </ol>
  </nav>
</body>
</html>`;

  const mainCss = `
@import url("https://evil.example/track.css");
body { position: fixed; z-index: 9999; margin: 10px; background: url("https://evil.example/bg.png"); font-family: serif; }
p.lead { text-indent: 2em; color: #333; background-image: url("../images/pic1.jpg"); }
.hack { width: expression(alert(1)); background: url(\\6a avascript:alert(2)); -moz-binding: url("x"); }
`;

  const chap1 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>第一章 初遇</title>
  <link rel="stylesheet" type="text/css" href="../styles/main.css"/>
</head>
<body>
  <h1 id="sec1">第一章 初遇</h1>
  <p>阳光穿透了黎明的薄雾，少年推开了古老图书馆的大门。</p>
  <p><img src="../images/pic1.jpg" alt="图书馆插图"/></p>
  <p><a href="chap2.xhtml#part2">跳转下一章</a></p>
</body>
</html>`;

  const chap2 = extraChapHtml || `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第二章 暗影</title></head>
<body>
  <h2 id="part2">第二章 暗影</h2>
  <p>星辰在深空静默旋转，正文依然清晰安全。</p>
</body>
</html>`;

  const entries = [
    { name: 'mimetype', data: 'application/epub+zip', compress: false },
    { name: 'META-INF/container.xml', data: containerXml, compress: true },
    { name: 'OEBPS/content.opf', data: contentOpf, compress: true },
    { name: 'OEBPS/nav.xhtml', data: navXhtml, compress: true },
    { name: 'OEBPS/images/cover.png', data: coverPng, compress: false },
    { name: 'OEBPS/images/pic1.jpg', data: picJpg, compress: false },
    { name: 'OEBPS/styles/main.css', data: mainCss, compress: true },
    { name: 'OEBPS/text/chap1.xhtml', data: chap1, compress: true },
    { name: 'OEBPS/text/chap2.xhtml', data: chap2, compress: true },
    { name: 'OEBPS/images/evil.svg', data: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><rect width="10" height="10"/></svg>', compress: true }
  ];
  return buildTestZip(entries);
}

function withMetadataHomes(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'book-meta-test-'));
  const roots = ['left', 'right'].map(n => path.join(dir, n));
  const files = roots.map(root => resolveBookMetaStoragePaths(root).metadataFile);
  for (const file of files) fs.mkdirSync(path.dirname(file), { recursive: true });
  try { return fn(roots, files); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('A06 损坏与首次建库分开处理，编辑、重置、整库写入和双向同步均保留原字节', () => {
  withMetadataHomes(([left, right], [a, b]) => {
    const key = 'book::old';
    assert.deepEqual(readBookMetadataStore(left).entries, {});
    writeBookMetadataEntry(right, key, { title: '有效' });
    const good = fs.readFileSync(b);
    const future = '{"schemaVersion":"99","entries":{}}';
    for (const raw of ['{"entries":', '', '[]', '{"entries":[]}', '{"entries":{"book::a":null}}',
      '{"entries":{"book::a":{"genres":[12]}}}', '{"entries":{"book::a":{"title":{}}}}',
      Buffer.concat([Buffer.from('{"entries":{"book::a":{"author":"'), Buffer.from([0xff]), Buffer.from('"}}}')]),
      '{"entries":{"book::a":{"updatedAtMs":"broken"}}}', future]) {
      fs.writeFileSync(a, raw);
      for (const op of [
        () => readBookMetadataStore(left),
        () => writeBookMetadataEntry(left, 'book::other', { title: '不可落盘' }),
        () => writeBookMetadataEntry(left, key, {}, { reset: true }),
        () => bookMetadata.writeBookMetadataStore(left, { entries: {} }),
        () => syncBookMetadataBidirectional(a, b),
        () => syncBookMetadataBidirectional(b, a)
      ]) {
        assert.throws(op, { code: raw === future ? 'BOOK_METADATA_VERSION' : 'BOOK_METADATA_INVALID' });
        assert.deepEqual(fs.readFileSync(a), Buffer.from(raw));
        assert.deepEqual(fs.readFileSync(b), good);
      }
    }
    fs.writeFileSync(a, good);
    const original = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (file === a) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return original.call(this, file, ...args);
    };
    try {
      assert.throws(() => writeBookMetadataEntry(left, key, { title: '错误' }), { code: 'BOOK_METADATA_IO' });
      assert.throws(() => syncBookMetadataBidirectional(a, b), { code: 'BOOK_METADATA_IO' });
    } finally { fs.readFileSync = original; }
    assert.deepEqual(fs.readFileSync(a), good);
    assert.deepEqual(fs.readFileSync(b), good);
  });
});

test('A06 兼容旧版，时钟回拨仍可重置，同毫秒重置优先，交换方向后不重复改写', () => {
  withMetadataHomes(([left, right], [a, b]) => {
    const key = 'book::story';
    const future = Date.now() + 86400000;
    const old = { schemaVersion: '1.0.0', updatedAtMs: future, entries: { [key]: { title: '旧', updatedAtMs: future } } };
    fs.writeFileSync(a, JSON.stringify(old));
    syncBookMetadataBidirectional(a, b);
    writeBookMetadataEntry(right, key, {}, { reset: true });
    const resetTime = JSON.parse(fs.readFileSync(b, 'utf8')).updatedAtMs;
    assert.ok(resetTime > future);
    old.entries[key].updatedAtMs = resetTime;
    old.updatedAtMs = resetTime;
    fs.writeFileSync(a, JSON.stringify(old));
    syncBookMetadataBidirectional(a, b);
    const again = syncBookMetadataBidirectional(b, a);
    assert.equal(again.wroteA || again.wroteB, false);
    for (const home of [left, right]) assert.equal(readBookMetadataStore(home).entries[key], undefined);
    const edited = writeBookMetadataEntry(left, key, { title: '新', manualLocked: true });
    assert.ok(edited.updatedAtMs > resetTime);
    syncBookMetadataBidirectional(b, a);
    assert.equal(readBookMetadataStore(right).entries[key].title, '新');
  });
});

test('A06 长任务不能用旧快照覆盖手动修改或重置，另一书仍可独立提交', () => {
  withMetadataHomes(([left]) => {
    const key = 'book::first';
    writeBookMetadataEntry(left, key, { title: '原名' });
    const stale = readBookMetadataStore(left);
    writeBookMetadataEntry(left, key, { title: '手改', manualLocked: true });
    assert.throws(() => bookMetadata.writeBookMetadataStore(left, stale), { code: 'BOOK_METADATA_CONFLICT' });
    const submit = (target, snapshot) => writeBookMetadataEntry(left, target, { description: '自动简介' }, { scrapedFrom: snapshot });
    assert.equal(submit(key, stale), null);
    assert.equal(submit(key, readBookMetadataStore(left)), null);
    assert.equal(submit('book::second', stale).description, '自动简介');
    assert.equal(readBookMetadataStore(left).entries[key].title, '手改');
    const beforeReset = readBookMetadataStore(left);
    writeBookMetadataEntry(left, key, {}, { reset: true });
    assert.equal(submit(key, beforeReset), null);
    assert.equal(readBookMetadataStore(left).entries[key], undefined);
    assert.equal(readBookMetadataStore(left).entries['book::second'].description, '自动简介');
  });
});

function copyMetadataCli(root) {
  const dir = path.join(root, 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(__dirname)) {
    if (name.endsWith('.mjs') && !name.endsWith('.test.mjs')) fs.copyFileSync(path.join(__dirname, name), path.join(dir, name));
  }
  return (...args) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], {
    cwd: root, windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: 'pipe'
  });
}

test('A06 异机离线补资料不能覆盖手改或重置，明确重置后启动的新补全仍生效', () => {
  withMetadataHomes(([left, right], [a, b]) => {
    const story = 'book::split';
    writeBookMetadataEntry(left, story, { title: '原名' });
    syncBookMetadataBidirectional(a, b);
    const snapshot = readBookMetadataStore(right);
    const manual = writeBookMetadataEntry(left, story, { title: '我的标题', manualLocked: true });
    writeBookMetadataEntry(right, story, { title: '自动标题' }, { scrapedFrom: snapshot });
    // 模拟自动补全所在机器的时间更晚。
    const late = JSON.parse(fs.readFileSync(b, 'utf8'));
    late.updatedAtMs = late.entries[story].updatedAtMs = manual.updatedAtMs + 100;
    fs.writeFileSync(b, JSON.stringify(late));
    syncBookMetadataBidirectional(b, a);
    assert.equal(readBookMetadataStore(right).entries[story].title, '我的标题');
    writeBookMetadataEntry(left, story, {}, { reset: true });
    fs.writeFileSync(b, JSON.stringify(late));
    syncBookMetadataBidirectional(a, b);
    assert.equal(readBookMetadataStore(right).entries[story], undefined);
    writeBookMetadataEntry(right, story, { description: '重新自动识别' }, { scrapedFrom: readBookMetadataStore(right) });
    syncBookMetadataBidirectional(a, b);
    assert.equal(readBookMetadataStore(left).entries[story].description, '重新自动识别');
  });
});

test('A06 EPUB 外部资料重置后，离线和重新上线的索引均恢复书内原始字段', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-offline-'));
  try {
    const disk = path.join(root, 'disk');
    const shelf = path.join(disk, '4.文学', '1.小说', '2.轻小说');
    fs.mkdirSync(shelf, { recursive: true });
    const config = { drives: [{ id: 'Q', diskUid: 'test' }],
      categories: [{ id: 'literature', sources: [{ drive: 'Q', diskUid: 'test', path: '4.文学' }] }] };
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    fs.writeFileSync(path.join(shelf, '书内标题.epub'), buildSyntheticEpub({ title: '书内标题', creator: '原作者', coverPng: image, picJpg: image }));
    const scan = async online => (await scanBooksIndex({ portalRoot: root, config,
      mounts: new Map([['test', online ? disk : path.join(root, 'absent')]]) })).books[0];
    const original = await scan(true);
    assert.equal(original.author, '原作者');
    writeBookMetadataEntry(root, original.workKey, { manualLocked: true, author: '自定义', title: '手工标题', genres: ['示例'] });
    assert.equal((await scan(true)).author, '自定义');
    writeBookMetadataEntry(root, original.workKey, {}, { reset: true });
    for (const online of [false, true]) {
      const book = await scan(online);
      assert.equal(book.offline, !online);
      assert.equal(book.author, original.author);
      assert.equal(book.title, original.title);
      assert.deepEqual(book.genres, original.genres);
      assert.equal(book.coverHash, original.coverHash);
      assert.ok(!book.manualLocked);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('B08 EPUB 全量重读书内资料，手改继续生效，重置回到重新解析的原作者', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-full-'));
  try {
    const disk = path.join(root, 'disk');
    const shelf = path.join(disk, '4.文学', '1.小说', '2.轻小说');
    fs.mkdirSync(shelf, { recursive: true });
    const config = { drives: [{ id: 'Q', diskUid: 'test' }],
      categories: [{ id: 'literature', sources: [{ drive: 'Q', diskUid: 'test', path: '4.文学' }] }] };
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    fs.writeFileSync(path.join(shelf, '测试书.epub'), buildSyntheticEpub({ title: '测试书', creator: '原作者', coverPng: image, picJpg: image }));
    const opts = { portalRoot: root, config, mounts: new Map([['test', disk]]) };
    const original = (await scanBooksIndex(opts)).books[0];
    assert.equal(original.author, '原作者');
    writeBookMetadataEntry(root, original.workKey, { manualLocked: true, author: '手改作者' });
    const previousIndex = await scanBooksIndex(opts);
    previousIndex.books[0].metadataBase.author = '错误缓存';
    const full = await scanBooksIndex({ ...opts, previousIndex, forceReprobe: true });
    assert.equal(full.books[0].author, '手改作者');
    assert.equal(full.books[0].metadataBase.author, '原作者');
    writeBookMetadataEntry(root, original.workKey, {}, { reset: true });
    const offline = await scanBooksIndex({ ...opts, mounts: new Map(), forceReprobe: true });
    assert.equal(offline.books[0].offline, true);
    assert.equal(offline.books[0].author, '原作者');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('A06 同名图片作为本地封面，手动换封后离线重置也能恢复原图', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-sidecar-'));
  try {
    const disk = path.join(root, 'disk');
    const shelf = path.join(disk, '4.文学', '1.小说', '2.轻小说');
    fs.mkdirSync(shelf, { recursive: true });
    const config = { drives: [{ id: 'Q', diskUid: 'test' }],
      categories: [{ id: 'literature', sources: [{ drive: 'Q', diskUid: 'test', path: '4.文学' }] }] };
    fs.writeFileSync(path.join(shelf, '同名图片.txt'), '第一章\n故事开始。');
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(path.join(shelf, '同名图片.png'), image);
    const scan = async online => (await scanBooksIndex({ portalRoot: root, config,
      mounts: new Map([['test', online ? disk : path.join(root, 'absent')]]) })).books[0];
    const book = await scan(true);
    assert.equal(book.coverSource, 'local');
    assert.ok(book.hasCover && book.coverHash);
    const replacement = '1234567890abcdef';
    writeBookMetadataEntry(root, book.workKey, { manualLocked: true, coverHash: replacement, coverExt: '.png' });
    assert.equal((await scan(true)).coverHash, replacement);
    writeBookMetadataEntry(root, book.workKey, {}, { reset: true });
    for (const online of [false, true]) {
      const current = await scan(online);
      assert.equal(current.coverSource, 'local');
      assert.equal(current.coverHash, book.coverHash);
      assert.equal(current.offline, !online);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('A06 资料备份命令仅在明确恢复时写入，留存损坏原件，拒绝覆盖正常资料和使用坏备份', () => {
  withMetadataHomes(([left], [a, b]) => {
    const run = copyMetadataCli(left);
    const cli = 'scripts/scrape-book-meta.mjs';
    fs.writeFileSync(path.join(left, 'config.json'), '{}');
    fs.writeFileSync(path.join(left, 'offline.mjs'), "globalThis.fetch = () => process.exit(99);");
    const invoke = (...args) => run('--import', './offline.mjs', cli, ...args);
    writeBookMetadataEntry(left, 'book::A', { title: '可恢复' });
    const snapshot = fs.readFileSync(a);
    writeBookMetadataEntry(left, 'book::B', { title: '第二次更新' });
    assert.deepEqual(fs.readFileSync(a + '.bak'), snapshot);
    assert.throws(() => invoke('--restore-backup'));
    const future = Buffer.from('{"schemaVersion":"99","newFormat":[]}');
    fs.writeFileSync(a, future);
    assert.throws(() => invoke('--restore-backup'));
    assert.deepEqual(fs.readFileSync(a), future);
    assert.deepEqual(fs.readFileSync(a + '.bak'), snapshot);
    const broken = Buffer.from('{"entries":');
    fs.writeFileSync(a, broken);
    invoke('--check-backup');
    assert.throws(() => invoke('--restore-backup', '--dry-run'));
    assert.deepEqual(fs.readFileSync(a), broken);
    invoke('--restore-backup');
    assert.deepEqual(fs.readFileSync(a), snapshot);
    const saved = fs.readdirSync(path.dirname(a)).filter(n => n.startsWith('book-metadata.json.damaged-'));
    assert.equal(saved.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(a), saved[0])), broken);
    fs.renameSync(a, a + '.moved');
    assert.throws(() => writeBookMetadataEntry(left, 'book::other', {}), { code: 'BOOK_METADATA_MISSING' });
    assert.throws(() => syncBookMetadataBidirectional(b, a), { code: 'BOOK_METADATA_MISSING' });
    assert.ok(!fs.existsSync(a) && !fs.existsSync(b));
    assert.deepEqual(fs.readFileSync(a + '.bak'), snapshot);
    invoke('--restore-backup');
    assert.deepEqual(fs.readFileSync(a), snapshot);
    fs.writeFileSync(a, broken);
    fs.writeFileSync(a + '.bak', 'not-json');
    assert.throws(() => invoke('--restore-backup'));
    assert.deepEqual(fs.readFileSync(a), broken);
  });
});

test('A06 编辑与同步共用资料锁，争用时双方不改，持锁进程退出后可重试', () => {
  withMetadataHomes(([left, right], [a, b]) => {
    writeBookMetadataEntry(left, 'book::A', { title: '左' });
    writeBookMetadataEntry(right, 'book::B', { title: '右' });
    const initial = [fs.readFileSync(a), fs.readFileSync(b)];
    const lock = new DatabaseSync(b + '.lock');
    try {
      lock.exec('BEGIN IMMEDIATE');
      assert.throws(() => writeBookMetadataEntry(right, 'book::A', {}), { code: 'BOOK_METADATA_LOCKED' });
      assert.throws(() => syncBookMetadataBidirectional(a, b), { code: 'BOOK_METADATA_LOCKED' });
      assert.deepEqual([fs.readFileSync(a), fs.readFileSync(b)], initial);
    } finally { lock.close(); }
    assert.equal(syncBookMetadataBidirectional(a, b).merged, 2);
  });
});

test('A06 后台补资料期间用户手改或重置，旧结果跳过，其他书的新资料保留', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'books-scrape-'));
  try {
    const run = copyMetadataCli(root);
    const disk = path.join(root, 'disk');
    const novels = path.join(disk, '4.文学', '1.小说', '1.网文', '1.网文-起点');
    fs.mkdirSync(novels, { recursive: true });
    const cfg = {
      drives: [{ id: 'Q', diskUid: 'disk-books-qa', root: disk }],
      categories: [{ id: 'literature', sources: [{ drive: 'Q', diskUid: 'disk-books-qa', path: '4.文学' }] }]
    };
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg));
    for (const title of ['蓝色星球', '绿色星球', '红色星球']) {
      fs.writeFileSync(path.join(novels, title + ' 作者：测试作家.txt'), '第一章 开始\n这里有足够的正文供识别。');
    }
    const idx = await scanBooksIndex({ config: cfg, portalRoot: root, writeToDisk: false });
    assert.equal(idx.books.length, 3);
    const keys = Object.fromEntries(idx.books.map(b => [b.title, b.workKey]));
    fs.writeFileSync(path.join(root, 'fake-network.mjs'), `
      import {writeBookMetadataEntry} from './scripts/books.mjs';
      const keys = ${JSON.stringify(keys)};
      let first = true;
      globalThis.fetch = async (url) => {
        if (first) {
          first = false;
          writeBookMetadataEntry(process.cwd(), keys['蓝色星球'], { title: '手动标题', manualLocked: true });
          writeBookMetadataEntry(process.cwd(), keys['绿色星球'], {}, { reset: true });
          writeBookMetadataEntry(process.cwd(), 'book::else', { title: '另一本书' });
        }
        if (!url.startsWith('https://m.qidian.com/')) return new Response('', { status: 404 });
        const records = Object.keys(keys).map(bName => ({ bName, bAuth: '测试作家', desc: '这里是通过模拟网络取得的一段自动生成的书籍资料。' }));
        const data = { pageContext: { pageProps: { pageData: { bookInfo: { records } } } } };
        return new Response('<script id="vite-plugin-ssr_pageContext">' + JSON.stringify(data) + '</script>');
      };
    `);
    run('--import', './fake-network.mjs', 'scripts/scrape-book-meta.mjs', '--force');
    const { entries } = readBookMetadataStore(root);
    assert.equal(entries[keys['蓝色星球']].title, '手动标题');
    assert.equal(entries[keys['蓝色星球']].description, undefined);
    assert.equal(entries[keys['绿色星球']], undefined);
    assert.match(entries[keys['红色星球']].description, /模拟网络/);
    assert.equal(entries['book::else'].title, '另一本书');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('BKS-1: 书名/作者/版本标签智能提取与馆藏目录书架分类', () => {
  const m1 = parseBookFileNameMeta('衣冠不南渡 - ［1-4卷84章］ 作者：历史系之狼.txt');
  assert.equal(m1.title, '衣冠不南渡');
  assert.equal(m1.author, '历史系之狼');
  assert.deepEqual(m1.tags, ['1-4卷84章']);

  const m2 = parseBookFileNameMeta('老司机的宠物小精灵之旅才不会轻易狗带 作者：吃蛋挞的折棒 【至卷④第191章】.txt');
  assert.equal(m2.title, '老司机的宠物小精灵之旅才不会轻易狗带');
  assert.equal(m2.author, '吃蛋挞的折棒');
  assert.deepEqual(m2.tags, ['至卷④第191章']);

  const m3 = parseBookFileNameMeta('86-不存在的战区-(86- Eighty Six -) 作者：安里アサト（连载中）.txt');
  assert.equal(m3.title, '86-不存在的战区-(86- Eighty Six -)');
  assert.equal(m3.author, '安里アサト');
  assert.deepEqual(m3.tags, ['连载中']);

  const m4 = parseBookFileNameMeta('红龙（全本+外传158） 作者：接口卡.txt');
  assert.equal(m4.title, '红龙');
  assert.equal(m4.author, '接口卡');
  assert.deepEqual(m4.tags, ['全本+外传158']);

  const m5 = parseBookFileNameMeta('萌娘英雄联盟 作者：变化无穷(三十二变).txt');
  assert.equal(m5.title, '萌娘英雄联盟');
  assert.equal(m5.author, '变化无穷(三十二变)');

  const m6 = parseBookFileNameMeta('《三体》作者：刘慈欣.txt');
  assert.equal(m6.title, '三体');
  assert.equal(m6.author, '刘慈欣');

  const litCfg = getLiteratureConfig();
  assert.deepEqual(classifyLiteratureSegments(['1.小说', '1.网文', '1.网文-起点'], 'a.txt', litCfg), {
    skip: false, shelf: 'webnovel', shelfLabel: '网文', sourceSite: '起点', isMainShelf: true, isBackup: false, isDraft: false
  });
  assert.equal(classifyLiteratureSegments(['1.小说', '2.轻小说'], 'b.txt', litCfg).shelf, 'lightnovel');
  assert.equal(classifyLiteratureSegments(['1.小说', '3.世界文学'], 'c.txt', litCfg).shelf, 'world');
  assert.equal(classifyLiteratureSegments(['1.小说', '6.网文 - 修改编码为UTF-8的备份'], 'd.txt', litCfg).shelf, 'backup');
  assert.equal(classifyLiteratureSegments(['6.小说备份', '橙瓜'], 'e.txt', litCfg).shelf, 'drafts');
  assert.equal(classifyLiteratureSegments(['4.字体'], 'f.ttf', litCfg).skip, true);
  assert.equal(classifyLiteratureSegments(['3.书源'], 'g.json', litCfg).skip, true);
});

test('BKS-2: 多编码精准探测（UTF-8/BOM/UTF-16LE/UTF-16BE/GB18030/Big5）、64KB截断容错与数字实体还原', () => {
  // 1. UTF-8 在 64KB 探测边界截断半个汉字，仍必须识别为 utf-8 而非误降级 gb18030
  const prefixAscii = Buffer.alloc(65534, 0x61); // 65534 bytes
  const hanziBytes = Buffer.from('测试截断汉字', 'utf8'); // '测' = E6 B5 8B (前 2 字节落入 65536 窗内)
  const fullUtf8 = Buffer.concat([prefixAscii, hanziBytes]);
  const probeWindow = fullUtf8.subarray(0, 65536);
  assert.equal(detectEncodingFromBuffer(probeWindow, fullUtf8.length), 'utf-8');

  // 2. UTF-8-BOM / UTF-16LE / UTF-16BE（带 BOM 及无 BOM 启发式）
  assert.equal(detectEncodingFromBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('章节', 'utf8')])), 'utf-8-bom');
  assert.equal(detectEncodingFromBuffer(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello World Title', 'utf16le')])), 'utf-16le');
  assert.equal(detectEncodingFromBuffer(Buffer.from('Hello World Title', 'utf16le')), 'utf-16le');
  assert.equal(detectEncodingFromBuffer(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('Hello World Title', 'utf16le').swap16()])), 'utf-16be');

  // 3. GB18030 与 Big5 验证
  const gbkBytes = Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xd6, 0xd0, 0xce, 0xc4]); // "第一章 中文" in GB18030/GBK
  assert.equal(detectEncodingFromBuffer(gbkBytes, gbkBytes.length), 'gb18030');
  assert.equal(decodeBufferWithEncoding(gbkBytes, 'gb18030'), '第一章 中文');

  const big5Bytes = Buffer.from([0xc1, 0x63, 0xc5, 0xe9, 0xb4, 0xfa, 0xb8, 0xd5]); // "繁體測試" in Big5
  assert.equal(decodeBufferWithEncoding(big5Bytes, 'big5'), '繁體測試');

  // 4. 安全数字实体还原（还原 &#8231; 与 &#12288;，绝不还原 &#60; 尖括号）
  assert.equal(restoreSafeNumericEntities('夏娜&#8231;炎发&#12288;&#60;script&#62;'), '夏娜‧炎发\u3000&#60;script&#62;');
});

test('BKS-3: 流式 256KB 分章引擎（防误伤负向前瞻、特殊标题、兜底分段、巨段切块与搜词）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-books-txt-'));
  try {
    // 1. 负向前瞻与多样式标题覆盖
    assert.equal(matchTxtChapterHeading('第一节课开始了'), null);
    assert.equal(matchTxtChapterHeading('第一回合交锋'), null);
    assert.equal(matchTxtChapterHeading('第一部分说明'), null);
    assert.equal(matchTxtChapterHeading('1998'), null);
    assert.equal(matchTxtChapterHeading('第一章的内容我还没看完，请等等。'), null);
    assert.ok(matchTxtChapterHeading('第1卷 起始之章'));
    assert.ok(matchTxtChapterHeading('===第五百零九章 铁佛劫==='));
    assert.ok(matchTxtChapterHeading('第一章穿越成一个视角是什么鬼'));
    assert.ok(matchTxtChapterHeading('第92章【与我何干！！！】'));
    assert.ok(matchTxtChapterHeading('一百四十五章 说话注意点'));
    assert.ok(matchTxtChapterHeading('107,噩梦之源'));
    assert.ok(matchTxtChapterHeading('樊笼之中 : 62、我们走吧'));
    assert.ok(matchTxtChapterHeading('Dragon 050 盟约的证明'));
    assert.ok(matchTxtChapterHeading('上卷 第一话 黑仪·重蟹'));
    assert.ok(matchTxtChapterHeading('SS 第一话 日常'));
    assert.ok(matchTxtChapterHeading('001 被龙屠了'));
    assert.ok(matchTxtChapterHeading('OO1'));
    assert.ok(matchTxtChapterHeading('【第一章 序曲】'));
    assert.ok(matchTxtChapterHeading('☆、晋江新章'));

    // 2. 跨 256KB 块边界、含超长行 (>1KB)、序言保留与精准搜词（GB18030）
    const gbkPart = (str) => {
      // 只写已知 ASCII+GBK 构造安全中文文本（通过 UTF-8 文件同时测跨块，再单独测 GBK 整本）
      return Buffer.from(str, 'utf8');
    };
    const fillerPara = '这是一段跨越256KB缓冲区边界的超长正文测试文本，用来验证只解码短行且不丢失字节偏移。'.repeat(28) + '\n';
    const blocks = [
      '这是开篇前导卷首简介，包含足够长度超过32字节的文本内容以触发自动保留。\n\n',
      '第一卷 启明时代\n',
      '第1章 黎明之前\n',
      fillerPara.repeat(120), // > 256KB，强制跨过分块读取窗口！
      '第一节课老师讲了历史，这里绝对不能被误切分。\n',
      '第2章 星火微光\n',
      '在星火微光里我们找到了关键词：命运之扉。\n',
      '第3章 终局序曲\n',
      '再次出现命运之扉，测试全文检索多章定位。\n'
    ];
    const bigTxtPath = path.join(tmpDir, 'big-cross-chunk.txt');
    fs.writeFileSync(bigTxtPath, gbkPart(blocks.join('')));

    const toc = await parseTxtTocStream(bigTxtPath, { bookTitle: '大书测试' });
    assert.equal(toc.encoding, 'utf-8');
    assert.equal(toc.autoSegmented, false);
    assert.deepEqual(
      toc.chapters.map((c) => c.title),
      ['序 / 卷首简介', '第一卷 启明时代', '第1章 黎明之前', '第2章 星火微光', '第3章 终局序曲']
    );
    assert.equal(toc.chapters[toc.chapters.length - 1].endByte, fs.statSync(bigTxtPath).size);

    const ch2 = await readTxtChapterContent({ realPath: bigTxtPath, toc, chapterIndex: 3 });
    assert.ok(ch2.contentText.includes('命运之扉'));

    const searchRes = await searchTxtBookStream({ realPath: bigTxtPath, toc, query: '命运之扉', maxMatches: 10 });
    assert.equal(searchRes.totalMatches, 2);
    assert.equal(searchRes.matches[0].chapterIndex, 3);
    assert.equal(searchRes.matches[1].chapterIndex, 4);

    // 3. 长跃号型纯数字节号自适应激活
    const numericPath = path.join(tmpDir, 'numeric-short.txt');
    fs.writeFileSync(numericPath, '序言简介略长一点确保识别到前导部分超过三十二个字节的内容。\n1\n第一段正文。\n2\n第二段正文。\n3\n第三段正文。\n', 'utf8');
    const numToc = await parseTxtTocStream(numericPath, { bookTitle: '长跃号' });
    assert.deepEqual(numToc.chapters.map((c) => c.title), ['序 / 卷首简介', '1', '2', '3']);

    // 4. 无标题 >48KB 长文按 ~32KB 自动换行兜底分段 + UTF-16LE 验证
    const plainLine = '无章节标题的纯散文测试段落一行文字凑够字节长度。\n';
    const bigPlainPath = path.join(tmpDir, 'no-headings-utf16le.txt');
    const u16Payload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(plainLine.repeat(1200), 'utf16le')]);
    fs.writeFileSync(bigPlainPath, u16Payload);
    const fallbackToc = await parseTxtTocStream(bigPlainPath, { bookTitle: '无标题散文' });
    assert.equal(fallbackToc.encoding, 'utf-16le');
    assert.equal(fallbackToc.autoSegmented, true);
    assert.ok(fallbackToc.chapters.length >= 2);
    const seg0 = await readTxtChapterContent({ realPath: bigPlainPath, toc: fallbackToc, chapterIndex: 0 });
    assert.ok(seg0.contentText.includes('无章节标题的纯散文测试段落'));

    // 5. >512KB 超巨单章自动分页切块读取验证
    const hugeChPath = path.join(tmpDir, 'huge-single-chapter.txt');
    fs.writeFileSync(hugeChPath, '第1章 巨章\n' + '超长单章测试行内容填充字节。\n'.repeat(16000) + '第2章 尾声\n收官。\n', 'utf8');
    const hugeToc = await parseTxtTocStream(hugeChPath);
    const chunk0 = await readTxtChapterContent({ realPath: hugeChPath, toc: hugeToc, chapterIndex: 0, chunkIndex: 0 });
    assert.equal(chunk0.truncatedLargeChapter, true);
    assert.ok(chunk0.totalChunks >= 2);
    const chunk1 = await readTxtChapterContent({ realPath: hugeChPath, toc: hugeToc, chapterIndex: 0, chunkIndex: 1 });
    assert.equal(chunk1.chunkIndex, 1);
    assert.ok(chunk1.contentText.includes('超长单章测试行内容填充字节'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BKS-4: 通用 ZIP 原语安全防线（ZIP Slip / 炸弹熔断）、EPUB 解析与强对抗 XSS 净化', async () => {
  clearZipCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-books-epub-'));
  try {
    // 1. ZIP 安全原语：ZIP Slip、隐藏文件、允许扩展名与真实 Deflate 炸弹拦截
    assert.equal(sanitizeZipEntryName('../evil.xhtml'), null);
    assert.equal(sanitizeZipEntryName('.hidden/file.xhtml'), null);
    assert.equal(sanitizeZipEntryName('__MACOSX/._chap1.xhtml'), null);
    assert.ok(sanitizeZipEntryName('OEBPS/text/chap1.xhtml', { allowedExts: new Set(['.xhtml']) }));

    const bombZip = path.join(tmpDir, 'bomb.epub');
    fs.writeFileSync(bombZip, buildTestZip([
      { name: 'OEBPS/chap.xhtml', data: Buffer.alloc(128 * 1024, 0x41), compress: true, fakeUncompressedSize: 64 }
    ]));
    await assert.rejects(
      () => readZipEntryBuffer(bombZip, 'OEBPS/chap.xhtml', { maxUncompressedBytes: 8 * 1024 }),
      (err) => err && err.code === 'ZIP_BOMB_LIMIT' && err.statusCode === 413
    );

    // 2. 强对抗 XSS 净化单元测试（直接针对 sanitizeEpubXhtml & sanitizeEpubCss）
    const adversarialXhtml = `<?xml version="1.0" encoding="utf-8"?>
<html><head><title>Evil Test</title><script>alert('head')</script></head>
<body>
  <p id="p1" onclick="alert(1)" style="position:fixed;z-index:9999;color:green;background:url(javascript:alert(9))">安全正文A</p>
  <script>alert(1)</script>
  <scr<script>ipt>alert(2)</script>
  <img src="x" onerror="alert(3)"/>
  <img src="https://tracker.evil/pixel.png"/>
  <a href="javascript:alert(4)">坏链接1</a>
  <a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(5)">坏链接2</a>
  <a href="jav&#x09;ascript:alert(6)">坏链接3</a>
  <iframe src="https://evil.test">iframe内容不应保留</iframe>
  <svg onload="alert(7)"><script>alert(8)</script><animate onbegin="alert(9)"/><image xlink:href="../images/pic1.jpg"/></svg>
  <div/>保留闭合后文本
</body></html>`;

    const clean = sanitizeEpubXhtml(adversarialXhtml, {
      bookId: 'bk-test123',
      entryPath: 'OEBPS/text/chap1.xhtml',
      spinePathToIndex: new Map([['oebps/text/chap2.xhtml', 1]])
    });
    assert.ok(!/<script/i.test(clean.html), '严禁保留任何 <script>');
    assert.ok(!/onerror=|onclick=|onload=|onbegin=/i.test(clean.html), '严禁保留任何 on* 事件属性');
    assert.ok(!/javascript:/i.test(clean.html), '严禁保留任何 javascript: 伪协议（含实体/空白混淆）');
    assert.ok(!/<iframe/i.test(clean.html) && !clean.html.includes('iframe内容不应保留'), '严禁保留 iframe 及其子树');
    assert.ok(!/tracker\.evil/i.test(clean.html), '严禁保留远程追踪图片外链');
    assert.ok(clean.html.includes('安全正文A') && clean.html.includes('保留闭合后文本'), '合法正文与自闭合 div 后的正文必须完整保留');
    assert.ok(clean.html.includes('position: static') && clean.html.includes('z-index: 10'), 'fixed/高 z-index 必须降级钳位');
    assert.ok(clean.html.includes('/api/books/epub/asset?id=bk-test123&amp;entry=OEBPS%2Fimages%2Fpic1.jpg'), 'SVG 内安全 <image> 必须转为受控站内资产 <img>');

    const cleanCss = sanitizeEpubCss(`
      @import "https://evil.com/x.css";
      body { position: fixed; z-index: 9999; color: #222; }
      .a { width: exp/*x*/ression(alert(1)); background: url(\\6a avascript:alert(2)); -moz-binding: url("x"); }
      p { text-indent: 2em; background: url("../images/pic1.jpg"); }
    `, { bookId: 'bk-test123', entryPath: 'OEBPS/styles/main.css' });
    assert.ok(!/@import/i.test(cleanCss));
    assert.ok(!/expression|moz-binding|javascript:/i.test(cleanCss));
    assert.ok(cleanCss.includes('.bk-epub-scope .bk-epub-body') && cleanCss.includes('position: static'));
    assert.ok(cleanCss.includes('.bk-epub-scope p') && cleanCss.includes('/api/books/epub/asset?id=bk-test123&entry=OEBPS%2Fimages%2Fpic1.jpg'));

    // 3. 合成 EPUB 解析与章节读取验证
    const coverPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const picJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const epubPath = path.join(tmpDir, 'sample.epub');
    fs.writeFileSync(epubPath, buildSyntheticEpub({ coverPng, picJpg, extraChapHtml: adversarialXhtml }));

    const pkg = await parseEpubPackage(epubPath);
    assert.equal(pkg.metadata.title, '星辰测试集');
    assert.equal(pkg.metadata.creator, '测试作者');
    assert.equal(pkg.coverEntry?.name, 'OEBPS/images/cover.png');
    assert.equal(pkg.chapters.length, 2);
    assert.ok(pkg.navTree.length >= 2);

    const ch0 = await readEpubChapterContent({ epubPath, bookId: 'bk-demo', pkg, chapterIndex: 0 });
    assert.ok(ch0.html.includes('阳光穿透了黎明的薄雾'));
    assert.ok(ch0.html.includes('data-epub-spine="1"') && ch0.html.includes('data-epub-fragment="part2"'));
    assert.ok(ch0.styles.includes('.bk-epub-scope p.lead'));

    const ch1 = await readEpubChapterContent({ epubPath, bookId: 'bk-demo', pkg, chapterIndex: 1 });
    assert.ok(!/<script|onerror=|javascript:|<iframe/i.test(ch1.html));
    assert.ok(ch1.html.includes('安全正文A'));
  } finally {
    clearZipCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BKS-5: /api/books/* 全接口端到端（五重安全门禁 403、TTF 206 Range 字体、EPUB 净化直出拦截、分级锁无痕隔离与 /api/rescan）', async () => {
  clearZipCache();
  clearMatureBookTocCache();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-books-srv-'));
  try {
    const portalRoot = path.join(tmpRoot, 'portal');
    const diskRoot = path.join(tmpRoot, 'diskF');
    const litDir = path.join(diskRoot, '4.文学');
    const webnovelDir = path.join(litDir, '1.小说', '1.网文', '1.网文-起点');
    const lightnovelDir = path.join(litDir, '1.小说', '2.轻小说');
    const matureDir = path.join(litDir, '1.小说', '4.成人小说');
    const backupArchiveDir = path.join(litDir, '1.小说', '5.知轩藏书备份');
    const draftDir = path.join(litDir, '6.小说备份');
    const fontsDir = path.join(litDir, '4.字体');
    const privDir = path.join(litDir, '99.隐私测试');
    const auxDir = path.join(litDir, '3.书源');

    for (const d of [portalRoot, path.join(portalRoot, 'data'), path.join(portalRoot, 'template'), webnovelDir, lightnovelDir, matureDir, backupArchiveDir, draftDir, fontsDir, privDir, auxDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.copyFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), path.join(portalRoot, 'template', 'portal.html'));

    // 1. 准备各区测试资产
    // 网文 GB18030
    const gbkBookBuf = Buffer.concat([
      Buffer.from([0xb5, 0xda, 0x31, 0xd5, 0xc2, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a]), // "第1章 中文\n"
      Buffer.from([0xd5, 0xfd, 0xce, 0xc4, 0xba, 0xac, 0xc4, 0xda, 0xc8, 0xdd, 0x0a]), // "正文含内容\n"
      Buffer.from([0xb5, 0xda, 0x32, 0xd5, 0xc2, 0x20, 0xc6, 0xf0, 0xb5, 0xe3, 0x0a]), // "第2章 起点\n"
      Buffer.from([0xc6, 0xf0, 0xb5, 0xe3, 0xd5, 0xfd, 0xce, 0xc4, 0x0a])
    ]);
    fs.writeFileSync(path.join(webnovelDir, '问道长生 作者：测试作家.txt'), gbkBookBuf);
    fs.writeFileSync(path.join(webnovelDir, '十章进度.txt'),
      Array.from({ length: 10 }, (_, i) => '第' + (i + 1) + '章 旅途\n这是本章的正文。\n').join(''));

    // 轻小说 EPUB（含强对抗 XSS 与封面）
    const coverPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44]);
    const picJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    fs.writeFileSync(path.join(lightnovelDir, '星尘物语.epub'), buildSyntheticEpub({
      title: '星尘物语',
      creator: '轻小说作者',
      coverPng,
      picJpg,
      extraChapHtml: `<html><body><script>alert(1)</script><p onclick="alert(2)">第二章 秘密关键词</p></body></html>`
    }));

    // 隐藏属性测试文件（门禁 5 验证）与目录 Junction 逃逸测试书
    const hiddenTxt = path.join(lightnovelDir, '隐藏秘籍.txt');
    fs.writeFileSync(hiddenTxt, '第1章 隐藏内容\n不该被隐藏属性放行。', 'utf8');
    try { execFileSync('attrib', ['+h', hiddenTxt], { windowsHide: true }); } catch {}

    const juncBookSubdir = path.join(lightnovelDir, '重解析点子目录');
    fs.mkdirSync(juncBookSubdir, { recursive: true });
    fs.writeFileSync(path.join(juncBookSubdir, '替身书.txt'), '第1章 正常\n合法文本。', 'utf8');
    const outsideTrapDir = path.join(tmpRoot, 'outside-trap');
    fs.mkdirSync(outsideTrapDir, { recursive: true });
    fs.writeFileSync(path.join(outsideTrapDir, '替身书.txt'), '第1章 逃逸\n盘外秘密！', 'utf8');

    // 0 字节草稿过滤 + 有效草稿保留
    fs.writeFileSync(path.join(draftDir, '废稿占位.txt'), Buffer.alloc(0));
    fs.writeFileSync(path.join(draftDir, '半龙的旅行手记.txt'), '今天去了一趟森林边缘，记录随笔。', 'utf8');

    // 冷备保护归档包（故意写无效 ZIP 头，验证扫描器绝不会去打开或解压）
    fs.writeFileSync(path.join(backupArchiveDir, '知轩藏书备份.zip'), 'NOT-EVEN-OPENED-COLD-ARCHIVE');

    // 隐私目录文件 & 辅助书源（绝不进入公开索引）
    fs.writeFileSync(path.join(privDir, '私人密码小说.txt'), '第1章 机密', 'utf8');
    fs.writeFileSync(path.join(auxDir, '书源列表.txt'), '辅助文本', 'utf8');

    // 字体 TTF + .zip 重复包（跳过 .zip）
    const ttfBuf = buildSyntheticTtfFont({ enFamily: 'LXGW WenKai Test', zhFamily: '霞鹜测试楷体' });
    fs.writeFileSync(path.join(fontsDir, '霞鹜文楷测试.ttf'), ttfBuf);
    fs.writeFileSync(path.join(fontsDir, '霞鹜文楷测试.zip'), 'skip-font-zip');
    const parsedFontMeta = parseOpenTypeFontMeta(path.join(fontsDir, '霞鹜文楷测试.ttf'));
    assert.equal(parsedFontMeta.family, 'LXGW WenKai Test');

    // 分级私密小说（4.成人小说）
    fs.writeFileSync(path.join(matureDir, '禁断秘典 作者：私密作者.txt'), '第1章 秘密开篇\n私密文学关键字在这里。\n第2章 后续\n更多私密内容。\n', 'utf8');

    // 2. 配置磁盘身份、密码锁与数据库
    const idObj = createNewDiskIdentity({ diskUid: 'disk-f-booktest', role: 'primary', label: '文学测试盘' });
    writeDiskIdentity(diskRoot, idObj);
    const cfg = {
      version: '2.1.0',
      libraryTitle: '文学测试馆',
      portalDir: portalRoot,
      server: { host: '127.0.0.1', port: 0 },
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json', '99.隐私测试'] },
      matureVault: { enabled: true, folderNames: ['成人小说'], sources: [] },
      drives: [{ id: 'F', diskUid: 'disk-f-booktest', root: diskRoot, volumeLabel: '测试盘', volumeSerial: 'TESTBK01', role: 'primary', label: '文学测试盘' }],
      categories: [{ id: 'literature', order: 4, title: '文学', sources: [{ drive: 'F', path: '4.文学', strategy: 'tree', diskUid: 'disk-f-booktest' }] }]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2));
    setVaultPassword(portalRoot, 'book-secret-99');

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({ diskUid: 'disk-f-booktest', displayCode: 'F', label: '文学测试盘', role: 'primary', lastMountRoot: diskRoot, volumeSerial: 'TESTBK01', isOnline: true, lastScanAtMs: Date.now() });
    db.replaceDiskItems('disk-f-booktest', [{
      id: 'lit-root', workKey: 'literature::1.小说', diskUid: 'disk-f-booktest', categoryId: 'literature',
      subCategory: '小说', folderPath: ['1.小说'], name: '小说', rawName: '1.小说',
      relPath: '4.文学\\1.小说', type: 'dir', ext: '', sizeBytes: 0, mtimeMs: Date.now(), pinned: false, sortOrder: 0, meta: {}
    }]);
    db.close();

    const mounts = new Map([[idObj.diskUid, diskRoot]]);
    publish(portalRoot, { mounts });

    const idx = await scanBooksIndex({ config: cfg, portalRoot, mounts, writeToDisk: true });
    assert.equal(idx.schemaVersion, BOOKS_INDEX_SCHEMA);
    // 核对公开磁盘索引绝不包含分级书或隐私书或 0 字节废稿
    const diskIndexRaw = fs.readFileSync(path.join(portalRoot, 'data', 'books-index.json'), 'utf8');
    assert.ok(!diskIndexRaw.includes('禁断秘典'), '磁盘 books-index.json 严禁包含分级书名');
    assert.ok(!diskIndexRaw.includes('成人小说'), '磁盘 books-index.json 严禁包含分级路径');
    assert.ok(!diskIndexRaw.includes('私人密码小说'), '磁盘 books-index.json 严禁包含隐私文件');
    assert.ok(!diskIndexRaw.includes('废稿占位'), '磁盘 books-index.json 应过滤 0 字节占位文件');
    assert.equal(idx.fonts.length, 1, '应仅索引 1 个合法 TTF 字体并跳过 .zip');
    const coldArch = idx.books.find((b) => b.fileName === '知轩藏书备份.zip');
    assert.ok(coldArch && coldArch.isArchiveProtected === true && coldArch.readable === false);

    // 3. 启动服务端进行全链路门禁与接口测试
    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: '测试盘', volumeSerial: 'TESTBK01', driveType: 'Removable', ready: true }],
      runScanFn: async () => ({ ok: true }),
      runBuildFn: async () => true
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    let progressKey;
    const peerPath = path.join(tmpRoot, 'peer.db');

    try {
      // 门禁 1：未授权跨站访问全部拦截 403
      for (const ep of ['/api/books/index', '/api/books/toc?id=x', '/api/books/chapter?id=x', '/api/books/search?id=x&q=a', '/api/books/fonts', '/api/books/cover?id=x', '/api/books/epub/asset?id=x&entry=a.png', '/api/books/font?id=x']) {
        const r = await fetch(`${base}${ep}`, { headers: { origin: 'https://evil.example' } });
        assert.equal(r.status, 403, `${ep} 跨站请求必须拦截 403`);
      }

      const rc = await fetch(`${base}/api/catalog`, { method: 'POST', headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' } });
      const token = (await rc.json()).session;
      const authHeaders = { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin', 'x-portal-token': token };

      // 公开索引（未解锁）
      const rIdx = await fetch(`${base}/api/books/index`, { headers: authHeaders });
      assert.equal(rIdx.status, 200);
      const jIdx = await rIdx.json();
      assert.equal(jIdx.vaultUnlocked, false);
      assert.ok(!jIdx.books.books.some((b) => b.title.includes('禁断秘典')), '未解锁绝不可返回分级书');

      const txtBook = jIdx.books.books.find((b) => b.title === '问道长生');
      const epubBook = jIdx.books.books.find((b) => b.title === '星尘物语');
      const hiddenBook = jIdx.books.books.find((b) => b.title === '隐藏秘籍');
      const fontRec = jIdx.books.fonts[0];
      assert.ok(txtBook && epubBook && fontRec);

      // 门禁 5：Win32 Hidden 属性文件实机拦截 403
      if (hiddenBook) {
        const rHid = await fetch(`${base}/api/books/toc?id=${encodeURIComponent(hiddenBook.id)}`, { headers: authHeaders });
        assert.equal(rHid.status, 403, 'Win32 隐藏属性文件必须被 check-attr 门禁拦截 403');
      }

      // GB18030 TXT 目录、章节与搜词
      const rTxtToc = await fetch(`${base}/api/books/toc?id=${encodeURIComponent(txtBook.id)}`, { headers: authHeaders });
      assert.equal(rTxtToc.status, 200);
      const jTxtToc = await rTxtToc.json();
      assert.equal(jTxtToc.encoding, 'gb18030');
      assert.equal(jTxtToc.chapters.length, 2);

      const rTxtCh0 = await fetch(`${base}/api/books/chapter?id=${encodeURIComponent(txtBook.id)}&chapter=0`, { headers: authHeaders });
      const jTxtCh0 = await rTxtCh0.json();
      assert.ok(jTxtCh0.contentText.includes('正文含内容'));

      const rTxtSearch = await fetch(`${base}/api/books/search?id=${encodeURIComponent(txtBook.id)}&q=${encodeURIComponent('起点')}`, { headers: authHeaders });
      const jTxtSearch = await rTxtSearch.json();
      assert.equal(jTxtSearch.totalMatches, 2);

      // 冷备归档保护拒绝当小说在线打开
      const rCold = await fetch(`${base}/api/books/toc?id=${encodeURIComponent(coldArch.id)}`, { headers: authHeaders });
      assert.equal(rCold.status, 400);

      // EPUB 封面、XSS 净化章节、资产白名单与禁止直出 XHTML
      const rCov = await fetch(`${base}/api/books/cover?id=${encodeURIComponent(epubBook.id)}&token=${encodeURIComponent(token)}`, { headers: authHeaders });
      assert.equal(rCov.status, 200);
      assert.deepEqual(Buffer.from(await rCov.arrayBuffer()), coverPng);

      const rEpCh1 = await fetch(`${base}/api/books/chapter?id=${encodeURIComponent(epubBook.id)}&chapter=1`, { headers: authHeaders });
      const jEpCh1 = await rEpCh1.json();
      assert.ok(!/<script|onerror=|onclick=/i.test(jEpCh1.html));
      assert.ok(jEpCh1.html.includes('秘密关键词'));

      const rEpAssetOk = await fetch(`${base}/api/books/epub/asset?id=${encodeURIComponent(epubBook.id)}&entry=${encodeURIComponent('OEBPS/images/pic1.jpg')}`, { headers: authHeaders });
      assert.equal(rEpAssetOk.status, 200);
      assert.deepEqual(Buffer.from(await rEpAssetOk.arrayBuffer()), picJpg);

      const rEpSvg = await fetch(`${base}/api/books/epub/asset?id=${encodeURIComponent(epubBook.id)}&entry=${encodeURIComponent('OEBPS/images/evil.svg')}`, { headers: authHeaders });
      assert.equal(rEpSvg.status, 200);
      assert.equal(rEpSvg.headers.get('content-security-policy'), 'sandbox');
      const cleanSvgText = await rEpSvg.text();
      assert.ok(!/<script|onload=/i.test(cleanSvgText));

      const rEpAssetBlockXhtml = await fetch(`${base}/api/books/epub/asset?id=${encodeURIComponent(epubBook.id)}&entry=${encodeURIComponent('OEBPS/text/chap1.xhtml')}`, { headers: authHeaders });
      assert.equal(rEpAssetBlockXhtml.status, 403, '禁止通过资产接口直出 .xhtml 文件');

      // 字体 206 Range 懒加载流式响应
      const rFonts = await fetch(`${base}/api/books/fonts`, { headers: authHeaders });
      assert.equal((await rFonts.json()).fonts.length, 1);

      const rFontRange = await fetch(`${base}/api/books/font?id=${encodeURIComponent(fontRec.id)}`, {
        headers: { ...authHeaders, range: 'bytes=0-15' }
      });
      assert.equal(rFontRange.status, 206);
      assert.equal(rFontRange.headers.get('accept-ranges'), 'bytes');
      const fontSlice = Buffer.from(await rFontRange.arrayBuffer());
      assert.equal(fontSlice.length, 16);
      assert.deepEqual(fontSlice, ttfBuf.subarray(0, 16));

      // 门禁 4：索引生成后将子目录偷梁换柱为盘外 Directory Junction，realpath 必须拦截 403
      const juncBook = jIdx.books.books.find((b) => b.title === '替身书');
      assert.ok(juncBook);
      fs.rmSync(juncBookSubdir, { recursive: true, force: true });
      let juncReady = false;
      try {
        execFileSync('cmd.exe', ['/c', 'mklink', '/J', juncBookSubdir, outsideTrapDir], { windowsHide: true });
        juncReady = true;
      } catch {}
      if (juncReady) {
        const rJunc = await fetch(`${base}/api/books/toc?id=${encodeURIComponent(juncBook.id)}`, { headers: authHeaders });
        assert.equal(rJunc.status, 403, '跨边界 Junction 重解析点逃逸必须拦截 403');
      }

      // 普通书籍阅读进度与书签持久化
      const rMark = await fetch(`${base}/api/books/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          bookId: txtBook.id,
          status: 'watching',
          starred: true,
          rating: 5,
          note: '非常好读的网文',
          lastPosition: { chapterIndex: 1, chapterTitle: '第2章 起点', scrollRatio: 0.42, encoding: 'gb18030' },
          bookmarks: [{ id: 'bm-1', chapterIndex: 1, chapterTitle: '第2章 起点', paraIndex: 0, scrollRatio: 0.42, excerpt: '起点正文', createdAtMs: 1765920000000 }],
          touchOpen: true
        })
      });
      assert.equal(rMark.status, 200);
      const rIdxAfterMark = await (await fetch(`${base}/api/books/index`, { headers: authHeaders })).json();
      assert.equal(rIdxAfterMark.marks[txtBook.workKey]?.rating, 5);
      assert.equal(rIdxAfterMark.marks[txtBook.workKey]?.bookmarks?.length, 1);

      // TXT 目录按需生成。写入位置、单独改笔记、重读书架都要保留总章数。
      const ten = jIdx.books.books.find((b) => b.title === '十章进度');
      progressKey = ten.workKey;
      const toc = await (await fetch(base + '/api/books/toc?id=' + encodeURIComponent(ten.id), { headers: authHeaders })).json();
      assert.equal(toc.chapters.length, 10);
      const postMark = async (patch) => {
        const res = await fetch(base + '/api/books/mark', {
          method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ bookId: ten.id, ...patch })
        });
        assert.equal(res.status, 200);
        return (await res.json()).mark;
      };
      const lp = { chapterIndex: 5, scrollRatio: 0, totalChapters: toc.chapters.length };
      assert.equal((await postMark({ lastPosition: lp })).lastPosition.totalChapters, 10);
      assert.equal((await postMark({ note: '单改笔记' })).lastPosition.totalChapters, 10);
      const refreshed = await (await fetch(base + '/api/books/index', { headers: authHeaders })).json();
      assert.equal(refreshed.marks[progressKey].lastPosition.totalChapters, 10);
      assert.equal((await postMark({ lastPosition: { ...lp, totalChapters: -1 } })).lastPosition.totalChapters, undefined);
      const check = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
      try { assert.equal(check.getUserMark(progressKey).lastPosition.totalChapters, undefined); }
      finally { check.close(); }
      await postMark({ lastPosition: lp });

      // A、B 从相同记录分开。A 更新标注，B 在还没同步时打开或继续阅读。
      const localPath = path.join(portalRoot, 'data', 'library.db');
      const syncFrom = async (from, to) => {
        const source = openLibraryDb(from);
        try { await source.syncBidirectional(to); } finally { source.close(); }
      };
      for (const touchOnly of [true, false]) {
        const baseBookmark = { id: 'b', chapterIndex: 1, createdAtMs: 10 };
        await postMark({ starred: false, rating: null, note: '初始笔记', tags: ['初始'], bookmarks: [baseBookmark] });
        await syncFrom(localPath, peerPath);
        const remote = openLibraryDb(peerPath);
        const remoteNote = touchOnly ? '另一端打开前的修改' : '另一端翻章前的修改';
        try {
          const pos = remote.getUserMark(progressKey).lastPosition;
          remote.upsertUserMark(progressKey, {
            note: remoteNote, starred: true, rating: 5,
            lastPosition: { ...pos, tags: ['初始', '新增'], bookmarks: [...pos.bookmarks, { id: 'a', chapterIndex: 4, createdAtMs: 20 }] }
          });
        } finally { remote.close(); }
        await new Promise(resolve => setTimeout(resolve, 12));
        await postMark(touchOnly ? { touchOpen: true } : { lastPosition: { ...lp, scrollRatio: 0.25 } });
        await syncFrom(localPath, peerPath);
        await syncFrom(peerPath, localPath);
        for (const dbPath of [localPath, peerPath]) {
          const db = openLibraryDb(dbPath);
          try {
            const view = extractBookMarkView(db.getUserMark(progressKey));
            assert.equal(view.note, remoteNote);
            assert.equal(view.starred, true);
            assert.equal(view.rating, 5);
            assert.deepEqual(view.tags, ['初始', '新增']);
            assert.deepEqual(view.bookmarks.map(b => b.id).sort(), ['a', 'b']);
            assert.equal(view.openCount, 1);
            assert.equal(view.lastPosition.scrollRatio, touchOnly ? 0 : 0.25);
          } finally { db.close(); }
        }
      }

      // 真实阅读器函数联通本机临时 HTTP 服务。仅替换显示层和定时器。
      const { ctx } = readerSessionFixture();
      const html = fs.readFileSync(path.join(portalRoot, 'template', 'portal.html'), 'utf8');
      const snippet = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
      Object.assign(ctx, {
        fetch, apiHeaders: () => authHeaders, findBookById: () => ten, clearTimeout: () => {},
        getBookMark: b => ctx.booksState.marks[b.workKey] || {}
      });
      ctx.state.serverBase = base;
      ctx.booksState.marks = {};
      ctx.$bkRdScrollPaper.querySelector = () => null;
      vm.runInContext(
        snippet('async function saveBookMarkApi(', 'async function openBookTargetApi(') +
        snippet('async function fetchBookChapterPayload(', 'function getNextScrollChapterTarget(') +
        snippet('function buildCurrentProgressPayload()', 'function updateReaderHeaderAndProgressUi()') +
        snippet('function getBookReadingPercent(', 'function getBookCoverHtml('), ctx);
      const save = ctx.saveBookMarkApi;
      const opened = [];
      ctx.saveBookMarkApi = (...args) => {
        const sent = save(...args);
        opened.push(sent);
        return sent;
      };
      await ctx.openBookReader(ten.id, { chapterIndex: 5 });
      await Promise.all(opened);
      assert.equal(opened.length, 1);
      await ctx.closeBookReader();
      const afterRead = await (await fetch(base + '/api/books/index', { headers: authHeaders })).json();
      const freshBook = afterRead.books.books.find(b => b.id === ten.id);
      assert.equal(afterRead.marks[progressKey].openCount, 2);
      assert.equal(ctx.getBookProgressLabel(freshBook, afterRead.marks[progressKey]), '50%');
      assert.equal(afterRead.marks[progressKey].bookmarks.length, 2);

      // 4. 分级私密无痕隔离完整闭环验证
      // 4a) 解锁 Vault
      const rUnlock = await fetch(`${base}/api/vault/unlock`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'book-secret-99' })
      });
      const jUnlock = await rUnlock.json();
      assert.equal(rUnlock.status, 200);
      const vt = jUnlock.vaultToken;

      const rIdxUnlocked = await fetch(`${base}/api/books/index`, { headers: { ...authHeaders, 'x-vault-token': vt } });
      const jIdxUnlocked = await rIdxUnlocked.json();
      assert.equal(jIdxUnlocked.vaultUnlocked, true);
      const matureBook = jIdxUnlocked.books.books.find((b) => b.title === '禁断秘典');
      assert.ok(matureBook && matureBook.isMature === true, '解锁后内存索引应包含分级文学');

      // 4b) 未带或带伪造 vt 访问已知分级 bookId 必须返回 403 { locked: true }
      for (const ep of [
        `/api/books/toc?id=${encodeURIComponent(matureBook.id)}`,
        `/api/books/chapter?id=${encodeURIComponent(matureBook.id)}&chapter=0`,
        `/api/books/search?id=${encodeURIComponent(matureBook.id)}&q=${encodeURIComponent('私密')}`
      ]) {
        const rLocked = await fetch(`${base}${ep}`, { headers: authHeaders });
        assert.equal(rLocked.status, 403, `未携带 vt 访问 ${ep} 必须返回 403`);
        const jLocked = await rLocked.json();
        assert.equal(jLocked.locked, true);
      }

      // 4c) 携带有效 vt 可流式分章、读章节与搜词
      const rMatToc = await fetch(`${base}/api/books/toc?id=${encodeURIComponent(matureBook.id)}`, { headers: { ...authHeaders, 'x-vault-token': vt } });
      assert.equal(rMatToc.status, 200);
      assert.equal((await rMatToc.json()).chapters.length, 2);

      const rMatCh0 = await fetch(`${base}/api/books/chapter?id=${encodeURIComponent(matureBook.id)}&chapter=0`, { headers: { ...authHeaders, 'x-vault-token': vt } });
      assert.equal(rMatCh0.status, 200);
      assert.ok((await rMatCh0.json()).contentText.includes('私密文学关键字在这里'));

      // 4d) 验证分级文学绝对无痕：不写 TOC 缓存文件、不写 books-index、即使已解锁调用 /api/books/mark 仍拒绝 403 绝不写库
      const tocFiles = fs.existsSync(path.join(portalRoot, 'data', 'book-tocs')) ? fs.readdirSync(path.join(portalRoot, 'data', 'book-tocs')) : [];
      assert.ok(!tocFiles.some((f) => f.includes(matureBook.id)), '分级文学严禁在 data/book-tocs/ 生成缓存文件');

      const rMatMark = await fetch(`${base}/api/books/mark`, {
        method: 'POST',
        headers: { ...authHeaders, 'x-vault-token': vt, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: matureBook.id, workKey: matureBook.workKey, starred: true, note: '绝不可落盘' })
      });
      assert.equal(rMatMark.status, 403, '分级文学严禁写入 SQLite user_marks');

      const checkDb = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
      assert.equal(checkDb.getUserMark(matureBook.workKey), null, 'SQLite user_marks 中分级书籍记录必须为 null');
      checkDb.close();

      // 5. /api/rescan 联动刷新文学索引
      fs.writeFileSync(path.join(webnovelDir, '新书上架 作者：新作者.txt'), '第1章 新开端\n全新内容。', 'utf8');
      const rRescan = await fetch(`${base}/api/rescan`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'incremental' })
      });
      assert.equal(rRescan.status, 200);

      const rIdxPostRescan = await (await fetch(`${base}/api/books/index`, { headers: authHeaders })).json();
      assert.ok(rIdxPostRescan.books.books.some((b) => b.title === '新书上架'), '/api/rescan 必须自动重建文学索引');
    } finally {
      await new Promise((r) => srv.close(r));
    }

    const reopened = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    try {
      assert.equal(extractBookMarkView(reopened.getUserMark(progressKey)).lastPosition.totalChapters, 10);
      await reopened.syncBidirectional(peerPath);
    } finally { reopened.close(); }
    const peer = openLibraryDb(peerPath);
    try {
      const view = extractBookMarkView(peer.getUserMark(progressKey));
      assert.equal(view.lastPosition.totalChapters, 10);
      assert.equal(view.lastPosition.chapterIndex, 5);
      assert.equal(view.note, '另一端翻章前的修改');
    } finally { peer.close(); }
  } finally {
    clearZipCache();
    clearMatureBookTocCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('文学书架进度：十章第六章为 50%，未知总数只显示章节，旧 EPUB 可用索引', () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const start = html.indexOf('function getBookReadingPercent(');
  const end = html.indexOf('function getBookCoverHtml(', start);
  assert.ok(start > 0 && end > start);
  const api = vm.runInNewContext(html.slice(start, end) +
    '\n({ percent: getBookReadingPercent, label: (...args) => getBookProgressLabel(...args) })');
  const view = (totalChapters, scrollRatio = 0) =>
    extractBookMarkView({ lastPosition: { chapterIndex: 5, totalChapters, scrollRatio } });
  assert.equal(api.percent({}, view(10)), 50);
  assert.equal(api.label({}, view(10, 0.5)), '55%');
  assert.equal(api.label({ chapterCount: 10 }, view(undefined)), '50%');
  assert.equal(api.label({}, { lastPosition: { encoding: 'auto' } }), '');
  assert.equal(api.label({}, { lastPosition: { chapterIndex: 0, totalChapters: 1, scrollRatio: 1 } }), '100%');
  for (const bad of [undefined, null, 0, -1, 5, 5.5, 1e25, true, [10], 'x']) {
    const mk = view(bad, 0.7);
    assert.equal(mk.lastPosition.totalChapters, undefined);
    assert.equal(api.percent({}, mk), 0);
    assert.equal(api.label({}, mk), '第 6 章');
  }
});

test('文学双库按书签 ID 合并，保留删除记录，清历史不覆盖另一端的新增标注', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-bm-sync-'));
  const paths = ['left.db', 'right.db'].map(name => path.join(dir, name));
  const key = 'book::sync';
  const mark = (id, chapterIndex) => ({ id, chapterIndex, createdAtMs: 100 });
  const withDb = async (index, fn) => {
    const db = openLibraryDb(paths[index]);
    try { return await fn(db); } finally { db.close(); }
  };
  const sync = (i) => withDb(i, db => db.syncBidirectional(paths[1 - i]));
  const save = (i, time, patch) => withDb(i, db => {
    const pos = db.getUserMark(key)?.lastPosition || {};
    db.upsertUserMark(key, { lastPosition: { ...pos, ...patch }, updatedAtMs: time });
  });
  try {
    await save(0, 100, { chapterIndex: 1, bookmarks: [mark('old', 1)], tags: ['起点'] });
    await withDb(0, db => db.setMeta('fields:' + key, JSON.stringify({ position: 100 }))); // 旧版位置时间
    await sync(0);
    await save(0, 200, { bookmarks: [mark('L', 3)], tags: ['重读'] });
    await save(1, 300, { bookmarks: [mark('old', 1), mark('R', 4)], chapterIndex: 6 });
    await sync(1);
    await sync(0);
    for (const i of [0, 1]) await withDb(i, db => {
      const pos = db.getUserMark(key).lastPosition;
      assert.deepEqual(pos.bookmarks.map(b => b.id).sort(), ['L', 'R']);
      assert.deepEqual(pos.tags, ['重读']);
      assert.equal(pos.chapterIndex, 6);
    });
    await save(0, 400, { bookmarks: [mark('Z', 7)] });
    await withDb(1, db => db.clearTrackingHistory({ scope: 'recent', nowMs: 500 }));
    await sync(1);
    await sync(0);
    await withDb(0, db => {
      const pos = db.getUserMark(key).lastPosition;
      assert.deepEqual(pos.bookmarks, [mark('Z', 7)]);
      assert.equal(pos.chapterIndex, undefined);
      db.clearUserMark(key, 600);
    });
    await sync(0);
    await sync(1);
    await withDb(1, db => assert.equal(db.getUserMark(key).lastPosition, null));
    // 同毫秒冲突，删除优先。旧版本的整条清空也必须阻止异机旧书签复活。
    await save(0, 700, { bookmarks: [mark('edit', 8)] });
    await sync(0);
    await save(0, 800, { bookmarks: [] });
    await save(1, 800, { bookmarks: [mark('edit', 9), mark('new', 10)] });
    await sync(1);
    await withDb(0, db => {
      assert.deepEqual(db.getUserMark(key).lastPosition.bookmarks, [mark('new', 10)]);
      db.clearUserMark(key, 900);
      db.setMeta('fields:' + key, JSON.stringify({ note: 900, starred: 900, status: 900, rating: 900, position: 900 }));
    });
    await sync(1);
    await withDb(1, db => assert.equal(db.getUserMark(key).lastPosition, null));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function bookSaveFixture() {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const code = html.slice(html.indexOf('function buildCurrentProgressPayload()'), html.indexOf('function updateReaderHeaderAndProgressUi()'));
  const timers = new Set(), calls = [], messages = [];
  const reader = {
    book: { workKey: 'book::A', id: 'A' }, chapters: [{ title: '开头' }, { title: '结尾' }],
    chapterIndex: 0, totalChapters: 2, totalPages: 5, pageIndex: 0
  };
  const ctx = {
    bookReaderState: reader, bookPrefs: { pageMode: 'paged' },
    state: { serverOnline: true, serverBase: '' }, booksState: { marks: {}, matureSessionProgress: new Map() },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    showToast: msg => messages.push(msg), apiHeaders: () => ({}),
    fetch: async (_, opts) => {
      const payload = JSON.parse(opts.body);
      calls.push(payload);
      return ctx.reply(payload);
    },
    reply: payload => ({ ok: true, json: async () => ({ ok: true, mark: payload }) })
  };
  vm.runInNewContext(code, ctx);
  const tick = async () => {
    const fn = timers.values().next().value;
    assert.ok(fn);
    timers.delete(fn);
    await fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  return { ctx, reader, calls, messages, timers, tick };
}

test('文学保存失败可重试，关闭后仍按原书重发，私密书不进队列，永久错误不循环', async () => {
  const { ctx, reader, calls, messages, timers, tick } = bookSaveFixture();
  const ok = ctx.reply;
  ctx.reply = () => ({ ok: false, status: 503 });
  ctx.scheduleBookProgressSave();
  await ctx.flushBookProgressSave(false);
  assert.equal(reader.dirtyProgress, true);
  assert.ok(messages.some(m => m.includes('尚未保存')));
  reader.book = { id: 'private', isMature: true };
  reader.dirtyProgress = false;
  ctx.scheduleBookProgressSave();
  assert.equal(ctx.booksState.matureSessionProgress.has('private'), true);
  reader.book = null;
  ctx.reply = ok;
  await tick();
  assert.deepEqual(calls.map(c => c.bookId), ['A', 'A']);
  assert.equal(timers.size, 0);
  reader.book = { workKey: 'book::B', id: 'B' };
  ctx.reply = () => ({ ok: false, status: 403 });
  ctx.scheduleBookProgressSave();
  await ctx.flushBookProgressSave(false);
  assert.equal(reader.dirtyProgress, true);
  assert.equal(timers.size, 0);
  ctx.reply = ok;
  await ctx.flushBookProgressSave(true);
  assert.equal(reader.dirtyProgress, false);
  ctx.reply = () => ({ ok: false, status: 503 });
  ctx.scheduleBookProgressSave();
  await ctx.flushBookProgressSave(false);
  const count = calls.length;
  ctx.discardBookProgress('book::B');
  await ctx.retryPendingBookProgress();
  assert.equal(timers.size, 0);
  assert.equal(calls.length, count, '主动清理阅读历史后不能重发该书旧进度');
});

test('文学保存串行处理同书新位置，旧成功回执不能清除新进度，断网重试有上限', async () => {
  const { ctx, reader, calls, timers, tick } = bookSaveFixture();
  const ok = ctx.reply, wait = Promise.withResolvers();
  ctx.reply = () => wait.promise;
  ctx.scheduleBookProgressSave();
  const first = ctx.flushBookProgressSave(false);
  reader.chapterIndex = 1;
  ctx.scheduleBookProgressSave();
  const second = ctx.flushBookProgressSave(false);
  assert.equal(calls.length, 1);
  ctx.reply = () => { throw new Error('offline'); };
  wait.resolve(ok(calls[0]));
  await Promise.all([first, second]);
  assert.equal(reader.dirtyProgress, true);
  assert.equal(calls[1].lastPosition.chapterIndex, 1);
  await tick();
  await tick();
  assert.equal(calls.length, 4);
  assert.equal(timers.size, 0);
  ctx.reply = ok;
  await ctx.retryPendingBookProgress();
  assert.equal(ctx.booksState.marks['book::A'].lastPosition.chapterIndex, 1);
  assert.equal(reader.dirtyProgress, false);
});

function readerSessionFixture() {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const part = (a, b) => {
    const start = html.indexOf(a);
    const end = html.indexOf(b, start);
    assert.ok(start > 0 && end > start, a);
    return html.slice(start, end);
  };
  const books = new Map(['A', 'B', 'private'].map(id => [id, { id, readable: true, isMature: id === 'private' }]));
  const opened = [], focused = [], timers = [], requests = [];
  const noop = () => {};
  const ctx = {
    state: { serverOnline: true, serverBase: 'http://localhost' }, bookPrefs: { pageMode: 'scroll' },
    window: { scrollY: 0, scrollTo: noop }, document: { body: { style: {} } },
    $drawerBackdrop: { hidden: true }, $loreDrawerBackdrop: { hidden: true },
    booksState: { matureSessionEncodings: new Map() },
    findBookById: (id) => books.get(id), getBookMark: () => ({}), esc: String, apiHeaders: () => ({}),
    setTimeout: (fn) => timers.push(fn), requestAnimationFrame: (fn) => fn(),
    $bkRdStage: { focus: () => focused.push(ctx.reader.book?.id) },
    fetch: async (url) => {
      const id = new URL(url).searchParams.get('id');
      const deferred = Promise.withResolvers();
      requests.push({ id, resolve: (n = 3) => deferred.resolve({
        ok: true, bookId: id, chapters: Array.from({ length: n }, (_, i) => ({ title: id + i }))
      }) });
      return { ok: true, json: () => deferred.promise };
    },
    fetchBookChapterPayload: async (i) => ({ title: ctx.reader.chapters[i].title, chapterIndex: i }),
    saveBookMarkApi: async (bk, patch) => { if (patch.touchOpen) opened.push(bk.id); },
    flushBookProgressSave: async () => {}, scheduleBookProgressSave: noop
  };
  for (const key of ['Drawer', 'SettingsPanel', 'DrawerBtn', 'SettingsBtn', 'Title', 'ChapterName',
    'MatureBadge', 'Overlay', 'PagedTrack', 'ScrollPaper']) ctx['$bkRd' + key] = { classList: { remove: noop } };
  for (const key of ['clearReaderTtsSleepTimer', 'stopReaderTts', 'ensureSpeechVoicesListenerBound',
    'clearReaderChromeAutoHideTimer', 'applyReaderVisualStyles', 'updateReaderModeButtons', 'showReaderChrome',
    'syncReaderChromeMetrics', 'pushOverlayLayer', 'popOverlayLayersFrom', 'updateReaderHeaderAndProgressUi',
    'renderLoadedChaptersToDom']) ctx[key] = noop;
  vm.createContext(ctx);
  vm.runInContext(
    part('const bookReaderState = {', 'const loadedBookFontFaces') +
    part('async function gotoBookChapter(', 'function getActiveBookBookmarks(') +
    part('async function loadBookTocAndStart(', 'let bkSearchTimer') +
    '\nthis.reader = bookReaderState;', ctx);
  return { ctx, opened, focused, requests, runTimers: () => timers.splice(0).forEach(fn => fn()) };
}

test('阅读器首次显示正文后只记一次打开，翻章不重计，失败和分级书不记', async () => {
  const { ctx, opened, focused, requests, runTimers } = readerSessionFixture();
  const open = ctx.openBookReader('A');
  requests.shift().resolve();
  await open;
  assert.equal(ctx.reader.loadedChapters[0].title, 'A0');
  await ctx.gotoBookChapter(1);
  runTimers();
  assert.deepEqual(opened, ['A']);
  assert.deepEqual(focused, ['A']);
  await ctx.closeBookReader();
  const privateOpen = ctx.openBookReader('private');
  requests.shift().resolve();
  await privateOpen;
  await ctx.closeBookReader();
  ctx.fetchBookChapterPayload = async () => { throw new Error('加载失败'); };
  const failed = ctx.openBookReader('B');
  requests.shift().resolve();
  await failed;
  assert.match(ctx.$bkRdScrollPaper.innerHTML, /章节载入失败/);
  assert.deepEqual(opened, ['A']);
});

test('阅读器目录乱序及关闭后重开同一本书，旧目录、旧焦点和旧关闭操作均失效', async () => {
  const { ctx, opened, focused, requests, runTimers } = readerSessionFixture();
  const slow = ctx.openBookReader('A');
  const fast = ctx.openBookReader('B');
  requests[1].resolve(6);
  await fast;
  requests[0].resolve(2);
  await slow;
  assert.equal(ctx.reader.toc.bookId, 'B');
  assert.equal(ctx.reader.totalChapters, 6);
  assert.equal(ctx.reader.loadedChapters[0].title, 'B0');
  await ctx.closeBookReader();
  const first = ctx.openBookReader('A');
  await ctx.closeBookReader();
  const second = ctx.openBookReader('A');
  requests[3].resolve(10);
  await second;
  requests[2].resolve(3);
  await first;
  runTimers();
  assert.equal(ctx.reader.totalChapters, 10);
  assert.deepEqual(focused, ['A']);
  assert.deepEqual(opened, ['B', 'A']);
  const saving = Promise.withResolvers();
  ctx.flushBookProgressSave = () => saving.promise;
  ctx.reader.dirtyProgress = true;
  const closing = ctx.closeBookReader();
  const reopened = ctx.openBookReader('B');
  requests[4].resolve();
  await reopened;
  saving.resolve();
  await closing;
  assert.equal(ctx.reader.book?.id, 'B');
  assert.equal(ctx.$bkRdOverlay.hidden, false);
  assert.deepEqual(opened, ['B', 'A', 'B']);
});

test('BKS-6: 门户文学工作台与小说阅读器前端语法（vm.Script）、占位符清零与 DOM/JS 契约校验', () => {
  const tplPath = path.join(REPO_PORTAL_ROOT, 'template', 'portal.html');
  const template = fs.readFileSync(tplPath, 'utf8');
  const builtHtml = buildHtml(template, {
    title: '测试个人图书馆',
    indexData: {
      libraryTitle: '测试个人图书馆',
      generatedAtLocal: '2026-12-17 08:00:00',
      drives: [],
      categories: [
        { id: 'literature', title: '文学', icon: 'book-open', browseMode: 'tree', itemCount: 0, totalSizeBytes: 0, driveCounts: {}, subCategories: [] }
      ],
      items: [],
      summary: { totalItems: 0, highlights: {} }
    },
    introsData: {},
    thumbsMap: {},
    meta: { onlineShell: true }
  });

  // 1. 零占位符残留
  for (const ph of ['__PORTAL_TITLE__', '__LIBRARY_INDEX_JSON__', '__MANGA_INTROS_JSON__', '__MANGA_THUMBS_JSON__', '__PORTAL_META_JSON__']) {
    assert.ok(!builtHtml.includes(ph), `构建产出不得残留占位符 ${ph}`);
  }

  // 2. 使用 vm.Script 校验模板与 buildHtml 产物所有内联可执行脚本零语法错误
  const extractExecutableScripts = (htmlStr) => {
    const out = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(htmlStr)) !== null) {
      const attrs = m[1] || '';
      if (/type\s*=\s*["']application\/json["']/i.test(attrs)) continue;
      out.push(m[2]);
    }
    return out;
  };

  for (const [label, htmlDoc] of [['template/portal.html', template], ['buildHtml output', builtHtml]]) {
    const scripts = extractExecutableScripts(htmlDoc);
    assert.ok(scripts.length >= 2, `${label} 应包含前置主题脚本与主应用脚本`);
    scripts.forEach((code, idx) => {
      assert.doesNotThrow(
        () => new vm.Script(code, { filename: `${label}#script-${idx}` }),
        `${label} 第 ${idx} 段内联脚本存在语法错误`
      );
    });
  }

  // 3. 关键 DOM 与状态契约齐全
  const requiredDomIds = [
    'bookDetailDialog', 'bkDlgTitle', 'bkDlgBody', 'bkDlgCloseBtn',
    'bookReaderOverlay', 'bkRdTopbar', 'bkRdCloseBtn', 'bkRdDrawerBtn',
    'bkRdTitle', 'bkRdChapterName', 'bkRdMatureBadge',
    'bkRdModeBtn', 'bkRdColsBtn', 'bkRdBookmarkBtn', 'bkRdTtsBtn', 'bkRdSearchBtn', 'bkRdSettingsBtn',
    'bkRdDrawer', 'bkRdBmCount', 'bkRdDrawerBody',
    'bkRdStage', 'bkRdScrollStage', 'bkRdScrollPaper',
    'bkRdPagedStage', 'bkRdPagePrevZone', 'bkRdPagedViewport', 'bkRdPagedTrack', 'bkRdPageNextZone',
    'bkRdSettingsPanel', 'bkRdBottombar', 'bkRdPrevChBtn', 'bkRdNextChBtn', 'bkRdBottomStatus', 'bkRdProgressSlider'
  ];
  for (const id of requiredDomIds) {
    assert.ok(template.includes(`id="${id}"`), `缺少关键 DOM 元素 #${id}`);
  }

  const requiredTokens = [
    "literatureView: 'studio'",
    'renderBooksStudio',
    'ensureBooksLoaded',
    'openBookDetail',
    'openBookReader',
    'closeBookReader',
    'gotoBookChapter',
    'switchBooksTreeBtn',
    'enterBooksStudioBtn',
    "pushOverlayLayer('book-reader'",
    "pushOverlayLayer('book-detail'",
    'rewriteEpubAssetUrl',
    'data-epub-spine',
    'bk-epub-scope',
    'bk-epub-body',
    'FontFace',
    'speechSynthesis',
    'convertTradToSimp',
    'columnCount',
    'su-xuan', 'black-cat', 'parchment', 'bean-green', 'morandi-blue', 'morandi-purple', 'charcoal', 'oled',
    'if (!book || book.isMature) return null;',
    'bookReaderState.book.isMature'
  ];
  for (const tok of requiredTokens) {
    assert.ok(template.includes(tok), `缺少关键 JS/样式契约标记：${tok}`);
  }

  // 4. 繁简转换字表零错位与零常用简体误伤校验
  const t2sMatch = template.match(/const T2S_RAW_PAIRS = \(([\s\S]*?)\)\.trim\(\)\.split/);
  assert.ok(t2sMatch, '应使用空格分对校验格式的 T2S_RAW_PAIRS');
  const pairs = vm.runInNewContext(`[${t2sMatch[1]}]`).join('').trim().split(/\s+/);
  const t2sMap = new Map();
  for (const p of pairs) {
    assert.equal(p.length, 2, `繁简配对必须为双字项: ${p}`);
    t2sMap.set(p[0], p[1]);
  }
  const conv = (s) => Array.from(s).map((c) => t2sMap.get(c) || c).join('');
  assert.equal(conv('這是一本台灣輕小說，裡面充滿了劍術、魔法與騎士寶藏！'), '这是一本台湾轻小说，里面充满了剑术、魔法与骑士宝藏！');
  assert.equal(conv('喝下了虚无之水，这可是一件无上法宝，让人使用不了斗气和魔法。'), '喝下了虚无之水，这可是一件无上法宝，让人使用不了斗气和魔法。');
});

test('BKS-7: V2.6 外挂元数据、网页换封与魔数/SSRF 防护、分级无痕隔离、系列多卷聚合与下划线备份跳过', async () => {
  const { isPrivateOrLoopbackIp } = await import('./server.mjs');
  // 1. SSRF 私网与回环地址拦截验证
  for (const bad of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.2', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', 'localhost']) {
    assert.equal(isPrivateOrLoopbackIp(bad), true, `应拦截私网/回环地址: ${bad}`);
  }
  assert.equal(isPrivateOrLoopbackIp('8.8.8.8'), false);
  assert.equal(isPrivateOrLoopbackIp('1.1.1.1'), false);

  // 2. 下划线分隔作者名解析验证
  const uMeta = parseBookFileNameMeta('我在东瀛画工口本子 作者_柳水心.txt');
  assert.equal(uMeta.title, '我在东瀛画工口本子');
  assert.equal(uMeta.author, '柳水心');

  // 3. 图片魔数校验
  assert.equal(detectImageFormatFromBuffer(Buffer.from('not-an-image-at-all')), null);
  const validPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82
  ]);
  assert.equal(detectImageFormatFromBuffer(validPng)?.ext, '.png');

  // 4. 端到端沙盒：系列多卷聚合 + _重复与替换备份跳过 + TXT 外挂封面与简介读写 + 分级无痕拒绝
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bks-v26-'));
  try {
    const portalRoot = path.join(tmpRoot, 'portal');
    const diskRoot = path.join(tmpRoot, 'disk');
    const litRoot = path.join(diskRoot, '4.文学');
    const lnSeriesDir = path.join(litRoot, '1.小说', '2.轻小说', '刀剑神域');
    const bakDir = path.join(litRoot, '_重复与替换备份');
    const matureDir = path.join(litRoot, '1.小说', '4.成人小说');
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'template'), { recursive: true });
    fs.writeFileSync(path.join(portalRoot, 'template', 'portal.html'), '<!doctype html><title>__PORTAL_TITLE__</title><script>const A=__LIBRARY_INDEX_JSON__,B=__MANGA_INTROS_JSON__,C=__MANGA_THUMBS_JSON__,D=__PORTAL_META_JSON__;</script>', 'utf8');
    fs.mkdirSync(lnSeriesDir, { recursive: true });
    fs.mkdirSync(bakDir, { recursive: true });
    fs.mkdirSync(matureDir, { recursive: true });

    fs.writeFileSync(path.join(lnSeriesDir, '第01卷 艾恩葛朗特 作者：川原砾.txt'), '第1章 开始\n正文内容一。', 'utf8');
    fs.writeFileSync(path.join(lnSeriesDir, '第02卷 艾恩葛朗特 作者：川原砾.txt'), '第1章 续篇\n正文内容二。', 'utf8');
    fs.writeFileSync(path.join(bakDir, '旧版重复 作者：测试.txt'), '不应被扫描进入主书架。', 'utf8');
    fs.writeFileSync(path.join(matureDir, '分级密本 作者：秘密.txt'), '第1章 密\n绝不落盘外挂元数据。', 'utf8');

    const diskUid = 'disk-bks-v26';
    const config = {
      version: '2.1.0',
      libraryTitle: 'V2.6 文学测试',
      portalDir: portalRoot,
      server: { host: '127.0.0.1', port: 0 },
      drives: [{ id: 'F', diskUid, root: diskRoot, volumeLabel: 'V26测试盘', volumeSerial: 'TESTV261', role: 'primary', label: 'V26测试盘' }],
      categories: [{ id: 'literature', order: 4, title: '文学', sources: [{ drive: 'F', diskUid, path: '4.文学', strategy: 'tree' }] }],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
      matureVault: { enabled: true, folderNames: ['成人小说'], sources: [] }
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
    setVaultPassword(portalRoot, 'v26-secret');

    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    db.upsertDisk({ diskUid, displayCode: 'F', label: 'V26测试盘', role: 'primary', lastMountRoot: diskRoot, volumeSerial: 'TESTV261', isOnline: true, lastScanAtMs: Date.now() });
    db.replaceDiskItems(diskUid, []);
    db.close();

    const mounts = new Map([[diskUid, diskRoot]]);
    publish(portalRoot, { mounts });
    const idx = await scanBooksIndex({ config, portalRoot, mounts, writeToDisk: true });
    assert.ok(!idx.books.some((b) => b.relPath.includes('_重复与替换备份')), '_重复与替换备份 必须被自动跳过');
    const seriesBooks = idx.books.filter((b) => b.seriesName === '刀剑神域');
    assert.equal(seriesBooks.length, 2, '同目录轻小说应聚合识别为 2 卷系列');
    assert.equal(seriesBooks[0].volumeIndex, 1);
    assert.equal(seriesBooks[0].volumeTotal, 2);
    assert.equal(seriesBooks[1].volumeIndex, 2);

    const srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [{ root: diskRoot, driveLetter: 'F', volumeLabel: 'V26测试盘', volumeSerial: 'TESTV261', driveType: 'Removable', ready: true }]
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    const rc = await fetch(`${base}/api/catalog`, { method: 'POST', headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' } });
    const token = (await rc.json()).session;
    const authHeaders = { origin: base, referer: `${base}/`, 'sec-fetch-site': 'same-origin', 'x-portal-token': token };

    try {
      // 上传合法 PNG 封面给 TXT 书籍
      const vol1 = seriesBooks[0];
      const rUp = await fetch(`${base}/api/books/cover/upload`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: vol1.id, dataUrl: `data:image/png;base64,${validPng.toString('base64')}` })
      });
      assert.equal(rUp.status, 200);
      const jUp = await rUp.json();
      assert.equal(jUp.ok, true);
      assert.equal(jUp.book.hasCover, true);

      // GET /api/books/cover 必须可直出该 TXT 的外挂高清封面
      const rCov = await fetch(`${base}/api/books/cover?id=${encodeURIComponent(vol1.id)}&token=${token}`);
      assert.equal(rCov.status, 200);
      assert.equal(rCov.headers.get('content-type'), 'image/png');

      // 拦截伪造图片数据与 SSRF 链接
      const rFake = await fetch(`${base}/api/books/cover/upload`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: vol1.id, dataUrl: 'data:image/png;base64,aGVsbG8gd29ybGQ=' })
      });
      assert.equal(rFake.status, 400);

      const rSsrf = await fetch(`${base}/api/books/cover/upload`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: vol1.id, imageUrl: 'http://127.0.0.1:80/secret.png' })
      });
      assert.equal(rSsrf.status, 403);

      // 编辑简介与题材标签并持久化
      const rMeta = await fetch(`${base}/api/books/metadata`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: vol1.id, description: '完全潜行 MMORPG 生存物语。', genres: ['科幻', '冒险'] })
      });
      assert.equal(rMeta.status, 200);
      const jMeta = await rMeta.json();
      assert.equal(jMeta.book.description, '完全潜行 MMORPG 生存物语。');
      assert.deepEqual(jMeta.book.genres, ['科幻', '冒险']);

      // 对端重置后，已打开服务的内存索引和磁盘索引都不能继续展示旧资料。
      const localMeta = resolveBookMetaStoragePaths(portalRoot, config).metadataFile;
      const peerRoot = path.join(tmpRoot, 'peer-meta');
      const peerMeta = resolveBookMetaStoragePaths(peerRoot, config).metadataFile;
      syncBookMetadataBidirectional(localMeta, peerMeta);
      writeBookMetadataEntry(peerRoot, vol1.workKey, {}, { reset: true, config });
      syncBookMetadataBidirectional(peerMeta, localMeta);
      const afterSync = await (await fetch(base + '/api/books/index', { headers: authHeaders })).json();
      const fresh = afterSync.books.books.find(b => b.id === vol1.id);
      assert.equal(fresh.description, vol1.description);
      assert.equal(fresh.hasCover, vol1.hasCover);
      assert.ok(!fresh.manualLocked);
      const diskView = JSON.parse(fs.readFileSync(path.join(portalRoot, 'data', 'books-index.json'), 'utf8'));
      assert.equal(diskView.books.find(b => b.id === vol1.id).description, vol1.description);
      const metadataRequest = async patch => fetch(base + '/api/books/metadata', {
        method: 'POST', headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: vol1.id, ...patch })
      });
      assert.equal((await metadataRequest({ description: '重置后新简介' })).status, 200);
      const resetRes = await metadataRequest({ reset: true });
      assert.equal(resetRes.status, 200);
      assert.equal((await resetRes.json()).book.description, vol1.description);
      const healthy = fs.readFileSync(localMeta);
      fs.writeFileSync(localMeta, healthy.subarray(0, healthy.length - 2));
      const badWrite = await metadataRequest({ title: '不能覆盖' });
      assert.equal(badWrite.status, 409);
      const damaged = await (await fetch(base + '/api/books/index', { headers: authHeaders })).json();
      assert.equal(damaged.ok, true);
      assert.match(damaged.metadataWarning, /上次的书架/);
      assert.deepEqual(fs.readFileSync(localMeta), healthy.subarray(0, healthy.length - 2));
      fs.writeFileSync(localMeta, healthy);

      // 分级私密书即使解锁也严禁写入 book-metadata.json / 封面缓存
      const rUnl = await fetch(`${base}/api/vault/unlock`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'v26-secret' })
      });
      const vt = (await rUnl.json()).vaultToken;
      const rIdxMat = await (await fetch(`${base}/api/books/index`, { headers: { ...authHeaders, 'x-vault-token': vt } })).json();
      const matBk = rIdxMat.books.books.find((b) => b.title === '分级密本');
      assert.ok(matBk && matBk.isMature);
      const rMatMeta = await fetch(`${base}/api/books/metadata`, {
        method: 'POST',
        headers: { ...authHeaders, 'x-vault-token': vt, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: matBk.id, description: '禁止落盘' })
      });
      assert.equal(rMatMeta.status, 403);
      const rMatCov = await fetch(`${base}/api/books/cover/upload`, {
        method: 'POST',
        headers: { ...authHeaders, 'x-vault-token': vt, 'content-type': 'application/json' },
        body: JSON.stringify({ bookId: matBk.id, dataUrl: `data:image/png;base64,${validPng.toString('base64')}` })
      });
      assert.equal(rMatCov.status, 403);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    clearZipCache();
    clearMatureBookTocCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('BKS-8: 移动主盘外置文学封面与元数据目录解析、越界防线、本机缓存隔离与排除扫描', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-bks8-'));
  try {
    const fakeDiskRoot = path.join(tmpRoot, 'DiskF');
    const primaryPortal = path.join(fakeDiskRoot, '0.个人图书馆门户');
    const localPortal = path.join(tmpRoot, 'LocalAppData', 'PersonalLibraryPortal');
    const litMetaDir = path.join(fakeDiskRoot, '4.文学', '1.小说', '7.小说封面简介等信息');
    const novelDir = path.join(fakeDiskRoot, '4.文学', '1.小说', '2.轻小说');
    fs.mkdirSync(primaryPortal, { recursive: true });
    fs.mkdirSync(localPortal, { recursive: true });
    fs.mkdirSync(litMetaDir, { recursive: true });
    fs.mkdirSync(novelDir, { recursive: true });
    // 仅在移动主盘根目录放置硬盘身份证
    fs.writeFileSync(path.join(fakeDiskRoot, '.library-disk.json'), JSON.stringify({ diskUid: 'disk-f-primary' }), 'utf8');

    const cfg = {
      drives: [{ diskUid: 'disk-f-primary', role: 'primary', label: '主盘', lastDrive: 'F' }],
      literature: {
        metadataRelDir: '4.文学/1.小说/7.小说封面简介等信息'
      },
      categories: [
        {
          id: 'literature',
          sources: [{ diskUid: 'disk-f-primary', path: '4.文学', drive: 'F' }]
        }
      ]
    };

    // 1) 主盘门户解析到文学目录外置真身，本机 C 盘常驻主场始终保留在 data/
    const primaryPaths = resolveBookMetaStoragePaths(primaryPortal, cfg);
    assert.equal(primaryPaths.external, true);
    assert.equal(path.resolve(primaryPaths.coversDir), path.resolve(litMetaDir, 'book-covers'));
    assert.equal(path.resolve(primaryPaths.metadataFile), path.resolve(litMetaDir, 'book-metadata.json'));

    const localPaths = resolveBookMetaStoragePaths(localPortal, cfg);
    assert.equal(localPaths.external, false);
    assert.equal(path.resolve(localPaths.coversDir), path.resolve(localPortal, 'data', 'book-covers'));
    assert.equal(path.resolve(localPaths.metadataFile), path.resolve(localPortal, 'data', 'book-metadata.json'));

    // 2) 非法越界或写死盘符配置自动回退默认路径
    const badTraversal = resolveBookMetaStoragePaths(primaryPortal, { literature: { metadataRelDir: '../escape' } });
    assert.equal(badTraversal.external, false);
    const badAbs = resolveBookMetaStoragePaths(primaryPortal, { literature: { metadataRelDir: 'F:\\4.文学\\1.小说\\7.小说封面简介等信息' } });
    assert.equal(badAbs.external, false);

    // 3) 7.小说封面简介等信息 内即使放入 .txt 说明文件也绝不被扫描进书架
    fs.writeFileSync(path.join(litMetaDir, '封面来源说明.txt'), '这是一份封面说明文档，不能被当成小说', 'utf8');
    fs.writeFileSync(path.join(novelDir, '测试轻小说 作者：测试君.txt'), '第一章 开始\n正文内容足够长以供扫描测试。\n', 'utf8');
    const mounts = new Map([['disk-f-primary', fakeDiskRoot]]);
    const idx = await scanBooksIndex({ config: cfg, portalRoot: primaryPortal, mounts, writeToDisk: false });
    assert.equal(idx.books.length, 1);
    assert.equal(idx.books[0].title, '测试轻小说');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('BKS-9: V2.7 阶段1 沉浸阅读手感包（自动隐栏、EPUB 插图灯箱、仿真滚轮翻页与分层返回）契约与行为实测', async () => {
  const tplPath = path.join(REPO_PORTAL_ROOT, 'template', 'portal.html');
  const template = fs.readFileSync(tplPath, 'utf8');
  const builtHtml = buildHtml(template, {
    title: '测试个人图书馆',
    indexData: {
      libraryTitle: '测试个人图书馆',
      generatedAtLocal: '2026-12-17 20:00:00',
      drives: [],
      categories: [{ id: 'literature', title: '文学', icon: 'book-open', browseMode: 'tree', itemCount: 0, totalSizeBytes: 0, driveCounts: {}, subCategories: [] }],
      items: [],
      summary: { totalItems: 0, highlights: {} }
    },
    introsData: {},
    thumbsMap: {},
    meta: { onlineShell: true }
  });
  assert.ok(Buffer.byteLength(builtHtml, 'utf8') < 12 * 1024 * 1024, '离线门户体积必须保持 < 12 MB');

  // 1. 阶段1 新增 DOM、CSS 与 JS 契约校验
  const stage1DomIds = [
    'bkRdTopHotzone', 'bkRdBottomHotzone',
    'bkEpubLightbox', 'bkEpubLbCounter', 'bkEpubLbCaption', 'bkEpubLbZoomPct',
    'bkEpubLbZoomOutBtn', 'bkEpubLbZoomResetBtn', 'bkEpubLbZoomInBtn', 'bkEpubLbCloseBtn',
    'bkEpubLbStage', 'bkEpubLbPrevBtn', 'bkEpubLbImg', 'bkEpubLbNextBtn'
  ];
  for (const id of stage1DomIds) {
    assert.ok(template.includes(`id="${id}"`), `阶段1 缺少关键 DOM 元素 #${id}`);
  }

  const stage1Tokens = [
    'bk-rd-chrome-hidden',
    'bk-rd-edge-hotzone',
    'bk-epub-lightbox',
    'bk-epub-lb-stage',
    'bk-epub-lb-img',
    'autoHideChrome',
    'bkSetAutoHideChk',
    '自动隐藏顶底栏',
    'showReaderChrome',
    'hideReaderChrome',
    'shouldKeepReaderChromeVisible',
    'sanitizeReaderLightboxSrc',
    'openBookEpubLightboxFromImg',
    'closeBookEpubLightbox',
    'stepBookEpubLightbox',
    'zoomBookEpubLightbox',
    'resetBookEpubLightboxTransform',
    "pushOverlayLayer('book-epub-lightbox'",
    "popOverlayLayer('book-epub-lightbox'",
    "popOverlayLayersFrom('book-reader'",
    'handlePagedWheelTurn',
    'PAGED_WHEEL_COOLDOWN_MS = 160'
  ];
  for (const tok of stage1Tokens) {
    assert.ok(template.includes(tok), `阶段1 缺少关键契约标记：${tok}`);
  }

  // 2. 真实提取 overlayHistoryStack 校验：灯箱按 Esc / 鼠标侧键仅退灯箱、不退阅读器
  const stackStart = template.indexOf('const overlayHistoryStack = [];');
  const stackEnd = template.indexOf("window.addEventListener('hashchange', onHashChange);");
  assert.ok(stackStart > 0 && stackEnd > stackStart, '应能精确切片 overlayHistoryStack 逻辑');
  const stackSnippet = template.slice(stackStart, stackEnd);

  const histEntries = [{ hash: '#cat=literature', state: null }];
  let histCursor = 0;
  let onPopStateFn = null;
  let onHashChangeFn = null;
  const parseHash = (url) => {
    const s = String(url || '');
    const i = s.indexOf('#');
    return i >= 0 ? s.slice(i) : '';
  };
  const mockLocation = {
    protocol: 'http:',
    pathname: '/',
    search: '',
    get hash() { return histEntries[histCursor].hash; },
    get href() { return 'http://127.0.0.1:18420/' + histEntries[histCursor].hash; }
  };
  const mockHistory = {
    get length() { return histEntries.length; },
    get state() { return histEntries[histCursor].state; },
    pushState(st, _t, url) {
      histEntries.splice(histCursor + 1);
      histEntries.push({ hash: parseHash(url), state: st ? structuredClone(st) : null });
      histCursor = histEntries.length - 1;
    },
    replaceState(st, _t, url) {
      histEntries[histCursor] = { hash: parseHash(url), state: st ? structuredClone(st) : null };
    },
    back() {
      if (histCursor <= 0) return;
      const prevHash = histEntries[histCursor].hash;
      histCursor--;
      const cur = histEntries[histCursor];
      onPopStateFn({ state: cur.state });
      if (cur.hash !== prevHash) onHashChangeFn();
    },
    go(d) {
      const next = Math.max(0, Math.min(histEntries.length - 1, histCursor + d));
      if (next === histCursor) return;
      histCursor = next;
      onPopStateFn({ state: histEntries[histCursor].state });
    }
  };
  const stackSandbox = {
    location: mockLocation,
    history: mockHistory,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    isApplyingHash: false,
    state: {
      activeCategory: 'literature', query: '', navPath: [], flattenView: false, subCategory: 'ALL',
      galleryHall: 'ALL', galleryView: 'studio', photosView: 'studio', musicView: 'studio',
      driveFilter: 'ALL', markFilter: 'ALL', browseRootId: '', browseSubPath: [], browseSubDisplay: [],
      browseData: null, browseError: '', browseFilter: '', browseShowCompanions: false
    },
    CATS_BY_ID: new Map([['literature', { id: 'literature', title: '文学', browseMode: 'tree' }]]),
    ITEMS_BY_ID: new Map(),
    $search: { value: '' },
    $clearBtn: { classList: { toggle() {} } },
    stripOrderPrefix: (s) => s,
    clearSearchTimer: () => {},
    clearBrowseState: () => {},
    fetchLiveBrowse: () => {},
    renderSidebar: () => {},
    renderCollection: () => {},
    renderLiveBrowse: () => {},
    renderGalleryStudio: () => {},
    renderPhotosStudio: () => {},
    renderMusicStudio: () => {},
    renderBooksStudio: () => {},
    renderHome: () => {}
  };
  vm.createContext(stackSandbox);
  vm.runInContext(
    stackSnippet + '\nthis.__api = { overlayHistoryStack, pushOverlayLayer, popOverlayLayer, popOverlayLayersFrom, onPopState, onHashChange };',
    stackSandbox
  );
  onPopStateFn = stackSandbox.__api.onPopState;
  onHashChangeFn = stackSandbox.__api.onHashChange;

  let readerOpen = true;
  let lightboxOpen = true;
  stackSandbox.__api.pushOverlayLayer('book-reader', () => { readerOpen = false; });
  stackSandbox.__api.pushOverlayLayer('book-epub-lightbox', () => { lightboxOpen = false; });
  assert.equal(stackSandbox.__api.overlayHistoryStack.length, 2);

  // 鼠标侧键后退：仅关闭插图灯箱，小说阅读器保持打开
  mockHistory.back();
  assert.equal(lightboxOpen, false, '鼠标侧键返回应仅关闭 EPUB 插图灯箱');
  assert.equal(readerOpen, true, '关闭插图灯箱时绝不可退出小说阅读器');
  assert.equal(stackSandbox.__api.overlayHistoryStack.length, 1);
  assert.equal(stackSandbox.__api.overlayHistoryStack[0].key, 'book-reader');

  // 再次打开灯箱并按 Esc（popOverlayLayer）同样仅关闭灯箱
  lightboxOpen = true;
  stackSandbox.__api.pushOverlayLayer('book-epub-lightbox', () => { lightboxOpen = false; });
  assert.equal(stackSandbox.__api.overlayHistoryStack.length, 2);
  stackSandbox.__api.popOverlayLayer('book-epub-lightbox', {});
  assert.equal(stackSandbox.__api.overlayHistoryStack.length, 1);
  assert.equal(readerOpen, true);

  // 关闭阅读器时原子清理可能残留的嵌套灯箱层
  stackSandbox.__api.pushOverlayLayer('book-epub-lightbox', () => { lightboxOpen = false; });
  stackSandbox.__api.popOverlayLayersFrom('book-reader', { skipHistoryBack: true });
  assert.equal(stackSandbox.__api.overlayHistoryStack.length, 0);

  // 3. 偏好持久化与分级无痕边界校验（autoHideChrome 默认开启、可持久化、分级禁写）
  const prefsStart = template.indexOf("const BOOK_PREFS_STORAGE_KEY = 'plp.bookReaderPrefs';");
  const prefsEnd = template.indexOf('const booksState = {');
  assert.ok(prefsStart > 0 && prefsEnd > prefsStart);
  const prefsSnippet = template.slice(prefsStart, prefsEnd);

  const lsStore = new Map();
  const prefsSandbox = {
    localStorage: {
      getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
      setItem: (k, v) => { lsStore.set(k, String(v)); }
    },
    bookReaderState: { book: { id: 'normal-1', isMature: false } }
  };
  vm.createContext(prefsSandbox);
  vm.runInContext(prefsSnippet + '\nthis.__prefsApi = { DEFAULT_BOOK_PREFS, loadBookPrefs, saveBookPrefs, bookPrefs };', prefsSandbox);
  assert.equal(prefsSandbox.__prefsApi.DEFAULT_BOOK_PREFS.autoHideChrome, true, '自动隐藏顶底栏默认应开启');
  assert.equal(prefsSandbox.__prefsApi.bookPrefs.autoHideChrome, true);
  prefsSandbox.__prefsApi.bookPrefs.autoHideChrome = false;
  prefsSandbox.__prefsApi.saveBookPrefs();
  assert.equal(prefsSandbox.__prefsApi.loadBookPrefs().autoHideChrome, false, '非分级书籍修改开关应持久化到 localStorage');

  // 分级私密文学严禁写入 localStorage
  prefsSandbox.bookReaderState.book = { id: 'mature-1', isMature: true };
  prefsSandbox.__prefsApi.bookPrefs.autoHideChrome = true;
  prefsSandbox.__prefsApi.saveBookPrefs();
  assert.equal(prefsSandbox.__prefsApi.loadBookPrefs().autoHideChrome, false, '分级书籍阅读期间严禁改写 localStorage');

  // 4. 自动隐栏状态机、EPUB 插图灯箱（白名单/多图计数/缩放还原）与仿真翻页滚轮节流实测
  const fnStart = template.indexOf('function syncReaderChromeMetrics()');
  const fnEnd = template.indexOf('function updateReaderModeButtons()');
  const wheelStart = template.indexOf('const PAGED_WHEEL_COOLDOWN_MS = 160;');
  const wheelEnd = template.indexOf("$bkRdPagedStage.addEventListener('wheel'");
  assert.ok(fnStart > 0 && fnEnd > fnStart && wheelStart > 0 && wheelEnd > wheelStart);

  const mkClassList = () => {
    const set = new Set();
    return {
      toggle: (cls, force) => {
        const next = force === undefined ? !set.has(cls) : Boolean(force);
        if (next) set.add(cls);
        else set.delete(cls);
        return next;
      },
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c)
    };
  };
  const overlayClasses = mkClassList();
  const stageClasses = mkClassList();
  const mkStubEl = (extra = {}) => ({
    hidden: false,
    disabled: false,
    textContent: '',
    alt: '',
    src: '',
    clientWidth: 800,
    clientHeight: 600,
    offsetHeight: 48,
    style: { setProperty() {}, transform: '' },
    classList: mkClassList(),
    contains: () => false,
    focus: () => {},
    removeAttribute(k) { if (k === 'src') this.src = ''; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    ...extra
  });

  const validImg1 = {
    tagName: 'IMG',
    getAttribute: (k) => (k === 'src' ? '/api/books/epub/asset?id=b1&entry=OEBPS%2Fimages%2Fpic1.jpg' : (k === 'data-epub-asset' ? 'OEBPS/images/pic1.jpg' : '')),
    closest: () => mockChapterSec
  };
  const evilImg = {
    tagName: 'IMG',
    getAttribute: (k) => (k === 'src' ? 'https://evil.example/leak.png' : ''),
    closest: () => mockChapterSec
  };
  const validImg2 = {
    tagName: 'IMG',
    getAttribute: (k) => (k === 'src' ? 'data:image/png;base64,iVBORw0KGgo=' : (k === 'alt' ? '第二张彩插' : '')),
    closest: () => mockChapterSec
  };
  const mockChapterSec = {
    querySelectorAll: () => [validImg1, evilImg, validImg2]
  };

  let pushedLayers = [];
  let poppedLayers = [];
  let pagedSteps = [];
  const stageLbEl = { ...mkStubEl(), classList: stageClasses };
  const overlayEl = { ...mkStubEl(), classList: overlayClasses };
  const lbImgEl = mkStubEl();
  const lbCounterEl = mkStubEl();
  const lbCaptionEl = mkStubEl();
  const lbZoomPctEl = mkStubEl();
  const lbPrevBtnEl = mkStubEl();
  const lbNextBtnEl = mkStubEl();
  const lbCloseBtnEl = mkStubEl();

  const runtimeSandbox = {
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Image: class { set src(_) {} },
    location: { origin: 'http://127.0.0.1:18420' },
    document: { activeElement: null },
    state: { serverBase: '' },
    bookPrefs: { autoHideChrome: true, pageMode: 'paged' },
    bookReaderState: {
      open: true,
      loadingChapter: false,
      drawerOpen: false,
      settingsOpen: false,
      ttsActive: false,
      lightboxOpen: false,
      lightboxImages: [],
      lightboxIndex: 0,
      lbScale: 1,
      lbTx: 0,
      lbTy: 0,
      lbSavedFocusEl: null,
      chromeHidden: false,
      chromeHoveringBar: false,
      chromeRevealSource: '',
      chromeHideTimer: null,
      lastPagedWheelAt: 0,
      lastPagedWheelRawAt: 0,
      lastPagedWheelAbs: 0
    },
    $bkRdOverlay: overlayEl,
    $bkRdTopbar: mkStubEl({ offsetHeight: 48 }),
    $bkRdBottombar: mkStubEl({ offsetHeight: 42 }),
    $bkRdStage: mkStubEl(),
    $bkEpubLb: mkStubEl({ hidden: true }),
    $bkEpubLbCounter: lbCounterEl,
    $bkEpubLbCaption: lbCaptionEl,
    $bkEpubLbZoomPct: lbZoomPctEl,
    $bkEpubLbPrevBtn: lbPrevBtnEl,
    $bkEpubLbNextBtn: lbNextBtnEl,
    $bkEpubLbCloseBtn: lbCloseBtnEl,
    $bkEpubLbStage: stageLbEl,
    $bkEpubLbImg: lbImgEl,
    rewriteEpubAssetUrl: (u) => (String(u || '').startsWith('/api/books/epub/asset?') ? u : ''),
    pushOverlayLayer: (k, fn) => pushedLayers.push({ k, fn }),
    popOverlayLayer: (k, opts) => poppedLayers.push({ k, opts }),
    stepPagedPage: (d) => pagedSteps.push(d)
  };

  vm.createContext(runtimeSandbox);
  vm.runInContext(
    template.slice(fnStart, fnEnd) + '\n' + template.slice(wheelStart, wheelEnd) +
    '\nthis.__rt = { showReaderChrome, hideReaderChrome, shouldKeepReaderChromeVisible, sanitizeReaderLightboxSrc, openBookEpubLightboxFromImg, stepBookEpubLightbox, zoomBookEpubLightbox, resetBookEpubLightboxTransform, closeBookEpubLightbox, handlePagedWheelTurn };',
    runtimeSandbox
  );
  const rt = runtimeSandbox.__rt;

  // 4a. 隐栏与互斥保持可见
  rt.hideReaderChrome();
  assert.equal(runtimeSandbox.bookReaderState.chromeHidden, true);
  assert.equal(overlayClasses.contains('bk-rd-chrome-hidden'), true);
  runtimeSandbox.bookReaderState.drawerOpen = true;
  rt.showReaderChrome({ source: 'panel' });
  rt.hideReaderChrome();
  assert.equal(runtimeSandbox.bookReaderState.chromeHidden, false, '抽屉打开时应保持顶底栏可见');
  runtimeSandbox.bookReaderState.drawerOpen = false;

  // 4b. EPUB 灯箱防外链与多图切换、缩放还原
  assert.equal(rt.sanitizeReaderLightboxSrc('https://evil.example/a.png'), '');
  assert.equal(rt.sanitizeReaderLightboxSrc('javascript:alert(1)'), '');
  assert.equal(rt.sanitizeReaderLightboxSrc('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.ok(rt.sanitizeReaderLightboxSrc('/api/books/epub/asset?id=b1&entry=a.jpg').startsWith('/api/books/epub/asset?'));

  rt.openBookEpubLightboxFromImg(validImg1);
  assert.equal(runtimeSandbox.bookReaderState.lightboxOpen, true);
  assert.equal(lbCounterEl.textContent, '1 / 2', '应过滤外链图片并正确显示 当前/总数');
  assert.equal(lbCaptionEl.textContent, 'pic1.jpg');
  assert.equal(lbPrevBtnEl.disabled, true);
  assert.equal(lbNextBtnEl.disabled, false);
  assert.equal(pushedLayers[0].k, 'book-epub-lightbox');

  rt.stepBookEpubLightbox(1);
  assert.equal(lbCounterEl.textContent, '2 / 2');
  assert.equal(lbCaptionEl.textContent, '第二张彩插');
  assert.equal(lbPrevBtnEl.disabled, false);
  assert.equal(lbNextBtnEl.disabled, true);

  rt.zoomBookEpubLightbox(2.25, 420, 310);
  assert.equal(lbZoomPctEl.textContent, '225%');
  assert.equal(stageClasses.contains('is-zoomed'), true);
  rt.resetBookEpubLightboxTransform();
  assert.equal(lbZoomPctEl.textContent, '100%');
  assert.equal(runtimeSandbox.bookReaderState.lbScale, 1);
  assert.equal(runtimeSandbox.bookReaderState.lbTx, 0);
  assert.equal(runtimeSandbox.bookReaderState.lbTy, 0);

  rt.closeBookEpubLightbox();
  assert.equal(runtimeSandbox.bookReaderState.lightboxOpen, false);
  assert.equal(poppedLayers[0].k, 'book-epub-lightbox');

  // 4c. 仿真翻页滚轮翻页（向下下一页、向上上一页、160ms 防抖节流、排除抽屉/设置/灯箱）
  let prevented = 0;
  const mkWheel = (dy, closestSel = null) => ({
    deltaY: dy,
    deltaX: 0,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    preventDefault: () => { prevented++; },
    target: { closest: (sel) => (closestSel && sel.includes(closestSel) ? {} : null) }
  });

  // 在抽屉内滚动不得翻页
  rt.handlePagedWheelTurn(mkWheel(120, '#bkRdDrawer'));
  assert.deepEqual(pagedSteps, []);

  // 正常向下滚翻下一页
  rt.handlePagedWheelTurn(mkWheel(120));
  assert.deepEqual(pagedSteps, [1]);
  assert.equal(prevented, 1);

  // 立即连滚（< 160ms）应被节流防连翻
  rt.handlePagedWheelTurn(mkWheel(120));
  assert.deepEqual(pagedSteps, [1]);

  // 超过 160ms 后向上滚翻上一页
  await new Promise((r) => setTimeout(r, 185));
  rt.handlePagedWheelTurn(mkWheel(-120));
  assert.deepEqual(pagedSteps, [1, -1]);
});

test('BKS-10: V2.7 阶段2 TXT 无损净化、自定义普通/正则替换、ReDoS 静态/超时防护与分级无痕隔离实测', () => {
  const tplPath = path.join(REPO_PORTAL_ROOT, 'template', 'portal.html');
  const template = fs.readFileSync(tplPath, 'utf8');
  const builtHtml = buildHtml(template, {
    title: '测试个人图书馆',
    indexData: {
      libraryTitle: '测试个人图书馆',
      generatedAtLocal: '2026-12-17 20:30:00',
      drives: [],
      categories: [{ id: 'literature', title: '文学', icon: 'book-open', browseMode: 'tree', itemCount: 0, totalSizeBytes: 0, driveCounts: {}, subCategories: [] }],
      items: [],
      summary: { totalItems: 0, highlights: {} }
    },
    introsData: {},
    thumbsMap: {},
    meta: { onlineShell: true }
  });
  assert.ok(Buffer.byteLength(builtHtml, 'utf8') < 12 * 1024 * 1024, '阶段2 后离线门户体积仍必须 < 12 MB');

  // 1. 语法与关键契约标记校验
  const extractExecutableScripts = (htmlStr) => {
    const out = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(htmlStr)) !== null) {
      if (/type\s*=\s*["']application\/json["']/i.test(m[1] || '')) continue;
      out.push(m[2]);
    }
    return out;
  };
  for (const [idx, code] of extractExecutableScripts(template).entries()) {
    assert.doesNotThrow(() => new vm.Script(code, { filename: `portal-stage2#${idx}` }));
  }

  const stage2Tokens = [
    'bkTxtPurifySection',
    'bkSetTxtPurifyChk',
    'bkTxtRuleModeSelect',
    'bkTxtRuleIgnoreCaseChk',
    'bkTxtRulePatternInput',
    'bkTxtRuleReplaceInput',
    'bkTxtRuleError',
    'bkTxtRuleSaveBtn',
    'matureSessionTxtTransforms',
    'validateSafeRegexPattern',
    'compileSafeTxtRegex',
    'purifyTxtParagraphs',
    'applyTxtReplaceRules',
    'transformTxtParagraphsForDisplay',
    'refreshReaderTxtDisplay'
  ];
  for (const tok of stage2Tokens) {
    assert.ok(template.includes(tok), `阶段2 缺少关键契约标记：${tok}`);
  }

  // 2. 抽取纯逻辑引擎在隔离沙箱实测
  const prefsStart = template.indexOf("const BOOK_PREFS_STORAGE_KEY = 'plp.bookReaderPrefs';");
  const prefsEnd = template.indexOf('const booksState = {');
  assert.ok(prefsStart > 0 && prefsEnd > prefsStart);
  const engineSnippet = template.slice(prefsStart, prefsEnd);

  const lsStore = new Map();
  const sandbox = {
    performance,
    Date,
    Math,
    localStorage: {
      getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
      setItem: (k, v) => { lsStore.set(k, String(v)); }
    },
    bookReaderState: { book: { id: 'normal-txt', format: 'txt', isMature: false } }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    engineSnippet +
    '\nthis.__eng = { DEFAULT_BOOK_PREFS, MAX_TXT_REPLACE_RULES, loadBookPrefs, saveBookPrefs, bookPrefs, validateSafeRegexPattern, compileSafeTxtRegex, sanitizeTxtReplaceRuleList, normalizeTxtLineWhitespace, stripInlineTxtWatermarks, isFullLineTxtAd, purifyTxtParagraphs, applyTxtReplaceRules, transformTxtParagraphsForDisplay };',
    sandbox
  );
  const eng = sandbox.__eng;

  assert.equal(eng.DEFAULT_BOOK_PREFS.txtPurify, true, 'TXT 智能净化应默认开启');
  assert.deepEqual(Array.from(eng.DEFAULT_BOOK_PREFS.txtReplaceRules), []);

  // 3. TXT 净化空行、异常缩进、广告水印与防误伤测试
  const multiBlankText = '　　第一段话。\r\n\r\n\r\n   \u3000\u200b\r\n\t　第二段话。   \r\n\r\n\r\n';
  assert.deepEqual(
    Array.from(eng.purifyTxtParagraphs(multiBlankText, { txtPurify: true })),
    ['第一段话。', '第二段话。'],
    '传入原始多空行文本时应合并多余空行并消除异常缩进'
  );
  const rawSampleLines = [
    '\uFEFF　　\u200b他推开了门。   ',
    '',
    '   ',
    '\u3000\u00a0',
    '&nbsp;&nbsp;　　林风看着    窗外。',
    '阳光洒在桌面上。天才一秒记住本站地址：www.biquge.com，最快更新！',
    '少年深吸一口气。（未完待续。如果您喜欢这部作品，欢迎您来起点（qidian.com）投推荐票、月票，您的支持，就是我最大的动力。）',
    'https://m.biquge.la/book/12345.html',
    '上一章 | 目录 | 下一章',
    '【新笔趣阁 www.xbiquge.la，最快更新星辰最新章节！】',
    '章节错误，点此举报(免注册)',
    '防盗章节，正文将在两小时后替换刷新',
    '求月票！求推荐票！求订阅！',
    '喜歡這本書請大家收藏：www.piaotian.com更新速度全網最快。',
    '“笔趣阁里真的藏着那本秘籍吗？”林风皱眉问道。',
    '主角合上笔记本，最后一页写着：未完待续。',
    '门上装了一扇沉重的防盗门。',
    '（注：古代一尺约合现代三十厘米）'
  ];

  // 3a. 关闭净化时应原汁原味保留非空原文（无损可逆）
  const unpurified = eng.purifyTxtParagraphs(rawSampleLines, { txtPurify: false });
  assert.equal(unpurified.length, rawSampleLines.length - 1, '关闭净化只过滤纯粹空串，应完整保留原文缩进与广告行');
  assert.ok(unpurified[0].startsWith('\uFEFF　　\u200b'));
  assert.ok(unpurified.some((l) => l.includes('m.biquge.la')));

  // 3b. 开启净化时清理空行缩进、剥离广告水印、零误伤对话与剧情
  const purified = eng.purifyTxtParagraphs(rawSampleLines, { txtPurify: true });
  assert.deepEqual(Array.from(purified), [
    '他推开了门。',
    '林风看着 窗外。',
    '阳光洒在桌面上。',
    '少年深吸一口气。',
    '“笔趣阁里真的藏着那本秘籍吗？”林风皱眉问道。',
    '主角合上笔记本，最后一页写着：未完待续。',
    '门上装了一扇沉重的防盗门。',
    '（注：古代一尺约合现代三十厘米）'
  ]);

  // 4. 普通替换与正则替换（含字面 $1 防误转、i 标志、捕获组、t2s 联动）
  const customTransformed = eng.transformTxtParagraphsForDisplay(
    ['第12章 风云起', '他聽說這座古老的城市，foo 和 FOO 都在其中。'],
    {
      txtPurify: true,
      t2s: true,
      txtReplaceRules: [
        { id: 'r1', enabled: true, mode: 'plain', pattern: 'foo', flags: 'i', replacement: '$1bar' },
        { id: 'r2', enabled: true, mode: 'regex', pattern: '第([0-9]+)章', flags: 'g', replacement: 'Chapter $1' },
        { id: 'r3', enabled: false, mode: 'plain', pattern: '城市', flags: '', replacement: '小镇' }
      ]
    }
  );
  assert.deepEqual(Array.from(customTransformed.paragraphs), [
    'Chapter 12 风云起',
    '他听说这座古老的城市，$1bar 和 $1bar 都在其中。'
  ]);
  assert.equal(customTransformed.errors.length, 0);

  // 5. 严格 ReDoS 静态检测（拦高危、放合法）
  const dangerousRegexes = [
    '(a+)+',
    '(\\w*)*',
    '([a-z]+){2,}',
    '((a+)b)+',
    '(a?)+',
    '(a|a)+',
    '(a|ab)+',
    '(\\w|\\d)+',
    '(.|\\n)+',
    '(|a)+',
    '((?:a|ab))+',
    '.*.*',
    'a+a+',
    'a+b?a+',
    '\\w+\\d+',
    '[\\u4e00-\\u9fa5]+第+',
    '(a)\\1+',
    'a{101}',
    '(?<=a)+',
    'a'.repeat(205)
  ];
  for (const pat of dangerousRegexes) {
    const chk = eng.validateSafeRegexPattern(pat, 'g');
    assert.equal(chk.ok, false, `高危或超限正则必须被拦截：${pat}`);
    assert.ok(chk.error.length > 0);
  }
  assert.equal(eng.validateSafeRegexPattern('a+', 'gy').ok, false, '非法 flag 必须拦截');

  const safeRegexes = [
    '([a+b])+',
    '第[0-9一二三]+章',
    '【[^】]{1,40}】',
    '^\\s*PS[：:].*$',
    '(起点|纵横|晋江)中文网',
    '求(?:推荐票|月票|打赏)+'
  ];
  for (const pat of safeRegexes) {
    const chk = eng.validateSafeRegexPattern(pat, 'g');
    assert.equal(chk.ok, true, `合法安全正则不得误杀：${pat} -> ${chk.error}`);
  }

  // 6. 规则上限、恶意 localStorage 注入拦截与运行耗时/膨胀熔断兜底
  const tooManyRules = Array.from({ length: 45 }, (_, i) => ({ id: `r-${i}`, enabled: true, mode: 'plain', pattern: `x${i}`, replacement: '' }));
  assert.equal(eng.sanitizeTxtReplaceRuleList(tooManyRules).length, eng.MAX_TXT_REPLACE_RULES);

  // 即使 localStorage 被手工注入 (a+)+，加载运行依然安全拦截不卡死
  lsStore.set('plp.bookReaderPrefs', JSON.stringify({
    txtPurify: true,
    txtReplaceRules: [{ id: 'evil', enabled: true, mode: 'regex', pattern: '(a+)+', flags: 'g', replacement: '' }]
  }));
  const loadedWithEvil = eng.loadBookPrefs();
  const safeRes = eng.applyTxtReplaceRules(['aaaaaaaaaaaaaaaaaaaa!'], loadedWithEvil.txtReplaceRules);
  assert.deepEqual(Array.from(safeRes.paragraphs), ['aaaaaaaaaaaaaaaaaaaa!']);
  assert.equal(safeRes.errors.length, 1);

  // 替换膨胀熔断保护
  const bloatRes = eng.applyTxtReplaceRules(
    ['a'.repeat(100)],
    [{ id: 'bloat', enabled: true, mode: 'plain', pattern: 'a', flags: '', replacement: 'x'.repeat(200) }]
  );
  assert.equal(bloatRes.warnings.length, 1);

  // 耗时预算看门狗熔断测试
  const bigParas = Array.from({ length: 4000 }, (_, i) => `第${i}段测试正文`);
  let fakeNow = 0;
  sandbox.performance = { now: () => (fakeNow += 5) };
  const timeoutRes = eng.applyTxtReplaceRules(
    bigParas,
    [{ id: 'slow', enabled: true, mode: 'plain', pattern: '正文', flags: '', replacement: '文本' }],
    { maxBudgetMs: 20 }
  );
  assert.ok(timeoutRes.warnings.some((w) => w.includes('熔断保护')), '超耗时预算时必须触发看门狗熔断并告警');
  sandbox.performance = performance;

  // 7. 分级私密无痕隔离 + 阅读器 UI 面板交互与 TTS 朗读刷新验证
  const uiAnchorStart = template.indexOf('const booksState = {');
  const uiAnchorEnd = template.indexOf('function setupScrollChapterObserver()');
  assert.ok(uiAnchorStart > 0 && uiAnchorEnd > uiAnchorStart);

  const fnHelpersStart = template.indexOf('function getActiveBookTxtPrefs()');
  const fnHelpersEnd = template.indexOf('function setupScrollChapterObserver()');
  const settingsFnStart = template.indexOf('function renderReaderSettingsPanel()');
  const settingsFnEnd = template.indexOf('async function loadBookTocAndStart(');
  const ttsStart = template.indexOf('function stopReaderTts(keepUiState)');
  const ttsEnd = template.indexOf('function buildCurrentProgressPayload()');
  const vaultLockStart = template.indexOf('function handleBooksVaultLocked()');
  const vaultLockEnd = template.indexOf('function findBookById(');
  assert.ok(fnHelpersStart > 0 && fnHelpersEnd > fnHelpersStart);
  assert.ok(settingsFnStart > 0 && settingsFnEnd > settingsFnStart);
  assert.ok(ttsStart > 0 && ttsEnd > ttsStart);
  assert.ok(vaultLockStart > 0 && vaultLockEnd > vaultLockStart);

  const domStore = new Map();
  const createdNodes = [];
  const mkMockNode = (tag) => ({
    tagName: String(tag || 'DIV').toUpperCase(),
    className: '',
    dataset: {},
    style: { setProperty() {} },
    children: [],
    _text: '',
    set textContent(v) { this._text = String(v == null ? '' : v); },
    get textContent() {
      if (this.children.length > 0 && !this._text) {
        return this.children.map((c) => c.textContent).join('');
      }
      return this._text;
    },
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      toggle(c, f) { if (f) this.set.add(c); else this.set.delete(c); }
    },
    appendChild(ch) {
      if (ch && ch._fragChildren) {
        this.children.push(...ch._fragChildren);
      } else {
        this.children.push(ch);
      }
      return ch;
    },
    querySelectorAll(sel) {
      const res = [];
      const walk = (n) => {
        for (const c of (n.children || [])) {
          if (sel.includes('p.bk-txt-para') && c.tagName === 'P' && c.className === 'bk-txt-para') res.push(c);
          else if (sel.includes('h2.bk-chapter-title') && c.tagName === 'H2') res.push(c);
          walk(c);
        }
      };
      if (sel.includes('h2.bk-chapter-title') && sel.includes('p.bk-txt-para')) {
        for (const c of (this.children || [])) {
          if (c.tagName === 'H2' || (c.tagName === 'P' && c.className === 'bk-txt-para')) res.push(c);
        }
        return res;
      }
      walk(this);
      return res;
    }
  });

  const scrollPaper = mkMockNode('div');
  scrollPaper.querySelector = (sel) => scrollPaper.children.find((c) => sel.includes(`"${c.dataset.bkChIdx}"`)) || null;
  const pagedTrack = mkMockNode('div');
  pagedTrack.querySelector = (sel) => pagedTrack.children.find((c) => sel.includes(`"${c.dataset.bkChIdx}"`)) || null;
  const settingsPanel = { innerHTML: '', hidden: false };
  const ttsBtnEl = { classList: { add() {}, remove() {} }, textContent: '朗读' };
  const spokenTexts = [];
  let netCalls = 0;

  const uiSandbox = {
    performance,
    Date,
    Math,
    URLSearchParams,
    fetch: () => { netCalls++; throw new Error('测试不允许真实网络请求'); },
    localStorage: {
      getItem: (k) => (domStore.has(k) ? domStore.get(k) : null),
      setItem: (k, v) => { domStore.set(k, String(v)); }
    },
    document: {
      getElementById: () => null,
      createElement: (t) => {
        const el = mkMockNode(t);
        createdNodes.push(el);
        return el;
      },
      createDocumentFragment: () => {
        const f = { _fragChildren: [], appendChild(c) { this._fragChildren.push(c); return c; } };
        return f;
      },
      createTextNode: (t) => ({ tagName: '#text', textContent: String(t || '') }),
      querySelectorAll: () => []
    },
    window: null,
    SpeechSynthesisUtterance: class {
      constructor(t) { this.text = t; spokenTexts.push(t); }
    },
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatBytes: (b) => b + 'B',
    BOOK_READER_THEMES: [{ id: 'portal', label: '跟随门户', swatchBg: '#fff', swatchInk: '#000' }],
    BOOK_ENCODING_OPTIONS: [{ v: 'auto', label: '自动识别' }],
    state: { activeCategory: 'literature', literatureView: 'tree', serverOnline: false },
    $bkDlg: { open: false },
    $bkRdTtsBtn: ttsBtnEl,
    $bkRdScrollStage: { clientHeight: 600, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) },
    $bkRdScrollPaper: scrollPaper,
    $bkRdPagedTrack: pagedTrack,
    jumpPagedElementIntoView: () => {},
    $bkRdSettingsPanel: settingsPanel,
    $bkRdChapterName: { textContent: '' },
    $bkRdPrevChBtn: { textContent: '', disabled: false },
    $bkRdNextChBtn: { textContent: '', disabled: false },
    $bkRdProgressSlider: { max: '0', value: '0' },
    $bkRdBottomStatus: { textContent: '' },
    $bkRdDrawerBody: { querySelectorAll: () => [] },
    getSeriesSiblingBooks: () => [],
    showReaderChrome: () => {},
    showToast: () => {},
    renderLoadedChaptersToDom: () => {
      scrollPaper.children = [];
      for (const ch of uiSandbox.bookReaderState.loadedChapters) {
        scrollPaper.appendChild(uiSandbox.__ui.buildChapterSectionElement(ch));
      }
    },
    updateReaderHeaderAndProgressUi: () => {},
    closeBookReader: () => {},
    closeBookDetail: () => {},
    ensureBooksLoaded: () => {},
    findBookById: () => null,
    booksState: {
      data: { fonts: [] },
      loaded: true,
      vaultUnlocked: true,
      shelfTab: 'mature',
      matureSessionProgress: new Map(),
      matureSessionBookmarks: new Map(),
      matureSessionEncodings: new Map(),
      matureSessionTxtTransforms: new Map()
    },
    bookReaderState: {
      open: true,
      book: { id: 'normal-txt-1', format: 'txt', isMature: false },
      chapterIndex: 0,
      totalChapters: 1,
      encoding: 'utf-8',
      loadedChapters: [{
        chapterIndex: 0,
        chunkIndex: 0,
        totalChunks: 1,
        title: '第一章 测试',
        format: 'txt',
        paragraphs: [
          '　　正常正文第一句。',
          '天才一秒记住本站地址：www.biquge.com，最快更新！',
          '林风看着远方的神兽。'
        ]
      }],
      drawerOpen: false,
      settingsOpen: true,
      pageIndex: 0,
      ttsActive: false,
      ttsPaused: false,
      ttsParaIdx: 0,
      ttsGen: 0,
      ttsNodes: [],
      txtRuleEditId: '',
      txtRuleDraftMode: 'plain',
      txtRuleDraftIgnoreCase: false,
      txtRuleDraftPattern: '',
      txtRuleDraftReplace: '',
      txtRuleRuntimeNotices: []
    }
  };
  uiSandbox.window = {
    speechSynthesis: { cancel() {}, speak() {} },
    SpeechSynthesisUtterance: uiSandbox.SpeechSynthesisUtterance
  };
  vm.createContext(uiSandbox);
  vm.runInContext(
    engineSnippet + '\n' +
    template.slice(vaultLockStart, vaultLockEnd) + '\n' +
    template.slice(ttsStart, ttsEnd) + '\n' +
    template.slice(fnHelpersStart, fnHelpersEnd) + '\n' +
    template.slice(settingsFnStart, settingsFnEnd) + '\n' +
    'this.__ui = { bookPrefs, saveBookPrefs, loadBookPrefs, getActiveBookTxtPrefs, updateActiveBookTxtPurify, updateActiveBookTxtReplaceRules, validateTxtRuleDraft, refreshReaderTxtDisplay, buildChapterSectionElement, renderReaderSettingsPanel, toggleReaderTts, collectChapterReadableNodes, handleBooksVaultLocked };',
    uiSandbox
  );
  const ui = uiSandbox.__ui;

  // 7a. 普通 TXT 书籍渲染设置面板并开启净化 + 自定义替换，验证正文与朗读同步更新且写盘
  ui.renderReaderSettingsPanel();
  assert.ok(settingsPanel.innerHTML.includes('TXT 净化与自定义替换'));
  assert.ok(settingsPanel.innerHTML.includes('bkSetTxtPurifyChk'));

  // 表单草稿静态 ReDoS 校验
  uiSandbox.bookReaderState.txtRuleDraftMode = 'regex';
  uiSandbox.bookReaderState.txtRuleDraftPattern = '(a+)+';
  const badDraft = ui.validateTxtRuleDraft();
  assert.equal(badDraft.ok, false);
  assert.ok(badDraft.error.includes('ReDoS'));
  ui.renderReaderSettingsPanel();
  assert.ok(settingsPanel.innerHTML.includes('ReDoS') && settingsPanel.innerHTML.includes('disabled'));
  uiSandbox.bookReaderState.txtRuleDraftPattern = '';

  ui.updateActiveBookTxtReplaceRules([{ id: 'r1', enabled: true, mode: 'plain', pattern: '神兽', flags: '', replacement: '灵兽' }]);
  ui.refreshReaderTxtDisplay();
  let renderedParas = scrollPaper.querySelectorAll('p.bk-txt-para').map((n) => n.textContent);
  assert.deepEqual(renderedParas, ['正常正文第一句。', '林风看着远方的灵兽。']);
  assert.ok(domStore.get('plp.bookReaderPrefs').includes('神兽'), '普通书籍自定义规则应持久化到 localStorage');

  // 开启朗读 -> 仅朗读净化替换后的文本
  ui.toggleReaderTts();
  assert.equal(uiSandbox.bookReaderState.ttsActive, true);
  assert.deepEqual(
    Array.from(uiSandbox.bookReaderState.ttsNodes).map((n) => n.textContent),
    ['第一章 测试', '正常正文第一句。', '林风看着远方的灵兽。']
  );

  // 朗读进行中关闭净化 -> 文本与朗读队列立即同步恢复原文并重读当前段落
  uiSandbox.bookReaderState.ttsParaIdx = 2;
  ui.updateActiveBookTxtPurify(false);
  ui.refreshReaderTxtDisplay();
  renderedParas = scrollPaper.querySelectorAll('p.bk-txt-para').map((n) => n.textContent);
  assert.equal(renderedParas.length, 3);
  assert.ok(renderedParas[1].includes('www.biquge.com'));
  assert.ok(uiSandbox.bookReaderState.ttsNodes.some((n) => n.textContent.includes('www.biquge.com')));
  assert.ok(spokenTexts.some((t) => t.includes('www.biquge.com')));

  // 验证仿真翻页模式下，切换规则后也会按 paged 分栏重新渲染且不报错
  let pagedRenderCalls = 0;
  ui.bookPrefs.pageMode = 'paged';
  uiSandbox.renderLoadedChaptersToDom = (opts) => {
    pagedRenderCalls++;
    assert.equal(opts.page, uiSandbox.bookReaderState.pageIndex);
    pagedTrack.children = [];
    for (const ch of uiSandbox.bookReaderState.loadedChapters) {
      pagedTrack.appendChild(uiSandbox.__ui.buildChapterSectionElement(ch));
    }
  };
  ui.updateActiveBookTxtPurify(true);
  ui.refreshReaderTxtDisplay();
  assert.equal(pagedRenderCalls, 1, '仿真翻页模式修改净化设置应重新分栏重绘');
  ui.bookPrefs.pageMode = 'scroll';

  // 7b. 切入分级私密书籍：调整开关与新增敏感词规则，严禁写 localStorage、严禁污染普通 bookPrefs
  const normalSavedSnapshot = domStore.get('plp.bookReaderPrefs');
  uiSandbox.bookReaderState.book = { id: 'mature-txt-99', format: 'txt', isMature: true };
  ui.updateActiveBookTxtPurify(true);
  ui.updateActiveBookTxtReplaceRules([{ id: 'm1', enabled: true, mode: 'plain', pattern: '私密敏感词', flags: '', replacement: '安全词' }]);
  ui.renderReaderSettingsPanel();
  assert.ok(settingsPanel.innerHTML.includes('无痕模式'), '分级书排版面板应提示无痕模式');
  assert.equal(domStore.get('plp.bookReaderPrefs'), normalSavedSnapshot, '分级阅读期间严禁改写 localStorage');
  assert.ok(!JSON.stringify(ui.bookPrefs).includes('私密敏感词'), '分级规则严禁污染普通 bookPrefs');

  // 切回普通书再次触发 saveBookPrefs -> 分级规则绝对不能泄密落盘
  uiSandbox.bookReaderState.book = { id: 'normal-txt-1', format: 'txt', isMature: false };
  ui.saveBookPrefs();
  assert.ok(!domStore.get('plp.bookReaderPrefs').includes('私密敏感词'), '退出分级后再保存普通偏好绝不可泄漏分级词条');

  // 保险箱上锁 -> 分级内存映射彻底清空
  assert.equal(uiSandbox.booksState.matureSessionTxtTransforms.size, 1);
  ui.handleBooksVaultLocked();
  assert.equal(uiSandbox.booksState.matureSessionTxtTransforms.size, 0, '分级上锁后必须清空内存 TXT 规则');
  assert.equal(netCalls, 0, '全过程纯展示层与纯内存操作，严禁写盘请求');
});

test('BKS-11: V2.7 阶段4 听书升级（高质自然中文语音优选/回退、睡眠定时、悬浮听书条、分级无痕隔离与语法校验）', async () => {
  const tplPath = path.join(REPO_PORTAL_ROOT, 'template', 'portal.html');
  const template = fs.readFileSync(tplPath, 'utf8');
  const builtHtml = buildHtml(template, {
    title: '测试个人图书馆',
    indexData: {
      libraryTitle: '测试个人图书馆',
      generatedAtLocal: '2026-12-17 20:45:00',
      drives: [],
      categories: [{ id: 'literature', title: '文学', icon: 'book-open', browseMode: 'tree', itemCount: 0, totalSizeBytes: 0, driveCounts: {}, subCategories: [] }],
      items: [],
      summary: { totalItems: 0, highlights: {} }
    },
    introsData: {},
    thumbsMap: {},
    meta: { onlineShell: true }
  });
  assert.ok(Buffer.byteLength(builtHtml, 'utf8') < 12 * 1024 * 1024, '阶段4 后离线门户体积仍必须 < 12 MB');

  // 1. vm.Script 语法全检与阶段 4 DOM / JS 契约校验
  const extractExecutableScripts = (htmlStr) => {
    const out = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(htmlStr)) !== null) {
      if (/type\s*=\s*["']application\/json["']/i.test(m[1] || '')) continue;
      out.push(m[2]);
    }
    return out;
  };
  for (const [idx, code] of extractExecutableScripts(template).entries()) {
    assert.doesNotThrow(() => new vm.Script(code, { filename: `portal-stage4#${idx}` }));
  }

  const stage4DomIds = [
    'bkRdTtsBar', 'bkRdTtsStatusText', 'bkRdTtsVoiceText', 'bkRdTtsSleepBadge',
    'bkRdTtsPrevParaBtn', 'bkRdTtsPauseBtn', 'bkRdTtsNextParaBtn',
    'bkRdTtsRateDownBtn', 'bkRdTtsRateUpBtn', 'bkRdTtsRateVal',
    'bkRdTtsBarSleepSelect', 'bkRdTtsStopBtn'
  ];
  for (const id of stage4DomIds) {
    assert.ok(template.includes(`id="${id}"`), `阶段4 缺少关键 DOM 元素 #${id}`);
  }
  for (const tok of [
    'scoreTtsVoice', 'selectBestTtsVoice', 'resolvePreferredTtsVoice',
    'bkSetTtsVoiceSelect', 'bkSetTtsTestBtn', 'data-bk-tts-sleep',
    'setReaderTtsSleepMode', 'clearReaderTtsSleepTimer', 'pauseReaderTts', 'resumeReaderTts',
    'stepReaderTtsParagraph', 'adjustReaderTtsRate', 'renderReaderTtsBar',
    'matureSessionTtsPrefs', 'ttsVoiceUri', 'voiceschanged'
  ]) {
    assert.ok(template.includes(tok), `阶段4 缺少关键契约标记：${tok}`);
  }

  // 2. 中文语音智能打分优选与手动回退实测
  const prefsStart = template.indexOf("const BOOK_PREFS_STORAGE_KEY = 'plp.bookReaderPrefs';");
  const prefsEnd = template.indexOf('const booksState = {');
  assert.ok(prefsStart > 0 && prefsEnd > prefsStart);
  const voiceSnippet = template.slice(prefsStart, prefsEnd);

  const lsStore = new Map();
  const voiceSandbox = {
    localStorage: {
      getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
      setItem: (k, v) => { lsStore.set(k, String(v)); }
    },
    bookReaderState: { book: { id: 'normal-tts', isMature: false } }
  };
  vm.createContext(voiceSandbox);
  vm.runInContext(
    voiceSnippet +
    '\nthis.__v = { DEFAULT_BOOK_PREFS, TTS_SLEEP_OPTIONS, scoreTtsVoice, sortTtsVoices, selectBestTtsVoice, resolvePreferredTtsVoice, formatTtsVoiceShortLabel, formatTtsSleepCountdown, loadBookPrefs, saveBookPrefs, bookPrefs };',
    voiceSandbox
  );
  const vApi = voiceSandbox.__v;

  const sampleVoices = [
    { name: 'Microsoft David - English (United States)', lang: 'en-US', voiceURI: 'ms-david', localService: true, default: true },
    { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US', voiceURI: 'ms-aria-nat', localService: false, default: false },
    { name: 'Microsoft Hanhan - Chinese (Traditional, Taiwan)', lang: 'zh-TW', voiceURI: 'ms-hanhan', localService: true, default: false },
    { name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN', voiceURI: 'ms-huihui', localService: true, default: false },
    { name: 'Microsoft HsiaoChen Online (Natural) - Chinese (Taiwan)', lang: 'zh-TW', voiceURI: 'ms-hsiaochen-nat', localService: false, default: false },
    { name: 'Microsoft Yunjian Online (Natural) - Chinese (Mainland)', lang: 'zh-CN', voiceURI: 'ms-yunjian-nat', localService: false, default: false },
    { name: 'Microsoft Yunxi Online (Natural) - Chinese (Mainland)', lang: 'zh-CN', voiceURI: 'ms-yunxi-nat', localService: false, default: false },
    { name: 'Microsoft Xiaoyi Online (Natural) - Chinese (Mainland)', lang: 'zh-CN', voiceURI: 'ms-xiaoyi-nat', localService: false, default: false },
    { name: 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)', lang: 'zh-CN', voiceURI: 'ms-xiaoxiao-nat', localService: false, default: false }
  ];

  // 打分顺序验证：zh-CN Online Natural (Xiaoxiao > Yunxi > Xiaoyi > Yunjian) > zh-CN 本地 > zh-TW Online Natural > zh-TW 本地 > 英文自然 > 英文普通
  assert.equal(vApi.selectBestTtsVoice(sampleVoices).voiceURI, 'ms-xiaoxiao-nat', '自动优选应将 Microsoft Xiaoxiao Online (Natural) zh-CN 排第一');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[8]) > vApi.scoreTtsVoice(sampleVoices[6]), 'Xiaoxiao 应高于 Yunxi');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[6]) > vApi.scoreTtsVoice(sampleVoices[7]), 'Yunxi 应高于 Xiaoyi');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[7]) > vApi.scoreTtsVoice(sampleVoices[5]), 'Xiaoyi 应高于 Yunjian');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[5]) > vApi.scoreTtsVoice(sampleVoices[3]), 'Online Natural zh-CN 应高于本地 zh-CN');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[3]) > vApi.scoreTtsVoice(sampleVoices[1]), '本地 zh-CN 应高于任何英文 Natural 语音');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[4]) > vApi.scoreTtsVoice(sampleVoices[1]), 'zh-TW Online Natural 应高于英文 Natural');
  assert.ok(vApi.scoreTtsVoice(sampleVoices[2]) > vApi.scoreTtsVoice(sampleVoices[1]), '本地繁体中文也应高于英文兜底');

  // 无中文时英文兜底
  const enOnlyVoices = [sampleVoices[0], sampleVoices[1]];
  assert.equal(vApi.selectBestTtsVoice(enOnlyVoices).voiceURI, 'ms-aria-nat', '无中文语音时应兜底选择最高质量英文语音');

  // 手动指定 & 失效回退
  const manualPick = vApi.resolvePreferredTtsVoice(sampleVoices, 'ms-yunxi-nat');
  assert.equal(manualPick.mode, 'manual');
  assert.equal(manualPick.voice.voiceURI, 'ms-yunxi-nat');
  const stalePick = vApi.resolvePreferredTtsVoice(sampleVoices, 'deleted-voice-uri-999');
  assert.equal(stalePick.mode, 'fallback');
  assert.equal(stalePick.voice.voiceURI, 'ms-xiaoxiao-nat', '指定的音色不存在时应回退到智能优选');
  assert.equal(vApi.TTS_SLEEP_OPTIONS.map((o) => o.id).join(','), 'off,15,30,60,chapter');
  assert.equal(vApi.formatTtsSleepCountdown(125000), '02:05');

  // 3. 运行时全链路集成实测：voiceschanged 异步刷新、睡眠定时倒计时/播完本章、悬浮控制条、切章/关闭/上锁清定时器、分级无痕隔离
  const vaultLockStart = template.indexOf('function handleBooksVaultLocked()');
  const vaultLockEnd = template.indexOf('function findBookById(');
  const ttsStart = template.indexOf('function stopReaderTts(keepUiState)');
  const ttsEnd = template.indexOf('function buildCurrentProgressPayload()');
  const fnHelpersStart = template.indexOf('function getActiveBookTxtPrefs()');
  const fnHelpersEnd = template.indexOf('function setupScrollChapterObserver()');
  const settingsFnStart = template.indexOf('function renderReaderSettingsPanel()');
  const settingsFnEnd = template.indexOf('async function loadBookTocAndStart(');
  assert.ok(vaultLockStart > 0 && ttsStart > 0 && fnHelpersStart > 0 && settingsFnStart > 0);

  const mkClassList = () => {
    const s = new Set();
    return {
      add: (...xs) => xs.forEach((x) => s.add(x)),
      remove: (...xs) => xs.forEach((x) => s.delete(x)),
      toggle: (x, f) => (f === undefined ? (s.has(x) ? (s.delete(x), false) : (s.add(x), true)) : (f ? (s.add(x), true) : (s.delete(x), false))),
      contains: (x) => s.has(x)
    };
  };
  const mkDomEl = (id, extra = {}) => ({
    id,
    hidden: true,
    disabled: false,
    textContent: '',
    innerHTML: '',
    value: '',
    classList: mkClassList(),
    dataset: {},
    scrollIntoView: () => {},
    ...extra
  });

  const domById = new Map();
  const regEl = (id, extra = {}) => {
    const el = mkDomEl(id, extra);
    domById.set(id, el);
    return el;
  };
  const overlayEl = regEl('bookReaderOverlay', { hidden: false });
  const ttsBtnEl = regEl('bkRdTtsBtn', { hidden: false, textContent: '朗读' });
  const ttsBarEl = regEl('bkRdTtsBar', { hidden: true });
  const ttsStatusEl = regEl('bkRdTtsStatusText');
  const ttsVoiceTextEl = regEl('bkRdTtsVoiceText');
  const ttsSleepBadgeEl = regEl('bkRdTtsSleepBadge');
  const ttsPrevParaEl = regEl('bkRdTtsPrevParaBtn');
  const ttsPauseEl = regEl('bkRdTtsPauseBtn');
  const ttsNextParaEl = regEl('bkRdTtsNextParaBtn');
  const ttsRateValEl = regEl('bkRdTtsRateVal');
  const ttsBarSleepSelEl = regEl('bkRdTtsBarSleepSelect', { value: 'off' });
  const settingsPanelEl = regEl('bkRdSettingsPanel', { hidden: false });
  const voiceSelectInSettings = regEl('bkSetTtsVoiceSelect', { value: '' });
  const voiceBadgeInSettings = regEl('bkSetTtsVoiceBadge');
  const sleepValInSettings = regEl('bkSetTtsSleepVal');
  const sleepPills = ['off', '15', '30', '60', 'chapter'].map((id) => mkDomEl('pill-' + id, { dataset: { bkTtsSleep: id } }));

  let fakeNowMs = 1_700_000_000_000;
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNowMs])); }
    static now() { return fakeNowMs; }
  }

  let nextIntervalId = 1;
  const activeIntervals = new Map();
  let clearedIntervalCalls = 0;
  const fakeSetInterval = (fn, ms) => {
    const id = nextIntervalId++;
    activeIntervals.set(id, { fn, ms });
    return id;
  };
  const fakeClearInterval = (id) => {
    if (activeIntervals.has(id)) {
      clearedIntervalCalls++;
      activeIntervals.delete(id);
    }
  };

  let synthVoices = [];
  const synthListeners = new Map();
  const synthOps = [];
  const spokenUtterances = [];
  const synthMock = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: () => synthVoices,
    addEventListener: (ev, fn) => {
      if (!synthListeners.has(ev)) synthListeners.set(ev, []);
      synthListeners.get(ev).push(fn);
    },
    cancel: () => {
      synthOps.push('cancel');
      synthMock.speaking = false;
      synthMock.paused = false;
    },
    pause: () => {
      synthOps.push('pause');
      synthMock.paused = true;
    },
    resume: () => {
      synthOps.push('resume');
      synthMock.paused = false;
      synthMock.speaking = true;
    },
    speak: (utter) => {
      synthOps.push('speak:' + utter.text);
      synthMock.speaking = true;
      synthMock.paused = false;
      spokenUtterances.push(utter);
    }
  };

  const makeParaNode = (txt) => ({ textContent: txt, classList: mkClassList(), scrollIntoView: () => {} });
  const chapterNodesMap = {
    0: [makeParaNode('第一章 黎明'), makeParaNode('第一段正文'), makeParaNode('第二段正文')],
    1: [makeParaNode('第二章 星辰'), makeParaNode('第二章首段')]
  };
  const toasts = [];
  const gotoCalls = [];
  const runtimeLs = new Map();
  let closeReaderCalls = 0;

  const rtSandbox = {
    Date: FakeDate,
    Math,
    performance,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    requestAnimationFrame: (fn) => fn(),
    localStorage: {
      getItem: (k) => (runtimeLs.has(k) ? runtimeLs.get(k) : null),
      setItem: (k, v) => { runtimeLs.set(k, String(v)); }
    },
    document: {
      getElementById: (id) => domById.get(id) || null,
      querySelectorAll: (sel) => (sel === '[data-bk-tts-sleep]' ? sleepPills : []),
      createElement: () => mkDomEl('tmp'),
      createDocumentFragment: () => ({ appendChild() {} }),
      createTextNode: (t) => ({ textContent: String(t || '') })
    },
    SpeechSynthesisUtterance: class {
      constructor(t) { this.text = t; this.lang = ''; this.rate = 1; this.voice = null; }
    },
    window: null,
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatBytes: (b) => b + 'B',
    BOOK_READER_THEMES: [{ id: 'portal', label: '跟随门户', swatchBg: '#fff', swatchInk: '#000' }],
    BOOK_ENCODING_OPTIONS: [{ v: 'auto', label: '自动识别' }],
    state: { activeCategory: 'literature', literatureView: 'tree', serverOnline: true },
    $bkDlg: { open: false },
    $bkRdOverlay: overlayEl,
    $bkRdTtsBtn: ttsBtnEl,
    $bkRdTtsBar: ttsBarEl,
    $bkRdTtsStatusText: ttsStatusEl,
    $bkRdTtsVoiceText: ttsVoiceTextEl,
    $bkRdTtsSleepBadge: ttsSleepBadgeEl,
    $bkRdTtsPrevParaBtn: ttsPrevParaEl,
    $bkRdTtsPauseBtn: ttsPauseEl,
    $bkRdTtsNextParaBtn: ttsNextParaEl,
    $bkRdTtsRateVal: ttsRateValEl,
    $bkRdTtsBarSleepSelect: ttsBarSleepSelEl,
    $bkRdSettingsPanel: settingsPanelEl,
    $bkRdScrollPaper: { querySelector: () => ({ querySelectorAll: () => chapterNodesMap[rtSandbox.bookReaderState.chapterIndex] || [] }) },
    $bkRdPagedTrack: { querySelector: () => ({ querySelectorAll: () => chapterNodesMap[rtSandbox.bookReaderState.chapterIndex] || [] }) },
    $bkRdScrollStage: { clientHeight: 600 },
    jumpPagedElementIntoView: () => {},
    showToast: (m) => toasts.push(m),
    showReaderChrome: () => {},
    closeBookDetail: () => {},
    ensureBooksLoaded: () => {},
    findBookById: () => null,
    closeBookReader: () => {
      closeReaderCalls++;
      rtSandbox.__rt.clearReaderTtsSleepTimer();
      rtSandbox.__rt.stopReaderTts(false);
    },
    gotoBookChapter: (idx, opts = {}) => {
      gotoCalls.push({ idx, opts });
      if (!opts.continueTts) {
        rtSandbox.__rt.clearReaderTtsSleepTimer();
        rtSandbox.__rt.stopReaderTts(false);
      }
      rtSandbox.bookReaderState.chapterIndex = idx;
      if (opts.continueTts && rtSandbox.bookReaderState.ttsActive) {
        rtSandbox.bookReaderState.ttsNodes = chapterNodesMap[idx] || [];
        const sIdx = opts.ttsStartAt === 'last' ? (rtSandbox.bookReaderState.ttsNodes.length - 1) : 0;
        rtSandbox.__rt.speakReaderNodeAt(sIdx);
      }
    },
    booksState: {
      data: { fonts: [] },
      loaded: true,
      vaultUnlocked: true,
      shelfTab: 'all',
      matureSessionProgress: new Map(),
      matureSessionBookmarks: new Map(),
      matureSessionEncodings: new Map(),
      matureSessionTxtTransforms: new Map(),
      matureSessionTtsPrefs: new Map()
    },
    bookReaderState: {
      open: true,
      book: { id: 'b-normal-1', format: 'txt', isMature: false },
      chapters: [{ title: '第一章 黎明' }, { title: '第二章 星辰' }],
      chapterIndex: 0,
      totalChapters: 2,
      encoding: 'utf-8',
      loadedChapters: [],
      drawerOpen: false,
      settingsOpen: true,
      pageIndex: 0,
      ttsActive: false,
      ttsPaused: false,
      ttsPausedViaCancel: false,
      ttsForceLocalFallback: false,
      ttsParaIdx: 0,
      ttsGen: 0,
      ttsPreviewGen: 0,
      ttsNodes: [],
      ttsSleepMode: 'off',
      ttsSleepEndAtMs: 0,
      ttsSleepTimerId: null,
      ttsVoicesListenerBound: false,
      txtRuleEditId: '',
      txtRuleDraftMode: 'plain',
      txtRuleDraftIgnoreCase: false,
      txtRuleDraftPattern: '',
      txtRuleDraftReplace: '',
      txtRuleRuntimeNotices: []
    }
  };
  rtSandbox.window = {
    speechSynthesis: synthMock,
    SpeechSynthesisUtterance: rtSandbox.SpeechSynthesisUtterance
  };

  vm.createContext(rtSandbox);
  vm.runInContext(
    voiceSnippet + '\n' +
    template.slice(vaultLockStart, vaultLockEnd) + '\n' +
    template.slice(ttsStart, ttsEnd) + '\n' +
    template.slice(fnHelpersStart, fnHelpersEnd) + '\n' +
    template.slice(settingsFnStart, settingsFnEnd) + '\n' +
    'this.__rt = { bookPrefs, loadBookPrefs, saveBookPrefs, getActiveBookTtsPrefs, updateActiveBookTtsPrefs, stopReaderTts, speakReaderNodeAt, toggleReaderTts, pauseReaderTts, resumeReaderTts, toggleReaderTtsPause, stepReaderTtsParagraph, adjustReaderTtsRate, previewSelectedTtsVoice, setReaderTtsSleepMode, clearReaderTtsSleepTimer, tickReaderTtsSleepTimer, renderReaderTtsBar, renderReaderSettingsPanel, ensureSpeechVoicesListenerBound, handleBooksVaultLocked };',
    rtSandbox
  );
  const rt = rtSandbox.__rt;

  // 3a. 异步 voiceschanged 事件到达后自动刷新设置面板下拉与语音首选
  rt.ensureSpeechVoicesListenerBound();
  rt.renderReaderSettingsPanel();
  assert.ok(settingsPanelEl.innerHTML.includes('bkSetTtsVoiceSelect'));
  assert.ok(settingsPanelEl.innerHTML.includes('自动优选（推荐）'));

  synthVoices = sampleVoices;
  for (const fn of synthListeners.get('voiceschanged') || []) fn();
  assert.ok(voiceSelectInSettings.innerHTML.includes('Microsoft Xiaoxiao Online (Natural)'), 'voiceschanged 后应自动填充中文语音列表');

  // 3b. 启动听书：自动优选 Xiaoxiao，悬浮条显隐联动与段落进度正确
  rt.toggleReaderTts();
  assert.equal(rtSandbox.bookReaderState.ttsActive, true);
  assert.equal(ttsBarEl.hidden, false, '开启听书时悬浮控制条必须显示');
  assert.equal(overlayEl.classList.contains('bk-tts-playing'), true);
  assert.equal(spokenUtterances.at(-1).voice.voiceURI, 'ms-xiaoxiao-nat');
  assert.ok(ttsStatusEl.textContent.includes('第 1/3 段'));
  assert.ok(ttsVoiceTextEl.textContent.includes('Xiaoxiao'));

  // 3c. 悬浮条暂停 / 继续（原生 pause/resume + 无 pause 兜底）& 上一段 / 下一段 & 语速快捷调节
  rt.toggleReaderTtsPause();
  assert.equal(rtSandbox.bookReaderState.ttsPaused, true);
  assert.equal(ttsPauseEl.textContent, '继续');
  assert.ok(synthOps.includes('pause'), '暂停应调用 window.speechSynthesis.pause()');
  rt.toggleReaderTtsPause();
  assert.equal(rtSandbox.bookReaderState.ttsPaused, false);
  assert.equal(ttsPauseEl.textContent, '暂停');
  assert.ok(synthOps.includes('resume'), '继续应调用 window.speechSynthesis.resume()');

  // 模拟不支持原生 pause() 的浏览器走 cancel + 重播兜底
  const origPause = synthMock.pause;
  delete synthMock.pause;
  rt.pauseReaderTts();
  assert.equal(rtSandbox.bookReaderState.ttsPaused, true);
  assert.equal(rtSandbox.bookReaderState.ttsPausedViaCancel, true);
  rt.resumeReaderTts();
  assert.equal(rtSandbox.bookReaderState.ttsPaused, false);
  assert.equal(spokenUtterances.at(-1).text, '第一章 黎明');
  synthMock.pause = origPause;

  // 下一段 / 上一段 / 语速调节
  rt.stepReaderTtsParagraph(1);
  assert.equal(rtSandbox.bookReaderState.ttsParaIdx, 1);
  assert.equal(spokenUtterances.at(-1).text, '第一段正文');
  assert.ok(ttsStatusEl.textContent.includes('第 2/3 段'));

  rt.adjustReaderTtsRate(1.5, true);
  assert.equal(ttsRateValEl.textContent, '1.5x');
  assert.equal(spokenUtterances.at(-1).rate, 1.5);
  assert.equal(JSON.parse(runtimeLs.get('plp.bookReaderPrefs')).ttsRate, 1.5, '普通书籍语速应持久化到 localStorage');

  // 手动切换音色并持久化
  rt.updateActiveBookTtsPrefs({ ttsVoiceUri: 'ms-yunxi-nat' });
  rt.stepReaderTtsParagraph(-1);
  assert.equal(spokenUtterances.at(-1).voice.voiceURI, 'ms-yunxi-nat');
  assert.equal(JSON.parse(runtimeLs.get('plp.bookReaderPrefs')).ttsVoiceUri, 'ms-yunxi-nat');

  // 在线语音网络报错时自动降级本地中文音色一次
  const beforeFallbackCnt = spokenUtterances.length;
  spokenUtterances.at(-1).onerror({ error: 'network' });
  assert.equal(spokenUtterances.length, beforeFallbackCnt + 1);
  assert.equal(spokenUtterances.at(-1).voice.voiceURI, 'ms-huihui', '在线语音 network 错误应平滑回退到本地中文语音');

  // 3d. 睡眠定时：15 分钟倒计时刷新与到期平滑停播
  rt.setReaderTtsSleepMode('15');
  assert.equal(activeIntervals.size, 1);
  assert.equal(ttsBarSleepSelEl.value, '15');
  assert.equal(ttsSleepBadgeEl.textContent, '定时 15:00');
  fakeNowMs += 65_000;
  for (const { fn } of activeIntervals.values()) fn();
  assert.equal(ttsSleepBadgeEl.textContent, '定时 13:55', '倒计时每秒/tick 应正确递减显示');

  // 在 15 分钟未到前读完本章 -> 应继续连播下一章
  rtSandbox.bookReaderState.ttsParaIdx = 2;
  rt.speakReaderNodeAt(2);
  spokenUtterances.at(-1).onend();
  assert.equal(rtSandbox.bookReaderState.chapterIndex, 1, '定时未到期读完本章应继续连播下一章');
  assert.equal(rtSandbox.bookReaderState.ttsActive, true);

  // 到期触发自动停播与清定时器
  fakeNowMs += 15 * 60 * 1000;
  for (const { fn } of activeIntervals.values()) fn();
  assert.equal(rtSandbox.bookReaderState.ttsActive, false, '定时到期必须平滑调用 stopReaderTts(false)');
  assert.equal(ttsBarEl.hidden, true, '停止后悬浮条必须自动收起');
  assert.equal(activeIntervals.size, 0, '定时器必须完全清理');
  assert.ok(toasts.some((t) => t.includes('睡眠定时已到')));

  // 3e. 睡眠定时「播完本章」：读完当前章最后一段时自动停播，不跳下一章
  rtSandbox.bookReaderState.chapterIndex = 0;
  rt.toggleReaderTts();
  rt.setReaderTtsSleepMode('chapter');
  assert.equal(ttsSleepBadgeEl.textContent, '播完本章');
  const prevGotoCount = gotoCalls.length;
  rt.speakReaderNodeAt(2); // 第0章最后一段
  spokenUtterances.at(-1).onend();
  assert.equal(gotoCalls.length, prevGotoCount, '开启「播完本章」后不可跨入下一章');
  assert.equal(rtSandbox.bookReaderState.ttsActive, false);
  assert.equal(rtSandbox.bookReaderState.ttsSleepMode, 'off');
  assert.ok(toasts.some((t) => t.includes('本章已朗读完毕')));

  // 3f. 手动切章 / 关闭阅读器必须清理定时器防止残留
  rt.toggleReaderTts();
  rt.setReaderTtsSleepMode('30');
  assert.equal(activeIntervals.size, 1);
  rtSandbox.gotoBookChapter(1);
  assert.equal(activeIntervals.size, 0, '手动切章必须清理睡眠定时器');
  assert.equal(rtSandbox.bookReaderState.ttsActive, false);

  rt.toggleReaderTts();
  rt.setReaderTtsSleepMode('60');
  assert.equal(activeIntervals.size, 1);
  rtSandbox.closeBookReader();
  assert.equal(closeReaderCalls, 1);
  assert.equal(activeIntervals.size, 0, '关闭阅读器必须清理睡眠定时器');
  assert.equal(ttsBarEl.hidden, true);

  // 3g. 分级私密无痕隔离（严禁写 localStorage / 上锁清空内存映射与定时器）
  const normalSavedSnapshot = runtimeLs.get('plp.bookReaderPrefs');
  rtSandbox.bookReaderState.open = true;
  rtSandbox.bookReaderState.book = { id: 'b-mature-99', format: 'txt', isMature: true };
  rt.updateActiveBookTtsPrefs({ ttsVoiceUri: 'ms-xiaoyi-nat', ttsRate: 1.9 });
  rt.renderReaderSettingsPanel();
  assert.ok(settingsPanelEl.innerHTML.includes('无痕模式'));
  assert.equal(runtimeLs.get('plp.bookReaderPrefs'), normalSavedSnapshot, '分级文学切换朗读音色与语速绝不可写 localStorage');
  assert.equal(rtSandbox.booksState.matureSessionTtsPrefs.size, 1);

  rt.toggleReaderTts();
  assert.equal(spokenUtterances.at(-1).voice.voiceURI, 'ms-xiaoyi-nat');
  assert.equal(spokenUtterances.at(-1).rate, 1.9);
  rt.setReaderTtsSleepMode('15');
  assert.equal(activeIntervals.size, 1);

  // 切回普通书再次触发 saveBookPrefs -> 绝不泄漏分级音色或语速
  rtSandbox.bookReaderState.book = { id: 'b-normal-1', format: 'txt', isMature: false };
  rt.saveBookPrefs();
  assert.equal(runtimeLs.get('plp.bookReaderPrefs'), normalSavedSnapshot, '分级设定严禁污染普通 bookPrefs');

  // 切回分级并触发保险箱上锁 -> 清空内存与定时器和朗读
  rtSandbox.bookReaderState.book = { id: 'b-mature-99', format: 'txt', isMature: true };
  rt.handleBooksVaultLocked();
  assert.equal(rtSandbox.booksState.matureSessionTtsPrefs.size, 0, '上锁后必须清空分级内存听书偏好');
  assert.equal(rtSandbox.bookReaderState.ttsActive, false, '上锁后必须停播分级朗读');
  assert.equal(activeIntervals.size, 0, '上锁后必须清理睡眠定时器');
  assert.ok(clearedIntervalCalls >= 3);
});

test('BKS-12: 卷轴连读双向续填（向下自动续填与向上触顶无缝前置）、零跳屏锚点保位、防误跳章、异步竞态与分级无痕回归实测', async () => {
  const tplPath = path.join(REPO_PORTAL_ROOT, 'template', 'portal.html');
  const template = fs.readFileSync(tplPath, 'utf8');
  const builtHtml = buildHtml(template, {
    title: '测试个人图书馆',
    indexData: {
      libraryTitle: '测试个人图书馆',
      generatedAtLocal: '2026-12-17 21:00:00',
      drives: [],
      categories: [{ id: 'literature', title: '文学', icon: 'book-open', browseMode: 'tree', itemCount: 0, totalSizeBytes: 0, driveCounts: {}, subCategories: [] }],
      items: [],
      summary: { totalItems: 0, highlights: {} }
    },
    introsData: {},
    thumbsMap: {},
    meta: { onlineShell: true }
  });
  assert.ok(Buffer.byteLength(builtHtml, 'utf8') < 12 * 1024 * 1024, '离线门户体积必须保持 < 12 MB');

  // 1. 全量内联可执行脚本 vm.Script 语法校验与关键契约标记
  const scriptMatches = [...template.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/type\s*=\s*["']application\/json["']/i.test(m[1] || ''));
  assert.ok(scriptMatches.length >= 2);
  scriptMatches.forEach((m, idx) => {
    assert.doesNotThrow(() => new vm.Script(m[2], { filename: `portal.html#script-${idx}` }));
  });

  const requiredScrollTokens = [
    'SCROLL_PRELOAD_BUFFER_PX = 600',
    'SCROLL_AUTO_FILL_MAX_CHAPTERS = 8',
    'SCROLL_WHEEL_APPEND_COOLDOWN_MS = 180',
    'SCROLL_WHEEL_PREPEND_COOLDOWN_MS = 260',
    'computeVisibleScrollChapterIndex',
    'syncScrollCurrentChapter',
    'scheduleScrollCurrentChapterSync',
    'getNextScrollChapterTarget',
    'getPrevScrollChapterTarget',
    'needsMoreScrollContent',
    'preloadNextScrollChapter',
    'prependPrevScrollChapter',
    'handleScrollStageWheel',
    'scrollFillSeq',
    'preloadToken',
    'prevPreloadToken',
    'preloadingPrev',
    'lastScrollWheelPrependAt'
  ];
  for (const tok of requiredScrollTokens) {
    assert.ok(template.includes(tok), `缺少卷轴双向续填与滚轮兜底契约标记：${tok}`);
  }

  // 2. 真实切片卷轴连读核心逻辑 + 隐栏/进度保存/滚轮事件绑定到 VM 沙箱实测
  const chromeStart = template.indexOf('function syncReaderChromeMetrics()');
  const chromeEnd = template.indexOf('function updateReaderModeButtons()');
  const progressStart = template.indexOf('function buildCurrentProgressPayload()');
  const progressEnd = template.indexOf('function buildSafeEpubFragment(');
  const scrollLogicStart = template.indexOf('function setupScrollChapterObserver()');
  const scrollLogicEnd = template.indexOf('function getActiveBookBookmarks()');
  const scrollWheelStart = template.indexOf('// 卷轴连读模式双向滚轮触底/触顶兜底');
  const scrollWheelEnd = template.indexOf('// EPUB 插图点击放大');
  assert.ok(chromeStart > 0 && chromeEnd > chromeStart);
  assert.ok(progressStart > 0 && progressEnd > progressStart);
  assert.ok(scrollLogicStart > 0 && scrollLogicEnd > scrollLogicStart);
  assert.ok(scrollWheelStart > 0 && scrollWheelEnd > scrollWheelStart);

  // 模拟多本测试用例书籍（短序+简介+正文；连续15个极短空章）
  const mockBookDefs = {
    'book-short-intro': {
      id: 'book-short-intro',
      workKey: 'book::short-intro',
      title: '穿越方式错误的宠物小精灵',
      isMature: false,
      chapters: [
        { chapterIndex: 0, title: '序 / 卷首简介', height: 90, paragraphs: ['《穿越方式错误的宠物小精灵》', '作者：绿红茶'] },
        { chapterIndex: 1, title: '内容简介：', height: 220, paragraphs: ['简介段落1', '简介段落2', '简介段落3'] },
        { chapterIndex: 2, title: '第1章 序什么的是没有必要的…', height: 1800, paragraphs: ['第1章超长正文。'.repeat(20)] },
        { chapterIndex: 3, title: '第2章 宠物小精灵还是午间凶灵？', height: 1800, paragraphs: ['第2章超长正文。'.repeat(20)] }
      ]
    },
    'book-15-empty': {
      id: 'book-15-empty',
      workKey: 'book::15-empty',
      title: '连环超短章边界测试',
      isMature: false,
      chapters: Array.from({ length: 15 }, (_, idx) => ({
        chapterIndex: idx,
        title: `第${idx + 1}节`,
        height: 40,
        paragraphs: ['（空）']
      }))
    },
    'book-mature-short': {
      id: 'book-mature-short',
      workKey: 'book::mature-short',
      title: '无痕短章测试',
      isMature: true,
      chapters: [
        { chapterIndex: 0, title: '无痕序章', height: 90, paragraphs: ['私密序章'] },
        { chapterIndex: 1, title: '无痕第一章', height: 1600, paragraphs: ['私密正文'] }
      ]
    },
    'book-chunked-prev': {
      id: 'book-chunked-prev',
      workKey: 'book::chunked-prev',
      title: '巨章分片前置测试',
      isMature: false,
      chapters: [
        { chapterIndex: 0, title: '第1章 超巨章', height: 600, totalChunks: 3, paragraphs: ['分片正文'] },
        { chapterIndex: 1, title: '第2章 正常章', height: 1600, paragraphs: ['第2章正文'] }
      ]
    }
  };

  let activeFetchDelay = 0;
  let pendingDeferredResolvers = [];
  const fetchCalls = [];
  const markApiCalls = [];
  let fakeNowMs = 1_760_000_000_000;
  const FakeDate = class extends Date {
    constructor(...args) { super(args.length ? args[0] : fakeNowMs); }
    static now() { return fakeNowMs; }
  };

  const chapterHeightByBookAndIdx = (bookId, chIdx) => {
    const def = mockBookDefs[bookId];
    return def?.chapters?.[chIdx]?.height ?? 100;
  };

  const paperChildren = [];
  const scrollListeners = new Map();
  const overlayClassSet = new Set();
  const overlayEl = {
    hidden: false,
    style: { setProperty() {} },
    classList: {
      toggle: (cls, f) => {
        const next = f === undefined ? !overlayClassSet.has(cls) : Boolean(f);
        if (next) overlayClassSet.add(cls);
        else overlayClassSet.delete(cls);
        return next;
      },
      contains: (cls) => overlayClassSet.has(cls)
    }
  };

  let scrollStageTop = 0;
  let scrollStageClientH = 800;
  const scrollStageEl = {
    scrollTop: 0,
    style: {},
    get clientHeight() { return scrollStageClientH; },
    get scrollHeight() {
      if (paperChildren.length === 0) return scrollStageClientH;
      const contentH = paperChildren.reduce((acc, el) => acc + (el._height || 100) + 44, 0);
      return 71 + contentH + 91;
    },
    getBoundingClientRect: () => ({ top: 0, bottom: scrollStageClientH, left: 0, width: 900, height: scrollStageClientH }),
    addEventListener: (ev, fn) => { scrollListeners.set(ev, fn); }
  };

  const scrollPaperEl = {
    set innerHTML(v) { if (v === '') paperChildren.length = 0; },
    get innerHTML() { return ''; },
    get firstChild() { return paperChildren[0] || null; },
    appendChild(sec) {
      paperChildren.push(sec);
      return sec;
    },
    insertBefore(sec, refNode) {
      if (!refNode) {
        paperChildren.push(sec);
      } else {
        const idx = paperChildren.indexOf(refNode);
        if (idx >= 0) paperChildren.splice(idx, 0, sec);
        else paperChildren.unshift(sec);
      }
      return sec;
    },
    prepend(sec) {
      paperChildren.unshift(sec);
      return sec;
    },
    querySelectorAll(sel) {
      if (sel === '.bk-chapter-section') return paperChildren.slice();
      return [];
    },
    querySelector(sel) {
      const m = String(sel || '').match(/data-bk-ch-idx="(\d+)"/);
      if (m) return paperChildren.find((c) => c.dataset.bkChIdx === m[1]) || null;
      return null;
    }
  };

  let observerCbs = [];
  let observedTargets = [];
  class MockIntersectionObserver {
    constructor(cb) {
      this.cb = cb;
      observerCbs.push(cb);
    }
    observe(target) {
      observedTargets.push(target);
      // 模拟浏览器特性：新增节点刚 observe 时仅派发该新节点交集（旧实现会据此把第0章误跳成第1/2章！）
      this.cb([{
        target,
        isIntersecting: true,
        boundingClientRect: target.getBoundingClientRect()
      }]);
    }
    disconnect() {
      observedTargets = [];
    }
  }

  const chapterNameEl = { textContent: '' };
  const bottomStatusEl = { textContent: '' };
  const progressSliderEl = { max: '0', value: '0' };
  const prevChBtnEl = { textContent: '上一章', disabled: false };
  const nextChBtnEl = { textContent: '下一章', disabled: false };
  const stageEl = { focus() {}, addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 800 }) };
  const localLs = new Map();

  const sandbox = {
    Date: FakeDate,
    Math,
    CSS: { escape: (s) => String(s) },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    window: {
      IntersectionObserver: MockIntersectionObserver,
      getComputedStyle: () => ({ paddingLeft: '20', paddingRight: '20', paddingTop: '58', paddingBottom: '54' })
    },
    document: { activeElement: null },
    state: { serverBase: 'http://127.0.0.1:18429', serverOnline: true },
    bookPrefs: { pageMode: 'scroll', pageCols: 'auto', contentWidth: 780, t2s: false, autoHideChrome: true },
    booksState: {
      marks: {},
      matureSessionProgress: new Map(),
      matureSessionBookmarks: new Map(),
      matureSessionEncodings: new Map(),
      matureSessionTxtTransforms: new Map(),
      matureSessionTtsPrefs: new Map()
    },
    bookReaderState: {
      open: true,
      book: null,
      chapters: [],
      totalChapters: 0,
      chapterIndex: 0,
      chunkIndex: 0,
      totalChunks: 1,
      encoding: 'auto',
      loadedChapters: [],
      preloadingNext: false,
      preloadingPrev: false,
      loadingChapter: false,
      reqSeq: 0,
      scrollFillSeq: 0,
      preloadToken: 0,
      prevPreloadToken: 0,
      lastScrollWheelAppendAt: 0,
      lastScrollWheelPrependAt: 0,
      scrollSyncRaf: 0,
      drawerOpen: false,
      drawerTab: 'toc',
      settingsOpen: false,
      pageIndex: 0,
      totalPages: 1,
      pageStepPx: 0,
      pageViewportW: 0,
      dirtyProgress: false,
      saveTimer: null,
      scrollSaveTimer: null,
      scrollObserver: null,
      ttsActive: false,
      lightboxOpen: false,
      chromeHidden: false,
      chromeHoveringBar: false,
      chromeRevealSource: '',
      chromeHideTimer: null,
      lastScrollTop: 0,
      scrollDownAccum: 0,
      suppressScrollAutoHideUntil: 0,
      pendingSearchHighlight: '',
      pendingSearchParaIndex: -1
    },
    $bkRdOverlay: overlayEl,
    $bkRdTopbar: { offsetHeight: 49, contains: () => false },
    $bkRdBottombar: { offsetHeight: 43, contains: () => false },
    $bkRdStage: stageEl,
    $bkRdScrollStage: scrollStageEl,
    $bkRdScrollPaper: scrollPaperEl,
    $bkRdPagedStage: { hidden: true, clientWidth: 900, clientHeight: 800 },
    $bkRdPagedViewport: { style: {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    $bkRdPagedTrack: { innerHTML: '', style: {}, scrollWidth: 900, querySelectorAll: () => [], appendChild() {} },
    $bkRdChapterName: chapterNameEl,
    $bkRdPrevChBtn: prevChBtnEl,
    $bkRdNextChBtn: nextChBtnEl,
    $bkRdProgressSlider: progressSliderEl,
    $bkRdBottomStatus: bottomStatusEl,
    $bkRdDrawerBody: { querySelectorAll: () => [] },
    localStorage: {
      getItem: (k) => (localLs.has(k) ? localLs.get(k) : null),
      setItem: (k, v) => { localLs.set(k, String(v)); }
    },
    convertTradToSimp: (s) => s,
    getSeriesSiblingBooks: () => [],
    getBookMark: (bk) => sandbox.booksState.marks[bk.workKey] || { lastPosition: null, bookmarks: [] },
    clearReaderTtsSleepTimer: () => {},
    stopReaderTts: () => {},
    showToast: () => {},
    apiHeaders: () => ({ 'Content-Type': 'application/json' }),
    esc: (s) => String(s || ''),
    buildChapterSectionElement: (chData) => {
      const h = chapterHeightByBookAndIdx(sandbox.bookReaderState.book?.id, chData.chapterIndex);
      const sec = {
        className: 'bk-chapter-section',
        dataset: { bkChIdx: String(chData.chapterIndex), bkChunkIdx: String(chData.chunkIndex || 0) },
        _height: h,
        get offsetHeight() { return h; },
        get offsetTop() {
          let y = 71;
          for (const child of paperChildren) {
            if (child === sec) return y;
            y += (child._height || 100) + 44;
          }
          return y;
        },
        getBoundingClientRect() {
          let y = 71 - scrollStageEl.scrollTop;
          for (const child of paperChildren) {
            if (child === sec) {
              return { top: y, bottom: y + h, height: h, left: 0, width: 780 };
            }
            y += (child._height || 100) + 44;
          }
          return { top: y, bottom: y + h, height: h, left: 0, width: 780 };
        }
      };
      return sec;
    },
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === '/api/books/mark') {
        const body = JSON.parse(init.body || '{}');
        markApiCalls.push(body);
        return { ok: true, json: async () => ({ ok: true, mark: body }) };
      }
      if (u.pathname === '/api/books/chapter') {
        const id = u.searchParams.get('id');
        const ch = Number(u.searchParams.get('chapter'));
        const chunk = Number(u.searchParams.get('chunk') || 0);
        fetchCalls.push({ id, ch, chunk });
        if (activeFetchDelay > 0) {
          await new Promise((resolve) => pendingDeferredResolvers.push(resolve));
        }
        const def = mockBookDefs[id];
        const c = def?.chapters?.[ch];
        if (!c) return { ok: false, json: async () => ({ ok: false, error: 'chapter not found' }) };
        const totalChunks = Number(c.totalChunks || 1);
        const effChunk = Math.max(0, Math.min(totalChunks - 1, chunk));
        return {
          ok: true,
          json: async () => ({
            ok: true,
            chapterIndex: ch,
            chunkIndex: effChunk,
            totalChunks,
            truncatedLargeChapter: totalChunks > 1,
            title: c.title,
            format: 'txt',
            paragraphs: c.paragraphs
          })
        };
      }
      return { ok: false, json: async () => ({ ok: false }) };
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    template.slice(chromeStart, chromeEnd) + '\n' +
    template.slice(progressStart, progressEnd) + '\n' +
    template.slice(scrollLogicStart, scrollLogicEnd) + '\n' +
    template.slice(scrollWheelStart, scrollWheelEnd) + '\n' +
    'this.__api = { showReaderChrome, hideReaderChrome, flushBookProgressSave, computeVisibleScrollChapterIndex, syncScrollCurrentChapter, renderLoadedChaptersToDom, getNextScrollChapterTarget, getPrevScrollChapterTarget, needsMoreScrollContent, preloadNextScrollChapter, prependPrevScrollChapter, gotoBookChapter, handleScrollStageWheel };',
    sandbox
  );
  const api = sandbox.__api;
  const onWheel = scrollListeners.get('wheel');
  const onScroll = scrollListeners.get('scroll');
  assert.equal(typeof onWheel, 'function', '必须为 $bkRdScrollStage 注册 wheel 监听器');
  assert.equal(typeof onScroll, 'function', '必须为 $bkRdScrollStage 注册 scroll 监听器');

  const waitScrollPreload = async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 0));
      if (!sandbox.bookReaderState.preloadingNext && !sandbox.bookReaderState.preloadingPrev) break;
    }
    await new Promise((r) => setTimeout(r, 0));
  };

  // 2a. 短章自动连续续填满屏（《穿越方式错误的宠物小精灵》第0章90px + 第1章220px + 第2章1800px）
  const shortBook = mockBookDefs['book-short-intro'];
  sandbox.bookReaderState.book = shortBook;
  sandbox.bookReaderState.chapters = shortBook.chapters;
  sandbox.bookReaderState.totalChapters = shortBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  fetchCalls.length = 0;

  await api.gotoBookChapter(0, { skipPrevSave: true });
  await waitScrollPreload();
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex),
    [0, 1, 2],
    '第0章(90px)与第1章(220px)均未撑满 800+600，应自动续填到第2章(1800px)后停止，绝不多拉第3章'
  );
  assert.deepEqual(Array.from(fetchCalls, (f) => f.ch), [0, 1, 2]);
  assert.equal(sandbox.bookReaderState.chapterIndex, 0, '自动补章后顶部当前章节绝不可误跳，必须保持第0章');
  assert.equal(chapterNameEl.textContent, '序 / 卷首简介');
  assert.equal(progressSliderEl.value, '0');
  assert.equal(overlayClassSet.has('bk-rd-chrome-hidden'), false, '开书自动续填期间顶底栏绝不误隐藏闪烁');

  // 2b. 下滑滚动后当前章精确随焦点切换（第0章 -> 第1章 -> 第2章）
  scrollStageEl.scrollTop = 0;
  api.syncScrollCurrentChapter();
  assert.equal(sandbox.bookReaderState.chapterIndex, 0);

  // 第0章高度90+44=134，滚120px后：sec0.top=-49, sec1.top=85 <= probeY(160), sec2.top=349 > probeY
  scrollStageEl.scrollTop = 120;
  api.syncScrollCurrentChapter();
  assert.equal(sandbox.bookReaderState.chapterIndex, 1, '下滑过第0章后顶部应顺滑切至第1章 内容简介');
  assert.equal(chapterNameEl.textContent, '内容简介：');

  // 再下滑使第2章到达阅读焦线（sec2.top = 71 + 134 + 264 - 360 = 109 <= 160）
  scrollStageEl.scrollTop = 360;
  api.syncScrollCurrentChapter();
  assert.equal(sandbox.bookReaderState.chapterIndex, 2, '继续下滑至第2章时顶部应精确切至第2章');
  assert.equal(chapterNameEl.textContent, '第1章 序什么的是没有必要的…');

  // 测试向下滚动触发自动隐栏后，触底继续预加载不会把顶底栏闪出来
  sandbox.bookReaderState.lastScrollTop = 100;
  sandbox.bookReaderState.scrollDownAccum = 0;
  fakeNowMs += 500;
  scrollStageEl.scrollTop = 200;
  onScroll();
  assert.equal(sandbox.bookReaderState.chromeHidden, true, '主动向下滚动应正常隐藏顶底栏');
  // 滚至接近底部触发第3章预加载，顶底栏必须保持隐藏状态不闪烁
  scrollStageEl.scrollTop = scrollStageEl.scrollHeight - scrollStageEl.clientHeight - 100;
  onScroll();
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [0, 1, 2, 3]);
  assert.equal(sandbox.bookReaderState.chromeHidden, true, '滚动触底追加下一章时顶底栏应保持隐栏状态零闪烁');

  // 2c. 连续15个空章安全熔断上限（单次自动续填最多补8章：0 + 1..8 = 9章）
  const emptyBook = mockBookDefs['book-15-empty'];
  sandbox.bookReaderState.book = emptyBook;
  sandbox.bookReaderState.chapters = emptyBook.chapters;
  sandbox.bookReaderState.totalChapters = emptyBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  api.showReaderChrome({ source: 'open' });
  fetchCalls.length = 0;

  await api.gotoBookChapter(0, { skipPrevSave: true });
  await waitScrollPreload();
  assert.equal(
    sandbox.bookReaderState.loadedChapters.length,
    9,
    '连续极短空章单次连续补章必须受 8 章熔断上限保护（首章 + 最多 8 章 = 9 章）'
  );
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex),
    [0, 1, 2, 3, 4, 5, 6, 7, 8]
  );
  assert.equal(sandbox.bookReaderState.chapterIndex, 0);

  // 2d. 卷轴模式滚轮触底兜底（含无滚动条短章：180ms 节流 + 排除抽屉/设置/灯箱 + 方向校验）
  // 当前9个空章总高度 71 + 9*(40+44) + 91 = 918，把视口调高到 1000 模拟完全无滚动条状态（st=0, ch=1000, sh=918）
  scrollStageClientH = 1000;
  scrollStageEl.scrollTop = 0;
  const mkWheelEv = (dy, closestSel = null, extra = {}) => ({
    deltaY: dy,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    target: { closest: (sel) => (closestSel && sel.includes(closestSel) ? {} : null) },
    ...extra
  });

  // 向上滚轮 / Ctrl+滚轮 / 抽屉内 / 设置内 / 灯箱打开 -> 均不追加
  onWheel(mkWheelEv(-120));
  onWheel(mkWheelEv(120, null, { ctrlKey: true }));
  onWheel(mkWheelEv(120, '#bkRdDrawer'));
  onWheel(mkWheelEv(120, '#bkRdSettingsPanel'));
  sandbox.bookReaderState.lightboxOpen = true;
  onWheel(mkWheelEv(120));
  sandbox.bookReaderState.lightboxOpen = false;
  await waitScrollPreload();
  assert.equal(sandbox.bookReaderState.loadedChapters.length, 9, '无效方向/缩放/浮层内滚轮不应触发追加');

  // 正常向下滚轮（无滚动条触底 st+ch >= sh-2）-> 触发追加下一批（受熔断控制从第9章续补完余下6章）
  fakeNowMs += 500;
  onWheel(mkWheelEv(120));
  await waitScrollPreload();
  assert.equal(sandbox.bookReaderState.loadedChapters.length, 15, '触底向下滚轮应主动拉取后续章节');

  // 测试滚轮节流防重入（构造剩余章节，连续两次 <180ms 滚轮仅触发一次）
  mockBookDefs['book-15-empty'].chapters.push(
    { chapterIndex: 15, title: '第16节', height: 2000, paragraphs: ['长章16'] },
    { chapterIndex: 16, title: '第17节', height: 2000, paragraphs: ['长章17'] }
  );
  sandbox.bookReaderState.totalChapters = 17;
  scrollStageEl.scrollTop = scrollStageEl.scrollHeight - scrollStageEl.clientHeight; // 触底
  fakeNowMs += 500;
  activeFetchDelay = 1;
  onWheel(mkWheelEv(120));
  // 正在请求第15章且在180ms内再拨滚轮，必须防重入
  onWheel(mkWheelEv(120));
  assert.equal(pendingDeferredResolvers.length, 1, '滚轮触底节流与防重入必须阻止并发重复请求');
  while (pendingDeferredResolvers.length) pendingDeferredResolvers.shift()();
  activeFetchDelay = 0;
  await waitScrollPreload();
  assert.equal(sandbox.bookReaderState.loadedChapters.at(-1).chapterIndex, 15);

  // 2e. 异步竞态令牌防护：续填途切章 / 切模式 -> 旧返回必须立即作废绝不污染当前章节列表
  scrollStageClientH = 800;
  const raceBook = mockBookDefs['book-short-intro'];
  sandbox.bookReaderState.book = raceBook;
  sandbox.bookReaderState.chapters = raceBook.chapters;
  sandbox.bookReaderState.totalChapters = raceBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  await api.gotoBookChapter(0, { skipPrevSave: true });
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [0, 1, 2]);

  // 手动触发第3章预加载并挂起，在途期间切章或切模式
  scrollStageEl.scrollTop = scrollStageEl.scrollHeight - scrollStageEl.clientHeight - 100;
  activeFetchDelay = 1;
  const stalePreloadPromise = api.preloadNextScrollChapter();
  assert.equal(sandbox.bookReaderState.preloadingNext, true);
  assert.equal(pendingDeferredResolvers.length, 1);

  // 模拟在途时切到第3章（递增 reqSeq 与 scrollFillSeq 并清空重置 loadedChapters）
  const staleResolve = pendingDeferredResolvers.shift();
  activeFetchDelay = 0;
  const jumpPromise = api.gotoBookChapter(3, { skipPrevSave: true });
  await jumpPromise;
  await waitScrollPreload();
  // 释放旧的第3章旧预加载请求，验证旧 finally 不会破坏状态，且不把旧数据拼入
  staleResolve();
  await stalePreloadPromise;
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex),
    [3],
    '切章后旧在途续填返回必须被竞态令牌拦截丢弃'
  );
  assert.equal(sandbox.bookReaderState.preloadingNext, false);

  // 模拟切模式竞态：卷轴在途时切到 paged 再迅速切回 scroll
  sandbox.bookReaderState.loadedChapters = [{ chapterIndex: 0, chunkIndex: 0, totalChunks: 1, title: '序 / 卷首简介', format: 'txt', paragraphs: ['短'] }];
  sandbox.bookReaderState.chapterIndex = 0;
  activeFetchDelay = 1;
  api.renderLoadedChaptersToDom({ page: 0 });
  assert.equal(pendingDeferredResolvers.length, 1);
  const modeStaleResolve = pendingDeferredResolvers.shift();
  activeFetchDelay = 0;
  // 切到仿真翻页再立刻切回卷轴（通过 renderLoadedChaptersToDom 递增 scrollFillSeq）
  sandbox.bookPrefs.pageMode = 'paged';
  api.renderLoadedChaptersToDom({ page: 0 });
  sandbox.bookPrefs.pageMode = 'scroll';
  sandbox.bookReaderState.loadedChapters = [{ chapterIndex: 2, chunkIndex: 0, totalChunks: 1, title: '第1章', format: 'txt', paragraphs: ['长'] }];
  sandbox.bookReaderState.chapterIndex = 2;
  api.renderLoadedChaptersToDom({ page: 0 });
  await waitScrollPreload();
  // 释放切走前那次第1章请求，验证会被 scrollFillSeq 令牌拦截丢弃
  while (pendingDeferredResolvers.length) pendingDeferredResolvers.shift()();
  modeStaleResolve();
  await waitScrollPreload();
  assert.ok(
    !sandbox.bookReaderState.loadedChapters.some((c) => c.chapterIndex === 1),
    '切模式往返后，切走前发出的旧续填请求返回后绝不可误插回卷轴 DOM'
  );

  // 2f. 分级私密文学无痕红线：自动续填与滚动同步绝不调 /api/books/mark，也不写 localStorage
  markApiCalls.length = 0;
  const lsBeforeMature = localLs.size;
  const matureBook = mockBookDefs['book-mature-short'];
  sandbox.bookReaderState.book = matureBook;
  sandbox.bookReaderState.chapters = matureBook.chapters;
  sandbox.bookReaderState.totalChapters = matureBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  await api.gotoBookChapter(0, { skipPrevSave: true });
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [0, 1]);
  assert.equal(sandbox.bookReaderState.chapterIndex, 0);
  // 模拟下滑到第1章并刷盘保存
  scrollStageEl.scrollTop = 140;
  api.syncScrollCurrentChapter();
  await api.flushBookProgressSave(false);
  assert.equal(sandbox.bookReaderState.chapterIndex, 1);
  assert.equal(markApiCalls.length, 0, '分级私密文学滚动切章绝不可调用 /api/books/mark');
  assert.equal(localLs.size, lsBeforeMature, '分级私密文学绝不可写入 localStorage');
  assert.equal(sandbox.booksState.matureSessionProgress.get(matureBook.id)?.chapterIndex, 1, '分级文学仅在纯内存保留当次阅读进度');

  // 2g. 向上触顶无缝前置上一章（短章回看、长章零跳屏锚点保位 + 滑入上一章尾部、防刚打开即误预加载）
  scrollStageClientH = 800;
  sandbox.bookReaderState.book = shortBook;
  sandbox.bookReaderState.chapters = shortBook.chapters;
  sandbox.bookReaderState.totalChapters = shortBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  fetchCalls.length = 0;
  api.showReaderChrome({ source: 'open' });

  // 直接从第 2 项（chapterIndex = 1 「内容简介：」）打开：只应向后续填 [1, 2]，绝不自动往前预加载第 0 章
  await api.gotoBookChapter(1, { skipPrevSave: true });
  await waitScrollPreload();
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex),
    [1, 2],
    '从第 2 章打开时仅应向后续填满屏，绝不可擅自自动往前预加载第 1 章'
  );
  assert.equal(sandbox.bookReaderState.chapterIndex, 1);
  assert.equal(chapterNameEl.textContent, '内容简介：');
  assert.equal(scrollStageEl.scrollTop, 0);

  // 未触顶（scrollTop > 2）、Ctrl+滚轮、抽屉/设置/灯箱内向上滚轮均不得触发前置
  scrollStageEl.scrollTop = 10;
  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  scrollStageEl.scrollTop = 0;
  onWheel(mkWheelEv(-120, null, { ctrlKey: true }));
  onWheel(mkWheelEv(-120, '#bkRdDrawer'));
  onWheel(mkWheelEv(-120, '#bkRdSettingsPanel'));
  sandbox.bookReaderState.lightboxOpen = true;
  onWheel(mkWheelEv(-120));
  sandbox.bookReaderState.lightboxOpen = false;
  await waitScrollPreload();
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex),
    [1, 2],
    '未触顶或缩放/浮层内向上滚轮绝不得触发前置'
  );

  // 触顶状态下正常向上滚轮 -> 无缝前置第 0 章（90px + 44px = 134px < 180px peekBack -> scrollTop=0）
  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex),
    [0, 1, 2],
    '触顶向上滚轮应在前部插入上一章并保持升序'
  );
  assert.deepEqual(
    paperChildren.map((el) => Number(el.dataset.bkChIdx)),
    [0, 1, 2],
    'DOM 章节节点顺序必须与 loadedChapters 保持严格一致'
  );
  assert.equal(scrollStageEl.scrollTop, 0);
  assert.equal(sandbox.bookReaderState.chapterIndex, 0, '短上一章完整展示在顶部时标题应同步切回第 0 章');
  assert.equal(chapterNameEl.textContent, '序 / 卷首简介');
  assert.equal(progressSliderEl.value, '0');

  // 已到全书第 0 章顶部继续向上滚轮 -> 不发无效请求
  const callsAtHead = fetchCalls.length;
  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  assert.equal(fetchCalls.length, callsAtHead, '已达全书第 0 章时向上滚轮不应发出额外网络请求');

  // 长章向上前置：零跳屏锚点保位 + 滑入上一章尾部 + 隐栏状态零闪烁 + renderLoadedChaptersToDom 保位
  await api.gotoBookChapter(3, { skipPrevSave: true });
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [3]);
  // 模拟用户先开启自动隐栏进入隐栏态并停留在第 3 章顶部
  api.hideReaderChrome();
  assert.equal(sandbox.bookReaderState.chromeHidden, true);
  scrollStageEl.scrollTop = 0;
  const sec3BeforeTop = paperChildren[0].getBoundingClientRect().top;
  assert.equal(sec3BeforeTop, 71);

  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  // 第 2 章高 1800+44=1844px，peekBack = min(180, floor(800*0.25)) = 180 -> targetTop = 1844 - 180 = 1664
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [2, 3]);
  assert.equal(scrollStageEl.scrollTop, 1664, '长章向上前置后必须精确锚定 deltaH - peekBack 以丝滑露入上一章尾部');
  assert.equal(sandbox.bookReaderState.lastScrollTop, 1664);
  const sec3After = scrollPaperEl.querySelector('.bk-chapter-section[data-bk-ch-idx="3"]');
  assert.equal(sec3After.getBoundingClientRect().top, 71 + 180, '原第 3 章首行应稳稳下移恰好 peekBack(180px)，零跳屏瞬移');
  assert.equal(sandbox.bookReaderState.chapterIndex, 2, '滑入第 2 章尾部后顶部标题应同步切回第 2 章');
  assert.equal(chapterNameEl.textContent, '第1章 序什么的是没有必要的…');
  assert.equal(sandbox.bookReaderState.chromeHidden, true, '向上前置章节时顶底栏状态应保持稳定零闪烁');

  // 触发 scroll 事件后，由于 lastScrollTop 与 suppressScrollAutoHideUntil 保护，也不会在刚锚定完误隐栏或倒跳
  api.showReaderChrome({ source: 'tap' });
  onScroll();
  assert.equal(sandbox.bookReaderState.chromeHidden, false, '前置刚完成后的 scroll 回调绝不可误触发向下自动隐栏');

  // 验证 exactAnchor: true 时原本正读的段落位置完全纹丝不动（beforeTop + deltaH）
  scrollStageEl.scrollTop = 0;
  await api.prependPrevScrollChapter({ exactAnchor: true });
  // 第 1 章 220+44=264px -> scrollTop === 264，原第 2 章仍在 top=71
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [1, 2, 3]);
  assert.equal(scrollStageEl.scrollTop, 264);
  assert.equal(scrollPaperEl.querySelector('.bk-chapter-section[data-bk-ch-idx="2"]').getBoundingClientRect().top, 71);

  // 验证已前置多章时，停在非首章执行繁简刷新/重渲染不会弹回最前面已前置章节
  sandbox.bookReaderState.chapterIndex = 3;
  api.renderLoadedChaptersToDom({ scrollRatio: 0 });
  assert.equal(scrollStageEl.scrollTop, 264 + 1844, '前置多章后重绘第 3 章必须保位在第 3 章开头而非弹回第 1 章');

  // 2h. 260ms 节流防连拉、并发防重入、异步竞态令牌、巨章分片前置与分级无痕隔离
  await api.gotoBookChapter(3, { skipPrevSave: true });
  await waitScrollPreload();
  scrollStageEl.scrollTop = 0;
  fakeNowMs += 500;
  activeFetchDelay = 1;
  onWheel(mkWheelEv(-120));
  // 在途期间立刻连拨多次向上滚轮 -> 只能发出 1 次请求
  onWheel(mkWheelEv(-120));
  onWheel(mkWheelEv(-120));
  assert.equal(pendingDeferredResolvers.length, 1, '向上前置防重入必须阻止并发重复拉取');
  while (pendingDeferredResolvers.length) pendingDeferredResolvers.shift()();
  activeFetchDelay = 0;
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [2, 3]);

  // 上一章拉取完成后在 260ms 冷却期内回到顶部再次向上拨滚轮 -> 节流阻止连续疯狂连拉
  scrollStageEl.scrollTop = 0;
  fakeNowMs += 100; // < 260ms
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [2, 3], '260ms 冷却期内不应连续连拉更前一章');

  // 超过 260ms 冷却期后再次向上拨滚轮 -> 正常前置再前一章
  fakeNowMs += 200; // 累计 300ms >= 260ms
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [1, 2, 3]);

  // 向上前置异步竞态防护：在途切章 / 切模式 -> 旧返回立即作废
  await api.gotoBookChapter(1, { skipPrevSave: true });
  await waitScrollPreload();
  scrollStageEl.scrollTop = 0;
  activeFetchDelay = 1;
  const stalePrependPromise = api.prependPrevScrollChapter();
  assert.equal(sandbox.bookReaderState.preloadingPrev, true);
  assert.equal(pendingDeferredResolvers.length, 1);
  const stalePrependResolve = pendingDeferredResolvers.shift();
  activeFetchDelay = 0;

  await api.gotoBookChapter(2, { skipPrevSave: true });
  await waitScrollPreload();
  stalePrependResolve();
  await stalePrependPromise;
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [2], '切章后旧向上前置返回(第0章)必须被作废');
  assert.equal(sandbox.bookReaderState.preloadingPrev, false);

  // 切模式往返竞态：在途向上前置第 1 章期间切 paged 再切回 scroll -> 旧返回绝不可插入
  scrollStageEl.scrollTop = 0;
  activeFetchDelay = 1;
  const modePrependPromise = api.prependPrevScrollChapter();
  assert.equal(pendingDeferredResolvers.length, 1);
  const modePrependResolve = pendingDeferredResolvers.shift();
  activeFetchDelay = 0;
  sandbox.bookPrefs.pageMode = 'paged';
  api.renderLoadedChaptersToDom({ page: 0 });
  sandbox.bookPrefs.pageMode = 'scroll';
  sandbox.bookReaderState.loadedChapters = [
    { chapterIndex: 2, chunkIndex: 0, totalChunks: 1, title: '第1章 序什么的是没有必要的…', format: 'txt', paragraphs: ['长'] }
  ];
  sandbox.bookReaderState.chapterIndex = 2;
  api.renderLoadedChaptersToDom({ page: 0 });
  await waitScrollPreload();
  modePrependResolve();
  await modePrependPromise;
  assert.ok(
    !sandbox.bookReaderState.loadedChapters.some((c) => c.chapterIndex === 1),
    '切模式往返后，切走前发出的旧向上前置请求返回后绝不可误插回卷轴 DOM'
  );

  // 巨章分片向上前置：从第 1 章顶部向上前置第 0 章（totalChunks=3）时，先衔接 chunk 2，再依次往前衔接 chunk 1 -> 0
  const chunkedBook = mockBookDefs['book-chunked-prev'];
  sandbox.bookReaderState.book = chunkedBook;
  sandbox.bookReaderState.chapters = chunkedBook.chapters;
  sandbox.bookReaderState.totalChapters = chunkedBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  await api.gotoBookChapter(1, { skipPrevSave: true });
  await waitScrollPreload();
  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => `${c.chapterIndex}:${c.chunkIndex}`),
    ['0:2', '1:0'],
    '巨章上一章应先衔接其最后一个分片'
  );
  scrollStageEl.scrollTop = 0;
  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  assert.deepEqual(
    Array.from(sandbox.bookReaderState.loadedChapters, (c) => `${c.chapterIndex}:${c.chunkIndex}`),
    ['0:1', '0:2', '1:0']
  );

  // 分级私密文学向上前置无痕红线：绝不调 /api/books/mark，绝不写 localStorage
  markApiCalls.length = 0;
  const lsBeforeMatureUp = localLs.size;
  sandbox.bookReaderState.book = matureBook;
  sandbox.bookReaderState.chapters = matureBook.chapters;
  sandbox.bookReaderState.totalChapters = matureBook.chapters.length;
  scrollStageEl.scrollTop = 0;
  await api.gotoBookChapter(1, { skipPrevSave: true });
  await waitScrollPreload();
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [1]);
  fakeNowMs += 500;
  onWheel(mkWheelEv(-120));
  await waitScrollPreload();
  await api.flushBookProgressSave(false);
  assert.deepEqual(Array.from(sandbox.bookReaderState.loadedChapters, (c) => c.chapterIndex), [0, 1]);
  assert.equal(sandbox.bookReaderState.chapterIndex, 0);
  assert.equal(markApiCalls.length, 0, '分级私密文学向上前置回看绝不可调用 /api/books/mark');
  assert.equal(localLs.size, lsBeforeMatureUp, '分级私密文学向上前置回看绝不可写入 localStorage');
  assert.equal(sandbox.booksState.matureSessionProgress.get(matureBook.id)?.chapterIndex, 0);
});

// ============================================================================
// V3.0.2 Wave 1 W3 专项回归测试：NEW-03 / NEW-04 / NEW-05 / NEW-14 / NEW-15 /
// EPUB 2.0 parseNcxNavMap / B09 轻原子发布（NEW-09/28/43）& B10 契约（NEW-29/30）
// ============================================================================

test('NEW-03: manualLocked 绝不写入 scrapedAfterReset，锁定官封不被旧重置反杀且严格满足交换律', () => {
  withMetadataHomes(([left, right], [a, b]) => {
    const key = 'book::a01-official-cover';

    // 场景 1：节点 A 先重置，节点 B 晚写锁定官封（即便携带 scrapedFrom），绝不写 scrapedAfterReset 且不被旧重置反杀
    const snapB = readBookMetadataStore(right);
    writeBookMetadataEntry(left, key, {}, { reset: true });
    const resetAt = JSON.parse(fs.readFileSync(a, 'utf8')).entries[key].updatedAtMs;
    const savedB = writeBookMetadataEntry(right, key, {
      title: '官方精校版',
      manualLocked: true,
      coverHash: 'abcdef1234567890',
      coverExt: '.jpg'
    }, { scrapedFrom: snapB });
    assert.equal(savedB.manualLocked, true);
    assert.equal(savedB.scrapedAfterReset, undefined, 'manualLocked: true 绝不可写入 scrapedAfterReset');
    // 人工确保 B 时间戳晚于 A 重置
    const rawB = JSON.parse(fs.readFileSync(b, 'utf8'));
    rawB.updatedAtMs = rawB.entries[key].updatedAtMs = resetAt + 50;
    fs.writeFileSync(b, JSON.stringify(rawB, null, 2));

    // 正反两个同步方向必须均保留更晚的锁定官封
    for (const [dirFirst, dirSecond] of [[a, b], [b, a]]) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'new03-dir-'));
      try {
        const fa = path.join(tmp, 'a.json');
        const fb = path.join(tmp, 'b.json');
        fs.copyFileSync(a, fa);
        fs.copyFileSync(b, fb);
        syncBookMetadataBidirectional(dirFirst === a ? fa : fb, dirSecond === b ? fb : fa);
        assert.equal(JSON.parse(fs.readFileSync(fa, 'utf8')).entries[key].title, '官方精校版');
        assert.equal(JSON.parse(fs.readFileSync(fb, 'utf8')).entries[key].title, '官方精校版');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    // 场景 2：双端离线均写锁定官封或含历史遗留 scrapedAfterReset，chooseMetadataEntry 与双向同步严格满足交换律
    const eEarlier = { title: 'A端较早官封', manualLocked: true, scrapedAfterReset: 0, updatedAtMs: 1000 };
    const eLater = { title: 'B端较晚官封', manualLocked: true, scrapedAfterReset: 0, updatedAtMs: 1050 };
    assert.equal(chooseMetadataEntry(eEarlier, eLater).title, 'B端较晚官封');
    assert.equal(chooseMetadataEntry(eLater, eEarlier).title, 'B端较晚官封');

    const eTieA = { title: '同毫秒甲', scrapedAfterReset: 0, updatedAtMs: 2000 };
    const eTieB = { title: '同毫秒乙', scrapedAfterReset: 0, updatedAtMs: 2000 };
    assert.deepEqual(chooseMetadataEntry(eTieA, eTieB), chooseMetadataEntry(eTieB, eTieA));

    const eManualTie = { title: '同毫秒手改', manualLocked: true, updatedAtMs: 3000 };
    const eScrapedTie = { title: '同毫秒刮削', scrapedAfterReset: 3000, updatedAtMs: 3000 };
    assert.equal(chooseMetadataEntry(eManualTie, eScrapedTie).title, '同毫秒手改');
    assert.equal(chooseMetadataEntry(eScrapedTie, eManualTie).title, '同毫秒手改');
  });
});

test('NEW-04: upsertUserMark 标量与位置新旧值 diff 门控防空推时钟，绝不反覆盖对端新标注', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'new04-db-diff-'));
  const dbPathA = path.join(dir, 'a.db');
  const dbPathB = path.join(dir, 'b.db');
  try {
    const key = 'book::diff-guard-story';
    const dbA = openLibraryDb(dbPathA);
    const dbB = openLibraryDb(dbPathB);
    try {
      // 1. 建立初始同步基线
      dbA.upsertUserMark(key, {
        categoryId: 'literature_book',
        titleSnapshot: '测试小说',
        status: 'watching',
        starred: false,
        rating: 3,
        note: '旧笔记',
        lastPosition: { chapterIndex: 2, encoding: 'utf-8', tags: ['初始'] },
        updatedAtMs: 1000
      });
      await dbA.syncBidirectional(dbPathB, { writeBack: true });
      dbB.setMeta('pending_sync', '0');

      // 2. A 端在 t=2000 更新全部标量
      dbA.upsertUserMark(key, {
        status: 'completed',
        starred: true,
        rating: 5,
        note: 'A端最新笔记',
        updatedAtMs: 2000
      });

      // 3. B 端在更晚时间 t=3000 重发完全相同的旧标量与语义等价的 lastPosition（键顺序故意打乱）
      const clockBeforeB = dbB.getMeta('fields:' + key);
      const rowBeforeB = dbB.getUserMark(key);
      dbB.upsertUserMark(key, {
        categoryId: 'literature_book',
        status: 'watching',
        starred: false,
        rating: 3,
        note: '旧笔记',
        lastPosition: { tags: ['初始'], encoding: 'utf-8', chapterIndex: 2 },
        updatedAtMs: 3000
      });
      assert.equal(dbB.getMeta('fields:' + key), clockBeforeB, '未变更字段绝不可推进任何字段时钟');
      assert.equal(dbB.getUserMark(key).updatedAtMs, rowBeforeB.updatedAtMs, '无实质变更时绝不可推进 updated_at_ms');
      assert.equal(dbB.getMeta('pending_sync'), '0', '无实质变更时绝不可置脏 pending_sync');

      // 4. 双向同步后，A 端新标注必须 100% 保留零覆写
      await dbB.syncBidirectional(dbPathA, { writeBack: true });
      for (const db of [dbA, dbB]) {
        const m = db.getUserMark(key);
        assert.equal(m.status, 'completed');
        assert.equal(m.starred, true);
        assert.equal(m.rating, 5);
        assert.equal(m.note, 'A端最新笔记');
      }

      // 5. 新建空记录上同时附带默认标量与 1 个新评分，仅推 rating 时钟，同步时不反覆盖对端已有笔记/收藏/状态
      const keyNew = 'work:movie::fresh-merge';
      dbA.upsertUserMark(keyNew, {
        status: 'watching',
        starred: true,
        note: 'A端影评',
        updatedAtMs: 4000
      });
      dbB.upsertUserMark(keyNew, {
        status: 'unwatched',
        starred: false,
        rating: 4,
        note: '',
        updatedAtMs: 5000
      });
      const clockNewB = JSON.parse(dbB.getMeta('fields:' + keyNew));
      assert.equal(clockNewB.rating, 5000);
      assert.equal(clockNewB.note, undefined);
      assert.equal(clockNewB.starred, undefined);
      assert.equal(clockNewB.status, undefined);

      await dbA.syncBidirectional(dbPathB, { writeBack: true });
      for (const db of [dbA, dbB]) {
        const m = db.getUserMark(keyNew);
        assert.equal(m.status, 'watching');
        assert.equal(m.starred, true);
        assert.equal(m.note, 'A端影评');
        assert.equal(m.rating, 4);
      }

      // 6. clearUserMark 墓碑仍须正常传播清空对端
      dbB.clearUserMark(keyNew, 6000);
      await dbA.syncBidirectional(dbPathB, { writeBack: true });
      assert.equal(dbA.getUserMark(keyNew).note, '');
      assert.equal(dbA.getUserMark(keyNew).rating, null);
      assert.equal(dbA.getUserMark(keyNew).starred, false);
      assert.equal(dbA.getUserMark(keyNew).status, 'unwatched');
    } finally {
      dbA.close();
      dbB.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('NEW-05: 真实 NTFS Junction（mklink /J）目录下书籍元数据读写、同步与备份恢复完全正常', { skip: process.platform !== 'win32' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'new05-junction-'));
  const realPortal = path.join(base, 'real-portal');
  const junctionPortal = path.join(base, 'junction-portal');
  const peerPortal = path.join(base, 'peer-portal');
  fs.mkdirSync(path.join(realPortal, 'data'), { recursive: true });
  fs.mkdirSync(path.join(peerPortal, 'data'), { recursive: true });
  try {
    execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', junctionPortal, realPortal], { windowsHide: true, stdio: 'pipe' });
    const key = 'book::junction-book';

    // 通过 Junction 路径写入与读取
    const saved = writeBookMetadataEntry(junctionPortal, key, { title: '联接目录测试书', manualLocked: true });
    assert.equal(saved.title, '联接目录测试书');
    assert.equal(readBookMetadataStore(junctionPortal).entries[key].title, '联接目录测试书');

    // 通过 Junction 路径双向同步
    const jFile = resolveBookMetaStoragePaths(junctionPortal).metadataFile;
    const pFile = resolveBookMetaStoragePaths(peerPortal).metadataFile;
    const syncRes = syncBookMetadataBidirectional(jFile, pFile);
    assert.equal(syncRes.merged, 1);
    assert.equal(readBookMetadataStore(peerPortal).entries[key].title, '联接目录测试书');

    // 同一物理目录同时传原路径与 Junction 路径也不自锁
    const rFile = resolveBookMetaStoragePaths(realPortal).metadataFile;
    const selfSync = syncBookMetadataBidirectional(jFile, rFile);
    assert.equal(selfSync.wroteA, false);
    assert.equal(selfSync.wroteB, false);

    // 损坏后通过 Junction 路径执行恢复备份同样正常
    writeBookMetadataEntry(junctionPortal, 'book::junction-second', { title: '第二本' });
    fs.writeFileSync(jFile, '{"entries":');
    const rec = recoverBookMetadata(junctionPortal, null, { restore: true });
    assert.equal(rec.restored, true);
    assert.equal(readBookMetadataStore(junctionPortal).entries[key].title, '联接目录测试书');

    // 安全底线保留：目标文件本身若被目录占坑仍必须抛出 BOOK_METADATA_IO
    const dirTargetPortal = path.join(base, 'dir-as-file');
    fs.mkdirSync(resolveBookMetaStoragePaths(dirTargetPortal).metadataFile, { recursive: true });
    assert.throws(
      () => writeBookMetadataEntry(dirTargetPortal, key, { title: '禁止' }),
      { code: 'BOOK_METADATA_IO' }
    );
  } finally {
    try { fs.unlinkSync(junctionPortal); } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('NEW-14 & NEW-15: 宽容规范化 null/浮点/deleted:false、首次建库先主后 bak、BOM 配置与 structuredClone 写回', () => {
  withMetadataHomes(([left], [a]) => {
    // 1. NEW-14a: 历史/手改含 null 字段、deleted:false、浮点 updatedAtMs 可正常读取并规范化
    const legacyJson = {
      schemaVersion: '1.0.0',
      updatedAtMs: 1700000000123.6,
      entries: {
        'book::legacy-null': {
          title: '历史书',
          author: null,
          description: null,
          coverHash: null,
          coverExt: null,
          coverSource: null,
          coverUrl: null,
          sourceSiteUrl: null,
          genres: null,
          manualLocked: null,
          deleted: false,
          scrapedAfterReset: null,
          updatedAtMs: 1700000000123.4
        }
      }
    };
    fs.writeFileSync(a, JSON.stringify(legacyJson, null, 2), 'utf8');
    const store = readBookMetadataStore(left);
    assert.equal(store.updatedAtMs, 1700000000124);
    assert.equal(store.entries['book::legacy-null'].title, '历史书');
    assert.equal(store.entries['book::legacy-null'].updatedAtMs, 1700000000123);
    assert.equal('author' in store.entries['book::legacy-null'], false);
    assert.equal('deleted' in store.entries['book::legacy-null'], false);

    // 2. NEW-15: structuredClone(store) 后调 writeBookMetadataStore 与 scrapedFrom 均成功不误抛 CONFLICT
    const cloned = structuredClone(store);
    cloned.entries['book::cloned-write'] = { title: '克隆整库写回', manualLocked: true };
    const writtenStore = writeBookMetadataStore(left, cloned);
    assert.equal(writtenStore.entries['book::cloned-write'].title, '克隆整库写回');

    // 显式 expectedRevision 支持
    const freshSnap = readBookMetadataStore(left);
    const customObj = { entries: { ...freshSnap.entries, 'book::explicit-rev': { title: '显式版本写回' } } };
    const writtenExplicit = writeBookMetadataStore(left, customObj, null, { expectedRevision: freshSnap.revision });
    assert.equal(writtenExplicit.entries['book::explicit-rev'].title, '显式版本写回');

    // 过期克隆快照仍精确拦截 CONFLICT
    assert.throws(() => writeBookMetadataStore(left, cloned), { code: 'BOOK_METADATA_CONFLICT' });
    assert.throws(
      () => writeBookMetadataEntry(left, 'book::explicit-rev', { title: '冲突' }, { expectedRevision: cloned.revision }),
      { code: 'BOOK_METADATA_CONFLICT' }
    );

    // structuredClone(store) 作为 scrapedFrom 传入 writeBookMetadataEntry 正常生效
    const clonedForScrape = structuredClone(readBookMetadataStore(left));
    const scraped = writeBookMetadataEntry(left, 'book::cloned-scrape', { description: '克隆快照补全成功' }, { scrapedFrom: clonedForScrape });
    assert.ok(scraped && scraped.description === '克隆快照补全成功');
  });

  // 3. NEW-14b: 首次建库先写主文件再建 .bak，主文件写失败绝不残留孤立 .bak 造成永久 BOOK_METADATA_MISSING
  withMetadataHomes(([left], [a]) => {
    const origRename = fs.renameSync;
    let failedOnce = false;
    fs.renameSync = function(from, to) {
      if (!failedOnce && path.resolve(to).toLowerCase() === path.resolve(a).toLowerCase()) {
        failedOnce = true;
        throw Object.assign(new Error('simulated enospc on primary metadata'), { code: 'ENOSPC' });
      }
      return origRename.call(this, from, to);
    };
    try {
      assert.throws(() => writeBookMetadataEntry(left, 'book::first-fail', { title: '失败首次' }), { code: 'BOOK_METADATA_IO' });
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(failedOnce, true);
    assert.equal(fs.existsSync(a), false, '主文件未落盘');
    assert.equal(fs.existsSync(a + '.bak'), false, '首次建库主文件失败时严禁留下孤立 .bak');
    // 随后正常重试建库不再报 BOOK_METADATA_MISSING
    assert.deepEqual(readBookMetadataStore(left).entries, {});
    const ok = writeBookMetadataEntry(left, 'book::first-retry', { title: '重试成功' });
    assert.equal(ok.title, '重试成功');
    assert.equal(fs.existsSync(a), true);
    assert.equal(fs.existsSync(a + '.bak'), true);
  });

  // 4. NEW-14c: scrape-book-meta.mjs 读带 UTF-8 BOM 的 config.json 正常通过（不报 SyntaxError）
  withMetadataHomes(([left]) => {
    const run = copyMetadataCli(left);
    const bomCfg = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"libraryTitle":"BOM测试馆"}', 'utf8')]);
    fs.writeFileSync(path.join(left, 'config.json'), bomCfg);
    writeBookMetadataEntry(left, 'book::bom-ok', { title: 'BOM配置可读' });
    const out = run('scripts/scrape-book-meta.mjs', '--check-backup');
    assert.match(out, /备份校验通过/);
  });
});

test('EPUB 2.0 parseNcxNavMap 嵌套 navPoint 目录与纯 EPUB 2.0 端到端解析回归（不再退化为文件名）', async () => {
  // 1. 直接单元测试 parseNcxNavMap（含 3 层嵌套 navPoint、XML 实体、#fragment 与 ncx: 命名空间前缀）
  const ncxXml = `<?xml version="1.0" encoding="utf-8"?>
<ncx:ncx xmlns:ncx="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <ncx:navMap>
    <ncx:navPoint id="np-1" playOrder="1">
      <ncx:navLabel><ncx:text>第一卷 &amp; 启程</ncx:text></ncx:navLabel>
      <ncx:content src="Text/vol1.xhtml"/>
      <ncx:navPoint id="np-2" playOrder="2">
        <ncx:navLabel><ncx:text>第一章 初入星海</ncx:text></ncx:navLabel>
        <ncx:content src="Text/ch01.xhtml#sec-1"/>
        <ncx:navPoint id="np-3" playOrder="3">
          <ncx:navLabel><ncx:text>第一节 晨雾</ncx:text></ncx:navLabel>
          <ncx:content src="Text/ch01.xhtml#sec-1-1"/>
        </ncx:navPoint>
      </ncx:navPoint>
      <ncx:navPoint id="np-4" playOrder="4">
        <ncx:navLabel><ncx:text>第二章 命运回响</ncx:text></ncx:navLabel>
        <ncx:content src="Text/ch02.xhtml"/>
      </ncx:navPoint>
    </ncx:navPoint>
  </ncx:navMap>
</ncx:ncx>`;
  const parsedNcx = parseNcxNavMap(ncxXml, 'OEBPS/toc.ncx');
  assert.deepEqual(
    parsedNcx.map((x) => ({ title: x.title, level: x.level, entry: x.resolved?.entryPath, fragment: x.resolved?.fragment })),
    [
      { title: '第一卷 & 启程', level: 1, entry: 'OEBPS/Text/vol1.xhtml', fragment: '' },
      { title: '第一章 初入星海', level: 2, entry: 'OEBPS/Text/ch01.xhtml', fragment: 'sec-1' },
      { title: '第一节 晨雾', level: 3, entry: 'OEBPS/Text/ch01.xhtml', fragment: 'sec-1-1' },
      { title: '第二章 命运回响', level: 2, entry: 'OEBPS/Text/ch02.xhtml', fragment: '' }
    ]
  );

  // 2. 端到端构造纯 EPUB 2.0 压缩包（仅 toc.ncx，无 nav.xhtml），验证 parseEpubPackage 解析出完整章节标题与嵌套层级
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epub2-ncx-'));
  try {
    const epub2Path = path.join(tmpDir, 'pure-epub2.epub');
    const epub2Buf = buildTestZip([
      { name: 'mimetype', data: 'application/epub+zip', compress: false },
      {
        name: 'META-INF/container.xml',
        data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        compress: true
      },
      {
        name: 'OEBPS/content.opf',
        data: `<?xml version="1.0" encoding="utf-8"?>
<package version="2.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>纯EPUB2测试集</dc:title>
    <dc:creator>古典作者</dc:creator>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="v1" href="Text/vol1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c1" href="Text/ch01.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="Text/ch02.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="v1"/>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>`,
        compress: true
      },
      { name: 'OEBPS/toc.ncx', data: ncxXml, compress: true },
      { name: 'OEBPS/Text/vol1.xhtml', data: '<html><body><h1>卷一</h1></body></html>', compress: true },
      { name: 'OEBPS/Text/ch01.xhtml', data: '<html><body><h2 id="sec-1">第一章</h2><p id="sec-1-1">正文</p></body></html>', compress: true },
      { name: 'OEBPS/Text/ch02.xhtml', data: '<html><body><h2>第二章</h2></body></html>', compress: true }
    ]);
    fs.writeFileSync(epub2Path, epub2Buf);
    clearZipCache();

    const pkg = await parseEpubPackage(epub2Path);
    assert.deepEqual(
      pkg.chapters.map((c) => ({ title: c.title, level: c.level })),
      [
        { title: '第一卷 & 启程', level: 1 },
        { title: '第一章 初入星海', level: 2 },
        { title: '第二章 命运回响', level: 2 }
      ],
      '纯 EPUB 2.0 章节标题必须来自 toc.ncx，绝不可退化为 vol1/ch01/ch02 文件名'
    );
    assert.equal(pkg.navTree.length, 4);
    assert.equal(pkg.navTree[2].title, '第一节 晨雾');
    assert.equal(pkg.navTree[2].level, 3);
    assert.equal(pkg.navTree[2].fragment, 'sec-1-1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B09 & B10: 轻量 3 步发布（10MB 仅 1 遍哈希、超预算零盘改、杀软 EPERM 不回滚、镜像解耦、相对路径与模板契约）', async () => {
  assert.equal(assertNoPendingPublication(), true);
  assert.equal(SUPPORTED_PORTAL_TEMPLATE_SCHEMA, 1);
  assert.equal(parsePortalTemplateSchema('<html><body>no tag</body></html>'), 0);
  assert.equal(parsePortalTemplateSchema('<!-- portal-template-schema: 1 --><html></html>'), 1);
  assert.equal(parsePortalTemplateSchema('<!-- portal-template-schema: 2 --><html></html>'), 2);
  assert.equal(parsePortalTemplateSchema('<!-- portal-template-schema: bad --><html></html>'), null);
  assert.equal(checkPortalTemplateCompatibility('<!-- portal-template-schema: 1 -->').compatible, true);
  assert.equal(checkPortalTemplateCompatibility('<!-- portal-template-schema: 2 -->').compatible, false);
  assert.equal(checkPortalTemplateCompatibility('<!-- portal-template-schema: 2 -->').reason, 'template-schema-newer');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-b09-b10-'));
  const home = path.join(tmp, 'home');
  const mirrorOk = path.join(tmp, 'ok-mirror.html');
  const mirrorBadExt = path.join(tmp, 'bad-mirror.txt');
  const obstacleFile = path.join(tmp, 'obstacle');
  const mirrorBlocked = path.join(obstacleFile, 'blocked-mirror.html');
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  fs.mkdirSync(path.join(home, 'template'), { recursive: true });
  fs.writeFileSync(obstacleFile, 'not-a-directory');

  const baseTpl = `<!-- portal-template-schema: 1 -->
<!doctype html><html><head><title>__PORTAL_TITLE__</title></head><body>
<script id="libraryIndexJson" type="application/json">__LIBRARY_INDEX_JSON__</script>
<script id="mangaIntrosJson" type="application/json">__MANGA_INTROS_JSON__</script>
<script id="mangaThumbsJson" type="application/json">__MANGA_THUMBS_JSON__</script>
<script id="portalMetaJson" type="application/json">__PORTAL_META_JSON__</script>
</body></html>`;
  const tplPath = path.join(home, 'template', 'portal.html');
  fs.writeFileSync(tplPath, baseTpl, 'utf8');

  const baseCfg = {
    libraryTitle: 'B09测试馆',
    drives: [],
    categories: [],
    thumbnails: { offlineMaxInlineTotalMB: 12 },
    offlineMirrorPaths: [mirrorOk]
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(baseCfg, null, 2), 'utf8');
  const dbPath = path.join(home, 'data', 'library.db');
  const putNote = (note) => {
    const db = openLibraryDb(dbPath);
    try { db.upsertUserMark('work:b09::demo', { note }); } finally { db.close(); }
  };
  putNote('v1');

  try {
    // 1. 相对路径调用 publish() 不再抛 ERR_INVALID_ARG_TYPE（NEW-43）
    const relRoot = path.relative(process.cwd(), home);
    const relRes = publishDetailed(relRoot, { mirror: true });
    assert.equal(relRes.published, true);
    assert.equal(relRes.coreOk, true);
    assert.equal(relRes.mirrorResults.length, 1);
    assert.equal(relRes.mirrorResults[0].ok, true);
    assert.equal(fs.existsSync(mirrorOk), true);
    // 幂等跳过
    assert.equal(publish(relRoot, { mirror: true }), false);

    // 核验 templateId 在 published.json 与 HTML meta 中均统一为 12 位（NEW-29）
    const receiptV1 = JSON.parse(fs.readFileSync(path.join(home, 'data', 'published.json'), 'utf8'));
    const htmlV1 = fs.readFileSync(path.join(home, '3.个人图书馆（纯离线备用版）.html'), 'utf8');
    const metaV1 = JSON.parse(htmlV1.match(/id="portalMetaJson" type="application\/json">([\s\S]+?)<\/script>/)[1]);
    assert.equal(receiptV1.templateId.length, 12);
    assert.equal(metaV1.templateId, receiptV1.templateId);
    assert.equal(receiptV1.templateSchema, 1);

    // 2. generationId 剔除运行端 codeId，修改 scripts/ 下的维护脚本不触发重建乒乓（NEW-29）
    fs.mkdirSync(path.join(home, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(home, 'scripts', 'extra-tool.mjs'), 'export const x = 1;\n');
    assert.equal(publish(home, { mirror: true }), false, '无数据/模板变更时绝不因脚本指纹不同重打 HTML');

    // 3. 超预算前置失败、零磁盘写入（NEW-09）
    const coreFiles = [
      path.join(home, 'data', 'library-index.json'),
      path.join(home, 'data', 'manga-intros.json'),
      path.join(home, '3.个人图书馆（纯离线备用版）.html'),
      path.join(home, '4.全馆目录清单.md'),
      path.join(home, 'data', 'published.json')
    ];
    const snapCore = () => coreFiles.map((f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
    const beforeBudgetSnap = snapCore();
    putNote('v2-over-budget');
    fs.writeFileSync(tplPath, baseTpl + '<!--' + 'X'.repeat(13 * 1024 * 1024) + '-->', 'utf8');
    assert.throws(() => publish(home, { mirror: true }), /预算/);
    assert.deepEqual(snapCore(), beforeBudgetSnap, '超预算时原磁盘核心件必须 0 字节改动');

    // 4. B10 模板契约版本高于支持上限时，安全拦截并零盘改（NEW-30）
    fs.writeFileSync(tplPath, baseTpl.replace('portal-template-schema: 1', 'portal-template-schema: 2'), 'utf8');
    const fileCompat = checkPortalTemplateFile(home);
    assert.equal(fileCompat.exists, true);
    assert.equal(fileCompat.compatible, false);
    assert.equal(fileCompat.schemaVersion, 2);
    assert.throws(() => publish(home, { mirror: true }), { code: 'PORTAL_TEMPLATE_SCHEMA_UNSUPPORTED' });
    assert.throws(() => runBuild({ portalRoot: home, quiet: true }), { code: 'PORTAL_TEMPLATE_SCHEMA_UNSUPPORTED' });
    assert.deepEqual(snapCore(), beforeBudgetSnap, '模板契约不兼容时严禁修改磁盘既有产物');
    fs.writeFileSync(tplPath, baseTpl, 'utf8');

    // 5. 外部镜像彻底解耦：非法路径 + 障碍不可写路径只记入 mirrorResults，绝不连坐主馆回滚（NEW-09）
    const cfgWithBadMirrors = { ...baseCfg, offlineMirrorPaths: [mirrorBadExt, mirrorBlocked, mirrorOk] };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfgWithBadMirrors, null, 2), 'utf8');
    putNote('v3-mirror-decoupled');
    const decRes = publishDetailed(home, { mirror: true });
    assert.equal(decRes.published, true);
    assert.equal(decRes.coreOk, true);
    assert.equal(decRes.mirrorResults.length, 3);
    assert.equal(decRes.mirrorResults.find((r) => r.path === mirrorBadExt)?.ok, false);
    assert.equal(decRes.mirrorResults.find((r) => r.path === mirrorBlocked)?.ok, false);
    assert.equal(decRes.mirrorResults.find((r) => r.path === mirrorOk)?.ok, true);
    assert.notDeepEqual(snapCore(), beforeBudgetSnap, '主馆核心件必须已成功更新，绝不被外部镜像连坐');
    const asyncRes = await publishAsyncDetailed(home, { mirror: true, withLock: true });
    assert.equal(asyncRes.coreOk, true);

    // 6. 杀软瞬时 EPERM / 旧版残留 .publication-pending.json 删除失败绝不回滚已提交新版，且清理旧孤儿（NEW-09 & NEW-28）
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(baseCfg, null, 2), 'utf8');
    const legacyPending = path.join(home, 'data', '.publication-pending.json');
    const orphanNext = path.join(home, '3.个人图书馆（纯离线备用版）.html.deadbeef-1111-2222-3333-444444444444.next');
    const orphanPrev = path.join(home, 'data', 'library-index.json.deadbeef-1111-2222-3333-444444444444.previous');
    const staleTmp = path.join(home, 'data', 'published.json.99999.1000.abcdef.tmp');
    fs.writeFileSync(legacyPending, '{"stamp":"old"}');
    fs.writeFileSync(orphanNext, 'orphan-next');
    fs.writeFileSync(orphanPrev, 'orphan-prev');
    fs.writeFileSync(staleTmp, 'stale-tmp');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(staleTmp, oldTime, oldTime);

    putNote('v4-eperm-resilient');
    const origUnlink = fs.unlinkSync;
    const origRename = fs.renameSync;
    let renameEpermInjected = false;
    let pendingUnlinkEpermInjected = false;
    fs.renameSync = function(from, to) {
      if (!renameEpermInjected && path.resolve(to).toLowerCase() === path.resolve(coreFiles[2]).toLowerCase()) {
        renameEpermInjected = true;
        throw Object.assign(new Error('AV transient lock'), { code: 'EPERM' });
      }
      return origRename.call(this, from, to);
    };
    fs.unlinkSync = function(target) {
      if (path.resolve(target).toLowerCase() === path.resolve(legacyPending).toLowerCase()) {
        pendingUnlinkEpermInjected = true;
        throw Object.assign(new Error('pending locked by AV'), { code: 'EPERM' });
      }
      return origUnlink.call(this, target);
    };
    let resV4;
    try {
      resV4 = publishDetailed(home, { mirror: true });
    } finally {
      fs.unlinkSync = origUnlink;
      fs.renameSync = origRename;
    }
    assert.equal(renameEpermInjected, true);
    assert.equal(pendingUnlinkEpermInjected, true);
    assert.equal(resV4.published, true);
    assert.equal(resV4.coreOk, true);
    assert.equal(fs.existsSync(orphanNext), false, '旧版 .next 孤儿应已自动清扫');
    assert.equal(fs.existsSync(orphanPrev), false, '旧版 .previous 孤儿应已自动清扫');
    assert.equal(fs.existsSync(staleTmp), false, '陈旧 .tmp 孤儿应已自动清扫');
    const receiptV4 = JSON.parse(fs.readFileSync(path.join(home, 'data', 'published.json'), 'utf8'));
    const indexV4 = JSON.parse(fs.readFileSync(path.join(home, 'data', 'library-index.json'), 'utf8'));
    assert.equal(receiptV4.generationId, indexV4.generationId, '提交后删残留标记遇 EPERM 绝不可误回滚已提交新版');
    try { fs.unlinkSync(legacyPending); } catch {}

    // 7. 主流程写入 ENOSPC 绝不被清理路径异常吞掉（NEW-09）
    const origRename2 = fs.renameSync;
    const origUnlink2 = fs.unlinkSync;
    fs.renameSync = function(from, to) {
      if (path.resolve(to).toLowerCase() === path.resolve(coreFiles[4]).toLowerCase()) {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return origRename2.call(this, from, to);
    };
    fs.unlinkSync = function() {
      throw Object.assign(new Error('cleanup EPERM'), { code: 'EPERM' });
    };
    try {
      assert.throws(
        () => commitPublication(home, [[coreFiles[4], '{"test":1}']]),
        (err) => err && err.code === 'ENOSPC'
      );
    } finally {
      fs.renameSync = origRename2;
      fs.unlinkSync = origUnlink2;
    }

    // 8. 10MB 离线 HTML 单次发布仅对大 HTML 算 1 遍 SHA-256、0 次 .previous 拷贝、0 次 fsyncSync（NEW-28）
    const bigTpl = baseTpl + '<!--' + 'A'.repeat(10 * 1024 * 1024) + '-->';
    fs.writeFileSync(tplPath, bigTpl, 'utf8');
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      ...baseCfg,
      thumbnails: { offlineMaxInlineTotalMB: 20 },
      offlineMirrorPaths: [mirrorOk]
    }, null, 2), 'utf8');
    putNote('v5-10mb-perf');

    let bigHashCalls = 0;
    let copyCalls = 0;
    let fsyncCalls = 0;
    const origCreateHash = crypto.createHash;
    const origCopyFileSync = fs.copyFileSync;
    const origFsyncSync = fs.fsyncSync;
    crypto.createHash = function(alg, opts) {
      const h = origCreateHash.call(this, alg, opts);
      const origUpdate = h.update.bind(h);
      let bytes = 0;
      h.update = function(data, enc) {
        bytes += Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data ?? ''), enc || 'utf8');
        return origUpdate(data, enc);
      };
      const origDigest = h.digest.bind(h);
      h.digest = function(enc) {
        if (bytes > 5 * 1024 * 1024) bigHashCalls++;
        return origDigest(enc);
      };
      return h;
    };
    fs.copyFileSync = function(...args) { copyCalls++; return origCopyFileSync.apply(this, args); };
    fs.fsyncSync = function(...args) { fsyncCalls++; return origFsyncSync.apply(this, args); };
    try {
      const perfRes = publishDetailed(home, { mirror: true });
      assert.equal(perfRes.published, true);
      assert.equal(perfRes.coreOk, true);
      assert.equal(perfRes.mirrorResults[0].ok, true);
    } finally {
      crypto.createHash = origCreateHash;
      fs.copyFileSync = origCopyFileSync;
      fs.fsyncSync = origFsyncSync;
    }
    // 10MB 模板 1 次（templateId）+ 10MB 生成主 HTML 1 次（checksums），总计严格 2 次（生成 HTML 仅 1 遍！旧版曾高达 17 次 >5MB / 51 次总哈希）
    assert.equal(bigHashCalls, 2, `10MB 模板 + 主 HTML 应严格各算 1 遍哈希（实际 ${bigHashCalls} 次）`);
    assert.equal(copyCalls, 0, '严禁 .previous 全量文件拷贝');
    assert.equal(fsyncCalls, 0, '严禁同步 fsyncSync 重装甲阻塞');

    // cleanupStalePublicationArtifacts 与 writeFileAtomic 基本可用性校验
    const cleanRes = cleanupStalePublicationArtifacts(home, { maxTmpAgeMs: 0 });
    assert.equal(typeof cleanRes.removed, 'number');
    const atomFile = path.join(tmp, 'atomic-check.txt');
    writeFileAtomic(atomFile, 'hello-atomic', 'utf8');
    assert.equal(fs.readFileSync(atomFile, 'utf8'), 'hello-atomic');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('W5 NEW-21, NEW-14 & NEW-17: 跨盘同名公开书打标、损坏元数据冷启动/强刷 200 降级、配对模式显式 book::* 历史清理与分级隔离', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plp-w5-books-'));
  const diskA = path.join(tmp, 'disk-a');
  const diskB = path.join(tmp, 'disk-b');
  const portalRoot = path.join(tmp, 'portal');
  let srv = null;
  try {
    // 盘 A 有分级源 5.文学\专题；盘 B 在完全相同的相对路径 5.文学\专题 下放一本公开书，外加一个字体
    const matBookA = path.join(diskA, '5.文学', '专题', '同路秘本.txt');
    const pubBookB = path.join(diskB, '5.文学', '专题', '同路秘本.txt');
    const fontFile = path.join(diskB, '5.文学', '字体', 'DemoSerif.ttf');
    fs.mkdirSync(path.dirname(matBookA), { recursive: true });
    fs.mkdirSync(path.dirname(pubBookB), { recursive: true });
    fs.mkdirSync(path.dirname(fontFile), { recursive: true });
    fs.mkdirSync(path.join(portalRoot, 'data'), { recursive: true });
    fs.writeFileSync(matBookA, '第一章 盘A密卷\n禁止保存记录。', 'utf8');
    fs.writeFileSync(pubBookB, '第一章 盘B公开书\n可以正常记录阅读进度与书签。', 'utf8');
    fs.writeFileSync(fontFile, Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00]));

    const uidA = 'disk-w5-bk-a';
    const uidB = 'disk-w5-bk-b';
    writeDiskIdentity(diskA, createNewDiskIdentity({ diskUid: uidA, label: 'A盘', role: 'primary' }));
    writeDiskIdentity(diskB, createNewDiskIdentity({ diskUid: uidB, label: 'B盘', role: 'media-overflow' }));

    const cfg = {
      libraryId: 'lib-w5-books-paired',
      drives: [
        { id: 'F', diskUid: uidA, root: diskA, label: 'A盘', role: 'primary', volumeSerial: 'W5BKA001' },
        { id: 'G', diskUid: uidB, root: diskB, label: 'B盘', role: 'media-overflow', volumeSerial: 'W5BKB002' }
      ],
      privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json'] },
      matureVault: {
        enabled: true,
        folderNames: ['福利向'],
        sources: [{ drive: 'F', diskUid: uidA, path: '5.文学\\专题', strategy: 'tree' }]
      },
      categories: [
        {
          id: 'literature',
          order: 1,
          title: '文学',
          sources: [
            { drive: 'F', diskUid: uidA, path: '5.文学', strategy: 'tree' },
            { drive: 'G', diskUid: uidB, path: '5.文学', strategy: 'tree' }
          ]
        }
      ]
    };
    fs.writeFileSync(path.join(portalRoot, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
    setVaultPassword(portalRoot, 'books-vault-pass');
    const db = openLibraryDb(path.join(portalRoot, 'data', 'library.db'));
    try {
      db.setMeta('library_id', cfg.libraryId);
      db.upsertDisk({ diskUid: uidA, displayCode: 'F', label: 'A盘', role: 'primary', lastSeenMs: Date.now() });
      db.upsertDisk({ diskUid: uidB, displayCode: 'G', label: 'B盘', role: 'media-overflow', lastSeenMs: Date.now() });
    } finally {
      db.close();
    }
    publish(portalRoot, {
      templateRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      mounts: new Map([[uidA, diskA], [uidB, diskB]])
    });

    // 先写入损坏的 book-metadata.json 且无旧 books-index.json（冷启动损坏场景 NEW-14）
    const metaPath = resolveBookMetaStoragePaths(portalRoot, cfg).metadataFile;
    const brokenMeta = '{"schemaVersion":"1.0.0","entries":{"broken":';
    fs.writeFileSync(metaPath, brokenMeta, 'utf8');
    const booksIdxPath = path.join(portalRoot, 'data', 'books-index.json');
    assert.equal(fs.existsSync(booksIdxPath), false);

    srv = createServer({
      portalRoot,
      port: 0,
      host: '127.0.0.1',
      mountedDrivesProvider: () => [
        { root: diskA, driveLetter: 'F', volumeLabel: 'A盘', volumeSerial: 'W5BKA001', driveType: 'Removable', ready: true },
        { root: diskB, driveLetter: 'G', volumeLabel: 'B盘', volumeSerial: 'W5BKB002', driveType: 'Removable', ready: true }
      ]
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const rc = await fetch(`${base}/api/catalog`, {
      method: 'POST',
      headers: { 'x-portal-app': 'catalog', origin: base, 'sec-fetch-site': 'same-origin' }
    });
    const token = (await rc.json()).session;
    const hdrs = { 'x-portal-token': token, origin: base, 'sec-fetch-site': 'same-origin' };

    // 1. NEW-14: 冷启动损坏 book-metadata.json，/api/books/index 与 /api/books/fonts 均应 200 降级返回并带 metadataWarning，绝不覆写坏原件
    const rColdIdx = await fetch(`${base}/api/books/index`, { headers: hdrs });
    assert.equal(rColdIdx.status, 200, '冷启动坏元数据应 200 降级而非 409 锁死');
    const jColdIdx = await rColdIdx.json();
    assert.equal(jColdIdx.ok, true);
    assert.ok(jColdIdx.metadataWarning && jColdIdx.metadataWarning.length > 0);
    assert.equal(jColdIdx.books.books.length, 1);
    assert.equal(jColdIdx.books.books[0].diskUid, uidB, '仅盘 B 公开书可见，盘 A 分级书已隔离');
    assert.equal(fs.readFileSync(metaPath, 'utf8'), brokenMeta, '降级浏览绝不覆写损坏的 book-metadata.json');
    assert.equal(fs.existsSync(booksIdxPath), false, '降级扫描绝不覆写/落盘 books-index.json');

    const rColdFonts = await fetch(`${base}/api/books/fonts`, { headers: hdrs });
    assert.equal(rColdFonts.status, 200, '冷启动坏元数据 /api/books/fonts 应 200 降级');
    const jColdFonts = await rColdFonts.json();
    assert.equal(jColdFonts.fonts.length, 1);
    assert.ok(jColdFonts.metadataWarning);

    // ?refresh=1 遇损坏元数据同样 200 降级
    const rRefIdx = await fetch(`${base}/api/books/index?refresh=1`, { headers: hdrs });
    assert.equal(rRefIdx.status, 200);
    assert.ok((await rRefIdx.json()).metadataWarning);

    // 修复 book-metadata.json 后，下次请求自动恢复并落盘 books-index.json 且无 metadataWarning
    fs.unlinkSync(metaPath);
    const rHealed = await fetch(`${base}/api/books/index`, { headers: hdrs });
    assert.equal(rHealed.status, 200);
    const jHealed = await rHealed.json();
    assert.equal(jHealed.metadataWarning, undefined);
    assert.equal(fs.existsSync(booksIdxPath), true);
    const pubBook = jHealed.books.books[0];

    // 2. NEW-21: 盘 B 同相对路径公开书调 POST /api/books/mark（带/不带 bookId）必须 200 成功，不被盘 A 分级规则误杀
    const rMarkPub = await fetch(`${base}/api/books/mark`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({
        workKey: pubBook.workKey,
        status: 'watching',
        starred: true,
        note: '保留笔记',
        tags: ['仙侠'],
        bookmarks: [{ id: 'bm1', chapterIndex: 0, label: '书签1', snippet: '片段', createdAtMs: 1000 }],
        lastPosition: { chapterIndex: 2, scrollRatio: 0.5, encoding: 'utf-8' }
      })
    });
    assert.equal(rMarkPub.status, 200, '跨盘同名公开书打标不得被他盘分级规则误杀');
    const jMarkPub = await rMarkPub.json();
    assert.equal(jMarkPub.ok, true);

    // 盘 A 同名分级书即使解锁也必须 403 拒绝写库
    const rUnl = await fetch(`${base}/api/vault/unlock`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'books-vault-pass' })
    });
    const vt = (await rUnl.json()).vaultToken;
    const rIdxMat = await fetch(`${base}/api/books/index`, { headers: { ...hdrs, 'x-vault-token': vt } });
    const matBook = (await rIdxMat.json()).books.books.find((b) => b.isMature && b.diskUid === uidA);
    assert.ok(matBook);
    const rMarkMat = await fetch(`${base}/api/books/mark`, {
      method: 'POST',
      headers: { ...hdrs, 'x-vault-token': vt, 'content-type': 'application/json' },
      body: JSON.stringify({ bookId: matBook.id, status: 'watching' })
    });
    assert.equal(rMarkMat.status, 403);

    // 3. NEW-17: 配对模式（ctx.strict===true）显式传 workKeys:['book::...'] 允许预览与清理阅读进度，并保留书签/标签/编码/笔记
    const rPrevBook = await fetch(`${base}/api/marks/clear-history/preview`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'all', workKeys: [pubBook.workKey] })
    });
    assert.equal(rPrevBook.status, 200, '配对模式显式传入公开书籍 workKey 预览必须放通');
    const jPrevBook = await rPrevBook.json();
    assert.equal(jPrevBook.range, 'selection');
    assert.equal(jPrevBook.affectedCount, 1);

    const rClearBook = await fetch(`${base}/api/marks/clear-history`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'all', workKeys: [pubBook.workKey], expectedRevision: jPrevBook.revision })
    });
    assert.equal(rClearBook.status, 200);
    const jClearBook = await rClearBook.json();
    assert.equal(jClearBook.affectedCount, 1);

    // 确认阅读进度与 watching 已清除，同时完整保留书签、标签、编码与笔记
    const checkDb = openLibraryDb(path.join(portalRoot, 'data', 'library.db'), { readonly: true });
    try {
      const m = checkDb.getUserMark(pubBook.workKey);
      assert.equal(m.status, 'unwatched');
      assert.equal(m.starred, true);
      assert.equal(m.note, '保留笔记');
      assert.equal(m.lastPosition?.chapterIndex, undefined);
      assert.equal(m.lastPosition?.encoding, 'utf-8');
      assert.deepEqual(m.lastPosition?.tags, ['仙侠']);
      assert.equal(m.lastPosition?.bookmarks?.length, 1);
    } finally {
      checkDb.close();
    }

    // 不存在的 book::* 与显式分级路径仍必须 403 拦截
    const rFakeBook = await fetch(`${base}/api/marks/clear-history/preview`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'all', workKeys: ['book::不存在的书.txt'] })
    });
    assert.equal(rFakeBook.status, 403);
    const rMatClear = await fetch(`${base}/api/marks/clear-history/preview`, {
      method: 'POST',
      headers: { ...hdrs, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'all', workKeys: ['book::5.文学\\福利向\\密本.txt'] })
    });
    assert.equal(rMatClear.status, 403);
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('W6a NEW-04 & NEW-34: 前端切 TXT 编码只发增量 encoding、跳过重排自动保存，且抵御连切编码乱序与旧防抖定时器覆写', async () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const slice = (a, b) => {
    const start = html.indexOf(a);
    const end = html.indexOf(b, start);
    assert.ok(start > 0 && end > start, `未找到片段：${a}`);
    return html.slice(start, end);
  };

  let changeHandler = null;
  const markPayloads = [];
  const tocCalls = [];
  const toasts = [];
  let scheduleSaveCount = 0;
  const timers = new Map();
  let nextTimerId = 1;
  const noop = () => {};
  const bk = { id: 'txt-1', workKey: 'book::10章中文.txt', title: '10章中文', readable: true, isMature: false };

  let markHandler = async (payload) => ({
    ok: true,
    json: async () => ({
      ok: true,
      mark: {
        workKey: bk.workKey,
        lastPosition: { chapterIndex: 7, totalChapters: 10, encoding: payload.lastPosition?.encoding || 'auto' },
        updatedAtMs: Date.now()
      }
    })
  });
  let tocHandler = async (enc) => ({
    ok: true,
    json: async () => ({
      ok: true,
      encoding: enc,
      // 模拟 UTF-8 中文 TXT 切错为 GB18030 后被重排成仅 1 章
      chapters: enc === 'gb18030' ? [{ title: '乱码整本' }] : Array.from({ length: 10 }, (_, i) => ({ title: `第${i + 1}章` }))
    })
  });

  const ctx = {
    state: { serverOnline: true, serverBase: 'http://127.0.0.1:18420' },
    bookPrefs: { pageMode: 'scroll' },
    booksState: {
      marks: {
        [bk.workKey]: {
          workKey: bk.workKey,
          openCount: 2,
          lastPosition: { chapterIndex: 7, totalChapters: 10, scrollRatio: 0.42, pageInChapter: 2, encoding: 'utf-8' },
          updatedAtMs: 1000
        }
      },
      pendingProgress: new Map(),
      encodingChains: new Map(),
      historyClearSeq: 0,
      globalHistoryClearSeq: 0,
      clearedAtSeq: new Map(),
      clearedMarkWatermarks: new Map(),
      matureSessionEncodings: new Map(),
      matureSessionProgress: new Map()
    },
    getBookMark: () => ctx.booksState.marks[bk.workKey] || {},
    apiHeaders: () => ({}),
    esc: String,
    showToast: (m) => toasts.push(m),
    setTimeout: (fn) => { const id = nextTimerId++; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => fn(),
    $bkRdSettingsPanel: { addEventListener: (ev, fn) => { if (ev === 'change') changeHandler = fn; } },
    $bkRdScrollPaper: { innerHTML: '', querySelector: () => null },
    $bkRdScrollStage: { clientHeight: 600, getBoundingClientRect: () => ({ top: 0 }) },
    $bkRdPagedTrack: { innerHTML: '' },
    $bkRdStage: { focus: noop },
    clearReaderTtsSleepTimer: noop,
    stopReaderTts: noop,
    updateReaderHeaderAndProgressUi: noop,
    renderLoadedChaptersToDom: noop,
    renderReaderDrawerBody: noop,
    renderReaderSettingsPanel: noop,
    fetchBookChapterPayload: async (idx) => ({ chapterIndex: idx, totalChunks: 1, title: `ch-${idx}` }),
    fetch: async (url, opts) => {
      if (String(url).includes('/api/books/mark')) {
        const body = JSON.parse(opts.body);
        markPayloads.push(body);
        return markHandler(body);
      }
      if (String(url).includes('/api/books/toc')) {
        const enc = new URL(url).searchParams.get('encoding');
        tocCalls.push(enc);
        return tocHandler(enc);
      }
      throw new Error('unexpected url: ' + url);
    }
  };

  vm.createContext(ctx);
  vm.runInContext(
    slice('const bookReaderState = {', 'const loadedBookFontFaces') +
    slice('async function saveBookMarkApi(', 'async function openBookTargetApi(') +
    slice('function buildCurrentProgressPayload()', 'function updateReaderHeaderAndProgressUi()') +
    slice('async function gotoBookChapter(', 'function getActiveBookBookmarks(') +
    slice('async function loadBookTocAndStart(', 'async function openBookReader(') +
    slice("$bkRdSettingsPanel.addEventListener('change',", "window.addEventListener('online',") +
    '\nconst _origSchedule = scheduleBookProgressSave; scheduleBookProgressSave = () => { __onSchedule(); return _origSchedule(); }; this.reader = bookReaderState;',
    ctx
  );
  ctx.__onSchedule = () => { scheduleSaveCount++; };

  assert.equal(typeof changeHandler, 'function');
  ctx.reader.open = true;
  ctx.reader.book = bk;
  ctx.reader.sessionSeq = 1;
  ctx.reader.chapterIndex = 7;
  ctx.reader.totalChapters = 10;
  ctx.reader.encoding = 'utf-8';
  ctx.reader.chapters = Array.from({ length: 10 }, (_, i) => ({ title: `第${i + 1}章` }));

  // 1) NEW-04 & NEW-34(旧防抖定时器): 先挂起旧防抖保存与待重试队列，再切为 gb18030
  ctx.scheduleBookProgressSave();
  assert.equal(scheduleSaveCount, 1);
  assert.equal(timers.size, 1);
  const queuedJob = {
    payload: { workKey: bk.workKey, lastPosition: { chapterIndex: 7, totalChapters: 10, encoding: 'utf-8' } },
    version: 1,
    attempts: 0,
    running: null
  };
  ctx.booksState.pendingProgress.set(bk.workKey, queuedJob);

  await changeHandler({ target: { id: 'bkRdEncSelect', value: 'gb18030' } });
  // 旧防抖定时器必须被立即清除，不遗留携旧编码的定时写入
  assert.equal(timers.size, 0, '切编码必须清除同书挂起的旧 saveTimer');
  assert.equal(ctx.reader.dirtyProgress, false);
  assert.equal(queuedJob.payload.lastPosition.encoding, 'gb18030', '挂起待重试任务编码必须同步为新编码');
  // NEW-04：提交给 /api/books/mark 的 lastPosition 只能含 encoding，严禁夹带 chapterIndex/totalChapters
  assert.equal(markPayloads.length, 1);
  assert.deepEqual(markPayloads[0].lastPosition, { encoding: 'gb18030' });
  // NEW-04：切编码重载目录（重排成 1 章）绝不能自动调用 scheduleBookProgressSave()
  assert.equal(scheduleSaveCount, 1, '切编码进入 gotoBookChapter 时必须跳过自动保存进度');
  assert.deepEqual(tocCalls, ['gb18030']);

  // 2) NEW-34(同会话连切编码乱序反杀): gbk 慢返回时连切 big5 -> utf-8
  ctx.booksState.pendingProgress.clear();
  markPayloads.length = 0;
  tocCalls.length = 0;
  const gbkGate = Promise.withResolvers();
  let tsSeq = 2000;
  markHandler = async (payload) => {
    const enc = payload.lastPosition?.encoding;
    if (enc === 'gbk') await gbkGate.promise;
    return {
      ok: true,
      json: async () => ({
        ok: true,
        mark: { workKey: bk.workKey, lastPosition: { encoding: enc }, updatedAtMs: ++tsSeq }
      })
    };
  };

  const pGbk = changeHandler({ target: { id: 'bkRdEncSelect', value: 'gbk' } });
  const pBig5 = changeHandler({ target: { id: 'bkRdEncSelect', value: 'big5' } });
  const pUtf8 = changeHandler({ target: { id: 'bkRdEncSelect', value: 'utf-8' } });
  gbkGate.resolve();
  await Promise.all([pGbk, pBig5, pUtf8]);

  // 过期中间项 big5 不发网，最终顺序严格为 gbk -> utf-8，且仅用最终 utf-8 重载目录
  assert.deepEqual(markPayloads.map((p) => p.lastPosition.encoding), ['gbk', 'utf-8']);
  assert.deepEqual(tocCalls, ['utf-8']);
  assert.equal(ctx.reader.encoding, 'utf-8');

  // 3) 切编码 TOC 接口报错时安全兜底提示，不产生未捕获异常
  tocHandler = async () => ({ ok: false, json: async () => ({ ok: false, error: '编码解析超时' }) });
  await changeHandler({ target: { id: 'bkRdEncSelect', value: 'big5' } });
  assert.ok(toasts.some((m) => m.includes('切换编码重新加载目录失败') && m.includes('编码解析超时')));
});

test('W6a NEW-35, NEW-36 & NEW-46: 重连补发滞留进度、清历史推进时间戳防在途 touchOpen 复活、关阅读器同步收起不阻塞', async () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const slice = (a, b) => {
    const start = html.indexOf(a);
    const end = html.indexOf(b, start);
    assert.ok(start > 0 && end > start, `未找到片段：${a}`);
    return html.slice(start, end);
  };

  // --- A) NEW-35: setServerOnline(true) 自动调用 retryPendingBookProgress 补发内存滞留进度 ---
  {
    const calls = [];
    const timers = new Set();
    const reader = {
      book: { workKey: 'book::reconnect', id: 'R1', title: '重连测试' },
      chapters: [{ title: '第一章' }, { title: '第二章' }],
      chapterIndex: 1, totalChapters: 2, totalPages: 4, pageIndex: 1, encoding: 'utf-8'
    };
    const ctx = {
      state: { serverOnline: false, serverBase: 'http://127.0.0.1:18420', browseRootId: '' },
      PORTAL_META: { isMirror: false },
      $modePill: { classList: { toggle: () => {} } },
      $modePillText: { textContent: '' },
      $rescanBtn: { style: {} },
      document: { querySelectorAll: () => [] },
      updateRestartServerBtn: () => {},
      updateTrustPlayersBtn: () => {},
      render: () => {},
      fetchLiveBrowse: () => {},
      bookReaderState: reader,
      bookPrefs: { pageMode: 'paged' },
      booksState: {
        marks: {},
        pendingProgress: new Map(),
        encodingChains: new Map(),
        historyClearSeq: 0,
        globalHistoryClearSeq: 0,
        clearedAtSeq: new Map(),
        clearedMarkWatermarks: new Map(),
        matureSessionProgress: new Map()
      },
      setTimeout: (fn) => { timers.add(fn); return fn; },
      clearTimeout: (fn) => { timers.delete(fn); },
      showToast: () => {},
      apiHeaders: () => ({}),
      fetch: async (_, opts) => {
        const body = JSON.parse(opts.body);
        calls.push({ body, keepalive: opts.keepalive });
        return { ok: true, json: async () => ({ ok: true, mark: { ...body, updatedAtMs: 5000 } }) };
      }
    };
    vm.runInNewContext(
      slice('function setServerOnline(', 'function stripLaunchParamFromUrl(') +
      slice('function buildCurrentProgressPayload()', 'function updateReaderHeaderAndProgressUi()'),
      ctx
    );
    // 离线期间触发保存并耗尽 2 次自动重试，滞留于 pendingProgress
    ctx.scheduleBookProgressSave();
    await ctx.flushBookProgressSave(false);
    while (timers.size > 0) {
      const fn = timers.values().next().value;
      timers.delete(fn);
      await fn();
    }
    assert.equal(calls.length, 0, '离线时不发网');
    assert.equal(ctx.booksState.pendingProgress.has('book::reconnect'), true, '重试耗尽后进度应滞留在内存队列');

    // 本地服务重启恢复在线 -> 自动补发
    ctx.setServerOnline(true, 'http://127.0.0.1:18420');
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1, 'setServerOnline(true) 必须自动补发滞留阅读进度');
    assert.equal(calls[0].body.lastPosition.chapterIndex, 1);
    assert.equal(ctx.booksState.pendingProgress.size, 0);
    assert.equal(reader.dirtyProgress, false);
  }

  // --- B) NEW-36: clearTrackingHistory 推进内存 updatedAtMs 并以严格 > 与序号守卫杜绝在途 touchOpen 复活 ---
  {
    const bk = { id: 'B1', workKey: 'book::clear-race', title: '竞态清理测试', isMature: false };
    const touchGate = Promise.withResolvers();
    let touchReplyTs = 1005;
    let markReplyKind = 'touch';
    const ctx = {
      state: { serverOnline: true, serverBase: 'http://127.0.0.1:18420', activeCategory: 'home', drawerWorkKey: '' },
      USER_MARKS: {},
      booksState: {
        marks: {
          [bk.workKey]: {
            workKey: bk.workKey,
            openCount: 3,
            lastOpenedAtMs: 1000,
            lastPosition: { chapterIndex: 5, totalChapters: 10, encoding: 'gb18030' },
            updatedAtMs: 1000
          }
        },
        pendingProgress: new Map([[bk.workKey, { payload: { workKey: bk.workKey }, timer: null }]]),
        historyClearSeq: 0,
        globalHistoryClearSeq: 0,
        clearedAtSeq: new Map(),
        clearedMarkWatermarks: new Map()
      },
      mangaState: { pendingSavePayload: { workKey: 'work:manga-unflushed' } },
      bookReaderState: { book: null, saveTimer: null, dirtyProgress: false },
      $drawerBackdrop: { hidden: true },
      $settingsDlg: { open: false },
      apiHeaders: () => ({}),
      showToast: () => {},
      render: () => {},
      isEffectiveMark: () => true,
      rebuildSearchForWorkKey: () => {},
      clearTimeout: () => {},
      fetch: async (url) => {
        if (String(url).includes('/api/books/mark')) {
          if (markReplyKind === 'touch') {
            await touchGate.promise;
            return {
              ok: true,
              json: async () => ({
                ok: true,
                mark: {
                  workKey: bk.workKey,
                  openCount: 4,
                  lastOpenedAtMs: touchReplyTs,
                  lastPosition: { chapterIndex: 5, totalChapters: 10, encoding: 'gb18030' },
                  updatedAtMs: touchReplyTs
                }
              })
            };
          }
          return {
            ok: true,
            json: async () => ({
              ok: true,
              mark: {
                workKey: bk.workKey,
                openCount: 1,
                lastOpenedAtMs: touchReplyTs,
                lastPosition: { chapterIndex: 0, totalChapters: 10, encoding: 'gb18030' },
                updatedAtMs: touchReplyTs
              }
            })
          };
        }
        if (String(url).includes('/api/marks/clear-history')) {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              range: 'visible',
              affectedCount: 1,
              clearedWorkKeys: [bk.workKey],
              marks: {}
            })
          };
        }
        throw new Error('unexpected url');
      }
    };
    vm.runInNewContext(
      slice('async function clearTrackingHistory(', 'async function hydrateBootstrap(') +
      slice('async function saveBookMarkApi(', 'async function openBookTargetApi(') +
      slice('function discardBookProgress(', 'function retryPendingBookProgress('),
      ctx
    );

    // 1. 先发出在途 touchOpen
    const inFlightTouch = ctx.saveBookMarkApi(bk, { touchOpen: true }, true);
    // 2. 在途期间执行清历史（配对模式 range:'visible'）
    const clearRes = await ctx.clearTrackingHistory('recent', null);
    assert.equal(clearRes.ok, true);
    assert.equal(ctx.booksState.pendingProgress.size, 0, '配对模式 range:visible 全清必须清空 pendingProgress');
    assert.equal(ctx.mangaState.pendingSavePayload, null, '配对模式 range:visible 全清必须清空漫画待存队列');
    const clearedTs = ctx.booksState.marks[bk.workKey].updatedAtMs;
    assert.ok(clearedTs > 1000, '清历史后必须推进内存中该书的 updatedAtMs');
    assert.equal(ctx.booksState.marks[bk.workKey].openCount, 0);
    assert.deepEqual({ ...ctx.booksState.marks[bk.workKey].lastPosition }, { encoding: 'gb18030' });

    // 3. 迟到 touchOpen 返回（即使伪造超大时间戳或相等时间戳），也绝不允许复活旧计数与进度
    touchReplyTs = clearedTs + 999999;
    touchGate.resolve();
    await inFlightTouch;
    assert.equal(ctx.booksState.marks[bk.workKey].openCount, 0, '迟到 touchOpen 绝不可复活 openCount');
    assert.deepEqual({ ...ctx.booksState.marks[bk.workKey].lastPosition }, { encoding: 'gb18030' }, '迟到 touchOpen 绝不可复活旧章节进度');

    // 4. 非 touchOpen 同毫秒回执被严格 > 拦截；严格更新时间戳的新打开则正常记录
    markReplyKind = 'normal';
    touchReplyTs = clearedTs;
    await ctx.saveBookMarkApi(bk, { starred: true }, true);
    assert.equal(ctx.booksState.marks[bk.workKey].openCount, 0, '同毫秒相等 updatedAtMs 不得覆盖');

    touchReplyTs = clearedTs + 10;
    await ctx.saveBookMarkApi(bk, { touchOpen: true }, true);
    assert.equal(ctx.booksState.marks[bk.workKey].openCount, 1, '清历史之后的新打开应正常记录');
  }

  // --- C) NEW-46: closeBookReader 同步入队最新进度并立即隐藏遮罩，不 await 慢保存卡顿 8 秒 ---
  {
    const { ctx, requests } = readerSessionFixture();
    const hungSave = Promise.withResolvers();
    let flushCapturedBookId = null;
    ctx.flushBookProgressSave = () => {
      flushCapturedBookId = ctx.reader.book?.id || null;
      return hungSave.promise;
    };
    const openP = ctx.openBookReader('A');
    requests.shift().resolve();
    await openP;
    ctx.reader.dirtyProgress = true;
    assert.equal(ctx.$bkRdOverlay.hidden, false);

    // 调用 closeBookReader 后（不等 hungSave），遮罩应已同步立即关闭，且已同步捕获旧书快照入队
    const closeP = ctx.closeBookReader();
    assert.equal(flushCapturedBookId, 'A', '必须在清空 reader.book 之前同步入队保存');
    assert.equal(ctx.$bkRdOverlay.hidden, true, '慢保存未返回时阅读器遮罩必须立刻隐藏');
    assert.equal(ctx.reader.open, false);
    assert.equal(ctx.reader.dirtyProgress, false);
    await closeP;
    hungSave.resolve();
  }
});

test('W6a NEW-17: 书籍详情页单书「清除阅读进度」出口（离线禁用、在线两步预览确认、保留书签编码与刷新书架）', async () => {
  const html = fs.readFileSync(path.join(REPO_PORTAL_ROOT, 'template', 'portal.html'), 'utf8');
  const slice = (a, b) => {
    const start = html.indexOf(a);
    const end = html.indexOf(b, start);
    assert.ok(start > 0 && end > start, `未找到片段：${a}`);
    return html.slice(start, end);
  };

  const bk = {
    id: 'bk-17',
    workKey: 'book::5.文学\\单书清理.txt',
    title: '单书清理测试',
    fileName: '单书清理.txt',
    relPath: '5.文学\\单书清理.txt',
    format: 'txt',
    encoding: 'gb18030',
    readable: true,
    isMature: false,
    chapterCount: 10
  };
  let dlgClickHandler = null;
  let studioRenderCount = 0;
  const fetchCalls = [];
  const toasts = [];
  const $bkDlgBody = { innerHTML: '' };
  const $bkDlg = {
    open: true,
    showModal: () => { $bkDlg.open = true; },
    close: () => { $bkDlg.open = false; },
    addEventListener: (ev, fn) => { if (ev === 'click') dlgClickHandler = fn; }
  };

  const ctx = {
    state: { serverOnline: false, serverBase: 'http://127.0.0.1:18420', activeCategory: 'literature', literatureView: 'studio', drawerWorkKey: '' },
    USER_MARKS: {},
    ICONS: { bookRead: '', folderOpen: '', launch: '' },
    BOOK_STATUS_LABELS: { unwatched: '未读', watching: '在读', completed: '读完', on_hold: '搁置' },
    BOOK_GEN_PALETTE_NAMES: ['纸墨'],
    booksState: {
      data: { books: [bk] },
      marks: {
        [bk.workKey]: {
          workKey: bk.workKey,
          status: 'watching',
          starred: true,
          note: '精校好书',
          openCount: 5,
          lastOpenedAtMs: 2000,
          lastPosition: { chapterIndex: 4, totalChapters: 10, encoding: 'gb18030' },
          bookmarks: [{ id: 'bm1', chapterIndex: 2 }],
          updatedAtMs: 2000
        }
      },
      pendingProgress: new Map(),
      detailBookId: bk.id,
      detailEditMetaOpen: false,
      detailCoverUrlOpen: false,
      detailClearConfirm: null,
      detailClearSeq: 0,
      historyClearSeq: 0,
      globalHistoryClearSeq: 0,
      clearedAtSeq: new Map(),
      clearedMarkWatermarks: new Map()
    },
    bookReaderState: { book: null, saveTimer: null, dirtyProgress: false },
    mangaState: { pendingSavePayload: null },
    $bkDlg,
    $bkDlgTitle: { textContent: '' },
    $bkDlgBody,
    $bkDlgCloseBtn: { addEventListener: () => {} },
    $drawerBackdrop: { hidden: true },
    $settingsDlg: { open: false },
    document: { getElementById: () => null },
    esc: String,
    apiHeaders: () => ({}),
    showToast: (m) => toasts.push(m),
    render: () => {},
    renderBooksStudio: () => { studioRenderCount++; },
    isEffectiveMark: () => true,
    rebuildSearchForWorkKey: () => {},
    clearTimeout: () => {},
    findBookById: (id) => (id === bk.id ? bk : null),
    getBookMark: (b) => ctx.booksState.marks[b.workKey] || { bookmarks: [], lastPosition: null },
    getBookProgressLabel: (_b, mk) => (mk?.lastPosition && Number.isInteger(mk.lastPosition.chapterIndex) ? `第 ${mk.lastPosition.chapterIndex + 1} 章` : ''),
    hashBookTitlePalette: () => 0,
    getSeriesSiblingBooks: () => [bk],
    getBookCoverHtml: () => '',
    formatBookWords: () => '1万字',
    formatBytes: () => '100 KB',
    attachBookCoverFallbacks: () => {},
    pushOverlayLayer: () => {},
    popOverlayLayer: () => {},
    fetch: async (url, opts) => {
      const body = JSON.parse(opts.body);
      fetchCalls.push({ url, body });
      if (String(url).endsWith('/preview')) {
        return {
          ok: true,
          json: async () => ({ ok: true, scope: 'recent', range: 'selection', revision: 'rev-bk-17', affectedCount: 1, recentCount: 1 })
        };
      }
      if (String(url).endsWith('/clear-history')) {
        return {
          ok: true,
          json: async () => ({ ok: true, scope: 'recent', range: 'selection', affectedCount: 1, clearedWorkKeys: [bk.workKey], marks: {} })
        };
      }
      throw new Error('unexpected url: ' + url);
    }
  };

  vm.runInNewContext(
    slice('async function clearTrackingHistory(', 'async function hydrateBootstrap(') +
    slice('function discardBookProgress(', 'function retryPendingBookProgress(') +
    slice('let bkDlgCloseOpts = null;', '// ---------- 沉浸式小说阅读器核心逻辑'),
    ctx
  );

  // 1) 离线模式：按钮存在且禁用
  ctx.renderBookDetailContent(bk);
  assert.match($bkDlgBody.innerHTML, /id="bkDlgClearProgressBtn"[^>]*disabled/);

  // 2) 在线模式：按钮可用，点按钮进入两步预览确认
  ctx.state.serverOnline = true;
  ctx.renderBookDetailContent(bk);
  assert.match($bkDlgBody.innerHTML, /id="bkDlgClearProgressBtn"/);
  assert.doesNotMatch($bkDlgBody.innerHTML, /id="bkDlgClearProgressBtn"[^>]*disabled/);
  assert.match($bkDlgBody.innerHTML, /继续阅读 \(第 5 章\)/);

  await dlgClickHandler({ target: { closest: (sel) => (sel === '#bkDlgClearProgressBtn' ? {} : null) } });
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0].url, /\/api\/marks\/clear-history\/preview$/);
  assert.deepEqual(fetchCalls[0].body, { scope: 'recent', workKeys: [bk.workKey] });
  assert.match($bkDlgBody.innerHTML, /id="bkDlgClearConfirmBox"/);
  assert.match($bkDlgBody.innerHTML, /仅清除续读位置与打开次数，保留书签、笔记、标签与编码/);

  // 3) 点击确认清除 -> 提交 expectedRevision 并同步刷新内存书架与详情
  await dlgClickHandler({ target: { closest: (sel) => (sel === '#bkDlgConfirmClearProgressBtn' ? {} : null) } });
  assert.equal(fetchCalls.length, 2);
  assert.match(fetchCalls[1].url, /\/api\/marks\/clear-history$/);
  assert.deepEqual(fetchCalls[1].body, { scope: 'recent', workKeys: [bk.workKey], expectedRevision: 'rev-bk-17' });
  const afterMark = ctx.booksState.marks[bk.workKey];
  assert.equal(afterMark.openCount, 0);
  assert.deepEqual({ ...afterMark.lastPosition }, { encoding: 'gb18030' }, '必须保留编码');
  assert.equal(afterMark.note, '精校好书', '必须保留书评笔记');
  assert.equal(afterMark.bookmarks.length, 1, '必须保留书签');
  assert.match($bkDlgBody.innerHTML, /立即在线阅读/, '详情弹窗按钮应立即更新为无续读进度状态');
  assert.ok(studioRenderCount >= 1, '清除后必须同步刷新书架卡片');
  assert.ok(toasts.some((m) => m.includes('书签、笔记、标签与编码已保留')));

  // 4) 分级私密书绝不渲染清除进度按钮
  ctx.renderBookDetailContent({ ...bk, isMature: true });
  assert.doesNotMatch($bkDlgBody.innerHTML, /bkDlgClearProgressBtn/);
});


