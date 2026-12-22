import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {isPrivacyPath,isSafeThumbForCleanup,isPathWithinRoot,stripOrderPrefix} from './lib-utils.mjs';
import {readDiskIdentity,normalizeRelPathKey,resolveDiskPath} from './disk-id.mjs';
import {isMatureVaultPath,isMatureVaultRelPath,normalizeMatureVaultConfig,resolveSourceDiskUid} from './vault.mjs';
import {checkPortalTemplateFile} from './build-portal.mjs';
export {resolveSourceDiskUid};

export const hash = v=>crypto.createHash('sha256').update(v).digest('hex');
export const legacyPolicyKey = cfg=>hash(JSON.stringify([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga]));
export function canonicalJson(value){
  if(value===null||typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(v=>v===undefined?'null':canonicalJson(v)).join(',')+']';
  const keys=Object.keys(value).filter(k=>value[k]!==undefined).sort();
  return '{'+keys.map(k=>JSON.stringify(k)+':'+canonicalJson(value[k])).join(',')+'}';
}
export const canonicalPolicyKey = cfg=>cfg.matureVault!==undefined
  ? hash(canonicalJson([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga,cfg.matureVault]))
  : hash(canonicalJson([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga]));
export const policyKey = canonicalPolicyKey;
/**
 * 构建工作台挂载映射表（大小写不敏感匹配 drive -> diskUid）。
 * - 只有未配对且未传入 mounts（mounts == null）的试用模式允许回落配置盘符；
 * - 传入空 Map / 空对象代表已确认无盘在线，绝不回落。
 */
export function buildWorkbenchFallbackMountMap(config = {}, mounts = null) {
  const map = new Map();
  if (mounts == null && !config?.libraryId) {
    for (const d of config?.drives || []) {
      if (d?.diskUid && d.root) map.set(d.diskUid, d.root);
    }
    for (const category of config?.categories || []) {
      for (const src of category?.sources || []) {
        const driveCode = String(src?.drive || '').trim();
        if (!driveCode || !/^[a-z]$/i.test(driveCode)) continue;
        const uid = resolveSourceDiskUid(src, config);
        if (!map.has(uid)) map.set(uid, `${driveCode.toUpperCase()}:\\`);
      }
    }
  }
  if (mounts instanceof Map) {
    for (const [k, v] of mounts.entries()) {
      if (k && v) map.set(k, v);
    }
  } else if (mounts && typeof mounts === 'object') {
    for (const [k, v] of Object.entries(mounts)) {
      if (k && v) map.set(k, v);
    }
  }
  return map;
}

/**
 * 共享大小写不敏感工作台源根解析 helper（四工作台统一复用，带 resolveDiskPath 越界校验）。
 * 返回 null 表示来源盘当前离线或相对路径越界。
 */
export function resolveWorkbenchSourceRoot(src, config = {}, mounts = null) {
  if (!src || typeof src !== 'object') return null;
  const effectiveMounts = mounts instanceof Map ? mounts : buildWorkbenchFallbackMountMap(config, mounts);
  const diskUid = resolveSourceDiskUid(src, config);
  const rawRoot = effectiveMounts.get(diskUid);
  if (!rawRoot) return null;
  const rel = String(src.path || '').replace(/^[/\\]+|[/\\]+$/g, '');
  const absRoot = resolveDiskPath(diskUid, rel, effectiveMounts);
  if (!absRoot) return null;
  return {
    diskUid,
    drive: rawRoot.slice(0, 1).toUpperCase(),
    diskRoot: rawRoot,
    relBase: rel.replace(/\\/g, '/'),
    absRoot
  };
}

/**
 * 动态壁纸 2K 实景预览缓存白名单校验：
 * 仅允许匹配 `0.个人图书馆门户/data/we-scene-previews/we_*.mp4`（大小写与正反斜杠兼容），
 * 严禁 `..`、盘符/UNC 绝对路径、控制字符与多余目录层级，绝不送入 workbenchPathFilter。
 */
export function isSafeWeScenePreviewRelPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const trimmed = relPath.trim();
  if (!trimmed || /[\0\r\n:]/.test(trimmed)) return false;
  if (/^[/\\]/.test(trimmed)) return false;
  const segs = trimmed.split(/[\\/]/);
  if (segs.length !== 4) return false;
  if (segs.some((s) => !s || s === '.' || s === '..')) return false;
  if (segs[0] !== '0.个人图书馆门户') return false;
  if (segs[1].toLowerCase() !== 'data') return false;
  if (segs[2].toLowerCase() !== 'we-scene-previews') return false;
  return /^we_[a-z0-9_-]+\.mp4$/i.test(segs[3]);
}

// 同一块盘上可以有多个工作台来源。按磁盘 UID 和规范化的相对目录归属，
// 不用盘符作键，也不把断盘、目录读取失败等同于成功读到空目录。
function workbenchRoot(src, cfg) {
  const diskUid = resolveSourceDiskUid(src, cfg);
  const root = normalizeRelPathKey(src.path || '');
  if (root === null || typeof diskUid !== 'string' || !diskUid.trim()) throw Error('工作台来源配置无效');
  return { diskUid, root };
}

function workbenchPolicy(config, key) {
  const category = key === 'books' ? 'literature' : (key === 'videos' ? 'video' : key);
  return hash(canonicalJson([key, config.libraryId, config.privacy, config.matureVault,
    config.categories?.find(c => c.id === category), config[category]]));
}

// 相对路径只在所登记的磁盘内比较。目录名规则与私密区共用顺序前缀的处理。
// 这里没有文件系统访问，断盘时也可用同一判定过滤旧条目。
export function workbenchPathFilter(config = {}) {
  const vault = normalizeMatureVaultConfig(config);
  return (diskUid, value) => {
    const rel = normalizeRelPathKey(value);
    if (rel === null || isPrivacyPath('C:\\' + rel, config.privacy)) return true;
    if (!vault.enabled) return false;
    return isMatureVaultRelPath(diskUid, rel, config);
  };
}

function workbenchScope(config,key) {
  const category = key === 'books' ? 'literature' : (key === 'videos' ? 'video' : key);
  const cat = config.categories?.find(c => c.id === category);
  return hash(canonicalJson([key,config.libraryId,cat,config[category],
    cat?.sources?.map(s => workbenchRoot(s,config))]));
}

export function currentWorkbenchIndex(key,index,config) {
  const record = index?.scanCoverage;
  return record?.version === 2 && record.scope === workbenchScope(config,key) &&
    record.policy === workbenchPolicy(config,key);
}

function locateWorkbenchSource(sources, row) {
  if (!row || typeof row.relPath !== 'string' || !row.diskUid) return null;
  const rel = normalizeRelPathKey(row.relPath);
  if (!rel) return null;
  let best = null;
  for (const s of sources) {
    if (s.diskUid !== row.diskUid || (s.root && rel !== s.root && !rel.startsWith(s.root + '\\'))) continue;
    if (!best || s.root.length > best.root.length) best = s;
  }
  return best;
}

function countWorkbenchRows(key, index, sources, blocked) {
  const groups = { photos: [index.items], music: [index.tracks], books: [index.books, index.fonts || []],
    videos: [index.works],
    gallery: [index.assets, index.artistCollections || [], index.wallpaperEngine ? [index.wallpaperEngine] : []] };
  if (!groups[key]) return false;
  for (const rows of groups[key]) {
    if (!Array.isArray(rows)) return false;
    for (const row of rows) {
      const owner = locateWorkbenchSource(sources, row);
      if (blocked && (row?.isMatureVault || (key === 'books' && row?.isMature) || blocked(row?.diskUid,row?.relPath))) return false;
      if (blocked && key === 'music' && row?.lrcRelPath && blocked(row?.diskUid, row.lrcRelPath)) return false;
      if (blocked && key === 'videos') {
        const auxPaths = [row?.primaryVideoRelPath, row?.nfoRelPath, row?.localPosterRelPath, row?.localFanartRelPath];
        if (auxPaths.some(p => p && blocked(row?.diskUid, p))) return false;
      }
      if (!owner || Boolean(row.offline) !== (owner.state === 'offline' || owner.state === 'failed')) return false;
      owner.count++;
    }
  }
  if (blocked && key === 'gallery' && index.wallpaperEngine) {
    const we = index.wallpaperEngine;
    if (we.indexHtmlRelPath && blocked(we.diskUid, we.indexHtmlRelPath)) return false;
    if (!Array.isArray(we.items)) return false;
    for (const item of we.items) {
      if (!item?.folderRelPath || (item.diskUid && item.diskUid !== we.diskUid)) return false;
      const paths = [item.folderRelPath,item.projectRelPath,item.previewRelPath,item.webEntryRelPath,
        item.videoRelPath,item.indexHtmlRelPath];
      if (paths.some(p => p && blocked(we.diskUid,p))) return false;
      if (item.scenePreviewRelPath && !isSafeWeScenePreviewRelPath(item.scenePreviewRelPath)) return false;
    }
  }
  if (blocked && key === 'photos') {
    for (const album of index.albums || []) {
      if (album?.relPath && blocked(album.diskUid, album.relPath)) return false;
    }
    for (const vol of index.volumes || []) {
      if (vol?.relPath && blocked(vol.diskUid, vol.relPath)) return false;
    }
  }
  if (blocked && key === 'music') {
    for (const album of index.albums || []) {
      if (album?.relPath && blocked(album.diskUid, album.relPath)) return false;
      const extra = album.extras;
      if (!extra) continue;
      const paths = [extra.extraRelDir,extra.bkRelDir,extra.bkFirstRelPath,extra.ripLogRelDir,
        extra.readmeRelPath,...(extra.dvdItems || []).map(i => i.relPath)];
      if (paths.some(p => p && blocked(album.diskUid,p))) return false;
    }
  }
  return true;
}

export function readWorkbenchSnapshot(portalRoot, key, schema, field, previous) {
  if (previous || !portalRoot) return previous || null;
  const file = path.join(portalRoot, 'data', key + '-index.json');
  let raw;
  try { raw = fs.readFileSync(file); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(raw));
  if (data?.schemaVersion !== schema || !Array.isArray(data[field])) {
    throw Error('工作台索引版本或结构不兼容，已保留原件。');
  }
  return data;
}

/**
 * 容错读取工作台历史快照：
 * - 文件不存在返回 { data: null, error: null }；
 * - 损坏 JSON 或 schema 不兼容返回 { data: null, error }，由调用方在全盘在线时忽略自愈、仅在 scan.partial 时抛出保护原件。
 */
export function tryReadWorkbenchSnapshot(portalRoot, key, schema, field, previous) {
  try {
    return {
      data: readWorkbenchSnapshot(portalRoot, key, schema, field, previous),
      error: null
    };
  } catch (error) {
    return { data: null, error };
  }
}

export function trackWorkbenchSources(config, key, inputs) {
  const cfg = config || {};
  const denied = workbenchPathFilter(cfg);
  const byInput = inputs.map(src => ({...workbenchRoot(src, cfg), state:'offline', count:0}));
  const sources = byInput.filter(s => !denied(s.diskUid,s.root));
  const policy = workbenchPolicy(cfg, key);
  const scope = workbenchScope(cfg,key);
  let current, absoluteRoot;
  const backupNeeded = s => s?.state === 'offline' || s?.state === 'failed';
  return {
    start(src, root) {
      current = byInput[inputs.indexOf(src)];
      if (!root || !sources.includes(current)) return false;
      absoluteRoot = root;
      try {
        current.state = fs.statSync(root).isDirectory() ? 'complete' : 'failed';
      } catch { current.state = 'failed'; }
      return current.state === 'complete';
    },
    blocked(file) {
      const rel = path.win32.relative(absoluteRoot,file);
      return denied(current.diskUid,[current.root,rel].filter(Boolean).join('/'));
    },
    trusted(index) {
      const r = index?.scanCoverage;
      return r?.version === 2 && r.scope === scope && r.policy === policy;
    },
    fail() { current.state = 'failed'; },
    verifyConfig(latest) {
      if (workbenchPolicy(latest,key) !== policy || workbenchScope(latest,key) !== scope) {
        throw Object.assign(new Error('扫描期间目录规则已变化，已取消发布，请重新刷新。'), { statusCode:409 });
      }
    },
    get failed() { return current.state === 'failed'; },
    get partial() { return sources.some(backupNeeded); },
    retain(row) {
      return backupNeeded(locateWorkbenchSource(sources,row)) && !denied(row.diskUid,row.relPath) &&
        !row.isMatureVault && !(key === 'books' && row.isMature);
    },
    checkPrevious(prev) {
      const record = prev?.scanCoverage;
      if (record && (record.version === 2 ? record.scope !== scope : record.policy !== policy)) {
        throw Error('工作台规则已变化，未合并旧的离线目录。请连接对应磁盘后刷新。');
      }
      // 旧记录只验证归属与计数。逐条重新判定可见性后，才允许进入新索引。
      if (prev && !['legacy','complete','partial'].includes(checkWorkbenchCoverage(key,prev,null))) {
        throw Error('工作台旧索引的来源或数量不一致，已保留原件。请连接对应磁盘后重新扫描。');
      }
    },
    finish(index) {
      if (!countWorkbenchRows(key, index, sources, denied)) throw Error('工作台条目来源与本次扫描不一致，保留原索引。');
      for (const s of sources) if (s.state === 'complete' && !s.count) s.state = 'empty';
      index.scanCoverage = { version:2, scope, policy, sources };
    }
  };
}

// 同步不能只相信时间戳。重算每个来源的条目数，核对当前馆及可见性规则。
export function checkWorkbenchCoverage(key, index, config) {
  const record = index.scanCoverage;
  if (record === undefined) return 'legacy';
  if (![1,2].includes(record?.version) || !Array.isArray(record.sources) ||
      typeof record.policy !== 'string' || !/^[a-f0-9]{64}$/.test(record.policy)) return 'invalid';
  if (config && record.policy !== workbenchPolicy(config,key)) return 'policy';
  if (config && !currentWorkbenchIndex(key,index,config)) return 'rescan-required';
  const denied = config && workbenchPathFilter(config);
  const category = key === 'books' ? 'literature' : (key === 'videos' ? 'video' : key);
  const expected = (config?.categories?.find(c => c.id === category)?.sources || [])
    .map(src => workbenchRoot(src,config)).filter(s => !denied(s.diskUid,s.root));
  if (config && expected.length !== record.sources.length) return 'sources';
  const sources = [];
  for (const [i,s] of record.sources.entries()) {
    if (typeof s?.diskUid !== 'string' || !s.diskUid || typeof s.root !== 'string' ||
        normalizeRelPathKey(s.root) !== s.root || !Number.isSafeInteger(s.count) || s.count < 0) return 'invalid';
    if (config) {
      const wanted = expected[i];
      if (s.diskUid !== wanted.diskUid || s.root !== wanted.root) return 'sources';
    }
    if (!['offline','failed','empty','complete'].includes(s.state) ||
        (s.state === 'empty' && s.count !== 0) || (s.state === 'complete' && !s.count)) return 'invalid';
    sources.push({...s,count:0});
  }
  if (!countWorkbenchRows(key,index,sources,denied) || sources.some((s,i) => s.count !== record.sources[i].count)) return 'invalid';
  return sources.some(s => s.state === 'offline' || s.state === 'failed') ? 'partial' : 'complete';
}
export const legacyConfigSyncHash = cfg=>hash(JSON.stringify([legacyPolicyKey(cfg),cfg.drives]));
export const configSyncHash = cfg=>cfg.matureVault!==undefined
  ? hash(canonicalJson([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga,cfg.drives,cfg.matureVault]))
  : hash(canonicalJson([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga,cfg.drives]));

function allowsLegacyPolicyEquivalent(cfg){
  const vault=normalizeMatureVaultConfig(cfg);
  if(vault.enabled)return false;
  if(cfg?.matureVault&&typeof cfg.matureVault==='object'&&cfg.matureVault.enabled===true)return false;
  return true;
}

export function indexPolicyMatches(indexPolicy,cfg){
  if(!indexPolicy||typeof indexPolicy!=='string')return false;
  if(indexPolicy===canonicalPolicyKey(cfg))return true;
  return allowsLegacyPolicyEquivalent(cfg)&&indexPolicy===legacyPolicyKey(cfg);
}

export function isDiskPolicyValid(db,diskUid,cfg){
  const canon=canonicalPolicyKey(cfg);
  const allowLegacy=allowsLegacyPolicyEquivalent(cfg);
  const recCanon=db.getMeta('policy_canonical:'+diskUid);
  const recLegacy=db.getMeta('policy:'+diskUid);
  if(recCanon)return recCanon===canon;
  if(recLegacy)return recLegacy===canon||(allowLegacy&&recLegacy===legacyPolicyKey(cfg));
  return true;
}

export function isDiskPolicyOutdated(db,diskUid,cfg){
  const canon=canonicalPolicyKey(cfg);
  const allowLegacy=allowsLegacyPolicyEquivalent(cfg);
  const recCanon=db.getMeta('policy_canonical:'+diskUid);
  const recLegacy=db.getMeta('policy:'+diskUid);
  if(recCanon)return recCanon!==canon;
  if(recLegacy)return recLegacy!==canon&&(!allowLegacy||recLegacy!==legacyPolicyKey(cfg));
  return false;
}

export function upgradeDiskPolicyCanonicalIfEquivalent(db,cfg){
  const canon=canonicalPolicyKey(cfg);
  const allowLegacy=allowsLegacyPolicyEquivalent(cfg);
  const legacy=allowLegacy?legacyPolicyKey(cfg):null;
  let upgraded=0;
  for(const d of db.listDisks()){
    if(db.getMeta('policy_canonical:'+d.diskUid))continue;
    const recLegacy=db.getMeta('policy:'+d.diskUid);
    if(recLegacy&&(recLegacy===canon||(allowLegacy&&recLegacy===legacy))){
      db.setMeta('policy_canonical:'+d.diskUid,canon);
      upgraded++;
    }
  }
  const curScanPolicy=db.getMeta('scan_policy');
  if(allowLegacy&&curScanPolicy&&curScanPolicy!==canon&&curScanPolicy===legacy){
    db.setMeta('scan_policy',canon);
    upgraded++;
  }
  return upgraded;
}

export const ALLOWED_SCAN_STRATEGIES = new Set([
  'children',
  'grouped_children',
  'tree',
  'selected_folders',
  'files_only',
  'music',
  'manga'
]);

function isPlainObject(v){return Boolean(v)&&typeof v==='object'&&!Array.isArray(v);}
function isStringArray(v){return Array.isArray(v)&&v.every(x=>typeof x==='string');}
function assertValidRegexString(pattern,label){
  if(typeof pattern!=='string')throw Error(`配置格式非法：${label} 必须为字符串`);
  try{new RegExp(pattern);}catch{throw Error(`配置格式非法：${label} 正则表达式无效`);}
}
function isSafeRelativeConfigPath(p){
  if(typeof p!=='string')return false;
  if(p==='')return true;
  if(/[\0\r\n]/.test(p))return false;
  if(/^[a-zA-Z]:/.test(p)||p.startsWith('\\\\')||p.startsWith('/')||p.startsWith('\\'))return false;
  const segs=p.split(/[\\/]+/);
  return !segs.some(s=>s==='..');
}

export function validatePortableConfig(cfg,{requirePairedDrives=false}={}){
  if(!isPlainObject(cfg))throw Error('配置格式非法：顶层必须为 JSON 对象');
  if(!Array.isArray(cfg.drives))throw Error('配置格式非法：drives 必须为数组');
  const seenUids=new Set();
  let primaryCount=0;
  for(let i=0;i<cfg.drives.length;i++){
    const d=cfg.drives[i];
    if(!isPlainObject(d))throw Error(`配置格式非法：drives[${i}] 必须为对象`);
    const uid=typeof d.diskUid==='string'?d.diskUid.trim():'';
    if(!uid)throw Error(`配置格式非法：drives[${i}] 缺少有效 diskUid`);
    if(seenUids.has(uid))throw Error(`配置格式非法：存在重复硬盘标识 ${uid}`);
    seenUids.add(uid);
    if(d.role==='primary')primaryCount++;
    if(requirePairedDrives){
      if(typeof d.role!=='string'||!d.role.trim())throw Error(`配置格式非法：drives[${i}] 缺少有效 role`);
      const serial=String(d.volumeSerial||'').replace(/-/g,'').trim();
      if(!serial||!/^[0-9a-fA-F]{4,}$/.test(serial))throw Error(`配置格式非法：drives[${i}] 缺少有效卷序列号`);
    }
  }
  if(requirePairedDrives){
    if(cfg.drives.length===0)throw Error('配置格式非法：配对库 drives 不能为空');
    if(primaryCount!==1)throw Error(`配置格式非法：配对库必须且只能有 1 块主盘（当前 ${primaryCount} 块）`);
  }
  if(!Array.isArray(cfg.categories))throw Error('配置格式非法：categories 必须为数组');
  const seenCats=new Set();
  for(let i=0;i<cfg.categories.length;i++){
    const c=cfg.categories[i];
    if(!isPlainObject(c))throw Error(`配置格式非法：categories[${i}] 必须为对象`);
    const id=typeof c.id==='string'?c.id.trim():'';
    if(!id)throw Error(`配置格式非法：categories[${i}] 缺少有效 id`);
    if(seenCats.has(id))throw Error(`配置格式非法：存在重复分类标识 ${id}`);
    seenCats.add(id);
    if(c.title!==undefined&&typeof c.title!=='string')throw Error(`配置格式非法：categories[${i}].title 必须为字符串`);
    if(c.order!==undefined&&(typeof c.order!=='number'||!Number.isFinite(c.order)))throw Error(`配置格式非法：categories[${i}].order 必须为数字`);
    if(c.browseMode!==undefined&&typeof c.browseMode!=='string')throw Error(`配置格式非法：categories[${i}].browseMode 必须为字符串`);
    if(!Array.isArray(c.sources))throw Error(`配置格式非法：categories[${i}].sources 必须为数组`);
    for(let j=0;j<c.sources.length;j++){
      const s=c.sources[j];
      const sp=`categories[${i}].sources[${j}]`;
      if(!isPlainObject(s))throw Error(`配置格式非法：${sp} 必须为对象`);
      if(typeof s.strategy!=='string'||!ALLOWED_SCAN_STRATEGIES.has(s.strategy)){
        throw Error(`配置格式非法：${sp}.strategy 不受支持`);
      }
      if(s.path!==undefined&&!isSafeRelativeConfigPath(s.path))throw Error(`配置格式非法：${sp}.path 超出安全相对路径范围`);
      if(s.drive!==undefined&&typeof s.drive!=='string')throw Error(`配置格式非法：${sp}.drive 必须为字符串`);
      if(s.subCategory!==undefined&&typeof s.subCategory!=='string')throw Error(`配置格式非法：${sp}.subCategory 必须为字符串`);
      if(s.folderPath!==undefined&&!isStringArray(s.folderPath))throw Error(`配置格式非法：${sp}.folderPath 必须为字符串数组`);
      if(s.optional!==undefined&&typeof s.optional!=='boolean')throw Error(`配置格式非法：${sp}.optional 必须为布尔值`);
      if(s.onlyNames!==undefined&&!isStringArray(s.onlyNames))throw Error(`配置格式非法：${sp}.onlyNames 必须为字符串数组`);
      if(s.minShelfDepth!==undefined&&s.minShelfDepth!==null&&(typeof s.minShelfDepth!=='number'||!Number.isFinite(s.minShelfDepth)||s.minShelfDepth<0)){
        throw Error(`配置格式非法：${sp}.minShelfDepth 必须为非负数字`);
      }
      if(s.skipRootFiles!==undefined&&typeof s.skipRootFiles!=='boolean')throw Error(`配置格式非法：${sp}.skipRootFiles 必须为布尔值`);
      for(const arrKey of ['expandChildrenOf','expandSubtreeOf','stopNames']){
        if(s[arrKey]!==undefined&&!isStringArray(s[arrKey]))throw Error(`配置格式非法：${sp}.${arrKey} 必须为字符串数组`);
      }
      if(s.pinnedPattern!==undefined)assertValidRegexString(s.pinnedPattern,`${sp}.pinnedPattern`);
      if(s.pinnedPatternsByFolder!==undefined){
        if(!isPlainObject(s.pinnedPatternsByFolder))throw Error(`配置格式非法：${sp}.pinnedPatternsByFolder 必须为对象`);
        for(const [fk,fv] of Object.entries(s.pinnedPatternsByFolder)){
          assertValidRegexString(fv,`${sp}.pinnedPatternsByFolder[${fk}]`);
        }
      }
      if(requirePairedDrives){
        const suid=typeof s.diskUid==='string'?s.diskUid.trim():'';
        if(!suid||!seenUids.has(suid))throw Error(`配置格式非法：${sp} 引用了未登记的 diskUid`);
      }
    }
  }
  if(!isPlainObject(cfg.privacy))throw Error('配置格式非法：privacy 必须为对象');
  for(const k of ['skipHidden','skipSystem']){
    if(cfg.privacy[k]!==undefined&&typeof cfg.privacy[k]!=='boolean')throw Error(`配置格式非法：privacy.${k} 必须为布尔值`);
  }
  for(const k of ['excludeNames','excludeNamePatterns','excludeRelativePaths','ignorePlaceholderNames']){
    if(cfg.privacy[k]!==undefined&&!isStringArray(cfg.privacy[k]))throw Error(`配置格式非法：privacy.${k} 必须为字符串数组`);
  }
  if(cfg.companions!==undefined){
    if(!isPlainObject(cfg.companions))throw Error('配置格式非法：companions 必须为对象');
    if(cfg.companions.enabled!==undefined&&typeof cfg.companions.enabled!=='boolean')throw Error('配置格式非法：companions.enabled 必须为布尔值');
    if(cfg.companions.rules!==undefined&&(!Array.isArray(cfg.companions.rules)||!cfg.companions.rules.every(isPlainObject)))throw Error('配置格式非法：companions.rules 必须为对象数组');
  }
  if(cfg.thumbnails!==undefined){
    if(!isPlainObject(cfg.thumbnails))throw Error('配置格式非法：thumbnails 必须为对象');
    if(cfg.thumbnails.dir!==undefined&&!isSafeRelativeConfigPath(cfg.thumbnails.dir))throw Error('配置格式非法：thumbnails.dir 必须为安全相对路径');
    if(cfg.thumbnails.format!==undefined&&(typeof cfg.thumbnails.format!=='string'||!/^(jpg|jpeg|png|webp)$/i.test(cfg.thumbnails.format)))throw Error('配置格式非法：thumbnails.format 不受支持');
  }
  if(cfg.manga!==undefined){
    if(!isPlainObject(cfg.manga))throw Error('配置格式非法：manga 必须为对象');
    if(cfg.manga.pinnedNames!==undefined&&!isStringArray(cfg.manga.pinnedNames))throw Error('配置格式非法：manga.pinnedNames 必须为字符串数组');
    if(cfg.manga.introMaxChars!==undefined&&(typeof cfg.manga.introMaxChars!=='number'||!Number.isFinite(cfg.manga.introMaxChars)||cfg.manga.introMaxChars<0))throw Error('配置格式非法：manga.introMaxChars 必须为非负数字');
  }
  if(cfg.matureVault!==undefined){
    if(!isPlainObject(cfg.matureVault))throw Error('配置格式非法：matureVault 必须为对象');
    if(cfg.matureVault.enabled!==undefined&&typeof cfg.matureVault.enabled!=='boolean')throw Error('配置格式非法：matureVault.enabled 必须为布尔值');
    if(cfg.matureVault.folderNames!==undefined&&!isStringArray(cfg.matureVault.folderNames))throw Error('配置格式非法：matureVault.folderNames 必须为字符串数组');
    if(cfg.matureVault.sources!==undefined){
      if(!Array.isArray(cfg.matureVault.sources))throw Error('配置格式非法：matureVault.sources 必须为数组');
      for(let si=0;si<cfg.matureVault.sources.length;si++){
        const s=cfg.matureVault.sources[si];
        if(!isPlainObject(s))throw Error(`配置格式非法：matureVault.sources[${si}] 必须为对象`);
        if(!isSafeRelativeConfigPath(s.path))throw Error(`配置格式非法：matureVault.sources[${si}].path 必须为安全相对路径`);
        if(s.allowHiddenRoot!==undefined&&typeof s.allowHiddenRoot!=='boolean')throw Error(`配置格式非法：matureVault.sources[${si}].allowHiddenRoot 必须为布尔值`);
        if(requirePairedDrives){
          const suid=typeof s.diskUid==='string'?s.diskUid.trim():'';
          if(!suid||!seenUids.has(suid))throw Error(`配置格式非法：matureVault.sources[${si}] 引用了未登记的 diskUid`);
        }
      }
    }
  }
  return true;
}
export function safeDirectory(root,target){
  const a=path.resolve(root),b=path.resolve(target);
  if(!isPathWithinRoot(b,a) || fs.realpathSync.native(b).toLowerCase()!==b.toLowerCase() || !fs.statSync(b).isDirectory())
    throw Error('目录不在批准范围内或含重解析点');
  return b;
}
export function safeThumb(root,rel){
  const folder=path.join(root,'data','thumbs'),file=path.resolve(root,rel);
  if(!isSafeThumbForCleanup(file,folder))throw Error('无效的封面引用');
  if(fs.existsSync(folder))safeDirectory(root,folder);
  if(fs.existsSync(file)&&(fs.realpathSync.native(file).toLowerCase()!==file.toLowerCase()||!fs.statSync(file).isFile()||fs.statSync(file).size>4*1024*1024))throw Error('封面不在受管位置或尺寸异常');
  return file;
}
export function publishable(item,cfg,blocked=workbenchPathFilter(cfg)){
  if (!item || item.isMatureVault || item.isMature) return false;
  const hasRelPath=typeof item.relPath==='string'&&item.relPath.trim().length>0;
  if (hasRelPath && blocked(item.diskUid,item.relPath)) return false;
  const p=item.path||item.relPath;
  if(!p)return !cfg.libraryId;
  const full=path.isAbsolute(p)?p:path.join('C:\\',p);
  if(isPrivacyPath(full,cfg.privacy))return false;
  if(!hasRelPath&&isMatureVaultPath(full,cfg))return false;
  if(!cfg.libraryId)return true;
  if(!item.diskUid || !hasRelPath || !cfg.drives.some(d=>d.diskUid===item.diskUid))return false;
  const cat=cfg.categories.find(c=>c.id===item.categoryId);
  return !!cat?.sources.some(s=>{
    if(resolveSourceDiskUid(s,cfg)!==item.diskUid)return false;
    const root=path.parse(full).root;
    const base=path.resolve(root,s.path||'.');
    return isPathWithinRoot(full,base)&&isPathWithinRoot(path.resolve(root,item.relPath),base);
  });
}

// 只修改用于发送的副本。旧目录可能仍有被剔除作品的分类名和汇总。
export function filterPublicCatalog(index,cfg) {
  const blocked = workbenchPathFilter(cfg);
  const vault = normalizeMatureVaultConfig(cfg);
  const visible = id => !vault.enabled || id !== vault.categoryId;
  const rows = index.items || [];
  index.items = rows.filter(it => publishable(it,cfg,blocked) && visible(it.categoryId));
  const cats = index.categories || [];
  index.categories = cats.filter(c => !c.isMatureVault && visible(c.id));
  if (index.items.length !== rows.length || cats.length !== index.categories.length) {
    for (const cat of index.categories) {
      const items = index.items.filter(it => it.categoryId === cat.id);
      const subs = new Map();
      cat.itemCount = items.length;
      cat.totalSizeBytes = 0;
      cat.driveCounts = {};
      for (const it of items) {
        const sub = it.subCategory || '其他';
        subs.set(sub,(subs.get(sub) || 0)+1);
        cat.totalSizeBytes += it.sizeBytes || 0;
        if (it.drive) cat.driveCounts[it.drive] = (cat.driveCounts[it.drive] || 0)+1;
      }
      cat.subCategories = Array.from(subs,([name,count]) => ({name,count}));
    }
    index.summary = {...index.summary,totalItems:index.items.length,
      retainedOfflineItemCount:index.items.filter(it => it.offlineSnapshot).length,
      totalSizeBytes:index.items.reduce((n,it) => n+(it.sizeBytes || 0),0)};
  }
  return blocked;
}
export function verifyMount(d,file){
  const root=d.currentRoot||d.root, serial=String(d.volumeSerial||'').replace(/-/g,'').toLowerCase();
  const dev=fs.statSync(file||root,{bigint:true}).dev.toString(16).padStart(8,'0');
  const identity=readDiskIdentity(root);
  if(!serial||serial!==dev || (identity?identity.diskUid!==d.diskUid:!d.identityReadOnly))
    throw Object.assign(Error('硬盘已更换或身份不可确认，请刷新目录'),{statusCode:409});
}
export function tieLibrary(db,cfg,create=false){
  if(!cfg.libraryId)return;
  const key=db.getMeta('library_id');
  if(!key && create)db.setMeta('library_id',cfg.libraryId);
  else if(key!==cfg.libraryId)throw Error('数据库未配对，请先核对备份与库标识');
}
// The separate SQLite connection is held until the whole operation finishes.
// OS file locks are released on process exit, even after an interrupted task.
export function lockHomes(roots){
  const locks=[];
  function unlock(){
    const list=[...locks].reverse();
    locks.length=0;
    for(const db of list){
      try{db.close();}
      catch(closeErr){console.warn('[任务锁释放告警]', closeErr?.code || 'close-failed');}
    }
  }
  try{
    for(const root of [...new Set(roots.map(p=>path.resolve(p)))].sort()){
      const dir=path.join(root,'data');
      fs.mkdirSync(dir,{recursive:true});
      safeDirectory(root,dir);
      const file=path.join(dir,'portal-task.db');
      if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw Error('任务锁不可用');
      const db=new DatabaseSync(file);
      locks.push(db);
      db.exec('PRAGMA busy_timeout=250; BEGIN IMMEDIATE');
    }
    return unlock;
  }catch(e){unlock();throw Object.assign(Error('另一个任务正在更新目录，或数据目录不可写。'+e.message),{statusCode:409});}
}

export function newRefreshStages() {
  return Object.fromEntries(['scan','publish','gallery','photos','music','books','videos','sync'].map(k=>[k,{status:'not-run'}]));
}

export function workbenchStage(key,index) {
  const rows=index[{gallery:'assets',photos:'items',music:'tracks',books:'books',videos:'works'}[key]];
  const sources=index.scanCoverage?.sources || [];
  const failed=sources.filter(s=>s.state==='failed').length;
  const offline=sources.filter(s=>s.state==='offline').length;
  return {status:failed?'failed':offline?'deferred':'success',count:rows.length,failed,offline};
}

/**
 * 可延期工作台跳过原因白名单（日常主盘在线 + 副盘离线 / 只读同步 / 等待重扫）：
 * 仅白名单内原因归入 deferred；其余全部原因（软链、读错、校验失败、并发改写等）均为硬故障，绝不被 deferred 掩盖。
 */
export const DEFERRABLE_WORKBENCH_SKIP_REASONS = new Set(['incomplete', 'read-only', 'rescan-required']);

export function finishRefresh(stages, sync, paired, needsRescan = false) {
  const skipped = Array.isArray(sync?.workbenchIndexesSynced?.skipped) ? sync.workbenchIndexesSynced.skipped : [];
  const skippedReasons = (sync?.workbenchIndexesSynced?.skippedReasons && typeof sync.workbenchIndexesSynced.skippedReasons === 'object')
    ? sync.workbenchIndexesSynced.skippedReasons
    : {};
  const deferredSkipped = [];
  const hardFailedSkipped = [];
  for (const key of skipped) {
    const reason = skippedReasons[key];
    if (typeof reason === 'string' && DEFERRABLE_WORKBENCH_SKIP_REASONS.has(reason)) {
      deferredSkipped.push(key);
    } else {
      hardFailedSkipped.push(key);
    }
  }
  const hasMirrorWarnings = Array.isArray(sync?.mirrorWarnings) && sync.mirrorWarnings.length > 0;
  const hasBookMetaWarning = Boolean(sync?.bookMetadataWarning);
  const hasVideoMetaWarning = Boolean(sync?.videoMetadataWarning);
  const hasGalleryMetaWarning = Boolean(sync?.galleryMetadataWarning);
  const deferred = Boolean(
    sync?.skipped ||
    sync?.artifactsDeferred ||
    (paired && !sync?.primaryOnline) ||
    needsRescan ||
    sync?.rescanRequiredDisks?.length ||
    deferredSkipped.length > 0 ||
    hasMirrorWarnings ||
    hasBookMetaWarning ||
    hasVideoMetaWarning ||
    hasGalleryMetaWarning
  );
  const incomplete = Boolean(
    sync?.primaryOnline &&
    !sync.skippedSameDir &&
    !sync.skipped &&
    !(sync.backedUp || sync.dbRes?.backedUp)
  );
  // 硬故障（同步异常、非可延期工作台跳过、主盘在线但数据库未写回）无条件判 failed，绝不被 deferred / rescanRequiredDisks 短路掩盖
  const failed = Boolean(sync?.error) || hardFailedSkipped.length > 0 || incomplete;
  stages.sync = {
    status: failed ? 'failed' : deferred ? 'deferred' : paired || sync?.primaryOnline ? 'success' : 'not-required',
    skipped,
    ...(Object.keys(skippedReasons).length > 0 ? { skippedReasons } : {}),
    ...(hardFailedSkipped.length > 0 ? { failedSkipped: hardFailedSkipped } : {}),
    ...(sync?.error ? { error: sync.error } : {}),
    ...(hasMirrorWarnings ? { mirrorWarnings: sync.mirrorWarnings } : {}),
    ...(hasBookMetaWarning ? { bookMetadataWarning: sync.bookMetadataWarning } : {}),
    ...(hasVideoMetaWarning ? { videoMetadataWarning: sync.videoMetadataWarning } : {}),
    ...(hasGalleryMetaWarning ? { galleryMetadataWarning: sync.galleryMetadataWarning } : {})
  };
  const broken = Object.values(stages).some(s => s.status === 'failed' || s.status === 'not-run');
  const pending = Object.values(stages).some(s => s.status === 'deferred');
  const outcome = broken ? 'partial' : pending ? 'deferred' : 'success';
  return {
    stages,
    outcome,
    ok: !broken,
    refreshed: !broken && !Object.entries(stages).some(([k, v]) => k !== 'sync' && v.status === 'deferred')
  };
}

export const APP_VERSION = '3.3.0';

/**
 * 显式排除的维护者/非运行时脚本（小写匹配），避免单端放置维护工具引起程序差异误报。
 * 指纹计算、差异诊断、一键安全覆写三处共用同一份单一事实白名单。
 */
export const CORE_RUNTIME_EXCLUDED_SCRIPTS = new Set([
  'zlib-queue-cli.mjs',
  'zlib-queue-cli.test.mjs',
  'export-oss.mjs',
  'oss-export.test.mjs'
]);

const CORE_RUNTIME_SCRIPT_EXTS = new Set(['.mjs', '.ps1', '.vbs', '.bat', '.cmd', '.cs']);
const CORE_RUNTIME_TEMPLATE_EXTS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.svg', '.json']);
const CORE_RUNTIME_VENDOR_EXTS = new Set(['.mjs', '.js', '.css', '.wasm', '.bcmap', '.pfb', '.ttf', '.otf', '.icc', '.json', '.svg', '.png', '.gif']);
const CORE_RUNTIME_VENDOR_EXACT_NAMES = new Set(['LICENSE', 'README.md']);

function isCoreRuntimeFileAllowed(category, fileName) {
  if (!fileName || typeof fileName !== 'string') return false;
  if (fileName.startsWith('.') || /\.(tmp|bak)$/i.test(fileName)) return false;
  const lower = fileName.toLowerCase();
  const ext = path.extname(lower);
  if (category === 'script') {
    if (/\.test\.mjs$/i.test(fileName)) return false;
    if (CORE_RUNTIME_EXCLUDED_SCRIPTS.has(lower)) return false;
    return CORE_RUNTIME_SCRIPT_EXTS.has(ext);
  }
  if (category === 'template') {
    return CORE_RUNTIME_TEMPLATE_EXTS.has(ext);
  }
  if (category === 'vendor') {
    return CORE_RUNTIME_VENDOR_EXTS.has(ext) || CORE_RUNTIME_VENDOR_EXACT_NAMES.has(fileName);
  }
  return false;
}

/**
 * 列出门户目录下纳入核心运行时白名单的全部普通文件（scripts/ 核心运行时 + template/ + vendor/）。
 * - 显式排除 CORE_RUNTIME_EXCLUDED_SCRIPTS 与全部 *.test.mjs；
 * - 严禁跟随软链与越界路径；绝不触碰 config.json、data/、runtime/ 或任何用户数据；
 * - 按 POSIX 相对路径 ASCII 升序返回，确保指纹计算、差异诊断与一键安全覆写口径 100% 一致。
 */
export function listCoreRuntimeFiles(portalRoot, { includeHash = false, categories = null } = {}) {
  if (!portalRoot || typeof portalRoot !== 'string') return [];
  const absRoot = path.resolve(portalRoot);
  if (!fs.existsSync(absRoot)) return [];
  const allowedCategories = Array.isArray(categories) && categories.length > 0
    ? new Set(categories)
    : null;

  const results = [];
  const scanDir = (relDir, category, recursive) => {
    if (allowedCategories && !allowedCategories.has(category)) return;
    const absDir = path.resolve(absRoot, relDir);
    if (!isPathWithinRoot(absDir, absRoot)) return;
    let dirStat;
    try {
      dirStat = fs.lstatSync(absDir, { throwIfNoEntry: false });
    } catch {
      return;
    }
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent || typeof ent.name !== 'string') continue;
      const childAbs = path.join(absDir, ent.name);
      if (!isPathWithinRoot(childAbs, absRoot)) continue;
      let st;
      try {
        st = fs.lstatSync(childAbs, { throwIfNoEntry: false });
      } catch {
        continue;
      }
      if (!st || st.isSymbolicLink()) continue;
      const childRel = `${relDir}/${ent.name}`;
      if (st.isDirectory()) {
        if (recursive && !ent.name.startsWith('.')) {
          scanDir(childRel, category, true);
        }
        continue;
      }
      if (!st.isFile()) continue;
      if (!isCoreRuntimeFileAllowed(category, ent.name)) continue;
      const item = {
        relPath: childRel,
        absPath: childAbs,
        category,
        size: st.size,
        mtimeMs: Number.isFinite(st.mtimeMs) ? Math.round(st.mtimeMs) : 0
      };
      if (includeHash) {
        try {
          const sha256 = hash(fs.readFileSync(childAbs));
          item.sha256 = sha256;
          item.hash12 = sha256.slice(0, 12);
        } catch {
          continue;
        }
      }
      results.push(item);
    }
  };

  scanDir('scripts', 'script', false);
  scanDir('template', 'template', true);
  scanDir('vendor', 'vendor', true);

  results.sort((a, b) => (a.relPath < b.relPath ? -1 : (a.relPath > b.relPath ? 1 : 0)));
  return results;
}

/**
 * 基于核心运行时白名单（scripts/ 核心运行时模块，排除 CORE_RUNTIME_EXCLUDED_SCRIPTS 与全部 *.test.mjs）
 * 计算 32 位 SHA-256 服务端代码指纹；不重读 10MB template/portal.html（模板已有独立 templateId 与契约校验）。
 * 若无有效 scripts/ 核心脚本则返回 'no-scripts' 兼容既有测试。
 */
export function computeServerCodeFingerprint(portalRoot) {
  if (!portalRoot || typeof portalRoot !== 'string') return 'no-scripts';
  const absRoot = path.resolve(portalRoot);
  const scriptsDir = path.join(absRoot, 'scripts');
  let scriptsStat;
  try {
    scriptsStat = fs.lstatSync(scriptsDir, { throwIfNoEntry: false });
  } catch {
    return 'no-scripts';
  }
  if (!scriptsStat || scriptsStat.isSymbolicLink() || !scriptsStat.isDirectory()) {
    return 'no-scripts';
  }
  const files = listCoreRuntimeFiles(absRoot, { includeHash: false, categories: ['script'] });
  if (files.length === 0) {
    return 'no-scripts';
  }

  const digest = crypto.createHash('sha256');
  let hashedCount = 0;
  for (const entry of files) {
    try {
      const lst = fs.lstatSync(entry.absPath);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      digest.update(entry.relPath);
      digest.update('\0');
      digest.update(fs.readFileSync(entry.absPath));
      digest.update('\0');
      hashedCount++;
    } catch {
      continue;
    }
  }
  return hashedCount > 0 ? digest.digest('hex').slice(0, 32) : 'no-scripts';
}

/**
 * 逐文件比对本机常驻端与移动主盘的核心运行时白名单（scripts/ + template/ + vendor/）与主盘模板契约，
 * 返回结构化、通俗中文的程序差异诊断报告，供同步告警、健康检查与一键安全覆写共用。
 */
export function inspectProgramDifferenceDetailed(localRoot, peerRoot) {
  const absLocal = localRoot ? path.resolve(localRoot) : '';
  const absPeer = peerRoot ? path.resolve(peerRoot) : '';

  const localFiles = listCoreRuntimeFiles(absLocal, { includeHash: true });
  const peerFiles = listCoreRuntimeFiles(absPeer, { includeHash: true });
  const localMap = new Map(localFiles.map((f) => [f.relPath.toLowerCase(), f]));
  const peerMap = new Map(peerFiles.map((f) => [f.relPath.toLowerCase(), f]));

  const allKeys = Array.from(new Set([...localMap.keys(), ...peerMap.keys()]))
    .sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));

  const diffs = [];
  for (const key of allKeys) {
    const l = localMap.get(key) || null;
    const p = peerMap.get(key) || null;
    if (l && p && l.sha256 === p.sha256) continue;
    let status;
    if (!l && p) status = 'only_in_peer';
    else if (l && !p) status = 'only_in_local';
    else if (p.mtimeMs > l.mtimeMs) status = 'peer_newer';
    else if (l.mtimeMs > p.mtimeMs) status = 'local_newer';
    else status = 'modified';
    diffs.push({
      relPath: p ? p.relPath : l.relPath,
      category: p ? p.category : l.category,
      status,
      localSize: l ? l.size : null,
      peerSize: p ? p.size : null,
      localMtimeMs: l ? l.mtimeMs : null,
      peerMtimeMs: p ? p.mtimeMs : null,
      localHash12: l ? l.hash12 : null,
      peerHash12: p ? p.hash12 : null
    });
  }

  const templateCompatibility = absPeer
    ? checkPortalTemplateFile(absPeer)
    : {
        exists: false,
        compatible: false,
        schemaVersion: null,
        supportedSchema: 1,
        reason: 'template-missing',
        templatePath: ''
      };

  const counts = {
    total: diffs.length,
    peerNewer: diffs.filter((d) => d.status === 'peer_newer').length,
    localNewer: diffs.filter((d) => d.status === 'local_newer').length,
    modified: diffs.filter((d) => d.status === 'modified').length,
    onlyInPeer: diffs.filter((d) => d.status === 'only_in_peer').length,
    onlyInLocal: diffs.filter((d) => d.status === 'only_in_local').length
  };

  const hasRuntimeDiff = diffs.length > 0;
  const templateIncompatible = !templateCompatibility.compatible;
  const different = hasRuntimeDiff || templateIncompatible;

  const scripts = diffs.some((d) => d.category === 'script');
  const template = diffs.some((d) => d.category === 'template') || templateIncompatible;
  const vendor = diffs.some((d) => d.category === 'vendor');

  const localCodeId = computeServerCodeFingerprint(absLocal);
  const peerCodeId = computeServerCodeFingerprint(absPeer);

  const signature = different
    ? hash(canonicalJson({
        localCodeId,
        peerCodeId,
        templateReason: templateCompatibility.reason,
        templateSchema: templateCompatibility.schemaVersion,
        diffs: diffs.map((d) => [d.relPath, d.status, d.localHash12, d.peerHash12])
      })).slice(0, 16)
    : '';

  const categoryParts = [];
  const scriptCount = diffs.filter((d) => d.category === 'script').length;
  const templateCount = diffs.filter((d) => d.category === 'template').length;
  const vendorCount = diffs.filter((d) => d.category === 'vendor').length;
  if (scriptCount > 0) categoryParts.push(`程序脚本 ${scriptCount} 个`);
  if (templateCount > 0) categoryParts.push(`页面模板 ${templateCount} 个`);
  if (vendorCount > 0) categoryParts.push(`内置组件 ${vendorCount} 个`);

  let templateCompatText = '';
  if (templateIncompatible) {
    if (templateCompatibility.reason === 'template-schema-newer') {
      templateCompatText = `移动主盘的页面模板契约版本（v${templateCompatibility.schemaVersion}）高于当前本机程序支持的版本（v${templateCompatibility.supportedSchema}），为防止旧程序把主盘离线页写坏，本机已自动跳过回写主盘离线 HTML。`;
    } else if (templateCompatibility.reason === 'template-missing') {
      templateCompatText = '移动主盘缺少 template/portal.html 页面模板，已自动跳过回写主盘离线 HTML。';
    } else if (templateCompatibility.reason === 'template-not-regular-file') {
      templateCompatText = '移动主盘的 template/portal.html 不是普通文件（可能为软链或异常目录），已自动跳过回写主盘离线 HTML。';
    } else {
      templateCompatText = '移动主盘的页面模板契约标记格式异常，已自动跳过回写主盘离线 HTML。';
    }
  }

  let summary;
  let reasonText;
  let impactText;
  let recommendation;
  if (!different) {
    summary = '本机常驻端与移动主盘的核心程序和模板完全一致';
    reasonText = '两端核心运行时文件与模板契约版本均已对齐，无需处理。';
    impactText = '日常浏览、刷新扫描、双向同步与离线快照均处于一致状态。';
    recommendation = '无需操作。';
  } else {
    const summaryParts = [];
    if (hasRuntimeDiff) {
      summaryParts.push(`检测到 ${counts.total} 个核心程序文件在移动主盘与本机常驻端不一致（${categoryParts.join('、')}）`);
    }
    if (templateIncompatible) {
      summaryParts.push(
        templateCompatibility.reason === 'template-schema-newer'
          ? `主盘模板契约版本（v${templateCompatibility.schemaVersion}）高于本机支持版本（v${templateCompatibility.supportedSchema}）`
          : '主盘门户模板缺失或不可兼容'
      );
    }
    summary = summaryParts.join('；');

    const reasonParts = [];
    if (counts.peerNewer + counts.onlyInPeer > 0 && counts.localNewer + counts.onlyInLocal === 0) {
      reasonParts.push('移动主盘上有较新的核心程序或新增组件尚未同步到本机常驻目录。');
    } else if (counts.localNewer + counts.onlyInLocal > 0 && counts.peerNewer + counts.onlyInPeer === 0) {
      reasonParts.push('本机常驻目录有较新的核心程序修改尚未同步回移动主盘。');
    } else if (hasRuntimeDiff) {
      reasonParts.push('移动主盘与本机常驻目录的核心程序各自有不同版本或独立修改，系统默认保留两端文件未静默覆盖。');
    }
    if (templateCompatText) reasonParts.push(templateCompatText);
    reasonText = reasonParts.join('');

    impactText = templateIncompatible
      ? '您的个人笔记、阅读进度、配置与馆藏数据均已正常双向同步且安全无损；但当前已跳过更新主盘离线 HTML，且两端界面功能可能存在版本差异。'
      : '您的个人笔记、阅读进度、配置与馆藏数据均已正常双向同步且安全无损；但继续使用旧版程序可能导致新功能缺失或两端体验不一致。';

    recommendation = '建议查看下方差异文件清单后，优先点击「以主盘覆盖本机（推荐）」一键对齐并重启生效；若确认是本机刚做的最新修改，可改选「以本机覆盖主盘」。覆写前会自动将旧文件完整备份到目标端 backups/ 目录，绝不触碰配置、数据库或馆藏数据。';
  }

  return {
    different,
    hasRuntimeDiff,
    templateIncompatible,
    scripts,
    template,
    vendor,
    summary,
    reasonText,
    impactText,
    recommendation,
    recommendedDirection: 'peer_to_local',
    signature,
    localRoot: absLocal,
    peerRoot: absPeer,
    localCodeId,
    peerCodeId,
    templateCompatibility,
    counts,
    diffs
  };
}
