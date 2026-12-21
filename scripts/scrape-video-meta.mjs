#!/usr/bin/env node
/**
 * 个人图书馆门户 V3.1 — 影视多源增量元数据与双画幅高清封面刮削工具（零第三方依赖）
 *
 * 职责与红线：
 * 1) 严格只读原视频文件与原盘目录，绝不向视频源目录写入、重命名或删除任何文件；
 * 2) 所有元数据与封面写入严格走 scripts/videos.mjs 单一入口（readVideoMetadataStore /
 *    saveVideoCoverToCache / writeVideoMetadataEntry），自动持有并发锁、维护 .bak 备份并尊重 manualLocked；
 * 3) 按画幅与分区精准分流，宁缺毋滥，严防误配与画幅错位：
 *    - --scope=works（2:3 竖版 poster：电影 / 电视剧 / 动漫，自动跳过 mediaKind !== 'work' 的说明夹）：
 *      * 动漫：Bangumi API v0 (type=2 动画专属) -> AniList GraphQL -> 中文维基+Wikidata+IMDb -> 百度百科
 *      * 电影/剧集：保留已有盘内高清 local-poster，缺漏项走 可选TMDB官方API -> Bangumi(type=2/6)
 *                  -> 中文维基+Wikidata+IMDb -> IMDb直查 -> TVMaze(剧集) -> 百度百科
 *      * 严格校验竖版高宽比（height/width >= 1.15）与魔数，拒绝横图冒充 2:3 海报；
 *    - --scope=bili（16:9 横版 landscape 且带 bvId，严格保留 BV 原始大小写）：
 *      * B 站公开只读接口（带礼貌限流、随机抖动、412/429 指数退避与风控熔断，断点续传跳过已有缓存）；
 *    - --scope=ffmpeg（所有仍缺封面的在线可播作品/视频）：
 *      * 调用 videos.mjs 的 extractVideoFrameCover 智能避黑帧抽取 16:9 高清封面落盘；
 *    - --scope=all：依次执行 works -> bili -> ffmpeg。
 * 4) 彻底脱敏、零硬编码私人路径或片单；支持环境变量 HTTPS_PROXY / --proxy 零依赖代理隧道与直连失败自动回退。
 *
 * 用法示例：
 *   node scripts/scrape-video-meta.mjs --scope=works
 *   node scripts/scrape-video-meta.mjs --scope=works --audit --audit-json=audit.json
 *   node scripts/scrape-video-meta.mjs --scope=bili --bili-delay=500
 *   node scripts/scrape-video-meta.mjs --scope=ffmpeg
 *   node scripts/scrape-video-meta.mjs --scope=works --only="片名关键词" --bgm-id=12345 --force
 *   node scripts/scrape-video-meta.mjs --check-backup | --restore-backup
 */

import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { discoverWorkbenchMounts, probeImageDimensionsFromBuffer } from './gallery.mjs';
import {
  MAX_VIDEO_AVATAR_UPLOAD_BYTES,
  MAX_VIDEO_COVER_UPLOAD_BYTES,
  detectVideoCoverFormat,
  extractVideoFrameCover,
  mergeVideoExternalMetadata,
  normalizeVideoGenres,
  normalizeVideoStringList,
  parseNfoXml,
  probeVideoMediaInfo,
  readVideoMetadataStore,
  recoverVideoMetadata,
  resolveFfmpegExe,
  resolveFfprobeExe,
  resolveSafeVideoAvatarFile,
  resolveSafeVideoCoverFile,
  resolveVideoMetaStoragePaths,
  resolveVideoWorkDiskPath,
  saveVideoAvatarFile,
  saveVideoCoverToCache,
  scanVideosIndex,
  writeVideoMetadataEntry,
  writeVideoMetadataStore
} from './videos.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORTAL_ROOT = path.resolve(__dirname, '..');

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_API = 'PersonalLibraryPortal/3.1 (https://github.com/personal-library-portal; local-personal-archive)';

// 常见本地代理端口（仅当直连发生网络错误且未显式禁用 --proxy=none 时按需探测回退）
const COMMON_LOCAL_PROXY_PORTS = [17890, 7890, 7897, 10809, 10808];

// 动漫/影视高信噪比清洗规则
const BGM_NOISE_TAGS = new Set([
  '日本', '中国', '美国', '法国', '英国', '韩国', '动画', '日本动画', '动漫', '番剧',
  'TV', 'OVA', 'OAD', 'WEB', 'SP', '剧场版', '电影', '短片', '完结', '连载中', '系列',
  '漫改', '漫画改', '轻改', '轻小说改', '小说改', '游戏改', '原创', '原创动画', 'GAL改',
  '补番', '待看', '未确定', '神作', '佳作', '童年', '经典', '名作', '催泪', '致郁',
  '京都动画', '京阿尼', '骨头社', '节操社', '动画工房', '芳文社', '飞碟社', '扳机社',
  '霸权社', '日升', '东映动画', '吉卜力', '新海诚', '宫崎骏', '今敏', '庵野秀明',
  'A-1Pictures', 'A-1 Pictures', 'BONES', 'J.C.STAFF', 'WIT STUDIO', 'MAPPA', 'TRIGGER',
  'CloverWorks', 'P.A.WORKS', 'MADHOUSE', 'SHAFT', 'ufotable', 'Production I.G',
  'SUNRISE', 'GAINAX', 'Studio Pierrot', 'SILVER LINK.', 'feel.', 'WHITE FOX',
  'LIDENFILMS', 'Doga Kobo', 'Kyoto Animation', 'Science SARU', 'Netflix', 'Bilibili'
]);

const ANILIST_GENRE_ZH = Object.freeze({
  Action: '动作',
  Adventure: '冒险',
  Comedy: '喜剧',
  Drama: '剧情',
  Ecchi: '福利',
  Fantasy: '奇幻',
  Horror: '恐怖',
  'Mahou Shoujo': '魔法少女',
  Mecha: '机战',
  Music: '音乐',
  Mystery: '悬疑',
  Psychological: '心理',
  Romance: '恋爱',
  'Sci-Fi': '科幻',
  'Slice of Life': '日常',
  Sports: '运动',
  Supernatural: '超自然',
  Thriller: '惊悚'
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// CLI 参数解析
// ============================================================================

export function parseCliArgs(argv = []) {
  const opts = {
    scope: 'works',
    scopeExplicit: false,
    section: '',
    dryRun: false,
    limit: 0,
    force: false,
    overwriteLocked: false,
    only: '',
    audit: false,
    auditJson: '',
    proxy: '',
    biliDelay: 450,
    concurrency: 0,
    fallbackFfmpeg: false,
    hintsPath: '',
    biliLog: '',
    bgmId: '',
    imdbId: '',
    anilistId: '',
    wikiTitle: '',
    baikeKey: '',
    coverUrl: '',
    useFfmpeg: false,
    seekSec: null,
    lock: false,
    noRescan: false,
    checkBackup: false,
    restoreBackup: false,
    enrich: false,
    enrichNfo: false,
    enrichBangumi: false,
    enrichAvatars: false,
    enrichBili: false,
    enrichFfprobe: false,
    ffprobeSections: [],
    avatarLimit: 8,
    help: false
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--overwrite-locked') opts.overwriteLocked = true;
    else if (arg === '--audit') opts.audit = true;
    else if (arg === '--fallback-ffmpeg') opts.fallbackFfmpeg = true;
    else if (arg === '--use-ffmpeg') opts.useFfmpeg = true;
    else if (arg === '--lock') opts.lock = true;
    else if (arg === '--no-rescan') opts.noRescan = true;
    else if (arg === '--check-backup') opts.checkBackup = true;
    else if (arg === '--restore-backup') opts.restoreBackup = true;
    else if (arg === '--enrich') opts.enrich = true;
    else if (arg === '--enrich-nfo') opts.enrichNfo = true;
    else if (arg === '--enrich-bangumi') opts.enrichBangumi = true;
    else if (arg === '--enrich-avatars') opts.enrichAvatars = true;
    else if (arg === '--enrich-bili') opts.enrichBili = true;
    else if (arg === '--enrich-ffprobe') opts.enrichFfprobe = true;
    else if (arg.startsWith('--ffprobe-sections=')) {
      const raw = arg.slice('--ffprobe-sections='.length);
      opts.ffprobeSections = [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
    } else if (arg.startsWith('--avatar-limit=')) {
      const n = Number(arg.slice('--avatar-limit='.length).trim());
      if (Number.isFinite(n)) {
        opts.avatarLimit = Math.max(0, Math.min(12, Math.floor(n)));
      }
    } else if (arg.startsWith('--scope=')) {
      opts.scope = arg.slice('--scope='.length).trim().toLowerCase();
      opts.scopeExplicit = true;
    } else if (arg.startsWith('--section=')) opts.section = arg.slice('--section='.length).trim().toLowerCase();
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(0, Math.floor(Number(arg.slice('--limit='.length)) || 0));
    else if (arg.startsWith('--only=')) opts.only = arg.slice('--only='.length).trim();
    else if (arg.startsWith('--audit-json=')) opts.auditJson = arg.slice('--audit-json='.length).trim();
    else if (arg.startsWith('--proxy=')) opts.proxy = arg.slice('--proxy='.length).trim();
    else if (arg.startsWith('--bili-delay=')) opts.biliDelay = Math.max(200, Math.floor(Number(arg.slice('--bili-delay='.length)) || 450));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Math.min(6, Math.floor(Number(arg.slice('--concurrency='.length)) || 1)));
    else if (arg.startsWith('--hints=')) opts.hintsPath = arg.slice('--hints='.length).trim();
    else if (arg.startsWith('--bili-log=')) opts.biliLog = arg.slice('--bili-log='.length).trim();
    else if (arg.startsWith('--bgm-id=')) opts.bgmId = arg.slice('--bgm-id='.length).trim();
    else if (arg.startsWith('--imdb-id=')) opts.imdbId = arg.slice('--imdb-id='.length).trim();
    else if (arg.startsWith('--anilist-id=')) opts.anilistId = arg.slice('--anilist-id='.length).trim();
    else if (arg.startsWith('--wiki-title=')) opts.wikiTitle = arg.slice('--wiki-title='.length).trim();
    else if (arg.startsWith('--baike-key=')) opts.baikeKey = arg.slice('--baike-key='.length).trim();
    else if (arg.startsWith('--cover-url=')) opts.coverUrl = arg.slice('--cover-url='.length).trim();
    else if (arg.startsWith('--seek=')) {
      const n = Number(arg.slice('--seek='.length));
      if (Number.isFinite(n) && n >= 0) opts.seekSec = n;
    }
  }

  if (opts.enrich) {
    opts.enrichNfo = true;
    opts.enrichBangumi = true;
    opts.enrichAvatars = true;
    opts.enrichBili = true;
    opts.enrichFfprobe = true;
  }

  if (!['works', 'bili', 'ffmpeg', 'all'].includes(opts.scope)) {
    throw new Error(`无效的 --scope 参数: "${opts.scope}"，仅支持 works | bili | ffmpeg | all`);
  }
  return opts;
}

function printHelp() {
  console.log(`
个人图书馆门户 V3.1 — 影视多源增量元数据与双画幅高清封面刮削工具

用法:
  node scripts/scrape-video-meta.mjs [选项]

核心作用域:
  --scope=works|bili|ffmpeg|all   刮削范围（默认 works）
      works  : 2:3 竖版作品（电影 / 电视剧 / 动漫，自动跳过说明夹）
      bili   : 带 BV 号的 16:9 横版视频（保留 BV 大小写，断点续传）
      ffmpeg : 仍缺封面的在线可播视频，智能避黑帧抽取 16:9 封面
      all    : 依次执行 works -> bili -> ffmpeg

常用选项:
  --section=movie|series|anime|collection|live|tech   仅处理指定分区
  --only=<workKey或关键词>        按 workKey/标题子串过滤（支持逗号分隔多条）
  --limit=N                       最多处理 N 条
  --dry-run                       演习模式（不写盘）
  --force                         重刮已有封面/简介条目（默认仍尊重 manualLocked）
  --overwrite-locked              允许覆盖 manualLocked=true 的条目
  --audit                         只读审计覆盖率、来源分布与宽高比异常（不联网）
  --audit-json=<path>             将审计明细导出为 JSON 文件
  --proxy=<url|none>              指定 HTTP 代理（默认读环境变量，直连失败自动探测）
  --bili-delay=<ms>               B 站接口最小请求间隔（默认 450ms）
  --concurrency=<N>               works/ffmpeg 并发数（bili 强制串行 1）
  --fallback-ffmpeg               works 全部在线源未命中时允许 ffmpeg 抽帧兜底
  --hints=<jsonPath>              外部自定义片名/外部ID映射 JSON 文件
  --no-rescan                     结束后跳过刷新 videos-index.json
  --check-backup                  只读校验 video-metadata.json 备份
  --restore-backup                从备份恢复缺失/损坏的 video-metadata.json

增量富化选项（V3.2，可单开或通过 --enrich 一键全开）:
  --enrich                        开启全部 5 项增量富化（nfo / bangumi / avatars / bili / ffprobe）
  --enrich-nfo                    只读导入盘内 fanart 与 NFO 详情并清洗旧英文标签
  --enrich-bangumi                按已有 Bangumi ID 限速补齐主创、声优、总集数与季度
  --enrich-avatars                安全下载并去重缓存演员/声优头像至 video-avatars/
  --enrich-bili                   对已有 BV 号增量补齐投稿日期、弹幕数、UP主与分P数
  --enrich-ffprobe                离线批量 ffprobe 媒体规格体检（支持指纹跳过与每25条落盘）
  --ffprobe-sections=<csv>        指定 ffprobe 体检分区，如 movie,series,anime,live,tech
  --avatar-limit=<N>              单作品最多缓存头像张数（默认 8，范围 0..12）

单条精准修正选项（配合 --only 使用）:
  --bgm-id=<id>                   直接按 Bangumi Subject ID 拉取
  --imdb-id=<ttID>                直接按 IMDb ID 拉取高清官封与基础信息
  --anilist-id=<id>               直接按 AniList ID 拉取
  --wiki-title=<title>            直接指定中文维基百科词条名
  --baike-key=<key>               直接指定百度百科词条名
  --cover-url=<url>               指定封面图 URL（须经魔数与画幅校验）
  --use-ffmpeg [--seek=<sec>]     强制使用本地 ffmpeg 抽帧作为封面
  --lock                          写入同时标记 manualLocked=true
`.trim());
}

// ============================================================================
// 零依赖 HTTP/HTTPS 请求层（支持直连 + HTTP CONNECT 代理隧道 + 域名礼貌限流）
// ============================================================================

function probeTcpPort(port, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.connect(port, host);
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.once('timeout', () => finish(false));
  });
}

// 国内直连优先域名（仅显式 --proxy 才走代理，避免随海外超时被误切至代理节点）
const DIRECT_PREFERRED_HOST_SUFFIXES = [
  'bilibili.com', 'hdslb.com', 'baidu.com', 'bcebos.com', 'douban.com', 'doubanio.com'
];

function isDirectPreferredHost(host) {
  const h = String(host || '').toLowerCase();
  return DIRECT_PREFERRED_HOST_SUFFIXES.some((suf) => h === suf || h.endsWith(`.${suf}`));
}

class NetworkClient {
  constructor({ proxyArg = '', biliDelayMs = 450 } = {}) {
    this.proxyDisabled = proxyArg.toLowerCase() === 'none';
    const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
    this.explicitProxy = !this.proxyDisabled && Boolean(proxyArg);
    this.proxyUrl = this.proxyDisabled ? '' : (proxyArg || envProxy);
    this.detectedProxyUrl = '';
    this.autoProbedProxy = false;
    this.proxyHosts = new Set();
    this.doubanTripped = false;
    this.hostQueues = new Map();
    this.hostMinDelay = new Map([
      ['api.bgm.tv', 300],
      ['lain.bgm.tv', 120],
      ['graphql.anilist.co', 680],
      ['zh.wikipedia.org', 550],
      ['en.wikipedia.org', 550],
      ['www.wikidata.org', 550],
      ['upload.wikimedia.org', 250],
      ['v3.sg.media-imdb.com', 320],
      ['m.media-amazon.com', 150],
      ['api.tvmaze.com', 350],
      ['baike.baidu.com', 420],
      ['movie.douban.com', 950],
      ['api.bilibili.com', Math.max(250, Number(biliDelayMs) || 450)],
      ['api.themoviedb.org', 260]
    ]);
  }

  getProxyForHost(host) {
    if (this.proxyDisabled) return '';
    if (this.explicitProxy && this.proxyUrl) return this.proxyUrl;
    if (isDirectPreferredHost(host)) return '';
    if (this.proxyUrl) return this.proxyUrl;
    if (this.proxyHosts.has(host) && this.detectedProxyUrl) return this.detectedProxyUrl;
    return '';
  }

  async detectFallbackProxy() {
    if (this.proxyDisabled || this.detectedProxyUrl || this.autoProbedProxy) return this.detectedProxyUrl;
    this.autoProbedProxy = true;
    for (const port of COMMON_LOCAL_PROXY_PORTS) {
      if (await probeTcpPort(port)) {
        this.detectedProxyUrl = `http://127.0.0.1:${port}`;
        console.log(`[net] 海外直连受阻，已自动探测并按需启用本机代理: ${this.detectedProxyUrl}`);
        return this.detectedProxyUrl;
      }
    }
    return '';
  }

  requestViaHttpProxy(targetUrlStr, proxyUrlStr, { method = 'GET', headers = {}, body = undefined, timeoutMs = 12000, maxRedirects = 5, maxBytes = 15 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      const proxy = new URL(proxyUrlStr);
      const target = new URL(targetUrlStr);
      const isHttps = target.protocol === 'https:';
      const targetPort = Number(target.port) || (isHttps ? 443 : 80);

      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };

      const bodyBuf = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
      const reqHeaders = {
        'Accept-Encoding': 'gzip, deflate, br',
        ...headers,
        Host: target.host
      };
      if (bodyBuf && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
        reqHeaders['Content-Length'] = String(bodyBuf.length);
      }

      const handleResponse = (res) => {
        const status = res.statusCode || 0;
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(loc, targetUrlStr).toString();
          const nextMethod = status === 303 ? 'GET' : method;
          const nextBody = status === 303 ? undefined : body;
          this.requestViaHttpProxy(nextUrl, proxyUrlStr, { method: nextMethod, headers, body: nextBody, timeoutMs, maxRedirects: maxRedirects - 1 })
            .then((r) => done(null, r), (e) => done(e));
          return;
        }
        const chunks = [];
        let total = 0;
        const limitBytes = Math.max(1024, Number(maxBytes) || (15 * 1024 * 1024));
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > limitBytes) {
            res.destroy(new Error('RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => done(err));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          } catch {}
          done(null, { ok: status >= 200 && status < 300, status, headers: res.headers, buffer: buf });
        });
      };

      if (!isHttps) {
        const req = http.request({
          host: proxy.hostname,
          port: Number(proxy.port) || 80,
          method,
          path: targetUrlStr,
          headers: reqHeaders,
          timeout: timeoutMs
        }, handleResponse);
        req.on('timeout', () => { req.destroy(new Error('PROXY_TIMEOUT')); });
        req.on('error', (err) => done(err));
        if (bodyBuf) req.write(bodyBuf);
        req.end();
        return;
      }

      const connectReq = http.request({
        host: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: { Host: `${target.hostname}:${targetPort}` },
        timeout: timeoutMs
      });

      connectReq.on('connect', (connectRes, socket) => {
        if (connectRes.statusCode !== 200) {
          socket.destroy();
          done(new Error(`PROXY_CONNECT_${connectRes.statusCode}`));
          return;
        }
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
          rejectUnauthorized: true
        });
        const req = https.request({
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method,
          headers: reqHeaders,
          createConnection: () => tlsSocket,
          timeout: timeoutMs
        }, handleResponse);
        req.on('timeout', () => { req.destroy(new Error('PROXY_HTTPS_TIMEOUT')); });
        req.on('error', (err) => done(err));
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      });
      connectReq.on('timeout', () => { connectReq.destroy(new Error('PROXY_CONNECT_TIMEOUT')); });
      connectReq.on('error', (err) => done(err));
      connectReq.end();
    });
  }

  async waitForHostSlot(urlStr) {
    let host = '';
    try { host = new URL(urlStr).hostname.toLowerCase(); } catch { return; }
    const minDelay = this.hostMinDelay.get(host) ?? 180;
    const jitter = host === 'api.bilibili.com' ? Math.floor(Math.random() * 180) : Math.floor(Math.random() * 40);
    const prev = this.hostQueues.get(host) || { tail: Promise.resolve(), nextAt: 0 };
    const slot = prev.tail.then(async () => {
      const wait = prev.nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      prev.nextAt = Date.now() + minDelay + jitter;
    });
    prev.tail = slot.catch(() => {});
    this.hostQueues.set(host, prev);
    await slot;
  }

  async requestRaw(urlStr, { method = 'GET', headers = {}, body = undefined, timeoutMs = 10000, maxRetries = 2 } = {}) {
    let host = '';
    try { host = new URL(urlStr).hostname.toLowerCase(); } catch {}
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.waitForHostSlot(urlStr);
      const activeProxy = this.getProxyForHost(host);
      try {
        let result;
        if (activeProxy) {
          result = await this.requestViaHttpProxy(urlStr, activeProxy, { method, headers, body, timeoutMs });
        } else {
          const res = await fetch(urlStr, {
            method,
            headers,
            body,
            redirect: 'follow',
            signal: AbortSignal.timeout(timeoutMs)
          });
          const arr = await res.arrayBuffer();
          const hdrObj = {};
          res.headers.forEach((v, k) => { hdrObj[k.toLowerCase()] = v; });
          result = { ok: res.ok, status: res.status, headers: hdrObj, buffer: Buffer.from(arr) };
        }

        // 遇到 429 / 503 安全指数退避（绝不绕过验证码/WAF）
        if ((result.status === 429 || result.status === 503 || result.status >= 500) && attempt < maxRetries) {
          const retryAfter = Number(result.headers['retry-after'] || 0);
          const backoffMs = retryAfter > 0
            ? Math.min(15000, retryAfter * 1000)
            : (result.status === 429 ? 2500 * (attempt + 1) : 800 * (attempt + 1));
          await sleep(backoffMs);
          continue;
        }
        return result;
      } catch (err) {
        if (!activeProxy && !this.proxyDisabled && host && !isDirectPreferredHost(host)) {
          const detected = await this.detectFallbackProxy();
          if (detected && attempt < maxRetries) {
            this.proxyHosts.add(host);
            continue;
          }
        }
        if (attempt < maxRetries) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        return { ok: false, status: 0, headers: {}, buffer: Buffer.alloc(0), error: err?.message || String(err) };
      }
    }
    return { ok: false, status: 0, headers: {}, buffer: Buffer.alloc(0), error: 'EXHAUSTED' };
  }

  async fetchJson(urlStr, opts = {}) {
    const r = await this.requestRaw(urlStr, opts);
    if (!r.ok) return { ok: false, status: r.status, data: null, text: r.buffer.toString('utf8').slice(0, 300), error: r.error || '' };
    const text = r.buffer.toString('utf8');
    try {
      return { ok: true, status: r.status, data: JSON.parse(text), text };
    } catch {
      return { ok: false, status: r.status, data: null, text: text.slice(0, 300), error: 'INVALID_JSON' };
    }
  }

  async fetchImageBuffer(urlStr, { referer = '', expectedAspect = 'poster' } = {}) {
    if (!urlStr || !/^https?:\/\//i.test(urlStr)) return null;
    const headers = {
      'User-Agent': UA_DESKTOP,
      Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8'
    };
    if (referer) headers.Referer = referer;
    const r = await this.requestRaw(urlStr, { headers, timeoutMs: 15000, maxRetries: 2 });
    if (!r.ok || r.buffer.length < 1500) return null;
    const fmt = detectVideoCoverFormat(r.buffer);
    if (!fmt) return null;
    const dims = probeImageDimensionsFromBuffer(r.buffer) || { width: 0, height: 0 };
    if (!validateCoverAspect(dims.width, dims.height, expectedAspect)) {
      return null;
    }
    return {
      buffer: r.buffer,
      width: dims.width,
      height: dims.height,
      ext: fmt.ext,
      url: urlStr
    };
  }
}

// ============================================================================
// 头像安全下载（SSRF 防护：HTTPS + 常见公开图床 + 公网 IP 校验 + 手动重定向逐跳复核）
// ============================================================================

const ALLOWED_AVATAR_HOST_SUFFIXES = Object.freeze([
  'bgm.tv',
  'chii.in',
  'tmdb.org',
  'media-amazon.com',
  'media-imdb.com',
  'imdb.com',
  'wikimedia.org',
  'doubanio.com',
  'anilist.co',
  'hdslb.com',
  'tvmaze.com',
  'thetvdb.com',
  'fanart.tv',
  'gravatar.com'
]);

export function isPrivateOrLoopbackIp(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  if (raw === 'localhost' || raw.endsWith('.localhost')) return true;
  if (raw.startsWith('::ffff:')) return isPrivateOrLoopbackIp(raw.slice(7));
  const ipVer = net.isIP(raw);
  if (ipVer === 4) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ipVer === 6) {
    if (raw === '::' || raw === '::1') return true;
    if (/^(fc|fd|fe[89ab])[0-9a-f]/i.test(raw)) return true;
    return false;
  }
  return true;
}

function isAllowedAvatarHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return ALLOWED_AVATAR_HOST_SUFFIXES.some((suf) => h === suf || h.endsWith(`.${suf}`));
}

export async function assertSafeAvatarUrl(rawUrl, { lookupFn = null, allowAnyPublicHost = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('无效的头像链接格式');
  }
  if (u.protocol !== 'https:') {
    throw new Error('头像下载仅允许 HTTPS 链接');
  }
  if (u.username || u.password) {
    throw new Error('禁止含凭据的头像链接');
  }
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('禁止访问本机或内网域名');
  }
  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) throw new Error('禁止访问私网或回环 IP 地址');
    if (!allowAnyPublicHost) throw new Error('头像下载仅允许常见公开图床域名');
    return u;
  }
  if (!allowAnyPublicHost && !isAllowedAvatarHost(host)) {
    throw new Error(`非受信任公开图床域名: ${host}`);
  }
  const resolver = lookupFn || ((h) => dns.lookup(h, { all: true }));
  let addrs = [];
  try {
    addrs = await resolver(host);
  } catch {
    throw new Error(`无法解析头像域名: ${host}`);
  }
  if (!Array.isArray(addrs) || !addrs.length || addrs.some((a) => isPrivateOrLoopbackIp(a?.address || a))) {
    throw new Error('头像域名解析到私网或回环地址，已拦截');
  }
  return u;
}

export async function fetchSafeAvatarBuffer(rawUrl, {
  netClient = null,
  maxBytes = MAX_VIDEO_AVATAR_UPLOAD_BYTES,
  maxRedirects = 3,
  timeoutMs = 12000,
  lookupFn = null,
  fetchFn = null,
  allowAnyPublicHost = false
} = {}) {
  let currentUrl = String(rawUrl || '').trim();
  if (currentUrl.startsWith('//')) currentUrl = `https:${currentUrl}`;
  else if (/^http:\/\//i.test(currentUrl)) currentUrl = currentUrl.replace(/^http:\/\//i, 'https://');

  const limit = Math.min(MAX_VIDEO_AVATAR_UPLOAD_BYTES, Math.max(1024, Number(maxBytes) || MAX_VIDEO_AVATAR_UPLOAD_BYTES));
  const headers = {
    'User-Agent': UA_DESKTOP,
    Accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8'
  };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = await assertSafeAvatarUrl(currentUrl, { lookupFn, allowAnyPublicHost });
    const host = parsed.hostname.toLowerCase();
    const reqHeaders = { ...headers };
    if (host.endsWith('bgm.tv') || host.endsWith('chii.in')) reqHeaders.Referer = 'https://bgm.tv/';
    else if (host.endsWith('hdslb.com')) reqHeaders.Referer = 'https://www.bilibili.com/';

    if (netClient) await netClient.waitForHostSlot(parsed.toString());

    const activeProxy = (!fetchFn && netClient) ? netClient.getProxyForHost(host) : '';
    let status = 0;
    let location = '';
    let buf = null;

    if (activeProxy) {
      const r = await netClient.requestViaHttpProxy(parsed.toString(), activeProxy, {
        method: 'GET',
        headers: reqHeaders,
        timeoutMs,
        maxRedirects: 0,
        maxBytes: limit
      });
      status = r.status;
      location = String(r.headers?.location || '');
      buf = r.buffer;
    } else {
      const doFetch = fetchFn || fetch;
      let res;
      try {
        res = await doFetch(parsed.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: reqHeaders,
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (err) {
        if (!fetchFn && netClient && !netClient.proxyDisabled && !isDirectPreferredHost(host)) {
          const detected = await netClient.detectFallbackProxy();
          if (detected) {
            netClient.proxyHosts.add(host);
            const r = await netClient.requestViaHttpProxy(parsed.toString(), detected, {
              method: 'GET',
              headers: reqHeaders,
              timeoutMs,
              maxRedirects: 0,
              maxBytes: limit
            });
            status = r.status;
            location = String(r.headers?.location || '');
            buf = r.buffer;
            res = null;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      if (res) {
        status = res.status;
        location = String(res.headers.get('location') || '');
        if (!(status >= 300 && status < 400)) {
          if (!res.ok) throw new Error(`头像下载失败 HTTP ${status}`);
          const contentLen = Number(res.headers.get('content-length') || 0);
          if (contentLen > limit) throw new Error('头像超过 4 MB 上限');
          if (res.body?.getReader) {
            const reader = res.body.getReader();
            const chunks = [];
            let total = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.byteLength;
              if (total > limit) {
                try { await reader.cancel(); } catch {}
                throw new Error('头像超过 4 MB 上限');
              }
              chunks.push(Buffer.from(value));
            }
            buf = Buffer.concat(chunks, total);
          } else {
            buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > limit) throw new Error('头像超过 4 MB 上限');
          }
        }
      }
    }

    if (status >= 300 && status < 400) {
      if (!location || hop >= maxRedirects) throw new Error('头像重定向无效或次数过多');
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    if (!buf || buf.length < 64 || !detectVideoCoverFormat(buf)) {
      throw new Error('头像文件魔数校验失败或体积过小');
    }
    return buf;
  }
  throw new Error('头像重定向次数过多');
}

export async function cacheCastAvatars(castCandidates = [], existingCast = [], {
  portalRoot = PORTAL_ROOT,
  config = null,
  netClient = null,
  avatarLimit = 8,
  dryRun = false,
  urlCache = null,
  fetchAvatarFn = null
} = {}) {
  const maxAvatars = Math.max(0, Math.min(12, Math.floor(Number(avatarLimit ?? 8))));
  const existingByName = new Map();
  for (const item of Array.isArray(existingCast) ? existingCast : []) {
    const key = String(item?.name || '').trim().toLowerCase();
    if (!key) continue;
    if (item.avatarHash && item.avatarExt) {
      const okFile = resolveSafeVideoAvatarFile(portalRoot, item.avatarHash, item.avatarExt, config);
      if (okFile) existingByName.set(key, { avatarHash: item.avatarHash, avatarExt: item.avatarExt });
    }
  }

  const out = [];
  let cachedCount = 0;
  let downloaded = 0;
  let reused = 0;
  let failed = 0;
  const doFetch = fetchAvatarFn || ((url) => fetchSafeAvatarBuffer(url, { netClient }));

  for (const raw of Array.isArray(castCandidates) ? castCandidates : []) {
    const name = String(raw?.name || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 80);
    if (!name) continue;
    const role = String(raw?.role || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 120);
    const entry = { name, role };
    const nameKey = name.toLowerCase();

    const prevSaved = existingByName.get(nameKey);
    if (prevSaved) {
      entry.avatarHash = prevSaved.avatarHash;
      entry.avatarExt = prevSaved.avatarExt;
      cachedCount++;
      reused++;
      out.push(entry);
      continue;
    }

    const avatarUrl = String(raw?.avatarUrl || '').trim();
    if (avatarUrl && cachedCount < maxAvatars && !dryRun) {
      if (urlCache && urlCache.has(avatarUrl)) {
        const hit = urlCache.get(avatarUrl);
        if (hit) {
          entry.avatarHash = hit.hash;
          entry.avatarExt = hit.ext;
          cachedCount++;
          reused++;
        } else {
          failed++;
        }
      } else {
        try {
          const buf = await doFetch(avatarUrl);
          const saved = saveVideoAvatarFile(portalRoot, buf, config);
          entry.avatarHash = saved.hash;
          entry.avatarExt = saved.ext;
          cachedCount++;
          downloaded++;
          if (urlCache) urlCache.set(avatarUrl, { hash: saved.hash, ext: saved.ext });
        } catch {
          failed++;
          if (urlCache) urlCache.set(avatarUrl, null);
        }
      }
    }
    out.push(entry);
  }
  return { cast: out, downloaded, reused, failed };
}

// ============================================================================
// 标题清洗、目录线索嗅探与候选打分（纯通用算法，零私有片单）
// ============================================================================

export function normVideoTitle(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[—–\-_~·•.,，。！!？?:：;；'"“”‘’()（）【】\[\]《》「」『』/／\\|★☆♥♪]+/g, '')
    .replace(/\s+/g, '');
}

export function cleanDescriptionText(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\[\d{1,3}\]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 1800);
}

/**
 * 校验下载到的封面图宽高比是否符合目标画幅：
 * - poster（2:3 竖版）：要求 height > width 且 height/width >= 1.15（兼容 2:3=1.50 与日系 BD 1.25~1.55，严拒横图与方图）
 * - landscape（16:9 横版）：要求 width >= 160 && height >= 90 且 width >= height * 0.9
 */
export function validateCoverAspect(width, height, expectedAspect = 'poster') {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w < 140 || h < 140) {
    if (expectedAspect === 'landscape' && w >= 160 && h >= 90) return true;
    return false;
  }
  if (expectedAspect === 'poster') {
    const ratio = h / w;
    return w >= 150 && h >= 200 && ratio >= 1.15 && ratio <= 2.2;
  }
  return w >= 160 && h >= 90;
}

/**
 * 优化部分公开图床 URL（如 Amazon/IMDb 原图可能高达 3000px / 3MB，优先拉 800px 宽高清版并保留原图作回退）
 */
export function optimizePosterUrls(urls = []) {
  const out = [];
  const push = (u) => {
    if (!u || typeof u !== 'string') return;
    let clean = u.trim();
    if (clean.startsWith('//')) clean = `https:${clean}`;
    else if (clean.startsWith('http://')) clean = `https://${clean.slice(7)}`;
    if (/^https:\/\//i.test(clean) && !out.includes(clean)) out.push(clean);
  };
  for (const raw of urls) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (/m\.media-amazon\.com\/images\/M\/.+\._V1_\.(jpg|jpeg|png)$/i.test(trimmed)) {
      push(trimmed.replace(/\._V1_\.(jpg|jpeg|png)$/i, '._V1_UX800_.$1'));
      push(trimmed);
    } else {
      push(trimmed);
    }
  }
  return out;
}

/**
 * 从作品文件夹顶层文件名/子目录名中只读提取压制组隐藏的原名与年份线索（纯通用规则，零硬编码）
 */
export function extractCluesFromDirNames(childNames = []) {
  const altTitles = [];
  let year = 0;
  let hintMedia = ''; // 'ova' | 'movie' | 'tv' | ''

  const pushTitle = (raw) => {
    let t = String(raw || '')
      .replace(/\.(mkv|mp4|avi|iso|m2ts|ts|flac|ass|srt|7z|zip|rar|torrent|txt|docx?|nfo|jpg|png)$/i, '')
      .replace(/\b(1080p|2160p|720p|480p|4k|uhd|bdrip|webrip|web-dl|remux|bdmv|dvdrip|hevc|avc|x264|x265|ma10p|hi10p|10bit|flac|aac|opus|ac3|truehd[\d.]*|dolby\s*vision|dual\s*audio|multi-audio|multi-subs|ensub|subs?|raws|fin|tv全集|原盘|中字|简繁日|双语|外挂|特效|字幕|国语|英语|粤语)\b/gi, ' ')
      .replace(/[\[\(【（][^\]\)】）]{0,60}(?:1080p|2160p|720p|480p|bdrip|webrip|remux|hevc|x264|x265|flac|aac|opus|ma10p|10bit|subs?|raws|studio|sub|db|vcb|kissaten|ank|snow|dbd|chsck|lp|feibanyama|sgnb|geekart|合集|全集|原盘|字幕|国语|英语|配音|特典)[^\]\)】）]{0,60}[\]\)】）]/gi, ' ')
      .replace(/^\[[^\]]{1,40}\]\s*[-—–]?\s*/g, '')
      .replace(/\s*\[[^\]]{1,40}\]\s*$/g, '')
      .replace(/\b(?:vol\.?\s*\d+|s\d{1,2}(?:e\d{1,3})?|\d{2}-\d{2}|ep?\d{1,3})\b/gi, ' ')
      .replace(/[_\s]+/g, ' ')
      .replace(/^[\s\-—–.·,:：]+|[\s\-—–.·,:：]+$/g, '')
      .trim();
    if (!t || t.length < 2 || t.length > 80) return;
    // 跳过极短纯拉丁词（<=3 字母，如歌手名/压制组简写，极易撞名无关新番）
    if (/^[A-Za-z]{1,3}$/.test(t)) return;
    if (/^(\d+|season\s*\d+|disc\s*\d+|sp\d*|ova|cd\d*|bd\d*|国语|中字|剧场版|正片|特典|介绍|观看顺序)$/i.test(t)) return;
    if (/^\d+\s*-\s*\d+$/.test(t)) return;
    if (!altTitles.includes(t)) altTitles.push(t);
  };

  for (const rawName of childNames.slice(0, 8)) {
    const s = String(rawName || '').trim();
    if (!s || /^e?[0-9a-f]{32,40}\./i.test(s)) continue;
    if (/\.(txt|docx?|nfo|jpg|jpeg|png|webp|torrent|7z|zip|rar|srt|ass|xml)$/i.test(s)) continue;
    // 跳过明显的主题曲 / KTV / MV 附带文件，防止歌手名抢占作品线索
    if (/(?:主题曲|原唱版|片头曲|片尾曲|\bktv\b|\bost\b|\bop\d?\b|\bed\d?\b)/i.test(s)) continue;

    // 探测年份 [1994] / (1981) / 1998
    if (!year) {
      const ym = s.match(/(?:^|[^0-9])((?:19[3-9]\d|20[0-2]\d))(?:$|[^0-9])/);
      if (ym) year = Number(ym[1]);
    }
    if (!hintMedia) {
      if (/(?:^|[^A-Za-z0-9])ova(?:$|[^A-Za-z0-9])/i.test(s)) hintMedia = 'ova';
      else if (/剧场版|(?:^|[^A-Za-z0-9])movie(?:$|[^A-Za-z0-9])/i.test(s)) hintMedia = 'movie';
      else if (/(?:^|[^A-Za-z0-9])tv(?:$|[^A-Za-z0-9])|第一季|season\s*1/i.test(s)) hintMedia = 'tv';
    }

    // 剥离扩展名与常见压制组标签
    let cleaned = s.replace(/\.(mkv|mp4|avi|iso|m2ts|ts)$/i, '');
    // 先检查括号里有没有明确日文/英文副名（如 "(おいら宇宙の探鉱夫)" / "(Serial Experiments Lain)"）
    for (const m of cleaned.matchAll(/[（(]([^()（）]{3,60})[)）]/g)) {
      const inner = m[1].trim();
      if (!/1080p|2160p|720p|bdrip|webrip|remux|hevc|x264|flac|aac|ensub|subs?/i.test(inner)) {
        pushTitle(inner);
      }
    }
    // 去掉所有方括号标签和圆括号技术信息
    let mainPart = cleaned
      .replace(/\[[^\]]+\]/g, ' ')
      .replace(/[（(][^()（）]*(?:1080p|2160p|720p|480p|bdrip|webrip|remux|hevc|x264|flac|aac|ensub|法国|日本|美国|导演|国配|原盘)[^()（）]*[)）]/gi, ' ')
      .replace(/[（(][^()（）]{2,60}[)）]/g, ' ')
      .trim();

    // 拆解 "英文名_中文名" 或 "中文名 英文名"
    if (mainPart.includes('_')) {
      for (const seg of mainPart.split('_')) pushTitle(seg);
    } else {
      pushTitle(mainPart);
      // 如果中英混排（如 "高分少女 第一季 High Score Girlハイスコアガール"），提取纯拉丁与纯日文假名段
      const latinM = mainPart.match(/[A-Za-z][A-Za-z0-9'’:&☆\- ]{3,50}/);
      if (latinM) pushTitle(latinM[0]);
      const kanaM = mainPart.match(/[\u3040-\u30ff][\u3040-\u30ff\u4e00-\u9fff☆・\s]{2,40}/);
      if (kanaM) pushTitle(kanaM[0]);
    }

    // 对于 "[SGNB-239][夺宝奇兵 Raiders of the Lost Ark 1981]" 这类方括号含片名的情况
    for (const bm of cleaned.matchAll(/\[([^\]]{4,70})\]/g)) {
      const seg = bm[1].trim();
      if (/1080p|2160p|720p|480p|bdrip|webrip|remux|hevc|x264|x265|ma10p|flac|aac|opus|raws|studio|sub|全集|字幕|国配|原盘|菜单|特效|sgnb|dbd|vcb|ank|snow|chsck|lp|feibanyama/i.test(seg)) continue;
      const latinInside = seg.match(/[A-Za-z][A-Za-z0-9'’:&\- ]{4,50}/);
      if (latinInside) pushTitle(latinInside[0]);
      else pushTitle(seg);
    }
  }

  return { altTitles: altTitles.slice(0, 6), year, hintMedia };
}

function readTopLevelChildNames(work, { config, mounts }) {
  if (!work || work.entryKind !== 'dir' || work.offline) return [];
  const resolved = resolveVideoWorkDiskPath(work.diskUid, work.relPath, { config, mounts });
  if (!resolved?.absPath) return [];
  try {
    return fs.readdirSync(resolved.absPath).slice(0, 12);
  } catch {
    return [];
  }
}

/**
 * 构建优先级有序的多候选查询词（兼容括号双译名、中英混排、季号尾缀与目录线索）
 */
export function buildVideoSearchQueries(work, clues = { altTitles: [] }, hint = null) {
  const queries = [];
  const pushQ = (v) => {
    const clean = String(v || '').replace(/\s+/g, ' ').trim();
    if (clean && clean.length >= 2 && !queries.includes(clean)) queries.push(clean);
  };

  if (hint?.query) pushQ(hint.query);
  if (hint?.originalTitle) pushQ(hint.originalTitle);
  if (work.originalTitle) pushQ(work.originalTitle);

  const base = String(work.cleanTitle || work.title || work.rawName || '').trim();
  // 去掉括号内并列译名、末尾季号（S1 / 第一季 / Season 1）
  const noParens = base
    .replace(/[（(][^()（）]{1,40}[)）]\s*$/g, '')
    .replace(/\s*(?:S0?1|Season\s*0?1|第一季|第1季)\s*$/i, '')
    .trim();

  pushQ(noParens);

  // 提取括号内并列别名（如 "爆漫王（食梦者）" -> "食梦者"；"玲音（Lain）" -> "Lain"）
  for (const m of base.matchAll(/[（(]([^()（）]{2,40})[)）]/g)) {
    const inner = m[1].trim();
    if (!/^\d{4}$/.test(inner) && !/^(?:连载|完结|未完成|国语|英语|字幕|原盘)/.test(inner)) {
      pushQ(inner);
    }
  }

  // 若主标题是中英/中法混排（如 "起飞 L'envol"），拆分出纯外文段和纯中文段
  const latinSeg = noParens.match(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9'’:&☆\- ]{2,48}/);
  const zhSeg = noParens.match(/[\u4e00-\u9fff][\u4e00-\u9fff0-9：:—–·\s]{1,40}/);
  if (latinSeg && zhSeg) {
    pushQ(latinSeg[0].trim());
    pushQ(zhSeg[0].trim());
  }

  // 目录文件名嗅探出的日/英文原名线索（高价值！）
  for (const alt of clues?.altTitles || []) {
    pushQ(alt);
  }

  pushQ(base);
  return queries.slice(0, 7);
}

const SEQUEL_OR_SPINOFF_RE = /(?:第二季|第2季|第三季|第3季|第四季|第4季|第五季|第5季|2期|3期|4期|Ⅱ期|Ⅲ期|season\s*[2-9]|2nd\s*season|3rd\s*season|4th\s*season|\bs[2-9]\b|续篇|续集|剧场版|电影版|总集篇|特别篇|番外篇|迷你动画|小剧场|短篇集|\bova\b|\boad\b|\bsp\b|\bpv\b|广播剧|特典|朗读剧|live\s*stage|舞台剧|重制版|after\s*story|part\s*[2-9])/i;
const NEW_REBOOT_RE = /(?:^|[\s\-—])(?:新|new)(?:$|[\s\-—\u4e00-\u9fffA-Za-z])/i;

function lcsLength(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0 || m > 64 || n > 64) return 0;
  const dp = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) {
    let prev = 0;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      if (ca === b.charCodeAt(j - 1)) dp[j] = prev + 1;
      else if (dp[j - 1] > dp[j]) dp[j] = dp[j - 1];
      prev = tmp;
    }
  }
  return dp[n];
}

/**
 * 计算候选条目与目标作品的匹配分（0~100），严格防误配、防续季/OVA 顶替首季、防跨年代撞名
 */
export function scoreVideoCandidate({
  targetQueries = [],
  targetCleanTitle = '',
  targetYear = 0,
  targetSection = 'anime',
  hintMedia = '',
  candNames = [],
  candYear = 0,
  candPlatform = '',
  candTags = [],
  candVotes = 0
}) {
  const normCandNames = candNames.map((n) => normVideoTitle(n)).filter(Boolean);
  if (normCandNames.length === 0) return 0;

  let bestTitleScore = 0;
  for (let qi = 0; qi < targetQueries.length; qi++) {
    const nq = normVideoTitle(targetQueries[qi]);
    if (!nq) continue;
    for (const nc of normCandNames) {
      let sc = 0;
      if (nq === nc) {
        sc = 92;
      } else if (nc.startsWith(nq) || nq.startsWith(nc)) {
        const ratio = Math.min(nq.length, nc.length) / Math.max(nq.length, nc.length);
        if (ratio >= 0.72) sc = Math.round(78 + ratio * 12);
        else if (ratio >= 0.45 && Math.min(nq.length, nc.length) >= 3) sc = Math.round(64 + ratio * 16);
        else if (Math.min(nq.length, nc.length) >= 4) sc = 60;
      } else if (nc.includes(nq) || nq.includes(nc)) {
        const ratio = Math.min(nq.length, nc.length) / Math.max(nq.length, nc.length);
        if (ratio >= 0.6) sc = Math.round(70 + ratio * 14);
        else if (Math.min(nq.length, nc.length) >= 4) sc = Math.round(56 + ratio * 14);
      } else if (nq.length >= 4 && nc.length >= 4) {
        // 容忍中文常见 1~2 字异译（如 利/莉、超辉夜姬/超时空辉夜姬），必须有序公共子序列占比高
        const lcs = lcsLength(nq, nc);
        const maxRatio = lcs / Math.max(nq.length, nc.length);
        const minRatio = lcs / Math.min(nq.length, nc.length);
        if (maxRatio >= 0.75 && lcs >= 4) {
          sc = Math.round(68 + maxRatio * 14);
        } else if (minRatio === 1 && lcs >= 4 && maxRatio >= 0.6) {
          sc = Math.round(64 + maxRatio * 14);
        }
      }
      // 前置主查询词略微加权
      if (qi === 0 && sc >= 70) sc += 2;
      if (sc > bestTitleScore) bestTitleScore = sc;
    }
  }

  if (bestTitleScore < 52) return bestTitleScore;

  let total = bestTitleScore;

  // 1) 年份核验（强锚点，彻底拦截跨年代撞名与无年份冷门短片冒充）
  if (targetYear >= 1920) {
    if (candYear >= 1920) {
      const diff = Math.abs(targetYear - candYear);
      if (diff === 0) total += 16;
      else if (diff === 1) total += 10;
      else if (diff <= 3) total += 2;
      else if (diff >= 10) total -= 45;
      else if (diff >= 5) total -= 26;
    } else {
      total -= 22;
    }
  }

  // 2) "新 xxx" / "New xxx" 显式新作标记强区分（如《新 吊带袜天使》vs 老版《吊带袜天使》）
  const targetWantsNew = /^(?:新[\s·]|new\s)/i.test(targetCleanTitle.trim());
  const candHasNew = candNames.some((n) => NEW_REBOOT_RE.test(String(n || '').trim()));
  if (targetWantsNew) {
    if (candHasNew) total += 16;
    else total -= 24;
  } else if (candHasNew && !targetWantsNew) {
    total -= 14;
  }

  // 3) 防止 OVA / 剧场版 / 第2季 / SP / 总集篇 抢占首季正片（除非目标明确是电影或线索为 OVA）
  const targetExplicitSpecial = SEQUEL_OR_SPINOFF_RE.test(targetCleanTitle);
  const candIsSpecial = candNames.some((n) => SEQUEL_OR_SPINOFF_RE.test(String(n || '')));
  const platLow = String(candPlatform || '').toLowerCase();

  if (targetSection === 'movie') {
    if (platLow.includes('剧场版') || platLow === 'movie' || candTags.includes('剧场版')) total += 10;
    else if (platLow === 'tv' || platLow === 'tvseries') total -= 12;
  } else if (targetSection === 'anime') {
    if (hintMedia === 'ova') {
      if (platLow === 'ova' || candTags.includes('OVA')) total += 10;
    } else if (!targetExplicitSpecial) {
      if (candIsSpecial) total -= 16;
      if (platLow === 'tv') total += 6;
      else if (platLow === '剧场版' || platLow === 'movie') total -= 10;
      else if (platLow === 'ova' || platLow === 'oad') total -= 8;
    }
  } else if (targetSection === 'series') {
    if (platLow === 'tv' || platLow === 'tvseries' || platLow === 'tvminiseries' || platLow.includes('剧')) total += 8;
    else if (platLow === 'movie' && !targetExplicitSpecial) total -= 10;
  }

  // 4) 热度温和决胜（避免极冷门同人/无名衍生条目打败主条目）
  if (candVotes >= 1000) total += 5;
  else if (candVotes >= 200) total += 3;
  else if (candVotes >= 30) total += 1;
  else if (candVotes > 0 && candVotes < 15 && targetYear >= 1920 && !candYear) total -= 10;

  return Math.max(0, Math.min(100, Math.round(total)));
}

// ============================================================================
// 数据源 1：Bangumi 番组计划 API v0（动漫核心 + 动画电影/三次元补充）
// ============================================================================

function extractBangumiGenres(tags = []) {
  const out = [];
  for (const t of tags || []) {
    const name = String(t?.name || '').trim();
    if (!name || name.length < 2 || name.length > 8) continue;
    if (/^\d{4}/.test(name)) continue;
    if (BGM_NOISE_TAGS.has(name)) continue;
    if (/公司|社$|动画制作|监督|声优|改编|文库|连载|月番|年\d+月/.test(name)) continue;
    if (!/[\u4e00-\u9fff]/.test(name)) continue;
    out.push(name);
    if (out.length >= 6) break;
  }
  return normalizeVideoGenres(out);
}

function parseYearFromDate(dateStr) {
  const m = String(dateStr || '').match(/^((?:19|20)\d{2})/);
  return m ? Number(m[1]) : 0;
}

function extractBangumiInfoboxList(infobox = [], keys = []) {
  const out = [];
  for (const item of infobox || []) {
    const k = String(item?.key || '').trim();
    if (!keys.includes(k)) continue;
    if (typeof item.value === 'string') {
      for (const seg of item.value.split(/[、，,/]+/)) {
        const clean = seg.replace(/[（(][^()（）]*[)）]/g, '').trim();
        if (clean) out.push(clean);
      }
    } else if (Array.isArray(item.value)) {
      for (const v of item.value) {
        const clean = String(v?.v || '').replace(/[（(][^()（）]*[)）]/g, '').trim();
        if (clean) out.push(clean);
      }
    }
  }
  return out;
}

async function fetchBangumiById(netClient, bgmId) {
  const idStr = String(bgmId || '').trim();
  if (!/^\d+$/.test(idStr)) return null;
  const r = await netClient.fetchJson(`https://api.bgm.tv/v0/subjects/${idStr}`, {
    headers: { 'User-Agent': UA_API, Accept: 'application/json' }
  });
  if (!r.ok || !r.data?.id) return null;
  const it = r.data;
  const year = parseYearFromDate(it.date);
  const score = Number(it.rating?.score || 0);
  const directors = normalizeVideoStringList(
    extractBangumiInfoboxList(it.infobox, ['导演', '总导演', '监督', '总监督']),
    { maxItems: 4, maxLen: 60 }
  );
  const coverCandidates = optimizePosterUrls([it.images?.large, it.images?.common, it.images?.medium]);
  return {
    source: 'bangumi',
    confidence: 'high',
    score: 98,
    title: String(it.name_cn || it.name || '').trim(),
    originalTitle: String(it.name || '').trim(),
    year,
    description: cleanDescriptionText(it.summary || ''),
    genres: extractBangumiGenres(it.tags),
    rating: score > 0 && score <= 10 ? Math.round(score * 10) / 10 : null,
    directors,
    coverCandidates,
    referer: 'https://bgm.tv/',
    sourceSiteUrl: `https://bgm.tv/subject/${it.id}`,
    externalIds: { bangumi: String(it.id) }
  };
}

async function searchBangumi(netClient, work, queries, clues, { types = [2] } = {}) {
  const targetYear = work.year || clues.year || 0;
  let bestOverall = null;

  for (const typeNum of types) {
    for (const q of queries.slice(0, 4)) {
      const r = await netClient.fetchJson('https://api.bgm.tv/v0/search/subjects?limit=10', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': UA_API,
          Accept: 'application/json'
        },
        body: JSON.stringify({ keyword: q, filter: { type: [typeNum] } })
      });
      if (!r.ok || !Array.isArray(r.data?.data)) continue;

      for (const item of r.data.data) {
        const names = [item.name_cn, item.name].filter(Boolean);
        const candYear = parseYearFromDate(item.date);
        const tagNames = (item.tags || []).map((t) => String(t?.name || ''));
        const sc = scoreVideoCandidate({
          targetQueries: queries,
          targetCleanTitle: work.cleanTitle || work.title,
          targetYear,
          targetSection: work.section,
          hintMedia: clues.hintMedia,
          candNames: names,
          candYear,
          candPlatform: item.platform || '',
          candTags: tagNames,
          candVotes: Number(item.rating?.total || item.collection?.collect || 0)
        });
        if (sc >= 72 && (!bestOverall || sc > bestOverall.score)) {
          bestOverall = { score: sc, item, typeNum };
        }
      }
      if (bestOverall && bestOverall.score >= 92) break;
    }
    if (bestOverall && bestOverall.score >= 86) break;
  }

  if (!bestOverall) return null;

  // 拉取详情以获得完整简介、导演、完整标签与评分
  const detail = await fetchBangumiById(netClient, bestOverall.item.id);
  if (detail) {
    detail.score = bestOverall.score;
    detail.confidence = bestOverall.score >= 86 ? 'high' : 'medium';
    return detail;
  }

  const it = bestOverall.item;
  const scoreVal = Number(it.rating?.score || 0);
  return {
    source: 'bangumi',
    confidence: bestOverall.score >= 86 ? 'high' : 'medium',
    score: bestOverall.score,
    title: String(it.name_cn || it.name || '').trim(),
    originalTitle: String(it.name || '').trim(),
    year: parseYearFromDate(it.date),
    description: cleanDescriptionText(it.summary || ''),
    genres: extractBangumiGenres(it.tags),
    rating: scoreVal > 0 && scoreVal <= 10 ? Math.round(scoreVal * 10) / 10 : null,
    directors: [],
    coverCandidates: optimizePosterUrls([it.images?.large, it.images?.common, it.images?.medium]),
    referer: 'https://bgm.tv/',
    sourceSiteUrl: `https://bgm.tv/subject/${it.id}`,
    externalIds: { bangumi: String(it.id) }
  };
}

// ============================================================================
// 数据源 2：AniList GraphQL API（动漫高质量竖版官封与信息补充）
// ============================================================================

async function fetchAniListById(netClient, anilistId) {
  const idNum = Number(anilistId);
  if (!Number.isInteger(idNum) || idNum <= 0) return null;
  const r = await netClient.fetchJson('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA_API },
    body: JSON.stringify({
      query: `query ($id: Int) {
        Media(id: $id, type: ANIME) {
          id title { native english romaji }
          startDate { year }
          format
          averageScore
          genres
          coverImage { extraLarge large }
          siteUrl
          popularity
        }
      }`,
      variables: { id: idNum }
    })
  });
  const m = r.data?.data?.Media;
  if (!r.ok || !m?.id) return null;
  const genres = normalizeVideoGenres((m.genres || []).map((g) => ANILIST_GENRE_ZH[g] || '').filter(Boolean));
  const rating = m.averageScore > 0 ? Math.round((m.averageScore / 10) * 10) / 10 : null;
  return {
    source: 'anilist',
    confidence: 'high',
    score: 95,
    title: '',
    originalTitle: m.title?.native || m.title?.romaji || m.title?.english || '',
    year: Number(m.startDate?.year || 0),
    description: '',
    genres,
    rating,
    directors: [],
    coverCandidates: optimizePosterUrls([m.coverImage?.extraLarge, m.coverImage?.large]),
    referer: 'https://anilist.co/',
    sourceSiteUrl: m.siteUrl || `https://anilist.co/anime/${m.id}`,
    externalIds: { anilist: String(m.id) }
  };
}

async function searchAniList(netClient, work, queries, clues) {
  // AniList 主要支持日文/英文/罗马音检索
  const searchTerms = queries.filter((q) => /[A-Za-z\u3040-\u30ff]/.test(q)).slice(0, 3);
  if (searchTerms.length === 0) return null;
  const targetYear = work.year || clues.year || 0;
  let best = null;

  for (const term of searchTerms) {
    const r = await netClient.fetchJson('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA_API },
      body: JSON.stringify({
        query: `query ($s: String) {
          Page(perPage: 6) {
            media(search: $s, type: ANIME) {
              id title { native english romaji }
              startDate { year }
              format
              averageScore
              genres
              coverImage { extraLarge large }
              siteUrl
              popularity
            }
          }
        }`,
        variables: { s: term }
      })
    });
    const list = r.data?.data?.Page?.media;
    if (!r.ok || !Array.isArray(list)) continue;
    for (const m of list) {
      const names = [m.title?.native, m.title?.english, m.title?.romaji].filter(Boolean);
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear,
        targetSection: work.section,
        hintMedia: clues.hintMedia,
        candNames: names,
        candYear: Number(m.startDate?.year || 0),
        candPlatform: m.format || '',
        candTags: [],
        candVotes: Number(m.popularity || 0)
      });
      if (sc >= 74 && (!best || sc > best.score)) {
        best = { score: sc, m };
      }
    }
    if (best && best.score >= 90) break;
  }
  if (!best) return null;
  const m = best.m;
  const genres = normalizeVideoGenres((m.genres || []).map((g) => ANILIST_GENRE_ZH[g] || '').filter(Boolean));
  const rating = m.averageScore > 0 ? Math.round((m.averageScore / 10) * 10) / 10 : null;
  return {
    source: 'anilist',
    confidence: best.score >= 86 ? 'high' : 'medium',
    score: best.score,
    title: '',
    originalTitle: m.title?.native || m.title?.romaji || m.title?.english || '',
    year: Number(m.startDate?.year || 0),
    description: '',
    genres,
    rating,
    directors: [],
    coverCandidates: optimizePosterUrls([m.coverImage?.extraLarge, m.coverImage?.large]),
    referer: 'https://anilist.co/',
    sourceSiteUrl: m.siteUrl || `https://anilist.co/anime/${m.id}`,
    externalIds: { anilist: String(m.id) }
  };
}

// ============================================================================
// 数据源 3：IMDb 公开 Suggestion JSON（高分辨率 2:3 官方电影/剧集海报）
// ============================================================================

async function fetchImdbById(netClient, imdbId) {
  const id = String(imdbId || '').trim().toLowerCase();
  if (!/^tt\d{5,10}$/.test(id)) return null;
  const r = await netClient.fetchJson(`https://v3.sg.media-imdb.com/suggestion/t/${encodeURIComponent(id)}.json`, {
    headers: { 'User-Agent': UA_DESKTOP, Accept: 'application/json' }
  });
  const list = r.data?.d;
  if (!r.ok || !Array.isArray(list)) return null;
  const item = list.find((x) => String(x.id || '').toLowerCase() === id) || list[0];
  if (!item) return null;
  const actors = typeof item.s === 'string'
    ? normalizeVideoStringList(item.s.split(',').map((v) => v.trim()), { maxItems: 4, maxLen: 60 })
    : [];
  const coverCandidates = item.i?.imageUrl ? optimizePosterUrls([item.i.imageUrl]) : [];
  return {
    source: 'imdb',
    confidence: 'high',
    score: 96,
    title: '',
    originalTitle: String(item.l || '').trim(),
    year: Number(item.y || 0),
    description: '',
    genres: [],
    rating: null,
    directors: [],
    actors,
    coverCandidates,
    referer: 'https://www.imdb.com/',
    sourceSiteUrl: `https://www.imdb.com/title/${item.id}/`,
    externalIds: { imdb: String(item.id) }
  };
}

async function searchImdbSuggest(netClient, work, queries, clues) {
  const targetYear = work.year || clues.year || 0;
  // IMDb suggestion 首字母只支持 ASCII 字母/数字
  const asciiTerms = queries
    .filter((q) => /^[A-Za-z0-9]/.test(q.replace(/['"‘’]/g, '')))
    .map((q) => (targetYear ? `${q} ${targetYear}` : q))
    .slice(0, 3);
  if (asciiTerms.length === 0) return null;

  let best = null;
  for (const rawTerm of asciiTerms) {
    const cleanTerm = rawTerm.replace(/[^A-Za-z0-9\s'-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanTerm) continue;
    const first = cleanTerm[0].toLowerCase();
    if (!/[a-z0-9]/.test(first)) continue;
    const r = await netClient.fetchJson(
      `https://v3.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(cleanTerm.toLowerCase())}.json`,
      { headers: { 'User-Agent': UA_DESKTOP, Accept: 'application/json' } }
    );
    const list = r.data?.d;
    if (!r.ok || !Array.isArray(list)) continue;

    for (const item of list.slice(0, 8)) {
      if (!/^tt\d+$/i.test(String(item.id || ''))) continue;
      if (item.qid === 'video' || item.qid === 'videoGame' || item.qid === 'podcastSeries') continue;
      if (!item.i?.imageUrl) continue;
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear,
        targetSection: work.section,
        hintMedia: clues.hintMedia,
        candNames: [item.l],
        candYear: Number(item.y || 0),
        candPlatform: item.qid || '',
        candTags: [],
        candVotes: 500
      });
      if (sc >= 74 && (!best || sc > best.score)) {
        best = { score: sc, item };
      }
    }
    if (best && best.score >= 90) break;
  }

  if (!best) return null;
  const item = best.item;
  const actors = typeof item.s === 'string'
    ? normalizeVideoStringList(item.s.split(',').map((v) => v.trim()), { maxItems: 4, maxLen: 60 })
    : [];
  return {
    source: 'imdb',
    confidence: best.score >= 86 ? 'high' : 'medium',
    score: best.score,
    title: '',
    originalTitle: String(item.l || '').trim(),
    year: Number(item.y || 0),
    description: '',
    genres: [],
    rating: null,
    directors: [],
    actors,
    coverCandidates: optimizePosterUrls([item.i.imageUrl]),
    referer: 'https://www.imdb.com/',
    sourceSiteUrl: `https://www.imdb.com/title/${item.id}/`,
    externalIds: { imdb: String(item.id) }
  };
}

// ============================================================================
// 数据源 4：中文维基百科（zh-cn 简体简介） + Wikidata（P345 IMDb 高清海报联动）
// ============================================================================

const MEDIA_DOMAIN_RE = /(电影|电视剧|连续剧|动画|动漫|番剧|剧场版|影集|情景喜剧|纪录片|导演|执导|主演|配音|上映|首播|集数|制片|皮克斯|迪士尼|吉卜力|漫画改编|轻小说改编|电视台|播出|影业|制片厂)/;

async function fetchWikidataEnrichment(netClient, qid) {
  if (!qid || !/^Q\d+$/.test(qid)) return null;
  const r = await netClient.fetchJson(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=claims|labels&languages=zh-cn|zh|en&format=json`,
    { headers: { 'User-Agent': UA_API } }
  );
  const ent = r.data?.entities?.[qid];
  if (!r.ok || !ent) return null;
  const imdbId = ent.claims?.P345?.[0]?.mainsnak?.datavalue?.value || '';
  const origTitle = ent.claims?.P1476?.[0]?.mainsnak?.datavalue?.value?.text || ent.labels?.en?.value || '';
  const rawTime = ent.claims?.P577?.[0]?.mainsnak?.datavalue?.value?.time
    || ent.claims?.P580?.[0]?.mainsnak?.datavalue?.value?.time
    || '';
  const ym = String(rawTime).match(/^\+?((?:19|20)\d{2})/);
  return {
    imdbId: /^tt\d+$/i.test(imdbId) ? imdbId : '',
    originalTitle: String(origTitle || '').trim(),
    year: ym ? Number(ym[1]) : 0
  };
}

async function fetchZhWikiPage(netClient, pageTitle, { allowNoDomainCheck = false } = {}) {
  if (!pageTitle) return null;
  const url = `https://zh.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(pageTitle)}&prop=extracts|pageprops|pageimages&exintro=1&explaintext=1&exchars=900&piprop=original|thumbnail&pithumbsize=800&redirects=1&variant=zh-cn&format=json`;
  const r = await netClient.fetchJson(url, { headers: { 'User-Agent': UA_API } });
  const pages = r.data?.query?.pages;
  if (!r.ok || !pages) return null;
  const page = Object.values(pages)[0];
  if (!page || page.missing !== undefined) return null;
  const extract = cleanDescriptionText(page.extract || '');
  if (!extract || extract.length < 18) return null;
  if (!allowNoDomainCheck && !MEDIA_DOMAIN_RE.test(extract)) return null;

  const qid = page.pageprops?.wikibase_item || '';
  const wd = qid ? await fetchWikidataEnrichment(netClient, qid) : null;
  const coverCandidates = [];
  let imdbData = null;
  if (wd?.imdbId) {
    imdbData = await fetchImdbById(netClient, wd.imdbId);
    if (imdbData?.coverCandidates?.length) {
      coverCandidates.push(...imdbData.coverCandidates);
    }
  }
  if (page.original?.source) coverCandidates.push(page.original.source);
  if (page.thumbnail?.source) coverCandidates.push(page.thumbnail.source);

  const yearMatch = extract.match(/(?:19[3-9]\d|20[0-2]\d)年/);
  const extractedYear = wd?.year || imdbData?.year || (yearMatch ? Number(yearMatch[0].slice(0, 4)) : 0);

  // 从简体首句《xxx》提取大陆通行简体片名
  const zhTitleMatch = extract.match(/^《([^》]{1,40})》/);
  const cleanTitle = (zhTitleMatch ? zhTitleMatch[1] : String(page.title || pageTitle).replace(/\s*\([^)]+\)\s*$/, '')).trim();

  const externalIds = {};
  if (wd?.imdbId) externalIds.imdb = wd.imdbId;
  if (qid) externalIds.wikidata = qid;

  return {
    source: imdbData?.coverCandidates?.length ? 'wikipedia+imdb' : 'wikipedia',
    confidence: 'high',
    score: 90,
    title: cleanTitle,
    originalTitle: wd?.originalTitle || imdbData?.originalTitle || '',
    year: extractedYear,
    description: extract,
    genres: [],
    rating: null,
    directors: [],
    actors: imdbData?.actors || [],
    coverCandidates: optimizePosterUrls(coverCandidates),
    referer: 'https://zh.wikipedia.org/',
    sourceSiteUrl: `https://zh.wikipedia.org/wiki/${encodeURIComponent(page.title || pageTitle)}`,
    externalIds
  };
}

async function searchZhWiki(netClient, work, queries, clues) {
  const targetYear = work.year || clues.year || 0;
  const sectionSuffix = work.section === 'movie'
    ? '电影'
    : (work.section === 'series' ? '电视剧' : '动画');

  const searchQueue = [];
  for (const q of queries.slice(0, 3)) {
    if (work.section === 'movie' || work.section === 'series') {
      searchQueue.push(`${q} ${sectionSuffix}`);
    }
    searchQueue.push(q);
  }
  const uniqQueue = [...new Set(searchQueue)].slice(0, 5);

  for (const sq of uniqQueue) {
    const sr = await netClient.fetchJson(
      `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(sq)}&srlimit=5&variant=zh-cn&format=json`,
      { headers: { 'User-Agent': UA_API } }
    );
    const hits = sr.data?.query?.search;
    if (!sr.ok || !Array.isArray(hits)) continue;

    for (const h of hits.slice(0, 4)) {
      const strippedTitle = String(h.title || '').replace(/\s*[（(][^()（）]+[)）]\s*$/, '').trim();
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear: 0, // 标题阶段不含年份，正文阶段再核验年份
        targetSection: work.section,
        hintMedia: clues.hintMedia,
        candNames: [strippedTitle, h.title],
        candYear: 0
      });
      if (sc < 68) continue;

      const pageRes = await fetchZhWikiPage(netClient, h.title);
      if (!pageRes) continue;
      if (targetYear && pageRes.year && Math.abs(targetYear - pageRes.year) >= 6) {
        continue;
      }
      pageRes.score = sc;
      pageRes.confidence = sc >= 82 ? 'high' : 'medium';
      return pageRes;
    }
  }
  return null;
}

// ============================================================================
// 数据源 5：TVMaze 公开 API（电视剧与欧美动画剧集补充）
// ============================================================================

async function searchTvMaze(netClient, work, queries, clues) {
  const asciiTerms = queries.filter((q) => /[A-Za-z]{3,}/.test(q)).slice(0, 2);
  if (asciiTerms.length === 0) return null;
  const targetYear = work.year || clues.year || 0;
  let best = null;

  for (const q of asciiTerms) {
    const r = await netClient.fetchJson(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': UA_API }
    });
    if (!r.ok || !Array.isArray(r.data)) continue;
    for (const row of r.data.slice(0, 6)) {
      const sh = row?.show;
      if (!sh?.name) continue;
      const candYear = parseYearFromDate(sh.premiered);
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear,
        targetSection: work.section,
        candNames: [sh.name],
        candYear,
        candPlatform: 'tvSeries'
      });
      if (sc >= 74 && (!best || sc > best.score)) {
        best = { score: sc, sh };
      }
    }
    if (best && best.score >= 90) break;
  }
  if (!best) return null;
  const sh = best.sh;
  const rating = Number(sh.rating?.average || 0);
  const externalIds = {};
  if (sh.externals?.imdb) externalIds.imdb = String(sh.externals.imdb);
  if (sh.externals?.thetvdb) externalIds.tvdb = String(sh.externals.thetvdb);
  return {
    source: 'tvmaze',
    confidence: best.score >= 86 ? 'high' : 'medium',
    score: best.score,
    title: '',
    originalTitle: sh.name || '',
    year: parseYearFromDate(sh.premiered),
    description: '',
    genres: normalizeVideoGenres((sh.genres || []).map((g) => ANILIST_GENRE_ZH[g] || '').filter(Boolean)),
    rating: rating > 0 && rating <= 10 ? Math.round(rating * 10) / 10 : null,
    directors: [],
    coverCandidates: optimizePosterUrls([sh.image?.original, sh.image?.medium]),
    referer: 'https://www.tvmaze.com/',
    sourceSiteUrl: sh.url || '',
    externalIds
  };
}

// ============================================================================
// 数据源 6：百度百科开放 API（国产老电影/国产电视剧与冷门补漏，严格影视校验）
// ============================================================================

async function fetchBaiduBaikeByKey(netClient, key, { targetYear = 0, allowNoDomainCheck = false } = {}) {
  if (!key) return null;
  const r = await netClient.fetchJson(
    `https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key=${encodeURIComponent(key)}&bk_length=800`,
    { headers: { 'User-Agent': UA_API } }
  );
  const obj = r.data;
  if (!r.ok || !obj || !obj.key) return null;
  const desc = String(obj.desc || '');
  const abs = String(obj.abstract || '');
  const cards = Array.isArray(obj.card) ? obj.card : [];
  const cardText = cards.map((c) => `${c.name || ''}:${Array.isArray(c.value) ? c.value.join(',') : (c.value || '')}`).join(' ');
  const fullInfo = `${desc} ${abs} ${cardText}`;

  if (!allowNoDomainCheck && !MEDIA_DOMAIN_RE.test(fullInfo)) return null;

  let year = 0;
  const ym = fullInfo.match(/((?:19[3-9]\d|20[0-2]\d))年/);
  if (ym) year = Number(ym[1]);
  if (targetYear && year && Math.abs(targetYear - year) >= 6) return null;

  const genres = [];
  const directors = [];
  const actors = [];
  for (const c of cards) {
    const nm = String(c.name || '').replace(/\s+/g, '');
    const val = cleanDescriptionText(Array.isArray(c.value) ? c.value.join('、') : String(c.value || ''));
    if (!val) continue;
    if (/^(类型|题材|剧集类型|影片类型)$/.test(nm)) {
      for (const g of val.split(/[、，,/\s]+/)) {
        if (g && g.length >= 2 && g.length <= 8) genres.push(g);
      }
    } else if (/^(导演|总导演)$/.test(nm)) {
      for (const d of val.split(/[、，,/]+/)) {
        if (d.trim()) directors.push(d.trim());
      }
    } else if (/^(主演|配音)$/.test(nm)) {
      for (const a of val.split(/[、，,/]+/)) {
        if (a.trim()) actors.push(a.trim());
      }
    }
  }

  return {
    source: 'baike',
    confidence: 'medium',
    score: 80,
    title: String(obj.key || '').trim(),
    originalTitle: '',
    year,
    description: cleanDescriptionText(abs || desc),
    genres: normalizeVideoGenres(genres).slice(0, 6),
    rating: null,
    directors: normalizeVideoStringList(directors, { maxItems: 4, maxLen: 60 }),
    actors: normalizeVideoStringList(actors, { maxItems: 6, maxLen: 60 }),
    coverCandidates: obj.image && /^https?:\/\//i.test(obj.image) ? [obj.image] : [],
    referer: 'https://baike.baidu.com/',
    sourceSiteUrl: obj.url || '',
    externalIds: {}
  };
}

async function searchBaiduBaike(netClient, work, queries, clues) {
  const targetYear = work.year || clues.year || 0;
  const zhQueries = queries.filter((q) => /[\u4e00-\u9fff]/.test(q)).slice(0, 3);
  for (const q of zhQueries) {
    const res = await fetchBaiduBaikeByKey(netClient, q, { targetYear });
    if (res) {
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear,
        targetSection: work.section,
        candNames: [res.title],
        candYear: res.year
      });
      if (sc >= 72) {
        res.score = sc;
        res.confidence = sc >= 85 ? 'high' : 'medium';
        return res;
      }
    }
  }
  return null;
}

// ============================================================================
// 数据源 6.5：豆瓣公开建议接口（华语老电影/剧集与欧陆影片高清官封补漏，严守风控熔断）
// ============================================================================

async function searchDoubanSuggest(netClient, work, queries, clues) {
  if (netClient.doubanTripped) return null;
  const targetYear = work.year || clues.year || 0;
  let best = null;

  for (const q of queries.slice(0, 3)) {
    const r = await netClient.fetchJson(
      `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`,
      {
        headers: {
          'User-Agent': UA_DESKTOP,
          Referer: 'https://movie.douban.com/',
          Accept: 'application/json'
        },
        maxRetries: 1
      }
    );
    if (r.status === 403 || r.status === 418 || r.status === 429) {
      netClient.doubanTripped = true;
      return null;
    }
    if (!r.ok || !Array.isArray(r.data)) continue;

    for (const item of r.data.slice(0, 6)) {
      if (!item?.id || !item?.title) continue;
      if (item.type !== 'movie' && item.type !== 'tv') continue;
      const candYear = /^\d{4}$/.test(String(item.year || '')) ? Number(item.year) : 0;
      const plat = item.episode ? 'tvSeries' : 'movie';
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear,
        targetSection: work.section,
        hintMedia: clues.hintMedia,
        candNames: [item.title, item.sub_title].filter(Boolean),
        candYear,
        candPlatform: plat,
        candVotes: 300
      });
      if (sc >= 74 && (!best || sc > best.score)) {
        best = { score: sc, item };
      }
    }
    if (best && best.score >= 92) break;
  }

  if (!best) return null;
  const it = best.item;
  const coverCandidates = [];
  if (it.img && /^https?:\/\//i.test(it.img)) {
    // 优先拉取 l 大图版（约 600x850），失败则回退原图
    const largeImg = it.img.replace('/view/photo/s_ratio_poster/', '/view/photo/l/');
    if (largeImg !== it.img) coverCandidates.push(largeImg);
    coverCandidates.push(it.img);
  }
  const candYear = /^\d{4}$/.test(String(it.year || '')) ? Number(it.year) : 0;
  return {
    source: 'douban',
    confidence: best.score >= 86 ? 'high' : 'medium',
    score: best.score,
    title: String(it.title || '').trim(),
    originalTitle: it.sub_title && it.sub_title !== it.title ? String(it.sub_title).trim() : '',
    year: candYear,
    description: '',
    genres: [],
    rating: null,
    directors: [],
    actors: [],
    coverCandidates: optimizePosterUrls(coverCandidates),
    referer: 'https://movie.douban.com/',
    sourceSiteUrl: `https://movie.douban.com/subject/${it.id}/`,
    externalIds: { douban: String(it.id) }
  };
}

// ============================================================================
// 数据源 7：可选 TMDB 官方 v3 API（仅当用户配置 TMDB_API_KEY 或 config.video.tmdbApiKey 时启用）
// ============================================================================

async function searchTmdbOfficialApi(netClient, work, queries, clues, apiKey) {
  if (!apiKey) return null;
  const isTv = work.section === 'series' || work.section === 'anime';
  const endpoint = isTv ? 'tv' : 'movie';
  const targetYear = work.year || clues.year || 0;

  for (const q of queries.slice(0, 2)) {
    let url = `https://api.themoviedb.org/3/search/${endpoint}?api_key=${encodeURIComponent(apiKey)}&language=zh-CN&query=${encodeURIComponent(q)}`;
    if (targetYear) url += isTv ? `&first_air_date_year=${targetYear}` : `&year=${targetYear}`;
    const r = await netClient.fetchJson(url, { headers: { 'User-Agent': UA_API } });
    const list = r.data?.results;
    if (!r.ok || !Array.isArray(list)) continue;
    let best = null;
    for (const item of list.slice(0, 6)) {
      const candYear = parseYearFromDate(item.release_date || item.first_air_date);
      const sc = scoreVideoCandidate({
        targetQueries: queries,
        targetCleanTitle: work.cleanTitle || work.title,
        targetYear,
        targetSection: work.section,
        candNames: [item.title || item.name, item.original_title || item.original_name].filter(Boolean),
        candYear,
        candVotes: Number(item.vote_count || 0)
      });
      if (sc >= 74 && (!best || sc > best.score)) {
        best = { score: sc, item };
      }
    }
    if (best) {
      const it = best.item;
      const rating = Number(it.vote_average || 0);
      return {
        source: 'tmdb',
        confidence: best.score >= 86 ? 'high' : 'medium',
        score: best.score,
        title: String(it.title || it.name || '').trim(),
        originalTitle: String(it.original_title || it.original_name || '').trim(),
        year: parseYearFromDate(it.release_date || it.first_air_date),
        description: cleanDescriptionText(it.overview || ''),
        genres: [],
        rating: rating > 0 && rating <= 10 ? Math.round(rating * 10) / 10 : null,
        directors: [],
        coverCandidates: it.poster_path ? [`https://image.tmdb.org/t/p/w780${it.poster_path}`] : [],
        referer: 'https://www.themoviedb.org/',
        sourceSiteUrl: `https://www.themoviedb.org/${endpoint}/${it.id}`,
        externalIds: { tmdb: String(it.id) }
      };
    }
  }
  return null;
}

// ============================================================================
// 单部竖版作品（movie / series / anime）综合刮削编排
// ============================================================================

async function scrapeSinglePosterWork(netClient, work, { config, mounts, cliOpts, hint, tmdbApiKey, existingEntry }) {
  const clues = extractCluesFromDirNames(readTopLevelChildNames(work, { config, mounts }));
  const queries = buildVideoSearchQueries(work, clues, hint);

  // 判断当前已有的封面/简介状态（保留盘内高清 local-poster 不降级覆盖）
  const hasLocalPoster = work.hasCover && work.coverSource === 'local-poster' && work.coverWidth >= 300 && work.coverHeight >= 400;
  const hasCachedCover = Boolean(
    existingEntry?.coverHash && existingEntry?.coverExt &&
    resolveSafeVideoCoverFile(PORTAL_ROOT, existingEntry.coverHash, existingEntry.coverExt, config)
  );
  const needCover = cliOpts.force ? (!hasLocalPoster || Boolean(cliOpts.coverUrl || cliOpts.bgmId || cliOpts.imdbId || cliOpts.anilistId || cliOpts.useFfmpeg)) : (!hasLocalPoster && !hasCachedCover);
  const needDesc = cliOpts.force || (!work.description || work.description.length < 15);

  const mergedMeta = {
    title: '',
    originalTitle: '',
    year: 0,
    description: '',
    genres: [],
    rating: null,
    directors: [],
    actors: [],
    sourceSiteUrl: '',
    externalIds: {},
    confidence: 'medium',
    source: '',
    matchedScore: 0
  };
  let coverResult = null;
  let coverSourceUsed = '';

  const absorbResult = async (res) => {
    if (!res) return;
    if (!mergedMeta.source) {
      mergedMeta.source = res.source;
      mergedMeta.confidence = res.confidence || 'medium';
      mergedMeta.matchedScore = res.score || 0;
    }
    if (!mergedMeta.title && res.title) mergedMeta.title = res.title;
    if (!mergedMeta.originalTitle && res.originalTitle) mergedMeta.originalTitle = res.originalTitle;
    if (!mergedMeta.year && res.year) mergedMeta.year = res.year;
    if ((!mergedMeta.description || mergedMeta.description.length < 24) && res.description && res.description.length > mergedMeta.description.length) {
      mergedMeta.description = res.description;
    }
    if (res.genres?.length) {
      mergedMeta.genres = normalizeVideoGenres([...mergedMeta.genres, ...res.genres]);
    }
    if (mergedMeta.rating === null && res.rating != null) mergedMeta.rating = res.rating;
    if (!mergedMeta.directors.length && res.directors?.length) mergedMeta.directors = res.directors;
    if (!mergedMeta.actors.length && res.actors?.length) mergedMeta.actors = res.actors;
    if (!mergedMeta.sourceSiteUrl && res.sourceSiteUrl) mergedMeta.sourceSiteUrl = res.sourceSiteUrl;
    if (res.externalIds) mergedMeta.externalIds = { ...mergedMeta.externalIds, ...res.externalIds };

    if (needCover && !coverResult && Array.isArray(res.coverCandidates)) {
      for (const cu of res.coverCandidates) {
        const img = await netClient.fetchImageBuffer(cu, { referer: res.referer || '', expectedAspect: 'poster' });
        if (img) {
          coverResult = img;
          coverSourceUsed = res.source;
          break;
        }
      }
    }
  };

  // 若用户通过 CLI 或 hints 显式指定了直接 ID / 词条 / 封面链接
  const directBgmId = cliOpts.bgmId || hint?.bgmId || '';
  const directImdbId = cliOpts.imdbId || hint?.imdbId || work.externalIds?.imdb || '';
  const directAniListId = cliOpts.anilistId || hint?.anilistId || '';
  const directWikiTitle = cliOpts.wikiTitle || hint?.wikiTitle || '';
  const directBaikeKey = cliOpts.baikeKey || hint?.baikeKey || '';
  const directCoverUrl = cliOpts.coverUrl || hint?.coverUrl || '';

  if (directCoverUrl && needCover) {
    const covReferer = hint?.coverReferer || (/doubanio\.com/i.test(directCoverUrl) ? 'https://movie.douban.com/' : '');
    const img = await netClient.fetchImageBuffer(directCoverUrl, { referer: covReferer, expectedAspect: 'poster' });
    if (img) {
      coverResult = img;
      coverSourceUsed = hint?.coverSource || (/doubanio\.com/i.test(directCoverUrl) ? 'douban' : 'manual-url');
    }
  }

  const pipeline = [];
  if (directBgmId) pipeline.push(() => fetchBangumiById(netClient, directBgmId));
  if (directWikiTitle) pipeline.push(() => fetchZhWikiPage(netClient, directWikiTitle, { allowNoDomainCheck: true }));
  if (directImdbId) pipeline.push(() => fetchImdbById(netClient, directImdbId));
  if (directAniListId) pipeline.push(() => fetchAniListById(netClient, directAniListId));
  if (directBaikeKey) pipeline.push(() => fetchBaiduBaikeByKey(netClient, directBaikeKey, { allowNoDomainCheck: true }));

  const hasDirectOverride = Boolean(directBgmId || directWikiTitle || directAniListId || directBaikeKey || cliOpts.imdbId || hint?.imdbId);

  if (!hasDirectOverride) {
    if (work.section === 'anime') {
      pipeline.push(() => searchBangumi(netClient, work, queries, clues, { types: [2] }));
      pipeline.push(() => searchAniList(netClient, work, queries, clues));
      pipeline.push(() => searchZhWiki(netClient, work, queries, clues));
      pipeline.push(() => searchImdbSuggest(netClient, work, queries, clues));
      pipeline.push(() => searchBaiduBaike(netClient, work, queries, clues));
    } else if (work.section === 'movie') {
      if (tmdbApiKey) pipeline.push(() => searchTmdbOfficialApi(netClient, work, queries, clues, tmdbApiKey));
      pipeline.push(() => searchBangumi(netClient, work, queries, clues, { types: [2] }));
      pipeline.push(() => searchZhWiki(netClient, work, queries, clues));
      pipeline.push(() => searchImdbSuggest(netClient, work, queries, clues));
      pipeline.push(() => searchDoubanSuggest(netClient, work, queries, clues));
      pipeline.push(() => searchBangumi(netClient, work, queries, clues, { types: [6] }));
      pipeline.push(() => searchBaiduBaike(netClient, work, queries, clues));
    } else {
      // series
      if (tmdbApiKey) pipeline.push(() => searchTmdbOfficialApi(netClient, work, queries, clues, tmdbApiKey));
      pipeline.push(() => searchBangumi(netClient, work, queries, clues, { types: [6] }));
      pipeline.push(() => searchZhWiki(netClient, work, queries, clues));
      pipeline.push(() => searchDoubanSuggest(netClient, work, queries, clues));
      pipeline.push(() => searchImdbSuggest(netClient, work, queries, clues));
      pipeline.push(() => searchTvMaze(netClient, work, queries, clues));
      pipeline.push(() => searchBaiduBaike(netClient, work, queries, clues));
    }
  }

  for (const runner of pipeline) {
    const res = await runner();
    await absorbResult(res);
    const coverReady = !needCover || Boolean(coverResult);
    const descReady = !needDesc || (mergedMeta.description.length >= 24);
    if (coverReady && descReady && !hasDirectOverride) break;
  }

  if (hint?.title && !mergedMeta.title) mergedMeta.title = String(hint.title).trim();
  if (hint?.originalTitle && !mergedMeta.originalTitle) mergedMeta.originalTitle = String(hint.originalTitle).trim();
  if (hint?.description && (!mergedMeta.description || cliOpts.force)) mergedMeta.description = cleanDescriptionText(hint.description);
  if (hint?.genres?.length && (!mergedMeta.genres.length || cliOpts.force)) mergedMeta.genres = normalizeVideoGenres(hint.genres);
  if (hint?.directors?.length && !mergedMeta.directors.length) mergedMeta.directors = normalizeVideoStringList(hint.directors, { maxItems: 5, maxLen: 80 });
  if (hint?.actors?.length && !mergedMeta.actors.length) mergedMeta.actors = normalizeVideoStringList(hint.actors, { maxItems: 8, maxLen: 80 });
  if (hint?.year && !mergedMeta.year) mergedMeta.year = Number(hint.year);
  if (hint?.sourceSiteUrl && !mergedMeta.sourceSiteUrl) mergedMeta.sourceSiteUrl = String(hint.sourceSiteUrl).trim();
  if (hint?.externalIds && typeof hint.externalIds === 'object') mergedMeta.externalIds = { ...mergedMeta.externalIds, ...hint.externalIds };
  if (hint?.source && !mergedMeta.source) mergedMeta.source = String(hint.source).trim();

  return {
    meta: mergedMeta,
    coverResult,
    coverSourceUsed,
    needCover,
    clues,
    queries
  };
}

// ============================================================================
// B 站公开只读接口（--scope=bili，严格保留 BV 原始大小写 + 风控熔断）
// ============================================================================

async function scrapeSingleBilibiliWork(netClient, work) {
  const bvid = String(work.bvId || '').trim();
  if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
    return { status: 'skip', reason: 'invalid-bvid' };
  }
  const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
  const r = await netClient.fetchJson(url, {
    headers: {
      'User-Agent': UA_DESKTOP,
      Referer: 'https://www.bilibili.com/',
      Accept: 'application/json, text/plain, */*'
    },
    timeoutMs: 12000,
    maxRetries: 2
  });

  if (r.status === 412 || r.status === 429) {
    return { status: 'ratelimit', httpStatus: r.status, reason: `HTTP ${r.status}` };
  }
  if (!r.ok || !r.data) {
    return { status: 'error', reason: `HTTP ${r.status || 0} ${r.error || ''}`.trim() };
  }
  const code = Number(r.data.code);
  if (code === -352 || code === -412) {
    return { status: 'ratelimit', httpStatus: r.status, reason: `BILI_CODE_${code}` };
  }
  if (code === -404 || code === -403 || code === 62002 || code === 62004 || code === 62012) {
    return { status: 'gone', reason: `稿件不可公开访问(${code})` };
  }
  if (code !== 0 || !r.data.data) {
    return { status: 'error', reason: `BILI_CODE_${code}: ${r.data.message || ''}` };
  }

  const d = r.data.data;
  const picUrl = typeof d.pic === 'string' && d.pic
    ? (d.pic.startsWith('//') ? `https:${d.pic}` : d.pic.replace(/^http:\/\//i, 'https://'))
    : '';
  let coverResult = null;
  if (picUrl) {
    coverResult = await netClient.fetchImageBuffer(picUrl, {
      referer: 'https://www.bilibili.com/',
      expectedAspect: 'landscape'
    });
    // 若个别原图超过 10MB 缓存上限，安全回退同图 B 站 CDN 1920w 版本
    if (coverResult && coverResult.buffer.length > 10 * 1024 * 1024 && /hdslb\.com\//i.test(picUrl) && !picUrl.includes('@')) {
      const scaled = await netClient.fetchImageBuffer(`${picUrl}@1920w.jpg`, {
        referer: 'https://www.bilibili.com/',
        expectedAspect: 'landscape'
      });
      if (scaled && scaled.buffer.length <= 10 * 1024 * 1024) coverResult = scaled;
    }
  }

  let desc = cleanDescriptionText(d.desc || '');
  if (desc === '-' || desc === '无') desc = '';
  const pubSec = Number(d.pubdate || 0);
  const year = pubSec > 1000000000 ? new Date(pubSec * 1000).getUTCFullYear() : 0;
  const genres = normalizeVideoGenres([d.tname, d.tname_v2].filter(Boolean));
  const durationMin = Number(d.duration) > 0 ? Math.max(1, Math.round(Number(d.duration) / 60)) : 0;

  const externalIds = { bvid };
  if (d.aid) externalIds.aid = String(d.aid);
  if (d.cid) externalIds.cid = String(d.cid);
  const extFields = extractBiliExtendedFields(d);

  return {
    status: 'ok',
    coverResult,
    patch: {
      // 保留用户本地整理好的文件名标题，将 B 站原标题存入 originalTitle
      ...(d.title ? { originalTitle: String(d.title).trim().slice(0, 200) } : {}),
      ...(desc ? { description: desc } : {}),
      ...(year >= 2009 && year <= 2100 ? { year } : {}),
      ...(genres.length ? { genres } : {}),
      ...(durationMin > 0 ? { runtimeMinutes: durationMin } : {}),
      ...(d.owner?.name ? { directors: [String(d.owner.name).trim()] } : {}),
      ...extFields,
      sourceSiteUrl: `https://www.bilibili.com/video/${bvid}`,
      externalIds,
      confidence: 'high'
    }
  };
}

// ============================================================================
// 元数据并发锁写入辅助（进程内严格串行队列 + 跨进程锁冲突退避重试）
// ============================================================================

let writeSerialTail = Promise.resolve();

function writeVideoEntryWithRetry(workKey, patchFactory, options, maxRetries = 4) {
  const targetRoot = options?.portalRoot || PORTAL_ROOT;
  const task = writeSerialTail.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return writeVideoMetadataEntry(targetRoot, workKey, patchFactory, options);
      } catch (err) {
        const retryable = err?.code === 'VIDEO_METADATA_LOCKED' || err?.code === 'VIDEO_METADATA_IO';
        if (retryable && attempt < maxRetries) {
          await sleep(300 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  });
  writeSerialTail = task.catch(() => {});
  return task;
}

function loadHintsFile(hintsPath) {
  if (!hintsPath) return new Map();
  const abs = path.resolve(hintsPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  const map = new Map();
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object') map.set(k, v);
    }
  }
  return map;
}

function matchOnlyFilter(work, onlyStr) {
  if (!onlyStr) return true;
  const tokens = onlyStr.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = `${work.workKey} ${work.rawName} ${work.title} ${work.cleanTitle}`.toLowerCase();
  return tokens.some((tok) => hay.includes(tok));
}

// ============================================================================
// 只读审计模式（--audit）
// ============================================================================

function runAuditReport(indexData, store, cfg, opts) {
  const sections = ['movie', 'series', 'anime', 'collection', 'live', 'tech', 'other'];
  const summary = {};
  const details = [];
  const anomalies = [];

  for (const sec of sections) {
    const rows = indexData.works.filter((w) => w.section === sec);
    if (rows.length === 0) continue;
    const playableWorks = rows.filter((w) => w.mediaKind === 'work' || w.mediaKind === 'video');
    const withCover = playableWorks.filter((w) => w.hasCover).length;
    const withDesc = playableWorks.filter((w) => w.description && w.description.length >= 10).length;
    const byCoverSource = {};
    for (const w of playableWorks) {
      const src = w.hasCover ? (w.coverSource || 'unknown') : 'missing';
      byCoverSource[src] = (byCoverSource[src] || 0) + 1;
    }
    summary[sec] = {
      total: rows.length,
      playable: playableWorks.length,
      skippedNonWork: rows.length - playableWorks.length,
      withCover,
      coverRate: playableWorks.length ? `${((withCover / playableWorks.length) * 100).toFixed(1)}%` : '0%',
      withDesc,
      descRate: playableWorks.length ? `${((withDesc / playableWorks.length) * 100).toFixed(1)}%` : '0%',
      byCoverSource
    };
  }

  const targetWorks = indexData.works.filter((w) => {
    if (opts.section && w.section !== opts.section) return false;
    if (opts.scope === 'works') return w.aspect === 'poster' && w.mediaKind === 'work';
    if (opts.scope === 'bili') return w.aspect === 'landscape' && Boolean(w.bvId);
    if (opts.scope === 'ffmpeg') return (w.mediaKind === 'work' || w.mediaKind === 'video') && Boolean(w.primaryVideoRelPath);
    return true;
  });

  for (const w of targetWorks) {
    const ext = store.entries[w.workKey] || null;
    const ratio = w.coverWidth > 0 && w.coverHeight > 0 ? Number((w.coverHeight / w.coverWidth).toFixed(2)) : 0;
    const row = {
      section: w.section,
      workKey: w.workKey,
      rawName: w.rawName,
      title: w.title,
      originalTitle: w.originalTitle,
      year: w.year,
      hasCover: w.hasCover,
      coverSource: w.coverSource || '',
      coverSize: w.coverWidth && w.coverHeight ? `${w.coverWidth}x${w.coverHeight}` : '',
      aspectRatioHtoW: ratio,
      descLen: (w.description || '').length,
      genres: w.genres || [],
      rating: w.rating,
      confidence: ext?.confidence || (w.hasNfo ? 'local-nfo' : ''),
      sourceSiteUrl: w.sourceSiteUrl || '',
      externalIds: w.externalIds || {},
      manualLocked: Boolean(w.manualLocked)
    };
    details.push(row);

    const issues = [];
    if (!w.hasCover) issues.push('缺封面');
    if (w.aspect === 'poster' && w.hasCover && w.coverSource !== 'ffmpeg-frame' && ratio > 0 && ratio < 1.15) {
      issues.push(`海报非竖版(${row.coverSize}, h/w=${ratio})`);
    }
    if (w.aspect === 'poster' && (!w.description || w.description.length < 15)) {
      issues.push('缺简介');
    }
    if (ext?.confidence === 'medium' || ext?.confidence === 'low' || ext?.confidence === 'fallback') {
      issues.push(`置信度:${ext.confidence}`);
    }
    if (issues.length > 0) {
      anomalies.push({ ...row, issues });
    }
  }

  console.log('\n=== 影视工作台覆盖率审计汇总 ===');
  for (const [sec, st] of Object.entries(summary)) {
    console.log(
      `  [${sec.padEnd(10)}] 总:${String(st.total).padStart(4)} | 正片/视频:${String(st.playable).padStart(4)} ` +
      `| 封面:${st.withCover}/${st.playable} (${st.coverRate}) ` +
      `| 简介:${st.withDesc}/${st.playable} (${st.descRate}) ` +
      `| 来源:${JSON.stringify(st.byCoverSource)}`
    );
  }
  console.log(`\n当前作用域 (${opts.scope}) 目标条数: ${details.length}，待复核/异常条数: ${anomalies.length}`);
  for (const a of anomalies.slice(0, 60)) {
    console.log(`  - [${a.section}] ${a.rawName} => "${a.title}" (${a.year || '-'}) [${a.coverSource || 'none'} ${a.coverSize}] | ${a.issues.join(', ')}`);
  }

  if (opts.auditJson) {
    const outPath = path.resolve(opts.auditJson);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      scope: opts.scope,
      summary,
      totalInspected: details.length,
      anomalyCount: anomalies.length,
      anomalies,
      details
    }, null, 2), 'utf8');
    console.log(`\n[audit] 已导出完整明细 JSON: ${outPath}`);
  }
}

// ============================================================================
// 分作用域执行器：works / bili / ffmpeg
// ============================================================================

async function runScopeWorks({ netClient, indexData, store, cfg, mounts, opts, hintsMap }) {
  const tmdbApiKey = String(process.env.TMDB_API_KEY || cfg?.video?.tmdbApiKey || '').trim();
  const { coversDir } = resolveVideoMetaStoragePaths(PORTAL_ROOT, cfg);

  let targets = indexData.works.filter((w) => w.aspect === 'poster' && w.mediaKind === 'work');
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));

  targets = targets.filter((w) => {
    const existing = store.entries[w.workKey];
    if (existing?.manualLocked && !opts.overwriteLocked) return false;
    if (opts.force || opts.only) return true;
    const hasCov = w.hasCover && (
      w.coverSource === 'local-poster' ||
      Boolean(existing?.coverHash && resolveSafeVideoCoverFile(PORTAL_ROOT, existing.coverHash, existing.coverExt, cfg))
    );
    const hasDesc = Boolean((w.description && w.description.length >= 15) || (existing?.description && existing.description.length >= 15));
    return !hasCov || !hasDesc;
  });

  if (opts.limit > 0) targets = targets.slice(0, opts.limit);
  console.log(`[scrape-video-meta][works] 目标竖版作品: ${targets.length} 部 (force=${opts.force}, dryRun=${opts.dryRun})`);
  if (targets.length === 0) return { targeted: 0, updated: 0, hitCover: 0, hitDesc: 0, unmatched: [] };

  let processed = 0;
  let updated = 0;
  let hitCover = 0;
  let hitDesc = 0;
  const unmatched = [];
  const startedAt = Date.now();
  const concurrency = opts.concurrency || (opts.only ? 1 : 2);
  let cursor = 0;
  let writeFailure = null;

  async function worker() {
    while (!writeFailure) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const w = targets[idx];
      const existing = store.entries[w.workKey] || null;
      const hint = hintsMap.get(w.workKey) || hintsMap.get(w.rawName) || hintsMap.get(w.cleanTitle) || null;

      try {
        // 显式指定用 ffmpeg 抽帧兜底
        if (opts.useFfmpeg || hint?.useFfmpeg) {
          const resolved = resolveVideoWorkDiskPath(w.diskUid, w.primaryVideoRelPath, { config: cfg, mounts });
          if (!resolved?.absPath) {
            unmatched.push({ section: w.section, rawName: w.rawName, reason: '视频离线或路径不可用' });
            continue;
          }
          if (!opts.dryRun) {
            const frame = await extractVideoFrameCover(resolved.absPath, coversDir, {
              maxWidth: 640,
              quality: 3,
              ...(opts.seekSec !== null ? { seekSec: opts.seekSec } : {})
            });
            const patch = {
              coverHash: frame.hash,
              coverExt: frame.ext,
              coverSource: 'ffmpeg-frame',
              coverWidth: frame.width,
              coverHeight: frame.height,
              confidence: 'fallback',
              ...(hint?.title && !w.hasNfo ? { title: String(hint.title).trim() } : {}),
              ...(hint?.originalTitle ? { originalTitle: String(hint.originalTitle).trim() } : {}),
              ...(hint?.description ? { description: cleanDescriptionText(hint.description) } : {}),
              ...(hint?.genres ? { genres: normalizeVideoGenres(hint.genres) } : {}),
              ...(hint?.directors ? { directors: normalizeVideoStringList(hint.directors, { maxItems: 5, maxLen: 80 }) } : {}),
              ...(hint?.year ? { year: Number(hint.year) } : {}),
              ...(opts.lock ? { manualLocked: true } : {})
            };
            const writeOpts = opts.overwriteLocked || opts.lock ? { config: cfg } : { config: cfg, scrapedFrom: store };
            await writeVideoEntryWithRetry(w.workKey, patch, writeOpts);
          }
          updated++;
          hitCover++;
          console.log(`  [ffmpeg-fallback] [${w.section}] ${w.rawName}`);
          continue;
        }

        const res = await scrapeSinglePosterWork(netClient, w, {
          config: cfg,
          mounts,
          cliOpts: opts,
          hint,
          tmdbApiKey,
          existingEntry: existing
        });

        let finalCover = res.coverResult;
        let finalCoverSource = res.coverSourceUsed;
        let fallbackFrame = null;

        // 若在线源未命中封面且显式允许 --fallback-ffmpeg，则使用本地清晰帧兜底
        if (!finalCover && res.needCover && opts.fallbackFfmpeg && !w.offline && w.primaryVideoRelPath) {
          const resolved = resolveVideoWorkDiskPath(w.diskUid, w.primaryVideoRelPath, { config: cfg, mounts });
          if (resolved?.absPath && !opts.dryRun) {
            try {
              fallbackFrame = await extractVideoFrameCover(resolved.absPath, coversDir, { maxWidth: 640, quality: 3 });
              finalCoverSource = 'ffmpeg-frame';
            } catch {}
          }
        }

        const m = res.meta;
        const hasUsefulData = Boolean(
          finalCover || fallbackFrame || m.description || m.genres.length || m.originalTitle || m.year || m.rating != null
        );
        if (!hasUsefulData) {
          unmatched.push({ section: w.section, rawName: w.rawName, queries: res.queries, reason: '未匹配到高置信源' });
          continue;
        }

        const addCover = Boolean(finalCover || fallbackFrame);
        const addDesc = Boolean(m.description && (!w.description || opts.force || m.description.length > w.description.length));

        if (opts.dryRun) {
          console.log(
            `  [dry-run] [${w.section}] ${w.rawName} => "${m.title || w.cleanTitle}" (${m.year || '-'}) ` +
            `| src=${m.source || finalCoverSource} | score=${m.matchedScore} | cov=${finalCover ? `${finalCover.width}x${finalCover.height}` : (addCover ? 'ffmpeg' : 'keep/none')} | desc=${m.description.length}字`
          );
        } else {
          const writeOpts = (opts.overwriteLocked || opts.lock || opts.only) ? { config: cfg } : { config: cfg, scrapedFrom: store };
          const saved = await writeVideoEntryWithRetry(w.workKey, () => {
            const patch = {};
            if (finalCover) {
              const savedCov = saveVideoCoverToCache(PORTAL_ROOT, finalCover.buffer, cfg);
              patch.coverHash = savedCov.hash;
              patch.coverExt = savedCov.ext;
              patch.coverSource = finalCoverSource || m.source || 'scraped';
              patch.coverUrl = finalCover.url;
              patch.coverWidth = savedCov.width || finalCover.width;
              patch.coverHeight = savedCov.height || finalCover.height;
            } else if (fallbackFrame) {
              patch.coverHash = fallbackFrame.hash;
              patch.coverExt = fallbackFrame.ext;
              patch.coverSource = 'ffmpeg-frame';
              patch.coverWidth = fallbackFrame.width;
              patch.coverHeight = fallbackFrame.height;
            }
            if (m.title && !w.hasNfo) patch.title = m.title;
            if (m.originalTitle && (!w.originalTitle || opts.force)) patch.originalTitle = m.originalTitle;
            if (m.year && (!w.year || opts.force)) patch.year = m.year;
            if (addDesc) patch.description = m.description;
            if (m.genres.length) {
              patch.genres = opts.force ? normalizeVideoGenres(m.genres) : normalizeVideoGenres([...m.genres, ...(w.genres || [])]);
            }
            if (m.rating != null && (w.rating == null || opts.force)) patch.rating = m.rating;
            if (m.directors.length && (!w.directors?.length || opts.force)) patch.directors = m.directors;
            if (m.actors.length && (!w.actors?.length || opts.force)) patch.actors = m.actors;
            if (m.sourceSiteUrl) patch.sourceSiteUrl = m.sourceSiteUrl;
            if (Object.keys(m.externalIds).length) {
              patch.externalIds = opts.force && !w.hasNfo ? { ...m.externalIds } : { ...(w.externalIds || {}), ...m.externalIds };
            }
            patch.confidence = fallbackFrame && !m.source ? 'fallback' : (m.confidence || 'medium');
            if (opts.lock) patch.manualLocked = true;
            return patch;
          }, writeOpts);

          if (!saved) {
            unmatched.push({ section: w.section, rawName: w.rawName, reason: '资料已并发变更，已保留当前版本' });
            continue;
          }
        }

        updated++;
        if (addCover) hitCover++;
        if (addDesc) hitDesc++;

        if (res.needCover && !addCover) {
          unmatched.push({ section: w.section, rawName: w.rawName, title: m.title, reason: '有资料但缺竖版官封', source: m.source });
        }
      } catch (err) {
        if (String(err?.code || '').startsWith('VIDEO_METADATA_')) {
          writeFailure = err;
          return;
        }
        unmatched.push({ section: w.section, rawName: w.rawName, reason: `异常: ${err.message}` });
      } finally {
        processed++;
        if (processed % 10 === 0 || processed === targets.length) {
          const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
          console.log(`[works 进度 ${processed}/${targets.length}] 更新:${updated} | 新封:${hitCover} | 新简介:${hitDesc} | 异常/未齐:${unmatched.length} | 耗时:${sec}s`);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (writeFailure) throw writeFailure;
  return { targeted: targets.length, updated, hitCover, hitDesc, unmatched };
}

async function runScopeBili({ netClient, indexData, store, cfg, opts }) {
  // 若指定了 --bili-log 且文件已存在，读取历史已确认失效的 BV 号，避免断点续传时重复请求下架稿件
  const knownGoneBvids = new Set();
  const prevGoneRecords = [];
  if (opts.biliLog && fs.existsSync(path.resolve(opts.biliLog))) {
    try {
      const prev = JSON.parse(fs.readFileSync(path.resolve(opts.biliLog), 'utf8'));
      for (const item of Array.isArray(prev?.goneList) ? prev.goneList : []) {
        if (item?.bvId) {
          knownGoneBvids.add(item.bvId);
          prevGoneRecords.push(item);
        }
      }
    } catch {}
  }

  let targets = indexData.works.filter((w) => w.aspect === 'landscape' && Boolean(w.bvId));
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));

  let skippedKnownGone = 0;
  targets = targets.filter((w) => {
    const existing = store.entries[w.workKey];
    if (existing?.manualLocked && !opts.overwriteLocked) return false;
    if (opts.force) return true;
    const hasCachedCover = Boolean(
      existing?.coverHash && existing?.coverExt &&
      resolveSafeVideoCoverFile(PORTAL_ROOT, existing.coverHash, existing.coverExt, cfg)
    );
    if (hasCachedCover) return false;
    if (knownGoneBvids.has(w.bvId)) {
      skippedKnownGone++;
      return false;
    }
    return true;
  });

  if (opts.limit > 0) targets = targets.slice(0, opts.limit);
  console.log(`[scrape-video-meta][bili] 目标 B 站横版视频: ${targets.length} 条 (已跳过历史失效:${skippedKnownGone}, delay>=${opts.biliDelay}ms, force=${opts.force}, dryRun=${opts.dryRun})`);
  if (targets.length === 0) return { targeted: 0, hitCover: 0, gone: 0, rateLimited: false, failed: [], goneList: prevGoneRecords };

  let processed = 0;
  let hitCover = 0;
  let gone = 0;
  let cacheHits = 0;
  let consecutiveRateLimit = 0;
  let abortedByRateLimit = false;
  const failed = [];
  const goneList = [...prevGoneRecords];
  const bvidCache = new Map();
  const startedAt = Date.now();

  // B 站严格串行礼貌拉取，绝不并发冲接口；同 BV 多 P 复用进程内查询结果
  for (const w of targets) {
    if (opts.dryRun) {
      processed++;
      console.log(`  [dry-run][bili] ${w.bvId} | ${w.groupPath || w.section} | ${w.title}`);
      continue;
    }

    try {
      let res;
      if (bvidCache.has(w.bvId)) {
        res = bvidCache.get(w.bvId);
        cacheHits++;
      } else {
        res = await scrapeSingleBilibiliWork(netClient, w);
        if (res.status === 'ok' || res.status === 'gone') {
          bvidCache.set(w.bvId, res);
        }
      }

      if (res.status === 'ratelimit') {
        consecutiveRateLimit++;
        failed.push({ workKey: w.workKey, bvId: w.bvId, title: w.title, reason: res.reason });
        const curDelay = netClient.hostMinDelay.get('api.bilibili.com') || opts.biliDelay;
        const nextDelay = Math.min(2000, curDelay + 300);
        netClient.hostMinDelay.set('api.bilibili.com', nextDelay);
        console.warn(`[bili 风控退避 ${consecutiveRateLimit}/3] ${w.bvId}: ${res.reason}，请求间隔上调至 ${nextDelay}ms`);
        if (consecutiveRateLimit >= 3) {
          abortedByRateLimit = true;
          console.warn('[bili] 连续触发 3 次风控，已安全熔断并保留已完成断点。请稍后调大 --bili-delay 继续断点续传。');
          break;
        }
        await sleep(5000 * consecutiveRateLimit);
        continue;
      }

      consecutiveRateLimit = 0;
      if (res.status === 'gone') {
        gone++;
        const rec = { workKey: w.workKey, bvId: w.bvId, title: w.title, reason: res.reason };
        failed.push(rec);
        goneList.push(rec);
        continue;
      }
      if (res.status !== 'ok') {
        failed.push({ workKey: w.workKey, bvId: w.bvId, title: w.title, reason: res.reason || 'unknown' });
        continue;
      }

      const writeOpts = opts.overwriteLocked ? { config: cfg } : { config: cfg, scrapedFrom: store };
      await writeVideoEntryWithRetry(w.workKey, () => {
        const patch = { ...res.patch };
        if (res.coverResult) {
          const savedCov = saveVideoCoverToCache(PORTAL_ROOT, res.coverResult.buffer, cfg);
          patch.coverHash = savedCov.hash;
          patch.coverExt = savedCov.ext;
          patch.coverSource = 'bilibili';
          patch.coverUrl = res.coverResult.url;
          patch.coverWidth = savedCov.width || res.coverResult.width;
          patch.coverHeight = savedCov.height || res.coverResult.height;
        }
        return patch;
      }, writeOpts);

      if (res.coverResult) hitCover++;
      else failed.push({ workKey: w.workKey, bvId: w.bvId, title: w.title, reason: '封面图下载或校验未通过' });
    } catch (err) {
      if (String(err?.code || '').startsWith('VIDEO_METADATA_')) throw err;
      failed.push({ workKey: w.workKey, bvId: w.bvId, title: w.title, reason: err.message });
    } finally {
      processed++;
      if (processed % 25 === 0 || processed === targets.length) {
        const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`[bili 进度 ${processed}/${targets.length}] 成功封面:${hitCover} | 多P复用:${cacheHits} | 已失效:${gone} | 异常:${failed.length - gone} | 耗时:${sec}s`);
      }
    }
  }

  if (opts.biliLog && !opts.dryRun) {
    const outPath = path.resolve(opts.biliLog);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // 按 workKey 去重合并 goneList
    const dedupGone = [];
    const seenKeys = new Set();
    for (const g of goneList) {
      const k = g.workKey || g.bvId;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      dedupGone.push(g);
    }
    fs.writeFileSync(outPath, JSON.stringify({
      updatedAt: new Date().toISOString(),
      lastRun: {
        targeted: targets.length,
        processed,
        hitCover,
        cacheHits,
        gone,
        otherFailed: Math.max(0, failed.length - gone),
        rateLimited: abortedByRateLimit
      },
      goneList: dedupGone,
      otherFailedList: failed.filter((f) => !String(f.reason || '').includes('不可公开访问') && !String(f.reason || '').includes('已失效'))
    }, null, 2), 'utf8');
  }

  return { targeted: targets.length, hitCover, gone, rateLimited: abortedByRateLimit, failed, goneList };
}

async function runScopeFfmpeg({ indexData, store, cfg, mounts, opts }) {
  const ffmpegExe = resolveFfmpegExe();
  if (!ffmpegExe) {
    throw new Error('未检测到本机可用 ffmpeg，无法执行 --scope=ffmpeg 抽帧任务');
  }
  const { coversDir } = resolveVideoMetaStoragePaths(PORTAL_ROOT, cfg);

  let targets = indexData.works.filter((w) => {
    if (w.offline) return false;
    if (w.mediaKind !== 'work' && w.mediaKind !== 'video') return false;
    if (!w.primaryVideoRelPath) return false;
    return true;
  });
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));

  targets = targets.filter((w) => {
    const existing = store.entries[w.workKey];
    if (existing?.manualLocked && !opts.overwriteLocked) return false;
    if (opts.force) return true;
    const hasCov = w.hasCover && (
      w.coverSource === 'local-poster' ||
      Boolean(existing?.coverHash && resolveSafeVideoCoverFile(PORTAL_ROOT, existing.coverHash, existing.coverExt, cfg))
    );
    return !hasCov;
  });

  if (opts.limit > 0) targets = targets.slice(0, opts.limit);
  console.log(`[scrape-video-meta][ffmpeg] 目标待抽帧视频: ${targets.length} 条 (ffmpeg=${ffmpegExe}, force=${opts.force}, dryRun=${opts.dryRun})`);
  if (targets.length === 0) return { targeted: 0, extracted: 0, failed: [] };

  let processed = 0;
  let extracted = 0;
  const failed = [];
  const startedAt = Date.now();
  const concurrency = opts.concurrency || 2;
  let cursor = 0;
  let writeFailure = null;

  async function worker() {
    while (!writeFailure) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const w = targets[idx];
      try {
        const resolved = resolveVideoWorkDiskPath(w.diskUid, w.primaryVideoRelPath, { config: cfg, mounts });
        if (!resolved?.absPath) {
          failed.push({ section: w.section, title: w.title, reason: '盘内视频路径不可访问' });
          continue;
        }
        if (opts.dryRun) {
          console.log(`  [dry-run][ffmpeg] [${w.section}] ${w.title} <- ${w.primaryVideoRelPath}`);
          extracted++;
          continue;
        }
        const frame = await extractVideoFrameCover(resolved.absPath, coversDir, {
          ffmpegExe,
          maxWidth: 640,
          quality: 3,
          ...(opts.seekSec !== null ? { seekSec: opts.seekSec } : {})
        });
        const writeOpts = opts.overwriteLocked ? { config: cfg } : { config: cfg, scrapedFrom: store };
        await writeVideoEntryWithRetry(w.workKey, {
          coverHash: frame.hash,
          coverExt: frame.ext,
          coverSource: 'ffmpeg-frame',
          coverWidth: frame.width,
          coverHeight: frame.height,
          confidence: 'fallback'
        }, writeOpts);
        extracted++;
      } catch (err) {
        if (String(err?.code || '').startsWith('VIDEO_METADATA_')) {
          writeFailure = err;
          return;
        }
        failed.push({ section: w.section, title: w.title, reason: err.message });
      } finally {
        processed++;
        if (processed % 20 === 0 || processed === targets.length) {
          const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
          console.log(`[ffmpeg 进度 ${processed}/${targets.length}] 成功抽帧:${extracted} | 失败:${failed.length} | 耗时:${sec}s`);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (writeFailure) throw writeFailure;
  return { targeted: targets.length, extracted, failed };
}

// ============================================================================
// V3.2 增量富化 1：本地 NFO 与 fanart.jpg 增量导入（只读原盘、清洗旧英文 tag）
// ============================================================================

export function cleanLegacyEnrichedGenres(existingGenres = [], nfoGenres = []) {
  const fromNfo = normalizeVideoGenres(nfoGenres);
  if (fromNfo.length > 0) return fromNfo;
  const normalized = normalizeVideoGenres(existingGenres);
  // 剥离未能映射到标准中文类型的纯英文杂乱 <tag>（如 cyberpunk / time travel）
  return normalized.filter((g) => /[\u4e00-\u9fff]/.test(g));
}

function mergeVideoRatings(existingRatings = [], incomingRatings = []) {
  const bySource = new Map();
  for (const r of Array.isArray(existingRatings) ? existingRatings : []) {
    const src = String(r?.source || '').trim().toLowerCase();
    if (!src || !Number.isFinite(Number(r?.value))) continue;
    bySource.set(src, {
      source: src,
      value: Math.round(Number(r.value) * 10) / 10,
      votes: Math.max(0, Math.round(Number(r.votes) || 0)),
      isDefault: Boolean(r.isDefault)
    });
  }
  for (const r of Array.isArray(incomingRatings) ? incomingRatings : []) {
    const src = String(r?.source || '').trim().toLowerCase();
    if (!src || !Number.isFinite(Number(r?.value)) || Number(r.value) <= 0) continue;
    const prev = bySource.get(src);
    const val = Math.round(Number(r.value) * 10) / 10;
    const votes = Math.max(0, Math.round(Number(r.votes) || 0));
    if (!prev) {
      bySource.set(src, { source: src, value: val, votes, isDefault: Boolean(r.isDefault) && bySource.size === 0 });
    } else if (votes > prev.votes || (prev.votes === 0 && votes === 0 && val !== prev.value)) {
      bySource.set(src, { ...prev, value: val, votes: Math.max(prev.votes, votes) });
    }
  }
  return [...bySource.values()].slice(0, 5);
}

function mergeMediaInfoObjects(existingMi, incomingMi, { force = false } = {}) {
  if (!incomingMi || typeof incomingMi !== 'object') return existingMi || null;
  if (!existingMi || typeof existingMi !== 'object') return { ...incomingMi };
  if (force) {
    return {
      ...existingMi,
      ...incomingMi,
      sourceType: incomingMi.sourceType || existingMi.sourceType || ''
    };
  }
  return {
    resolution: existingMi.resolution || incomingMi.resolution || '',
    width: existingMi.width || incomingMi.width || 0,
    height: existingMi.height || incomingMi.height || 0,
    videoCodec: existingMi.videoCodec || incomingMi.videoCodec || '',
    hdr: existingMi.hdr || incomingMi.hdr || '',
    fps: existingMi.fps || incomingMi.fps || 0,
    ...(existingMi.durationSeconds > 0
      ? { durationSeconds: existingMi.durationSeconds }
      : (incomingMi.durationSeconds > 0 ? { durationSeconds: incomingMi.durationSeconds } : {})),
    audioTracks: (Array.isArray(existingMi.audioTracks) && existingMi.audioTracks.length > 0)
      ? existingMi.audioTracks
      : (incomingMi.audioTracks || []),
    subtitleLangs: (Array.isArray(existingMi.subtitleLangs) && existingMi.subtitleLangs.length > 0)
      ? existingMi.subtitleLangs
      : (incomingMi.subtitleLangs || []),
    sourceType: existingMi.sourceType || incomingMi.sourceType || ''
  };
}

export function importLocalFanartFile(portalRoot, absFanartPath, cfg = null) {
  if (!portalRoot || !absFanartPath) return null;
  const st = fs.lstatSync(absFanartPath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size < 64 || st.size > MAX_VIDEO_COVER_UPLOAD_BYTES) {
    return null;
  }
  const buf = fs.readFileSync(absFanartPath);
  const saved = saveVideoCoverToCache(portalRoot, buf, cfg);
  return { fanartHash: saved.hash, fanartExt: saved.ext };
}

export function buildNfoEnrichPatch(parsedNfo, existingEntry = {}, { force = false, overwriteLocked = false } = {}) {
  const prev = existingEntry && typeof existingEntry === 'object' ? existingEntry : {};
  if (prev.manualLocked && !overwriteLocked) {
    return { patch: {}, castCandidates: [] };
  }
  if (!parsedNfo || typeof parsedNfo !== 'object') {
    return { patch: {}, castCandidates: [] };
  }
  const patch = {};
  if (parsedNfo.tagline && (force || !prev.tagline)) patch.tagline = parsedNfo.tagline;
  if (parsedNfo.premiered && (force || !prev.premiered)) patch.premiered = parsedNfo.premiered;
  if (parsedNfo.country?.length && (force || !prev.country?.length)) patch.country = parsedNfo.country;
  if (parsedNfo.mpaa && (force || !prev.mpaa)) patch.mpaa = parsedNfo.mpaa;
  if (parsedNfo.writers?.length && (force || !prev.writers?.length)) patch.writers = parsedNfo.writers;
  if (parsedNfo.studios?.length && (force || !prev.studios?.length)) patch.studios = parsedNfo.studios;
  if (parsedNfo.directors?.length && (force || !prev.directors?.length)) patch.directors = parsedNfo.directors;
  if (parsedNfo.actors?.length && (force || !prev.actors?.length)) patch.actors = parsedNfo.actors;
  if (parsedNfo.year > 0 && (force || !prev.year)) patch.year = parsedNfo.year;
  if (parsedNfo.runtimeMinutes > 0 && (force || !prev.runtimeMinutes)) patch.runtimeMinutes = parsedNfo.runtimeMinutes;
  if (parsedNfo.description && (force || !prev.description)) patch.description = parsedNfo.description;

  if (parsedNfo.ratings?.length) {
    const mergedRatings = mergeVideoRatings(prev.ratings, parsedNfo.ratings);
    if (mergedRatings.length > 0 && JSON.stringify(mergedRatings) !== JSON.stringify(prev.ratings || [])) {
      patch.ratings = mergedRatings;
    }
  }
  if (parsedNfo.externalIds && Object.keys(parsedNfo.externalIds).length > 0) {
    const mergedIds = { ...parsedNfo.externalIds, ...(prev.externalIds || {}) };
    if (JSON.stringify(mergedIds) !== JSON.stringify(prev.externalIds || {})) {
      patch.externalIds = mergedIds;
    }
  }
  if (parsedNfo.mediaInfo) {
    const mergedMi = mergeMediaInfoObjects(prev.mediaInfo, parsedNfo.mediaInfo, { force });
    if (mergedMi && JSON.stringify(mergedMi) !== JSON.stringify(prev.mediaInfo || null)) {
      patch.mediaInfo = mergedMi;
    }
  }

  // 清洗旧条目中混入杂乱英文 <tag> 的 genres（仅当非 manualLocked 时；上方已守卫）
  const cleanedGenres = cleanLegacyEnrichedGenres(prev.genres, parsedNfo.genres);
  if (JSON.stringify(cleanedGenres) !== JSON.stringify(prev.genres || [])) {
    patch.genres = cleanedGenres;
  }

  // 暂存含 avatarUrl 的 castCandidates 供 --enrich-avatars 使用；落盘 patch 严禁残留 avatarUrl
  const castCandidates = Array.isArray(parsedNfo.cast) ? parsedNfo.cast.slice(0, 12) : [];
  if (castCandidates.length > 0 && (force || !prev.cast?.length)) {
    const prevAvatarMap = new Map();
    for (const c of Array.isArray(prev.cast) ? prev.cast : []) {
      const k = String(c?.name || '').trim().toLowerCase();
      if (k && c.avatarHash && c.avatarExt) prevAvatarMap.set(k, { avatarHash: c.avatarHash, avatarExt: c.avatarExt });
    }
    patch.cast = castCandidates
      .map((c) => {
        const name = String(c?.name || '').trim().slice(0, 80);
        if (!name) return null;
        const role = String(c?.role || '').trim().slice(0, 120);
        const savedAv = prevAvatarMap.get(name.toLowerCase());
        return savedAv ? { name, role, ...savedAv } : { name, role };
      })
      .filter(Boolean);
  }

  return { patch, castCandidates };
}

export async function runEnrichNfo({
  indexData,
  store,
  cfg,
  mounts,
  opts,
  netClient = null,
  portalRoot = PORTAL_ROOT,
  avatarUrlCache = null,
  fetchAvatarFn = null
}) {
  let targets = (indexData?.works || []).filter((w) => {
    if (w.offline) return false;
    return Boolean(w.localFanartRelPath || w.nfoRelPath);
  });
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));
  if (opts.limit > 0) targets = targets.slice(0, opts.limit);

  console.log(`[scrape-video-meta][enrich-nfo] 目标本地 NFO/Fanart 作品: ${targets.length} 部 (avatars=${Boolean(opts.enrichAvatars)}, dryRun=${Boolean(opts.dryRun)})`);
  let updated = 0;
  let fanartImported = 0;
  let nfoParsedCount = 0;
  let genresCleaned = 0;
  let avatarsDownloaded = 0;
  let skippedLocked = 0;
  const failed = [];
  const urlCache = avatarUrlCache || new Map();

  for (const w of targets) {
    const existing = store.entries[w.workKey] || {};
    if (existing.manualLocked && !opts.overwriteLocked) {
      skippedLocked++;
      continue;
    }
    try {
      const combinedPatch = {};
      let castCandidates = [];

      // 1) 安全只读导入本地 fanart.jpg 至 coversDir（严禁改动原盘文件与既有 coverHash）
      if (w.localFanartRelPath) {
        const hasValidFanart = Boolean(
          !opts.force &&
          existing.fanartHash &&
          existing.fanartExt &&
          resolveSafeVideoCoverFile(portalRoot, existing.fanartHash, existing.fanartExt, cfg)
        );
        if (!hasValidFanart) {
          const resolvedFanart = resolveVideoWorkDiskPath(w.diskUid, w.localFanartRelPath, { config: cfg, mounts });
          if (resolvedFanart?.absPath) {
            if (opts.dryRun) {
              fanartImported++;
            } else {
              const imported = importLocalFanartFile(portalRoot, resolvedFanart.absPath, cfg);
              if (imported) {
                combinedPatch.fanartHash = imported.fanartHash;
                combinedPatch.fanartExt = imported.fanartExt;
                fanartImported++;
              }
            }
          }
        }
      }

      // 2) 只读解析 .nfo 并清洗旧条目中的杂乱英文 <tag>
      if (w.nfoRelPath) {
        const resolvedNfo = resolveVideoWorkDiskPath(w.diskUid, w.nfoRelPath, { config: cfg, mounts });
        if (resolvedNfo?.absPath) {
          const st = fs.lstatSync(resolvedNfo.absPath, { throwIfNoEntry: false });
          if (st && st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 2 * 1024 * 1024) {
            const rawXml = fs.readFileSync(resolvedNfo.absPath, 'utf8');
            const parsed = parseNfoXml(rawXml);
            if (parsed) {
              nfoParsedCount++;
              const { patch, castCandidates: cands } = buildNfoEnrichPatch(parsed, existing, {
                force: opts.force,
                overwriteLocked: opts.overwriteLocked
              });
              if (patch.genres) genresCleaned++;
              Object.assign(combinedPatch, patch);
              castCandidates = cands;
            }
          }
        }
      }

      // 3) 若开启 --enrich-avatars 且存在待下载头像，安全缓存并清除临时 avatarUrl
      if (opts.enrichAvatars && castCandidates.length > 0 && opts.avatarLimit > 0) {
        const avRes = await cacheCastAvatars(castCandidates, existing.cast || [], {
          portalRoot,
          config: cfg,
          netClient,
          avatarLimit: opts.avatarLimit,
          dryRun: opts.dryRun,
          urlCache,
          fetchAvatarFn
        });
        avatarsDownloaded += avRes.downloaded;
        if (avRes.cast.length > 0 && JSON.stringify(avRes.cast) !== JSON.stringify(existing.cast || [])) {
          combinedPatch.cast = avRes.cast;
        }
      }

      if (Object.keys(combinedPatch).length === 0) continue;
      if (opts.dryRun) {
        updated++;
        continue;
      }

      const writeOpts = opts.overwriteLocked
        ? { config: cfg, portalRoot }
        : { config: cfg, portalRoot, scrapedFrom: store };
      const savedEntry = await writeVideoEntryWithRetry(w.workKey, combinedPatch, writeOpts);
      if (savedEntry) {
        store.entries[w.workKey] = savedEntry;
        updated++;
      }
    } catch (err) {
      if (String(err?.code || '').startsWith('VIDEO_METADATA_')) throw err;
      failed.push({ workKey: w.workKey, title: w.title, reason: err?.message || String(err) });
    }
  }

  console.log(`[enrich-nfo] 完成: 目标=${targets.length}, 更新=${updated}, fanart导入=${fanartImported}, NFO解析=${nfoParsedCount}, 标签清洗=${genresCleaned}, 头像新增=${avatarsDownloaded}, 锁跳过=${skippedLocked}, 异常=${failed.length}`);
  return { targeted: targets.length, updated, fanartImported, nfoParsedCount, genresCleaned, avatarsDownloaded, skippedLocked, failed };
}

// ============================================================================
// V3.2 增量富化 2：Bangumi 深度主创 / 声优 / 角色头像富化（限速 >= 600ms）
// ============================================================================

const BGM_STAFF_ROLE_MAP = Object.freeze({
  '原作': { role: '原作', order: 1 },
  '原案': { role: '原作', order: 1 },
  '总监督': { role: '总监督', order: 2 },
  '総監督': { role: '总监督', order: 2 },
  '监督': { role: '监督', order: 2 },
  '監督': { role: '监督', order: 2 },
  '总导演': { role: '导演', order: 3 },
  '导演': { role: '导演', order: 3 },
  '系列构成': { role: '系列构成', order: 4 },
  'シリーズ構成': { role: '系列构成', order: 4 },
  '音乐': { role: '音乐', order: 5 },
  '音楽': { role: '音乐', order: 5 },
  '动画制作': { role: '动画制作', order: 6 },
  'アニメーション制作': { role: '动画制作', order: 6 },
  '制作公司': { role: '制作公司', order: 7 },
  '制作': { role: '制作公司', order: 7 },
  '製作': { role: '制作公司', order: 7 }
});

function normalizeBgmImageHttps(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  if (/^http:\/\//i.test(s)) return s.replace(/^http:\/\//i, 'https://');
  return /^https:\/\//i.test(s) ? s : '';
}

export function deriveBroadcastSeason(dateStr) {
  const m = String(dateStr || '').trim().match(/^((?:19|20)\d{2})-(\d{1,2})(?:-\d{1,2})?/);
  if (!m) return '';
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return '';
  const seasonMonth = month <= 3 ? 1 : (month <= 6 ? 4 : (month <= 9 ? 7 : 10));
  return `${year}年${seasonMonth}月`;
}

export function parseBangumiSubjectEnrichment(subjectData, existingEntry = {}, { force = false } = {}) {
  if (!subjectData || typeof subjectData !== 'object') return {};
  const prev = existingEntry && typeof existingEntry === 'object' ? existingEntry : {};
  const patch = {};

  const dm = String(subjectData.date || '').trim().match(/^((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})/);
  const premiered = dm ? `${dm[1]}-${dm[2].padStart(2, '0')}-${dm[3].padStart(2, '0')}` : '';
  if (premiered && (force || !prev.premiered)) patch.premiered = premiered;

  const epRaw = Number(subjectData.total_episodes || subjectData.eps || 0);
  if (Number.isInteger(epRaw) && epRaw > 0 && epRaw <= 99999 && (force || !prev.episodeTotal)) {
    patch.episodeTotal = epRaw;
  }

  const season = deriveBroadcastSeason(premiered || subjectData.date || prev.premiered || '');
  if (season && (force || !prev.broadcastSeason)) patch.broadcastSeason = season;

  const score = Number(subjectData.rating?.score || 0);
  const votes = Math.max(0, Math.round(Number(subjectData.rating?.total || 0)));
  if (score > 0 && score <= 10) {
    const mergedRatings = mergeVideoRatings(prev.ratings, [{
      source: 'bangumi',
      value: Math.round(score * 10) / 10,
      votes,
      isDefault: !(Array.isArray(prev.ratings) && prev.ratings.length > 0)
    }]);
    if (mergedRatings.length > 0 && JSON.stringify(mergedRatings) !== JSON.stringify(prev.ratings || [])) {
      patch.ratings = mergedRatings;
    }
  }

  const studios = normalizeVideoStringList(
    extractBangumiInfoboxList(subjectData.infobox, ['动画制作', '制作公司', '制作', '制片厂', '出品']),
    { maxItems: 4, maxLen: 80 }
  );
  if (studios.length > 0 && (force || !prev.studios?.length)) {
    patch.studios = studios;
  }

  if (!prev.manualLocked && (force || !Array.isArray(prev.genres) || prev.genres.length < 2)) {
    const bgmGenres = extractBangumiGenres(subjectData.tags);
    if (bgmGenres.length > 0) {
      const mergedGenres = normalizeVideoGenres([...(prev.genres || []), ...bgmGenres]);
      if (mergedGenres.length > 0 && JSON.stringify(mergedGenres) !== JSON.stringify(prev.genres || [])) {
        patch.genres = mergedGenres;
      }
    }
  }
  return patch;
}

export function parseBangumiPersonsToStaff(personsList = [], { maxItems = 12 } = {}) {
  const limit = Math.max(1, Math.min(16, Math.floor(Number(maxItems) || 12)));
  const candidates = [];
  for (const item of Array.isArray(personsList) ? personsList : []) {
    const rel = String(item?.relation || '').trim();
    const mapped = BGM_STAFF_ROLE_MAP[rel];
    if (!mapped) continue;
    const name = String(item?.name || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 80);
    if (!name) continue;
    candidates.push({ role: mapped.role, name, order: mapped.order });
  }
  candidates.sort((a, b) => a.order - b.order);
  const out = [];
  const seen = new Set();
  for (const c of candidates) {
    const key = `${c.role.toLowerCase()}::${c.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role: c.role, name: c.name });
    if (out.length >= limit) break;
  }
  return out;
}

export function parseBangumiCharactersToCast(charactersList = [], { maxItems = 10 } = {}) {
  const limit = Math.max(1, Math.min(12, Math.floor(Number(maxItems) || 10)));
  const ranked = [];
  for (const ch of Array.isArray(charactersList) ? charactersList : []) {
    const rel = String(ch?.relation || '').trim();
    const isMain = rel === '主角';
    const isSupport = rel === '配角';
    if (!isMain && !isSupport) continue;
    const charName = String(ch?.name || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 120);
    if (!charName) continue;
    const actors = Array.isArray(ch?.actors) ? ch.actors : [];
    const primaryActor = actors.find((a) => String(a?.name || '').trim()) || null;
    const actorName = primaryActor ? String(primaryActor.name).replace(/[\x00-\x1f]/g, '').trim().slice(0, 80) : '';
    const avatarUrl = normalizeBgmImageHttps(
      ch?.images?.medium || ch?.images?.large || ch?.images?.grid || ch?.images?.small ||
      primaryActor?.images?.medium || primaryActor?.images?.large || primaryActor?.images?.grid || ''
    );
    ranked.push({
      priority: isMain ? 0 : 1,
      name: actorName || charName,
      role: actorName ? charName : rel,
      avatarUrl
    });
  }
  ranked.sort((a, b) => a.priority - b.priority);
  const out = [];
  const seen = new Set();
  for (const item of ranked) {
    const key = `${item.name.toLowerCase()}::${item.role.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: item.name, role: item.role, avatarUrl: item.avatarUrl });
    if (out.length >= limit) break;
  }
  return out;
}

export function needsBangumiEnrichment(entry = {}, { enrichAvatars = false, avatarLimit = 8, force = false } = {}) {
  if (force) return true;
  const e = entry && typeof entry === 'object' ? entry : {};
  const hasStaff = Array.isArray(e.staff) && e.staff.length > 0;
  const hasCast = Array.isArray(e.cast) && e.cast.length > 0;
  const hasEp = Number(e.episodeTotal) > 0;
  const hasSeason = Boolean(e.broadcastSeason);
  if (!hasStaff || !hasCast || !hasEp || !hasSeason) return true;
  if (enrichAvatars && avatarLimit > 0 && hasCast && !e.cast.some((c) => c?.avatarHash && c?.avatarExt)) {
    return true;
  }
  return false;
}

export async function runEnrichBangumi({
  netClient,
  indexData,
  store,
  cfg,
  opts,
  portalRoot = PORTAL_ROOT,
  avatarUrlCache = null,
  fetchJsonFn = null,
  fetchAvatarFn = null
}) {
  if (netClient?.hostMinDelay) {
    const cur = Number(netClient.hostMinDelay.get('api.bgm.tv') || 0);
    netClient.hostMinDelay.set('api.bgm.tv', Math.max(600, cur));
  }

  let targets = (indexData?.works || []).filter((w) => {
    const existing = store.entries[w.workKey] || {};
    if (existing.manualLocked && !opts.overwriteLocked) return false;
    const bgmId = String(existing.externalIds?.bangumi || w.externalIds?.bangumi || '').trim();
    if (!/^\d+$/.test(bgmId)) return false;
    return needsBangumiEnrichment(existing, {
      enrichAvatars: opts.enrichAvatars,
      avatarLimit: opts.avatarLimit,
      force: opts.force
    });
  });
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));
  if (opts.limit > 0) targets = targets.slice(0, opts.limit);

  console.log(`[scrape-video-meta][enrich-bangumi] 目标 Bangumi 深度富化作品: ${targets.length} 部 (interval>=600ms, avatars=${Boolean(opts.enrichAvatars)}, dryRun=${Boolean(opts.dryRun)})`);
  let updated = 0;
  let avatarsDownloaded = 0;
  let apiCalls = 0;
  const failed = [];
  const urlCache = avatarUrlCache || new Map();
  const bgmHeaders = { 'User-Agent': UA_API, Accept: 'application/json' };
  const doFetchJson = fetchJsonFn || ((url) => netClient.fetchJson(url, { headers: bgmHeaders, timeoutMs: 12000, maxRetries: 2 }));

  for (const w of targets) {
    const existing = store.entries[w.workKey] || {};
    const bgmId = String(existing.externalIds?.bangumi || w.externalIds?.bangumi || '').trim();
    if (opts.dryRun) {
      updated++;
      continue;
    }
    try {
      const patch = {};
      const needSubject = opts.force || !existing.episodeTotal || !existing.broadcastSeason || !existing.premiered || !existing.studios?.length || !(existing.ratings || []).some((r) => r.source === 'bangumi');
      const needPersons = opts.force || !existing.staff?.length;
      const needCharacters = opts.force || !existing.cast?.length || (opts.enrichAvatars && opts.avatarLimit > 0 && !existing.cast.some((c) => c?.avatarHash && c?.avatarExt));

      if (needSubject) {
        apiCalls++;
        const r = await doFetchJson(`https://api.bgm.tv/v0/subjects/${bgmId}`);
        if (r?.ok && r.data?.id) {
          Object.assign(patch, parseBangumiSubjectEnrichment(r.data, existing, { force: opts.force }));
        }
      }

      if (needPersons) {
        apiCalls++;
        const r = await doFetchJson(`https://api.bgm.tv/v0/subjects/${bgmId}/persons`);
        if (r?.ok && Array.isArray(r.data)) {
          const staff = parseBangumiPersonsToStaff(r.data, { maxItems: 12 });
          if (staff.length > 0) patch.staff = staff;
        }
      }

      if (needCharacters) {
        apiCalls++;
        const r = await doFetchJson(`https://api.bgm.tv/v0/subjects/${bgmId}/characters`);
        if (r?.ok && Array.isArray(r.data)) {
          const castCandidates = parseBangumiCharactersToCast(r.data, { maxItems: 10 });
          if (castCandidates.length > 0) {
            const avRes = await cacheCastAvatars(castCandidates, existing.cast || [], {
              portalRoot,
              config: cfg,
              netClient,
              avatarLimit: opts.enrichAvatars ? opts.avatarLimit : 0,
              dryRun: opts.dryRun,
              urlCache,
              fetchAvatarFn
            });
            avatarsDownloaded += avRes.downloaded;
            if (avRes.cast.length > 0 && JSON.stringify(avRes.cast) !== JSON.stringify(existing.cast || [])) {
              patch.cast = avRes.cast;
              if (!existing.actors?.length) {
                patch.actors = normalizeVideoStringList(avRes.cast.map((c) => c.name), { maxItems: 8, maxLen: 80 });
              }
            }
          }
        }
      }

      if (Object.keys(patch).length === 0) continue;
      const writeOpts = opts.overwriteLocked
        ? { config: cfg, portalRoot }
        : { config: cfg, portalRoot, scrapedFrom: store };
      const savedEntry = await writeVideoEntryWithRetry(w.workKey, patch, writeOpts);
      if (savedEntry) {
        store.entries[w.workKey] = savedEntry;
        updated++;
      }
    } catch (err) {
      if (String(err?.code || '').startsWith('VIDEO_METADATA_')) throw err;
      failed.push({ workKey: w.workKey, bgmId, title: w.title, reason: err?.message || String(err) });
    }
  }

  console.log(`[enrich-bangumi] 完成: 目标=${targets.length}, 更新=${updated}, API请求=${apiCalls}, 头像新增=${avatarsDownloaded}, 异常=${failed.length}`);
  return { targeted: targets.length, updated, apiCalls, avatarsDownloaded, failed };
}

// ============================================================================
// V3.2 增量富化 3：B 站扩展字段（pubDate / danmakuCount / biliOwner / biliPages）
// ============================================================================

export function extractBiliExtendedFields(apiData) {
  if (!apiData || typeof apiData !== 'object') return {};
  const out = {};
  const pubSec = Number(apiData.pubdate || 0);
  if (Number.isFinite(pubSec) && pubSec > 1000000000 && pubSec < 4102444800) {
    // 按东八区（UTC+8）输出投稿日期 YYYY-MM-DD，不受宿主机时区影响
    out.pubDate = new Date((pubSec + 8 * 3600) * 1000).toISOString().slice(0, 10);
  }
  const rawDanmaku = apiData.stat?.danmaku;
  if (rawDanmaku !== undefined && rawDanmaku !== null && rawDanmaku !== '') {
    const dm = Math.round(Number(rawDanmaku));
    if (Number.isFinite(dm) && dm >= 0 && dm <= 1e12) out.danmakuCount = dm;
  }
  const ownerName = String(apiData.owner?.name || '').replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (ownerName) out.biliOwner = ownerName;
  const pagesRaw = Number(apiData.videos) > 0
    ? Number(apiData.videos)
    : (Array.isArray(apiData.pages) ? apiData.pages.length : 0);
  if (Number.isInteger(pagesRaw) && pagesRaw > 0 && pagesRaw <= 99999) {
    out.biliPages = pagesRaw;
  }
  return out;
}

export async function runEnrichBili({
  netClient,
  indexData,
  store,
  cfg,
  opts,
  portalRoot = PORTAL_ROOT,
  fetchViewFn = null
}) {
  let targets = (indexData?.works || []).filter((w) => {
    const bvid = String(w.bvId || '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return false;
    const existing = store.entries[w.workKey] || {};
    if (existing.manualLocked && !opts.overwriteLocked) return false;
    if (opts.force) return true;
    return !existing.pubDate || typeof existing.danmakuCount !== 'number';
  });
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));
  if (opts.limit > 0) targets = targets.slice(0, opts.limit);

  console.log(`[scrape-video-meta][enrich-bili] 目标 B 站扩展字段补齐: ${targets.length} 条 (delay>=${opts.biliDelay}ms, dryRun=${Boolean(opts.dryRun)})`);
  let updated = 0;
  let cacheHits = 0;
  let gone = 0;
  let rateLimited = false;
  let rateLimitReason = '';
  const failed = [];
  const bvidCache = new Map();

  const doFetchView = fetchViewFn || (async (bvid) => {
    const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    return netClient.fetchJson(url, {
      headers: {
        'User-Agent': UA_DESKTOP,
        Referer: 'https://www.bilibili.com/',
        Accept: 'application/json, text/plain, */*'
      },
      timeoutMs: 12000,
      maxRetries: 0
    });
  });

  for (const w of targets) {
    const bvid = String(w.bvId || '').trim();
    if (opts.dryRun) {
      updated++;
      continue;
    }
    try {
      let r;
      if (bvidCache.has(bvid)) {
        r = bvidCache.get(bvid);
        cacheHits++;
      } else {
        r = await doFetchView(bvid);
        if (r?.status === 412 || r?.status === 429) {
          rateLimited = true;
          rateLimitReason = `HTTP ${r.status}`;
          failed.push({ workKey: w.workKey, bvId: bvid, title: w.title, reason: rateLimitReason });
          console.warn(`[enrich-bili] 触发风控 (${rateLimitReason})，立即熔断并已原子保留已完成进度 (${updated} 条)。`);
          break;
        }
        const code = Number(r?.data?.code);
        if (code === -412 || code === -352) {
          rateLimited = true;
          rateLimitReason = `BILI_CODE_${code}`;
          failed.push({ workKey: w.workKey, bvId: bvid, title: w.title, reason: rateLimitReason });
          console.warn(`[enrich-bili] 触发风控 (${rateLimitReason})，立即熔断并已原子保留已完成进度 (${updated} 条)。`);
          break;
        }
        if (code === -404 || code === -403 || code === 62002 || code === 62004 || code === 62012) {
          bvidCache.set(bvid, { gone: true, code });
          gone++;
          continue;
        }
        if (!r?.ok || code !== 0 || !r.data?.data) {
          failed.push({ workKey: w.workKey, bvId: bvid, title: w.title, reason: `HTTP ${r?.status || 0} code=${r?.data?.code ?? 'N/A'}` });
          continue;
        }
        bvidCache.set(bvid, r);
      }

      if (r?.gone) {
        gone++;
        continue;
      }

      const patch = extractBiliExtendedFields(r.data.data);
      if (Object.keys(patch).length === 0) continue;
      const writeOpts = opts.overwriteLocked
        ? { config: cfg, portalRoot }
        : { config: cfg, portalRoot, scrapedFrom: store };
      const savedEntry = await writeVideoEntryWithRetry(w.workKey, patch, writeOpts);
      if (savedEntry) {
        store.entries[w.workKey] = savedEntry;
        updated++;
      }
    } catch (err) {
      if (String(err?.code || '').startsWith('VIDEO_METADATA_')) throw err;
      failed.push({ workKey: w.workKey, bvId: bvid, title: w.title, reason: err?.message || String(err) });
    }
  }

  console.log(`[enrich-bili] 完成: 目标=${targets.length}, 更新=${updated}, 多P复用=${cacheHits}, 失效=${gone}, 风控熔断=${rateLimited}, 异常=${failed.length}`);
  return { targeted: targets.length, updated, cacheHits, gone, rateLimited, rateLimitReason, failed };
}

// ============================================================================
// V3.2 增量富化 4：离线 ffprobe 批量规格体检（指纹跳过 + 每 25 条原子落盘）
// ============================================================================

export function buildMediaProbeFingerprint(stat) {
  if (!stat || typeof stat !== 'object') return null;
  const sizeBytes = Math.round(Number(stat.size));
  const mtimeMs = Math.round(Number(stat.mtimeMs));
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
  if (!Number.isSafeInteger(mtimeMs) || mtimeMs < 0) return null;
  return { sizeBytes, mtimeMs };
}

/**
 * 蓝光原盘 .iso 容器兜底规格解析：
 * ffprobe 无法直接打开 UDF 光盘镜像（Windows 下 bluray: 协议对中文路径 DIY ISO 亦易崩溃），
 * 仅在扩展名为 .iso 且 ffprobe 返回空时，基于文件名中明确标注的实证参数构建保守 mediaInfo，绝不臆造未标注字段。
 */
export function inferIsoMediaInfoFallback(absPath) {
  if (!absPath || path.extname(String(absPath)).toLowerCase() !== '.iso') return null;
  const name = path.basename(String(absPath), path.extname(String(absPath)));

  let resolution = '';
  if (/(?:^|[^0-9A-Za-z])(8K|4320p)(?:$|[^0-9A-Za-z])/i.test(name)) resolution = '8K';
  else if (/(?:^|[^0-9A-Za-z])(4K|2160p|UHD)(?:$|[^0-9A-Za-z])/i.test(name)) resolution = '4K';
  else if (/(?:^|[^0-9A-Za-z])(2K|1440p)(?:$|[^0-9A-Za-z])/i.test(name)) resolution = '2K';
  else if (/(?:^|[^0-9A-Za-z])1080[pi](?:$|[^0-9A-Za-z])/i.test(name)) resolution = '1080P';
  else if (/(?:^|[^0-9A-Za-z])720p(?:$|[^0-9A-Za-z])/i.test(name)) resolution = '720P';

  let videoCodec = '';
  if (/(?:^|[^0-9A-Za-z])(HEVC|H\.?265|x265)(?:$|[^0-9A-Za-z])/i.test(name)) videoCodec = 'HEVC';
  else if (/(?:^|[^0-9A-Za-z])AV1(?:$|[^0-9A-Za-z])/i.test(name)) videoCodec = 'AV1';
  else if (/(?:^|[^0-9A-Za-z])(AVC|H\.?264|x264)(?:$|[^0-9A-Za-z])/i.test(name)) videoCodec = 'H.264';

  let hdr = '';
  if (/Dolby[\s.\-_]*Vision|(?:^|[^0-9A-Za-z])DoVi(?:$|[^0-9A-Za-z])/i.test(name)) hdr = 'Dolby Vision';
  else if (/HDR10\+/i.test(name)) hdr = 'HDR10+';
  else if (/HDR10/i.test(name)) hdr = 'HDR10';
  else if (/(?:^|[^0-9A-Za-z])HLG(?:$|[^0-9A-Za-z])/i.test(name)) hdr = 'HLG';

  const parseChannels = (chRaw) => {
    const t = String(chRaw || '').replace(/\s+/g, '.');
    if (t === '7.1') return 8;
    if (t === '5.1') return 6;
    if (t === '2.0') return 2;
    return 0;
  };
  const audioTracks = [];
  const seenAudio = new Set();
  const pushAudio = (codec, channels) => {
    const key = `${codec}:${channels}`;
    if (seenAudio.has(key) || audioTracks.length >= 6) return;
    seenAudio.add(key);
    audioTracks.push({ codec, channels, language: '' });
  };

  const audioPatterns = [
    { codec: 'TrueHD Atmos', re: /TrueHD[\s.\-_]*Atmos(?:[\s.\-_]*(7[.\s]1|5[.\s]1|2[.\s]0))?/gi },
    { codec: 'TrueHD', re: /TrueHD(?![\s.\-_]*Atmos)(?:[\s.\-_]*(7[.\s]1|5[.\s]1|2[.\s]0))?/gi },
    { codec: 'DTS-HD MA', re: /DTS[\s.\-_]*HD[\s.\-_]*MA(?:[\s.\-_]*(7[.\s]1|5[.\s]1|2[.\s]0))?/gi },
    { codec: 'LPCM', re: /\bLPCM(?:[\s.\-_]*(7[.\s]1|5[.\s]1|2[.\s]0))?/gi },
    { codec: 'FLAC', re: /\bFLAC(?:[\s.\-_]*(7[.\s]1|5[.\s]1|2[.\s]0))?/gi }
  ];
  for (const { codec, re } of audioPatterns) {
    let m;
    while ((m = re.exec(name)) !== null) {
      pushAudio(codec, parseChannels(m[1]));
    }
  }

  return {
    resolution,
    width: 0,
    height: 0,
    videoCodec,
    hdr,
    fps: 0,
    audioTracks,
    subtitleLangs: [],
    sourceType: 'BluRay'
  };
}

export function isMediaProbeUpToDate(entry, fingerprint, { force = false } = {}) {
  if (force || !fingerprint || !entry || typeof entry !== 'object') return false;
  if (!entry.mediaInfo || typeof entry.mediaInfo !== 'object') return false;
  const fp = entry.mediaProbeFingerprint;
  if (!fp || typeof fp !== 'object') return false;
  return Number(fp.sizeBytes) === fingerprint.sizeBytes && Number(fp.mtimeMs) === fingerprint.mtimeMs;
}

async function flushMediaProbeBatch(portalRoot, pendingMap, cfg, { overwriteLocked = false, maxRetries = 4 } = {}) {
  if (!pendingMap || pendingMap.size === 0) return 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const fresh = readVideoMetadataStore(portalRoot, cfg);
      let applied = 0;
      for (const [workKey, payload] of pendingMap.entries()) {
        const prev = fresh.entries[workKey] && !fresh.entries[workKey].deleted ? { ...fresh.entries[workKey] } : {};
        if (prev.manualLocked && !overwriteLocked) continue;
        const mergedMi = {
          ...payload.mediaInfo,
          sourceType: payload.mediaInfo.sourceType || prev.mediaInfo?.sourceType || ''
        };
        fresh.entries[workKey] = {
          ...prev,
          mediaInfo: mergedMi,
          mediaProbeFingerprint: payload.fingerprint,
          ...(!overwriteLocked && !prev.manualLocked
            ? { scrapedAfterReset: prev.scrapedAfterReset ?? 0 }
            : {})
        };
        applied++;
      }
      if (applied > 0) {
        writeVideoMetadataStore(portalRoot, fresh, cfg, { expectedRevision: fresh.revision });
      }
      return applied;
    } catch (err) {
      const retryable = err?.code === 'VIDEO_METADATA_CONFLICT' || err?.code === 'VIDEO_METADATA_LOCKED' || err?.code === 'VIDEO_METADATA_IO';
      if (retryable && attempt < maxRetries) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

export async function runEnrichFfprobe({
  indexData,
  store,
  cfg,
  mounts,
  opts,
  portalRoot = PORTAL_ROOT,
  probeFn = null,
  batchSize = 25
}) {
  const ffprobeExe = probeFn ? 'mock-ffprobe' : resolveFfprobeExe();
  if (!opts.dryRun && !ffprobeExe) {
    throw new Error('未检测到本机可用 ffprobe，无法执行 --enrich-ffprobe 规格体检');
  }
  const effectiveBatch = Math.max(1, Math.floor(Number(batchSize) || 25));
  const sectionFilterSet = Array.isArray(opts.ffprobeSections) && opts.ffprobeSections.length > 0
    ? new Set(opts.ffprobeSections.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))
    : null;

  let targets = (indexData?.works || []).filter((w) => {
    if (w.offline) return false;
    if (w.mediaKind !== 'work' && w.mediaKind !== 'video') return false;
    if (!w.primaryVideoRelPath) return false;
    if (sectionFilterSet && !sectionFilterSet.has(String(w.section || '').toLowerCase())) return false;
    return true;
  });
  if (opts.section) targets = targets.filter((w) => w.section === opts.section);
  if (opts.only) targets = targets.filter((w) => matchOnlyFilter(w, opts.only));
  if (opts.limit > 0) targets = targets.slice(0, opts.limit);

  console.log(`[scrape-video-meta][enrich-ffprobe] 目标规格体检作品: ${targets.length} 条 (sections=${sectionFilterSet ? [...sectionFilterSet].join(',') : 'all'}, batch=${effectiveBatch}, dryRun=${Boolean(opts.dryRun)})`);
  let probed = 0;
  let skippedUpToDate = 0;
  let skippedLocked = 0;
  let flushedBatches = 0;
  const failed = [];
  const pendingBatch = new Map();
  const doProbe = probeFn || ((absPath) => probeVideoMediaInfo(absPath, { ffprobeExe, timeoutMs: 20000 }));

  const flushNow = async () => {
    if (pendingBatch.size === 0 || opts.dryRun) {
      pendingBatch.clear();
      return;
    }
    const count = await flushMediaProbeBatch(portalRoot, pendingBatch, cfg, { overwriteLocked: opts.overwriteLocked });
    if (count > 0) {
      flushedBatches++;
      for (const [wk, payload] of pendingBatch.entries()) {
        const prev = store.entries[wk] || {};
        store.entries[wk] = {
          ...prev,
          mediaInfo: { ...payload.mediaInfo, sourceType: payload.mediaInfo.sourceType || prev.mediaInfo?.sourceType || '' },
          mediaProbeFingerprint: payload.fingerprint
        };
      }
    }
    pendingBatch.clear();
  };

  try {
    for (const w of targets) {
      const existing = store.entries[w.workKey] || {};
      if (existing.manualLocked && !opts.overwriteLocked) {
        skippedLocked++;
        continue;
      }
      const resolved = resolveVideoWorkDiskPath(w.diskUid, w.primaryVideoRelPath, { config: cfg, mounts });
      if (!resolved?.absPath) {
        failed.push({ workKey: w.workKey, title: w.title, reason: '盘内主视频路径不可访问' });
        continue;
      }
      let stat;
      try {
        stat = fs.statSync(resolved.absPath);
      } catch {
        failed.push({ workKey: w.workKey, title: w.title, reason: '主视频文件无法 stat' });
        continue;
      }
      const fingerprint = buildMediaProbeFingerprint(stat);
      if (!fingerprint) {
        failed.push({ workKey: w.workKey, title: w.title, reason: '主视频指纹无效' });
        continue;
      }
      if (isMediaProbeUpToDate(existing, fingerprint, { force: opts.force })) {
        skippedUpToDate++;
        continue;
      }
      if (opts.dryRun) {
        probed++;
        continue;
      }
      const mediaInfo = (await doProbe(resolved.absPath)) || inferIsoMediaInfoFallback(resolved.absPath);
      if (!mediaInfo) {
        failed.push({ workKey: w.workKey, title: w.title, reason: 'ffprobe 解析失败或无有效流' });
        continue;
      }
      const mergedMi = {
        ...mediaInfo,
        sourceType: mediaInfo.sourceType || existing.mediaInfo?.sourceType || ''
      };
      pendingBatch.set(w.workKey, { mediaInfo: mergedMi, fingerprint });
      probed++;
      if (pendingBatch.size >= effectiveBatch) {
        await flushNow();
      }
    }
  } finally {
    await flushNow();
  }

  console.log(`[enrich-ffprobe] 完成: 目标=${targets.length}, 体检成功=${probed}, 指纹跳过=${skippedUpToDate}, 锁跳过=${skippedLocked}, 落盘批次=${flushedBatches}, 异常=${failed.length}`);
  return { targeted: targets.length, probed, skippedUpToDate, skippedLocked, flushedBatches, failed };
}

// ============================================================================
// 主入口
// ============================================================================

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const cfg = JSON.parse(fs.readFileSync(path.join(PORTAL_ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));

  if (opts.checkBackup || opts.restoreBackup) {
    const info = recoverVideoMetadata(PORTAL_ROOT, cfg, { restore: opts.restoreBackup });
    const state = { healthy: '完整', invalid: '损坏', missing: '缺失' }[info.state] || info.state;
    console.log(`现有影视资料${state}，备份校验通过。备份版本时间 ${info.updatedAtMs}`);
    if (info.restored) console.log('已从备份恢复，请刷新影视索引。');
    return;
  }

  const mounts = discoverWorkbenchMounts(cfg);
  const scanCurrent = (writeToDisk) => scanVideosIndex({
    config: cfg,
    portalRoot: PORTAL_ROOT,
    mounts,
    writeToDisk,
    skipHiddenCheck: true
  });

  // 优先读取已有 videos-index.json 加速启动（若不存在则现扫）
  let indexData = null;
  const idxPath = path.join(PORTAL_ROOT, 'data', 'videos-index.json');
  if (fs.existsSync(idxPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      if (Array.isArray(parsed?.works)) indexData = parsed;
    } catch {}
  }
  if (!indexData) {
    indexData = await scanCurrent(false);
  }

  const store = readVideoMetadataStore(PORTAL_ROOT, cfg);
  // 将最新 video-metadata.json 实时融合到内存索引视图中，保障断点续传与 --audit 始终看到最新落盘状态
  for (let i = 0; i < indexData.works.length; i++) {
    const w = indexData.works[i];
    const isOff = Boolean(w.offline);
    indexData.works[i] = mergeVideoExternalMetadata(w, store.entries[w.workKey]);
    indexData.works[i].offline = isOff;
  }

  if (opts.audit) {
    runAuditReport(indexData, store, cfg, opts);
    return;
  }

  const hintsMap = loadHintsFile(opts.hintsPath);
  const netClient = new NetworkClient({ proxyArg: opts.proxy, biliDelayMs: opts.biliDelay });

  let anyMutation = false;
  const hasAnyEnrich = Boolean(
    opts.enrich || opts.enrichNfo || opts.enrichBangumi || opts.enrichAvatars || opts.enrichBili || opts.enrichFfprobe
  );
  const shouldRunLegacyScopes = !hasAnyEnrich || opts.scopeExplicit;

  if (shouldRunLegacyScopes && (opts.scope === 'works' || opts.scope === 'all')) {
    const r = await runScopeWorks({ netClient, indexData, store, cfg, mounts, opts, hintsMap });
    if (r.updated > 0) anyMutation = true;
    if (r.unmatched.length > 0) {
      console.log(`[works] 未齐/异常明细 (${r.unmatched.length} 部):`);
      for (const u of r.unmatched) {
        console.log(`  - [${u.section}] ${u.rawName}: ${u.reason}`);
      }
    }
  }

  if (shouldRunLegacyScopes && (opts.scope === 'bili' || opts.scope === 'all')) {
    const freshStore = readVideoMetadataStore(PORTAL_ROOT, cfg);
    const r = await runScopeBili({ netClient, indexData, store: freshStore, cfg, opts });
    if (r.hitCover > 0) anyMutation = true;
    console.log(`[bili] 汇总: 目标=${r.targeted}, 成功封面=${r.hitCover}, 失效稿件=${r.gone}, 其他异常=${Math.max(0, r.failed.length - r.gone)}, 风控熔断=${r.rateLimited}`);
  }

  if (shouldRunLegacyScopes && (opts.scope === 'ffmpeg' || opts.scope === 'all')) {
    const freshStore = readVideoMetadataStore(PORTAL_ROOT, cfg);
    // 若前面跑了 works/bili 且有更新，先把最新外挂元数据合并状态反映到待抽帧判断（store 已实时反映）
    const r = await runScopeFfmpeg({ indexData, store: freshStore, cfg, mounts, opts });
    if (r.extracted > 0) anyMutation = true;
    if (r.failed.length > 0) {
      console.log(`[ffmpeg] 抽帧失败明细 (${r.failed.length} 条):`);
      for (const f of r.failed.slice(0, 30)) {
        console.log(`  - [${f.section}] ${f.title}: ${f.reason}`);
      }
    }
  }

  if (hasAnyEnrich) {
    const sharedAvatarUrlCache = new Map();
    if (opts.enrichNfo || (opts.enrichAvatars && !opts.enrichBangumi)) {
      const freshStore = readVideoMetadataStore(PORTAL_ROOT, cfg);
      const r = await runEnrichNfo({
        indexData,
        store: freshStore,
        cfg,
        mounts,
        opts,
        netClient,
        avatarUrlCache: sharedAvatarUrlCache
      });
      if (r.updated > 0) anyMutation = true;
    }
    if (opts.enrichBangumi || (opts.enrichAvatars && !opts.enrichNfo)) {
      const freshStore = readVideoMetadataStore(PORTAL_ROOT, cfg);
      const r = await runEnrichBangumi({
        netClient,
        indexData,
        store: freshStore,
        cfg,
        opts,
        avatarUrlCache: sharedAvatarUrlCache
      });
      if (r.updated > 0) anyMutation = true;
    }
    if (opts.enrichBili) {
      const freshStore = readVideoMetadataStore(PORTAL_ROOT, cfg);
      const r = await runEnrichBili({ netClient, indexData, store: freshStore, cfg, opts });
      if (r.updated > 0) anyMutation = true;
    }
    if (opts.enrichFfprobe) {
      const freshStore = readVideoMetadataStore(PORTAL_ROOT, cfg);
      const r = await runEnrichFfprobe({ indexData, store: freshStore, cfg, mounts, opts });
      if (r.probed > 0) anyMutation = true;
    }
  }

  if (!opts.dryRun && anyMutation && !opts.noRescan) {
    console.log('[scrape-video-meta] 正在重新扫描并融合 data/videos-index.json ...');
    const rebuilt = await scanVideosIndex({
      config: cfg,
      portalRoot: PORTAL_ROOT,
      mounts: discoverWorkbenchMounts(cfg),
      writeToDisk: true
    });
    const posters = rebuilt.works.filter((w) => w.aspect === 'poster' && w.mediaKind === 'work');
    const pCov = posters.filter((w) => w.hasCover).length;
    const pDesc = posters.filter((w) => w.description && w.description.length >= 10).length;
    console.log(
      `[完成] 总条目 ${rebuilt.stats.totalWorks} | 竖版正片 ${posters.length} 部 -> 封面:${pCov}/${posters.length} (${((pCov / Math.max(1, posters.length)) * 100).toFixed(1)}%) | ` +
      `简介:${pDesc}/${posters.length} (${((pDesc / Math.max(1, posters.length)) * 100).toFixed(1)}%) | 全库总封面:${rebuilt.stats.withCoverCount}`
    );
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error('[scrape-video-meta] Fatal:', err);
    process.exit(1);
  });
}
