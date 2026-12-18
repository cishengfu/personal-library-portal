import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {isPrivacyPath,isSafeThumbForCleanup,isPathWithinRoot} from './lib-utils.mjs';
import {readDiskIdentity} from './disk-id.mjs';
import {isMatureVaultPath} from './vault.mjs';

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
export const legacyConfigSyncHash = cfg=>hash(JSON.stringify([legacyPolicyKey(cfg),cfg.drives]));
export const configSyncHash = cfg=>cfg.matureVault!==undefined
  ? hash(canonicalJson([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga,cfg.drives,cfg.matureVault]))
  : hash(canonicalJson([cfg.privacy,cfg.categories,cfg.companions,cfg.thumbnails,cfg.manga,cfg.drives]));

export function indexPolicyMatches(indexPolicy,cfg){
  if(!indexPolicy||typeof indexPolicy!=='string')return false;
  return indexPolicy===canonicalPolicyKey(cfg)||indexPolicy===legacyPolicyKey(cfg);
}

export function isDiskPolicyValid(db,diskUid,cfg){
  const canon=canonicalPolicyKey(cfg);
  const legacy=legacyPolicyKey(cfg);
  const recCanon=db.getMeta('policy_canonical:'+diskUid);
  const recLegacy=db.getMeta('policy:'+diskUid);
  if(recCanon)return recCanon===canon;
  if(recLegacy)return recLegacy===canon||recLegacy===legacy;
  return true;
}

export function isDiskPolicyOutdated(db,diskUid,cfg){
  const canon=canonicalPolicyKey(cfg);
  const legacy=legacyPolicyKey(cfg);
  const recCanon=db.getMeta('policy_canonical:'+diskUid);
  const recLegacy=db.getMeta('policy:'+diskUid);
  if(recCanon)return recCanon!==canon;
  if(recLegacy)return recLegacy!==canon&&recLegacy!==legacy;
  return false;
}

export function upgradeDiskPolicyCanonicalIfEquivalent(db,cfg){
  const canon=canonicalPolicyKey(cfg);
  const legacy=legacyPolicyKey(cfg);
  let upgraded=0;
  for(const d of db.listDisks()){
    if(db.getMeta('policy_canonical:'+d.diskUid))continue;
    const recLegacy=db.getMeta('policy:'+d.diskUid);
    if(recLegacy&&(recLegacy===canon||recLegacy===legacy)){
      db.setMeta('policy_canonical:'+d.diskUid,canon);
      upgraded++;
    }
  }
  const curScanPolicy=db.getMeta('scan_policy');
  if(curScanPolicy&&curScanPolicy!==canon&&curScanPolicy===legacy){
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
export function publishable(item,cfg){
  const p=item.path||item.relPath;
  if(!p)return !cfg.libraryId;
  const full=path.isAbsolute(p)?p:path.join('C:\\',p);
  if(isPrivacyPath(full,cfg.privacy))return false;
  if(isMatureVaultPath(full,cfg))return false;
  if(!cfg.libraryId)return true;
  if(!item.diskUid || !item.relPath || !cfg.drives.some(d=>d.diskUid===item.diskUid))return false;
  const cat=cfg.categories.find(c=>c.id===item.categoryId);
  return !!cat?.sources.some(s=>s.diskUid===item.diskUid&&isPathWithinRoot(full,path.resolve(path.parse(full).root,s.path||'.')));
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
