#!/usr/bin/env node
/**
 * 个人图书馆门户 — 音乐工作台引擎（零第三方依赖）
 * - 按 config.json 的 music 分类 sources 扫描多语种无损单曲与专辑，生成独立索引 data/music-index.json (Schema 1.0.0)
 * - 不内联入离线单文件 HTML，确保三份离线快照维持 < 12 MB 预算
 * - 纯 Node.js 毫秒级二进制头解析 FLAC / MP3(ID3v2+MPEG+Xing/VBRI+ID3v1) / OGG / WAV / M4A：
 *   提取采样率/位深/码率/时长/Hi-Res 判定、基础标签、封面 SHA1 指纹与内嵌歌词分类
 * - 封面按 coverHash 去重缓存至 data/music-covers/，避免同一整专重复存图
 * - 歌词解析同时兼容「双行同时间戳」与「单行混排双语」两种格式，输出 { time, text, translation, subLines }
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  decodeTextBufferSmart,
  isPrivacyPath,
  normalizeLocalWinPath,
  stripOrderPrefix,
  winNaturalCompare,
  writeFileAtomic
} from './lib-utils.mjs';
import {
  buildFallbackMountMap,
  extractGalleryMarkView,
  isEffectiveGalleryMark,
  normalizeGalleryTags,
  resolveGalleryDiskPath,
  stripLeadingNumber
} from './gallery.mjs';

export const MUSIC_INDEX_SCHEMA = '1.0.0';

export const MUSIC_MIME_MAP = Object.freeze({
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.m4a': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.ape': 'audio/ape',
  '.dsf': 'audio/dsf',
  '.dff': 'audio/dff',
  '.wma': 'audio/x-ms-wma'
});

export const MUSIC_AUDIO_EXTS = new Set(Object.keys(MUSIC_MIME_MAP));

export const MUSIC_BROWSER_PLAYABLE_EXTS = new Set([
  '.flac', '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus'
]);

export const MUSIC_EXTRA_DIR_NAME = '_附带资料';
const MUSIC_EXTRA_BK_DIR_RE = /^(bk|booklet|scans?|画册|扫图)$/i;
const MUSIC_EXTRA_DVD_DIR_RE = /^(dvdiso|dvd|bdmv|bd|video|mv|映像|光盘)$/i;
const MUSIC_EXTRA_RIPLOG_DIR_RE = /^(riplog|logs?|cue|抓轨日志)$/i;
const MUSIC_EXTRA_IMAGE_EXTS = new Set(['.tif', '.tiff', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif', '.pdf']);
const MUSIC_EXTRA_VIDEO_EXTS = new Set(['.iso', '.mp4', '.mkv', '.m2ts', '.vob', '.avi', '.mov', '.webm', '.ts']);
const MUSIC_EXTRA_RIPLOG_EXTS = new Set(['.log', '.cue', '.txt', '.accurip']);
const MUSIC_EXTRA_README_RE = /^(处理与复原说明|处理说明|复原说明|readme)\.(md|txt)$/i;

/**
 * 轻量探测实体专辑目录内的 _附带资料\（画册 BK / DVD 镜像 / EAC 日志 / 处理与复原说明）
 * 仅做浅层 readdir + stat，不读取大文件内容，忽略符号链接与隐私路径
 */
export function scanAlbumExtrasSync(albumAbsDir, albumRelDir, privacyConfig = {}) {
  if (!albumAbsDir || !albumRelDir) return null;
  const extraAbsDir = path.win32.join(albumAbsDir, MUSIC_EXTRA_DIR_NAME);
  if (isPrivacyPath(extraAbsDir, privacyConfig)) return null;

  let extraStat;
  try {
    extraStat = fs.lstatSync(extraAbsDir);
  } catch {
    return null;
  }
  if (!extraStat.isDirectory() || extraStat.isSymbolicLink()) return null;

  const extraRelDir = `${albumRelDir}/${MUSIC_EXTRA_DIR_NAME}`;
  let entries;
  try {
    entries = fs.readdirSync(extraAbsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  entries.sort((a, b) => winNaturalCompare(a.name, b.name));

  let bkCount = 0;
  let bkRelDir = '';
  let bkFirstRelPath = '';
  const dvdItems = [];
  let ripLogCount = 0;
  let ripLogRelDir = '';
  let readmeRelPath = '';
  let readmeName = '';

  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const childAbs = path.win32.join(extraAbsDir, ent.name);
    if (isPrivacyPath(childAbs, privacyConfig)) continue;
    const childRel = `${extraRelDir}/${ent.name}`;

    if (ent.isFile()) {
      if (!readmeRelPath && MUSIC_EXTRA_README_RE.test(ent.name)) {
        readmeRelPath = childRel;
        readmeName = ent.name;
      } else {
        const ext = path.extname(ent.name).toLowerCase();
        if (MUSIC_EXTRA_VIDEO_EXTS.has(ext)) {
          try {
            const st = fs.statSync(childAbs);
            if (st.isFile() && st.size > 0) {
              dvdItems.push({ name: ent.name, relPath: childRel, ext, sizeBytes: st.size });
            }
          } catch {}
        }
      }
      continue;
    }

    if (!ent.isDirectory()) continue;

    if (!bkRelDir && MUSIC_EXTRA_BK_DIR_RE.test(ent.name)) {
      let bkFiles;
      try {
        bkFiles = fs.readdirSync(childAbs, { withFileTypes: true });
      } catch {
        bkFiles = [];
      }
      bkFiles.sort((a, b) => winNaturalCompare(a.name, b.name));
      for (const bf of bkFiles) {
        if (!bf.isFile() || bf.isSymbolicLink()) continue;
        const bAbs = path.win32.join(childAbs, bf.name);
        if (isPrivacyPath(bAbs, privacyConfig)) continue;
        const bExt = path.extname(bf.name).toLowerCase();
        if (!MUSIC_EXTRA_IMAGE_EXTS.has(bExt)) continue;
        bkCount++;
        if (!bkFirstRelPath) bkFirstRelPath = `${childRel}/${bf.name}`;
      }
      if (bkCount > 0) bkRelDir = childRel;
      continue;
    }

    if (MUSIC_EXTRA_DVD_DIR_RE.test(ent.name)) {
      let dvdFiles;
      try {
        dvdFiles = fs.readdirSync(childAbs, { withFileTypes: true });
      } catch {
        dvdFiles = [];
      }
      dvdFiles.sort((a, b) => winNaturalCompare(a.name, b.name));
      for (const df of dvdFiles) {
        if (!df.isFile() || df.isSymbolicLink()) continue;
        const dAbs = path.win32.join(childAbs, df.name);
        if (isPrivacyPath(dAbs, privacyConfig)) continue;
        const dExt = path.extname(df.name).toLowerCase();
        if (!MUSIC_EXTRA_VIDEO_EXTS.has(dExt)) continue;
        try {
          const st = fs.statSync(dAbs);
          if (st.isFile() && st.size > 0) {
            dvdItems.push({ name: df.name, relPath: `${childRel}/${df.name}`, ext: dExt, sizeBytes: st.size });
          }
        } catch {}
      }
      continue;
    }

    if (!ripLogRelDir && MUSIC_EXTRA_RIPLOG_DIR_RE.test(ent.name)) {
      let logFiles;
      try {
        logFiles = fs.readdirSync(childAbs, { withFileTypes: true });
      } catch {
        logFiles = [];
      }
      for (const lf of logFiles) {
        if (!lf.isFile() || lf.isSymbolicLink()) continue;
        const lAbs = path.win32.join(childAbs, lf.name);
        if (isPrivacyPath(lAbs, privacyConfig)) continue;
        const lExt = path.extname(lf.name).toLowerCase();
        if (MUSIC_EXTRA_RIPLOG_EXTS.has(lExt)) ripLogCount++;
      }
      if (ripLogCount > 0) ripLogRelDir = childRel;
    }
  }

  // 若 _附带资料 根下无说明，回退检查专辑根目录同名说明文件
  if (!readmeRelPath) {
    try {
      const rootEnts = fs.readdirSync(albumAbsDir, { withFileTypes: true });
      rootEnts.sort((a, b) => winNaturalCompare(a.name, b.name));
      for (const re of rootEnts) {
        if (!re.isFile() || re.isSymbolicLink()) continue;
        if (!MUSIC_EXTRA_README_RE.test(re.name)) continue;
        const rAbs = path.win32.join(albumAbsDir, re.name);
        if (isPrivacyPath(rAbs, privacyConfig)) continue;
        readmeRelPath = `${albumRelDir}/${re.name}`;
        readmeName = re.name;
        break;
      }
    } catch {}
  }

  if (bkCount === 0 && dvdItems.length === 0 && ripLogCount === 0 && !readmeRelPath) {
    return null;
  }

  return {
    extraRelDir,
    bkCount,
    bkRelDir,
    bkFirstRelPath,
    dvdItems,
    ripLogCount,
    ripLogRelDir,
    readmeRelPath,
    readmeName
  };
}

const MAX_META_BLOCK_BYTES = 24 * 1024 * 1024;
const COMPANION_LRC_SUFFIXES = ['', '.zh', '.zh-cn', '.chs', '.jp', '.ja', '.en', '.eng'];

const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop',
  'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae',
  'Rock', 'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks',
  'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion',
  'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip',
  'Gospel', 'Noise', 'AlternRock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative',
  'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave',
  'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream',
  'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40', 'Christian Rap',
  'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave', 'Psychadelic',
  'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz',
  'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock', 'Folk', 'Folk-Rock',
  'National Folk', 'Swing', 'Fast Fusion', 'Bebop', 'Latin', 'Revival', 'Celtic',
  'Bluegrass', 'Avantgarde', 'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock',
  'Symphonic Rock', 'Slow Rock', 'Big Band', 'Chorus', 'Easy Listening', 'Acoustic',
  'Humour', 'Speech', 'Chanson', 'Opera', 'Chamber Music', 'Sonata', 'Symphony',
  'Booty Bass', 'Primus', 'Porn Groove', 'Satire', 'Slow Jam', 'Club', 'Tango',
  'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul', 'Freestyle',
  'Duet', 'Punk Rock', 'Drum Solo', 'A Capella', 'Euro-House', 'Dance Hall',
  'Goa', 'Drum & Bass', 'Club-House', 'Hardcore', 'Terror', 'Indie', 'BritPop',
  'Negerpunk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap', 'Heavy Metal',
  'Black Metal', 'Crossover', 'Contemporary Christian', 'Christian Rock',
  'Merengue', 'Salsa', 'Thrash Metal', 'Anime', 'JPop', 'Synthpop'
];

function normalizeRelPathKey(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

export function makeMusicTrackId(diskUid, relPath) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|mu|${normalizeRelPathKey(relPath)}`).digest('hex').slice(0, 16);
  return `mu-${hash}`;
}

export function makeMusicAlbumId(diskUid, albumKey) {
  const hash = crypto.createHash('sha1').update(`${diskUid}|ma|${String(albumKey || '').toLowerCase()}`).digest('hex').slice(0, 12);
  return `ma-${hash}`;
}

export function buildMusicTrackWorkKey(relPath) {
  return `music-track::${normalizeRelPathKey(relPath)}`;
}

export function isMusicTrackWorkKey(workKey) {
  return typeof workKey === 'string' && workKey.startsWith('music-track::');
}

function normalizeTrackRating(rating) {
  if (rating === undefined || rating === null || rating === '') return null;
  const n = Number(rating);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  return r >= 1 && r <= 5 ? r : null;
}

export function extractMusicMarkView(rawMark) {
  const base = extractGalleryMarkView(rawMark);
  if (!rawMark || typeof rawMark !== 'object') {
    return { ...base, rating: null };
  }
  return {
    ...base,
    rating: normalizeTrackRating(rawMark.rating)
  };
}

export function isEffectiveMusicMark(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(isEffectiveGalleryMark(view) || normalizeTrackRating(view.rating) != null);
}

export function normalizeMusicTags(rawTags) {
  return normalizeGalleryTags(rawTags);
}

function normalizeYearStr(raw) {
  const m = String(raw || '').trim().match(/(19\d{2}|20\d{2})/);
  return m ? m[1] : '';
}

function normalizeTrackOrDiscNumber(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  const m = s.match(/^(\d+)/);
  return m ? Number(m[1]) : 0;
}

const GENRE_CANONICAL_MAP = Object.freeze({
  pop: 'Pop',
  rock: 'Rock',
  'r&b': 'R&B',
  'r&b/soul': 'R&B/Soul',
  'hip-hop': 'Hip-Hop',
  electronic: 'Electronic',
  soundtrack: 'Soundtrack',
  mandopop: 'Mandopop',
  'j-pop': 'J-Pop',
  jpop: 'J-Pop',
  alternative: 'Alternative',
  anime: 'Anime',
  folk: 'Folk',
  classical: 'Classical',
  jazz: 'Jazz'
});

function normalizeGenreStr(raw) {
  let s = String(raw || '').trim().replace(/\x00/g, '');
  if (!s) return '';
  const numOnly = s.match(/^\(?(\d{1,3})\)?$/);
  if (numOnly) {
    const idx = Number(numOnly[1]);
    return ID3V1_GENRES[idx] || '';
  }
  s = s.replace(/^\(\d+\)/, '').trim().slice(0, 48);
  const canon = GENRE_CANONICAL_MAP[s.toLowerCase()];
  return canon || s;
}

function parseMusicFileNameFallback(rawName) {
  const ext = path.extname(rawName);
  const stem = ext ? rawName.slice(0, -ext.length) : rawName;
  const cleaned = stem.replace(/^\d{1,3}\s*[.、_-]\s*/, '').trim();
  const dashIdx = cleaned.indexOf(' - ');
  if (dashIdx > 0) {
    return {
      artist: cleaned.slice(0, dashIdx).trim(),
      title: cleaned.slice(dashIdx + 3).trim() || cleaned
    };
  }
  return { artist: '', title: cleaned || stem };
}

function detectImageExtFromMimeOrBytes(mime, buf) {
  const lower = String(mime || '').toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('gif')) return '.gif';
  if (lower.includes('bmp')) return '.bmp';
  if (buf && buf.length >= 8) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return '.png';
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
    if (buf[0] === 0xFF && buf[1] === 0xD8) return '.jpg';
  }
  return '.jpg';
}

function normalizeCoverMime(mime, buf) {
  const lower = String(mime || '').toLowerCase().trim();
  if (lower === 'image/jpg') return 'image/jpeg';
  if (lower.startsWith('image/')) return lower;
  const ext = detectImageExtFromMimeOrBytes(lower, buf);
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

// ============================================================================
// 双语滚动歌词解析（兼容「双行同时间戳」与「单行混排」两种格式）
// ============================================================================

const LYRIC_META_LINE_RE = /^(作词|作曲|编曲|词|曲|制作人?|演唱|歌手|专辑|混音|母带|和声|吉他|贝斯|鼓|弦乐|监制|出品|录音|策划|统筹|文案|翻译|Lyrics|Composed|Arranged|Produced|Mixed|Mastered|By)\s*[:：]/i;
const KANA_RE = /[\u3040-\u309f\u30a0-\u30ff\uff66-\uff9f]/;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/;
const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_RE = /[A-Za-z]/;

/**
 * 识别并拆分「单行混排」双语歌词（如：
 * - 日+中：`初めてのルーブルは 第一次参观卢浮宫`
 * - 英+中：`Once upon a time 很久之前`
 * - 韩+中：`사랑해요 我爱你`）
 * 严格避免误拆纯日文句内空格（`もう、金輪際　心入れ替えるよ`）、纯英文句或 `歌名 - 歌手` 元信息行。
 */
export function splitInlineBilingualLyric(lineText) {
  const s = String(lineText || '').trim();
  if (!s || LYRIC_META_LINE_RE.test(s)) return null;
  if (!CJK_RE.test(s)) return null;

  const hasKana = KANA_RE.test(s);
  const hasHangul = HANGUL_RE.test(s);
  const hasLatin = LATIN_RE.test(s);
  if (!hasKana && !hasHangul && !hasLatin) return null;

  const gapRe = /[ \t\u3000]+/g;
  const gaps = [];
  let gm;
  while ((gm = gapRe.exec(s)) !== null) {
    gaps.push({ start: gm.index, end: gm.index + gm[0].length });
  }
  if (gaps.length === 0) return null;

  for (const g of gaps) {
    const left = s.slice(0, g.start).trim();
    const right = s.slice(g.end).trim();
    if (!left || !right) continue;
    if (/[-–—:：]$/.test(left)) continue;
    if (/^[-–—:：]/.test(right)) continue;

    // 译文侧必须包含中文汉字，且不能包含日文假名或韩文谚文
    if (!CJK_RE.test(right)) continue;
    if (KANA_RE.test(right) || HANGUL_RE.test(right)) continue;

    const leftHasForeign = KANA_RE.test(left) || HANGUL_RE.test(left);
    if (leftHasForeign) {
      // 日文/韩文 + 中文译文：译文首字应是汉字、数字或中文/常用标点
      if (!/^[\u4e00-\u9fff「『（【《“‘"'0-9]/.test(right)) continue;
      // 避免把日文尾部夹杂括号标注如 `(Full Ver.)` 或全角汉字词误当作翻译：要求右侧含汉字
      const rightLatin = (right.match(/[A-Za-z]/g) || []).length;
      const rightCjk = (right.match(/[\u4e00-\u9fff]/g) || []).length;
      if (rightLatin > rightCjk * 2) continue;
      return { text: left, translation: right };
    }

    // 英文/拉丁 + 中文译文：左侧含拉丁字母且不含汉字，右侧以中文内容为主
    if (LATIN_RE.test(left) && !CJK_RE.test(left)) {
      if (!/^[\u4e00-\u9fff「『（【《“‘"'0-9]/.test(right)) continue;
      const rightCjk = (right.match(/[\u4e00-\u9fff]/g) || []).length;
      const rightLatin = (right.match(/[A-Za-z]/g) || []).length;
      if (rightCjk >= 1 && rightLatin <= Math.max(4, rightCjk * 1.5)) {
        return { text: left, translation: right };
      }
    }
  }
  return null;
}

export function parseLrcLyrics(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  if (!text.trim()) {
    return { lines: [], plain: '', hasTimestamps: false, isBilingual: false };
  }

  let offsetMs = 0;
  const offsetMatch = text.match(/\[offset\s*:\s*([+-]?\d+)\s*\]/i);
  if (offsetMatch) {
    const v = Number(offsetMatch[1]);
    if (Number.isFinite(v)) offsetMs = v;
  }

  const timeTagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const rawEntries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    timeTagRe.lastIndex = 0;
    const times = [];
    let m;
    while ((m = timeTagRe.exec(line)) !== null) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const fracStr = m[3] || '0';
      const frac = fracStr.length === 3
        ? Number(fracStr) / 1000
        : (fracStr.length === 2 ? Number(fracStr) / 100 : Number(fracStr) / 10);
      const t = Math.max(0, min * 60 + sec + frac + offsetMs / 1000);
      times.push(t);
    }
    if (times.length === 0) continue;
    const lyricText = line.replace(timeTagRe, '').trim();
    for (const t of times) {
      rawEntries.push({ time: t, text: lyricText });
    }
  }

  if (rawEntries.length === 0) {
    return { lines: [], plain: text.trim(), hasTimestamps: false, isBilingual: false };
  }

  rawEntries.sort((a, b) => a.time - b.time);

  const merged = [];
  let bilingualLines = 0;
  for (const entry of rawEntries) {
    if (!entry.text) continue;
    const inlineSplit = splitInlineBilingualLyric(entry.text);
    const prev = merged[merged.length - 1];
    if (!inlineSplit && prev && Math.abs(prev.time - entry.time) < 0.05) {
      if (prev.text !== entry.text && !prev.subLines.includes(entry.text)) {
        prev.subLines.push(entry.text);
        if (!prev.translation && !(LYRIC_META_LINE_RE.test(prev.text) && LYRIC_META_LINE_RE.test(entry.text))) {
          prev.translation = entry.text;
          bilingualLines++;
        }
      }
    } else if (inlineSplit) {
      merged.push({
        time: entry.time,
        text: inlineSplit.text,
        translation: inlineSplit.translation,
        subLines: [inlineSplit.translation]
      });
      bilingualLines++;
    } else {
      merged.push({
        time: entry.time,
        text: entry.text,
        translation: '',
        subLines: []
      });
    }
  }

  const isBilingual = bilingualLines >= 2 || (bilingualLines === 1 && merged.length <= 4);
  return {
    lines: merged,
    plain: merged.length === 0 ? text.trim() : '',
    hasTimestamps: merged.length > 0,
    isBilingual
  };
}

export function classifyLyricsTypeFromRaw(rawText) {
  const parsed = parseLrcLyrics(rawText);
  if (parsed.hasTimestamps) {
    return parsed.isBilingual ? 'bilingual' : 'synced';
  }
  if (parsed.plain) {
    // 排除仅含 [ti:...] 标签的空壳
    const nonHeaderLines = parsed.plain
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^\[(?:ti|ar|al|by|offset)\s*:/i.test(l));
    if (nonHeaderLines.length >= 2) return 'unsynced';
  }
  return 'none';
}

// ============================================================================
// 纯 Node.js 音频文件头解析器（FLAC / MP3 / OGG / WAV / M4A）
// ============================================================================

function parseVorbisCommentBuffer(payload) {
  const tags = Object.create(null);
  if (!payload || payload.length < 8) return tags;
  let pos = 0;
  const vendorLen = payload.readUInt32LE(pos);
  pos += 4;
  if (pos + vendorLen + 4 > payload.length) return tags;
  pos += vendorLen;
  const count = payload.readUInt32LE(pos);
  pos += 4;
  const maxCount = Math.min(count, 4096);
  for (let i = 0; i < maxCount && pos + 4 <= payload.length; i++) {
    const len = payload.readUInt32LE(pos);
    pos += 4;
    if (len <= 0 || pos + len > payload.length) break;
    const raw = payload.toString('utf8', pos, pos + len);
    pos += len;
    const eq = raw.indexOf('=');
    if (eq > 0) {
      const k = raw.slice(0, eq).trim().toUpperCase();
      const v = raw.slice(eq + 1);
      if (!(k in tags) || !tags[k]) {
        tags[k] = v;
      }
    }
  }
  return tags;
}

function parseFlacPictureBlock(payload) {
  if (!payload || payload.length < 32) return null;
  let pos = 0;
  const picType = payload.readUInt32BE(pos);
  pos += 4;
  const mimeLen = payload.readUInt32BE(pos);
  pos += 4;
  if (mimeLen < 0 || pos + mimeLen + 4 > payload.length) return null;
  const mime = payload.toString('ascii', pos, pos + mimeLen);
  pos += mimeLen;
  const descLen = payload.readUInt32BE(pos);
  pos += 4;
  if (descLen < 0 || pos + descLen + 20 > payload.length) return null;
  pos += descLen;
  // width(4), height(4), depth(4), colors(4)
  pos += 16;
  const dataLen = payload.readUInt32BE(pos);
  pos += 4;
  if (dataLen <= 0 || pos + dataLen > payload.length) return null;
  const imgBuf = payload.subarray(pos, pos + dataLen);
  return {
    picType,
    mime: normalizeCoverMime(mime, imgBuf),
    ext: detectImageExtFromMimeOrBytes(mime, imgBuf),
    buffer: imgBuf,
    hash: crypto.createHash('sha1').update(imgBuf).digest('hex').slice(0, 16)
  };
}

function readExactSync(fd, len, offset) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

function parseFlacMetadataSync(filePath, sizeBytes, { includePictureBuf = false, includeLyricsText = false } = {}) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const magic = readExactSync(fd, 4, 0);
    if (magic.length < 4 || magic.toString('ascii') !== 'fLaC') return null;

    let pos = 4;
    let sampleRate = 0;
    let channels = 0;
    let bitDepth = 0;
    let durationSec = 0;
    let tags = Object.create(null);
    let bestPic = null;

    while (pos + 4 <= sizeBytes) {
      const hdr = readExactSync(fd, 4, pos);
      if (hdr.length < 4) break;
      const isLast = Boolean(hdr[0] & 0x80);
      const btype = hdr[0] & 0x7f;
      const blen = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
      pos += 4;
      if (blen < 0 || pos + blen > sizeBytes) break;

      if (btype === 0 && blen >= 34) {
        const si = readExactSync(fd, 34, pos);
        if (si.length >= 34) {
          sampleRate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4);
          channels = ((si[12] >> 1) & 0x07) + 1;
          bitDepth = (((si[12] & 0x01) << 4) | (si[13] >> 4)) + 1;
          const totalSamples = ((si[13] & 0x0f) * 4294967296) + si.readUInt32BE(14);
          durationSec = sampleRate > 0 ? Number((totalSamples / sampleRate).toFixed(2)) : 0;
        }
      } else if (btype === 4 && blen <= MAX_META_BLOCK_BYTES) {
        const vc = readExactSync(fd, blen, pos);
        tags = parseVorbisCommentBuffer(vc);
      } else if (btype === 6 && blen <= MAX_META_BLOCK_BYTES) {
        if (!bestPic || bestPic.picType !== 3) {
          const picPayload = readExactSync(fd, blen, pos);
          const parsedPic = parseFlacPictureBlock(picPayload);
          if (parsedPic && (!bestPic || parsedPic.picType === 3)) {
            bestPic = includePictureBuf
              ? { ...parsedPic, buffer: Buffer.from(parsedPic.buffer) }
              : { picType: parsedPic.picType, mime: parsedPic.mime, ext: parsedPic.ext, hash: parsedPic.hash };
          }
        }
      }

      pos += blen;
      if (isLast) break;
    }

    const bitRateKbps = durationSec > 0 ? Math.round((sizeBytes * 8) / durationSec / 1000) : 0;
    const rawLyrics = tags.LYRICS || tags.UNSYNCEDLYRICS || tags.SYNCEDLYRICS || '';

    return {
      codec: 'flac',
      sampleRate,
      bitDepth,
      channels,
      bitRateKbps,
      durationSec,
      tags,
      embeddedLyrics: includeLyricsText ? rawLyrics : '',
      embeddedLyricsType: rawLyrics ? classifyLyricsTypeFromRaw(rawLyrics) : 'none',
      cover: bestPic
    };
  } finally {
    fs.closeSync(fd);
  }
}

function decodeId3TextBytes(encByte, dataBuf) {
  if (!dataBuf || dataBuf.length === 0) return '';
  if (encByte === 0) {
    // ISO-8859-1（国内老音频常在 enc=0 里直接写 GBK/UTF-8）
    let hasHigh = false;
    for (let i = 0; i < dataBuf.length; i++) {
      if (dataBuf[i] >= 0x80) { hasHigh = true; break; }
    }
    if (!hasHigh) return dataBuf.toString('ascii').replace(/\x00+$/g, '').trim();
    return decodeTextBufferSmart(dataBuf).replace(/\x00+$/g, '').trim();
  }
  if (encByte === 1) {
    if (dataBuf.length >= 2 && dataBuf[0] === 0xfe && dataBuf[1] === 0xff) {
      const swapped = Buffer.from(dataBuf.subarray(2));
      for (let i = 0; i + 1 < swapped.length; i += 2) {
        const tmp = swapped[i];
        swapped[i] = swapped[i + 1];
        swapped[i + 1] = tmp;
      }
      return swapped.toString('utf16le').replace(/\x00+$/g, '').trim();
    }
    const start = (dataBuf.length >= 2 && dataBuf[0] === 0xff && dataBuf[1] === 0xfe) ? 2 : 0;
    return dataBuf.subarray(start).toString('utf16le').replace(/\x00+$/g, '').trim();
  }
  if (encByte === 2) {
    const swapped = Buffer.from(dataBuf);
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const tmp = swapped[i];
      swapped[i] = swapped[i + 1];
      swapped[i + 1] = tmp;
    }
    return swapped.toString('utf16le').replace(/\x00+$/g, '').trim();
  }
  return dataBuf.toString('utf8').replace(/\x00+$/g, '').trim();
}

function findNullTerminator(buf, start, isUtf16) {
  if (!isUtf16) {
    const idx = buf.indexOf(0x00, start);
    return idx < 0 ? { end: buf.length, next: buf.length } : { end: idx, next: idx + 1 };
  }
  for (let i = start; i + 1 < buf.length; i += 2) {
    if (buf[i] === 0x00 && buf[i + 1] === 0x00) {
      return { end: i, next: i + 2 };
    }
  }
  return { end: buf.length, next: buf.length };
}

function readSynchsafe32(buf, off) {
  return ((buf[off] & 0x7f) << 21) | ((buf[off + 1] & 0x7f) << 14) | ((buf[off + 2] & 0x7f) << 7) | (buf[off + 3] & 0x7f);
}

function removeId3Unsync(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    out.push(buf[i]);
    if (buf[i] === 0xff && i + 1 < buf.length && buf[i + 1] === 0x00) {
      i++;
    }
  }
  return Buffer.from(out);
}

function parseId3v2Buffer(buf, { includePictureBuf = false } = {}) {
  const tags = Object.create(null);
  let bestPic = null;
  let embeddedLyrics = '';
  if (!buf || buf.length < 10 || buf.toString('ascii', 0, 3) !== 'ID3') {
    return { id3Size: 0, tags, embeddedLyrics, cover: null };
  }
  const verMajor = buf[3];
  const flags = buf[5];
  const tagSize = readSynchsafe32(buf, 6);
  const totalId3Size = 10 + tagSize;
  const tagLimit = Math.min(buf.length, totalId3Size);
  let data = buf.subarray(10, tagLimit);
  if (flags & 0x80) {
    data = removeId3Unsync(data);
  }
  let pos = 0;
  // 跳过 ID3v2.3/v2.4 Extended Header
  if ((flags & 0x40) && data.length >= 4) {
    const extSz = verMajor >= 4 ? readSynchsafe32(data, 0) : data.readUInt32BE(0);
    if (verMajor >= 4 && extSz >= 6 && extSz < data.length) pos += extSz;
    else if (verMajor === 3 && extSz >= 0 && extSz + 4 < data.length) pos += extSz + 4;
  }

  while (pos < data.length) {
    if (data[pos] === 0x00) break;
    let frameId = '';
    let frameSize = 0;
    let frameFlags = 0;
    let hdrLen = 0;
    if (verMajor === 2) {
      if (pos + 6 > data.length) break;
      frameId = data.toString('ascii', pos, pos + 3);
      frameSize = (data[pos + 3] << 16) | (data[pos + 4] << 8) | data[pos + 5];
      hdrLen = 6;
    } else {
      if (pos + 10 > data.length) break;
      frameId = data.toString('ascii', pos, pos + 4);
      if (verMajor >= 4) {
        const ss = readSynchsafe32(data, pos + 4);
        const raw32 = data.readUInt32BE(pos + 4);
        // 部分工具在 ID3v2.4 中按普通 uint32 写大帧尺寸，做边界自适应
        frameSize = (ss > 0 && pos + 10 + ss <= data.length) ? ss : raw32;
      } else {
        frameSize = data.readUInt32BE(pos + 4);
      }
      frameFlags = data.readUInt16BE(pos + 8);
      hdrLen = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(frameId) || frameSize <= 0 || pos + hdrLen + frameSize > data.length) {
      break;
    }

    let payload = data.subarray(pos + hdrLen, pos + hdrLen + frameSize);
    pos += hdrLen + frameSize;

    // v2.4 frame-level unsynchronisation
    if (verMajor >= 4 && (frameFlags & 0x0002)) {
      payload = removeId3Unsync(payload);
    }

    if (frameId === 'TIT2' || frameId === 'TT2') {
      if (!tags.TITLE) tags.TITLE = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TPE1' || frameId === 'TP1') {
      if (!tags.ARTIST) tags.ARTIST = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TPE2' || frameId === 'TP2') {
      if (!tags.ALBUMARTIST) tags.ALBUMARTIST = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TALB' || frameId === 'TAL') {
      if (!tags.ALBUM) tags.ALBUM = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TDRC' || frameId === 'TYER' || frameId === 'TYE') {
      if (!tags.DATE) tags.DATE = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TCON' || frameId === 'TCO') {
      if (!tags.GENRE) tags.GENRE = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TRCK' || frameId === 'TRK') {
      if (!tags.TRACKNUMBER) tags.TRACKNUMBER = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if (frameId === 'TPOS' || frameId === 'TPA') {
      if (!tags.DISCNUMBER) tags.DISCNUMBER = decodeId3TextBytes(payload[0], payload.subarray(1));
    } else if ((frameId === 'TXXX' || frameId === 'TXX') && payload.length >= 2) {
      const enc = payload[0];
      const isU16 = enc === 1 || enc === 2;
      const { end, next } = findNullTerminator(payload, 1, isU16);
      const desc = decodeId3TextBytes(enc, payload.subarray(1, end)).toUpperCase();
      const val = decodeId3TextBytes(enc, payload.subarray(next));
      if (desc && val && !(desc in tags)) tags[desc] = val;
      if ((desc === 'LYRICS' || desc === 'UNSYNCEDLYRICS' || desc === 'SYNCEDLYRICS') && val && !embeddedLyrics) {
        embeddedLyrics = val;
      }
    } else if ((frameId === 'USLT' || frameId === 'ULT') && payload.length >= 5) {
      const enc = payload[0];
      const isU16 = enc === 1 || enc === 2;
      const { next } = findNullTerminator(payload, 4, isU16);
      const lyr = decodeId3TextBytes(enc, payload.subarray(next));
      if (lyr && !embeddedLyrics) embeddedLyrics = lyr;
    } else if ((frameId === 'APIC' || frameId === 'PIC') && payload.length >= 8) {
      if (!bestPic || bestPic.picType !== 3) {
        const enc = payload[0];
        const isU16 = enc === 1 || enc === 2;
        let mime = 'image/jpeg';
        let picType = 0;
        let imgStart = 0;
        if (frameId === 'PIC') {
          const fmt = payload.toString('ascii', 1, 4).toLowerCase();
          mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
          picType = payload[4];
          const { next } = findNullTerminator(payload, 5, isU16);
          imgStart = next;
        } else {
          const mimeTerm = findNullTerminator(payload, 1, false);
          mime = payload.toString('ascii', 1, mimeTerm.end);
          if (mimeTerm.next < payload.length) {
            picType = payload[mimeTerm.next];
            const descTerm = findNullTerminator(payload, mimeTerm.next + 1, isU16);
            imgStart = descTerm.next;
          }
        }
        if (imgStart > 0 && imgStart < payload.length) {
          const imgSlice = payload.subarray(imgStart);
          if (imgSlice.length >= 64) {
            const normMime = normalizeCoverMime(mime, imgSlice);
            const ext = detectImageExtFromMimeOrBytes(normMime, imgSlice);
            const hash = crypto.createHash('sha1').update(imgSlice).digest('hex').slice(0, 16);
            if (!bestPic || picType === 3) {
              bestPic = includePictureBuf
                ? { picType, mime: normMime, ext, hash, buffer: Buffer.from(imgSlice) }
                : { picType, mime: normMime, ext, hash };
            }
          }
        }
      }
    }
  }

  return { id3Size: totalId3Size, tags, embeddedLyrics, cover: bestPic };
}

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_SR = [44100, 48000, 32000, 0];
const MPEG2_SR = [22050, 24000, 16000, 0];
const MPEG25_SR = [11025, 12000, 8000, 0];

function parseMpegAudioFrameInfo(buf, audioStartOffset, fileSize) {
  let pos = Math.max(0, audioStartOffset);
  const limit = Math.min(buf.length - 4, pos + 65536);
  while (pos <= limit) {
    if (buf[pos] === 0xff && (buf[pos + 1] & 0xe0) === 0xe0) {
      const b1 = buf[pos + 1];
      const b2 = buf[pos + 2];
      const b3 = buf[pos + 3];
      const verBits = (b1 >> 3) & 0x03;
      const layerBits = (b1 >> 1) & 0x03;
      const brIdx = (b2 >> 4) & 0x0f;
      const srIdx = (b2 >> 2) & 0x03;
      const chMode = (b3 >> 6) & 0x03;

      if (verBits !== 1 && layerBits !== 0 && brIdx !== 0 && brIdx !== 15 && srIdx !== 3) {
        const isV1 = verBits === 3;
        const sampleRate = isV1 ? MPEG1_SR[srIdx] : (verBits === 2 ? MPEG2_SR[srIdx] : MPEG25_SR[srIdx]);
        const bitrateKbps = isV1 ? MPEG1_L3_BITRATES[brIdx] : MPEG2_L3_BITRATES[brIdx];
        const channels = chMode === 3 ? 1 : 2;
        const samplesPerFrame = isV1 ? 1152 : 576;

        // 检查 Xing / Info / VBRI VBR 头
        let totalFrames = 0;
        const xingOff = pos + 4 + (isV1 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17));
        if (xingOff + 12 <= buf.length) {
          const tag = buf.toString('ascii', xingOff, xingOff + 4);
          if (tag === 'Xing' || tag === 'Info') {
            const xFlags = buf.readUInt32BE(xingOff + 4);
            if (xFlags & 0x01) {
              totalFrames = buf.readUInt32BE(xingOff + 8);
            }
          }
        }
        if (totalFrames === 0 && pos + 4 + 32 + 18 <= buf.length) {
          const vbriOff = pos + 4 + 32;
          if (buf.toString('ascii', vbriOff, vbriOff + 4) === 'VBRI') {
            totalFrames = buf.readUInt32BE(vbriOff + 14);
          }
        }

        const audioBytes = Math.max(0, fileSize - pos);
        let durationSec = 0;
        let bitRateKbps = bitrateKbps;
        if (totalFrames > 0 && sampleRate > 0) {
          durationSec = Number(((totalFrames * samplesPerFrame) / sampleRate).toFixed(2));
          if (durationSec > 0) bitRateKbps = Math.round((audioBytes * 8) / durationSec / 1000);
        } else if (bitrateKbps > 0) {
          durationSec = Number(((audioBytes * 8) / (bitrateKbps * 1000)).toFixed(2));
        }

        return { sampleRate, channels, bitRateKbps, durationSec };
      }
    }
    pos++;
  }
  return { sampleRate: 0, channels: 2, bitRateKbps: 0, durationSec: 0 };
}

function parseMp3MetadataSync(filePath, sizeBytes, { includePictureBuf = false, includeLyricsText = false } = {}) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head10 = readExactSync(fd, 10, 0);
    let id3Size = 0;
    if (head10.length >= 10 && head10.toString('ascii', 0, 3) === 'ID3') {
      id3Size = 10 + readSynchsafe32(head10, 6);
    }
    const readLen = Math.min(sizeBytes, Math.min(MAX_META_BLOCK_BYTES, id3Size + 65536));
    const buf = readExactSync(fd, readLen, 0);
    const id3 = parseId3v2Buffer(buf, { includePictureBuf });
    const mpeg = parseMpegAudioFrameInfo(buf, id3.id3Size, sizeBytes);
    const tags = id3.tags;

    // 若 ID3v2 缺少基础字段，尝试读文件末尾 128 字节 ID3v1
    if ((!tags.TITLE || !tags.ARTIST || !tags.ALBUM) && sizeBytes >= 128) {
      const tail = readExactSync(fd, 128, sizeBytes - 128);
      if (tail.length === 128 && tail.toString('ascii', 0, 3) === 'TAG') {
        const cleanV1 = (s, e) => decodeTextBufferSmart(tail.subarray(s, e)).replace(/\x00+$/g, '').trim();
        if (!tags.TITLE) tags.TITLE = cleanV1(3, 33);
        if (!tags.ARTIST) tags.ARTIST = cleanV1(33, 63);
        if (!tags.ALBUM) tags.ALBUM = cleanV1(63, 93);
        if (!tags.DATE) tags.DATE = cleanV1(93, 97);
        if (!tags.GENRE && tail[127] < ID3V1_GENRES.length) tags.GENRE = ID3V1_GENRES[tail[127]];
      }
    }

    const rawLyrics = id3.embeddedLyrics || tags.LYRICS || tags.UNSYNCEDLYRICS || tags.SYNCEDLYRICS || '';
    return {
      codec: 'mp3',
      sampleRate: mpeg.sampleRate,
      bitDepth: 0,
      channels: mpeg.channels,
      bitRateKbps: mpeg.bitRateKbps,
      durationSec: mpeg.durationSec,
      tags,
      embeddedLyrics: includeLyricsText ? rawLyrics : '',
      embeddedLyricsType: rawLyrics ? classifyLyricsTypeFromRaw(rawLyrics) : 'none',
      cover: id3.cover
    };
  } finally {
    fs.closeSync(fd);
  }
}

function parseOggMetadataSync(filePath, sizeBytes, { includePictureBuf = false, includeLyricsText = false } = {}) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const headLen = Math.min(sizeBytes, 256 * 1024);
    const buf = readExactSync(fd, headLen, 0);
    if (buf.length < 28 || buf.toString('ascii', 0, 4) !== 'OggS') return null;

    // 拼接 Ogg 前几个 packet 寻找 \x01vorbis 与 \x03vorbis
    const packets = [];
    let curPacketChunks = [];
    let pos = 0;
    while (pos + 27 <= buf.length && packets.length < 3) {
      if (buf.toString('ascii', pos, pos + 4) !== 'OggS') break;
      const numSegs = buf[pos + 26];
      if (pos + 27 + numSegs > buf.length) break;
      let pageBodySize = 0;
      const segTable = buf.subarray(pos + 27, pos + 27 + numSegs);
      for (let i = 0; i < numSegs; i++) pageBodySize += segTable[i];
      let bodyPos = pos + 27 + numSegs;
      if (bodyPos + pageBodySize > buf.length) break;
      for (let i = 0; i < numSegs; i++) {
        const segLen = segTable[i];
        curPacketChunks.push(buf.subarray(bodyPos, bodyPos + segLen));
        bodyPos += segLen;
        if (segLen < 255) {
          packets.push(Buffer.concat(curPacketChunks));
          curPacketChunks = [];
        }
      }
      pos = bodyPos;
    }

    let channels = 2;
    let sampleRate = 0;
    let nominalBr = 0;
    let tags = Object.create(null);
    let bestPic = null;

    for (const pkt of packets) {
      if (pkt.length >= 28 && pkt[0] === 0x01 && pkt.toString('ascii', 1, 7) === 'vorbis') {
        channels = pkt[11];
        sampleRate = pkt.readUInt32LE(12);
        nominalBr = pkt.readInt32LE(20);
      } else if (pkt.length >= 15 && pkt[0] === 0x03 && pkt.toString('ascii', 1, 7) === 'vorbis') {
        tags = parseVorbisCommentBuffer(pkt.subarray(7));
        if (tags.METADATA_BLOCK_PICTURE) {
          try {
            const picBuf = Buffer.from(tags.METADATA_BLOCK_PICTURE, 'base64');
            const parsed = parseFlacPictureBlock(picBuf);
            if (parsed) {
              bestPic = includePictureBuf
                ? { ...parsed, buffer: Buffer.from(parsed.buffer) }
                : { picType: parsed.picType, mime: parsed.mime, ext: parsed.ext, hash: parsed.hash };
            }
          } catch {}
        }
      }
    }

    // 读尾部 64KB 寻找最后一个 OggS page 获取精确总采样数
    let durationSec = 0;
    const tailLen = Math.min(sizeBytes, 65536);
    const tail = readExactSync(fd, tailLen, sizeBytes - tailLen);
    for (let i = tail.length - 14; i >= 0; i--) {
      if (tail[i] === 0x4f && tail[i + 1] === 0x67 && tail[i + 2] === 0x67 && tail[i + 3] === 0x53) {
        const granLow = tail.readUInt32LE(i + 6);
        const granHigh = tail.readInt32LE(i + 10);
        if (granHigh >= 0 && sampleRate > 0) {
          const totalSamples = granHigh * 4294967296 + granLow;
          if (totalSamples > 0) {
            durationSec = Number((totalSamples / sampleRate).toFixed(2));
            break;
          }
        }
      }
    }

    const bitRateKbps = durationSec > 0
      ? Math.round((sizeBytes * 8) / durationSec / 1000)
      : (nominalBr > 0 ? Math.round(nominalBr / 1000) : 0);
    const rawLyrics = tags.LYRICS || tags.UNSYNCEDLYRICS || tags.SYNCEDLYRICS || '';

    return {
      codec: 'vorbis',
      sampleRate,
      bitDepth: 0,
      channels,
      bitRateKbps,
      durationSec,
      tags,
      embeddedLyrics: includeLyricsText ? rawLyrics : '',
      embeddedLyricsType: rawLyrics ? classifyLyricsTypeFromRaw(rawLyrics) : 'none',
      cover: bestPic
    };
  } finally {
    fs.closeSync(fd);
  }
}

function parseWavMetadataSync(filePath, sizeBytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = readExactSync(fd, Math.min(sizeBytes, 65536), 0);
    if (buf.length < 36 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }
    let pos = 12;
    let channels = 2;
    let sampleRate = 0;
    let byteRate = 0;
    let bitDepth = 0;
    let dataSize = 0;
    while (pos + 8 <= buf.length) {
      const id = buf.toString('ascii', pos, pos + 4);
      const sz = buf.readUInt32LE(pos + 4);
      if (id === 'fmt ' && pos + 8 + 16 <= buf.length) {
        channels = buf.readUInt16LE(pos + 10);
        sampleRate = buf.readUInt32LE(pos + 12);
        byteRate = buf.readUInt32LE(pos + 16);
        bitDepth = buf.readUInt16LE(pos + 22);
      } else if (id === 'data') {
        dataSize = sz;
        break;
      }
      pos += 8 + sz + (sz % 2);
    }
    const durationSec = byteRate > 0 && dataSize > 0 ? Number((dataSize / byteRate).toFixed(2)) : 0;
    const bitRateKbps = byteRate > 0 ? Math.round((byteRate * 8) / 1000) : 0;
    return {
      codec: 'pcm',
      sampleRate,
      bitDepth,
      channels,
      bitRateKbps,
      durationSec,
      tags: Object.create(null),
      embeddedLyrics: '',
      embeddedLyricsType: 'none',
      cover: null
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseAudioMetadataSync(filePath, ext, sizeBytes = 0, opts = {}) {
  const lowerExt = String(ext || path.extname(filePath)).toLowerCase();
  const sz = sizeBytes > 0 ? sizeBytes : fs.statSync(filePath).size;
  let raw = null;
  try {
    if (lowerExt === '.flac') raw = parseFlacMetadataSync(filePath, sz, opts);
    else if (lowerExt === '.mp3') raw = parseMp3MetadataSync(filePath, sz, opts);
    else if (lowerExt === '.ogg') raw = parseOggMetadataSync(filePath, sz, opts);
    else if (lowerExt === '.wav') raw = parseWavMetadataSync(filePath, sz);
  } catch {
    raw = null;
  }

  const fb = parseMusicFileNameFallback(path.basename(filePath));
  const tags = raw?.tags || Object.create(null);
  const title = String(tags.TITLE || fb.title || path.basename(filePath, lowerExt)).trim();
  const artist = String(tags.ARTIST || fb.artist || '未知歌手').trim();
  const albumArtist = String(tags.ALBUMARTIST || '').trim();
  const album = String(tags.ALBUM || '').trim();
  const year = normalizeYearStr(tags.DATE || tags.YEAR || '');
  const genre = normalizeGenreStr(tags.GENRE || '');
  const trackNumber = normalizeTrackOrDiscNumber(tags.TRACKNUMBER || tags.TRACK || '');
  const discNumber = normalizeTrackOrDiscNumber(tags.DISCNUMBER || tags.DISC || '');
  const sampleRate = Number(raw?.sampleRate || 0);
  const bitDepth = Number(raw?.bitDepth || 0);
  const channels = Number(raw?.channels || 2);
  const bitRateKbps = Number(raw?.bitRateKbps || 0);
  const durationSec = Number(raw?.durationSec || 0);
  const isHiRes = bitDepth >= 24 || sampleRate >= 88200;

  return {
    title,
    artist,
    albumArtist,
    album,
    year,
    genre,
    trackNumber,
    discNumber,
    codec: raw?.codec || lowerExt.replace(/^\./, ''),
    sampleRate,
    bitDepth,
    channels,
    bitRateKbps,
    durationSec,
    isHiRes,
    hasCover: Boolean(raw?.cover),
    coverHash: raw?.cover?.hash || '',
    coverMime: raw?.cover?.mime || '',
    coverExt: raw?.cover?.ext || '',
    coverBuffer: raw?.cover?.buffer || null,
    embeddedLyrics: raw?.embeddedLyrics || '',
    embeddedLyricsType: raw?.embeddedLyricsType || 'none'
  };
}

export function extractAudioEmbeddedCover(filePath, ext) {
  const st = fs.statSync(filePath);
  const meta = parseAudioMetadataSync(filePath, ext, st.size, { includePictureBuf: true });
  if (!meta.coverBuffer || meta.coverBuffer.length === 0) return null;
  return {
    buffer: meta.coverBuffer,
    mime: meta.coverMime || 'image/jpeg',
    ext: meta.coverExt || '.jpg',
    hash: meta.coverHash
  };
}

export function extractAudioEmbeddedLyrics(filePath, ext) {
  const st = fs.statSync(filePath);
  const meta = parseAudioMetadataSync(filePath, ext, st.size, { includeLyricsText: true });
  return String(meta.embeddedLyrics || '');
}

export function formatAudioSpecLabel({ ext, codec, sampleRate, bitDepth, bitRateKbps }) {
  const labelCodec = String(codec || ext || '').replace(/^\./, '').toUpperCase() || 'AUDIO';
  if ((labelCodec === 'FLAC' || labelCodec === 'PCM' || labelCodec === 'WAV' || labelCodec === 'AIFF' || labelCodec === 'ALAC') && sampleRate > 0) {
    const khz = sampleRate % 1000 === 0 ? String(sampleRate / 1000) : (sampleRate / 1000).toFixed(1).replace(/\.0$/, '');
    if (bitDepth > 0) return `${labelCodec} ${bitDepth}bit/${khz}kHz`;
    return `${labelCodec} ${khz}kHz`;
  }
  if (bitRateKbps > 0) {
    return `${labelCodec} ${bitRateKbps}kbps`;
  }
  return labelCodec;
}

// ============================================================================
// 同目录伴随 .lrc 定位与安全封面缓存
// ============================================================================

export async function findCompanionLrcFile(audioRealPath, privacyConfig = {}) {
  const dir = normalizeLocalWinPath(path.win32.dirname(audioRealPath));
  if (!dir) return null;
  const base = path.win32.basename(audioRealPath);
  const ext = path.extname(base);
  const stemLower = (ext ? base.slice(0, -ext.length) : base).toLowerCase();
  if (!stemLower) return null;

  let dirents;
  try {
    dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  let realDir = dir;
  try {
    realDir = normalizeLocalWinPath(await fs.promises.realpath(dir)) || dir;
  } catch {}
  const realDirLower = realDir.toLowerCase();

  for (const suffix of COMPANION_LRC_SUFFIXES) {
    const wantedLower = `${stemLower}${suffix}.lrc`;
    const hit = dirents.find((d) => d && !d.isDirectory() && String(d.name || '').toLowerCase() === wantedLower);
    if (!hit) continue;
    const candidate = path.win32.join(dir, hit.name);
    if (isPrivacyPath(candidate, privacyConfig)) continue;
    try {
      const rp = normalizeLocalWinPath(await fs.promises.realpath(candidate));
      if (!rp) continue;
      const rpParent = normalizeLocalWinPath(path.win32.dirname(rp)).toLowerCase();
      if (rpParent !== realDirLower) continue;
      const st = await fs.promises.stat(rp);
      if (st.isFile() && st.size > 0 && st.size <= 4 * 1024 * 1024) {
        return { realPath: rp, fileName: hit.name };
      }
    } catch {}
  }
  return null;
}

function findCompanionLrcSync(audioAbsPath, privacyConfig = {}) {
  const dir = path.dirname(audioAbsPath);
  const base = path.basename(audioAbsPath);
  const ext = path.extname(base);
  const stemLower = (ext ? base.slice(0, -ext.length) : base).toLowerCase();
  if (!stemLower) return null;

  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const suffix of COMPANION_LRC_SUFFIXES) {
    const wantedLower = `${stemLower}${suffix}.lrc`;
    const hit = dirents.find((d) => d && !d.isDirectory() && String(d.name || '').toLowerCase() === wantedLower);
    if (!hit) continue;
    const candidate = path.join(dir, hit.name);
    if (isPrivacyPath(candidate, privacyConfig)) continue;
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0 && st.size <= 4 * 1024 * 1024) {
        return { absPath: candidate, fileName: hit.name, mtimeMs: Math.round(st.mtimeMs || 0), sizeBytes: st.size };
      }
    } catch {}
  }
  return null;
}

const coverExtractInFlight = new Map();

export async function resolveMusicCoverCacheFile({ portalRoot, track, realAudioPath }) {
  if (!portalRoot || !track || !track.hasCover) return null;
  const coverDir = path.join(portalRoot, 'data', 'music-covers');
  const safeHash = /^[a-f0-9]{12,40}$/i.test(track.coverHash || '') ? track.coverHash.toLowerCase() : '';
  const safeExt = /^\.(jpg|jpeg|png|webp|gif)$/i.test(track.coverExt || '') ? track.coverExt.toLowerCase() : '.jpg';

  if (safeHash) {
    for (const candidateExt of [safeExt, '.jpg', '.png', '.webp', '.gif']) {
      const p = path.join(coverDir, `${safeHash}${candidateExt}`);
      if (fs.existsSync(p)) {
        const mime = candidateExt === '.png'
          ? 'image/png'
          : (candidateExt === '.webp' ? 'image/webp' : (candidateExt === '.gif' ? 'image/gif' : 'image/jpeg'));
        return { filePath: p, mime };
      }
    }
  }

  const key = safeHash || track.id;
  if (coverExtractInFlight.has(key)) return coverExtractInFlight.get(key);

  const run = (async () => {
    const extracted = extractAudioEmbeddedCover(realAudioPath, track.ext);
    if (!extracted || !extracted.buffer) return null;
    const finalHash = /^[a-f0-9]{12,40}$/i.test(extracted.hash || '') ? extracted.hash.toLowerCase() : (safeHash || track.id.replace(/[^a-z0-9_-]/gi, ''));
    const finalExt = /^\.(jpg|jpeg|png|webp|gif)$/i.test(extracted.ext || '') ? extracted.ext.toLowerCase() : '.jpg';
    const dstPath = path.join(coverDir, `${finalHash}${finalExt}`);
    await fs.promises.mkdir(coverDir, { recursive: true });
    if (!fs.existsSync(dstPath)) {
      writeFileAtomic(dstPath, extracted.buffer, null);
    }
    return { filePath: dstPath, mime: extracted.mime || 'image/jpeg' };
  })();

  coverExtractInFlight.set(key, run);
  try {
    return await run;
  } finally {
    coverExtractInFlight.delete(key);
  }
}

export async function resolveMusicLyrics({ track, realAudioPath, privacyConfig = {} }) {
  const lrc = await findCompanionLrcFile(realAudioPath, privacyConfig);
  if (lrc) {
    const buf = await fs.promises.readFile(lrc.realPath);
    const rawText = decodeTextBufferSmart(buf);
    const parsed = parseLrcLyrics(rawText);
    return {
      found: Boolean(rawText.trim()),
      source: 'lrc',
      fileName: lrc.fileName,
      rawText,
      ...parsed
    };
  }
  const embedded = extractAudioEmbeddedLyrics(realAudioPath, track?.ext || path.extname(realAudioPath));
  if (embedded && embedded.trim()) {
    const parsed = parseLrcLyrics(embedded);
    return {
      found: true,
      source: 'embedded',
      fileName: '',
      rawText: embedded,
      ...parsed
    };
  }
  return {
    found: false,
    source: 'none',
    fileName: '',
    rawText: '',
    lines: [],
    plain: '',
    hasTimestamps: false,
    isBilingual: false
  };
}

// ============================================================================
// 音乐目录扫描与专辑/歌手/索引聚合
// ============================================================================

function getMusicSourcesFromConfig(config) {
  const cat = (config?.categories || []).find((c) => c && c.id === 'music');
  if (!cat || !Array.isArray(cat.sources)) return [];
  return cat.sources.map((src) => ({
    ...src,
    diskUid: src.diskUid || (config.drives || []).find((d) => d.id === src.drive)?.diskUid || `disk-${String(src.drive || 'f').toLowerCase()}`
  }));
}

function resolveMusicSourceRoot(src, config, mounts) {
  const effectiveMounts = buildFallbackMountMap(config, mounts);
  const diskUid = String(src.diskUid || `disk-${String(src.drive || 'f').toLowerCase()}`).trim();
  const rawRoot = effectiveMounts.get(diskUid) || (src.drive ? `${src.drive}:\\` : '');
  if (!rawRoot) return null;
  const rel = String(src.path || '').replace(/^[/\\]+|[/\\]+$/g, '');
  const absRoot = normalizeLocalWinPath(path.win32.join(rawRoot, rel));
  if (!absRoot) return null;
  return {
    diskUid,
    drive: rawRoot.slice(0, 1).toUpperCase(),
    relBase: rel.replace(/\\/g, '/'),
    absRoot
  };
}

function splitArtistNames(artistStr) {
  const s = String(artistStr || '').trim();
  if (!s) return [];
  // 常见歌手连接分隔符（谨慎避免拆开如 "G.E.M. 邓紫棋" 或 "Earth, Wind & Fire" 常见整体，按 /、；、,、& 适当归并）
  return s
    .split(/\s*[\/、;；]\s*|\s+feat\.?\s+|\s+ft\.?\s+/i)
    .map((x) => x.trim())
    .filter(Boolean);
}

export async function scanMusicIndex({
  config,
  portalRoot,
  mounts = null,
  previousIndex = null,
  writeToDisk = true
} = {}) {
  const startedAt = Date.now();
  const privacyConfig = config?.privacy || {};
  const mountMap = mounts instanceof Map ? mounts : buildFallbackMountMap(config, mounts);
  const sources = getMusicSourcesFromConfig(config);

  let prevData = previousIndex;
  if (!prevData && portalRoot) {
    const prevPath = path.join(portalRoot, 'data', 'music-index.json');
    if (fs.existsSync(prevPath)) {
      try {
        prevData = JSON.parse(fs.readFileSync(prevPath, 'utf8'));
      } catch {
        prevData = null;
      }
    }
  }

  const prevByKey = new Map();
  if (prevData && prevData.schemaVersion === MUSIC_INDEX_SCHEMA && Array.isArray(prevData.tracks)) {
    for (const tr of prevData.tracks) {
      if (tr && tr.diskUid && tr.relPath) {
        prevByKey.set(`${tr.diskUid}|${normalizeRelPathKey(tr.relPath)}`, tr);
      }
    }
  }

  const tracks = [];
  const albumExtrasById = new Map();
  const onlineDiskUids = new Set();
  const offlineDiskUids = new Set();

  if (prevData && Array.isArray(prevData.albums)) {
    for (const pa of prevData.albums) {
      if (pa && pa.id && pa.extras && pa.diskUid) {
        albumExtrasById.set(pa.id, { diskUid: pa.diskUid, extras: pa.extras });
      }
    }
  }

  for (const src of sources) {
    const resolved = resolveMusicSourceRoot(src, config, mountMap);
    if (!resolved || !fs.existsSync(resolved.absRoot)) {
      offlineDiskUids.add(String(src.diskUid));
      continue;
    }
    onlineDiskUids.add(resolved.diskUid);

    const walk = (absDir, relSegments) => {
      if (isPrivacyPath(absDir, privacyConfig)) return;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => winNaturalCompare(a.name, b.name));

      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const childAbs = path.win32.join(absDir, ent.name);
        if (isPrivacyPath(childAbs, privacyConfig)) continue;

        if (ent.isDirectory()) {
          // 实体专辑 _附带资料 目录不作为曲目递归扫描，避免混入非正篇文件
          if (ent.name === MUSIC_EXTRA_DIR_NAME) {
            if (relSegments.length >= 2) {
              const folderAlbumRel = [resolved.relBase, ...relSegments].filter(Boolean).join('/');
              const albumId = makeMusicAlbumId(resolved.diskUid, `dir::${folderAlbumRel.toLowerCase()}`);
              const extras = scanAlbumExtrasSync(absDir, folderAlbumRel, privacyConfig);
              if (extras) {
                albumExtrasById.set(albumId, { diskUid: resolved.diskUid, extras });
              } else {
                albumExtrasById.delete(albumId);
              }
            }
            continue;
          }
          walk(childAbs, [...relSegments, ent.name]);
          continue;
        }
        if (!ent.isFile()) continue;

        const ext = path.extname(ent.name).toLowerCase();
        if (!MUSIC_AUDIO_EXTS.has(ext)) continue;

        let st;
        try {
          st = fs.statSync(childAbs);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size <= 0) continue;

        const mtimeMs = Math.round(st.mtimeMs || 0);
        const relPath = [resolved.relBase, ...relSegments, ent.name].filter(Boolean).join('/');
        const cacheKey = `${resolved.diskUid}|${normalizeRelPathKey(relPath)}`;
        const prev = prevByKey.get(cacheKey);

        const language = stripOrderPrefix(relSegments[0] || '') || '未分类';
        const folderAlbumName = relSegments.length >= 2 ? relSegments[relSegments.length - 1] : '';
        const folderAlbumRel = relSegments.length >= 2 ? [resolved.relBase, ...relSegments].filter(Boolean).join('/') : '';

        const lrcInfo = findCompanionLrcSync(childAbs, privacyConfig);

        let meta;
        if (
          prev &&
          prev.sizeBytes === st.size &&
          prev.mtimeMs === mtimeMs &&
          Boolean(prev.hasLrc) === Boolean(lrcInfo) &&
          (!lrcInfo || (prev.lrcMtimeMs === lrcInfo.mtimeMs && prev.lrcSizeBytes === lrcInfo.sizeBytes))
        ) {
          meta = {
            title: prev.title,
            artist: prev.artist,
            albumArtist: prev.albumArtist || '',
            album: prev.album,
            year: prev.year || '',
            genre: prev.genre || '',
            trackNumber: prev.trackNumber || 0,
            discNumber: prev.discNumber || 0,
            codec: prev.codec || ext.replace(/^\./, ''),
            sampleRate: prev.sampleRate || 0,
            bitDepth: prev.bitDepth || 0,
            channels: prev.channels || 2,
            bitRateKbps: prev.bitRateKbps || 0,
            durationSec: prev.durationSec || 0,
            isHiRes: Boolean(prev.isHiRes),
            hasCover: Boolean(prev.hasCover),
            coverHash: prev.coverHash || '',
            coverMime: prev.coverMime || '',
            coverExt: prev.coverExt || '',
            lyricsType: prev.lyricsType || 'none',
            lyricsSource: prev.lyricsSource || 'none'
          };
        } else {
          const parsed = parseAudioMetadataSync(childAbs, ext, st.size, { includeLyricsText: false });
          let lyricsType = parsed.embeddedLyricsType || 'none';
          let lyricsSource = lyricsType !== 'none' ? 'embedded' : 'none';
          if (lrcInfo) {
            try {
              const lrcBuf = fs.readFileSync(lrcInfo.absPath);
              const lrcType = classifyLyricsTypeFromRaw(decodeTextBufferSmart(lrcBuf));
              if (lrcType !== 'none') {
                lyricsType = lrcType;
                lyricsSource = 'lrc';
              }
            } catch {}
          }
          meta = {
            title: parsed.title,
            artist: parsed.artist,
            albumArtist: parsed.albumArtist,
            album: parsed.album || stripLeadingNumber(folderAlbumName) || '未归类单曲',
            year: parsed.year,
            genre: parsed.genre,
            trackNumber: parsed.trackNumber,
            discNumber: parsed.discNumber,
            codec: parsed.codec,
            sampleRate: parsed.sampleRate,
            bitDepth: parsed.bitDepth,
            channels: parsed.channels,
            bitRateKbps: parsed.bitRateKbps,
            durationSec: parsed.durationSec,
            isHiRes: parsed.isHiRes,
            hasCover: parsed.hasCover,
            coverHash: parsed.coverHash,
            coverMime: parsed.coverMime,
            coverExt: parsed.coverExt,
            lyricsType,
            lyricsSource
          };
        }

        const albumDisplay = meta.album || stripLeadingNumber(folderAlbumName) || '未归类单曲';
        const albumGroupKey = folderAlbumRel
          ? `dir::${folderAlbumRel.toLowerCase()}`
          : `meta::${albumDisplay.toLowerCase()}::${(meta.albumArtist || meta.artist || '').toLowerCase()}`;
        const albumId = makeMusicAlbumId(resolved.diskUid, albumGroupKey);
        const trackId = makeMusicTrackId(resolved.diskUid, relPath);

        tracks.push({
          id: trackId,
          workKey: buildMusicTrackWorkKey(relPath),
          diskUid: resolved.diskUid,
          drive: resolved.drive,
          relPath,
          name: ent.name,
          ext,
          sizeBytes: st.size,
          mtimeMs,
          language,
          folderAlbum: Boolean(folderAlbumRel),
          folderAlbumName,
          albumId,
          album: albumDisplay,
          title: meta.title,
          artist: meta.artist,
          albumArtist: meta.albumArtist || '',
          year: meta.year || '',
          genre: meta.genre || '',
          trackNumber: meta.trackNumber || 0,
          discNumber: meta.discNumber || 0,
          codec: meta.codec,
          sampleRate: meta.sampleRate,
          bitDepth: meta.bitDepth,
          channels: meta.channels,
          bitRateKbps: meta.bitRateKbps,
          durationSec: meta.durationSec,
          isHiRes: Boolean(meta.isHiRes),
          specLabel: formatAudioSpecLabel({
            ext,
            codec: meta.codec,
            sampleRate: meta.sampleRate,
            bitDepth: meta.bitDepth,
            bitRateKbps: meta.bitRateKbps
          }),
          hasCover: Boolean(meta.hasCover),
          coverHash: meta.coverHash || '',
          coverMime: meta.coverMime || '',
          coverExt: meta.coverExt || '',
          hasLrc: Boolean(lrcInfo),
          lrcMtimeMs: lrcInfo ? lrcInfo.mtimeMs : 0,
          lrcSizeBytes: lrcInfo ? lrcInfo.sizeBytes : 0,
          lyricsType: meta.lyricsType,
          lyricsSource: meta.lyricsSource,
          browserPlayable: MUSIC_BROWSER_PLAYABLE_EXTS.has(ext),
          offline: false
        });
      }
    };

    walk(resolved.absRoot, []);
  }

  // 离线盘保留历史缓存快照
  if (offlineDiskUids.size > 0 && prevData && Array.isArray(prevData.tracks)) {
    for (const prevTr of prevData.tracks) {
      if (!prevTr || !offlineDiskUids.has(prevTr.diskUid) || onlineDiskUids.has(prevTr.diskUid)) continue;
      tracks.push({ ...prevTr, offline: true });
    }
  }

  // 聚合专辑与歌手
  const albumMap = new Map();
  const artistMap = new Map();
  const langMap = new Map();
  const genreCounts = new Map();
  const yearSet = new Set();

  let flacCount = 0;
  let mp3Count = 0;
  let oggCount = 0;
  let otherCount = 0;
  let hiResCount = 0;
  let bilingualCount = 0;
  let syncedLyricsCount = 0;
  let withCoverCount = 0;
  let totalSizeBytes = 0;
  let totalDurationSec = 0;

  for (const tr of tracks) {
    totalSizeBytes += tr.sizeBytes || 0;
    totalDurationSec += tr.durationSec || 0;
    if (tr.ext === '.flac') flacCount++;
    else if (tr.ext === '.mp3') mp3Count++;
    else if (tr.ext === '.ogg') oggCount++;
    else otherCount++;
    if (tr.isHiRes) hiResCount++;
    if (tr.lyricsType === 'bilingual') bilingualCount++;
    if (tr.lyricsType === 'bilingual' || tr.lyricsType === 'synced') syncedLyricsCount++;
    if (tr.hasCover) withCoverCount++;
    if (tr.genre) genreCounts.set(tr.genre, (genreCounts.get(tr.genre) || 0) + 1);
    if (tr.year) yearSet.add(tr.year);

    if (!langMap.has(tr.language)) {
      langMap.set(tr.language, { name: tr.language, count: 0, hiResCount: 0 });
    }
    const le = langMap.get(tr.language);
    le.count++;
    if (tr.isHiRes) le.hiResCount++;

    // 专辑聚合
    let alb = albumMap.get(tr.albumId);
    if (!alb) {
      alb = {
        id: tr.albumId,
        diskUid: tr.diskUid,
        drive: tr.drive,
        title: tr.album,
        artist: tr.albumArtist || tr.artist,
        language: tr.language,
        year: tr.year || '',
        genre: tr.genre || '',
        folderAlbum: tr.folderAlbum,
        trackCount: 0,
        hiResCount: 0,
        bilingualCount: 0,
        totalDurationSec: 0,
        totalSizeBytes: 0,
        coverTrackId: '',
        coverHash: '',
        extras: (albumExtrasById.get(tr.albumId)?.diskUid === tr.diskUid ? albumExtrasById.get(tr.albumId).extras : null)
      };
      albumMap.set(tr.albumId, alb);
    }
    alb.trackCount++;
    if (tr.isHiRes) alb.hiResCount++;
    if (tr.lyricsType === 'bilingual') alb.bilingualCount++;
    alb.totalDurationSec += tr.durationSec || 0;
    alb.totalSizeBytes += tr.sizeBytes || 0;
    if (!alb.year && tr.year) alb.year = tr.year;
    if (!alb.genre && tr.genre) alb.genre = tr.genre;
    if (!alb.coverTrackId && tr.hasCover) {
      alb.coverTrackId = tr.id;
      alb.coverHash = tr.coverHash;
    }

    // 歌手聚合
    const artistNames = splitArtistNames(tr.artist);
    const primaryArtists = artistNames.length > 0 ? artistNames : [tr.artist || '未知歌手'];
    for (const aName of primaryArtists) {
      const key = aName.toLowerCase();
      let art = artistMap.get(key);
      if (!art) {
        art = {
          name: aName,
          trackCount: 0,
          hiResCount: 0,
          albumIds: new Set(),
          languages: new Set(),
          coverTrackId: ''
        };
        artistMap.set(key, art);
      }
      art.trackCount++;
      if (tr.isHiRes) art.hiResCount++;
      art.albumIds.add(tr.albumId);
      art.languages.add(tr.language);
      if (!art.coverTrackId && tr.hasCover) art.coverTrackId = tr.id;
    }
  }

  const albums = Array.from(albumMap.values()).map((a) => ({
    ...a,
    totalDurationSec: Math.round(a.totalDurationSec)
  }));
  // 专辑默认排序：多轨整专/合集优先，其次按年份降序、自然名升序
  albums.sort((a, b) => {
    const aMulti = a.folderAlbum || a.trackCount >= 3 ? 1 : 0;
    const bMulti = b.folderAlbum || b.trackCount >= 3 ? 1 : 0;
    if (aMulti !== bMulti) return bMulti - aMulti;
    if (aMulti && bMulti && a.trackCount !== b.trackCount) return b.trackCount - a.trackCount;
    return winNaturalCompare(a.title, b.title);
  });

  const artists = Array.from(artistMap.values())
    .map((a) => ({
      name: a.name,
      trackCount: a.trackCount,
      albumCount: a.albumIds.size,
      hiResCount: a.hiResCount,
      languages: Array.from(a.languages),
      coverTrackId: a.coverTrackId
    }))
    .sort((a, b) => (b.trackCount - a.trackCount) || winNaturalCompare(a.name, b.name));

  const langPriority = new Map([
    ['华语', 1], ['欧美', 2], ['日韩', 3], ['纯音乐', 4], ['AI', 5],
    ['中文', 1], ['英语', 2], ['日语', 3], ['韩语', 4]
  ]);
  const languages = Array.from(langMap.values()).sort((a, b) => {
    const pa = langPriority.get(a.name) || 99;
    const pb = langPriority.get(b.name) || 99;
    if (pa !== pb) return pa - pb;
    return (b.count - a.count) || winNaturalCompare(a.name, b.name);
  });

  const genres = Array.from(genreCounts.entries())
    .sort((a, b) => (b[1] - a[1]) || winNaturalCompare(a[0], b[0]))
    .map(([name, count]) => ({ name, count }));

  const indexData = {
    schemaVersion: MUSIC_INDEX_SCHEMA,
    generatedAtMs: Date.now(),
    scanDurationMs: Date.now() - startedAt,
    stats: {
      totalTracks: tracks.length,
      flacCount,
      mp3Count,
      oggCount,
      otherCount,
      hiResCount,
      albumCount: albums.length,
      artistCount: artists.length,
      bilingualCount,
      syncedLyricsCount,
      withCoverCount,
      totalSizeBytes,
      totalDurationSec: Math.round(totalDurationSec),
      languages,
      genres,
      years: Array.from(yearSet).sort((a, b) => Number(b) - Number(a))
    },
    albums,
    artists,
    tracks
  };

  if (writeToDisk && portalRoot) {
    const outPath = path.join(portalRoot, 'data', 'music-index.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, JSON.stringify(indexData));
  }

  return indexData;
}

export function buildMusicLookup(indexData) {
  const trackById = new Map();
  const albumById = new Map();
  const tracksByAlbumId = new Map();
  const visibleWorkKeys = new Set();

  for (const alb of (indexData?.albums || [])) {
    if (alb?.id) albumById.set(alb.id, alb);
  }
  for (const tr of (indexData?.tracks || [])) {
    if (!tr?.id) continue;
    trackById.set(tr.id, tr);
    if (tr.workKey) visibleWorkKeys.add(tr.workKey);
    if (tr.albumId) {
      let arr = tracksByAlbumId.get(tr.albumId);
      if (!arr) {
        arr = [];
        tracksByAlbumId.set(tr.albumId, arr);
      }
      arr.push(tr);
    }
  }
  for (const arr of tracksByAlbumId.values()) {
    arr.sort((a, b) => (a.discNumber - b.discNumber) || (a.trackNumber - b.trackNumber) || winNaturalCompare(a.name, b.name));
  }

  return { trackById, albumById, tracksByAlbumId, visibleWorkKeys };
}

export { resolveGalleryDiskPath };
