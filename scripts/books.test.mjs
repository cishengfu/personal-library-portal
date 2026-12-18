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
import { fileURLToPath } from 'node:url';
import {
  BOOKS_INDEX_SCHEMA,
  buildBooksLookup,
  classifyLiteratureSegments,
  clearMatureBookTocCache,
  decodeBufferWithEncoding,
  detectEncodingFromBuffer,
  detectFileEncoding,
  detectImageFormatFromBuffer,
  getLiteratureConfig,
  matchTxtChapterHeading,
  parseBookFileNameMeta,
  parseEpubPackage,
  parseOpenTypeFontMeta,
  parseTxtTocStream,
  readBookMetadataStore,
  readEpubChapterContent,
  readTxtChapterContent,
  resolveBookMetaStoragePaths,
  restoreSafeNumericEntities,
  sanitizeEpubCss,
  sanitizeEpubXhtml,
  saveBookCoverToCache,
  scanBooksIndex,
  searchTxtBookStream,
  writeBookMetadataEntry
} from './books.mjs';
import {
  clearZipCache,
  listZipEntries,
  readZipEntryBuffer,
  sanitizeZipEntryName
} from './zip-reader.mjs';
import { createServer } from './server.mjs';
import { openLibraryDb } from './db.mjs';
import { buildHtml } from './build-portal.mjs';
import { publish } from './projection.mjs';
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
  } finally {
    clearZipCache();
    clearMatureBookTocCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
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

