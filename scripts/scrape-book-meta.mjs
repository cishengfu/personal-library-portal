#!/usr/bin/env node
/**
 * 个人图书馆门户 — 文学多源精准元数据与高清封面刮削工具（零第三方依赖）
 * - 严格只读原书文件（绝不修改任何 TXT / EPUB）
 * - 分书架精准对口刮削 + 书名/作者双重核验（宁缺毋滥，绝不乱贴图）：
 *   * 起点网文：起点移动端 SSR JSON（bookcover 600px 高清原封 + 官方简介 + 题材） -> 百度百科兜底
 *   * 刺猬猫 / 独阅读：刺猬猫官方搜索 + 详情页 -> 起点 -> 百度百科兜底
 *   * 轻小说：Bangumi 番组计划 API v0（书籍优先，动画/游戏次之） -> 百度百科 -> 中文维基百科兜底
 *   * 世界文学：百度百科 -> Bangumi -> 中文维基百科 -> Google Books 兜底
 * - 所有封面经魔数校验 + SHA-1 去重存入 data/book-covers/，元数据原子落盘 data/book-metadata.json
 * - 支持增量补刮与断点续跑，严禁覆盖 manualLocked=true 的用户手工编辑条目
 *
 * 用法（Windows 走系统代理连 Bangumi/维基请先设环境变量）：
 *   $env:NODE_USE_ENV_PROXY="1"; $env:HTTPS_PROXY="http://127.0.0.1:17890"
 *   node scripts/scrape-book-meta.mjs [--shelf=webnovel|lightnovel|world] [--limit=N] [--force] [--dry-run]
 *   node scripts/scrape-book-meta.mjs --check-backup  （只读检查，不联网）
 *   node scripts/scrape-book-meta.mjs --restore-backup  （仅恢复缺失或损坏的资料，损坏原件另存）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverWorkbenchMounts } from './gallery.mjs';
import {
  normalizeBookGenres,
  readBookMetadataStore,
  recoverBookMetadata,
  saveBookCoverToCache,
  scanBooksIndex,
  writeBookMetadataEntry
} from './books.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORTAL_ROOT = path.resolve(__dirname, '..');

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_BGM = 'PersonalLibraryPortal/2.6 (local-personal-archive)';

// 少量已知别名/错别字/无标准分隔的书目精准检索提示
const KNOWN_SEARCH_HINTS = new Map([
  ['蛊真人1-2061', { title: '蛊真人', author: '蛊真人' }],
  ['一本好看的神奇宝贝同人 爱武小兵', { title: '一本好看的神奇宝贝同人', author: '爱武小兵' }],
  ['坏蛋是怎样炼成的I', { title: '坏蛋是怎样炼成的', author: '六道' }],
  ['坏蛋是怎样炼成的Ⅱ', { title: '坏蛋是怎样炼成的2', author: '六道' }],
  ['魔王神官和勇者美少女Ⅰ+Ⅱ+Ⅲ', { title: '魔王神官和勇者美少女', author: '肥面包' }],
  ['舌尖上的霍格沃兹', { title: '舌尖上的霍格沃茨', author: '幽萌之羽' }],
  ['TS卫生兵的战场日记', { title: 'TS衛生兵さんの戦場日記', author: 'まさきたま' }],
  ['黑执事官方小说', { title: '黑执事', author: '枢梁' }],
  ['幸运星官方小说', { title: '幸运星', author: '竹井10日' }],
  ['最终幻想XIV官方小说', { title: '最终幻想XIV', author: '长谷川雅' }],
  ['旅行少女与灼热之国', { title: '旅に出よう、滅びゆく世界の果てまで。', author: '藤原征矢' }],
  ['文明：超越两界', { title: '文明：超越两界', author: '学霸殿下' }]
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_—–~·•.,，。！!？?:：;；'"“”‘’()（）【】\[\]《》「」『』/／\\|]+/g, '')
    .replace(/（?连载中）?|完结|全本|精校|合集|全集/g, '');
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildSearchQueries(rawTitle) {
  const t = String(rawTitle || '').trim();
  const hint = KNOWN_SEARCH_HINTS.get(t);
  const queries = [];
  const pushQ = (v) => {
    const clean = String(v || '').trim();
    if (clean && !queries.includes(clean)) queries.push(clean);
  };
  if (hint) pushQ(hint.title);

  // 去掉尾部别名括号及系列卷号/官方小说/罗马数字后缀
  const noParens = t
    .replace(/[（(][^()（）]{2,40}[)）]\s*$/g, '')
    .replace(/\s*\(1-\d+卷.*?\)\s*$/g, '')
    .replace(/\s*(?:官方小说|Ⅰ\+Ⅱ\+Ⅲ|[ⅠⅡⅢⅣ]+|[IVX]+)\s*$/g, '')
    .replace(/\s*[-—]+\s*$/g, '')
    .trim();
  pushQ(noParens);

  // 提取括号内别名作为备选搜索词（排除纯“物语系列一”等编号说明）
  const parenMatches = [...t.matchAll(/[（(]([^()（）]{2,36})[)）]/g)];
  for (const m of parenMatches) {
    const inner = m[1].trim();
    if (!/^(?:物语系列|连载|完结|全|精校|1-\d+卷|简体|剧本)/.test(inner)) {
      pushQ(inner);
    }
  }
  pushQ(t);

  // 若含空格拆分为前半主书名（如 "Silent Witch 沉默魔女的秘密" -> "沉默魔女的秘密" / "Silent Witch"）
  if (noParens.includes(' ')) {
    const parts = noParens.split(/\s+/).filter(Boolean);
    const zhPart = parts.filter((p) => /[\u4e00-\u9fff]/.test(p)).join(' ');
    if (zhPart && zhPart.length >= 2) pushQ(zhPart);
    if (parts[0] && parts[0].length >= 3) pushQ(parts[0]);
  }
  return queries.slice(0, 4);
}

function scoreMatch(targetTitles, targetAuthor, candTitle, candAuthor = '') {
  const nCand = normText(candTitle);
  if (!nCand) return 0;
  const nAuth = normText(targetAuthor);
  const nCandAuth = normText(candAuthor);
  const authMatch = Boolean(
    nAuth && nCandAuth && (
      nAuth === nCandAuth ||
      (nAuth.length >= 2 && nCandAuth.includes(nAuth)) ||
      (nCandAuth.length >= 2 && nAuth.includes(nCandAuth))
    )
  );

  let bestTitleScore = 0;
  for (const qt of targetTitles) {
    const nq = normText(qt);
    if (!nq) continue;
    if (nq === nCand) {
      bestTitleScore = Math.max(bestTitleScore, 85);
    } else if (nCand.startsWith(nq) || nq.startsWith(nCand)) {
      const ratio = Math.min(nq.length, nCand.length) / Math.max(nq.length, nCand.length);
      if (ratio >= 0.6) bestTitleScore = Math.max(bestTitleScore, Math.round(70 + ratio * 12));
      else if (Math.min(nq.length, nCand.length) >= 4) bestTitleScore = Math.max(bestTitleScore, 62);
    } else if (nCand.includes(nq) || nq.includes(nCand)) {
      const ratio = Math.min(nq.length, nCand.length) / Math.max(nq.length, nCand.length);
      if (ratio >= 0.55) bestTitleScore = Math.max(bestTitleScore, Math.round(64 + ratio * 14));
      else if (Math.min(nq.length, nCand.length) >= 4) bestTitleScore = Math.max(bestTitleScore, 55);
    }
  }

  let total = bestTitleScore;
  if (authMatch) {
    total += bestTitleScore >= 40 ? 20 : 12;
  } else if (nAuth && nCandAuth && bestTitleScore < 82) {
    // 书名不完全一致且作者明确冲突时扣分防贴错
    total -= 18;
  }
  return Math.max(0, Math.min(100, total));
}

async function fetchTextSafe(url, { headers = {}, method = 'GET', body = undefined, timeoutMs = 10000 } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) {
        if (res.status >= 500 && attempt === 0) {
          await sleep(500);
          continue;
        }
        return { ok: false, status: res.status, text: '' };
      }
      const text = await res.text();
      return { ok: true, status: res.status, text };
    } catch {
      if (attempt === 0) await sleep(500);
    }
  }
  return { ok: false, status: 0, text: '' };
}

async function fetchImageBuffer(url, referer = '') {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const headers = {
        'User-Agent': UA_DESKTOP,
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8'
      };
      if (referer) headers.Referer = referer;
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length < 1024) return null; // 跳过 1x1 占位坏图
      return buf;
    } catch {
      if (attempt === 0) await sleep(400);
    }
  }
  return null;
}

// ============================================================================
// 数据源 1：起点中文网移动端（SSR JSON + 600px 高清封面）
// ============================================================================

async function searchQidian(queries, author) {
  for (const q of queries) {
    const url = `https://m.qidian.com/soushu/${encodeURIComponent(q)}.html`;
    const r = await fetchTextSafe(url, { headers: { 'User-Agent': UA_MOBILE } });
    if (!r.ok) continue;
    const m = r.text.match(/<script[^>]*id="vite-plugin-ssr_pageContext"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) continue;
    let records = [];
    try {
      const ctx = JSON.parse(m[1]);
      records = ctx?.pageContext?.pageProps?.pageData?.bookInfo?.records || [];
    } catch {
      continue;
    }
    let best = null;
    for (const rec of records.slice(0, 10)) {
      const sc = scoreMatch(queries, author, rec.bName, rec.bAuth);
      if (sc >= 72 && (!best || sc > best.score)) {
        best = { score: sc, rec };
      }
    }
    if (best) {
      const rec = best.rec;
      const bid = String(rec.bid || '').trim();
      const coverCandidates = [];
      if (bid) {
        coverCandidates.push(`https://bookcover.yuewen.com/qdbimg/349573/${bid}/600`);
        coverCandidates.push(`https://bookcover.yuewen.com/qdbimg/349573/${bid}/300`);
      }
      if (rec.imgUrl) {
        const u = rec.imgUrl.startsWith('//') ? `https:${rec.imgUrl}` : rec.imgUrl;
        coverCandidates.push(u.replace(/\/180$/, '/600'));
        coverCandidates.push(u);
      }
      const genres = normalizeBookGenres([rec.cat, rec.subCateName, rec.state].filter(Boolean));
      return {
        source: 'qidian',
        confidence: best.score >= 85 ? 'high' : 'medium',
        score: best.score,
        title: rec.bName || '',
        author: rec.bAuth || '',
        description: stripHtml(rec.desc || ''),
        genres,
        coverCandidates,
        referer: 'https://m.qidian.com/',
        sourceSiteUrl: bid ? `https://book.qidian.com/info/${bid}/` : ''
      };
    }
    await sleep(220);
  }
  return null;
}

// ============================================================================
// 数据源 2：刺猬猫官方搜索 + 详情页
// ============================================================================

async function searchCiweimao(queries, author) {
  for (const q of queries) {
    const url = `https://www.ciweimao.com/get-search-book-list/0-0-0-0-0-0/${encodeURIComponent('全部')}/${encodeURIComponent(q)}/1`;
    const r = await fetchTextSafe(url, { headers: { 'User-Agent': UA_DESKTOP } });
    if (!r.ok) continue;
    const items = [...r.text.matchAll(/<li[^>]*data-book-id="(\d+)"[^>]*data-book-name="([^"]*)"[\s\S]*?<\/li>/g)];
    let best = null;
    for (const m of items.slice(0, 12)) {
      const bid = m[1];
      const bName = stripHtml(m[2]);
      const block = m[0];
      const authM = block.match(/小说作者：[\s\S]*?<a[^>]*>([^<]+)<\/a>/);
      const bAuth = authM ? stripHtml(authM[1]) : '';
      const imgM = block.match(/<img[^>]*src="([^"]+)"/);
      const imgUrl = imgM ? imgM[1].trim() : '';
      const descM = block.match(/<div[^>]*class="desc"[^>]*>([\s\S]*?)<\/div>/);
      const shortDesc = descM ? stripHtml(descM[1]) : '';
      const sc = scoreMatch(queries, author, bName, bAuth);
      if (sc >= 72 && (!best || sc > best.score)) {
        best = { score: sc, bid, bName, bAuth, imgUrl, shortDesc };
      }
    }
    if (best) {
      let fullDesc = best.shortDesc;
      let coverUrl = best.imgUrl;
      let genres = [];
      const detailUrl = `https://www.ciweimao.com/book/${best.bid}`;
      const det = await fetchTextSafe(detailUrl, { headers: { 'User-Agent': UA_DESKTOP } });
      if (det.ok) {
        const dm = det.text.match(/<div[^>]*class="[^"]*book-desc[^"]*"[^>]*>([\s\S]*?)<\/div>/);
        if (dm) {
          const parsed = stripHtml(dm[1]);
          if (parsed.length > fullDesc.length) fullDesc = parsed;
        }
        const bigCover = det.text.match(/<div[^>]*class="cover[^"]*"[^>]*>[\s\S]*?<img[^>]*src="([^"]+)"/);
        if (bigCover && bigCover[1]) coverUrl = bigCover[1].trim();
        const tagBox = det.text.match(/<p[^>]*class="label-box"[^>]*>([\s\S]*?)<\/p>/);
        if (tagBox) {
          const tagSpans = [...tagBox[1].matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map((x) => stripHtml(x[1]));
          genres = normalizeBookGenres(tagSpans.filter((t) => t.length >= 2 && t.length <= 12));
        }
        const catM = det.text.match(/class="book-type"[^>]*>([^<]+)</);
        if (catM) genres = normalizeBookGenres([stripHtml(catM[1]), ...genres]);
      }
      if (coverUrl && coverUrl.startsWith('//')) coverUrl = `https:${coverUrl}`;
      return {
        source: 'ciweimao',
        confidence: best.score >= 85 ? 'high' : 'medium',
        score: best.score,
        title: best.bName,
        author: best.bAuth,
        description: fullDesc,
        genres: genres.slice(0, 6),
        coverCandidates: coverUrl ? [coverUrl] : [],
        referer: 'https://www.ciweimao.com/',
        sourceSiteUrl: detailUrl
      };
    }
    await sleep(220);
  }
  return null;
}

// ============================================================================
// 数据源 3：Bangumi 番组计划 API v0（日轻 / 动漫衍生主力）
// ============================================================================

const BGM_NOISE_TAGS = new Set([
  '日本', '漫画', '动画', 'TV', '轻小说', '小说', '完结', '连载中', '系列', '轻改', '漫改',
  '角川', '电击文库', '富士见', '小学馆', '讲谈社', '文库', '单行本', '日本轻小说', '轻小说系列'
]);

function extractBangumiGenres(tags = [], isLightNovel = true) {
  const out = [];
  if (isLightNovel) out.push('轻小说');
  for (const t of tags || []) {
    const name = String(t?.name || '').trim();
    if (!name || name.length > 10 || name.length < 2) continue;
    if (/^\d{4}/.test(name) || BGM_NOISE_TAGS.has(name)) continue;
    // 跳过明显的纯作者或出版社名（启发式）
    if (/文库|书店|出版|株式会社/.test(name)) continue;
    out.push(name);
    if (out.length >= 6) break;
  }
  return normalizeBookGenres(out);
}

async function searchBangumi(queries, author, { types = [1, 2], isLightNovel = true } = {}) {
  for (const typeNum of types) {
    for (const q of queries) {
      const r = await fetchTextSafe('https://api.bgm.tv/v0/search/subjects?limit=8', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA_BGM
        },
        body: JSON.stringify({ keyword: q, filter: { type: [typeNum] } })
      });
      if (!r.ok) continue;
      let data = [];
      try {
        data = JSON.parse(r.text)?.data || [];
      } catch {
        continue;
      }
      let best = null;
      for (const item of data) {
        const names = [item.name_cn, item.name].filter(Boolean);
        let maxSc = 0;
        for (const nm of names) {
          const sc = scoreMatch(queries, author, nm, '');
          if (sc > maxSc) maxSc = sc;
        }
        // 如果是 type=1 书籍，优先选「系列主条目」而非「第N卷单行本」或「漫画版」
        const tagNames = (item.tags || []).map((t) => String(t.name || ''));
        const isManga = tagNames.includes('漫画') && !tagNames.includes('轻小说') && !tagNames.includes('小说');
        const isLightTag = tagNames.some((t) => /轻小说|小说/.test(t));
        const hasVolNum = /\(\d+\)|\s+\d+$|第\d+卷|vol\.?\s*\d+/i.test(item.name_cn || item.name || '');
        if (typeNum === 1 && isLightNovel && isManga) maxSc -= 15;
        if (typeNum === 1 && isLightNovel && isLightTag) maxSc += 8;
        if (hasVolNum) maxSc -= 6;
        if (item.summary && item.summary.length > 30) maxSc += 3;
        if (item.images?.large) maxSc += 2;
        if (maxSc >= 68 && (!best || maxSc > best.score)) {
          best = { score: maxSc, item };
        }
      }
      if (best) {
        const it = best.item;
        const coverCandidates = [it.images?.large, it.images?.common, it.images?.medium].filter(Boolean);
        return {
          source: typeNum === 1 ? 'bangumi' : 'bangumi-anime',
          confidence: best.score >= 82 ? 'high' : 'medium',
          score: best.score,
          title: it.name_cn || it.name || '',
          author: '',
          description: stripHtml(it.summary || ''),
          genres: extractBangumiGenres(it.tags, isLightNovel),
          coverCandidates,
          referer: 'https://bgm.tv/',
          sourceSiteUrl: `https://bgm.tv/subject/${it.id}`
        };
      }
      await sleep(260);
    }
  }
  return null;
}

// ============================================================================
// 数据源 4：百度百科公开词条 API（下架网文 / 经典名著 / 补漏王牌）
// ============================================================================

async function searchBaiduBaike(queries, author) {
  for (const q of queries) {
    const url = `https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key=${encodeURIComponent(q)}&bk_length=800`;
    const r = await fetchTextSafe(url, { headers: { 'User-Agent': UA_DESKTOP } });
    if (!r.ok || !r.text || r.text === '[]' || r.text === '{}') continue;
    let obj;
    try {
      obj = JSON.parse(r.text);
    } catch {
      continue;
    }
    if (!obj || !obj.key) continue;
    const desc = String(obj.desc || '');
    const abs = String(obj.abstract || '');
    const cards = Array.isArray(obj.card) ? obj.card : [];
    const cardText = cards.map((c) => `${c.name || ''}:${Array.isArray(c.value) ? c.value.join(',') : (c.value || '')}`).join(' ');
    const fullInfo = `${desc} ${abs} ${cardText}`;

    // 确认该百科词条确实与小说/轻小说/游戏/动漫或作者有关，绝不误贴无关同名名词
    const nAuth = normText(author);
    const hasAuth = Boolean(nAuth && normText(fullInfo).includes(nAuth));
    const isBookLike = /(小说|网络小说|轻小说|连载|起点|刺猬猫|污客|创世|晋江|纵横|文库|出版社|作者|长篇|科幻|剧本|原著|动漫|游戏)/.test(fullInfo);
    if (!hasAuth && !isBookLike) continue;

    let cardAuthor = '';
    const genres = [];
    for (const c of cards) {
      const nm = String(c.name || '').trim();
      const val = stripHtml(Array.isArray(c.value) ? c.value.join('、') : String(c.value || ''));
      if (/^作\s*者$/.test(nm) && val) cardAuthor = val.split(/[、，,]/)[0].trim();
      if (/^(小说类型|类\s*型|作品类型|题材)$/.test(nm) && val) {
        for (const g of val.split(/[、，,/\s]+/)) {
          if (g && g.length <= 10) genres.push(g);
        }
      }
    }
    const sc = scoreMatch(queries, author, obj.key, cardAuthor || (hasAuth ? author : ''));
    if (sc < 68) continue;

    const coverCandidates = obj.image && /^https?:\/\//i.test(obj.image) ? [obj.image] : [];
    return {
      source: 'baike',
      confidence: (hasAuth || sc >= 85) ? 'high' : 'medium',
      score: sc,
      title: obj.key,
      author: cardAuthor,
      description: stripHtml(abs || desc),
      genres: normalizeBookGenres(genres).slice(0, 6),
      coverCandidates,
      referer: 'https://baike.baidu.com/',
      sourceSiteUrl: obj.url || ''
    };
  }
  return null;
}

// ============================================================================
// 数据源 5：中文维基百科公开 API（补充经典文学与日轻）
// ============================================================================

async function searchZhWiki(queries, author) {
  for (const q of queries) {
    const searchUrl = `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=5&format=json`;
    const sr = await fetchTextSafe(searchUrl, { headers: { 'User-Agent': UA_BGM } });
    if (!sr.ok) continue;
    let hits = [];
    try {
      hits = JSON.parse(sr.text)?.query?.search || [];
    } catch {
      continue;
    }
    for (const h of hits.slice(0, 3)) {
      const sc = scoreMatch(queries, author, h.title, '');
      if (sc < 70) continue;
      const sumUrl = `https://zh.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(h.title)}`;
      const pr = await fetchTextSafe(sumUrl, { headers: { 'User-Agent': UA_BGM } });
      if (!pr.ok) continue;
      let page;
      try { page = JSON.parse(pr.text); } catch { continue; }
      const extract = String(page.extract || '').trim();
      if (!extract) continue;
      const isRelevant = /(小说|轻小说|文学|作家|出版|动画|游戏|剧本|科幻)/.test(extract) || (author && normText(extract).includes(normText(author)));
      if (!isRelevant) continue;
      const cov = page.originalimage?.source || page.thumbnail?.source || '';
      return {
        source: 'wikipedia',
        confidence: sc >= 85 ? 'high' : 'medium',
        score: sc,
        title: page.title || h.title,
        author: '',
        description: extract.slice(0, 1200),
        genres: [],
        coverCandidates: cov ? [cov] : [],
        referer: 'https://zh.wikipedia.org/',
        sourceSiteUrl: page.content_urls?.desktop?.page || ''
      };
    }
    await sleep(220);
  }
  return null;
}

// ============================================================================
// 单书综合刮削编排
// ============================================================================

async function scrapeSingleBook(book) {
  const hint = KNOWN_SEARCH_HINTS.get(book.title);
  const effectiveAuthor = (hint?.author || book.author || '').replace(/[（(][^()（）]*[)）]\s*$/g, '').trim();
  const queries = buildSearchQueries(book.title);

  const needCover = !book.hasCover;
  const needDesc = !book.description || book.description.length < 12;

  const pipeline = [];
  if (book.shelf === 'webnovel') {
    if (book.sourceSite === '起点') {
      pipeline.push(() => searchQidian(queries, effectiveAuthor));
      pipeline.push(() => searchBaiduBaike(queries, effectiveAuthor));
      pipeline.push(() => searchCiweimao(queries, effectiveAuthor));
    } else {
      pipeline.push(() => searchCiweimao(queries, effectiveAuthor));
      pipeline.push(() => searchQidian(queries, effectiveAuthor));
      pipeline.push(() => searchBaiduBaike(queries, effectiveAuthor));
    }
  } else if (book.shelf === 'lightnovel') {
    pipeline.push(() => searchBangumi(queries, effectiveAuthor, { types: [1, 2, 4], isLightNovel: true }));
    pipeline.push(() => searchBaiduBaike(queries, effectiveAuthor));
    pipeline.push(() => searchZhWiki(queries, effectiveAuthor));
  } else {
    // world / other
    pipeline.push(() => searchBaiduBaike(queries, effectiveAuthor));
    pipeline.push(() => searchBangumi(queries, effectiveAuthor, { types: [1], isLightNovel: false }));
    pipeline.push(() => searchZhWiki(queries, effectiveAuthor));
  }

  let bestMeta = null;
  let coverBuf = null;
  let coverUrlUsed = '';
  let coverSourceUsed = '';

  for (const runner of pipeline) {
    const res = await runner();
    if (!res) continue;

    if (!bestMeta) {
      bestMeta = res;
    } else {
      // 补齐缺漏字段（比如第一个源只有简介没封面，第二个源有封面）
      if ((!bestMeta.description || bestMeta.description.length < 20) && res.description) {
        bestMeta.description = res.description;
      }
      if ((!bestMeta.genres || bestMeta.genres.length === 0) && res.genres?.length) {
        bestMeta.genres = res.genres;
      }
      if (!bestMeta.author && res.author) {
        bestMeta.author = res.author;
      }
    }

    if (needCover && !coverBuf && Array.isArray(res.coverCandidates)) {
      for (const cu of res.coverCandidates) {
        const buf = await fetchImageBuffer(cu, res.referer);
        if (buf) {
          coverBuf = buf;
          coverUrlUsed = cu;
          coverSourceUsed = res.source;
          break;
        }
      }
    }

    const coverReady = !needCover || Boolean(coverBuf);
    const descReady = !needDesc || Boolean(bestMeta?.description && bestMeta.description.length >= 16);
    if (coverReady && descReady) break;
  }

  if (!bestMeta && !coverBuf && !hint) return null;

  return {
    coverBuf,
    coverUrlUsed,
    coverSourceUsed: coverSourceUsed || bestMeta?.source || '',
    description: bestMeta?.description || '',
    genres: bestMeta?.genres || [],
    author: bestMeta?.author || hint?.author || '',
    sourceSiteUrl: bestMeta?.sourceSiteUrl || '',
    confidence: bestMeta?.confidence || 'medium',
    source: bestMeta?.source || 'hint'
  };
}

// ============================================================================
// 主流程
// ============================================================================

async function main() {
  const args = process.argv.slice(2);
  const shelfArg = (args.find((a) => a.startsWith('--shelf=')) || '').split('=')[1] || '';
  const limitArg = Number((args.find((a) => a.startsWith('--limit=')) || '').split('=')[1] || 0);
  const force = args.includes('--force');
  const dryRun = args.includes('--dry-run');

  const cfg = JSON.parse(fs.readFileSync(path.join(PORTAL_ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (args.includes('--check-backup') || args.includes('--restore-backup')) {
    if (args.length !== 1) throw new Error('请单独运行备份检查或恢复命令。');
    const info = recoverBookMetadata(PORTAL_ROOT, cfg, { restore: args[0] === '--restore-backup' });
    const state = { healthy: '完整', invalid: '损坏', missing: '缺失' }[info.state];
    console.log('现有资料' + state + '，备份校验通过。备份版本时间 ' + info.updatedAtMs);
    if (info.restored) console.log('已恢复备份，请刷新文学书架。');
    return;
  }
  const store = readBookMetadataStore(PORTAL_ROOT, cfg);
  // 两次扫描可能间隔很久，各自重新确认挂载。备份命令不会走到这里。
  const scanCurrent = writeToDisk => scanBooksIndex({
    config: cfg, portalRoot: PORTAL_ROOT, writeToDisk,
    mounts: discoverWorkbenchMounts(cfg)
  });
  const idx = await scanCurrent(false);

  let targets = idx.books.filter((b) => !b.offline && ['webnovel', 'lightnovel', 'world'].includes(b.shelf));
  if (shelfArg) targets = targets.filter((b) => b.shelf === shelfArg);

  // 过滤出需要补刮的书籍（缺封面 或 缺简介，且未被用户手工锁定）
  targets = targets.filter((b) => {
    const existing = store.entries[b.workKey];
    if (existing && existing.manualLocked) return false;
    if (force) return true;
    const hasCov = b.hasCover || Boolean(existing?.coverHash);
    const hasDesc = Boolean((b.description && b.description.length >= 12) || (existing?.description && existing.description.length >= 12));
    return !hasCov || !hasDesc;
  });

  if (limitArg > 0) targets = targets.slice(0, limitArg);

  console.log(`[scrape-book-meta] 目标待补刮书目：${targets.length} 册 (shelf=${shelfArg || 'all'}, force=${force}, dryRun=${dryRun})`);
  if (targets.length === 0) {
    console.log('[scrape-book-meta] 当前没有需要补资料的在线书籍。');
    return;
  }

  let hitCover = 0;
  let hitDesc = 0;
  let unmatched = [];
  let processed = 0;
  const startedAt = Date.now();

  // 网络请求并发 3。每一册单独提交，不在网络请求期间持有资料锁。
  const CONCURRENCY = 3;
  let cursor = 0;
  let writeFailure;

  async function writeScrapedEntryWithRetry(workKey, patchFactory, options, maxRetries = 3) {
    for (let attempt = 0; ; attempt++) {
      try {
        return writeBookMetadataEntry(PORTAL_ROOT, workKey, patchFactory, options);
      } catch (err) {
        if (err?.code === 'BOOK_METADATA_LOCKED' && attempt < maxRetries) {
          await sleep(250 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  }

  async function worker() {
    while (!writeFailure) {
      const idxNow = cursor++;
      if (idxNow >= targets.length) break;
      const bk = targets[idxNow];
      try {
        const res = await scrapeSingleBook(bk);
        if (writeFailure) return;
        if (res && (res.coverBuf || res.description || res.author || res.genres?.length)) {
          const prev = store.entries[bk.workKey] || {};
          const addCover = Boolean(res.coverBuf && !bk.hasCover);
          const addDesc = Boolean(res.description && (!prev.description || res.description.length > prev.description.length));
          if (!dryRun) {
            const saved = await writeScrapedEntryWithRetry(bk.workKey, () => {
              const patch = {};
              if (addCover) {
                const cover = saveBookCoverToCache(PORTAL_ROOT, res.coverBuf, cfg);
                patch.coverHash = cover.hash;
                patch.coverExt = cover.ext;
                patch.coverSource = res.coverSourceUsed;
                patch.coverUrl = res.coverUrlUsed;
              }
              if (addDesc) patch.description = res.description.slice(0, 1800);
              if (res.genres?.length) patch.genres = normalizeBookGenres([...res.genres, ...(prev.genres || [])]);
              if (!bk.author && res.author) patch.author = res.author;
              if (res.sourceSiteUrl) patch.sourceSiteUrl = res.sourceSiteUrl;
              patch.confidence = res.confidence;
              return patch;
            }, { config: cfg, scrapedFrom: store });
            if (!saved) {
              unmatched.push({ shelf: bk.shelf, title: bk.title, reason: '资料已变更，保留当前版本' });
              continue;
            }
          }
          if (addCover) hitCover++;
          if (addDesc) hitDesc++;

          if (!bk.hasCover && !res.coverBuf) {
            unmatched.push({ shelf: bk.shelf, sourceSite: bk.sourceSite, title: bk.title, author: bk.author, reason: '有简介但缺封面', source: res.source });
          }
        } else {
          unmatched.push({ shelf: bk.shelf, sourceSite: bk.sourceSite, title: bk.title, author: bk.author, reason: '未匹配到高置信源' });
        }

      } catch (err) {
        if (String(err.code || '').startsWith('BOOK_METADATA_')) {
          writeFailure = err;
          return;
        }
        unmatched.push({ shelf: bk.shelf, sourceSite: bk.sourceSite, title: bk.title, author: bk.author, reason: `异常: ${err.message}` });
      } finally {
        processed++;
        if (processed % 12 === 0 || processed === targets.length) {
          const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
          console.log(`[进度 ${processed}/${targets.length}] 新封面:${hitCover} | 新简介:${hitDesc} | 未齐:${unmatched.length} | 耗时:${sec}s`);
        }
        if (!writeFailure) await sleep(180);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  if (writeFailure) throw writeFailure;

  if (!dryRun) {
    const reportPath = path.join(PORTAL_ROOT, 'docs', 'v26-scrape-report.json');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      totalTargeted: targets.length,
      hitCover,
      hitDesc,
      unmatchedCount: unmatched.length,
      unmatched
    }, null, 2), 'utf8');

    const rebuilt = await scanCurrent(true);
    const mainBooks = rebuilt.books.filter((b) => ['webnovel', 'lightnovel', 'world'].includes(b.shelf));
    const withCover = mainBooks.filter((b) => b.hasCover).length;
    const withDesc = mainBooks.filter((b) => b.description && b.description.length >= 10).length;
    console.log(`[完成] 主书架 ${mainBooks.length} 册 -> 有高清封面: ${withCover}/${mainBooks.length} (${(withCover/mainBooks.length*100).toFixed(1)}%) | 有简介: ${withDesc}/${mainBooks.length} (${(withDesc/mainBooks.length*100).toFixed(1)}%)`);
  }
}

main().catch((err) => {
  console.error('[scrape-book-meta] Fatal:', err);
  process.exit(1);
});
