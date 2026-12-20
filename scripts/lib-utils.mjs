/**
 * 个人图书馆门户公共工具模块（零第三方依赖）
 * - 原子写盘（临时文件 + rename，防中断截断与损坏）
 * - Windows 资源管理器自然排序与去编号规范化
 * - 通用主文件 + 伴随资产（弹幕/字幕/歌词）归并
 * - 本机回环 Origin 校验（防外网 CSRF，兼容 file:// 离线快照）
 * - HTML / 内联 Script 安全转义与缩略图安全清理校验
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const zhCollator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

// Windows 资源管理器（shlwapi!StrCmpLogicalW）常见标点符号精确先后表
const WIN_PUNCT_ORDER = '\'-— !！"#$%&(（)）*,，、.。/:：;；?？@[]^_`{|}~～“”《》「」『』【】+<=>·…⚡';
const WIN_PUNCT_RANK = new Map(Array.from(WIN_PUNCT_ORDER).map((ch, idx) => [ch, idx]));

export function naturalTokenRank(tok) {
  if (!tok) return 0;
  const cp = tok.codePointAt(0);
  if (cp >= 0x30 && cp <= 0x39) return 2; // ASCII 数字
  if ((cp >= 0x2460 && cp <= 0x24ff) || (cp >= 0x2160 && cp <= 0x2188)) return 3; // 带圈数字 / 罗马数字
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x00c0 && cp <= 0x024f)) return 4; // 拉丁字母
  if (cp >= 0x0370 && cp <= 0x052f) return 5; // 希腊 / 西里尔字母
  if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x31f0 && cp <= 0x31ff) || (cp >= 0xff66 && cp <= 0xff9f)) return 6; // 日文假名
  if (cp > 0xffff) return 7; // 数学花体字母 / Emoji 等增补平面字符（Windows 下位于假名后、汉字前）
  if (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f)
  ) {
    return 8; // 汉字与韩文谚文
  }
  return 1; // 标点与常规符号
}

export function tokenizeNatural(str) {
  return String(str || '').match(/\d+|[\s\S]/gu) || [];
}

/**
 * 与 Windows 中文资源管理器（StrCmpLogicalW）对齐的自然排序：
 * 标点符号 -> 数字（自然数值）-> 罗马数字 -> 拉丁字母 -> 西里尔/假名 -> 增补花体/Emoji -> 汉字（拼音）
 */
export function winNaturalCompare(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa === sb) return 0;
  const ta = tokenizeNatural(sa);
  const tb = tokenizeNatural(sb);
  const len = Math.min(ta.length, tb.length);
  for (let i = 0; i < len; i++) {
    if (ta[i] === tb[i]) continue;
    const ra = naturalTokenRank(ta[i]);
    const rb = naturalTokenRank(tb[i]);
    if (ra !== rb) return ra - rb;
    if (ra === 2) {
      const na = BigInt(ta[i]);
      const nb = BigInt(tb[i]);
      if (na !== nb) return na < nb ? -1 : 1;
      if (ta[i].length !== tb[i].length) return tb[i].length - ta[i].length;
    } else if (ra === 1) {
      const pa = WIN_PUNCT_RANK.get(ta[i]);
      const pb = WIN_PUNCT_RANK.get(tb[i]);
      if (pa !== undefined && pb !== undefined && pa !== pb) return pa - pb;
      const cmp = zhCollator.compare(ta[i], tb[i]);
      if (cmp !== 0) return cmp;
    } else if (ra === 7) {
      const ca = ta[i].codePointAt(0);
      const cb = tb[i].codePointAt(0);
      if (ca !== cb) return ca - cb;
    } else {
      const cmp = zhCollator.compare(ta[i], tb[i]);
      if (cmp !== 0) return cmp;
    }
  }
  if (ta.length !== tb.length) return ta.length - tb.length;
  return zhCollator.compare(sa, sb);
}

/**
 * 去掉目录名开头的数字序号前缀（如 "1.小说" -> "小说"、"01.系统装机" -> "系统装机"），
 * 不误伤 "3DS的游戏文件" 等无分隔符名称
 */
export function stripOrderPrefix(name) {
  const s = String(name || '');
  const stripped = s.replace(/^\d+[.．、]\s*/, '').trim();
  return stripped || s;
}

export function compareFolderPaths(pa, pb) {
  const a = Array.isArray(pa) ? pa : [];
  const b = Array.isArray(pb) ? pb : [];
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const c = winNaturalCompare(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

export function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 安全转义嵌入 <script type="application/json"> 的文本，防止内容中出现 </script> 闭合标签
 */
export function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const sleepSyncWaitBuf = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncBrief(ms) {
  if (!(ms > 0)) return;
  if (sleepSyncWaitBuf) {
    try {
      Atomics.wait(sleepSyncWaitBuf, 0, 0, ms);
      return;
    } catch {}
  }
  const end = Date.now() + ms;
  while (Date.now() < end) { /* brief spin */ }
}

/**
 * 同目录临时文件原子替换落盘，异常中断绝不破坏或截断原有目标文件
 * - Windows 偶发杀软/索引器瞬时占锁导致 rename EPERM/EBUSY/EACCES 时执行 40ms/80ms/120ms 退避重试
 */
export function writeFileAtomic(filePath, content, encoding = 'utf8') {
  const dir = path.dirname(filePath);
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, encoding);
    const retryDelays = [40, 80, 120];
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        break;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (retryable && attempt < retryDelays.length) {
          sleepSyncBrief(retryDelays[attempt]);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 清理失败不得吞掉原始异常
    }
    throw err;
  }
}

/**
 * 校验 HTTP Host 头是否严格属于本机回环地址，阻断 DNS Rebinding 跨站读盘
 */
export function isAllowedHost(hostHeader) {
  if (!hostHeader) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(hostHeader).trim());
}

export function isLoopbackHttpOrigin(origin) {
  if (!origin) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(origin).trim());
}

/**
 * 校验 HTTP Origin 是否属于本机允许的来源语法（本机回环或 file:// 的 null）
 * 注意：Origin: null 同样可能来自外网 <iframe sandbox="allow-scripts">，
 * 敏感接口必须结合 isAuthorizedApiRequest 校验本机口令 X-Portal-Token。
 */
export function isAllowedOrigin(origin) {
  if (!origin || origin === 'null') return true;
  return isLoopbackHttpOrigin(origin);
}

/**
 * 每个进程为每个门户生成临时口令，退出时失效。离线文件不持有口令。
 */
const runtimeTokens=new Map();
export function getOrCreateLocalToken(portalRoot) {
  const key=path.resolve(portalRoot).toLowerCase();
  if(!runtimeTokens.has(key))runtimeTokens.set(key,crypto.randomBytes(32).toString('hex'));
  return runtimeTokens.get(key);
}

/**
 * 综合校验本机 API 请求合法性：
 * 1) 强制校验 Host 为本机回环（拦截 DNS Rebinding）
 * 2) 拒绝一切外网显式 Origin
 * 3) 对敏感操作（open/launch/browse/rescan），若 Origin 为 'null' 或 Sec-Fetch-Site 为 'cross-site'，
 *    必须携带本机离线 HTML 内置的 X-Portal-Token，彻底阻断外网沙盒 iframe 跨站调用与读盘
 */
export function isAuthorizedApiRequest({
  host = '',
  origin = '',
  secFetchSite = '',
  token = '',
  expectedToken = '',
  requireWriteAuth = false
} = {}) {
  if (!isAllowedHost(host)) return false;
  if (origin && !isAllowedOrigin(origin)) return false;
  if (!requireWriteAuth) return true;

  if(origin && origin!=='null' && origin!=='http://'+host)return false;
  return Boolean(expectedToken && token && String(token) === String(expectedToken));
}

export const DEFAULT_COMPANION_RULES = [
  {
    name: 'video',
    primaryExts: ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.ts', '.m4v', '.wmv', '.rmvb', '.mpg', '.mpeg'],
    companions: {
      '.xml': '弹幕',
      '.ass': '字幕',
      '.srt': '字幕',
      '.vtt': '字幕',
      '.sub': '字幕',
      '.nfo': '信息',
      '.txt': '考据'
    }
  },
  {
    name: 'audio',
    primaryExts: ['.flac', '.mp3', '.wav', '.aiff', '.aif', '.m4a', '.aac', '.ogg', '.ape', '.dsf', '.dff', '.opus', '.wma', '.alac'],
    companions: {
      '.lrc': '歌词'
    }
  }
];

const COMPANION_SUFFIX_RE = /\.(danmaku|弹幕|zh|zh-cn|zh-tw|chs|cht|sc|tc|cn|jp|ja|en|eng)$/i;

/**
 * 通用伴随文件归并：
 * - 仅当同目录存在同名主文件（支持精确同名及 .danmaku/.弹幕/.chs 等常见后缀）时，
 *   才把伴随文件（如 .xml 弹幕、.ass/.srt 字幕、.lrc 歌词）收拢到主条目的 companions 标签中
 * - 若不存在对应主文件，则原样保留该文件，绝不静默丢项
 */
export function groupCompanionFiles(entries, rules = DEFAULT_COMPANION_RULES) {
  const list = Array.isArray(entries) ? entries : [];
  const activeRules = Array.isArray(rules) && rules.length > 0 ? rules : DEFAULT_COMPANION_RULES;
  const companionsByPath = new Map();

  // 按规则索引本目录中的主文件：stemLower -> entry[]
  const primaryIndexByRule = activeRules.map((rule) => {
    const primaryExtSet = new Set((rule.primaryExts || []).map((e) => e.toLowerCase()));
    const companionMap = new Map(
      Object.entries(rule.companions || {}).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    const stemMap = new Map();
    for (const entry of list) {
      if (!entry || !entry.isFile) continue;
      const ext = path.extname(entry.rawName || '').toLowerCase();
      if (!primaryExtSet.has(ext)) continue;
      const stem = (entry.rawName || '').slice(0, -(ext.length)).toLowerCase();
      if (!stem) continue;
      let arr = stemMap.get(stem);
      if (!arr) {
        arr = [];
        stemMap.set(stem, arr);
      }
      arr.push(entry);
    }
    return { companionMap, stemMap };
  });

  const absorbed = new Set();
  for (const entry of list) {
    if (!entry || !entry.isFile) continue;
    const ext = path.extname(entry.rawName || '').toLowerCase();
    if (!ext) continue;
    const rawStem = (entry.rawName || '').slice(0, -(ext.length)).toLowerCase();
    if (!rawStem) continue;
    const strippedStem = rawStem.replace(COMPANION_SUFFIX_RE, '');

    for (const { companionMap, stemMap } of primaryIndexByRule) {
      const label = companionMap.get(ext);
      if (!label) continue;
      const matchedPrimaries = stemMap.get(rawStem) || (strippedStem !== rawStem ? stemMap.get(strippedStem) : null);
      if (matchedPrimaries && matchedPrimaries.length > 0) {
        absorbed.add(entry);
        for (const p of matchedPrimaries) {
          let labels = companionsByPath.get(p.fullPath);
          if (!labels) {
            labels = [];
            companionsByPath.set(p.fullPath, labels);
          }
          if (!labels.includes(label)) labels.push(label);
        }
        break;
      }
    }
  }

  const filtered = absorbed.size > 0 ? list.filter((e) => !absorbed.has(e)) : list;
  return { entries: filtered, companionsByPath };
}

/**
 * 跨盘多层书架聚合（按去编号名合并，兼容 F/G/未来 H/I... 盘独立编号）
 */
export function aggregateShelves(items, navCleanPath = []) {
  const depth = Array.isArray(navCleanPath) ? navCleanPath.length : 0;
  const shelfMap = new Map();
  const directItems = [];

  for (const it of items || []) {
    const fp = Array.isArray(it.folderPath) ? it.folderPath : [];
    if (fp.length < depth) continue;
    let matched = true;
    for (let i = 0; i < depth; i++) {
      if (stripOrderPrefix(fp[i]) !== navCleanPath[i]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    if (fp.length > depth) {
      const rawSeg = fp[depth];
      const cleanSeg = stripOrderPrefix(rawSeg);
      let sh = shelfMap.get(cleanSeg);
      if (!sh) {
        sh = {
          rawName: rawSeg,
          displayName: cleanSeg,
          itemCount: 0,
          totalSizeBytes: 0,
          driveCounts: {},
          childCleanMap: new Map(),
          sampleNames: []
        };
        shelfMap.set(cleanSeg, sh);
      } else if (winNaturalCompare(rawSeg, sh.rawName) < 0) {
        // 多盘存在不同数字编号时，优先取自然序靠前的原始名作为排序键
        sh.rawName = rawSeg;
      }
      sh.itemCount++;
      sh.totalSizeBytes += it.sizeBytes || 0;
      sh.driveCounts[it.drive] = (sh.driveCounts[it.drive] || 0) + 1;
      if (fp.length > depth + 1) {
        const childRaw = fp[depth + 1];
        const childClean = stripOrderPrefix(childRaw);
        const prevChild = sh.childCleanMap.get(childClean);
        if (!prevChild || winNaturalCompare(childRaw, prevChild) < 0) {
          sh.childCleanMap.set(childClean, childRaw);
        }
      } else if (sh.sampleNames.length < 4) {
        sh.sampleNames.push(it.name);
      }
    } else {
      directItems.push(it);
    }
  }

  const shelves = Array.from(shelfMap.values()).map((sh) => ({
    rawName: sh.rawName,
    displayName: sh.displayName,
    itemCount: sh.itemCount,
    totalSizeBytes: sh.totalSizeBytes,
    driveCounts: sh.driveCounts,
    childNames: Array.from(sh.childCleanMap.entries())
      .sort(([, ra], [, rb]) => winNaturalCompare(ra, rb))
      .map(([clean]) => clean),
    sampleNames: sh.sampleNames
  }));

  return { shelves, directItems };
}

/**
 * 校验孤儿漫画缩略图删除归属，严禁越界删除非缩略图文件
 */
export function isSafeThumbForCleanup(filePath, thumbsAbsDir) {
  if (!filePath || !thumbsAbsDir) return false;
  const resolvedDir = path.resolve(thumbsAbsDir);
  const resolvedFile = path.resolve(filePath);
  const rel = path.relative(resolvedDir, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    return false;
  }
  return /^manga-[0-9a-f]{12}\.(jpg|jpeg|png|webp)$/i.test(rel);
}

/**
 * 可执行程序/脚本/快捷方式扩展名集合（前端弹二次确认，后端强制校验 confirmExecutable）
 */
export const EXECUTABLE_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.msp',
  '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.scr', '.pif', '.reg', '.msc',
  '.hta', '.cpl', '.inf',
  '.lnk', '.url', '.appref-ms', '.msix', '.msixbundle',
  '.appx', '.appxbundle', '.py', '.pyw', '.jar', '.ahk',
  '.diagcab', '.scf', '.settingcontent-ms'
]);

export function isExecutableFile(filePath) {
  if (!filePath) return false;
  const ext = path.extname(String(filePath)).toLowerCase();
  return EXECUTABLE_EXTS.has(ext);
}

/**
 * 规范化 Windows 绝对路径，拒绝空字节、设备路径(\\.\ / \\?\)、UNC 网络路径与相对路径
 */
export function normalizeLocalWinPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  if (trimmed.startsWith('\\\\')) return '';
  const norm = path.win32.normalize(trimmed);
  if (!/^[A-Za-z]:\\/.test(norm)) return '';
  // 拦截 NTFS 备用数据流（如 file.txt:stream / dir::$DATA）绕过名称黑名单与属性核验
  if (norm.slice(2).includes(':')) return '';
  return norm.length > 3 ? norm.replace(/[\\/]+$/, '') : norm;
}

/**
 * 校验 candidatePath 是否严格等于 rootPath 或位于 rootPath 目录树内（Windows 大小写不敏感）
 */
export function isPathWithinRoot(candidatePath, rootPath) {
  const cand = normalizeLocalWinPath(candidatePath);
  const root = normalizeLocalWinPath(rootPath);
  if (!cand || !root) return false;
  const candLower = cand.toLowerCase();
  const rootLower = root.toLowerCase();
  if (candLower === rootLower) return true;
  const prefix = rootLower.endsWith('\\') ? rootLower : `${rootLower}\\`;
  return candLower.startsWith(prefix);
}

/**
 * 校验路径中是否命中隐私规则（excludeNames / excludeNamePatterns / excludeRelativePaths）
 */
export function isPrivacyPath(fullPath, privacyConfig = {}, driveRoot = '') {
  const norm = normalizeLocalWinPath(fullPath);
  if (!norm) return true;

  const excludeNames = new Set(
    (privacyConfig.excludeNames || []).map((s) => String(s).toLowerCase()).filter(Boolean)
  );
  const excludePatterns = (privacyConfig.excludeNamePatterns || [])
    .map((s) => String(s).toLowerCase())
    .filter(Boolean);
  const excludeRelSet = new Set(
    (privacyConfig.excludeRelativePaths || [])
      .map((s) => String(s).replace(/\//g, '\\').replace(/^\\+|\\+$/g, '').toLowerCase())
      .filter(Boolean)
  );

  // 逐段校验目录/文件名，防止穿透任意一级隐私夹
  const withoutDrive = norm.slice(3);
  const segments = withoutDrive ? withoutDrive.split('\\').filter(Boolean) : [];
  for (const seg of segments) {
    const low = seg.toLowerCase();
    if (excludeNames.has(low)) return true;
    for (const pat of excludePatterns) {
      if (low.includes(pat)) return true;
    }
  }

  if (excludeRelSet.size > 0) {
    const rootNorm = driveRoot ? normalizeLocalWinPath(driveRoot) : `${norm.slice(0, 2)}\\`;
    if (rootNorm && isPathWithinRoot(norm, rootNorm)) {
      const rel = path.win32.relative(rootNorm, norm).replace(/\//g, '\\').replace(/^\\+|\\+$/g, '').toLowerCase();
      for (const exRel of excludeRelSet) {
        if (rel === exRel || rel.startsWith(`${exRel}\\`)) return true;
      }
    }
  }

  return false;
}

/**
 * 智能解码文本字节缓冲（兼容 UTF-16 LE/BE、UTF-8、GB18030）
 * - truncated=true 时自动剥离尾部可能被字节上限截断的半个多字节序列，防止合法 UTF-8 误回退为 GB18030 乱码
 */
export function decodeTextBufferSmart(buf, { truncated = false } = {}) {
  if (!buf || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    let slice = buf.subarray(2);
    if (truncated && slice.length % 2 === 1) slice = slice.subarray(0, slice.length - 1);
    return new TextDecoder('utf-16le').decode(slice);
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let slice = buf.subarray(2);
    if (truncated && slice.length % 2 === 1) slice = slice.subarray(0, slice.length - 1);
    return new TextDecoder('utf-16be').decode(slice);
  }
  let workBuf = buf;
  let hadUtf8Bom = false;
  if (workBuf.length >= 3 && workBuf[0] === 0xef && workBuf[1] === 0xbb && workBuf[2] === 0xbf) {
    workBuf = workBuf.subarray(3);
    hadUtf8Bom = true;
  }
  // Decoders retain incomplete trailing sequences without damaging valid GB18030.
  const decode=(encoding,fatal)=>new TextDecoder(encoding,{fatal}).decode(workBuf,{stream:truncated});
  if(hadUtf8Bom)return decode('utf8',false);
  try{return decode('utf-8',true)}catch{return decode('gb18030',false)}
}

/**
 * 智能解码文本文件（兼容 UTF-16 LE/BE、UTF-8、GB18030）
 */
export function readTextSmart(filePath) {
  const buf = fs.readFileSync(filePath);
  return decodeTextBufferSmart(buf, { truncated: false });
}

/**
 * 解析 Windows desktop.ini 的 LocalizedResourceName（与资源管理器显示名一致）
 */
export function resolveDesktopIniDisplayName(dirPath, rawName) {
  const iniPath = path.join(dirPath, 'desktop.ini');
  let result = { displayName: rawName, localized: false };
  try {
    if (fs.existsSync(iniPath)) {
      const content = readTextSmart(iniPath);
      const lines = content.split(/\r?\n/);
      let inShellSection = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(';') || line.startsWith('#')) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
          inShellSection = line.toLowerCase() === '[.shellclassinfo]';
          continue;
        }
        if (inShellSection) {
          const m = line.match(/^LocalizedResourceName\s*=\s*(.+)$/i);
          if (m) {
            const val = m[1].trim().replace(/^["']|["']$/g, '');
            if (val && !val.startsWith('@')) {
              result = { displayName: val, localized: true };
            }
            break;
          }
        }
      }
    }
  } catch {
    // 忽略读取失败
  }
  return result;
}

const LEGACY_PUB_ORPHAN_RE = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(next|previous)$/i;
const CORE_TMP_ORPHAN_PREFIXES = [
  'library-index.json.',
  'manga-intros.json.',
  'published.json.',
  '3.个人图书馆（纯离线备用版）.html.',
  '4.全馆目录清单.md.'
];
const ATOMIC_TMP_SUFFIX_RE = /\.\d+\.\d+\.[0-9a-f]{6}\.tmp$/i;

/**
 * 启动或发布后安全清扫主馆根与 data/ 下遗留的旧版 .next/.previous 及陈旧 .tmp 孤儿文件。
 * 严格仅删除普通文件（跳过符号链接与目录），全程 best-effort 绝不抛出影响主流程。
 */
export function cleanupStalePublicationArtifacts(root, { maxTmpAgeMs = 60_000 } = {}) {
  if (!root) return { removed: 0 };
  const absRoot = path.resolve(root);
  const dirs = [absRoot, path.join(absRoot, 'data')];
  const now = Date.now();
  let removed = 0;

  for (const dir of dirs) {
    let entries;
    try {
      if (!fs.existsSync(dir)) continue;
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const isLegacyOrphan = LEGACY_PUB_ORPHAN_RE.test(name);
      const isCoreTmp = !isLegacyOrphan &&
        ATOMIC_TMP_SUFFIX_RE.test(name) &&
        CORE_TMP_ORPHAN_PREFIXES.some((p) => name.startsWith(p));
      if (!isLegacyOrphan && !isCoreTmp) continue;

      const fullPath = path.join(dir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (isCoreTmp && maxTmpAgeMs > 0 && (now - Number(st.mtimeMs || 0)) < maxTmpAgeMs) {
          continue;
        }
        fs.unlinkSync(fullPath);
        removed++;
      } catch {
        // 清理失败静默跳过，绝不阻断主流程或覆盖原始错误
      }
    }
  }
  return { removed };
}

/**
 * 向后兼容轻量导出（旧版 .publication-pending.json 503 阻塞锁已拆除，保留导出防下游 import 断裂）
 */
export function assertNoPendingPublication() {
  return true;
}

/**
 * 轻量原子发布提交器：
 * - 前置校验全部目标路径（防重复、防覆盖门户模板、防软链/目录），校验失败零磁盘写入
 * - 逐一使用带 Windows 退避重试的 writeFileAtomic 原子切换（零 .previous 全量复制、零落盘后重读重哈希）
 * - 调用方将 data/published.json 排在末步作为唯一提交完成标志；任意步骤失败直接透传原错（绝不吞错）
 * - 全部落盘成功后 best-effort 清理旧版残留 .publication-pending.json 与孤儿临时文件，清理失败绝不回滚已提交新版
 */
export function commitPublication(root, outputs, { cleanupOrphans = true } = {}) {
  const absRoot = path.resolve(root);
  const key = (file) => path.resolve(file).toLowerCase();
  const protectedTplHtml = key(path.join(absRoot, 'template', 'portal.html'));
  const protectedPdfViewer = key(path.join(absRoot, 'template', 'pdf-viewer.html'));
  const seen = new Set();

  const entries = (outputs || []).map(([file, content]) => {
    const absFile = path.resolve(file);
    const id = key(absFile);
    if (seen.has(id) || id === protectedTplHtml || id === protectedPdfViewer) {
      throw new Error('发布路径冲突。');
    }
    seen.add(id);
    const st = fs.lstatSync(absFile, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      throw new Error('发布目标不是普通文件。');
    }
    return { file: absFile, content };
  });

  for (const e of entries) {
    const enc = typeof e.content === 'string' ? 'utf8' : null;
    writeFileAtomic(e.file, e.content, enc);
  }

  // 主馆产物已原子提交完成，以下清理严格置于主流程之外、绝不触发回滚或掩盖异常
  const legacyPending = path.join(absRoot, 'data', '.publication-pending.json');
  try {
    const st = fs.lstatSync(legacyPending, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      fs.unlinkSync(legacyPending);
    }
  } catch {
    // 忽略旧残留标记清理失败，严禁回滚已提交的新版文件
  }

  if (cleanupOrphans) {
    cleanupStalePublicationArtifacts(absRoot);
  }
}
