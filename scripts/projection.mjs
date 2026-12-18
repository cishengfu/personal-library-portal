import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {openLibraryDb} from './db.mjs';
import {LibraryScanner} from './scan.mjs';
import {runBuild} from './build-portal.mjs';
import {writeFileAtomic,winNaturalCompare} from './lib-utils.mjs';
import {hash,canonicalPolicyKey,isDiskPolicyValid,isDiskPolicyOutdated,publishable,tieLibrary,lockHomes} from './guard.mjs';

const __filename = fileURLToPath(import.meta.url);

export function readJson(p){return JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''))}

export function findPolicyOutdatedDisks(root){
  const cfgPath=path.join(root,'config.json');
  const dbFile=path.join(root,'data','library.db');
  if(!fs.existsSync(cfgPath)||!fs.existsSync(dbFile))return [];
  const cfg=readJson(cfgPath);
  const db=openLibraryDb(dbFile,{readonly:true});
  try{
    tieLibrary(db,cfg);
    return db.listDisks()
      .filter(d=>isDiskPolicyOutdated(db,d.diskUid,cfg))
      .map(d=>({
        diskUid:d.diskUid,
        displayCode:d.displayCode||'',
        label:d.label||d.diskUid,
        isOnline:Boolean(d.isOnline),
        reason:'policy-changed'
      }));
  }finally{db.close()}
}

// Serialized by the maintenance lease. SQL is the source of truth. A missing
// final receipt makes the next startup regenerate all derived files.
export function publish(root,{mirror=false,templateRoot=root,mounts=null}={}){
  const cfg=readJson(path.join(root,'config.json'));
  if(cfg.categories!==undefined && !Array.isArray(cfg.categories))throw Error('配置格式非法：categories 必须为数组');
  const data=path.join(root,'data'),dbFile=path.join(data,'library.db');
  const tplFile=path.join(templateRoot,'template/portal.html');
  if(!fs.existsSync(dbFile))throw Error('缺少馆藏数据库（data/library.db），无法发布目录');
  if(!fs.existsSync(tplFile))throw Error('缺少门户模板（template/portal.html），无法发布目录');
  const db=openLibraryDb(dbFile,{readonly:true});
  const ix=path.join(data,'library-index.json'), introFile=path.join(data,'manga-intros.json');
  const receipt=path.join(data,'published.json'), html=path.join(root,'3.个人图书馆（纯离线备用版）.html');
  let items,disks,intros={},marks,rev,stats={},policy=canonicalPolicyKey(cfg);
  try{
    tieLibrary(db,cfg);
    db.db.exec('BEGIN');
    disks=db.listDisks();
    const uidAllowed=new Set(disks.filter(d=>isDiskPolicyValid(db,d.diskUid,cfg)).map(d=>d.diskUid));
    const allIntro=db.getAllMangaIntros();
    items=db.queryItems({mountMap:mounts}).filter(r=>uidAllowed.has(r.diskUid)&&publishable(r,cfg)).map(r=>{
      const {itemId,updatedAtMs,thumbRelPath,companions,hasIntro,userMark,sortOrder,...it}=r;
      Object.assign(it,{group:r.meta.group||'',fileCount:r.meta.fileCount??(r.type==='file'?1:null),localizedFromDesktopIni:!!r.meta.localizedFromDesktopIni});
      if(r.hasIntro && allIntro[r.workKey]?.itemId===itemId)intros[itemId]=allIntro[r.workKey].introText;
      return {...it,sortOrder};
    }).sort((a,b)=>a.sortOrder-b.sortOrder||a.id.localeCompare(b.id));
    marks=db.listUserMarks();
    rev=disks.map(d=>[d.diskUid,d.lastScanAtMs,d.isOnline,d.displayCode]);
    db.db.exec('COMMIT');
  }finally{db.close()}
  const generationId=hash(JSON.stringify([policy,rev,items,intros,marks,hash(fs.readFileSync(path.join(templateRoot,'template/portal.html'))),cfg.libraryTitle,cfg.server]));
  const files=[ix,introFile,html,path.join(root,'4.全馆目录清单.md'),...(mirror?cfg.offlineMirrorPaths||[]:[])];
  const checksums=()=>files.map(f=>hash(fs.readFileSync(f)));
  if(fs.existsSync(receipt)&&files.every(p=>fs.existsSync(p))){
    try{
      const r=readJson(receipt);
      if(r.generationId===generationId&&JSON.stringify(r.checksums)===JSON.stringify(checksums()))return false;
    }catch{}
  }
  try{stats=readJson(ix).summary||{}}catch{}
  const tally=(rows,get)=>{const t=Object.create(null);for(const it of rows){const k=get(it);t[k]=(t[k]||0)+1;}return t};
  const sum=(rows,key)=>rows.reduce((n,x)=>n+(x[key]||0),0);
  const drives=disks.map(d=>{
    const actual=mounts?.get(d.diskUid),ready=mounts?!!actual:d.isOnline;
    return {...d,id:actual?.length===3?actual[0]:d.displayCode,root:actual||d.lastMountRoot,ready,isOnline:ready,offlineSnapshot:!ready,
      usedPercent:d.totalBytes?Number((d.usedBytes*100/d.totalBytes).toFixed(2)):0,retainedItemCount:ready?0:items.filter(i=>i.diskUid===d.diskUid).length};
  });
  const categories=(cfg.categories||[]).map(({sources,...c})=>{
    const group=items.filter(it=>it.categoryId===c.id);
    return {...c,browseMode:c.browseMode||'tree',itemCount:group.length,totalSizeBytes:sum(group,'sizeBytes'),driveCounts:tally(group,i=>i.drive),
      subCategories:Object.entries(tally(group,i=>i.subCategory||'其他')).map(([name,count])=>({name,count}))};
  }).sort((a,b)=>a.order-b.order);
  const video=items.filter(i=>i.categoryId==='video'),anime=video.filter(i=>i.subCategory==='动漫'&&!i.pinned);
  const manga=items.filter(i=>i.categoryId==='manga'&&!i.pinned);
  const summary={...stats,totalItems:items.length,totalCategories:categories.length,totalUsedBytes:sum(drives,'usedBytes'),totalFreeBytes:sum(drives,'freeBytes'),
    totalCapacityBytes:sum(drives,'totalBytes'),offlineDriveIds:drives.filter(d=>!d.ready).map(d=>d.id),retainedOfflineItemCount:items.filter(i=>i.offlineSnapshot).length,
    desktopIniLocalizedCount:items.filter(i=>i.localizedFromDesktopIni).length,
    highlights:{movies:video.filter(i=>i.subCategory==='电影').length,tvShows:video.filter(i=>i.subCategory==='电视剧').length,animeTotal:anime.length,animeByDrive:tally(anime,i=>i.drive),
    collectedVideos:video.filter(i=>i.subCategory?.startsWith('收藏的视频')).length,mangaWorks:manga.length,mangaWithCover:manga.filter(i=>i.meta.hasCover).length,
    mangaWithIntro:manga.filter(i=>i.meta.hasIntro).length,musicTracks:items.filter(i=>i.categoryId==='music').length}};
  const now=new Date();
  const payload={generationId,policy,schemaVersion:'2.1.0',generatedAt:now.toISOString(),generatedAtLocal:now.toLocaleString('sv-SE'),
    libraryTitle:cfg.libraryTitle||'个人图书馆',drives,categories,summary,items};
  const md=LibraryScanner.prototype.renderMarkdown(payload);
  writeFileAtomic(introFile,JSON.stringify(intros),'utf8');
  writeFileAtomic(ix,JSON.stringify(payload),'utf8');
  writeFileAtomic(path.join(root,'4.全馆目录清单.md'),md,'utf8');
  const result=runBuild({portalRoot:root,templateRoot,skipMirrors:!mirror,quiet:true});
  if(result.mirrorResults.some(r=>!r.ok))throw Error('本机离线镜像尚未发布');
  writeFileAtomic(receipt,JSON.stringify({generationId,at:now.toISOString(),count:items.length,checksums:checksums()}),'utf8');
  return true;
}

/**
 * 在独立子进程中异步执行 publish()，把 Gzip 压缩与大文件落盘完全移出常驻服务主线程
 */
export function publishAsync(root, { mirror = false, templateRoot = root, mounts = null, withLock = true, timeoutMs = 300000 } = {}) {
  const absRoot = path.resolve(root);
  const absTemplateRoot = path.resolve(templateRoot || root);
  const args = [__filename, '--publish', '--root', absRoot, '--template-root', absTemplateRoot];
  if (mirror) args.push('--mirror');
  if (withLock) args.push('--lock');
  if (mounts instanceof Map) {
    args.push('--mounts-json', JSON.stringify(Array.from(mounts.entries())));
  }
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd: absRoot, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
        let parsed = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith('{')) {
            try { parsed = JSON.parse(lines[i]); break; } catch {}
          }
        }
        if (err) {
          const msg = parsed?.error || String(stderr || '').trim() || err.message;
          const outErr = new Error(msg);
          if (parsed?.statusCode) outErr.statusCode = parsed.statusCode;
          reject(outErr);
          return;
        }
        if (parsed && parsed.ok) {
          resolve(Boolean(parsed.published));
          return;
        }
        reject(new Error(parsed?.error || '异步发布子进程未返回有效回执'));
      }
    );
  });
}

function runCli() {
  const argv = process.argv.slice(2);
  if (!argv.includes('--publish')) return;
  let root = '';
  let templateRoot = '';
  let mirror = false;
  let withLock = false;
  let mounts = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) root = argv[++i];
    else if (a === '--template-root' && argv[i + 1]) templateRoot = argv[++i];
    else if (a === '--mirror') mirror = true;
    else if (a === '--lock') withLock = true;
    else if (a === '--mounts-json' && argv[i + 1]) {
      const pairs = JSON.parse(argv[++i]);
      if (Array.isArray(pairs)) mounts = new Map(pairs);
    }
  }
  if (!root) throw new Error('缺少 --root 参数');
  const absRoot = path.resolve(root);
  const absTemplateRoot = templateRoot ? path.resolve(templateRoot) : absRoot;
  const release = withLock ? lockHomes([absRoot]) : () => {};
  try {
    const published = publish(absRoot, { mirror, templateRoot: absTemplateRoot, mounts });
    process.stdout.write(`${JSON.stringify({ ok: true, published })}\n`);
  } finally {
    release();
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  try {
    runCli();
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err), statusCode: err?.statusCode || 0 })}\n`);
    process.exit(1);
  }
}
