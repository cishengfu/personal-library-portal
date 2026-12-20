/**
 * 个人图书馆 SQLite 增量索引与双栖主从无损合并引擎（Node 24 原生 node:sqlite，零第三方依赖）
 * - 6 张核心表：meta / disks / dir_fingerprints / items / manga_intros / user_marks
 * - 严格支持：
 *   1) 在线盘增量替换与离线盘历史快照保护（拔盘绝不删除 items 与 dir_fingerprints）
 *   2) 动态 mountMap 实时路径还原（抗 USB 盘符漂移）
 *   3) 作品跨盘搬家 / 删除再拷回时 user_marks 永不级联删除，按 work_key 自动继承
 *   4) 双栖 SQLite ATTACH 事务级无损合并（user_marks 按 work_key 逐行 LWW，盘快照按 last_scan_at_ms 择新）
 *   5) 原生 node:sqlite backup() + 同目录临时文件原子 rename 回写移动主盘
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  extractDriveLetter,
  normalizeMountRoot,
  normalizeRelPath,
  normalizeRelPathKey,
  resolveDiskPath
} from './disk-id.mjs';

export const DB_SCHEMA_VERSION = '2.0.1';
export const VALID_MARK_STATUSES = new Set(['unwatched', 'watching', 'completed', 'on_hold']);

export function isEffectiveUserMark(m) {
  if (!m || typeof m !== 'object') return false;
  return Boolean(
    (m.status && m.status !== 'unwatched') ||
    m.starred ||
    m.rating != null ||
    (m.note && String(m.note).trim()) ||
    m.lastTargetRel ||
    m.lastTargetLabel ||
    m.lastPosition ||
    (m.openCount && m.openCount > 0) ||
    m.lastOpenedAtMs
  );
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS disks (
  disk_uid TEXT PRIMARY KEY,
  display_code TEXT,
  label TEXT,
  role TEXT,
  last_mount_root TEXT,
  volume_label TEXT,
  volume_serial TEXT,
  drive_format TEXT,
  total_bytes INTEGER,
  free_bytes INTEGER,
  used_bytes INTEGER,
  is_online INTEGER NOT NULL DEFAULT 0,
  last_scan_at_ms INTEGER,
  sources_json TEXT,
  updated_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS dir_fingerprints (
  disk_uid TEXT NOT NULL,
  rel_dir_path TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  child_count INTEGER NOT NULL,
  cached_size_bytes INTEGER NOT NULL,
  cached_file_count INTEGER NOT NULL,
  thumb_rel_path TEXT,
  intro_mtime_ms INTEGER,
  last_verified_ms INTEGER NOT NULL,
  PRIMARY KEY (disk_uid, rel_dir_path)
);

CREATE TABLE IF NOT EXISTS items (
  item_id TEXT PRIMARY KEY,
  work_key TEXT NOT NULL,
  disk_uid TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sub_category TEXT,
  folder_path_json TEXT NOT NULL,
  name TEXT NOT NULL,
  raw_name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  type TEXT NOT NULL,
  ext TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  thumb_rel_path TEXT,
  has_intro INTEGER NOT NULL DEFAULT 0,
  companions_json TEXT,
  meta_json TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_disk ON items(disk_uid);
CREATE INDEX IF NOT EXISTS idx_items_cat ON items(category_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_items_work ON items(work_key);

CREATE TABLE IF NOT EXISTS manga_intros (
  work_key TEXT PRIMARY KEY,
  item_id TEXT,
  intro_text TEXT NOT NULL,
  source_mtime_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_marks (
  work_key TEXT PRIMARY KEY,
  category_id TEXT,
  title_snapshot TEXT,
  status TEXT NOT NULL DEFAULT 'unwatched',
  starred INTEGER NOT NULL DEFAULT 0,
  rating INTEGER,
  note TEXT NOT NULL DEFAULT '',
  last_target_rel TEXT,
  last_target_label TEXT,
  last_position_json TEXT,
  open_count INTEGER NOT NULL DEFAULT 0,
  last_opened_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_marks_status ON user_marks(status, starred, last_opened_at_ms DESC);
`;

function safeJsonParse(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toJsonString(val, fallback = null) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'string') return val;
  return JSON.stringify(val);
}

function samePhysicalPath(p1, p2) {
  if (!p1 || !p2 || p1 === ':memory:' || p2 === ':memory:') return false;
  const r1 = path.resolve(p1);
  const r2 = path.resolve(p2);
  if (r1.toLowerCase() === r2.toLowerCase()) return true;
  try {
    if (fs.existsSync(r1) && fs.existsSync(r2)) {
      return fs.realpathSync(r1).toLowerCase() === fs.realpathSync(r2).toLowerCase();
    }
  } catch {
    // 忽略 realpath 异常，回退路径比对
  }
  return false;
}

// Both live files participate in one rollback-journal transaction. No file swaps.
const tables = ['meta','disks','items','dir_fingerprints','user_marks','manga_intros'];
function checkSchema(db, schema, emptyOK=false) {
  const present=db.prepare("SELECT name FROM "+schema+".sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r=>r.name);
  if (!present.length && emptyOK) return;
  if (present.length!==tables.length || tables.some(t=>!present.includes(t))) throw Error('库表结构未知，停止写入');
  const v=db.prepare("SELECT value FROM "+schema+".meta WHERE key='schema_version'").get()?.value;
  if (!['2.0.0',DB_SCHEMA_VERSION].includes(v)) throw Error('数据库版本不兼容 '+v);
  if (schema==='peer') {
    for(const t of tables){
      const cols=s=>db.prepare('PRAGMA '+s+'.table_info('+t+')').all().map(r=>[r.name,r.type,r.pk]);
      if(JSON.stringify(cols('main'))!==JSON.stringify(cols('peer'))) throw Error('对端字段不兼容 '+t);
    }
    if(db.prepare("SELECT 1 FROM peer.sqlite_master WHERE type='trigger'").get()) throw Error('对端有未知触发器');
  }
}
const markGroups={note:['note'],rating:['rating'],starred:['starred'],status:['status'],position:['last_target_rel','last_target_label','last_position_json','open_count','last_opened_at_ms']};
function fieldClock(row,raw){
  if(raw) return JSON.parse(raw);
  if(!row) return {};
  const ts=Number(row.updated_at_ms);
  const clock={};
  for(const [k,cols] of Object.entries(markGroups)){
    if(cols.some(c=>row[c] && row[c]!=='unwatched'))clock[k]=ts;
  }
  if(!Object.keys(clock).length) for(const k of Object.keys(markGroups))clock[k]=ts;
  return clock;
}
// 文学标注仍使用原表。旧库只有 position 时间，第一次写入或合并时据此拆分。
const bookGroups = ['progress', 'opened', 'labels', 'encoding'];
function bookParts(row) {
  const { tags, galleryTags, bookmarks, encoding, ...position } = safeJsonParse(row?.last_position_json, null) || {};
  const entries = new Map();
  for (const bm of Array.isArray(bookmarks) ? bookmarks : []) {
    if (!bm || typeof bm !== 'object') continue;
    const id = String(bm.id || `bm-${bm.chapterIndex}-${Number(bm.paraIndex || 0)}`);
    if (!entries.has(id)) entries.set(id, bm);
  }
  return {
    legacyReset: Boolean(row && !row.category_id && !row.title_snapshot && !row.last_position_json &&
      !row.last_target_rel && !row.last_target_label && !row.note && !row.starred && row.rating == null &&
      row.status === 'unwatched' && !row.open_count && !row.last_opened_at_ms),
    legacyUpdatedAt: row?.updated_at_ms || 0,
    progress: { position, rel: row?.last_target_rel ?? null, label: row?.last_target_label ?? null },
    opened: { count: row?.open_count ?? 0, at: row?.last_opened_at_ms ?? null },
    labels: { tags, galleryTags },
    encoding,
    entries
  };
}

function bookClock(clock, parts) {
  if (clock.book) return clock.book;
  const t = clock.position || 0;
  // 兼容旧版整条清空的墓碑。普通进度更新不能删除另一端独有的书签。
  const cleared = parts.legacyReset && t > 0 && ['note', 'rating', 'starred', 'status'].every(k => clock[k] === t);
  return {
    progress: t, opened: t, labels: t, encoding: t, reset: cleared ? t : 0,
    bookmarks: Array.from(parts.entries.keys(), id => [id, t || parts.legacyUpdatedAt || 1])
  };
}

function updateBookClock(clock, old, next, ts, clearAll) {
  const before = bookParts(old), after = bookParts(next);
  const times = bookClock(clock, before);
  for (const group of bookGroups) {
    if (clearAll || !isDeepStrictEqual(before[group], after[group])) times[group] = ts;
  }
  const marks = new Map(times.bookmarks);
  if (clearAll) {
    times.reset = ts;
    marks.clear();
  } else {
    for (const id of new Set([...before.entries.keys(), ...after.entries.keys()])) {
      // 消失的 ID 仍留有修改时间，后续进度写入不能把旧书签带回来。
      if (!isDeepStrictEqual(before.entries.get(id), after.entries.get(id))) marks.set(id, ts);
    }
  }
  times.bookmarks = [...marks];
  clock.book = times;
}

function mergeBookPosition(merged, x, y, ac, bc) {
  const a = bookParts(x), b = bookParts(y);
  const at = bookClock(ac, a), bt = bookClock(bc, b);
  const times = {}, result = {};
  for (const field of bookGroups) {
    times[field] = Math.max(at[field], bt[field]);
    const left = at[field] === bt[field]
      ? (JSON.stringify(a[field]) ?? '') >= (JSON.stringify(b[field]) ?? '')
      : at[field] > bt[field];
    result[field] = left ? a[field] : b[field];
  }
  times.reset = Math.max(at.reset, bt.reset);
  const ax = new Map(at.bookmarks), bx = new Map(bt.bookmarks);
  const bookmarks = [];
  times.bookmarks = [];
  for (const id of [...new Set([...ax.keys(), ...bx.keys()])].sort()) {
    const l = ax.get(id) || 0, r = bx.get(id) || 0;
    if (Math.max(l, r) <= times.reset) continue;
    times.bookmarks.push([id, Math.max(l, r)]);
    const left = a.entries.get(id), right = b.entries.get(id);
    // 同一毫秒的删除优先。双端同时编辑时采用与同步方向无关的稳定顺序。
    if (l === r && (!left || !right)) continue;
    const bm = l === r ? (JSON.stringify(left) >= JSON.stringify(right) ? left : right) : (l > r ? left : right);
    if (bm) bookmarks.push(bm);
  }
  bookmarks.sort((u, v) => (v.createdAtMs || 0) - (u.createdAtMs || 0));
  const pos = { ...result.progress.position, ...result.labels, encoding: result.encoding };
  if (bookmarks.length) pos.bookmarks = bookmarks;
  merged.last_position_json = Object.values(pos).some(value => value !== undefined) ? JSON.stringify(pos) : null;
  merged.last_target_rel = result.progress.rel;
  merged.last_target_label = result.progress.label;
  merged.open_count = result.opened.count;
  merged.last_opened_at_ms = result.opened.at;
  return times;
}

function syncMarks(db,writeBack,stats) {
  const rows=s=>new Map(db.prepare("SELECT * FROM "+s+".user_marks").all().map(r=>[r.work_key,r]));
  const a=rows('main'),b=rows('peer');
  const getClock=s=>db.prepare("SELECT value FROM "+s+".meta WHERE key=?");
  const ga=getClock('main'),gb=getClock('peer');
  const save=(s,row,clock,old,oldClock)=>{
    if(JSON.stringify(row)!==JSON.stringify(old)){
      const cols=Object.keys(row);
      db.prepare('INSERT OR REPLACE INTO '+s+'.user_marks ('+cols.join(',')+') VALUES ('+cols.map(()=>'?').join(',')+')').run(...cols.map(c=>row[c]));
    }
    const raw=JSON.stringify(clock);
    if(raw!==oldClock)db.prepare('INSERT OR REPLACE INTO '+s+'.meta VALUES (?,?)').run('fields:'+row.work_key,raw);
  };
  for(const key of new Set([...a.keys(),...b.keys()])){
    const x=a.get(key),y=b.get(key);
    const ax=ga.get('fields:'+key)?.value,by=gb.get('fields:'+key)?.value;
    const ac=fieldClock(x,ax),bc=fieldClock(y,by);
    const later=(x,y)=>!x?y:!y?x:y.updated_at_ms>x.updated_at_ms || (y.updated_at_ms===x.updated_at_ms && JSON.stringify(y)>JSON.stringify(x))?y:x;
    const merged={...later(x,y)},c={};
    if(x&&y && x.note!==y.note && x.note && y.note){
      for(const row of [x,y]){
        const id=crypto.createHash('sha256').update(JSON.stringify([key,row.note])).digest('hex');
        db.prepare("INSERT OR IGNORE INTO main.meta VALUES(?,?)").run('note-history:'+id,JSON.stringify({key,note:row.note,at:row.updated_at_ms}));
      }
    }
    for(const [field,cols] of Object.entries(markGroups)){
      const left=ac[field]||0,right=bc[field]||0;
      const best=!x?y:!y?x:right>left?y:left>right?x:later(x,y);
      for(const col of cols)merged[col]=best[col];
      if(left||right)c[field]=Math.max(left,right);
    }
    if (key.startsWith('book::')) {
      if (x && y) c.book = mergeBookPosition(merged, x, y, ac, bc);
      else if (ac.book || bc.book) c.book = ac.book || bc.book;
    }
    if(y && (!x || y.updated_at_ms>x.updated_at_ms))stats[x?'userMarksUpdated':'userMarksInserted']++;
    save('main',merged,c,x,ax);
    if(writeBack)save('peer',merged,c,y,by);
  }
  db.exec("INSERT OR IGNORE INTO main.meta SELECT * FROM peer.meta WHERE key GLOB 'note-history:*'");
  if(writeBack)db.exec("INSERT OR IGNORE INTO peer.meta SELECT * FROM main.meta WHERE key GLOB 'note-history:*'");
}

function normalizeMarkStatus(status, fallback = 'unwatched') {
  const s = String(status || '').trim().toLowerCase();
  return VALID_MARK_STATUSES.has(s) ? s : fallback;
}

function normalizeRating(rating) {
  if (rating === undefined || rating === null || rating === '') return null;
  const n = Number(rating);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.round(n);
  if (clamped < 1 || clamped > 5) return null;
  return clamped;
}

function mapDiskRow(row) {
  if (!row) return null;
  return {
    diskUid: row.disk_uid,
    displayCode: row.display_code || '',
    label: row.label || '',
    role: row.role || 'media-overflow',
    lastMountRoot: row.last_mount_root || '',
    volumeLabel: row.volume_label || '',
    volumeSerial: row.volume_serial || '',
    driveFormat: row.drive_format || '',
    totalBytes: Number(row.total_bytes || 0),
    freeBytes: Number(row.free_bytes || 0),
    usedBytes: Number(row.used_bytes || 0),
    isOnline: Boolean(row.is_online),
    lastScanAtMs: row.last_scan_at_ms == null ? null : Number(row.last_scan_at_ms),
    sources: safeJsonParse(row.sources_json, null),
    updatedAtMs: row.updated_at_ms == null ? null : Number(row.updated_at_ms)
  };
}

function mapFingerprintRow(row) {
  if (!row) return null;
  return {
    diskUid: row.disk_uid,
    relDirPath: row.rel_dir_path,
    mtimeMs: Number(row.mtime_ms || 0),
    childCount: Number(row.child_count || 0),
    cachedSizeBytes: Number(row.cached_size_bytes || 0),
    cachedFileCount: Number(row.cached_file_count || 0),
    thumbRelPath: row.thumb_rel_path || null,
    introMtimeMs: row.intro_mtime_ms == null ? null : Number(row.intro_mtime_ms),
    lastVerifiedMs: Number(row.last_verified_ms || 0)
  };
}

function mapUserMarkRow(row) {
  if (!row) return null;
  return {
    workKey: row.work_key,
    categoryId: row.category_id || '',
    titleSnapshot: row.title_snapshot || '',
    status: row.status || 'unwatched',
    starred: Boolean(row.starred),
    rating: row.rating == null ? null : Number(row.rating),
    note: row.note || '',
    lastTargetRel: row.last_target_rel || null,
    lastTargetLabel: row.last_target_label || null,
    lastPosition: safeJsonParse(row.last_position_json, null),
    openCount: Number(row.open_count || 0),
    lastOpenedAtMs: row.last_opened_at_ms == null ? null : Number(row.last_opened_at_ms),
    updatedAtMs: Number(row.updated_at_ms || 0)
  };
}

function mapItemRow(row, { mountMap = null } = {}) {
  if (!row) return null;
  const diskUid = row.disk_uid;
  const relPath = row.rel_path || '';
  const hasMountMap = mountMap != null;

  let resolvedPath = null;
  let isOnline = Boolean(row.disk_is_online);
  if (hasMountMap) {
    resolvedPath = resolveDiskPath(diskUid, relPath, mountMap);
    isOnline = Boolean(resolvedPath);
  } else if (isOnline && row.disk_last_mount_root) {
    resolvedPath = resolveDiskPath(diskUid, relPath, { [diskUid]: row.disk_last_mount_root });
  }

  let fallbackOfflinePath = '';
  if (!resolvedPath && row.disk_last_mount_root) {
    fallbackOfflinePath = resolveDiskPath(diskUid, relPath, { [diskUid]: row.disk_last_mount_root }) || '';
  }

  const currentRoot = hasMountMap
    ? (mountMap instanceof Map ? mountMap.get(diskUid) : mountMap[diskUid]) || ''
    : (isOnline ? row.disk_last_mount_root || '' : '');
  const currentDriveLetter = extractDriveLetter(currentRoot);
  const displayDrive = currentDriveLetter || row.disk_display_code || diskUid;

  const userMark = row.mark_work_key
    ? {
      workKey: row.mark_work_key,
      categoryId: row.mark_category_id || row.category_id || '',
      titleSnapshot: row.mark_title_snapshot || row.name || '',
      status: row.mark_status || 'unwatched',
      starred: Boolean(row.mark_starred),
      rating: row.mark_rating == null ? null : Number(row.mark_rating),
      note: row.mark_note || '',
      lastTargetRel: row.mark_last_target_rel || null,
      lastTargetLabel: row.mark_last_target_label || null,
      lastPosition: safeJsonParse(row.mark_last_position_json, null),
      openCount: Number(row.mark_open_count || 0),
      lastOpenedAtMs: row.mark_last_opened_at_ms == null ? null : Number(row.mark_last_opened_at_ms),
      updatedAtMs: Number(row.mark_updated_at_ms || 0)
    }
    : null;

  return {
    id: row.item_id,
    itemId: row.item_id,
    workKey: row.work_key,
    diskUid,
    drive: displayDrive,
    categoryId: row.category_id,
    subCategory: row.sub_category || '',
    folderPath: safeJsonParse(row.folder_path_json, []),
    name: row.name,
    rawName: row.raw_name,
    relPath,
    path: resolvedPath || fallbackOfflinePath,
    offlineSnapshot: !isOnline,
    type: row.type,
    ext: row.ext || '',
    sizeBytes: Number(row.size_bytes || 0),
    mtimeMs: Number(row.mtime_ms || 0),
    pinned: Boolean(row.pinned),
    sortOrder: Number(row.sort_order || 0),
    thumbRelPath: row.thumb_rel_path || null,
    hasIntro: Boolean(row.has_intro),
    companions: safeJsonParse(row.companions_json, null),
    meta: safeJsonParse(row.meta_json, {}),
    updatedAtMs: Number(row.updated_at_ms || 0),
    userMark
  };
}

export class LibraryDb {
  constructor(dbPath, { readonly = false } = {}) {
    if (!dbPath) throw new Error('dbPath is required');
    this.dbPath = dbPath;
    this.readonly = Boolean(readonly);
    this._txDepth = 0;
    this._closed = false;

    if (dbPath !== ':memory:' && !this.readonly) {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath, { readOnly: this.readonly });
    try { this._initPragmasAndSchema(); } catch(e){ this.db.close(); throw e; }
  }

  _initPragmasAndSchema() {
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA trusted_schema=OFF');
    checkSchema(this.db,'main',!this.readonly);
    if (!this.readonly) {
      if(this.dbPath!==':memory:' && this.db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode!=='delete') throw Error('数据库正忙');
      this.db.exec('PRAGMA synchronous=FULL');
      this.db.exec(SCHEMA_SQL);
      if(this.getMeta('schema_version')!==DB_SCHEMA_VERSION)this.setMeta('schema_version',DB_SCHEMA_VERSION);
    }
  }

  /**
   * 事务包装器（支持嵌套 SAVEPOINT）
   */
  transaction(fn) {
    if (this._closed) throw new Error('Database is closed');
    const isTop = this._txDepth === 0;
    const spName = `sp_lib_${this._txDepth + 1}`;
    this._txDepth += 1;
    try {
      this.db.exec(isTop ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`);
      const result = fn();
      this.db.exec(isTop ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        if (isTop) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
        }
      } catch {
        // 避免掩盖原始异常
      }
      throw err;
    } finally {
      this._txDepth -= 1;
    }
  }

  // ---------- meta 表 ----------

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key));
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(String(key), value == null ? null : String(value));
  }

  // ---------- disks 表 ----------

  upsertDisk(disk, nowMs = Date.now()) {
    const diskUid = String(disk?.diskUid || disk?.disk_uid || '').trim();
    if (!diskUid) throw new Error('disk.diskUid is required');
    const existing = this.getDisk(diskUid);
    const isOnline = disk.isOnline ?? disk.is_online ?? existing?.isOnline ?? false;
    const lastMountRoot = normalizeMountRoot(
      disk.currentRoot || disk.lastMountRoot || disk.last_mount_root || existing?.lastMountRoot || ''
    );
    const updatedAtMs = Number(disk.updatedAtMs ?? disk.updated_at_ms ?? nowMs);
    const lastScanAtMs = disk.lastScanAtMs !== undefined
      ? disk.lastScanAtMs
      : (disk.last_scan_at_ms !== undefined ? disk.last_scan_at_ms : (existing?.lastScanAtMs ?? null));

    const sourcesJson = disk.sources !== undefined
      ? toJsonString(disk.sources, null)
      : (disk.sources_json !== undefined ? disk.sources_json : toJsonString(existing?.sources, null));

    this.db.prepare(`
      INSERT INTO disks (
        disk_uid, display_code, label, role, last_mount_root,
        volume_label, volume_serial, drive_format,
        total_bytes, free_bytes, used_bytes,
        is_online, last_scan_at_ms, sources_json, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(disk_uid) DO UPDATE SET
        display_code = excluded.display_code,
        label = excluded.label,
        role = excluded.role,
        last_mount_root = excluded.last_mount_root,
        volume_label = excluded.volume_label,
        volume_serial = excluded.volume_serial,
        drive_format = excluded.drive_format,
        total_bytes = excluded.total_bytes,
        free_bytes = excluded.free_bytes,
        used_bytes = excluded.used_bytes,
        is_online = excluded.is_online,
        last_scan_at_ms = excluded.last_scan_at_ms,
        sources_json = excluded.sources_json,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      diskUid,
      String(disk.displayCode ?? disk.display_code ?? existing?.displayCode ?? ''),
      String(disk.label ?? existing?.label ?? diskUid),
      String(disk.role ?? existing?.role ?? 'media-overflow'),
      lastMountRoot,
      String(disk.volumeLabel ?? disk.volume_label ?? existing?.volumeLabel ?? ''),
      String(disk.volumeSerial ?? disk.volume_serial ?? existing?.volumeSerial ?? ''),
      String(disk.driveFormat ?? disk.drive_format ?? existing?.driveFormat ?? ''),
      Number(disk.totalBytes ?? disk.total_bytes ?? existing?.totalBytes ?? 0),
      Number(disk.freeBytes ?? disk.free_bytes ?? existing?.freeBytes ?? 0),
      Number(disk.usedBytes ?? disk.used_bytes ?? existing?.usedBytes ?? 0),
      isOnline ? 1 : 0,
      lastScanAtMs == null ? null : Number(lastScanAtMs),
      sourcesJson,
      updatedAtMs
    );

    return this.getDisk(diskUid);
  }

  getDisk(diskUid) {
    const row = this.db.prepare('SELECT * FROM disks WHERE disk_uid = ?').get(String(diskUid));
    return mapDiskRow(row);
  }

  listDisks() {
    const rows = this.db.prepare(`
      SELECT * FROM disks
      ORDER BY CASE WHEN role = 'primary' THEN 0 ELSE 1 END, is_online DESC, display_code ASC, disk_uid ASC
    `).all();
    return rows.map(mapDiskRow);
  }

  /**
   * 仅将未在 onlineDiskUids 中的已注册盘置为离线（is_online = 0），
   * 严格保留其历史 items、dir_fingerprints 与 manga_intros
   */
  markOfflineDisks(onlineDiskUids = [], nowMs = Date.now()) {
    const onlineSet = new Set(Array.from(onlineDiskUids || []).map((s) => String(s)));
    return this.transaction(() => {
      const all = this.db.prepare('SELECT disk_uid, is_online FROM disks').all();
      const stmt = this.db.prepare('UPDATE disks SET is_online = ?, updated_at_ms = ? WHERE disk_uid = ?');
      let markedOffline = 0;
      for (const row of all) {
        const shouldBeOnline = onlineSet.has(row.disk_uid);
        if (!shouldBeOnline && row.is_online !== 0) {
          stmt.run(0, nowMs, row.disk_uid);
          markedOffline++;
        } else if (shouldBeOnline && row.is_online !== 1) {
          stmt.run(1, nowMs, row.disk_uid);
        }
      }
      return { markedOffline };
    });
  }

  // ---------- dir_fingerprints 表 ----------

  getDirFingerprint(diskUid, relDirPath) {
    const norm = normalizeRelPathKey(relDirPath);
    if (norm === null) return null;
    const row = this.db
      .prepare('SELECT * FROM dir_fingerprints WHERE disk_uid = ? AND rel_dir_path = ?')
      .get(String(diskUid), norm);
    return mapFingerprintRow(row);
  }

  getDirFingerprintsByDisk(diskUid) {
    const rows = this.db
      .prepare('SELECT * FROM dir_fingerprints WHERE disk_uid = ?')
      .all(String(diskUid));
    const map = new Map();
    for (const r of rows) {
      const mapped = mapFingerprintRow(r);
      map.set(mapped.relDirPath, mapped);
    }
    return map;
  }

  upsertDirFingerprints(diskUid, fingerprints = [], nowMs = Date.now()) {
    const uid = String(diskUid || '').trim();
    if (!uid) throw new Error('diskUid is required');
    return this.transaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO dir_fingerprints (
          disk_uid, rel_dir_path, mtime_ms, child_count,
          cached_size_bytes, cached_file_count, thumb_rel_path,
          intro_mtime_ms, last_verified_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(disk_uid, rel_dir_path) DO UPDATE SET
          mtime_ms = excluded.mtime_ms,
          child_count = excluded.child_count,
          cached_size_bytes = excluded.cached_size_bytes,
          cached_file_count = excluded.cached_file_count,
          thumb_rel_path = excluded.thumb_rel_path,
          intro_mtime_ms = excluded.intro_mtime_ms,
          last_verified_ms = excluded.last_verified_ms
      `);
      let count = 0;
      for (const fp of fingerprints || []) {
        const norm = normalizeRelPathKey(fp.relDirPath ?? fp.rel_dir_path);
        if (norm === null) continue;
        stmt.run(
          uid,
          norm,
          Number(fp.mtimeMs ?? fp.mtime_ms ?? 0),
          Number(fp.childCount ?? fp.child_count ?? 0),
          Number(fp.cachedSizeBytes ?? fp.cached_size_bytes ?? 0),
          Number(fp.cachedFileCount ?? fp.cached_file_count ?? 0),
          fp.thumbRelPath ?? fp.thumb_rel_path ?? null,
          fp.introMtimeMs ?? fp.intro_mtime_ms ?? null,
          Number(fp.lastVerifiedMs ?? fp.last_verified_ms ?? nowMs)
        );
        count++;
      }
      return count;
    });
  }

  pruneDirFingerprints(diskUid, activeRelDirPaths = []) {
    const uid = String(diskUid || '').trim();
    const keepSet = new Set();
    for (const p of activeRelDirPaths || []) {
      const norm = normalizeRelPathKey(p);
      if (norm !== null) keepSet.add(norm);
    }
    return this.transaction(() => {
      const rows = this.db
        .prepare('SELECT rel_dir_path FROM dir_fingerprints WHERE disk_uid = ?')
        .all(uid);
      const del = this.db.prepare('DELETE FROM dir_fingerprints WHERE disk_uid = ? AND rel_dir_path = ?');
      let deleted = 0;
      for (const r of rows) {
        if (!keepSet.has(r.rel_dir_path)) {
          del.run(uid, r.rel_dir_path);
          deleted++;
        }
      }
      return deleted;
    });
  }

  // ---------- items 表 ----------

  /**
   * 原子替换单个在线盘的馆藏条目与指纹，绝不触碰其他离线盘数据，绝不删除 user_marks
   */
  replaceDiskItems(diskUid, items = [], {
    scanAtMs = Date.now(),
    fingerprints = null,
    activeRelDirPaths = null
  } = {}) {
    const uid = String(diskUid || '').trim();
    if (!uid) throw new Error('diskUid is required');

    return this.transaction(() => {
      this.db.prepare('DELETE FROM items WHERE disk_uid = ?').run(uid);

      const insertStmt = this.db.prepare(`
        INSERT OR REPLACE INTO items (
          item_id, work_key, disk_uid, category_id, sub_category,
          folder_path_json, name, raw_name, rel_path, type, ext,
          size_bytes, mtime_ms, pinned, sort_order,
          thumb_rel_path, has_intro, companions_json, meta_json, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let inserted = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const cleanRel = normalizeRelPath(it.relPath ?? it.rel_path ?? '');
        if (cleanRel === null) {
          throw new Error(`Invalid item relPath for item ${it.itemId || it.id}: ${it.relPath}`);
        }
        insertStmt.run(
          String(it.itemId || it.id),
          String(it.workKey || it.work_key),
          uid,
          String(it.categoryId || it.category_id),
          it.subCategory ?? it.sub_category ?? '',
          toJsonString(it.folderPath ?? it.folder_path_json ?? [], '[]'),
          String(it.name || it.rawName || ''),
          String(it.rawName || it.raw_name || it.name || ''),
          cleanRel,
          String(it.type || 'file'),
          it.ext || '',
          Number(it.sizeBytes ?? it.size_bytes ?? 0),
          Number(it.mtimeMs ?? it.mtime_ms ?? 0),
          it.pinned ? 1 : 0,
          Number(it.sortOrder ?? it.sort_order ?? i),
          it.thumbRelPath ?? it.thumb_rel_path ?? null,
          it.hasIntro ?? it.has_intro ? 1 : 0,
          toJsonString(it.companions ?? it.companions_json ?? null, null),
          toJsonString(it.meta ?? it.meta_json ?? {}, '{}'),
          Number(it.updatedAtMs ?? it.updated_at_ms ?? scanAtMs)
        );
        inserted++;
      }

      if (Array.isArray(fingerprints)) {
        this.upsertDirFingerprints(uid, fingerprints, scanAtMs);
      }
      if (Array.isArray(activeRelDirPaths)) {
        this.pruneDirFingerprints(uid, activeRelDirPaths);
      }

      this.db.prepare(`
        UPDATE disks
        SET is_online = 1, last_scan_at_ms = ?, updated_at_ms = ?
        WHERE disk_uid = ?
      `).run(scanAtMs, scanAtMs, uid);

      return { inserted };
    });
  }

  /**
   * 查询馆藏条目，自动左连接 disks（还原漂移后的真实路径与离线快照标记）与 user_marks（按 work_key 继承标注）
   */
  queryItems({
    diskUid = null,
    categoryId = null,
    workKey = null,
    includeOffline = true,
    mountMap = null
  } = {}) {
    const clauses = [];
    const params = [];

    if (diskUid) {
      clauses.push('i.disk_uid = ?');
      params.push(String(diskUid));
    }
    if (categoryId) {
      clauses.push('i.category_id = ?');
      params.push(String(categoryId));
    }
    if (workKey) {
      clauses.push('i.work_key = ?');
      params.push(String(workKey));
    }
    if (!includeOffline && !mountMap) {
      clauses.push('COALESCE(d.is_online, 0) = 1');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT
        i.*,
        d.display_code AS disk_display_code,
        d.last_mount_root AS disk_last_mount_root,
        d.is_online AS disk_is_online,
        m.work_key AS mark_work_key,
        m.category_id AS mark_category_id,
        m.title_snapshot AS mark_title_snapshot,
        m.status AS mark_status,
        m.starred AS mark_starred,
        m.rating AS mark_rating,
        m.note AS mark_note,
        m.last_target_rel AS mark_last_target_rel,
        m.last_target_label AS mark_last_target_label,
        m.last_position_json AS mark_last_position_json,
        m.open_count AS mark_open_count,
        m.last_opened_at_ms AS mark_last_opened_at_ms,
        m.updated_at_ms AS mark_updated_at_ms
      FROM items i
      LEFT JOIN disks d ON d.disk_uid = i.disk_uid
      LEFT JOIN user_marks m ON m.work_key = i.work_key
      ${whereSql}
      ORDER BY i.category_id ASC, i.sort_order ASC, i.item_id ASC
    `).all(...params);

    const mapped = rows.map((row) => mapItemRow(row, { mountMap }));
    if (!includeOffline && mountMap) {
      return mapped.filter((it) => !it.offlineSnapshot);
    }
    return mapped;
  }

  getItemById(itemId, { mountMap = null } = {}) {
    const row = this.db.prepare(`
      SELECT
        i.*,
        d.display_code AS disk_display_code,
        d.last_mount_root AS disk_last_mount_root,
        d.is_online AS disk_is_online,
        m.work_key AS mark_work_key,
        m.category_id AS mark_category_id,
        m.title_snapshot AS mark_title_snapshot,
        m.status AS mark_status,
        m.starred AS mark_starred,
        m.rating AS mark_rating,
        m.note AS mark_note,
        m.last_target_rel AS mark_last_target_rel,
        m.last_target_label AS mark_last_target_label,
        m.last_position_json AS mark_last_position_json,
        m.open_count AS mark_open_count,
        m.last_opened_at_ms AS mark_last_opened_at_ms,
        m.updated_at_ms AS mark_updated_at_ms
      FROM items i
      LEFT JOIN disks d ON d.disk_uid = i.disk_uid
      LEFT JOIN user_marks m ON m.work_key = i.work_key
      WHERE i.item_id = ?
    `).get(String(itemId));
    return mapItemRow(row, { mountMap });
  }

  countItemsByDisk() {
    const rows = this.db.prepare('SELECT disk_uid, COUNT(*) AS cnt FROM items GROUP BY disk_uid').all();
    const res = {};
    for (const r of rows) res[r.disk_uid] = Number(r.cnt || 0);
    return res;
  }

  // ---------- manga_intros 表 ----------

  upsertMangaIntro({ workKey, itemId = null, introText, sourceMtimeMs = null, updatedAtMs = Date.now() }) {
    const key = String(workKey || '').trim();
    if (!key) throw new Error('workKey is required');
    this.db.prepare(`
      INSERT INTO manga_intros (work_key, item_id, intro_text, source_mtime_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(work_key) DO UPDATE SET
        item_id = excluded.item_id,
        intro_text = excluded.intro_text,
        source_mtime_ms = excluded.source_mtime_ms,
        updated_at_ms = excluded.updated_at_ms
    `).run(key, itemId, String(introText || ''), sourceMtimeMs == null ? null : Number(sourceMtimeMs), Number(updatedAtMs));
  }

  getMangaIntro(workKey) {
    const row = this.db.prepare('SELECT * FROM manga_intros WHERE work_key = ?').get(String(workKey));
    if (!row) return null;
    return {
      workKey: row.work_key,
      itemId: row.item_id || null,
      introText: row.intro_text,
      sourceMtimeMs: row.source_mtime_ms == null ? null : Number(row.source_mtime_ms),
      updatedAtMs: Number(row.updated_at_ms || 0)
    };
  }

  getAllMangaIntros() {
    const rows = this.db.prepare('SELECT * FROM manga_intros').all();
    const out = {};
    for (const r of rows) {
      out[r.work_key] = {
        workKey: r.work_key,
        itemId: r.item_id || null,
        introText: r.intro_text,
        sourceMtimeMs: r.source_mtime_ms == null ? null : Number(r.source_mtime_ms),
        updatedAtMs: Number(r.updated_at_ms || 0)
      };
    }
    return out;
  }

  // ---------- user_marks 表（个人标注四件套 + 续播进度） ----------

  getUserMark(workKey) {
    const row = this.db.prepare('SELECT * FROM user_marks WHERE work_key = ?').get(String(workKey));
    return mapUserMarkRow(row);
  }

  listUserMarks({ status = null, starredOnly = false, limit = 0 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push('status = ?');
      params.push(normalizeMarkStatus(status));
    }
    if (starredOnly) {
      clauses.push('starred = 1');
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = limit > 0 ? `LIMIT ${Math.floor(limit)}` : '';
    const rows = this.db.prepare(`
      SELECT * FROM user_marks
      ${whereSql}
      ORDER BY COALESCE(last_opened_at_ms, updated_at_ms) DESC, work_key ASC
      ${limitSql}
    `).all(...params);
    return rows.map(mapUserMarkRow);
  }

  upsertUserMark(workKey, patch = {}) {
    if(!this._txDepth) return this.transaction(()=>this.upsertUserMark(workKey,patch));
    const key = String(workKey || '').trim();
    if (!key) throw new Error('workKey is required');
    const old = this.db.prepare('SELECT * FROM user_marks WHERE work_key=?').get(key);
    const prev = mapUserMarkRow(old);

    const nextCategory = patch.categoryId !== undefined ? String(patch.categoryId || '') : (prev?.categoryId || '');
    const nextTitle = patch.titleSnapshot !== undefined ? String(patch.titleSnapshot || '') : (prev?.titleSnapshot || '');
    const nextStatus = patch.status !== undefined
      ? normalizeMarkStatus(patch.status, prev?.status || 'unwatched')
      : (prev?.status || 'unwatched');
    const nextStarred = patch.starred !== undefined ? Boolean(patch.starred) : Boolean(prev?.starred);
    const nextRating = patch.rating !== undefined ? normalizeRating(patch.rating) : (prev?.rating ?? null);
    const nextNote = patch.note !== undefined ? String(patch.note ?? '') : (prev?.note || '');
    const nextTargetRel = patch.lastTargetRel !== undefined
      ? (patch.lastTargetRel == null ? null : normalizeRelPath(patch.lastTargetRel))
      : (prev?.lastTargetRel ?? null);
    const nextTargetLabel = patch.lastTargetLabel !== undefined
      ? (patch.lastTargetLabel == null ? null : String(patch.lastTargetLabel))
      : (prev?.lastTargetLabel ?? null);
    const nextPositionJson = patch.lastPosition !== undefined
      ? toJsonString(patch.lastPosition, null)
      : (patch.lastPositionJson !== undefined
        ? patch.lastPositionJson
        : toJsonString(prev?.lastPosition, null));
    const nextOpenCount = patch.openCount !== undefined
      ? Math.max(0, Number(patch.openCount) || 0)
      : (prev?.openCount || 0);
    const nextLastOpened = patch.lastOpenedAtMs !== undefined
      ? (patch.lastOpenedAtMs == null ? null : Number(patch.lastOpenedAtMs))
      : (prev?.lastOpenedAtMs ?? null);

    // 标量与位置字段新旧值实质 diff 门控：未变更字段绝不推进时钟，防止重发原值反覆盖对端新标注
    const isClearAll = patch.clearAll === true;
    const scalarChanged = {
      note: patch.note !== undefined && nextNote !== (prev?.note || ''),
      rating: patch.rating !== undefined && nextRating !== (prev?.rating ?? null),
      starred: patch.starred !== undefined && nextStarred !== Boolean(prev?.starred),
      status: patch.status !== undefined && nextStatus !== (prev?.status || 'unwatched')
    };
    const anyScalarChanged = scalarChanged.note || scalarChanged.rating || scalarChanged.starred || scalarChanged.status;
    const prevPosObj = prev?.lastPosition ?? null;
    const nextPosObj = safeJsonParse(nextPositionJson, null);
    const positionChanged =
      nextTargetRel !== (prev?.lastTargetRel ?? null) ||
      nextTargetLabel !== (prev?.lastTargetLabel ?? null) ||
      nextOpenCount !== (prev?.openCount || 0) ||
      nextLastOpened !== (prev?.lastOpenedAtMs ?? null) ||
      !isDeepStrictEqual(prevPosObj, nextPosObj);
    const metaChanged = nextCategory !== (prev?.categoryId || '') || nextTitle !== (prev?.titleSnapshot || '');

    if (!isClearAll && !anyScalarChanged && !positionChanged) {
      if (!old) {
        return {
          workKey: key,
          categoryId: nextCategory,
          titleSnapshot: nextTitle,
          status: 'unwatched',
          starred: false,
          rating: null,
          note: '',
          lastTargetRel: null,
          lastTargetLabel: null,
          lastPosition: null,
          openCount: 0,
          lastOpenedAtMs: null,
          updatedAtMs: 0
        };
      }
      if (!metaChanged) return prev;
      // 仅补全展示元信息（categoryId / titleSnapshot）时原地更新，绝不推进字段时钟或 updated_at_ms
      this.db.prepare('UPDATE user_marks SET category_id = ?, title_snapshot = ? WHERE work_key = ?')
        .run(nextCategory, nextTitle, key);
      return this.getUserMark(key);
    }

    const nextUpdatedAtMs = patch.updatedAtMs !== undefined
      ? Number(patch.updatedAtMs)
      : Math.max(Date.now(), (prev?.updatedAtMs || 0) + 1);

    const revisionKey='fields:'+key;
    const clock=fieldClock(old,this.getMeta(revisionKey));
    if (key.startsWith('book::') && (isClearAll || positionChanged)) {
      updateBookClock(clock, old, {
        last_position_json: nextPositionJson, last_target_rel: nextTargetRel, last_target_label: nextTargetLabel,
        open_count: nextOpenCount, last_opened_at_ms: nextLastOpened
      }, nextUpdatedAtMs, isClearAll);
    }
    for(const field of ['note','rating','starred','status']) {
      if((isClearAll || scalarChanged[field]) && !(field==='status'&&patch.autoProgress)) clock[field]=nextUpdatedAtMs;
    }
    if(isClearAll || positionChanged) clock.position=nextUpdatedAtMs;
    this.setMeta(revisionKey,JSON.stringify(clock));
    this.setMeta('pending_sync','1');
    this.db.prepare(`
      INSERT INTO user_marks (
        work_key, category_id, title_snapshot, status, starred, rating, note,
        last_target_rel, last_target_label, last_position_json,
        open_count, last_opened_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_key) DO UPDATE SET
        category_id = excluded.category_id,
        title_snapshot = excluded.title_snapshot,
        status = excluded.status,
        starred = excluded.starred,
        rating = excluded.rating,
        note = excluded.note,
        last_target_rel = excluded.last_target_rel,
        last_target_label = excluded.last_target_label,
        last_position_json = excluded.last_position_json,
        open_count = excluded.open_count,
        last_opened_at_ms = excluded.last_opened_at_ms,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      key,
      nextCategory,
      nextTitle,
      nextStatus,
      nextStarred ? 1 : 0,
      nextRating,
      nextNote,
      nextTargetRel,
      nextTargetLabel,
      nextPositionJson,
      nextOpenCount,
      nextLastOpened,
      nextUpdatedAtMs
    );

    return this.getUserMark(key);
  }

  /**
   * 记录作品/子集打开（支持父合集冒泡：原为 unwatched 时自动推进为 watching，
   * 已为 completed / on_hold 时保持原状态绝不倒退）
   */
  recordWorkOpen(workKey, {
    categoryId,
    titleSnapshot,
    targetRel = null,
    targetLabel = null,
    position = undefined,
    nowMs = Date.now(),
    advanceWatching = true
  } = {}) {
    if(!this._txDepth) return this.transaction(()=>this.recordWorkOpen(workKey,{categoryId,titleSnapshot,targetRel,targetLabel,position,nowMs,advanceWatching}));
    const prev = this.getUserMark(workKey);
    let nextStatus = prev?.status || 'unwatched';
    if (advanceWatching && nextStatus === 'unwatched') {
      nextStatus = 'watching';
    }
    const patch = {
      status: nextStatus, autoProgress:true,
      openCount: (prev?.openCount || 0) + 1,
      lastOpenedAtMs: nowMs,
      updatedAtMs: Math.max(nowMs, (prev?.updatedAtMs || 0) + 1)
    };
    if (categoryId !== undefined) patch.categoryId = categoryId;
    if (titleSnapshot !== undefined) patch.titleSnapshot = titleSnapshot;
    if (targetRel !== null) patch.lastTargetRel = targetRel;
    if (targetLabel !== null) patch.lastTargetLabel = targetLabel;
    if (position !== undefined) patch.lastPosition = position;
    return this.upsertUserMark(workKey, patch);
  }

  /**
   * 逻辑清空某作品的个人标注（保留更高 updated_at_ms 作为 LWW 墓碑，防止双端同步后旧笔记复活）
   */
  clearUserMark(workKey, nowMs = Date.now()) {
    if(!this._txDepth)return this.transaction(()=>this.clearUserMark(workKey,nowMs));
    const prev = this.getUserMark(workKey);
    const ts = Math.max(nowMs, (prev?.updatedAtMs || 0) + 1);
    return this.upsertUserMark(workKey, {
      clearAll: true,
      categoryId: '',
      titleSnapshot: '',
      status: 'unwatched',
      starred: false,
      rating: null,
      note: '',
      lastTargetRel: null,
      lastTargetLabel: null,
      lastPosition: null,
      openCount: 0,
      lastOpenedAtMs: null,
      updatedAtMs: ts
    });
  }

  /**
   * 清理个人追踪历史记录（支持「最近打开」「正在看 / 追番」或二者同时清空，支持单条或全量）：
   * - 保留收藏、评分、笔记、已完成/搁置状态，以及位置对象中独立的标签、书签和编码偏好
   * - 经由 upsertUserMark 推进 status / position 分组时钟与 updated_at_ms 墓碑，双端同步绝不复活
   */
  planTrackingHistory({ scope = 'recent', workKeys = null } = {}) {
    const cleanScope = String(scope || '').trim().toLowerCase();
    if (!['recent', 'watching', 'all'].includes(cleanScope)) {
      throw new Error(`非法历史清理范围：${scope}`);
    }
    // 书签内部的章节和段落属于用户标注。只检查顶层，避免重复清理时推进位置时钟。
    const retainedKeys = new Set(['galleryTags', 'tags', 'bookmarks', 'encoding']);

    const keyFilter = Array.isArray(workKeys)
      ? new Set(workKeys.map((k) => String(k || '').trim()).filter(Boolean))
      : null;

    const allMarks = this.listUserMarks();
    const updates = [];
    const clearRecent = cleanScope === 'recent' || cleanScope === 'all';
    const clearWatching = cleanScope === 'watching' || cleanScope === 'all';

    for (const m of allMarks) {
      if (keyFilter && !keyFilter.has(m.workKey)) continue;
      const patch = {};
      let changed = false;

      if (clearWatching && m.status === 'watching') {
        patch.status = 'unwatched';
        changed = true;
      }

      if (clearRecent) {
        const pos = m.lastPosition;
        const keys = pos && typeof pos === 'object' && !Array.isArray(pos) ? Object.keys(pos) : [];
        const hasRecentTrace = Boolean(
          m.lastOpenedAtMs != null ||
          (m.openCount || 0) > 0 ||
          m.lastTargetRel != null ||
          m.lastTargetLabel != null ||
          keys.some((k) => !retainedKeys.has(k))
        );
        if (hasRecentTrace) {
          patch.lastOpenedAtMs = null;
          patch.openCount = 0;
          patch.lastTargetRel = null;
          patch.lastTargetLabel = null;
          const retained = keys.filter((k) => retainedKeys.has(k));
          patch.lastPosition = retained.length ? Object.fromEntries(retained.map((k) => [k, pos[k]])) : null;
          changed = true;
        }
      }

      if (changed) {
        updates.push({ workKey: m.workKey, previous: m.updatedAtMs || 0, patch });
      }
    }

    const versions = updates.map(u => JSON.stringify([u.workKey, u.previous])).sort();
    const revision = crypto.createHash('sha256').update(JSON.stringify([cleanScope, !!keyFilter, versions])).digest('hex');
    return { scope: cleanScope, revision, updates };
  }

  clearTrackingHistory(options = {}) {
    if (!this._txDepth) return this.transaction(() => this.clearTrackingHistory(options));
    const { nowMs = Date.now(), expectedRevision } = options;
    const plan = this.planTrackingHistory(options);
    if (expectedRevision !== undefined && expectedRevision !== plan.revision) {
      const err = new Error('历史记录已变化，请重新预览后再清理');
      err.statusCode = 409;
      throw err;
    }
    const clearedWorkKeys = [];
    for (const { workKey, previous, patch } of plan.updates) {
      this.upsertUserMark(workKey, { ...patch, updatedAtMs: Math.max(nowMs, previous + 1) });
      clearedWorkKeys.push(workKey);
    }
    return {
      scope: plan.scope,
      affectedCount: clearedWorkKeys.length,
      clearedWorkKeys
    };
  }

  // ---------- 双栖主从无损合并与原子备份 ----------

  /**
   * 从 peer SQLite 库（例如移动主盘 <portalRoot>\data\library.db）事务级无损合并至当前主库：
   * 1) user_marks：按主键 work_key 执行逐行 LWW（比较 updated_at_ms，取较大者，缺失直接插入）
   * 2) disks / dir_fingerprints / items：按 disk_uid 比较 last_scan_at_ms，若 peer 更新则同步该盘快照
   * 3) manga_intros：按 work_key 逐行 LWW 合并
   */
  mergeFromPeerDb(peerDbPath, {writeBack=false}={}) {
    if (this._closed) throw new Error('Database is closed');
    if (this.readonly) throw new Error('Cannot merge into a readonly database');
    if (!peerDbPath || !fs.existsSync(peerDbPath)) {
      return {
        skipped: true,
        reason: 'peer-missing',
        userMarksInserted: 0,
        userMarksUpdated: 0,
        disksSynced: [],
        itemsCopied: 0,
        fingerprintsCopied: 0,
        introsMerged: 0
      };
    }
    if (samePhysicalPath(this.dbPath, peerDbPath)) {
      return {
        skipped: true,
        reason: 'same-file',
        userMarksInserted: 0,
        userMarksUpdated: 0,
        disksSynced: [],
        itemsCopied: 0,
        fingerprintsCopied: 0,
        introsMerged: 0
      };
    }
    if (this._txDepth > 0) {
      throw new Error('mergeFromPeerDb cannot be called inside an active transaction');
    }

    const absPeer = path.resolve(peerDbPath);
    let attached = false;
    try {
      this.db.prepare('ATTACH DATABASE ? AS peer').run(absPeer);
      attached = true;
      checkSchema(this.db,'peer');
      if(writeBack){
        const journal=this.db.prepare('PRAGMA peer.journal_mode=DELETE').get();
        if(journal.journal_mode!=='delete')throw Error('母本忙，无法安全合并');
        this.db.exec('PRAGMA peer.synchronous=FULL');
      }
      const peerTables = new Set(
        this.db.prepare("SELECT name FROM peer.sqlite_master WHERE type = 'table'").all().map((r) => r.name)
      );

      const stats = {
        skipped: false,
        userMarksInserted: 0,
        userMarksUpdated: 0,
        disksSynced: [],
        itemsCopied: 0,
        fingerprintsCopied: 0,
        introsMerged: 0
      };

      this.transaction(() => {
        // 1. user_marks 逐行 LWW 合并
        checkSchema(this.db,'peer');
        const ownId=this.getMeta('library_id');
        const peerId=this.db.prepare("SELECT value FROM peer.meta WHERE key='library_id'").get()?.value;
        if ((ownId||peerId) && ownId!==peerId)throw Error('库标识不符，未合并');
        syncMarks(this.db,writeBack,stats);

        // 2. disks / items / dir_fingerprints 按 disk_uid 比较 last_scan_at_ms
        if (peerTables.has('disks')) {
          const localDisks = new Map(
            this.db.prepare('SELECT * FROM main.disks').all().map((r) => [r.disk_uid, r])
          );
          const peerDisks = this.db.prepare('SELECT * FROM peer.disks').all();

          const upsertDiskStmt = this.db.prepare(`
            INSERT INTO main.disks (
              disk_uid, display_code, label, role, last_mount_root,
              volume_label, volume_serial, drive_format,
              total_bytes, free_bytes, used_bytes,
              is_online, last_scan_at_ms, sources_json, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(disk_uid) DO UPDATE SET
              display_code = excluded.display_code,
              label = excluded.label,
              role = excluded.role,
              last_mount_root = excluded.last_mount_root,
              volume_label = excluded.volume_label,
              volume_serial = excluded.volume_serial,
              drive_format = excluded.drive_format,
              total_bytes = excluded.total_bytes,
              free_bytes = excluded.free_bytes,
              used_bytes = excluded.used_bytes,
              is_online = excluded.is_online,
              last_scan_at_ms = excluded.last_scan_at_ms,
              sources_json = excluded.sources_json,
              updated_at_ms = excluded.updated_at_ms
          `);

          const delItemsStmt = this.db.prepare('DELETE FROM main.items WHERE disk_uid = ?');
          const copyItemsStmt = peerTables.has('items')
            ? this.db.prepare(`
              INSERT INTO main.items (
                item_id, work_key, disk_uid, category_id, sub_category,
                folder_path_json, name, raw_name, rel_path, type, ext,
                size_bytes, mtime_ms, pinned, sort_order,
                thumb_rel_path, has_intro, companions_json, meta_json, updated_at_ms
              )
              SELECT
                item_id, work_key, disk_uid, category_id, sub_category,
                folder_path_json, name, raw_name, rel_path, type, ext,
                size_bytes, mtime_ms, pinned, sort_order,
                thumb_rel_path, has_intro, companions_json, meta_json, updated_at_ms
              FROM peer.items
              WHERE disk_uid = ?
            `)
            : null;

          const delFpStmt = this.db.prepare('DELETE FROM main.dir_fingerprints WHERE disk_uid = ?');
          const copyFpStmt = peerTables.has('dir_fingerprints')
            ? this.db.prepare(`
              INSERT INTO main.dir_fingerprints (
                disk_uid, rel_dir_path, mtime_ms, child_count,
                cached_size_bytes, cached_file_count, thumb_rel_path,
                intro_mtime_ms, last_verified_ms
              )
              SELECT
                disk_uid, rel_dir_path, mtime_ms, child_count,
                cached_size_bytes, cached_file_count, thumb_rel_path,
                intro_mtime_ms, last_verified_ms
              FROM peer.dir_fingerprints
              WHERE disk_uid = ?
            `)
            : null;

          for (const pd of peerDisks) {
            const ld = localDisks.get(pd.disk_uid);
            const peerScanTs = pd.last_scan_at_ms == null ? -1 : Number(pd.last_scan_at_ms);
            const localScanTs = !ld || ld.last_scan_at_ms == null ? -1 : Number(ld.last_scan_at_ms);

            if (!ld || peerScanTs > localScanTs) {
            const p=this.db.prepare("SELECT value FROM peer.meta WHERE key=?").get('policy:'+pd.disk_uid);
            if(p)this.setMeta('policy:'+pd.disk_uid,p.value);
            const pc=this.db.prepare("SELECT value FROM peer.meta WHERE key=?").get('policy_canonical:'+pd.disk_uid);
            if(pc)this.setMeta('policy_canonical:'+pd.disk_uid,pc.value);
            else this.db.prepare("DELETE FROM main.meta WHERE key=?").run('policy_canonical:'+pd.disk_uid);
              const keepLocalOnline = Boolean(ld && ld.is_online);
              upsertDiskStmt.run(
                pd.disk_uid,
                keepLocalOnline ? ld.display_code : pd.display_code,
                pd.label,
                pd.role,
                keepLocalOnline ? ld.last_mount_root : pd.last_mount_root,
                pd.volume_label,
                pd.volume_serial,
                pd.drive_format,
                pd.total_bytes,
                pd.free_bytes,
                pd.used_bytes,
                keepLocalOnline ? 1 : 0,
                pd.last_scan_at_ms,
                pd.sources_json,
                pd.updated_at_ms
              );

              if (copyItemsStmt) {
                delItemsStmt.run(pd.disk_uid);
                const rItems = copyItemsStmt.run(pd.disk_uid);
                stats.itemsCopied += Number(rItems.changes || 0);
              }
              if (copyFpStmt) {
                delFpStmt.run(pd.disk_uid);
                const rFp = copyFpStmt.run(pd.disk_uid);
                stats.fingerprintsCopied += Number(rFp.changes || 0);
              }
              stats.disksSynced.push(pd.disk_uid);
            }
          }
        }

        // 3. manga_intros 按 work_key LWW 合并
        if (peerTables.has('manga_intros')) {
          const localIntros = new Map(
            this.db.prepare('SELECT work_key, updated_at_ms FROM main.manga_intros').all()
              .map((r) => [r.work_key, Number(r.updated_at_ms || 0)])
          );
          const peerIntros = this.db.prepare('SELECT * FROM peer.manga_intros').all();
          const upsertIntro = this.db.prepare(`
            INSERT INTO main.manga_intros (work_key, item_id, intro_text, source_mtime_ms, updated_at_ms)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(work_key) DO UPDATE SET
              item_id = excluded.item_id,
              intro_text = excluded.intro_text,
              source_mtime_ms = excluded.source_mtime_ms,
              updated_at_ms = excluded.updated_at_ms
          `);
          for (const pi of peerIntros) {
            const peerTs = Number(pi.updated_at_ms || 0);
            if (!localIntros.has(pi.work_key) || peerTs > localIntros.get(pi.work_key)) {
              upsertIntro.run(pi.work_key, pi.item_id, pi.intro_text, pi.source_mtime_ms, peerTs);
              stats.introsMerged++;
            }
          }
        }
        if(writeBack){
          stats.disksWrittenBack=0;
          for(const row of this.db.prepare('SELECT disk_uid,last_scan_at_ms FROM main.disks').all()){
            const peer=this.db.prepare('SELECT last_scan_at_ms FROM peer.disks WHERE disk_uid=?').get(row.disk_uid);
            if(peer && Number(peer.last_scan_at_ms??-1)>=Number(row.last_scan_at_ms??-1))continue;
            stats.disksWrittenBack++;
            for(const t of ['disks','items','dir_fingerprints']){
              this.db.prepare('DELETE FROM peer.'+t+' WHERE disk_uid=?').run(row.disk_uid);
              this.db.prepare('INSERT INTO peer.'+t+' SELECT * FROM main.'+t+' WHERE disk_uid=?').run(row.disk_uid);
            }
            const policy='policy:'+row.disk_uid;
            if(this.getMeta(policy))this.db.prepare('INSERT OR REPLACE INTO peer.meta VALUES (?,?)').run(policy,this.getMeta(policy));
            const policyCanon='policy_canonical:'+row.disk_uid;
            if(this.getMeta(policyCanon))this.db.prepare('INSERT OR REPLACE INTO peer.meta VALUES (?,?)').run(policyCanon,this.getMeta(policyCanon));
            else this.db.prepare('DELETE FROM peer.meta WHERE key=?').run(policyCanon);
          }
          this.db.exec('DELETE FROM main.manga_intros WHERE item_id IN (SELECT item_id FROM main.items WHERE has_intro=0)');
          this.db.exec('DELETE FROM peer.manga_intros WHERE item_id IN (SELECT item_id FROM main.items WHERE has_intro=0)');
          this.db.exec('INSERT OR REPLACE INTO peer.manga_intros SELECT * FROM main.manga_intros WHERE true ON CONFLICT(work_key) DO UPDATE SET item_id=excluded.item_id,intro_text=excluded.intro_text,source_mtime_ms=excluded.source_mtime_ms,updated_at_ms=excluded.updated_at_ms WHERE excluded.updated_at_ms>manga_intros.updated_at_ms');
          this.db.prepare("UPDATE peer.meta SET value=? WHERE key='schema_version' AND value<>?").run(DB_SCHEMA_VERSION,DB_SCHEMA_VERSION);
          if(this.getMeta('pending_sync')==='1')this.setMeta('pending_sync','0');
          this.db.exec("UPDATE peer.meta SET value='0' WHERE key='pending_sync' AND value='1'");
        }
      });

      return stats;
    } finally {
      if (attached) {
        try {
          this.db.exec('DETACH DATABASE peer');
        } catch {
          // 确保不掩盖合并阶段真实异常
        }
      }
    }
  }

  // backup() is reserved for a new standalone destination.
  async backupToFile(targetDbPath) {
    if (this._closed) throw new Error('Database is closed');
    if (!targetDbPath || targetDbPath === ':memory:') {
      throw new Error('Invalid targetDbPath for backupToFile');
    }
    if (samePhysicalPath(this.dbPath, targetDbPath)) {
      throw new Error('Cannot backup database onto itself');
    }

    const absTarget = path.resolve(targetDbPath);
    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    const tmpPath = `${absTarget}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;

    try {
      await backup(this.db, tmpPath);
      // 将静止备份库转为单文件 DELETE 日志模式（头字节 [1,1]，零 -wal/-shm 侧车依赖，抗移动盘热拔插与只读 ATTACH）
      const tmpDb = new DatabaseSync(tmpPath);
      try {
        tmpDb.exec('PRAGMA journal_mode = DELETE;');
      } finally {
        tmpDb.close();
      }
      fs.copyFileSync(tmpPath,absTarget,fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(tmpPath);
      return {ok:true,targetPath:absTarget,mode:'new-backup-only'};
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // 清理失败不覆盖原始错误
      }
      throw err;
    }
  }

  // Merge both directions inside the attached transaction, without replacing either live file.
  async syncBidirectional(peerDbPath, { writeBack = true } = {}) {
    if(!peerDbPath || samePhysicalPath(this.dbPath,peerDbPath))return {mergeStats:{skipped:true},backedUp:false,targetPath:peerDbPath};
    if(writeBack&&!fs.existsSync(peerDbPath)){
      const created=openLibraryDb(peerDbPath);
      try {const id=this.getMeta('library_id'); if(id)created.setMeta('library_id',id);} finally{created.close();}
    }
    const mergeStats=this.mergeFromPeerDb(peerDbPath,{writeBack});
    return {mergeStats,backedUp:writeBack&&!mergeStats.skipped,targetPath:peerDbPath};
  }

  /**
   * 短命批处理进程（如 scan.mjs）收尾时尝试将无人并发占用的库切回单文件 DELETE 模式，
   * 避免后续 readonly 连接（如 build-portal.mjs）在移动盘上残留 0 字节 -wal 与 32KB -shm 侧车；
   * 若当前有其他活跃连接持锁（如常驻 server.mjs），则静默保留 WAL 模式不影响并发。
   */
  trySwitchToSingleFileMode() {
    if (this._closed || this.readonly || this._txDepth > 0 || this.dbPath === ':memory:') {
      return false;
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const row = this.db.prepare('PRAGMA journal_mode = DELETE;').get();
      const mode = String(row?.journal_mode || '').toLowerCase();
      return mode === 'delete';
    } catch {
      return false;
    }
  }

  close() {
    if (!this._closed) {
      this._closed = true;
      this.db.close();
    }
  }

  [Symbol.dispose]() {
    this.close();
  }
}

export function openLibraryDb(dbPath, options = {}) {
  return new LibraryDb(dbPath, options);
}
