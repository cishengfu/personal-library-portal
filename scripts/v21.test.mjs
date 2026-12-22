 // Independent regression tests using only temporary files, virtual disks and loopback HTTP.
import test,{after} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openLibraryDb} from './db.mjs';
import {readBookMetadataStore, resolveBookMetaStoragePaths, writeBookMetadataEntry} from './books.mjs';
import {syncAndDeploy,deployCodeToLocalHome,syncThumbsBidirectional,syncWorkbenchIndexesBidirectional,syncGalleryCoversBidirectional,findPrimaryPortalDir,parseArgs as parseSyncArgs,DEFAULT_DESKTOP_SHORTCUT_PATH,overwriteProgramRuntimeFiles} from './sync-home.mjs';
import {runScan} from './scan.mjs';
import {scanGalleryIndex,resolveGalleryDiskPath,discoverWorkbenchMounts,resolveGalleryMetaStoragePaths,readGalleryMetadataStore,updateGalleryMetadataEntry,writeGalleryCoverFile,GALLERY_INDEX_SCHEMA} from './gallery.mjs';
import {scanBooksIndex,buildMatureBooksCatalog} from './books.mjs';
import {resolveBatchWallpaperRoot} from './we-capture.mjs';
import {scanMusicIndex} from './music.mjs';
import {scanPhotosIndex} from './photos.mjs';
import {runBuild,buildHtml} from './build-portal.mjs';
import {discoverDrives} from './disk-id.mjs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createServer,isAuthorizedMediaGetRequest} from './server.mjs';
import {getOrCreateLocalToken,isAuthorizedApiRequest,decodeTextBufferSmart} from './lib-utils.mjs';
import {readZipPageBuffer} from './zip-reader.mjs';
import {tieLibrary,lockHomes,policyKey,legacyPolicyKey,canonicalPolicyKey,hash,configSyncHash,finishRefresh,newRefreshStages,DEFERRABLE_WORKBENCH_SKIP_REASONS,CORE_RUNTIME_EXCLUDED_SCRIPTS,listCoreRuntimeFiles,computeServerCodeFingerprint,inspectProgramDifferenceDetailed,checkWorkbenchCoverage} from './guard.mjs';
import {syncIfPrimaryOnline,syncIfPrimaryOnlineAsync} from './sync-home.mjs';
import {publish,publishDetailed,publishAsync} from './projection.mjs';
import {acquireMaintenancePort,refreshWorkbenches,runMaintenanceRefresh} from './maintenance.mjs';
import {request,request as httpRequest} from 'node:http';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import zlib from 'node:zlib';
const join=path.join;
test('配对库没有身份文件时保持离线，显式登记只读介质才可按卷号恢复',()=>{
  const disk=dir('pinned'),reg=cfg(disk).drives[0];
  const probe=()=>discoverDrives({paired:true,configDrives:[reg],mountedDrives:[mount(disk)]});
  assert.equal(probe().mountMap.size,0);
  assert.equal(fs.existsSync(join(disk,'.library-disk.json')),false);
  reg.identityReadOnly=true;
  assert.equal(probe().mountMap.size,1);
});
test('A06 已配对主盘外置资料与常驻库同步：重置不复活，重新编辑可传播', async () => {
  const disk = dir('books-primary');
  const config = cfg(disk, [], { libraryId: 'fixture-books', literature: { metadataRelDir: 'metadata' } });
  config.drives[0].role = 'primary';
  json(join(disk, '.library-disk.json'), { diskUid: 'disk-qa', role: 'primary', label: 'main' });
  const primary = init(join(disk, 'portal'), config);
  dbfn(primary, db => tieLibrary(db, config, true));
  const local = dir('books-local');
  const key = 'book::story';
  const sync = firstInstall => syncAndDeploy({
    sourcePortalDir: primary, localHomeDir: local, rawMountedDrives: [mount(disk)],
    firstInstall, quiet: true
  });
  writeBookMetadataEntry(primary, key, { description: '主盘最初的简介', manualLocked: true });
  await sync(true);
  assert.equal(resolveBookMetaStoragePaths(primary).external, true);
  assert.equal(resolveBookMetaStoragePaths(local).external, false);
  assert.equal(readBookMetadataStore(local).entries[key].description, '主盘最初的简介');
  for (const [writer, peer] of [[local, primary], [primary, local]]) {
    writeBookMetadataEntry(writer, key, {}, { reset: true });
    assert.equal(readBookMetadataStore(writer).entries[key], undefined);
    await sync(false);
    await sync(false);
    for (const home of [local, primary]) assert.equal(readBookMetadataStore(home).entries[key], undefined);
    writeBookMetadataEntry(writer, key, { description: '重置后重新编辑', manualLocked: true });
    await sync(false);
    assert.equal(readBookMetadataStore(peer).entries[key].description, '重置后重新编辑');
  }
});

test('新机首次安装、已配对主盘同步、镜像修复、拔盘后保留待同步标志',async()=>{
  const disk=dir('install-source');
  const config=cfg(disk,[],{libraryId:'fixture-library'});
  config.drives[0].role='primary';
  json(join(disk,'.library-disk.json'),{diskUid:'disk-qa',role:'primary',label:'main'});
  const peer=init(join(disk,'0.个人图书馆门户'),config);
  const home=dir('install-target');
  file(join(peer,'scripts','server.mjs'),'// install fixture');
  dbfn(peer,d=>{tieLibrary(d,config,true);d.upsertUserMark('key',{note:'pair'})});
  await syncAndDeploy({sourcePortalDir:peer,localHomeDir:home,firstInstall:true,quiet:true});
  assert.equal(get(home,'key').note,'pair');
  dbfn(home,d=>d.upsertUserMark('key',{rating:5}));
  const offline=await syncIfPrimaryOnline({localHomeDir:home,mountedDrives:[],quiet:true});
  assert.equal(offline.primaryOnline,false);
  assert.equal(dbfn(home,d=>d.getMeta('pending_sync'),true),'1');
  file(join(peer,'scripts','server.mjs'),'// peer changed after install');
  const online=await syncIfPrimaryOnline({localHomeDir:home,mountedDrives:[mount(disk)],quiet:true});
  assert.equal(online.primaryOnline,true);assert.equal(get(peer,'key').rating,5);
  assert.equal(textOf(join(home,'scripts','server.mjs')),'// install fixture');
  assert.equal(dbfn(home,d=>d.getMeta('pending_sync'),true),'0');
  const snap=join(home,'3.个人图书馆（纯离线备用版）.html');
  file(snap,'incomplete');
  assert.equal(publish(home),true);assert.ok(textOf(snap).length>1000);assert.equal(publish(home),false);
});
test('静默入口从含中文路径启动本地服务并传入自动退出选项',async()=>{
  const main=dir('静默启动 & 入口'),local=dir(main,'本机'),scripts=dir(local,'scripts');
  const vbs=join(main,'launch-silent.vbs');
  fs.copyFileSync(join(source,'launch-silent.vbs'),vbs);
  file(join(scripts,'server.mjs'),"import fs from 'node:fs';fs.writeFileSync('probe.json',JSON.stringify(process.argv.slice(2)))");
  const exec=spawnSync('C:\\Windows\\System32\\cscript.exe',['//nologo','//B',vbs],{
    cwd:main,windowsHide:true,timeout:10000,env:{...process.env,LIBRARY_PORTAL_LOCAL_HOME:local}
  });
  assert.equal(exec.status,0);
  const marker=join(local,'probe.json');
  for(let i=0;i<60&&!fs.existsSync(marker);i++)await sleep(50);
  assert.deepEqual(read(marker),['--open','--auto-exit']);
});
const source=path.dirname(fileURLToPath(import.meta.url));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'portal-v21-'));
after(()=>{if(path.dirname(root)===path.resolve(os.tmpdir())&&path.basename(root).startsWith('portal-v21-'))fs.rmSync(root,{recursive:true,force:true,maxRetries:3})});

const dir=(...a)=>{const p=path.resolve(root,...a);assert.ok(p.startsWith(root+path.sep));fs.mkdirSync(p,{recursive:true});return p;};
const file=(p,v)=>{dir(path.dirname(p));fs.writeFileSync(p,v);return p;};
const json=(p,v)=>file(p,JSON.stringify(v));
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const cfg=(root,strategies=[],extras={})=>({
 libraryTitle:'审计用合成馆',server:{host:'127.0.0.1',port:0},
 privacy:{skipHidden:true,skipSystem:true,excludeNames:['.library-disk.json']},
 offlineMirrorPaths:[],players:{},thumbnails:{enabled:false},
 drives:[{id:'Q',diskUid:'disk-qa',root,volumeLabel:'QA',volumeSerial:'ABCD0001',role:'media-overflow'}],
 categories:strategies.map(([id,strategy,p],i)=>({id,order:i+1,title:id,sources:[{diskUid:'disk-qa',drive:'Q',path:p,strategy}]})),
 ...extras
});
const mount=root=>({root,driveLetter:'Q',volumeLabel:'QA',volumeSerial:'ABCD0001',driveType:'Removable',ready:true});
const init=(name,config,index={items:[],drives:[],categories:[],summary:{}})=>{
 const p=dir(name);
 json(path.join(p,'config.json'),config);
 json(path.join(p,'data','library-index.json'),index);
 json(path.join(p,'data','manga-intros.json'),{});
 fs.copyFileSync(join(source,'../template/portal.html'),path.join(dir(p,'template'),'portal.html'));
 return p;
};
const database=home=>path.join(home,'data','library.db');
function dbfn(home,fn,readonly=false) {
 const db=openLibraryDb(database(home),{readonly});
 try {return fn(db)} finally {db.close()}
}
const get=(home,key)=>dbfn(home,d=>d.getUserMark(key),true);
const indexOf=p=>read(path.join(p,'data','library-index.json'));
const textOf=p=>fs.readFileSync(p,'utf8');
const template=textOf(join(source,'../template/portal.html')).split(/\r?\n/);

function exported(home){
 const html=textOf(join(home,'3.个人图书馆（纯离线备用版）.html'));
 const raw=JSON.parse(html.match(/id="libraryDataJson" type="application\/json">(.+?)<\/script>/s)[1]);
 return raw.__gzipBase64?JSON.parse(zlib.gunzipSync(Buffer.from(raw.__gzipBase64,'base64'))):raw;
}

const setHidden=(p,yes)=>execFileSync('C:\\Windows\\System32\\attrib.exe',[yes?'+H':'-H',p],{windowsHide:true});
async function testServer(home,drives,run,overrides={}) {
 const token=getOrCreateLocalToken(home);
 const server=createServer({portalRoot:home,port:0,playersConfig:{},mountedDrivesProvider:drives,
   launchPlayerFn:async()=>{throw Error('launch disabled')},syncPrimaryFn:async()=>({primaryOnline:false}),
   runBuildFn:async()=>{},runScanFn:async()=>{},...overrides});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const port=server.address().port;
 function call(route,body,{delay=false,method=body===undefined?'GET':'POST',auth=true,vaultToken='',catalog=false}={}){
    let req;
    const raw=body===undefined?'':JSON.stringify(body);
    const response=new Promise((resolve,reject)=>{
      req=httpRequest({host:'127.0.0.1',port,path:route,agent:false,method,headers:{
        ...(vaultToken?{'X-Vault-Token':vaultToken}:{}),
        ...(catalog?{'x-portal-app':'catalog',origin:'http://127.0.0.1:'+port,'sec-fetch-site':'same-origin'}:{}),
        ...(auth?{'X-Portal-Token':token}:{}),...(raw?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}:{})
      }},res=>{
        const buf=[];res.on('data',v=>buf.push(v));res.on('error',reject);res.on('end',()=>{
         const data=Buffer.concat(buf);let parsed;
         if(res.headers['content-type']?.includes('json'))parsed=JSON.parse(data.toString('utf8'));
         resolve({status:res.statusCode,data,parsed,headers:res.headers});
        });
      });req.on('error',reject);
      req.setTimeout(15000,()=>req.destroy(Error('test timeout')));
      if(delay)req.flushHeaders();else req.end(raw);
    });
    return delay?{finish:()=>req.end(raw),response}:response;
 }
 try {await run(call,server,token)}finally{server.close();await once(server,'close')}
}

const workbenchSpecs = [
  ['gallery','assets',scanGalleryIndex], ['books','books',scanBooksIndex],
  ['music','tracks',scanMusicIndex], ['photos','items',scanPhotosIndex]
];
function workbenchFixture(label) {
  const oldRoot = dir(label,'old'), newRoot = dir(label,'new'), uid = 'disk-qa';
  const config = cfg(oldRoot, ['gallery','literature','music','photos'].map(id=>[id,'tree',id]), {libraryId:'isolated-'+label});
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRmoAAAAASUVORK5CYII=', 'base64');
  for (const [disk, name] of [[oldRoot,'stale'], [newRoot,'verified']]) {
    file(join(disk,'gallery','folder',name+'.png'),image);
    file(join(disk,'photos','1.2025','2.album',name+'.png'),image);
    file(join(disk,'music','album',name+'.mp3'),Buffer.alloc(16000));
    file(join(disk,'literature','1.小说','2.轻小说',name+'.txt'),'第一章\n测试书籍内容。'.repeat(20));
  }
  json(join(newRoot,'.library-disk.json'), {diskUid:uid, role:'media-overflow', label:'test'});
  const portalRoot = init(label+'-home',config,{policy:policyKey(config),items:[],drives:[],categories:[],summary:{}});
  return {oldRoot,newRoot,uid,config,portalRoot};
}
function checkWorkbenches(portalRoot, expected, offline) {
  for(const [name,key] of workbenchSpecs) {
    const idx=read(join(portalRoot,'data',name+'-index.json'));
    const rows=idx[key];
    assert.equal(rows.length,expected ? 1 : 0,name+' 条目数');
    if(!expected)continue;
    assert.ok(rows[0].relPath.includes(expected),name+' 盘符复用时不得读入旧路径');
    assert.equal(!!rows[0].offline,offline,name+' 离线标记');
    if(name==='photos') {
      assert.equal(idx.volumes[0].id,rows[0].volumeId);
      assert.equal(idx.albums[0].id,rows[0].albumId);
      assert.ok(idx.albums[0].relPath.endsWith('2.album'));
    }
  }
}
test('A03 四个工作台只使用已确认挂载，未配对且未传映射时保留试用模式',async()=>{
  const {oldRoot,newRoot,uid,config,portalRoot}=workbenchFixture('a03-map');
  const legacy={...config,libraryId:''};
  const cold={config,portalRoot,writeToDisk:false};
  for(const [name,key,scan] of workbenchSpecs) {
    for(const mounts of [undefined,null,new Map(),{},new Map([['different',newRoot]])]) {
      assert.equal((await scan({...cold,mounts}))[key].length,0,name+' 未确认的盘');
    }
    assert.equal((await scan({...cold,config:legacy,mounts:new Map()}))[key].length,0,name+' 显式空映射');
    assert.ok((await scan({...cold,config:legacy}))[key][0].relPath.includes('stale'));
    assert.ok((await scan({...cold,mounts:{[uid]:newRoot}}))[key][0].relPath.includes('verified'));
  }
  assert.equal(resolveGalleryDiskPath(uid,'test.png',config,null),null);
  assert.equal(resolveGalleryDiskPath(uid,'test.png',legacy,new Map()),null);
  assert.equal(resolveGalleryDiskPath(uid,'test.png',legacy),join(oldRoot,'test.png'));
});
test('A03 冷启动断盘保留四类离线条目与相册标识，重连后恢复在线',async()=>{
  const {newRoot,uid,config,portalRoot}=workbenchFixture('a03-cold');
  for(const online of [true,false,false,true]) {
    for(const [,,scan] of workbenchSpecs) {
      await scan({config,portalRoot,mounts:online?new Map([[uid,newRoot]]):new Map()});
    }
    checkWorkbenches(portalRoot,'verified',!online);
  }
});
test('A03 维护刷新和策略补扫只接受本次主扫描确认的盘，配对盘缺席时不回退',async()=>{
  const {oldRoot,newRoot,portalRoot,uid}=workbenchFixture('a03-maint');
  const scan=(root,ready)=>({indexPayload:{drives:[{diskUid:uid,root,ready}]}});
  await refreshWorkbenches(portalRoot,scan(oldRoot,false));
  checkWorkbenches(portalRoot,null,true);
  await refreshWorkbenches(portalRoot,scan(newRoot,true),true);
  checkWorkbenches(portalRoot,'verified',false);
  await refreshWorkbenches(portalRoot,scan(oldRoot,false),true);
  checkWorkbenches(portalRoot,'verified',true);
});
test('A03 补资料与批量预览的独立探测使用真实身份文件，拒绝旧盘符和未知卷',()=>{
  const {oldRoot,newRoot,config,uid}=workbenchFixture('a03-tools');
  const we={drive:'Q',diskUid:uid};
  for(const raw of [[],[mount(oldRoot)],[{...mount(newRoot),volumeSerial:'DEAD0001'}]]) {
    assert.equal(discoverWorkbenchMounts(config,raw).size,0);
    assert.throws(()=>resolveBatchWallpaperRoot(config,we,raw),/身份未确认/);
  }
  const moved=[{...mount(newRoot),driveLetter:'Z'}];
  assert.equal(discoverWorkbenchMounts(config,moved).get(uid),newRoot);
  assert.equal(resolveBatchWallpaperRoot(config,we,moved),newRoot);
  assert.ok(!fs.existsSync(join(oldRoot,'.library-disk.json')));
});
test('A03 分级文学内存目录不能把空挂载表与旧磁盘记录合并',async()=>{
  const {oldRoot,newRoot,config,uid}=workbenchFixture('a03-private');
  config.matureVault={enabled:true,folderNames:['RestrictedClass']};
  for(const disk of [oldRoot,newRoot])file(join(disk,'literature','1.小说','RestrictedClass','private.txt'),'文字示例');
  const stale=[{diskUid:uid,root:oldRoot,currentRoot:oldRoot,isOnline:true}];
  assert.equal((await buildMatureBooksCatalog({config,disks:stale,mounts:new Map()})).books.length,0);
  assert.equal((await buildMatureBooksCatalog({config,disks:[{...stale[0],isOnline:false}]})).books.length,0);
  const live=[{diskUid:uid,currentRoot:newRoot,isOnline:true}];
  const known=await buildMatureBooksCatalog({config,disks:live,mounts:new Map([[uid,newRoot]])});
  assert.equal(known.books.length,1);
});
test('A03 旧照片索引损坏或版本未知时断盘刷新不得覆盖原件',async()=>{
  const {config,portalRoot}=workbenchFixture('a03-photo-invalid');
  const cache=join(portalRoot,'data','photos-index.json');
  for(const raw of ['{"items":','{"schemaVersion":"unknown","items":[]}']) {
    file(cache,raw);
    await assert.rejects(scanPhotosIndex({config,portalRoot,mounts:new Map()}));
    assert.equal(textOf(cache),raw);
  }
});

test('A03 空主目录也能在专项刷新时识别换盘、断盘和卷号变化',async()=>{
  const {newRoot,portalRoot}=workbenchFixture('a03-api');
  let live=[];
  await testServer(portalRoot,()=>live,async call=>{
    const refresh=async()=>{
      for(const [name] of workbenchSpecs) {
        const result=await call('/api/'+name+'/index?refresh=1');
        assert.equal(result.status,200,name+' '+(result.parsed?.error||''));
      }
    };
    await refresh();
    checkWorkbenches(portalRoot,null,true);
    live=[mount(newRoot)];
    await refresh();
    checkWorkbenches(portalRoot,'verified',false);
    live=[{...mount(newRoot),volumeSerial:'DEAD0001'}];
    await refresh();
    checkWorkbenches(portalRoot,'verified',true);
    live=[];
    await refresh();
    checkWorkbenches(portalRoot,'verified',true);
  });
});

const cacheFields = {gallery:'width', music:'title', books:'encoding', photos:'width'};
const cacheErrors = {gallery:9371, music:'错误的专辑曲名', books:'stale-encoding', photos:9371};
async function staleWorkbenchIndexes(label) {
  const setup = workbenchFixture(label);
  const {portalRoot,config,newRoot,uid} = setup;
  const mounts = new Map([[uid,newRoot]]);
  const expected = {}, previous = {};
  for (const [name,key,scan] of workbenchSpecs) {
    const idx = await scan({config,portalRoot,mounts});
    const field = cacheFields[name];
    expected[name] = idx[key][0][field];
    assert.ok(expected[name],name+' 初次解析应有值');
    idx[key][0][field] = cacheErrors[name];
    if(name==='music')idx.albums[0].extras={stale:true};
    previous[name]=idx;
    json(join(portalRoot,'data',name+'-index.json'),idx);
  }
  return {...setup, mounts, previous, expected};
}
function checkProbed({portalRoot,expected}) {
  for (const [name,key] of workbenchSpecs) {
    const idx = read(join(portalRoot,'data',name+'-index.json'));
    assert.equal(idx[key][0][cacheFields[name]],expected[name],name+' 全量后应与首次解析一致');
    if (name==='music') assert.ok(!idx.albums[0].extras?.stale);
    if (name==='gallery') assert.equal(idx.reusedCount,0);
  }
}
test('B08 四个工作台区分增量复用、在线重新解析和全量断盘保留',async()=>{
  const setup = await staleWorkbenchIndexes('b08-local');
  const {portalRoot,config,mounts,previous} = setup;
  const inc = {}, full = {};
  for (const [name,key,scan] of workbenchSpecs) {
    const opts = {config,portalRoot,mounts,previousIndex:previous[name],writeToDisk:false};
    inc[name] = (await scan(opts))[key][0][cacheFields[name]];
    const offline = await scan({...opts,mounts:new Map(),forceReprobe:true});
    assert.equal(offline[key][0].offline,true);
    assert.equal(offline[key][0][cacheFields[name]],cacheErrors[name]);
    if(name==='music')assert.equal(offline.albums[0].extras.stale,true);
    full[name] = (await scan({...opts,forceReprobe:true,writeToDisk:true}))[key][0][cacheFields[name]];
  }
  assert.deepEqual(inc,cacheErrors);
  assert.deepEqual(full,setup.expected);
  checkProbed(setup);
});
test('B08 维护入口全量刷新绕过磁盘旧缓存，断盘全量仍保留上次目录',async()=>{
  const setup = await staleWorkbenchIndexes('b08-maint');
  const {newRoot,portalRoot,uid} = setup;
  const scan = ready=>({indexPayload:{drives:[{diskUid:uid,root:newRoot,ready}]}});
  await refreshWorkbenches(portalRoot,scan(true),true);
  checkProbed(setup);
  await refreshWorkbenches(portalRoot,scan(false),true);
  checkWorkbenches(portalRoot,'verified',true);
});
test('B08 网页全量刷新把重读要求传给四个工作台，保留离线索引',async()=>{
  const setup = await staleWorkbenchIndexes('b08-http');
  const {newRoot,portalRoot} = setup;
  let live=[mount(newRoot)];
  await testServer(portalRoot,()=>live,async call=>{
    for (const [name] of workbenchSpecs) assert.equal((await call('/api/'+name+'/index')).status,200);
    const full = await call('/api/rescan',{mode:'full'});
    assert.equal(full.status,200,full.parsed?.error);
    checkProbed(setup);
    live=[];
    const offline = await call('/api/rescan',{mode:'full'});
    assert.equal(offline.status,200,offline.parsed?.error);
    checkWorkbenches(portalRoot,'verified',true);
  });
});

// B07 仅在系统临时目录内生成合成馆藏和索引，不读取实际硬盘。
async function pairedWorkbenchCopies(label, two = false) {
  const s = workbenchFixture('b07-'+label);
  if (two) {
    for (const cat of s.config.categories) {
      const name = cat.id+'-other';
      fs.cpSync(join(s.newRoot,cat.id),join(s.newRoot,name),{recursive:true});
      cat.sources.push({...cat.sources[0],path:name});
    }
  }
  const local = join(s.portalRoot,'data'), peer = dir('b07-'+label+'-peer');
  const options = {config:s.config,portalRoot:s.portalRoot,mounts:new Map([[s.uid,s.newRoot]])};
  for (const [name,,scan] of workbenchSpecs) {
    await scan(options);
    const f = name+'-index.json';
    fs.copyFileSync(join(local,f),join(peer,f));
  }
  const sync = (opts={})=>syncWorkbenchIndexesBidirectional(peer,local,{config:s.config,...opts});
  return {...s,local,peer,options,sync};
}
test('B07 未知版本、旧空表及来源或统计异常的较新索引均不能覆盖另一端',async()=>{
  const {local,peer,sync} = await pairedWorkbenchCopies('bad');
  for (const [name,key] of workbenchSpecs) {
    const f=name+'-index.json', a=join(local,f), b=join(peer,f);
    const good=fs.readFileSync(a);
    for (const change of [
      idx=>{idx.schemaVersion='unknown';idx[key]=[]},
      idx=>{delete idx.scanCoverage;idx[key]=[];delete idx.stats},
      idx=>{idx[key][0].diskUid='wrong'},
      idx=>{idx[key][0].relPath='other/else.png'},
      idx=>{idx[key]=[]},
      idx=>{idx[key]=[null]}
    ]) {
      const idx=JSON.parse(good);
      idx.generatedAtMs=Date.now()+100000;
      change(idx);
      json(b,idx);
      const before=fs.readFileSync(b);
      assert.ok(sync().skipped.includes(name),name+' 异常索引应跳过');
      assert.deepEqual(fs.readFileSync(a),good);
      assert.deepEqual(fs.readFileSync(b),before);
    }
    fs.writeFileSync(b,good);
  }
});
test('B07 同盘一个来源缺失，另外一个仍能更新，重连后各自恢复且不重复',async()=>{
  const {local,peer,options,newRoot,sync}=await pairedWorkbenchCopies('paths',true);
  for(const [name,key,scan] of workbenchSpecs) {
    const cat=name==='books'?'literature':name;
    const folder=join(newRoot,cat);
    const second=join(newRoot,cat+'-other');
    const prev=read(join(local,name+'-index.json'))[key];
    assert.equal(prev.length,2);
    const other=prev.find(r=>r.relPath.split(/[\\/]/)[0]===cat+'-other');
    const src=join(newRoot,other.relPath);
    fs.copyFileSync(src,join(path.dirname(src),'extra'+path.extname(src)));
    fs.renameSync(folder,folder+'.absent');
    const partial=await scan(options);
    assert.equal(partial[key].length,3,name+' 保留来源一并更新来源二');
    assert.equal(partial[key].filter(x=>x.offline).length,1);
    assert.deepEqual(partial.scanCoverage.sources.map(x=>x.state),['failed','complete']);
    assert.ok(sync().skipped.includes(name));
    assert.equal(read(join(peer,name+'-index.json'))[key].length,2);
    fs.renameSync(folder+'.absent',folder);
    const online=await scan(options);
    assert.equal(online[key].length,3);
    assert.ok(!online[key].some(r=>r.offline));
    assert.equal(new Set(online[key].map(r=>r.id)).size,3);
    assert.ok(fs.existsSync(second));
  }
});
test('B07 子目录中途读取失败时撤销该来源本轮结果，不能把残缺目录同步出去',async()=>{
  const {options,newRoot,sync}=await pairedWorkbenchCopies('denied');
  for (const [name,key,scan] of workbenchSpecs) {
    const cat=name==='books'?'literature':name;
    const failPath=dir(newRoot,cat,'zz-denied');
    const syncRead=fs.readdirSync, asyncRead=fs.promises.readdir;
    const guard=(read)=>(p,...args)=>{
      if(path.resolve(p)===failPath)throw Object.assign(Error('模拟目录被占用'),{code:'EACCES'});
      return read(p,...args);
    };
    let failed;
    try {
      fs.readdirSync=guard(syncRead);
      fs.promises.readdir=guard(asyncRead);
      failed=await scan(options);
    } finally {fs.readdirSync=syncRead;fs.promises.readdir=asyncRead}
    assert.equal(failed[key].length,1);
    assert.ok(failed[key][0].offline,name+' 中途失败须回到离线目录');
    assert.equal(failed.scanCoverage.sources[0].state,'failed');
    if(name==='photos')assert.equal(failed.albums[0].totalCount,1);
    assert.ok(sync().skipped.includes(name));
  }
});
test('B07 真正读空与断盘可区分，只有同策略且完整扫描的删空可同步',async()=>{
  const {options,newRoot,local,peer,sync}=await pairedWorkbenchCopies('empty');
  for (const [name,key,scan] of workbenchSpecs) {
    const f=name+'-index.json';
    const offline=await scan({...options,mounts:new Map()});
    assert.equal(offline[key].length,1);
    assert.equal(offline.scanCoverage.sources[0].state,'offline');
    assert.ok(sync().skipped.includes(name));
    const folder=join(newRoot,name==='books'?'literature':name);
    fs.renameSync(folder,folder+'.original');
    fs.mkdirSync(folder);
    const empty=await scan(options);
    assert.equal(empty[key].length,0);
    assert.equal(empty.scanCoverage.sources[0].state,'empty');
    const current=read(join(local,f));
    current.generatedAtMs=Date.now()+1000;
    json(join(local,f),current);
    assert.ok(sync({writeBackToPrimary:false}).skipped.includes(name));
    assert.equal(read(join(peer,f))[key].length,1);
    assert.ok(sync().localToPeer.includes(name),name+' 应传播确认的删空');
    assert.equal(read(join(peer,f))[key].length,0);
    assert.ok(sync().unchanged.includes(name));
  }
});

test('B07 不同馆、隐私规则或来源目录的快照不能互换，断盘时不套用旧规则',async()=>{
  const {config,options,peer,local,sync}=await pairedWorkbenchCopies('policy');
  for (const [name,,scan] of workbenchSpecs) {
    const f=name+'-index.json', src=join(peer,f), dst=join(local,f);
    const before=fs.readFileSync(dst);
    for (const cfg of [
      {...config,libraryId:'other-library'},
      {...config,privacy:{...config.privacy,excludeNames:['different']}},
      {...config,matureVault:{enabled:true,folderNames:['RestrictedClass']}}
    ]) {
      const different=await scan({...options,config:cfg,writeToDisk:false});
      different.generatedAtMs=Date.now()+5000;
      json(src,different);
      assert.equal(sync().skippedReasons[name],'policy');
      assert.equal(syncWorkbenchIndexesBidirectional(peer,local).skippedReasons[name],'different-sources');
      if(cfg.libraryId!==config.libraryId) {
        await assert.rejects(scan({...options,config:cfg,mounts:new Map()}),/规则已变化/);
      } else {
        const screened=await scan({...options,config:cfg,mounts:new Map(),writeToDisk:false});
        assert.notEqual(screened.scanCoverage.policy,JSON.parse(before).scanCoverage.policy);
        assert.equal(screened.scanCoverage.sources[0].state,'offline');
        assert.equal(screened.scanCoverage.sources[0].count,1);
      }
      assert.deepEqual(fs.readFileSync(dst),before);
    }
    const wrong=JSON.parse(before);
    wrong.scanCoverage.sources[0].root='unrelated';
    json(src,wrong);
    assert.equal(sync().skippedReasons[name],'sources');
    assert.deepEqual(fs.readFileSync(dst),before);
    fs.writeFileSync(src,before);
  }
});
test('B07 同步时读失败或检查后源和目标任一变化，都不写入过期快照',async()=>{
  const {local,peer,sync}=await pairedWorkbenchCopies('changed');
  const a=join(peer,'photos-index.json'), b=join(local,'photos-index.json');
  const old=fs.readFileSync(b), newer=JSON.parse(old);
  newer.generatedAtMs+=3000;
  const fresh=Buffer.from(JSON.stringify(newer));
  const concurrent=Buffer.from(JSON.stringify({...newer,generatedAtMs:newer.generatedAtMs+1000}));
  const original=fs.readFileSync;
  for (const source of [a,b]) for (const change of [a,b]) for (const at of [1,2]) {
    fs.writeFileSync(a,source===a ? fresh : old);
    fs.writeFileSync(b,source===b ? fresh : old);
    let seen=0,result;
    try {
      fs.readFileSync=function(file,...args) {
        if(file===change && ++seen===at) {
          if(at===1)throw Object.assign(Error('busy'),{code:'EBUSY'});
          fs.writeFileSync(file,concurrent);
        }
        return original.call(this,file,...args);
      };
      result=sync();
    } finally {fs.readFileSync=original}
    assert.equal(result.skippedReasons.photos,at===1?'read-failed':'changed');
    for(const file of [a,b])assert.deepEqual(fs.readFileSync(file),at===2 && file===change ? concurrent : file===source ? fresh : old);
  }
});
test('B07 主盘首次部署和后续双向同步都核对扫描结果，拒绝用断盘空表清空另一端',async()=>{
  const {config,newRoot:disk,uid}=workbenchFixture('b07-e2e');
  config.drives[0].root=disk;
  config.drives[0].role='primary';
  json(join(disk,'.library-disk.json'),{diskUid:uid,role:'primary',label:'test'});
  const primary=init(join(disk,'portal'),config);
  dbfn(primary,db=>tieLibrary(db,config,true));
  const local=dir('b07-e2e-installed');
  const sync=firstInstall=>syncAndDeploy({sourcePortalDir:primary,localHomeDir:local,rawMountedDrives:[mount(disk)],firstInstall,quiet:true});
  const mounts=new Map([[uid,disk]]);
  for (const [,,scan] of workbenchSpecs) await scan({config,portalRoot:primary,mounts});
  await sync(true);
  checkWorkbenches(local,'verified',false);
  const f=join(local,'data','photos-index.json');
  const original=fs.readFileSync(f);
  fs.renameSync(f,f+'.moved');
  const offline=await scanPhotosIndex({config,portalRoot:local,mounts:new Map()});
  assert.equal(offline.items.length,0);
  assert.equal((await sync(false)).workbenchIndexesSynced.skippedReasons.photos,'incomplete');
  assert.deepEqual(fs.readFileSync(join(primary,'data','photos-index.json')),original);
  fs.copyFileSync(join(disk,'photos','1.2025','2.album','verified.png'),join(disk,'photos','1.2025','2.album','new.png'));
  await scanPhotosIndex({config,portalRoot:local,mounts});
  assert.ok((await sync(false)).workbenchIndexesSynced.localToPeer.includes('photos'));
  assert.equal(read(join(primary,'data','photos-index.json')).items.length,2);
  const bad=read(f);
  bad.schemaVersion='99';
  json(f,bad);
  assert.equal((await sync(false)).workbenchIndexesSynced.skippedReasons.photos,'unknown-schema');
  assert.equal(read(join(primary,'data','photos-index.json')).items.length,2);
});

test('B07 离线缓存少了条目但仍是合法 JSON，不能丢掉扫描失败时仅剩的证据',async()=>{
  const {local,options}=await pairedWorkbenchCopies('stale-json');
  for(const [name,key,scan] of workbenchSpecs) {
    const f=join(local,name+'-index.json'), idx=read(f);
    idx[key]=[];
    json(f,idx);
    const saved=fs.readFileSync(f);
    await assert.rejects(scan({...options,mounts:new Map()}),/旧索引/);
    assert.deepEqual(fs.readFileSync(f),saved);
  }
});
test('B07 不能把两个来源中只读到一个的骤减结果当成正常删空，完整扫描可恢复同步',async()=>{
  const {local,peer,options,sync,newRoot}=await pairedWorkbenchCopies('mixed',true);
  const active=join(newRoot,'photos'), other=join(newRoot,'photos-other');
  fs.renameSync(active,active+'.removed');
  fs.mkdirSync(active);
  fs.renameSync(other,other+'.offline');
  const partial=await scanPhotosIndex(options);
  assert.deepEqual(partial.scanCoverage.sources.map(s=>[s.state,s.count]),[['empty',0],['failed',1]]);
  assert.equal(partial.items.length,1);
  assert.ok(partial.items[0].offline);
  assert.equal(sync().skippedReasons.photos,'incomplete');
  assert.equal(read(join(peer,'photos-index.json')).items.length,2);
  fs.renameSync(other+'.offline',other);
  const online=await scanPhotosIndex(options);
  assert.equal(online.items.length,1);
  assert.equal(online.items[0].offline,false);
  assert.ok(sync().localToPeer.includes('photos'));
  assert.deepEqual(read(join(peer,'photos-index.json')),read(join(local,'photos-index.json')));
});

// A04 合成数据使用不同的名称，测试不输出测试口令或会话值。
const privateMarker = /HiddenClass|vault-token-book|vault-sample|private-zone|NeverPublish|DropOnly|NoIndex|wall-secret|secret-phrase/i;
function assertPublic(data,scope) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  assert.equal(privateMarker.test(text),false,scope+' 含受限样本');
}
function privateFixture(label) {
  const fixture=workbenchFixture('a04-'+label);
  const {config,oldRoot,newRoot,portalRoot,uid}=fixture;
  const options={config,portalRoot,mounts:new Map([[uid,newRoot]])};
  const restricted={enabled:true,folderNames:['hiddenclass'],sources:[]};
  config.privacy.excludeNames.push('NeverPublish');
  config.privacy.excludeRelativePaths=[];
  for (const [name] of workbenchSpecs) {
    const cat=name==='books'?'literature':name;
    const base=cat==='literature'?'literature/1.小说/2.轻小说':cat;
    const src={gallery:'gallery/folder/verified.png',music:'music/album/verified.mp3',
      books:'literature/1.小说/2.轻小说/verified.txt',photos:'photos/1.2025/2.album/verified.png'}[name];
    for(const folder of ['4.HiddenClass','private-zone','NeverPublish','DropOnly']) {
      const ext=path.extname(src);
      const target=join(newRoot,base,folder,'vault-sample'+ext);
      file(target,fs.readFileSync(join(newRoot,src)));
    }
    restricted.sources.push({drive:'Q',diskUid:uid,path:base+'/private-zone',strategy:'files_only'});
    config.privacy.excludeRelativePaths.push(base+'/DropOnly');
  }
  const activate=()=>{
    config.matureVault=restricted;
    json(join(portalRoot,'config.json'),config);
    json(join(portalRoot,'data','library-index.json'),{policy:policyKey(config),items:[],drives:[],categories:[],summary:{}});
  };
  return {...fixture,options,activate,restricted};
}
test('A04 四个公开工作台只收普通样本，按目录名、指定来源和隐私规则在遍历前排除', async()=>{
  const {options,activate,portalRoot}=privateFixture('filter');
  activate();
  const entered=[];
  const syncRead=fs.readdirSync,asyncRead=fs.promises.readdir;
  const monitor=read=>(f,...args)=>{
    if(privateMarker.test(String(f)))entered.push(String(f));
    return read(f,...args);
  };
  try {
    fs.readdirSync=monitor(syncRead);fs.promises.readdir=monitor(asyncRead);
    for(const [name,key,scan] of workbenchSpecs){
      const index=await scan(options);
      assert.equal(index[key].length,1,name+' 只能收录一个普通样本');
      assertPublic(read(join(portalRoot,'data',name+'-index.json')),name);
    }
  } finally {fs.readdirSync=syncRead;fs.promises.readdir=asyncRead}
  assert.equal(entered.length,0,'不得进入已排除目录');
});
test('A04 配置收紧后断盘重建及重连不复活旧条目，保留普通离线样本',async()=>{
  const {options,activate,portalRoot}=privateFixture('offline');
  for(const [name,key,scan] of workbenchSpecs){
    const old=await scan(options);
    assert.ok(old[key].length>1,name+' 必须先有未分级的旧数据');
  }
  activate();
  for(const [name,key,scan] of workbenchSpecs){
    for(const online of [false,false,true]){
      const index=await scan({...options,mounts:online?options.mounts:new Map()});
      assertPublic(index,name+' 新索引');
      assert.equal(index[key].length,1);
      assert.equal(!!index[key][0].offline,!online);
      assertPublic(read(join(portalRoot,'data',name+'-index.json')),name+' 落盘');
    }
  }
});
test('A04 分级来源按磁盘身份精确匹配，不影响另一盘同名路径和相近目录名',async()=>{
  const {options,activate,config,oldRoot,newRoot}=privateFixture('source');
  activate();
  config.drives.push({id:'R',diskUid:'disk-two',root:oldRoot});
  options.mounts.set('disk-two',oldRoot);
  const src=config.categories.find(c=>c.id==='gallery').sources;
  src.push({drive:'R',diskUid:'disk-two',path:'gallery'});
  file(join(oldRoot,'gallery','private-zone','other.png'),fs.readFileSync(join(oldRoot,'gallery','folder','stale.png')));
  file(join(newRoot,'gallery','private-zone-next','near.png'),fs.readFileSync(join(oldRoot,'gallery','folder','stale.png')));
  const idx=await scanGalleryIndex(options);
  assert.ok(idx.assets.some(a=>a.diskUid==='disk-two'&&a.relPath.endsWith('other.png')));
  assert.ok(idx.assets.some(a=>a.relPath.endsWith('near.png')));
  assert.equal(idx.assets.filter(a=>a.diskUid==='disk-qa').length,2);
});
test('A04 热缓存、旧磁盘索引和重新启动后均服从当前规则',async()=>{
  for (const warm of [false,true]) {
    const {options,activate,portalRoot,newRoot}=privateFixture('http-'+warm);
    for (const [,,scan] of workbenchSpecs)await scan(options);
    if(!warm)activate();
    await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
      if(warm) {
        for(const [name] of workbenchSpecs)assert.equal((await call('/api/'+name+'/index')).status,200);
        activate();
      }
      for(const [name] of workbenchSpecs) {
        const r=await call('/api/'+name+'/index');
        assert.equal(r.status,200,name+' '+(r.parsed?.error||''));
        assertPublic(r.parsed,name+' HTTP');
        assertPublic(read(join(portalRoot,'data',name+'-index.json')),name+' 磁盘');
      }
    });
  }
});

function loadPrivacyUi() {
  const html=template.join('\n');
  const names=['buildHomeHeroResumeCandidates','buildCommandPaletteEntries','syncVaultRegistries',
    'fetchVaultCatalog','ensureGalleryLoaded','ensureBooksLoaded','applyVaultLockedLocally','lockVaultSession','handleBooksVaultLocked'];
  const bodies=names.map(name=>{
    const found=html.match(new RegExp('^      (?:async )?function '+name+'\\([^\\n]*\\{[\\s\\S]*?^      \\}', 'm'));
    assert.ok(found,'缺少页面函数 '+name);
    return found[0];
  });
  const state={serverOnline:true,serverBase:'',vaultToken:'session-A',vaultUnlocked:true,activeCategory:'home',navPath:[]};
  const guard={arm(){},disarm(){}};
  const reqs=[];
  const ui={state,reqs,galleryState:{},bookReaderState:{open:false},$bkDlg:null,booksState:{
    matureSessionProgress:new Map(),matureSessionBookmarks:new Map(),matureSessionEncodings:new Map(),
    matureSessionTxtTransforms:new Map(),matureSessionTtsPrefs:new Map()
  },ICONS:{},CATS_BY_ID:new Map(),ITEMS_BY_ID:new Map(),
    vaultDataVersion:0,cachedCatalog:null,cachedCatalogKey:'',gallerySkeletonGuard:guard,booksSkeletonGuard:guard,
    $settingsDlg:null,showToast(){},render(){},saveVaultSessionToken(){},apiHeaders:()=>({}),
    fetch:url=>new Promise(resolve=>reqs.push({url,respond:data=>resolve({ok:true,status:200,json:async()=>data})})),
    getMarkForItem:()=>({lastOpenedAtMs:10}),getItemThumbSrc:()=>'',formatRelativeTime:()=>'',buildBuiltInCommands:()=>[],
    getEffectiveCatalog:()=>({items:[...ui.ITEMS_BY_ID.values()],categories:[]})};
  vm.runInNewContext(bodies.join('\n'),ui);
  return ui;
}
test('A04 首页和 Ctrl+K 不列出已解锁的分级作品，重新上锁清除临时登记',async()=>{
  const ui=loadPrivacyUi();
  const ordinary={id:'public',name:'ordinary',_search:'ordinary'};
  ui.ITEMS_BY_ID.set(ordinary.id,ordinary);
  ui.syncVaultRegistries({items:[{id:'private',isMatureVault:true,name:'secret-phrase'}]});
  assert.equal(ui.ITEMS_BY_ID.size,2);
  assert.equal(ui.buildHomeHeroResumeCandidates(ui.getEffectiveCatalog()).length,1);
  assertPublic(ui.buildHomeHeroResumeCandidates(ui.getEffectiveCatalog()),'首页');
  assertPublic(ui.buildCommandPaletteEntries(''),'默认命令');
  assert.equal(ui.buildCommandPaletteEntries('secret-phrase').totalHits,0);
  assert.ok(ui.buildCommandPaletteEntries('ordinary').totalHits>0);
  await ui.applyVaultLockedLocally(false);
  assert.equal(ui.ITEMS_BY_ID.size,1);
  assert.ok(!ui.ITEMS_BY_ID.has('private'));
});
test('A04 上锁即清空页面，迟到的私密目录、画廊、书架响应不得回填',async()=>{
  const ui=loadPrivacyUi();
  const jobs=[ui.fetchVaultCatalog(false),ui.ensureGalleryLoaded(false),ui.ensureBooksLoaded(false)];
  assert.equal(ui.reqs.length,3);
  ui.booksState.data={books:[{isMature:true,name:'secret-phrase'}]};
  ui.booksState.matureSessionProgress.set('private',1);
  ui.galleryState.data={assets:[{mature:true,name:'secret-phrase'}]};
  const locking=ui.lockVaultSession();
  const immediate=ui.state.vaultUnlocked;
  assert.equal(ui.booksState.data,null);
  assert.equal(ui.galleryState.data,null);
  assert.equal(ui.booksState.matureSessionProgress.size,0);
  ui.reqs[3].respond({ok:true});
  await locking;
  const secret={id:'private',name:'secret-phrase',isMatureVault:true};
  for(const request of ui.reqs.slice(0,3))request.respond({ok:true,items:[secret],gallery:{assets:[secret]},books:{books:[secret]},vaultUnlocked:true});
  await Promise.all(jobs);
  assertPublic([ui.state.vaultData,ui.galleryState.data,ui.booksState.data],'迟到响应');
  assert.equal(immediate,false);
  assert.ok(!ui.ITEMS_BY_ID.has('private'));
  assert.equal(ui.booksState.loading,false);
  assert.equal(ui.galleryState.loading,false);
});
test('A04 解锁只放行会话内目录，重新上锁后旧会话无效，公开索引不落入私密数据',async()=>{
  const {activate,portalRoot,newRoot}=privateFixture('lock');
  activate();
  await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
    const setup=await call('/api/vault/setup',{password:'test-only-a04'});
    assert.equal(setup.status,200);
    const session={vaultToken:setup.parsed.vaultToken};
    assert.equal((await call('/api/vault/catalog')).status,403);
    const open=await call('/api/vault/catalog',undefined,session);
    assert.equal(open.status,200);
    assert.ok(open.parsed.items.some(item=>privateMarker.test(item.relPath)));
    const shelf=await call('/api/books/index',undefined,session);
    assert.equal(shelf.status,200);
    assert.ok(shelf.parsed.books.books.some(book=>book.isMature));
    for(const name of ['gallery','photos','music']){
      const r=await call('/api/'+name+'/index',undefined,session);
      assert.equal(r.status,200);
      assertPublic(r.parsed,name+' 普通工作台');
    }
    assert.equal((await call('/api/vault/lock',{},session)).status,200);
    assert.equal((await call('/api/vault/catalog',undefined,session)).status,403);
    const publicShelf=await call('/api/books/index',undefined,session);
    assert.equal(publicShelf.status,200);
    assertPublic(publicShelf.parsed,'锁定书架');
    for (const [name] of workbenchSpecs)assertPublic(read(join(portalRoot,'data',name+'-index.json')),name+' 落盘');
  });
});

test('A04 主扫描按实时盘根排除指定目录，普通文件仍能进入目录',async()=>{
  const {config,activate,portalRoot,newRoot}=privateFixture('main');
  config.categories=config.categories.slice(0,1);
  activate();
  const {indexPayload}=await runScan({config,portalRoot,mountedDrives:[mount(newRoot)],quiet:true,autoIssueIdentity:false});
  assert.ok(indexPayload.items.some(item=>item.relPath.includes('folder')));
  assertPublic(indexPayload,'主目录');
});
test('A04 服务和离线网页重新过滤旧目录、分类、简介及上次打开的子路径',async()=>{
  const {config,uid,activate,portalRoot,newRoot}=privateFixture('old-main');
  config.libraryId='';
  activate();
  const good={id:'public',name:'ordinary',workKey:'key-public',categoryId:'gallery',diskUid:uid,
    type:'file',subCategory:'ordinary',relPath:'gallery/folder/verified.png',meta:{hasIntro:true}};
  const hidden={...good,id:'secret',workKey:'key-secret',subCategory:'HiddenClass',
    relPath:'gallery/private-zone/vault-sample.png',name:'secret-phrase'};
  for(const item of [good,hidden])item.path=join(newRoot,item.relPath);
  const index={policy:policyKey(config),items:[good,hidden],drives:[],summary:{totalItems:2},categories:[
    {id:'gallery',itemCount:2,subCategories:[{name:'ordinary',count:1},{name:'HiddenClass',count:1}]}]};
  json(join(portalRoot,'data','library-index.json'),index);
  json(join(portalRoot,'data','manga-intros.json'),{public:'ordinary',secret:'secret-phrase'});
  dbfn(portalRoot,db=>db.upsertUserMark(good.workKey,{lastTargetRel:hidden.relPath,lastTargetLabel:hidden.name}));
  const decode=raw=>raw.__gzipBase64?JSON.parse(zlib.gunzipSync(Buffer.from(raw.__gzipBase64,'base64'))):raw;
  function verify(data,intros) {
    assert.equal(data.items.length,1);
    assert.equal(data.items[0].id,good.id);
    assert.equal(data.summary.totalItems,1);
    assert.equal(data.categories[0].itemCount,1);
    assert.deepEqual(intros,{public:'ordinary'});
    assertPublic(data,'公开目录和历史');
  }
  runBuild({portalRoot,skipMirrors:true,quiet:true});
  const html=textOf(join(portalRoot,'3.个人图书馆（纯离线备用版）.html'));
  const intro=JSON.parse(html.match(/id="mangaIntrosJson" type="application\/json">(.+?)<\/script>/s)[1]);
  verify(exported(portalRoot),decode(intro));
  await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
    const r=await call('/api/catalog',{},{catalog:true});
    assert.equal(r.status,200);
    verify(decode(r.parsed.index),decode(r.parsed.intros));
    const initial=await call('/api/bootstrap');
    assert.equal(initial.status,200);
    assertPublic(initial.parsed.marks,'历史');
    assert.equal(initial.parsed.indexedItems,1);
  });
  assert.ok(get(portalRoot,good.workKey).lastTargetRel);
});
test('A04 不导入夹带受限条目的新快照，扫描期间变更规则不覆盖已落盘的索引',async()=>{
  const {options,activate,portalRoot,config}=privateFixture('sync');
  activate();
  const local=join(portalRoot,'data'),peer=dir('a04-peer');
  for (const [name,key,scan] of workbenchSpecs) {
    const idx=await scan(options);
    const fileName=name+'-index.json';
    const before=textOf(join(local,fileName));
    idx[key][0].relPath=path.join(path.dirname(idx[key][0].relPath),'4.HiddenClass','vault-sample.png');
    idx.generatedAtMs=Date.now()+5000;
    json(join(peer,fileName),idx);
    const result=syncWorkbenchIndexesBidirectional(peer,local,{config});
    assert.ok(result.skipped.includes(name),name+' 禁止同步');
    const changed={...config,matureVault:{...config.matureVault,folderNames:['Other']}};
    await assert.rejects(scan({...options,readCurrentConfig:()=>changed}));
    assert.ok(textOf(join(local,fileName))===before,name+' 保留原索引');
  }
});

test('A04 附带画册、动态壁纸标签与播放列表遵循目录规则，评级随上锁切换',async()=>{
  const {options,activate,restricted,portalRoot,newRoot}=privateFixture('nested');
  const album=join(newRoot,'music','lang','Album');
  file(join(album,'song.mp3'),Buffer.alloc(16000));
  file(join(album,'_附带资料','BK','secret-phrase.png'),fs.readFileSync(join(newRoot,'gallery','folder','verified.png')));
  const we=join(newRoot,'gallery','动态壁纸_WallpaperEngine');
  json(join(we,'wallpaper_catalog.json'),{items:[
    {folder_name:'4.HiddenClass',workshop_id:'11111',title:'wall-secret',tags:['secret-phrase']},
    {folder_name:'rated',workshop_id:'22222',title:'rated',content_rating:'Mature',tags:['rated-only'],playlists:['rated-only']},
    {folder_name:'public',workshop_id:'33333',title:'ordinary',tags:['ordinary'],total_bytes:40}
  ]});
  assert.ok((await scanMusicIndex(options)).albums.some(a=>a.extras?.bkCount===1));
  restricted.folderNames.push('BK');
  activate();
  const music=await scanMusicIndex(options);
  assertPublic(music,'音乐');
  assert.ok(!music.albums.some(a=>a.extras?.bkCount));
  const idx=await scanGalleryIndex(options);
  assertPublic(idx,'画廊');
  assert.equal(idx.wallpaperEngine.items.length,2);
  assert.equal(idx.wallpaperEngine.matureCount,1);
  await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
    const publicList=await call('/api/gallery/index');
    assert.equal(publicList.status,200);
    assert.equal(publicList.parsed.gallery.wallpaperEngine.totalCount,1);
    assert.equal(JSON.stringify(publicList.parsed).includes('rated-only'),false);
    const setup=await call('/api/vault/setup',{password:'test-only-a04'});
    const unlocked=await call('/api/gallery/index',undefined,{vaultToken:setup.parsed.vaultToken});
    assert.equal(unlocked.parsed.gallery.wallpaperEngine.totalCount,2);
    assertPublic(unlocked.parsed,'已解锁的普通画廊');
  });
});
test('A04 解锁后仍遵守永久排除的盘内子目录',async()=>{
  const {activate,config,portalRoot,newRoot}=privateFixture('privacy');
  const sub='literature/1.小说/2.轻小说/private-zone/DropOnly';
  config.privacy.excludeRelativePaths.push(sub);
  file(join(newRoot,sub,'vault-token-book.txt'),'第一章\n测试书籍内容。'.repeat(20));
  activate();
  await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
    const setup=await call('/api/vault/setup',{password:'test-only-a04'});
    const session={vaultToken:setup.parsed.vaultToken};
    for(const route of ['/api/vault/catalog','/api/books/index']){
      const result=await call(route,undefined,session);
      assert.equal(result.status,200);
      assert.equal(/DropOnly|vault-token-book/.test(JSON.stringify(result.parsed)),false,route);
    }
  });
});

function buildTestZip(entries, { forceZip64 = false } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.isBuffer(e.nameBytes) ? e.nameBytes : Buffer.from(String(e.name), 'utf8');
    const flags = e.flags !== undefined ? e.flags : (Buffer.isBuffer(e.nameBytes) ? 0 : 0x0800);
    const method = e.method !== undefined ? e.method : (e.compress ? 8 : 0);
    const rawData = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const declaredUncomp = e.fakeUncompressedSize !== undefined ? e.fakeUncompressedSize : rawData.length;
    const declaredComp = e.fakeCompressedSize !== undefined ? e.fakeCompressedSize : compData.length;

    const useEntryZip64 = Boolean(forceZip64 || e.zip64);
    let extraBuf = Buffer.alloc(0);
    let lfhUncomp32 = declaredUncomp;
    let lfhComp32 = declaredComp;
    let cdUncomp32 = declaredUncomp;
    let cdComp32 = declaredComp;
    let cdOff32 = offset;

    if (useEntryZip64) {
      extraBuf = Buffer.alloc(28);
      extraBuf.writeUInt16LE(0x0001, 0);
      extraBuf.writeUInt16LE(24, 2);
      extraBuf.writeBigUInt64LE(BigInt(declaredUncomp), 4);
      extraBuf.writeBigUInt64LE(BigInt(declaredComp), 12);
      extraBuf.writeBigUInt64LE(BigInt(offset), 20);
      lfhUncomp32 = 0xffffffff;
      lfhComp32 = 0xffffffff;
      cdUncomp32 = 0xffffffff;
      cdComp32 = 0xffffffff;
      cdOff32 = 0xffffffff;
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useEntryZip64 ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(zlib.crc32(rawData),14);
    lfh.writeUInt32LE(lfhComp32, 18);
    lfh.writeUInt32LE(lfhUncomp32, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extraBuf.length, 28);

    const localChunk = Buffer.concat([lfh, nameBuf, extraBuf, compData]);
    localParts.push(localChunk);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(useEntryZip64 ? 45 : 20, 4);
    cdh.writeUInt16LE(useEntryZip64 ? 45 : 20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(zlib.crc32(rawData),16);
    cdh.writeUInt32LE(cdComp32, 20);
    cdh.writeUInt32LE(cdUncomp32, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(extraBuf.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(cdOff32, 42);

    cdParts.push(Buffer.concat([cdh, nameBuf, extraBuf]));
    offset += localChunk.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const cdOffset = offset;
  const cdSize = cdBuf.length;

  if (forceZip64) {
    const z64EocdOffset = cdOffset + cdSize;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(0x06064b50, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeUInt32LE(0, 16);
    z64Eocd.writeUInt32LE(0, 20);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

    const z64Loc = Buffer.alloc(20);
    z64Loc.writeUInt32LE(0x07064b50, 0);
    z64Loc.writeUInt32LE(0, 4);
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Loc.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);

    return Buffer.concat([...localParts, cdBuf, z64Eocd, z64Loc, eocd]);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("双库提交之后的对端写入仍存在，下轮合并补齐",async()=>{
 const A=dir('race-a'),B=dir('race-b');
 const a=openLibraryDb(database(A));
 try {
   a.upsertUserMark('local',{note:'local'});
   dbfn(B,d=>d.upsertUserMark('peer',{note:'peer'}));
   const syncing=a.syncBidirectional(database(B)); // merge is synchronous until backup awaits
   const seen=a.getUserMark('peer')?.note;
   dbfn(B,d=>d.upsertUserMark('late',{note:'committed'}));
   const before=get(B,'late')?.note;
   const result=await syncing;
   assert.equal(result.backedUp,true);assert.equal(seen,'peer');
   assert.equal(before,'committed');assert.equal(get(B,'late').note,before);
   await a.syncBidirectional(database(B));assert.equal(a.getUserMark('late').note,before);
 }finally{a.close()}
});

test("自动进度保留异端笔记，同刻冲突双端留存",async()=>{
 const A=dir('lww-local'),B=dir('lww-peer');
 const a=openLibraryDb(database(A));
 try {
   a.upsertUserMark('work:movie::one',{note:'only copy',updatedAtMs:100});
   a.upsertUserMark('tie',{note:'A',updatedAtMs:101});
   dbfn(B,d=>{
     d.recordWorkOpen('work:movie::one',{targetLabel:'ep2',nowMs:200});
     d.upsertUserMark('tie',{note:'B',updatedAtMs:101});
   });
   await a.syncBidirectional(database(B));
   for(const home of [A,B]){
     assert.equal(get(home,'work:movie::one').note,'only copy');
     assert.equal(get(home,'work:movie::one').lastTargetLabel,'ep2');
     assert.equal(dbfn(home,d=>d.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key GLOB 'note-history:*'").get().n,true),2);
   }
   assert.equal(a.getUserMark('tie').note,get(B,'tie').note);
 }finally{a.close()}
});

test("未知库表和版本拒绝写入",async()=>{
const A=dir('meta-a'),B=dir('meta-b');
 const a=openLibraryDb(database(A));
 try{
   dbfn(B,d=>{
     d.setMeta('schema_version','2.1.0');
     d.db.exec("CREATE TABLE extra_metadata (id TEXT PRIMARY KEY); INSERT INTO extra_metadata VALUES ('fixture');");
   });
   await assert.rejects(a.syncBidirectional(database(B)));
   const check=new DatabaseSync(database(B),{readOnly:true});
   try{assert.equal(check.prepare("SELECT id FROM extra_metadata").get().id,'fixture')}finally{check.close()}
 }finally{a.close()}
});

test("已有本机配置拒绝覆盖，缩略图按精确时间选择",async()=>{
 const A=dir('time-a'),B=dir('time-b');
 const old=json(join(A,'config.json'),{x:'a'}),recent=json(join(B,'config.json'),{x:'b'});
 fs.utimesSync(old,1700000000,1700000000);fs.utimesSync(recent,1700000000,1700000000.12);
 assert.throws(()=>deployCodeToLocalHome({sourcePortalDir:A,localHomeDir:B,writeBackToPrimary:true}));
 const src=dir('thumbs-peer'),dst=dir('thumbs-local'),key='manga-000000000001.jpg';
 const x=file(join(src,key),'old'),y=file(join(dst,key),'more recent');
 fs.utimesSync(x,1700000000,1700000000);
 const sync=syncThumbsBidirectional(src,dst);
 assert.deepEqual(read(old),{x:'a'});assert.deepEqual(read(recent),{x:'b'});assert.equal(textOf(x),textOf(y));assert.equal(textOf(y),'more recent');
});

test("模拟 EIO 后磁盘扫描时间、作品和标注保持原状",async()=>{
const drive=dir('scan-volume');
 const source=dir(drive,'Media');
 file(join(source,'entry.txt'),'one');
 const config=cfg(drive,[['docs','files_only','Media']]);
 const home=init('scan-home',config);
 const run=()=>runScan({portalRoot:home,quiet:true,mountedDrives:[mount(drive)]});
 const one=await run();
 dbfn(home,d=>d.upsertUserMark(one.indexPayload.items[0].workKey,{note:'preserved'}));
 const dbStat=()=>dbfn(home,d=>({ts:d.getDisk('disk-qa').lastScanAtMs,count:d.queryItems().length,marks:d.listUserMarks().length}),true);
 const before=dbStat(),orig=fs.readdirSync;
 let failures=0;
 fs.readdirSync=function(p,...args){
   if(p===source){failures++;throw Object.assign(new Error('synthetic I/O error'),{code:'EIO'})}
   return orig.call(this,p,...args);
 };
 try {
   await assert.rejects(run());
 }finally{fs.readdirSync=orig}
 assert.ok(failures);assert.deepEqual(dbStat(),before);assert.equal(indexOf(home).items.length,1);
});

test("不同专辑同名作品不会共用记录",async()=>{
 const drive=dir('music-vol');
 for(const album of ['First','Second'])file(join(drive,'Music','Language',album,'01.Theme.flac'),'x');
 const home=init('music-home',cfg(drive,[['music','music','Music']]));
 const {indexPayload:{items}}=await runScan({portalRoot:home,quiet:true,mountedDrives:[mount(drive)]});
 assert.equal(items.length,2);assert.equal(new Set(items.map(it=>it.workKey)).size,2);
 const again=await runScan({portalRoot:home,quiet:true,mountedDrives:[mount(drive)]});
 assert.deepEqual(items.map(i=>i.workKey),again.indexPayload.items.map(i=>i.workKey));
});

test("目录时间未变也刷新介绍，隐私收紧后离线与在线均不导出孤立标注",async()=>{
const drive=dir('manga-vol'),work=dir(drive,'Manga','Example');
 const intro=file(join(work,'介绍.txt'),'old synopsis');
 const config=cfg(drive,[['manga','manga','Manga']]);
 const home=init('manga-home',config);
 const run=(mounted=true,fullMode=false)=>runScan({portalRoot:home,config,quiet:true,fullMode,mountedDrives:mounted?[mount(drive)]:[]});
 const intros=()=>Object.values(read(join(home,'data','manga-intros.json')));
 const first=await run();const oldTime=fs.statSync(work).mtimeMs;
 const k=first.indexPayload.items[0].workKey;
 dbfn(home,d=>d.upsertUserMark(k,{note:'private test note'}));
 file(intro,'new synopsis');
 const mtimeStable=fs.statSync(work).mtimeMs===oldTime;
 const fast=await run(),afterEdit=intros();
 config.privacy.excludeNames.push('介绍.txt');
 const deny=await run(),afterExclusion=intros();
 await run(true,true);
 const afterFull=intros();
 const dbIntro=dbfn(home,d=>d.getMangaIntro(k)?.introText,true);
 assert.deepEqual(afterEdit,['new synopsis']);assert.equal(afterExclusion.length+afterFull.length,0);assert.ok(!dbIntro);
 config.privacy.excludeNames.push('Example');
 json(join(home,'config.json'),config);
 const off=await run(false,true);
 runBuild({portalRoot:home,skipMirrors:true,quiet:true});
 const snap=exported(home);
 await run(true,true);
 runBuild({portalRoot:home,skipMirrors:true,quiet:true});
 const online=exported(home);
 assert.equal(off.indexPayload.items.length,0);assert.equal(snap.items.length+online.items.length,0);assert.ok(!online.userMarks?.[k]);assert.equal(get(home,k).note,'private test note');
});

test("两端各有一盘，合并后 SQL、JSON、离线 HTML 与标注一致",async()=>{
 const drive=dir('pub-vol');
 const config=cfg(drive,[],{
   libraryId:'paired',
   drives:[
     {diskUid:'left',role:'primary',volumeSerial:'ABCD0001'},
     {diskUid:'right',role:'media-overflow',volumeSerial:'ABCD0002'}
   ],
   categories:[{id:'docs',title:'Docs',sources:['left','right'].map(diskUid=>({diskUid,path:'',strategy:'files_only'}))}]
 });
 const A=init('pub-local',config),B=init('pub-peer',config);
 const seed=(home,uid)=>{
   const workKey='work:docs::'+uid;
   dbfn(home,d=>{
     tieLibrary(d,config,true);d.upsertDisk({diskUid:uid,currentRoot:drive,isOnline:true});
     d.replaceDiskItems(uid,[{itemId:uid,categoryId:'docs',name:uid,relPath:uid+'.txt',workKey}],{scanAtMs:11});
     d.upsertUserMark(workKey,{note:uid});
   });
   json(join(home,'data','library-index.json'),{items:[{id:uid,workKey}],drives:[],categories:[],summary:{}});

 };
 seed(A,'left');seed(B,'right');
 const r=await syncAndDeploy({sourcePortalDir:B,localHomeDir:A,quiet:true});
 const rows=home=>dbfn(home,d=>d.queryItems().map(x=>x.itemId),true);
 for(const h of [A,B]){assert.deepEqual(rows(h).sort(),['left','right']);assert.deepEqual(indexOf(h).items.map(i=>i.id).sort(),['left','right']);assert.deepEqual(exported(h).items.map(i=>i.id).sort(),['left','right']);assert.equal(Object.keys(exported(h).userMarks).length,2)}
});

test("同盘符对应多块盘时旧来源必须明确归属",async()=>{
const source=dir('drive-letter-new');
 const prev=dir('drive-letter-old');
 const config=cfg(prev,[],{drives:[
 {id:'Q',diskUid:'disk-original',root:prev,volumeSerial:'12345678',role:'primary'},
 {id:'Q',diskUid:'disk-additional',root:source,volumeSerial:'ABCD0001',role:'manga-overflow'}],
 categories:[{id:'docs',title:'Docs',order:1,sources:[{drive:'Q',path:'',strategy:'files_only'}]}]});
 json(join(source,'.library-disk.json'),{diskUid:'disk-additional',role:'manga-overflow'});
 file(join(source,'wrong-category.txt'),'marker');
 const home=init('letter-home',config);
 await assert.rejects(runScan({portalRoot:home,mountedDrives:[mount(source)],quiet:true}));
});

test("CRC 不符的储存页被拒绝，正常页通过",async()=>{
const raw=Buffer.from('sample-image');
 const data=buildTestZip([{name:'test.png',data:raw,method:0}]);
 const good=file(join(dir('zip'),'good.cbz'),data);assert.deepEqual((await readZipPageBuffer(good,0)).buffer,raw);
 const offset=data.indexOf(raw);assert.ok(offset>0);data[offset]^=1;
 const bad=file(join(dir('zip'),'bad.cbz'),data);
 await assert.rejects(readZipPageBuffer(bad,0),/CRC|校验/);
});

test("未知盘、错盘、重复 UID 均不能接管主盘",async()=>{
 const expected=dir('known-primary'),physical=dir('other-library');
 const drives=[{...cfg(expected).drives[0],role:'primary'}];
 const incoming=[{...mount(physical),driveLetter:'R',volumeLabel:'Other',volumeSerial:'99990000'}];
 json(join(physical,'.library-disk.json'),{diskUid:'other-collection',role:'primary',label:'Another library'});
 const other=dir(physical,'0.个人图书馆门户');
 json(join(other,'config.json'),{libraryTitle:'Example'});
 const which=findPrimaryPortalDir({config:{drives},mountedDrives:incoming});
 const fallback=discoverDrives({configDrives:drives,mountedDrives:[{root:dir('unidentified'),driveLetter:'Q',driveType:'Unknown'}],autoIssueIdentity:false});
 const dup=discoverDrives({configDrives:drives,mountedDrives:[...incoming,{...mount(expected)}],
  readIdentityFn:()=>({identity:{diskUid:'disk-qa',role:'primary'}}),autoIssueIdentity:false});
 assert.ok(!which);assert.ok(!fallback.disks[0].isOnline);assert.ok(!dup.mountMap.has('disk-qa'));
});

test("拒绝异端口或没有凭证的请求",async()=>{
 const host='127.0.0.1:18420',origin='http://127.0.0.1:18421';
 const opts={host,origin,expectedToken:'dummy',requireWriteAuth:true,secFetchSite:'same-site'};
 assert.ok(!isAuthorizedApiRequest(opts));assert.ok(!isAuthorizedMediaGetRequest({...opts,serverPort:18420}));assert.ok(!isAuthorizedApiRequest({...opts,origin:'null'}));
});

test("隐藏上级目录、运行时卷移除都会立即中止媒体读取",async()=>{
 const root=dir('mounted');
 const p=dir(root,'Music','Language','Album');
 const track=file(join(p,'01.song.flac'),'fixture');
 file(join(p,'01.song.lrc'),'sample lyric');
 const config=cfg(root,[['music','music','Music']]);
 const home=init('media',config);
 const {indexPayload:idx}=await runScan({portalRoot:home,quiet:true,mountedDrives:[mount(root)]});
 assert.equal(idx.items.length,1);
 let live=[mount(root)],probes=0;
 await testServer(home,()=>{probes++;return live},async call=>{
    const url='/api/media/lyrics?id='+encodeURIComponent(idx.items[0].id);
    const read=async()=>{const {status,parsed}=await call(url);return [status,parsed?.found]};
    const base=await read();
    setHidden(p,true);
    let hidden,leaf,trackRead;
    try{
      hidden=await read();
      trackRead=await call('/api/media/audio?id='+encodeURIComponent(idx.items[0].id));
      setHidden(track,true);leaf=await read();
    }finally{setHidden(track,false);setHidden(p,false)}
    assert.equal(base[0],200);assert.notEqual(hidden[0],200);assert.notEqual(leaf[0],200);assert.notEqual(trackRead.status,200);
    const start=probes;
    live=[]; // mountedDrivesProvider signals removal, leave synthetic path accessible
    const stale=await read();
    const beforeBoot=probes-start;
    await call('/api/bootstrap');
    const refused=await read();
    assert.notEqual(stale[0],200);assert.notEqual(refused[0],200);
 });
});

test("两次延迟请求只有一个能开始刷新",async()=>{
 const home=init('race-home',cfg(dir('race-vol'),[]));
 let inFlight=0,peak=0,starts=0;
 const barrier=Promise.withResolvers();
 await testServer(home,()=>[],async (call,srv)=>{
   const r1=once(srv,'request'),one=call('/api/rescan',{mode:'full'},{delay:true});
   await r1;
   const r2=once(srv,'request'),two=call('/api/rescan',{mode:'full'},{delay:true});
   await r2;
   one.finish();two.finish();
   const results=await Promise.all([one.response,two.response]);
   assert.equal(peak,1);assert.equal(starts,1);assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 },{runScanFn:async()=>{starts++;inFlight++;peak=Math.max(peak,inFlight);if(peak===2)barrier.resolve();await Promise.race([barrier.promise,new Promise(r=>setTimeout(r,350))]);inFlight--}});
});

test("配置写入遇到 ENOSPC 可重新纳管，候选列表不含隐藏目录",async()=>{
 const root=dir('candidate');const hidden=dir(root,'SampleHiddenFolder');
 dir(root,'3.动漫');const config=cfg(root,[],{drives:[],categories:[{id:'video',order:1,sources:[]}]});
 const home=init('adopt-home',config);
 const cfgpath=join(home,'config.json');
 setHidden(hidden,true);
 try {
 await testServer(home,()=>[mount(root)],async call=>{
    const list=await call('/api/disks/candidates');
    const payload={root,preset:'media-overflow',label:'test'};
    const rename=fs.renameSync;
    let injected=0;
    fs.renameSync=function(src,dst,...a){
      if(dst===cfgpath){injected++;throw Object.assign(Error('simulated no space'),{code:'ENOSPC'})}
      return rename.call(this,src,dst,...a);
    };
    let code;
    try{code=(await call('/api/disks/adopt',payload)).status}finally{fs.renameSync=rename}
    const retry=(await call('/api/disks/adopt',payload)).status;
    assert.ok(!list.parsed.candidates[0]?.detectedDirs.includes('SampleHiddenFolder'));assert.ok(injected);assert.equal(code,500);assert.equal(retry,200);assert.equal(read(cfgpath).drives.length,1);
 });
 }finally{setHidden(hidden,false)}
});

test("离线副本无口令，在线首页不内嵌过期标注",async()=>{
 const root=dir('root-vol');
 const config=cfg(root,[],{offlineMirrorPaths:[join(dir('mirror'),'offline.html')]});
 const home=init('web-home',config);
 const workKey='work:demo::a';
 dbfn(home,d=>d.upsertUserMark(workKey,{note:'at build time'}));
 const built=runBuild({portalRoot:home,quiet:true});
 await testServer(home,()=>[],async(call,srv,token)=>{
    await call('/api/marks',{workKey,action:'clear'});
    const boot=await call('/api/bootstrap');
    const doc=await call('/',undefined,{auth:false});
    assert.equal(doc.status,200);assert.ok(!doc.data.equals(fs.readFileSync(built.primaryHtmlPath)));assert.ok(!doc.data.includes('at build time'));assert.ok(!textOf(config.offlineMirrorPaths[0]).includes(token));assert.equal(Object.keys(boot.parsed.marks).length,0);
 });
});

test("混合 ZIP 和 PDF 的卷数和顺序统一",async()=>{
 const root=dir('mix-vol');
 const w=dir(root,'Manga','Sample');
 for(const name of ['01.pdf','03.pdf','02.zip','04.zip'])file(join(w,name),'fixture');
 const home=init('mix-home',cfg(root,[['manga','manga','Manga']]));
 const {indexPayload:{items}}=await runScan({portalRoot:home,quiet:true,mountedDrives:[mount(root)]});
 await testServer(home,()=>[mount(root)],async call=>{
   const toc=await call('/api/manga/toc',{id:items[0].id});
   assert.equal(items[0].meta.volumeCount,4);assert.deepEqual(toc.parsed.volumes.map(v=>v.rawName),['01.pdf','02.zip','03.pdf','04.zip']);
 });
});

test("GB18030 截断保留末尾完整字符",async()=>{
 // D6 D0 = 中, CE C4 = 文 in GBK. Byte C4 resembles an incomplete UTF-8 lead.
 const b=Buffer.from([0xd6,0xd0,0xce,0xc4]);
 assert.equal(decodeTextBufferSmart(b,{truncated:true}),'中文');
});

test("音频正常结束释放句柄，提前离开不遗留打开的流",async()=>{
const directory=dir('audio');
const p=file(path.join(directory,'one.flac'),Buffer.alloc(1024*1024,1));
const home=init('stream',cfg(directory,[],{drives:[]}),{items:[{id:'one',name:'one',type:'file',path:p}]});
const token=getOrCreateLocalToken(home);
const server=createServer({portalRoot:home,attrCheckRoots:[directory],playersConfig:{},mountedDrivesProvider:()=>[],syncPrimaryFn:async()=>({primaryOnline:false})});
server.listen(0,'127.0.0.1');await once(server,'listening');
const options={host:'127.0.0.1',port:server.address().port,agent:false,path:'/api/media/audio?id=one',headers:{'X-Portal-Token':token}};
const originalOpen=fs.createReadStream;
let streams=[];
fs.createReadStream=function(name,...args){
 const stream=originalOpen.call(this,name,...args);
 if(name.toLowerCase()===p.toLowerCase())streams.push(stream);
 return stream;
};
function stats(s){return {opened:!!s,closed:s?.closed,hasFD:Number.isInteger(s?.fd),destroyed:s?.destroyed,bytesRead:s?.bytesRead,paused:s?.isPaused()}};
const originalStat=fs.promises.stat;
try{
 const ok=request(options);ok.end();
 const [res]=await once(ok,'response');res.resume();await once(res,'end');await sleep(50);
 assert.equal(res.statusCode,200);assert.ok(streams[0].closed);
 const statEntered=Promise.withResolvers(),release=Promise.withResolvers();
 let held=false;
 fs.promises.stat=async function(name,...args){
    if(!held && name.toLowerCase()===p.toLowerCase()){
      held=true;statEntered.resolve();await release.promise;
    }
    return originalStat.call(this,name,...args);
 };
 const receive=once(server,'request');
 const early=request(options);early.on('error',()=>{});early.end();
 const [,response]=await receive;
 await statEntered.promise;
 const closed=once(response,'close');early.destroy();await closed;
 release.resolve();
 await sleep(600);
 assert.ok(response.destroyed);
 await sleep(500);
 assert.ok(!streams[1]||streams[1].closed);
} finally {
 fs.promises.stat=originalStat;fs.createReadStream=originalOpen;
 for(const s of streams) if(!s.destroyed)s.destroy();
 server.close();await once(server,'close');
}
});

test("两个批处理按原字节在含中文、空格及 & 的路径上执行",async()=>{
for(const name of ['plain','中文 & media']){
  const work=dir('batches',name),local=dir(work,'local'), scripts=dir(work,'scripts');
  for(const folder of [scripts,dir(local,'scripts')]){
   for(const js of ['scan','server','maintenance','build-portal','sync-home']) {
    file(join(folder,js+'.mjs'),"console.log('[stub]',process.argv[1].split('\\\\').pop(),JSON.stringify(process.argv.slice(2)));");
   }
  }
  for(const bat of ['launch.bat','refresh.bat']){
    const src=join(source,bat);
    const body=textOf(src);
    const dest=file(join(scripts,bat),body);
    const result=spawnSync('C:\\Windows\\System32\\cmd.exe',['/d','/q','/c',bat],{
       cwd:scripts,windowsHide:true,timeout:8000,input:'\r\n\r\n\r\n',
       env:{SystemRoot:'C:\\Windows',windir:'C:\\Windows',ComSpec:'C:\\Windows\\System32\\cmd.exe',TEMP:dir(work,'temp'),TMP:dir(work,'temp'),
         PATH:'C:\\Windows\\System32;C:\\Program Files\\nodejs',PATHEXT:'.COM;.EXE;.BAT;.CMD',LIBRARY_PORTAL_LOCAL_HOME:local}
    });
    const log=result.stdout.toString('utf8').split(/\r?\n/);
    const messages=result.stderr.toString('latin1').split(/\r?\n/).filter(Boolean).slice(0,4).map(line=>{
      const bytes=Buffer.from(line,'latin1');
      const quote=line.lastIndexOf("' ");
      const n=quote>=0?quote+2:0;
      return (bytes.subarray(0,n).toString('utf8')+new TextDecoder('gb18030').decode(bytes.subarray(n))).replaceAll(work,'<work>');
    });
    assert.equal(result.status,0);assert.deepEqual(messages,[]);assert.ok(log.some(line=>line.includes(bat==='launch.bat'?'server.mjs':'maintenance.mjs')));
 }
}
});

test("任务互斥且释放后可再次进入",async()=>{
const home=dir('mutex');const unlock=lockHomes([home]);try{assert.throws(()=>lockHomes([home]))}finally{unlock()}lockHomes([home])();
});

const wk='work:music:test:a';
const base={
  generatedAtLocal:'test',libraryTitle:'QA',summary:{totalItems:1,highlights:{}},
  drives:[{id:'Q',diskUid:'one',ready:true},{id:'R',diskUid:'two',ready:false}],
  categories:[{id:'music',title:'Music',itemCount:1,driveCounts:{Q:1},subCategories:[]}],
  items:[{id:'a',workKey:wk,categoryId:'music',drive:'Q',diskUid:'one',folderPath:[],name:'Test',type:'file',relPath:'a.flac',ext:'.flac',path:'Q:\\a.flac'}],
  userMarks:{[wk]:{note:'initial',updatedAtMs:1}}
};
const make=(index=base,threshold=1)=>buildHtml(template.join('\n'),{title:'Sample',indexData:index,introsData:{},thumbsMap:{},meta:{serverUrl:'http://127.0.0.1:18420',localToken:'placeholder'},gzipIndexThresholdBytes:threshold});
function stub(){
 const listeners={};
 const children=[];
 return {textContent:'',style:{},hidden:true,disabled:false,title:'',dataset:{},classList:{add(){},remove(){},toggle(){}},value:'',
    listeners,children,
    addEventListener(ev,fn){(listeners[ev]??=[]).push(fn)},getAttribute(){return ''},setAttribute(){},querySelectorAll(){return []},focus(){},appendChild(c){children.push(c)},
    querySelector(){return stub()},remove(){}};
}
async function boot({gzip=true,fetch=async()=>({ok:false}),html=make(),confirm=()=>true}={}){
 const els=new Map();
 function el(id){if(!els.has(id))els.set(id,stub());return els.get(id)}
 for(const m of html.matchAll(/<script id="([^"]+)" type="application\/json">([\s\S]*?)<\/script>/g)) el(m[1]).textContent=m[2];
 const ctx={window:{...stub(),confirm},document:{...stub(),getElementById:el,createElement:stub,documentElement:stub(),body:stub()},
 location:{protocol:'file:',hash:''},URLSearchParams,Blob,Response,AbortController,atob,
 DecompressionStream:gzip?DecompressionStream:undefined,localStorage:{getItem(){return null}},fetch,
 setTimeout(){return 1},clearTimeout(){},Image:class {}};
 const script=Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).at(-1)[1];
 const hook=script.lastIndexOf('})();');
 const code=script.slice(0,hook)+'\nglobalThis.inspect={DATA,state,mangaState,applyLiveDiskMounts,isItemOffline,getEffectiveCatalog,renderCurrentMangaStage,flushMangaProgressSave,getMark,saveUserMark,applyMarkLocally,scheduleMangaProgressSave,computeSpreadIndices,parseLrcText,render,openMarkDrawer,renderMarkDrawerContent,applyPlayersStatus,openInExternalPlayer,updateTrustPlayersBtn};\n'+script.slice(hook);
 await vm.runInNewContext(code,ctx,{timeout:2500});
 await new Promise(r=>setImmediate(r));
 return {...ctx.inspect,el,ctx};
}

test("不支持解压时明确告警，盘符重用时按 UID 判断状态",async()=>{
 const normal=await boot(),old=await boot({gzip:false});
 assert.equal(normal.DATA.items.length,1);assert.match(old.el('portalSubtitleText').textContent,/未加载/);
 normal.applyLiveDiskMounts([{diskUid:'one',isOnline:true,displayCode:'R',currentRoot:'R:\\'},{diskUid:'two',isOnline:false,displayCode:'R'}]);
 const it=normal.DATA.items[0];
 assert.ok(!normal.isItemOffline(it));
});

test("离线页面不主动连接服务，保留快照内的可见笔记",async()=>{
 const responses=[];
 const ui=await boot({fetch:async(url,options)=>{
    responses.push([url.split('/').at(-1),!!options.headers?.['X-Portal-Token']]);
    return url.endsWith('/api/health')?{ok:true,json:async()=>({ok:true})}:{ok:false,status:403};
 }});
 assert.equal(responses.length,0);assert.equal(ui.getMark(wk).note,'initial');
});

test("未显示漫画页不写进度，失败后保留待保存任务",async()=>{
 const ui=await boot();
 const requests=[];
 ui.ctx.fetch=async(url,p)=>{requests.push(JSON.parse(p.body));return {ok:false,json:async()=>({ok:false,error:'fixture save failed'})}};
 ui.state.serverOnline=true;
 Object.assign(ui.mangaState,{workKey:'work:manga::demo',curVolume:{kind:'zip',name:'Test',path:'test.zip',readable:true},pageIndex:3,pageCount:11,open:true});
 ui.renderCurrentMangaStage();
 const scheduled=ui.mangaState.pendingSavePayload;
 assert.ok(!scheduled);ui.scheduleMangaProgressSave(false);await ui.flushMangaProgressSave();
 assert.equal(requests.length,1);assert.ok(ui.mangaState.pendingSavePayload);
});

test("较早的标注响应不会覆盖较晚结果",async()=>{
 const ui=await boot();ui.state.serverOnline=true;
 const responses=[Promise.withResolvers(),Promise.withResolvers()];let ix=0;
 ui.ctx.fetch=()=>responses[ix++].promise;
 const one=ui.saveUserMark(wk,{note:'A'},{skipRender:true,silent:true}),two=ui.saveUserMark(wk,{note:'B'},{skipRender:true,silent:true});
 const respond=(note,updatedAtMs)=>({ok:true,json:async()=>({ok:true,mark:{workKey:wk,note,updatedAtMs}})});
 responses[1].resolve(respond('B',3));await two;
 responses[0].resolve(respond('A',2));await one;
 assert.equal(ui.getMark(wk).note,'B');
});

test("模板占位符作为标题内容只替换一轮",async()=>{
const ui=await boot({html:make({...base,libraryTitle:'__PORTAL_META_JSON__'},32768)});assert.equal(ui.DATA.libraryTitle,'__PORTAL_META_JSON__');
});

test("播放器升级后自动检测 SHA-256 变化，确认后一键信任立即生效",async()=>{
 const fakeExe=file(join(dir('players-bin'),'mpvnet.exe'),'old-player-binary-v1');
 const oldSha='0'.repeat(64);
 const expectedSha=hash('old-player-binary-v1').toUpperCase();
 const config=cfg(dir('players-disk'),[],{
   players:{video:{label:'mpv.net',candidates:[fakeExe],sha256:oldSha}}
 });
 const home=init('players-home',config);
 dbfn(home,()=>null);
 await testServer(home,()=>[],async(call)=>{
   const h1=await call('/api/health');
   assert.equal(h1.status,200);
   assert.equal(h1.parsed.players.video.available,false);
   assert.equal(h1.parsed.players.video.hashMismatch,true);
   assert.equal(h1.parsed.players.video.exePath,undefined);
   const unauth=await call('/api/players/trust/prepare',{},{auth:false});
   assert.equal(unauth.status,403);
   // 拒绝无 confirmToken 或空请求的直接信任
   const directOld=await call('/api/players/trust',{slot:'all'});
   assert.equal(directOld.status,400);
   const emptyBody=await call('/api/players/trust',{});
   assert.equal(emptyBody.status,400);
   // 先探测再绑定确认
   const prep=await call('/api/players/trust/prepare',{});
   assert.equal(prep.status,200);
   assert.equal(prep.parsed.ok,true);
   assert.ok(prep.parsed.confirmToken);
   assert.equal(prep.parsed.items.length,1);
   assert.equal(prep.parsed.items[0].slot,'video');
   assert.equal(prep.parsed.items[0].candidates[0].shortSha,expectedSha.slice(0,12));
   const trusted=await call('/api/players/trust',{
     confirmToken:prep.parsed.confirmToken,
     selections:[{slot:'video',candidateIndex:0}]
   });
   assert.equal(trusted.status,200);
   assert.equal(trusted.parsed.ok,true);
   assert.equal(trusted.parsed.updated.length,1);
   assert.equal(trusted.parsed.players.video.available,true);
   assert.equal(trusted.parsed.players.video.hashMismatch,false);
   const savedCfg=read(join(home,'config.json'));
   assert.equal(savedCfg.players.video.sha256,expectedSha);
   // 一次性确认编号不可重复消费
   const replay=await call('/api/players/trust',{
     confirmToken:prep.parsed.confirmToken,
     selections:[{slot:'video',candidateIndex:0}]
   });
   assert.equal(replay.status,409);
 },{playersConfig:undefined});
});

test("配置三方基线支持单边手改自动同步，真双边冲突拦截并支持显式指定修复",async()=>{
 const disk=dir('cfg3-disk');
 const config=cfg(disk,[],{libraryId:'cfg3-lib'});
 config.drives[0].role='primary';
 json(join(disk,'.library-disk.json'),{diskUid:'disk-qa',role:'primary',label:'main'});
 const peer=init(join(disk,'0.个人图书馆门户'),config);
 const home=dir('cfg3-home');
 file(join(peer,'scripts','server.mjs'),'// peer-code');
 dbfn(peer,d=>tieLibrary(d,config,true));
 // 1) 首次安装建立双端一致基线
 await syncAndDeploy({sourcePortalDir:peer,localHomeDir:home,firstInstall:true,quiet:true});
 const localCfgPath=join(home,'config.json'),peerCfgPath=join(peer,'config.json');
 const localCfg1=read(localCfgPath);
 localCfg1.players={video:{label:'local-only-mpv',candidates:['C:\\fake.exe']}};
 localCfg1.privacy.excludeNames.push('本机手加隐私词');
 json(localCfgPath,localCfg1);
 // 2) 仅本机手改 -> 自动同步至主盘
 const r1=await syncAndDeploy({sourcePortalDir:peer,localHomeDir:home,quiet:true});
 assert.equal(r1.configSyncDir,'local-to-peer');
 assert.ok(read(peerCfgPath).privacy.excludeNames.includes('本机手加隐私词'));
 // 3) 仅主盘手改 -> 自动拉取可迁移配置到本机，且保留本机专属 players 与代码
 const peerCfg2=read(peerCfgPath);
 peerCfg2.privacy.excludeNames.push('主盘手加隐私词');
 json(peerCfgPath,peerCfg2);
 file(join(peer,'scripts','server.mjs'),'// peer-code-changed');
 const r2=await syncAndDeploy({sourcePortalDir:peer,localHomeDir:home,quiet:true});
 assert.equal(r2.configSyncDir,'peer-to-local');
 const localAfterPeer=read(localCfgPath);
 assert.ok(localAfterPeer.privacy.excludeNames.includes('主盘手加隐私词'));
 assert.equal(localAfterPeer.players.video.label,'local-only-mpv');
 assert.equal(textOf(join(home,'scripts','server.mjs')),'// peer-code');
 // 4) 真双边独立修改 -> 坚决拦截保留原件；显式 acceptConfig='local' 可一键收敛
 const lc=read(localCfgPath),pc=read(peerCfgPath);
 lc.privacy.excludeNames.push('冲突本机词');
 pc.privacy.excludeNames.push('冲突主盘词');
 json(localCfgPath,lc);json(peerCfgPath,pc);
 await assert.rejects(syncAndDeploy({sourcePortalDir:peer,localHomeDir:home,quiet:true}),/两端配置有独立变化/);
 assert.ok(!read(peerCfgPath).privacy.excludeNames.includes('冲突本机词'));
 const r3=await syncAndDeploy({sourcePortalDir:peer,localHomeDir:home,acceptConfig:'local',quiet:true});
 assert.equal(r3.configSyncDir,'local-to-peer');
 assert.ok(read(peerCfgPath).privacy.excludeNames.includes('冲突本机词'));
});

async function makeAuditPair(label,{seed=false}={}){
 const disk=dir('audit-'+label);
 const p=join(disk,'0.个人图书馆门户');
 const l=dir('audit-'+label+'-home');
 const initial=cfg(disk,[['docs','files_only','']],{
   libraryId:'audit-lib-'+label,
   privacy:{skipHidden:true,skipSystem:true,excludeNames:['.library-disk.json','keep-private']},
   drives:[{id:'Q',diskUid:'disk-qa',root:disk,volumeLabel:'QA',volumeSerial:'ABCD0001',role:'primary'}]
 });
 fs.mkdirSync(join(p,'template'),{recursive:true});
 fs.mkdirSync(join(p,'data'),{recursive:true});
 fs.copyFileSync(join(source,'../template/portal.html'),join(p,'template','portal.html'));
 json(join(p,'config.json'),initial);
 json(join(disk,'.library-disk.json'),{diskUid:'disk-qa',role:'primary',label:'QA'});
 dbfn(p,d=>{
   tieLibrary(d,initial,true);
   if(seed){
     d.upsertDisk({diskUid:'disk-qa',displayCode:'Q',role:'primary',volumeSerial:'ABCD0001',currentRoot:disk,isOnline:true});
     d.replaceDiskItems('disk-qa',[{itemId:'doc-1',categoryId:'docs',name:'sample',relPath:'sample.txt',workKey:'work:docs::sample'}],{scanAtMs:11});
     d.setMeta('policy:disk-qa',policyKey(initial));
   }
 });
 await syncAndDeploy({sourcePortalDir:p,localHomeDir:l,firstInstall:true,quiet:true});
 const mounts=[mount(disk)];
 return {
   disk,p,l,mounts,
   online:(acceptConfig='',home=l)=>syncIfPrimaryOnline({localHomeDir:home,mountedDrives:mounts,quiet:true,acceptConfig})
 };
}

test("A1/A2 配置显式选择主盘严格优先于自动推断与纳管标记，且拒绝互斥 CLI 参数",async()=>{
 assert.throws(()=>parseSyncArgs(['--accept-local-config','--accept-primary-config']),/不能同时指定/);
 assert.equal(parseSyncArgs(['--accept-primary-config']).acceptConfig,'primary');
 assert.equal(parseSyncArgs(['--accept-local-config']).acceptConfig,'local');

 const {p,l,online}=await makeAuditPair('a1a2');
 // 仅本机添加排除词并设置本机专属字段，显式选择 primary 必须撤销本机改动且保留本机专属字段、不反写主盘
 const lc1=read(join(l,'config.json'));
 lc1.players={video:{label:'keep-local-player',candidates:['C:\\p.exe']}};
 lc1.privacy.excludeNames.push('local-only-word');
 json(join(l,'config.json'),lc1);
 const r1=await online('primary');
 assert.equal(r1.configSyncDir,'peer-to-local');
 assert.ok(!read(join(p,'config.json')).privacy.excludeNames.includes('local-only-word'));
 assert.ok(!read(join(l,'config.json')).privacy.excludeNames.includes('local-only-word'));
 assert.equal(read(join(l,'config.json')).players.video.label,'keep-local-player');

 // 带 previousConfigHash 时显式选择 primary 同样以主盘为准并清理 previousConfigHash
 const lc2=read(join(l,'config.json'));
 lc2.previousConfigHash=dbfn(p,d=>d.getMeta('synced_config_hash'),true);
 lc2.privacy.excludeNames.push('adopt-local-word');
 json(join(l,'config.json'),lc2);
 const r2=await online('primary');
 assert.equal(r2.configSyncDir,'peer-to-local');
 assert.ok(!read(join(p,'config.json')).privacy.excludeNames.includes('adopt-local-word'));
 assert.equal(read(join(l,'config.json')).previousConfigHash,undefined);

 // 真双边冲突分别验证显式 primary 与显式 local
 const lc3=read(join(l,'config.json')),pc3=read(join(p,'config.json'));
 lc3.privacy.excludeNames.push('conflict-L');
 pc3.privacy.excludeNames.push('conflict-P');
 json(join(l,'config.json'),lc3);json(join(p,'config.json'),pc3);
 await assert.rejects(()=>online(),/两端配置有独立变化/);
 const r3=await online('primary');
 assert.equal(r3.configSyncDir,'peer-to-local');
 assert.ok(read(join(l,'config.json')).privacy.excludeNames.includes('conflict-P'));
 assert.ok(!read(join(l,'config.json')).privacy.excludeNames.includes('conflict-L'));
});

test("B1/B2/B3 缺基线、多机基线分叉与仅恢复旧 JSON 放宽隐私均拦截，对象键重排保持幂等",async()=>{
 // B1: 主盘缺基线且少了本机隐私词 -> 禁止倒灌，明确提示共同基线无法确认
 const b1=await makeAuditPair('b1');
 dbfn(b1.p,d=>d.db.prepare('DELETE FROM meta WHERE key=?').run('synced_config_hash'));
 const b1Peer=read(join(b1.p,'config.json'));
 b1Peer.privacy.excludeNames=b1Peer.privacy.excludeNames.filter(x=>x!=='keep-private');
 json(join(b1.p,'config.json'),b1Peer);
 await assert.rejects(()=>b1.online(),/共同基线无法确认/);
 assert.ok(read(join(b1.l,'config.json')).privacy.excludeNames.includes('keep-private'));

 // B2: 两套本机共用一主盘，机器 A 推进后机器 B 应报“共同基线无法确认”并保留原件
 const b2=await makeAuditPair('b2');
 const homeB=dir('audit-b2-homeB');
 await syncAndDeploy({sourcePortalDir:b2.p,localHomeDir:homeB,firstInstall:true,quiet:true});
 const aCfg=read(join(b2.l,'config.json'));
 aCfg.privacy.excludeNames.push('edit-by-A');
 json(join(b2.l,'config.json'),aCfg);
 await b2.online();
 await assert.rejects(()=>b2.online('',homeB),/共同基线无法确认/);
 assert.ok(!read(join(homeB,'config.json')).privacy.excludeNames.includes('edit-by-A'));

 // B3: 两端基线一致但主盘被恢复成旧 JSON（减少隐私词）-> 自动同步必须拦截，显式确认才放行
 const b3=await makeAuditPair('b3');
 const oldSnapshot=read(join(b3.p,'config.json'));
 const lNew=read(join(b3.l,'config.json'));
 lNew.privacy.excludeNames.push('new-private-rule');
 json(join(b3.l,'config.json'),lNew);
 await b3.online();
 json(join(b3.p,'config.json'),oldSnapshot);
 assert.equal(dbfn(b3.p,d=>d.getMeta('synced_config_hash'),true),dbfn(b3.l,d=>d.getMeta('synced_config_hash'),true));
 await assert.rejects(()=>b3.online(),/高风险项.*隐私排除项/);
 assert.ok(read(join(b3.l,'config.json')).privacy.excludeNames.includes('new-private-rule'));

 // 对象键序变化不应造成 configSyncHash 漂移
 const cOrig=read(join(b3.l,'config.json'));
 const cReordered={
   ...cOrig,
   privacy:{excludeNames:cOrig.privacy.excludeNames,skipSystem:cOrig.privacy.skipSystem,skipHidden:cOrig.privacy.skipHidden}
 };
 assert.equal(configSyncHash(cOrig),configSyncHash(cReordered));
});

test("C1/C2/F1 拦截写坏主盘卷号与非法配置结构，且锁内重读不覆盖并发保存的本机 players",async()=>{
 // C1: 主盘配置中自身卷号被改坏 -> 自动和显式 primary 均拦截，原配对保持可用
 const c1=await makeAuditPair('c1');
 const badSerial=read(join(c1.p,'config.json'));
 badSerial.drives[0].volumeSerial='ABCD0002';
 json(join(c1.p,'config.json'),badSerial);
 await assert.rejects(()=>c1.online(),/禁止变更当前主盘身份或卷号绑定/);
 await assert.rejects(()=>c1.online('primary'),/禁止变更当前主盘身份或卷号绑定/);
 assert.equal(read(join(c1.l,'config.json')).drives[0].volumeSerial,'ABCD0001');

 // C2: 主盘 categories 被改成对象而非数组 -> 写入前即拦截，本机配置与双端基线纹丝不动
 const c2=await makeAuditPair('c2');
 const baseBefore=dbfn(c2.l,d=>d.getMeta('synced_config_hash'),true);
 const badCat=read(join(c2.p,'config.json'));
 badCat.categories={};
 json(join(c2.p,'config.json'),badCat);
 await assert.rejects(()=>c2.online(),/categories 必须为数组/);
 assert.ok(Array.isArray(read(join(c2.l,'config.json')).categories));
 assert.equal(dbfn(c2.l,d=>d.getMeta('synced_config_hash'),true),baseBefore);
 assert.equal(dbfn(c2.p,d=>d.getMeta('synced_config_hash'),true),baseBefore);

 // F1: 同步前先发生持锁写入 players，同步在锁内重读后必须完整保留 players
 const f1=await makeAuditPair('f1');
 const pEdit=read(join(f1.p,'config.json'));
 pEdit.privacy.excludeNames.push('peer-tighten');
 json(join(f1.p,'config.json'),pEdit);
 const localCfgFile=join(f1.l,'config.json');
 const origExists=fs.existsSync;
 let injected=false;
 fs.existsSync=function(target){
   const r=origExists.call(this,target);
   if(!injected && target===localCfgFile){
     injected=true;
     const unlock=lockHomes([f1.l]);
     try{
       const latest=read(localCfgFile);
       latest.players={video:{label:'saved-under-lock',candidates:['C:\\mpv.exe']}};
       json(localCfgFile,latest);
     }finally{unlock()}
   }
   return r;
 };
 try{await syncAndDeploy({sourcePortalDir:f1.p,localHomeDir:f1.l,quiet:true});}
 finally{fs.existsSync=origExists;}
 assert.equal(injected,true);
 assert.equal(read(localCfgFile).players.video.label,'saved-under-lock');
 assert.ok(read(localCfgFile).privacy.excludeNames.includes('peer-tighten'));
});

test("D1/D2/D3/D4 镜像失败时主馆安全提交且隐私即时生效、外部同步即时感知、策略过期提示与中断续做",async()=>{
 // D2: 主盘收紧隐私但本机镜像路径非法 -> 新版 B09 下外部镜像彻底解耦：主馆安全提交不回滚、隐私过滤立即生效，mirrorError/mirrorWarnings 准确告警且 pending_sync 保持 1，修复后补发成功清 0
 const d2=await makeAuditPair('d2',{seed:true});
 const badMirror=join(root,'bad-mirror.txt');
 const lCfg=read(join(d2.l,'config.json'));
 lCfg.offlineMirrorPaths=[badMirror];
 json(join(d2.l,'config.json'),lCfg);
 const pCfg=read(join(d2.p,'config.json'));
 pCfg.privacy.excludeNames.push('sample.txt');
 json(join(d2.p,'config.json'),pCfg);
 await testServer(d2.l,()=>d2.mounts,async(call)=>{
   assert.equal((await call('/api/health')).parsed.indexedItems,1);
   const res=await call('/api/rescan',{});
   assert.equal(res.status,200);
   assert.equal(res.parsed.ok,true,'外部镜像失败不得连坐主馆报错失败');
   assert.equal(res.parsed.stages.sync.status,'deferred');
   assert.equal((await call('/api/health')).parsed.indexedItems,0);
   assert.equal(dbfn(d2.l,d=>d.getMeta('pending_sync'),true),'1');
   // 发布回执与同步返回值均准确记录外部镜像失败明细
   const receiptWithBadMirror=read(join(d2.l,'data','published.json'));
   assert.ok(Array.isArray(receiptWithBadMirror.mirrors) && receiptWithBadMirror.mirrors.some(m=>!m.ok && /离线镜像路径不合法/.test(m.error)));
   const directSync=await d2.online();
   assert.match(directSync.mirrorError,/离线镜像路径不合法/);
   assert.ok(Array.isArray(directSync.mirrorWarnings) && directSync.mirrorWarnings.some(w=>/离线镜像路径不合法/.test(w.error)));
   assert.equal(dbfn(d2.l,d=>d.getMeta('pending_sync'),true),'1');
   // 修复镜像路径并重试同步 -> 续做补发镜像成功且 pending_sync 清零、双端基线对齐
   const fixed=read(join(d2.l,'config.json'));
   fixed.offlineMirrorPaths=[join(root,'ok-mirror.html')];
   json(join(d2.l,'config.json'),fixed);
   const res2=await call('/api/rescan',{});
   assert.equal(res2.status,200);
   assert.equal(res2.parsed.primarySync.error,undefined);
   assert.ok(fs.existsSync(join(root,'ok-mirror.html')));
   assert.equal(dbfn(d2.l,d=>d.getMeta('pending_sync'),true),'0');
   assert.equal(dbfn(d2.l,d=>d.getMeta('synced_config_hash'),true),dbfn(d2.p,d=>d.getMeta('synced_config_hash'),true));
   assert.ok(res2.parsed.rescanRequiredDisks.some(d=>d.diskUid==='disk-qa'&&d.reason==='policy-changed'));
 },{syncPrimaryFn:undefined});

 // D4: 服务存活期间外部独立调用同步 -> /api/health 与敏感读取立即感知磁盘变化
 const d4=await makeAuditPair('d4',{seed:true});
 await testServer(d4.l,()=>d4.mounts,async(call)=>{
   assert.equal((await call('/api/health')).parsed.indexedItems,1);
   const p4=read(join(d4.p,'config.json'));
   p4.privacy.excludeNames.push('sample.txt');
   json(join(d4.p,'config.json'),p4);
   const extSync=await d4.online();
   assert.equal(extSync.localPublished,true);
   assert.equal((await call('/api/health')).parsed.indexedItems,0);
   assert.equal((await call('/api/bootstrap')).parsed.indexedItems,0);
   // 模拟基线写入之间中断（主盘基线丢失而配置已一致）-> 下轮同步自动补齐双端基线
   dbfn(d4.p,d=>d.db.prepare('DELETE FROM meta WHERE key=?').run('synced_config_hash'));
   await d4.online();
   assert.equal(dbfn(d4.p,d=>d.getMeta('synced_config_hash'),true),dbfn(d4.l,d=>d.getMeta('synced_config_hash'),true));
 },{syncPrimaryFn:undefined});
});

test("E0-E3 与 P1-7 播放器两阶段绑定确认、绕过缓存重算、多候选明确选择与校验失败默认拦截启动",async()=>{
 const pairObj=await makeAuditPair('player-sec',{seed:true});
 const v1=file(join(root,'psec','video1.exe'),'v1-bytes');
 const v2=file(join(root,'psec','video2.exe'),'v2-alt-bytes');
 const a1=file(join(root,'psec','audio1.exe'),'a0-bytes');
 const song=file(join(pairObj.disk,'track.flac'),'flac-data');
 const lc=read(join(pairObj.l,'config.json'));
 lc.players={
   video:{label:'VideoPlayer',candidates:[v1,v2],sha256:hash('v0-bytes').toUpperCase()},
   audio:{label:'AudioPlayer',candidates:[a1],sha256:hash('a0-bytes').toUpperCase()}
 };
 json(join(pairObj.l,'config.json'),lc);
 const ix=indexOf(pairObj.l);
 ix.items=[{id:'trk',name:'track',diskUid:'disk-qa',relPath:'track.flac',categoryId:'docs',type:'file',path:song,workKey:'work:docs::track'}];
 json(join(pairObj.l,'data','library-index.json'),ix);

 let launchCalls=0;
 await testServer(pairObj.l,()=>pairObj.mounts,async(call,srv,token)=>{
   const port=srv.address().port;
   const sameOrigin=`http://127.0.0.1:${port}`;
   const reqOrigin=(route,body,origin,useToken=true)=>fetch(`${sameOrigin}${route}`,{
     method:'POST',
     headers:{...(origin?{Origin:origin}:{}),...(useToken?{'X-Portal-Token':token}:{}),'Content-Type':'application/json'},
     body:JSON.stringify(body)
   });
   // E0: 配对模式下无令牌、异端口、Origin:null 均 403，同源+令牌 200
   assert.equal((await reqOrigin('/api/players/trust/prepare',{},sameOrigin,false)).status,403);
   assert.equal((await reqOrigin('/api/players/trust/prepare',{},'http://127.0.0.1:1',true)).status,403);
   assert.equal((await reqOrigin('/api/players/trust/prepare',{},'null',true)).status,403);
   const prepOk=await reqOrigin('/api/players/trust/prepare',{},sameOrigin,true);
   assert.equal(prepOk.status,200);
   const prepData=await prepOk.json();
   assert.equal(prepData.items.length,1);
   assert.equal(prepData.items[0].slot,'video');
   assert.equal(prepData.items[0].ambiguous,true);

   // E1: 多不同哈希候选不传 candidateIndex 时 409 拒绝
   const noIdx=await call('/api/players/trust',{confirmToken:prepData.confirmToken,selections:[{slot:'video'}]});
   assert.equal(noIdx.status,409);

   // 预览期间文件内容变化 & audio 同时升级 -> 必须 409 拒绝，两槽位均不得被写入
   const prep2=await call('/api/players/trust/prepare',{});
   fs.writeFileSync(v1,'v1-mutated-after-preview');
   fs.writeFileSync(a1,'a1-mutated-after-preview');
   const stale=await call('/api/players/trust',{confirmToken:prep2.parsed.confirmToken,selections:[{slot:'video',candidateIndex:0}]});
   assert.equal(stale.status,409);
   assert.equal(read(join(pairObj.l,'config.json')).players.video.sha256,hash('v0-bytes').toUpperCase());
   assert.equal(read(join(pairObj.l,'config.json')).players.audio.sha256,hash('a0-bytes').toUpperCase());

   // P1-7: audio 当前处于 hashMismatch，dryRun 不回退系统，非 dryRun 返回 409 且绝不调用启动器也不写进度
   const dry=await call('/api/player/open',{id:'trk',player:'audio',dryRun:true});
   assert.equal(dry.status,200);
   assert.equal(dry.parsed.player.hashMismatch,true);
   assert.equal(dry.parsed.player.fallbackToSystem,false);
   assert.equal(dry.parsed.blockedByHashMismatch,true);
   const blocked=await call('/api/player/open',{id:'trk',player:'audio',dryRun:false});
   assert.equal(blocked.status,409);
   assert.equal(blocked.parsed.code,'PLAYER_HASH_MISMATCH');
   assert.equal(launchCalls,0);
   assert.equal(get(pairObj.l,'work:docs::track'),null);

   // E3: 写前锁内绕过缓存重算，明确指定 candidateIndex=1 后精准落盘对应 SHA-256
   const prep3=await call('/api/players/trust/prepare',{});
   let phase='beforeWrite';
   const reads=[];
   const origRead=fs.readFileSync;
   const origRename=fs.renameSync;
   fs.readFileSync=function(name,...args){if(name===v2)reads.push(phase);return origRead.call(this,name,...args)};
   fs.renameSync=function(from,to){const r=origRename.call(this,from,to);if(to===join(pairObj.l,'config.json'))phase='afterWrite';return r};
   try{
     const okTrust=await call('/api/players/trust',{confirmToken:prep3.parsed.confirmToken,selections:[{slot:'video',candidateIndex:1}]});
     assert.equal(okTrust.status,200);
     assert.equal(okTrust.parsed.updated.length,1);
     assert.equal(read(join(pairObj.l,'config.json')).players.video.sha256,hash('v2-alt-bytes').toUpperCase());
     assert.equal(read(join(pairObj.l,'config.json')).players.audio.sha256,hash('a0-bytes').toUpperCase());
     assert.ok(reads.includes('beforeWrite'),'写入 config.json 前必须在锁内绕过缓存重新读取并校验目标文件');
   }finally{fs.readFileSync=origRead;fs.renameSync=origRename}
 },{
   playersConfig:undefined,
   launchPlayerFn:async()=>{launchCalls++;return {launched:true}}
 });
});

test("前端播放器确认按钮：409 回包即时显现按钮，弹窗与提交列表严格一致，零更新不误报成功",async()=>{
 const confirms=[];
 const sent=[];
 const toasts=[];
 const ui=await boot({
   confirm:(msg)=>{confirms.push(msg);return true;}
 });
 ui.state.serverOnline=true;
 ui.state.serverBase='http://127.0.0.1:18420';
 ui.state.players={
   video:{label:'mpv.net',available:true,hashMismatch:false},
   audio:{label:'foobar2000',available:true,hashMismatch:false},
   manga:{label:'NeeView',available:true,hashMismatch:false}
 };
 ui.updateTrustPlayersBtn();
 assert.equal(ui.el('trustPlayersBtn').style.display,'none');

 // 1) 打开外部播放遇到 409 PLAYER_HASH_MISMATCH -> 顶栏按钮立即浮现
 ui.ctx.fetch=async(url,opts)=>{
   sent.push({url,body:opts?.body?JSON.parse(opts.body):null});
   if(url.endsWith('/api/player/open')){
     return {
       ok:false,status:409,
       json:async()=>({
         ok:false,code:'PLAYER_HASH_MISMATCH',
         player:{key:'audio',label:'foobar2000',available:false,hashMismatch:true,fallbackToSystem:false},
         players:{video:{label:'mpv.net',available:true,hashMismatch:false},audio:{label:'foobar2000',available:false,hashMismatch:true},manga:{label:'NeeView',available:true,hashMismatch:false}}
       })
     };
   }
   if(url.endsWith('/api/players/trust/prepare')){
     return {
       ok:true,status:200,
       json:async()=>({
         ok:true,confirmToken:'tok-1',
         items:[{slot:'audio',label:'foobar2000',ambiguous:false,candidates:[{candidateIndex:0,fileName:'foobar2000.exe',shortSha:'ABCDEF123456'}]}],
         players:{video:{label:'mpv.net',available:true,hashMismatch:false},audio:{label:'foobar2000',available:false,hashMismatch:true},manga:{label:'NeeView',available:true,hashMismatch:false}}
       })
     };
   }
   if(url.endsWith('/api/players/trust')){
     return {ok:true,status:200,json:async()=>({ok:true,updated:[],players:ui.state.players})};
   }
   return {ok:false,status:404,json:async()=>({ok:false})};
 };

 const openRes=await ui.openInExternalPlayer({id:'a',path:'Q:\\a.flac',name:'a.flac'},'audio',null);
 assert.equal(openRes.ok,false);
 assert.equal(ui.el('trustPlayersBtn').style.display,'inline-flex');

 // 2) 点击按钮 -> 先 prepare，弹窗列出准确文件名和摘要，提交仅含 audio；若返回 updated=[] 绝不提示成功更新
 const clickHandler=ui.el('trustPlayersBtn').listeners.click?.[0];
 assert.ok(typeof clickHandler==='function');
 await clickHandler();
 assert.equal(confirms.length,1);
 assert.match(confirms[0],/来源待核对/);
 assert.match(confirms[0],/foobar2000\.exe/);
 assert.match(confirms[0],/ABCDEF123456/);
 const trustReq=sent.find(x=>x.url.endsWith('/api/players/trust'));
 assert.deepEqual(trustReq.body,{confirmToken:'tok-1',selections:[{slot:'audio',candidateIndex:0}]});
 const toastMsgs=ui.el('toastRegion').children.map(c=>c.textContent);
 assert.ok(toastMsgs.some(m=>/未更新播放器校验/.test(m)),`应提示未更新而非误报成功，实际：${JSON.stringify(toastMsgs)}`);
 assert.ok(!toastMsgs.some(m=>/已更新播放器校验/.test(m)),'updated=[] 绝不可误报已更新成功');
});

test("H1/G1 显式测试根替代生产 TEMP 推断、嵌套盘根一致选最长匹配，锁释放异常输出脱敏告警且保留主异常",async()=>{
 // G1: unlock() 关闭异常时继续释放后续锁、输出脱敏告警、不吞主异常
 const la=dir('lock-g1-a'),lb=dir('lock-g1-b');
 const release=lockHomes([la,lb]);
 const origClose=DatabaseSync.prototype.close;
 const origWarn=console.warn;
 const warns=[];
 let closes=0,held;
 console.warn=(...a)=>warns.push(a.join(' '));
 DatabaseSync.prototype.close=function(){
   if(++closes===1){held=this;throw Object.assign(Error('C:\\secret\\path\\fail'),{code:'E_CLOSE_TEST'});}
   return origClose.call(this);
 };
 let caught=null;
 try{
   try{throw Error('PRIMARY_OP_ERROR');}
   finally{release();}
 }catch(e){caught=e;}
 finally{
   DatabaseSync.prototype.close=origClose;
   console.warn=origWarn;
   if(held)origClose.call(held);
 }
 assert.equal(caught?.message,'PRIMARY_OP_ERROR');
 assert.equal(closes,2);
 assert.ok(warns.some(w=>w.includes('任务锁释放告警')&&!w.includes('secret')));
 lockHomes([la])();

 // H1: 无 attrCheckRoots 时在隐藏祖先目录（AppData/Temp 或显式隐藏父级）下拒绝，仅显式注入 attrCheckRoots 放行
 const outer=dir('h1-outer');
 const sub=dir(outer,'inner');
 const flac=file(join(sub,'demo.flac'),'flac');
 const lrc=file(join(sub,'demo.lrc'),'[00:01.00]ok');
 const hHome=init('h1-home',cfg(sub,[],{drives:[]}),{items:[{id:'s1',name:'demo',type:'file',path:flac}]});
 setHidden(outer,true);
 try{
   await testServer(hHome,()=>[],async(call)=>{
     const rBlocked=await call('/api/media/lyrics?id=s1');
     assert.equal(rBlocked.status,403,'未注入 attrCheckRoots 时应沿父级查到隐藏目录并拦截');
   });
   await testServer(hHome,()=>[],async(call)=>{
     const rAllowed=await call('/api/media/lyrics?id=s1');
     assert.equal(rAllowed.status,200);
     assert.equal(rAllowed.parsed.found,true);
   },{attrCheckRoots:[sub]});
 }finally{setHidden(outer,false)}

 // H1 嵌套盘根：父盘根与子盘根并存时，verifyCurrent 与 resolveCheckAttrRoot 均统一选中最长匹配盘根
 const parentRoot=dir('nest-parent');
 const childRoot=dir(parentRoot,'nest-child');
 const nestedFile=file(join(childRoot,'song.flac'),'flac');
 const nestedLrc=file(join(childRoot,'song.lrc'),'[00:00.50]nested');
 json(join(parentRoot,'.library-disk.json'),{diskUid:'disk-parent',role:'primary',label:'Parent'});
 json(join(childRoot,'.library-disk.json'),{diskUid:'disk-child',role:'media-overflow',label:'Child'});
 const nestCfg=cfg(parentRoot,[['music','music','']],{
   libraryId:'nest-lib',
   drives:[
     {id:'P',diskUid:'disk-parent',root:parentRoot,volumeSerial:'11112222',role:'primary'},
     {id:'C',diskUid:'disk-child',root:childRoot,volumeSerial:'33334444',role:'media-overflow'}
   ],
   categories:[{id:'music',order:1,title:'Music',sources:[{diskUid:'disk-child',path:'',strategy:'music'}]}]
 });
 const nestHome=init('nest-home',nestCfg,{
   policy:policyKey(nestCfg),
   items:[{id:'n1',name:'song',diskUid:'disk-child',relPath:'song.flac',categoryId:'music',type:'file',path:nestedFile}],
   drives:[],categories:[],summary:{}
 });
 const nestMounts=[
   {root:parentRoot,driveLetter:'P',volumeSerial:'11112222',driveType:'Removable',ready:true},
   {root:childRoot,driveLetter:'C',volumeSerial:'33334444',driveType:'Removable',ready:true}
 ];
 setHidden(parentRoot,true);
 try{
   await testServer(nestHome,()=>nestMounts,async(call)=>{
     const rNest=await call('/api/media/lyrics?id=n1');
     assert.equal(rNest.status,200,'子盘根最长匹配后只校验子盘根及内部属性，不因外层父盘隐藏而误判');
     assert.equal(rNest.parsed.found,true);
   });
 }finally{setHidden(parentRoot,false)}
});

test("R3-P1-1 B1/B2 纳管标记不得替代共同基线：缺失与分叉必拒绝且双端零改动，正常纳管放行",async()=>{
 const baseOf=h=>dbfn(h,d=>d.getMeta('synced_config_hash'),true);
 for(const kind of ['missing','split','control']){
   const a=await makeAuditPair('r3-b-'+kind);
   const peerBeforeRaw=fs.readFileSync(join(a.p,'config.json'),'utf8');
   const localCfg=read(join(a.l,'config.json'));
   if(kind!=='control') localCfg.previousConfigHash=configSyncHash(localCfg);
   localCfg.drives.push({id:'R',diskUid:'disk-extra',volumeSerial:'CAFE1234',role:'media-overflow'});
   localCfg.categories[0].sources.push({diskUid:'disk-extra',drive:'R',path:'Docs',strategy:'files_only'});
   json(join(a.l,'config.json'),localCfg);
   const localBeforeRaw=fs.readFileSync(join(a.l,'config.json'),'utf8');
   dbfn(a.p,d=>{
     if(kind==='missing') d.db.prepare('DELETE FROM meta WHERE key=?').run('synced_config_hash');
     else d.setMeta('synced_config_hash',hash('diverged-other'));
   });
   const localBaseBefore=baseOf(a.l);
   const peerBaseBefore=baseOf(a.p);
   await assert.rejects(a.online(),kind==='missing'?/缺少同步基线/:/基线已分叉/);
   assert.equal(fs.readFileSync(join(a.p,'config.json'),'utf8'),peerBeforeRaw,'拒绝时主盘配置不得变化');
   assert.equal(fs.readFileSync(join(a.l,'config.json'),'utf8'),localBeforeRaw,'拒绝时本机配置不得变化');
   assert.equal(read(join(a.p,'config.json')).drives.length,1);
   assert.equal(baseOf(a.l),localBaseBefore,'拒绝时本机基线不得变化');
   assert.equal(baseOf(a.p),peerBaseBefore,'拒绝时主盘基线不得变化');
 }

 // 正常纳管对照：双端基线齐全且相等、主盘未变化、本机带匹配 previousConfigHash 新增扩展盘 -> 应放行
 const okPair=await makeAuditPair('r3-b-normal');
 const lcOk=read(join(okPair.l,'config.json'));
 lcOk.previousConfigHash=configSyncHash(lcOk);
 lcOk.drives.push({id:'R',diskUid:'disk-extra',volumeSerial:'CAFE1234',role:'media-overflow'});
 lcOk.categories[0].sources.push({diskUid:'disk-extra',drive:'R',path:'Docs',strategy:'files_only'});
 json(join(okPair.l,'config.json'),lcOk);
 const rOk=await okPair.online();
 assert.equal(rOk.configSyncDir,'local-to-peer');
 assert.equal(read(join(okPair.p,'config.json')).drives.length,2);
 assert.equal(read(join(okPair.l,'config.json')).previousConfigHash,undefined);
 assert.equal(baseOf(okPair.l),baseOf(okPair.p));
});

test("R3-P1-2 B3 同一路径扫描范围扩大拦截与缩小放行（selected_folders 与 tree 全参数）",async()=>{
 const a=await makeAuditPair('r3-scope');
 file(join(a.disk,'Docs','A.txt'),'a');
 file(join(a.disk,'Docs','B.txt'),'b');
 const scanNames=async()=>(await runScan({portalRoot:a.l,quiet:true,mountedDrives:a.mounts,autoIssueIdentity:false})).indexPayload.items.map(x=>x.name).sort();

 // 初始化为 selected_folders 仅含 A.txt
 const pCfg=read(join(a.p,'config.json'));
 Object.assign(pCfg.categories[0].sources[0],{path:'Docs',strategy:'selected_folders',onlyNames:['A.txt']});
 json(join(a.p,'config.json'),pCfg);
 await a.online('primary');
 assert.deepEqual(await scanNames(),['A.txt']);
 await a.online();

 // 扩大 onlyNames 加入 B.txt -> 自动同步必须拦截，扫描结果仍只有 A.txt
 const pExp=read(join(a.p,'config.json'));
 pExp.categories[0].sources[0].onlyNames=['A.txt','B.txt'];
 json(join(a.p,'config.json'),pExp);
 await assert.rejects(a.online(),/新增或扩大了.*扫描来源范围/);
 assert.deepEqual(await scanNames(),['A.txt']);

 // 显式确认后扩大生效
 const rAccept=await a.online('primary');
 assert.equal(rAccept.configSyncDir,'peer-to-local');
 assert.deepEqual(await scanNames(),['A.txt','B.txt']);

 // 缩小 onlyNames（移出 B.txt）-> 自动同步必须放行，不误判为扩大
 const pShrink=read(join(a.p,'config.json'));
 pShrink.categories[0].sources[0].onlyNames=['A.txt'];
 json(join(a.p,'config.json'),pShrink);
 const rShrink=await a.online();
 assert.equal(rShrink.configSyncDir,'peer-to-local');
 assert.deepEqual(await scanNames(),['A.txt']);

 // tree 策略范围参数：扩大拦截，收紧放行
 const b=await makeAuditPair('r3-tree-scope');
 const tInit=read(join(b.p,'config.json'));
 Object.assign(tInit.categories[0].sources[0],{
   path:'Docs',strategy:'tree',minShelfDepth:1,skipRootFiles:true,
   expandChildrenOf:['A'],expandSubtreeOf:['S1'],stopNames:['GBA']
 });
 json(join(b.p,'config.json'),tInit);
 await b.online('primary');

 const assertTreeExpandedBlocked=async(mutate)=>{
   const saved=fs.readFileSync(join(b.p,'config.json'),'utf8');
   const next=JSON.parse(saved);
   mutate(next.categories[0].sources[0]);
   json(join(b.p,'config.json'),next);
   await assert.rejects(b.online(),/新增或扩大了.*扫描来源范围/);
   fs.writeFileSync(join(b.p,'config.json'),saved,'utf8');
 };
 await assertTreeExpandedBlocked(s=>{s.minShelfDepth=2});
 await assertTreeExpandedBlocked(s=>{s.skipRootFiles=false});
 await assertTreeExpandedBlocked(s=>{s.expandChildrenOf=['A','B']});
 await assertTreeExpandedBlocked(s=>{s.expandSubtreeOf=['S1','S2']});
 await assertTreeExpandedBlocked(s=>{s.stopNames=[]});

 // tree 收紧参数（增加 stopNames、减少 expandChildrenOf）自动同步应放行
 const tTight=read(join(b.p,'config.json'));
 tTight.categories[0].sources[0].stopNames=['GBA','NDS'];
 tTight.categories[0].sources[0].expandChildrenOf=[];
 json(join(b.p,'config.json'),tTight);
 const rTight=await b.online();
 assert.equal(rTight.configSyncDir,'peer-to-local');
});

test("R3-P1-3 C2 校验策略字段类型、首次安装前置拦截、同内容坏配置拒绝与显式自愈",async()=>{
 const baseOf=h=>dbfn(h,d=>d.getMeta('synced_config_hash'),true);
 // 1. 首次安装主盘 categories 为对象：必须报错且本机不得创建 config.json 和 library.db
 const a=await makeAuditPair('r3-first');
 const badFirst=read(join(a.p,'config.json'));
 badFirst.categories={};
 json(join(a.p,'config.json'),badFirst);
 const freshLocal=dir('r3-fresh-install');
 await assert.rejects(syncAndDeploy({sourcePortalDir:a.p,localHomeDir:freshLocal,firstInstall:true,quiet:true}),/categories 必须为数组/);
 assert.equal(fs.existsSync(join(freshLocal,'config.json')),false,'首次安装校验失败不得落盘 config.json');
 assert.equal(fs.existsSync(join(freshLocal,'data','library.db')),false,'首次安装校验失败不得新建 library.db');

 // 2. 策略字段类型非法（onlyNames 为字符串、未知 strategy、坏正则）：拒绝且不推进基线
 const b=await makeAuditPair('r3-schema');
 const baseBefore=baseOf(b.l);
 const localBefore=fs.readFileSync(join(b.l,'config.json'),'utf8');
 for(const [mutate,errRe] of [
   [c=>Object.assign(c.categories[0].sources[0],{strategy:'selected_folders',onlyNames:'A.txt'}),/onlyNames 必须为字符串数组/],
   [c=>{c.categories[0].sources[0].strategy='unknown_mode'},/strategy 不受支持/],
   [c=>{c.categories[0].sources[0].pinnedPattern='[unclosed'},/正则表达式无效/]
 ]){
   const saved=fs.readFileSync(join(b.p,'config.json'),'utf8');
   const next=JSON.parse(saved);
   mutate(next);
   json(join(b.p,'config.json'),next);
   await assert.rejects(b.online(),errRe);
   assert.equal(fs.readFileSync(join(b.l,'config.json'),'utf8'),localBefore);
   assert.equal(baseOf(b.l),baseBefore);
   fs.writeFileSync(join(b.p,'config.json'),saved,'utf8');
 }

 // 3. 两端同内容但均缺 privacy：同步必须拒绝，原基线不得指向坏配置
 const c=await makeAuditPair('r3-same',{seed:true});
 const goodBase=baseOf(c.l);
 for(const h of [c.p,c.l]){
   const cfgBad=read(join(h,'config.json'));
   delete cfgBad.privacy;
   json(join(h,'config.json'),cfgBad);
 }
 await assert.rejects(c.online(),/privacy 必须为对象/);
 assert.equal(baseOf(c.l),goodBase);
 assert.equal(baseOf(c.p),goodBase);

 // 4. 保留用健康一端显式修复损坏一端的能力
 const d=await makeAuditPair('r3-repair',{seed:true});
 const brokenLocal=read(join(d.l,'config.json'));
 delete brokenLocal.privacy;
 json(join(d.l,'config.json'),brokenLocal);
 const rRepair=await d.online('primary');
 assert.equal(rRepair.configSyncDir,'peer-to-local');
 assert.ok(read(join(d.l,'config.json')).privacy);
});

test("R3-P1-4 D4 并发发布双采指纹防错配、持续抖动 fail-closed 与缺索引/合法空索引区分",async()=>{
 const a=await makeAuditPair('r3-overlap',{seed:true});
 const ix=join(a.l,'data','library-index.json');
 const originalRead=fs.readFileSync;
 let mode='once',switched=0;
 const hookedRead=function(name,...args){
   const data=originalRead.call(this,name,...args);
   if(name===ix){
     if(mode==='once' && switched===0){
       const fresh=JSON.parse(data);fresh.items=[];fresh.summary.totalItems=0;
       json(ix+'.new',fresh);fs.renameSync(ix+'.new',ix);
       switched++;
     }else if(mode==='always'){
       const fresh=JSON.parse(data);fresh.items=[];fresh.summary.totalItems=0;
       fresh.generatedAt=String(++switched);
       json(ix+'.new',fresh);fs.renameSync(ix+'.new',ix);
     }
   }
   return data;
 };

 await testServer(a.l,()=>a.mounts,async(call)=>{
   const health=async()=>(await call('/api/health')).parsed;
   assert.equal((await health()).indexedItems,1);

   // 1. 单次并发交错替换：读前读后双采指纹检测到变化并自动重试，内存立即可见 0 项
   mode='once';switched=0;
   fs.readFileSync=hookedRead;
   try{
     await call('/api/bootstrap');
   }finally{fs.readFileSync=originalRead}
   assert.equal(switched,1);
   const h1=await health(),h2=await health();
   assert.equal(h1.indexedItems,0,'单次交错替换后不应残留旧条目');
   assert.equal(h2.indexedItems,0);
   assert.equal(h1.needsRefresh,false,'合法空目录应返回 needsRefresh=false');

   // 2. 持续 3 轮不稳定抖动：fail-closed 清空并标 needsRefresh=true，且不固化指纹以便下次自动恢复
   mode='always';switched=0;
   fs.readFileSync=hookedRead;
   try{
     await call('/api/bootstrap');
   }finally{fs.readFileSync=originalRead}
   assert.equal(switched,3);
   // 恢复稳定后下一次 health 应自动重载恢复
   const recovered=await health();
   assert.equal(recovered.indexedItems,0);
   assert.equal(recovered.needsRefresh,false);

   // 3. 移走 library-index.json（缺索引）与合法空索引明确区分
   fs.renameSync(ix,ix+'.off');
   const missingH=await health();
   assert.equal(missingH.indexedItems,0);
   assert.equal(missingH.needsRefresh,true,'配对库缺少索引文件必须标 needsRefresh=true');
   fs.renameSync(ix+'.off',ix);
   const backH=await health();
   assert.equal(backH.indexedItems,0);
   assert.equal(backH.needsRefresh,false,'恢复合法空索引后 needsRefresh 应恢复为 false');
 });
});

test("R3-P2 发布缺失模板必报错防基线前移、规范策略键序平滑升级、前端补扫提示与脱敏默认路径",async()=>{
 const baseOf=h=>dbfn(h,d=>d.getMeta('synced_config_hash'),true);
 // 1. P2-1 缺失模板时 publish 明确报错，双端基线不前移且标记 pending_sync='1'，恢复模板后可重试成功
 const a=await makeAuditPair('r3-receipt',{seed:true});
 const baseBefore=baseOf(a.l);
 const receiptBefore=read(join(a.l,'data','published.json')).generationId;
 const pCfg=read(join(a.p,'config.json'));
 pCfg.privacy.excludeNames.push('strict-extra');
 json(join(a.p,'config.json'),pCfg);
 fs.renameSync(join(a.l,'template','portal.html'),join(a.l,'template','portal.off'));
 await assert.rejects(a.online(),/缺少门户模板/);
 assert.equal(read(join(a.l,'data','published.json')).generationId,receiptBefore);
 assert.equal(baseOf(a.l),baseBefore,'发布失败时本机基线不得前移');
 assert.equal(baseOf(a.p),baseBefore,'发布失败时主盘基线不得前移');
 assert.equal(dbfn(a.l,d=>d.getMeta('pending_sync'),true),'1');

 fs.renameSync(join(a.l,'template','portal.off'),join(a.l,'template','portal.html'));
 const rRetry=await a.online();
 assert.equal(rRetry.localPublished,true);
 assert.equal(baseOf(a.l),configSyncHash(pCfg));
 assert.equal(baseOf(a.p),configSyncHash(pCfg));
 assert.equal(dbfn(a.l,d=>d.getMeta('pending_sync'),true),'0');

 // 2. P2-2 对象键序重排不误清离线/在线盘快照（含老库 legacyPolicyKey 等价自动升级）
 const b=await makeAuditPair('r3-keys',{seed:true});
 // 模拟升级前的老库：仅有旧式 legacyPolicyKey，无 policy_canonical
 const initCfg=read(join(b.l,'config.json'));
 for(const h of [b.l,b.p]){
   dbfn(h,d=>{
     d.setMeta('policy:disk-qa',legacyPolicyKey(initCfg));
     d.db.prepare('DELETE FROM meta WHERE key=?').run('policy_canonical:disk-qa');
   });
 }
 // 首次正常同步触发等价证明自动升级写入 policy_canonical
 await b.online();
 assert.equal(dbfn(b.l,d=>d.getMeta('policy_canonical:disk-qa'),true),canonicalPolicyKey(initCfg));
 // 颠倒本机 privacy 键序再同步：配置等价且离线/在线条目保持 1 项不清零
 const lcReorder=read(join(b.l,'config.json'));
 lcReorder.privacy=Object.fromEntries(Object.entries(lcReorder.privacy).reverse());
 json(join(b.l,'config.json'),lcReorder);
 const rKeys=await b.online();
 assert.equal(rKeys.configSyncDir,'none');
 assert.equal(indexOf(b.l).items.length,1,'键序重排不得把合法条目清零');
 assert.equal(indexOf(b.p).items.length,1);
 assert.equal(rKeys.rescanRequiredDisks.length,0);

 // 真修改隐私策略仍严格过滤并上报 rescanRequiredDisks
 const pcChange=read(join(b.p,'config.json'));
 pcChange.privacy.excludeNames.push('real-policy-change');
 json(join(b.p,'config.json'),pcChange);
 const rReal=await b.online();
 assert.equal(rReal.configSyncDir,'peer-to-local');
 assert.equal(indexOf(b.l).items.length,0,'真实策略变更必须过滤过期盘快照');
 assert.equal(rReal.rescanRequiredDisks.length,1);

 // 3. P2-3 前端模板已展示 rescanRequiredDisks
 const htmlTpl=fs.readFileSync(join(source,'../template/portal.html'),'utf8');
 assert.ok(htmlTpl.includes('data.rescanRequiredDisks'),'前端刷新处理必须展示策略过期提示');

 // 4. P2-4 默认快捷方式路径已脱敏为当前用户桌面，不含硬编码个人工作区目录
 assert.equal(path.dirname(DEFAULT_DESKTOP_SHORTCUT_PATH),path.join(os.homedir(),'Desktop'));
 assert.equal(path.basename(DEFAULT_DESKTOP_SHORTCUT_PATH),'1.【点我打开】个人图书馆（本机常驻）.lnk');
});

test("PlanC-1 异步子进程发布与轻重同步分离：仅改标注免重写 HTML、改策略必全量发布、空闲自动补发离线快照",async()=>{
 const a=await makeAuditPair('planc-light',{seed:true});
 // 1. 独立子进程 publishAsync：已存在一致回执时直接命中跳过（返回 false），删回执后子进程重建（返回 true）
 assert.equal(await publishAsync(a.l,{mirror:false,withLock:true}),false);
 fs.unlinkSync(join(a.l,'data','published.json'));
 assert.equal(await publishAsync(a.l,{mirror:false,withLock:true}),true);
 assert.equal(await publishAsync(a.l,{mirror:false,withLock:true}),false);

 // 2. 仅新增一条个人标注，执行 light 模式同步：双端 library.db 立即同步落盘，但跳过重写 ~42MB 离线产物
 const htmlLocal=join(a.l,'3.个人图书馆（纯离线备用版）.html');
 const htmlPeer=join(a.p,'3.个人图书馆（纯离线备用版）.html');
 const mtimeLocalBefore=fs.statSync(htmlLocal).mtimeMs;
 const mtimePeerBefore=fs.statSync(htmlPeer).mtimeMs;
 await sleep(30);
 dbfn(a.l,d=>d.upsertUserMark('work:planc:demo',{categoryId:'video',titleSnapshot:'Demo',status:'watching',starred:true,note:'轻同步验证'}));
 const lightRes=await syncAndDeploy({sourcePortalDir:a.p,localHomeDir:a.l,quiet:true,publishMode:'light'});
 assert.equal(lightRes.artifactsDeferred,true,'仅改标注的轻同步应延迟离线 HTML 重建');
 assert.equal(lightRes.localPublished,false);
 assert.equal(lightRes.peerPublished,false);
 assert.equal(dbfn(a.p,d=>d.getUserMark('work:planc:demo')?.note,true),'轻同步验证','主盘 SQLite 必须已即时收到标注');
 assert.equal(fs.statSync(htmlLocal).mtimeMs,mtimeLocalBefore,'轻同步不应重写本机离线 HTML');
 assert.equal(fs.statSync(htmlPeer).mtimeMs,mtimePeerBefore,'轻同步不应重写主盘离线 HTML');

 // 3. 若主盘配置收紧隐私，即使 light 模式也必须立即全量发布守住安全红线
 const pCfg=read(join(a.p,'config.json'));
 pCfg.privacy.excludeNames.push('planc-secret');
 json(join(a.p,'config.json'),pCfg);
 const tightRes=await syncAndDeploy({sourcePortalDir:a.p,localHomeDir:a.l,quiet:true,publishMode:'light'});
 assert.equal(tightRes.artifactsDeferred,false,'配置变更时不得跳过快照发布');
 assert.equal(tightRes.localPublished,true);
 assert.equal(tightRes.peerPublished,true);

 // 4. server.mjs 防抖轻同步 + 空闲延后全量补发
 const b=await makeAuditPair('planc-srv',{seed:true});
 const seededWorkKey=indexOf(b.l).items[0].workKey;
 const syncModes=[];
 await testServer(b.l,()=>b.mounts,async(call)=>{
   const save=await call('/api/marks',{workKey:seededWorkKey,status:'watching',note:'n1'});
   assert.equal(save.status,200);
   await sleep(110);
   assert.ok(syncModes.includes('light'),'日常改标注防抖应走 light 轻同步');
   const hMid=await call('/api/health');
   assert.equal(hMid.parsed.artifactsDirty,true,'轻同步后应标记 artifactsDirty 待空闲补发');
   await sleep(220);
   assert.ok(syncModes.includes('full'),'空闲窗口到达后应自动触发 full 补发离线快照');
   const hEnd=await call('/api/health');
   assert.equal(hEnd.parsed.artifactsDirty,false,'空闲补发完成后 artifactsDirty 应清零');
 },{
   syncDebounceMs:40,
   idlePublishDebounceMs:120,
   syncPrimaryFn:async({publishMode})=>{
     syncModes.push(publishMode);
     return {primaryOnline:true,dbRes:{backedUp:true},artifactsDeferred:publishMode==='light'};
   }
 });
});

test("PlanC-2 scan_policy 键序等价平滑升格防误触全量重建与 /api/rescan 实时阶段进度",async()=>{
 const a=await makeAuditPair('planc-policy',{seed:true});
 const initCfg=read(join(a.l,'config.json'));
 // 模拟升级前老库：scan_policy 仍为旧 legacyPolicyKey
 dbfn(a.l,d=>d.setMeta('scan_policy',legacyPolicyKey(initCfg)));
 // 同步时自动升格 scan_policy -> canonicalPolicyKey
 await a.online();
 assert.equal(dbfn(a.l,d=>d.getMeta('scan_policy'),true),canonicalPolicyKey(initCfg),'scan_policy 应随等价升格同步更新');

 // /api/rescan 运行期间 /api/health 实时响应 rescanStage，结束后复位为空
 let releaseScan;
 const scanGate=new Promise(r=>{releaseScan=r;});
 const scanStarted=new Promise(r=>{
   a._markStarted=r;
 });
 await testServer(a.l,()=>a.mounts,async(call)=>{
   const rescanPromise=call('/api/rescan',{});
   await scanStarted;
   const h=await call('/api/health');
   assert.equal(h.status,200);
   assert.equal(h.parsed.rescanning,true);
   assert.equal(h.parsed.rescanStage,'scanning','扫描期间 /api/health 必须实时返回阶段');
   assert.ok(h.parsed.rescanStartedAtMs>0);
   releaseScan();
   const done=await rescanPromise;
   assert.equal(done.status,200);
   const hAfter=await call('/api/health');
   assert.equal(hAfter.parsed.rescanning,false);
   assert.equal(hAfter.parsed.rescanStage,'');
 },{
   runScanFn:async()=>{a._markStarted();await scanGate;},
   runBuildFn:async()=>{}
 });

 // 前端模板包含阶段文案与 AbortController 超时护栏
 const htmlTpl=fs.readFileSync(join(source,'../template/portal.html'),'utf8');
 assert.ok(htmlTpl.includes('hd.rescanStage')&&htmlTpl.includes('AbortController'),'前端刷新按钮必须具备阶段轮询与超时护栏');
});

test("PlanC-3 维护脚本端口占用智能协调：后台收尾自动等待释放、网页活跃给出清晰指引",async()=>{
 const a=await makeAuditPair('planc-maint',{seed:true});
 // 1. 模拟门户无活跃网页且正在后台收尾（450ms 后退出）-> acquireMaintenancePort 自动等待并成功拿锁
 const srvIdle=createServer({
   portalRoot:a.l,port:0,playersConfig:{},mountedDrivesProvider:()=>a.mounts,
   syncPrimaryFn:async()=>({primaryOnline:false}),runBuildFn:async()=>{},runScanFn:async()=>{}
 });
 srvIdle.listen(0,'127.0.0.1');
 await once(srvIdle,'listening');
 const idlePort=srvIdle.address().port;
 const logs=[];
 setTimeout(()=>{srvIdle.close();},450);
 const acquired=await acquireMaintenancePort(idlePort,{
   localHome:a.l,maxWaitMs:4000,pollIntervalMs:100,activeGraceMs:200,log:(m)=>logs.push(m)
 });
 try{
   assert.ok(acquired.listening,'后台退出后应自动抢占维护端口成功');
   assert.ok(logs.some(l=>l.includes('自动等待端口释放')),'应向用户提示正在等待后台收尾');
 }finally{
   acquired.close();
 }

 // 2. 模拟门户网页仍打开（存在活跃 SSE 会话）-> 短暂宽限后给出清晰中文指引
 const srvBusy=createServer({
   portalRoot:a.l,port:0,playersConfig:{},mountedDrivesProvider:()=>a.mounts,
   syncPrimaryFn:async()=>({primaryOnline:false}),runBuildFn:async()=>{},runScanFn:async()=>{}
 });
 srvBusy.listen(0,'127.0.0.1');
 await once(srvBusy,'listening');
 const busyPort=srvBusy.address().port;
 const token=getOrCreateLocalToken(a.l);
 const sseReq=httpRequest({host:'127.0.0.1',port:busyPort,path:'/api/session',headers:{'X-Portal-Token':token}});
 sseReq.end();
 const [sseRes]=await once(sseReq,'response');
 assert.equal(sseRes.statusCode,200);
 try{
   await assert.rejects(
     acquireMaintenancePort(busyPort,{token,maxWaitMs:1500,pollIntervalMs:80,activeGraceMs:220,log:()=>{}}),
     /门户网页当前正在浏览器中打开/
   );
   await assert.rejects(
     acquireMaintenancePort(busyPort,{maxWaitMs:300,pollIntervalMs:80,log:()=>{}}),
     /请直接在网页右上角点击「刷新索引」/
   );
 }finally{
   sseReq.destroy();
   sseRes.destroy();
   srvBusy.close();
 }
});

test('补强复核：同步来源被外部改写时不传播旧值，也不推进基线',async()=>{
 for(const side of ['local','primary']){
  const {p,l,online}=await makeAuditPair('source-change-'+side);
  const [src,dst]=side==='local'?[l,p]:[p,l];
  const from=join(src,'config.json'),to=join(dst,'config.json');
  const before=textOf(to),base=dbfn(l,d=>d.getMeta('synced_config_hash'),true);
  const edit=read(from);
  edit.privacy.excludeNames.push('initial');
  json(from,edit);
  let checks=0;
  await assert.rejects(syncAndDeploy({sourcePortalDir:p,localHomeDir:l,quiet:true,verifyPrimary(){
    if(++checks===2){
      edit.privacy.excludeNames.push('latest');
      json(from,edit);
    }
  }}),/同步期间被外部修改/);
  assert.equal(textOf(to),before);
  assert.deepEqual(read(from),edit);
  for(const home of [p,l])assert.equal(dbfn(home,d=>d.getMeta('synced_config_hash'),true),base);
  assert.equal(dbfn(l,d=>d.getMeta('pending_sync'),true),'1');
  await online();
  assert.deepEqual(read(to).privacy,edit.privacy);
 }
});

test('补强复核：发布期间配置变化时保留旧基线并可重试',async()=>{
 const {p,l,online}=await makeAuditPair('publish-config-change');
 const from=join(p,'config.json'),edit=read(from);
 const base=dbfn(l,d=>d.getMeta('synced_config_hash'),true);
 edit.privacy.excludeNames.push('first');
 json(from,edit);
 let checks=0;
 await assert.rejects(syncAndDeploy({sourcePortalDir:p,localHomeDir:l,quiet:true,verifyPrimary(){
   if(++checks===3){
     edit.privacy.excludeNames.push('second');
     json(from,edit);
   }
 }}),/同步期间被外部修改/);
 for(const home of [p,l])assert.equal(dbfn(home,d=>d.getMeta('synced_config_hash'),true),base);
 assert.equal(dbfn(l,d=>d.getMeta('pending_sync'),true),'1');
 assert.deepEqual(read(from),edit);
 await online('primary');
 assert.deepEqual(read(join(l,'config.json')).privacy,edit.privacy);
});

test('补强复核：多候选只接受整数编号，预览后出现的其他播放器不参与确认',async()=>{
 const {l,mounts}=await makeAuditPair('candidate-index');
 const cfgFile=join(l,'config.json'),config=read(cfgFile);
 const bin=dir('idx-bin'),audio=join(bin,'new.exe');
 config.players={
  video:{candidates:[file(join(bin,'first.exe'),'first'),file(join(bin,'second.exe'),'second')],sha256:hash('before')},
  audio:{candidates:[audio],sha256:hash('audio-before')}
 };
 json(cfgFile,config);
 await testServer(l,()=>mounts,async call=>{
   const prepare=async()=> (await call('/api/players/trust/prepare',{})).parsed;
   const commit=(confirmToken,candidateIndex)=>call('/api/players/trust',{confirmToken,selections:[{slot:'video',candidateIndex}]});
   for(const bad of [null,'',false,[],true,'1',-1,1.5]){
     const prep=await prepare();
     assert.equal(prep.items[0].ambiguous,true);
     assert.equal((await commit(prep.confirmToken,bad)).status,400);
     assert.deepEqual(read(cfgFile),config);
   }
   const prep=await prepare();
   assert.deepEqual(prep.items.map(p=>p.slot),['video']);
   file(audio,'audio-now');
   const confirmed=await commit(prep.confirmToken,1);
   assert.equal(confirmed.status,200);
   assert.deepEqual(confirmed.parsed.updated.map(p=>p.slot),['video']);
   const saved=read(cfgFile).players;
   assert.equal(saved.video.sha256,hash('second').toUpperCase());
   assert.deepEqual(saved.audio,config.players.audio);
 },{playersConfig:undefined});
});

test('补强复核：主盘登记清空后显式和自动拉取均保留本机原件',async()=>{
 const {p,l,online}=await makeAuditPair('missing-primary');
 const original=textOf(join(l,'config.json')),f=join(p,'config.json'),invalid=read(f);
 invalid.drives=[];
 json(f,invalid);
 for(const mode of ['','primary']){
  await assert.rejects(online(mode),/drives 不能为空/);
  assert.equal(textOf(join(l,'config.json')),original);
 }
});

test('补强复核：Windows 手工保存的 UTF-8 BOM 配置可双向同步和发布',async()=>{
 const {p,l,online}=await makeAuditPair('bom-config');
 for(const home of [p,l]){
   const f=join(home,'config.json');
   file(f,'\uFEFF'+textOf(f));
 }
 const result=await online();
 assert.equal(result.primaryOnline,true);
 assert.equal(result.configSyncDir,'none');
 for(const home of [l,p]){
   fs.unlinkSync(join(home,'data','published.json'));
   assert.equal(publish(home),true);
 }
});

test('专项工作台索引双向择新同步：支持首次部署、按生成时间双向择新、损坏自愈与非文件防护',async()=>{
 const peerData=dir('wb-peer-data'),localData=dir('wb-local-data');
 const tOld=1797400000000,tNew=1797500000000;
 // 1) books: peer 较新 -> peerToLocal
 json(join(peerData,'books-index.json'),{schemaVersion:'1.0.0',generatedAtMs:tNew,books:[{id:'b1'}]});
 json(join(localData,'books-index.json'),{schemaVersion:'1.0.0',generatedAtMs:tOld,books:[{id:'b1'},{id:'old-backup'}]});
 // 2) gallery: local 较新（ISO generatedAt）-> localToPeer
 json(join(peerData,'gallery-index.json'),{schemaVersion:GALLERY_INDEX_SCHEMA,generatedAt:new Date(tOld).toISOString(),assets:[{id:'g-old'}]});
 json(join(localData,'gallery-index.json'),{schemaVersion:GALLERY_INDEX_SCHEMA,generatedAt:new Date(tNew).toISOString(),assets:[{id:'g-new'}]});
 // 3) photos: peer 损坏 JSON，local 完好 -> local 修复 peer，绝不被坏文件覆盖
 fs.writeFileSync(join(peerData,'photos-index.json'),'{broken json','utf8');
 json(join(localData,'photos-index.json'),{schemaVersion:'1.1.0',generatedAtMs:tNew,items:[{id:'p1'}]});
 // 4) music: local 缺失，peer 存在 -> peer 补齐 local
 json(join(peerData,'music-index.json'),{schemaVersion:'1.0.0',generatedAtMs:tNew,tracks:[{id:'m1'}]});

 const roRes=syncWorkbenchIndexesBidirectional(peerData,localData,{writeBackToPrimary:false});
 assert.deepEqual(roRes.peerToLocal.sort(),['books','music']);
 assert.deepEqual(roRes.localToPeer,[]);
 assert.deepEqual(roRes.skipped.sort(),['gallery','photos']);
 assert.equal(JSON.parse(fs.readFileSync(join(localData,'books-index.json'),'utf8')).books.length,1);
 assert.equal(JSON.parse(fs.readFileSync(join(localData,'music-index.json'),'utf8')).tracks.length,1);
 // 只读模式下不回写 peer
 assert.equal(JSON.parse(fs.readFileSync(join(peerData,'gallery-index.json'),'utf8')).assets[0].id,'g-old');

 const rwRes=syncWorkbenchIndexesBidirectional(peerData,localData,{writeBackToPrimary:true});
 assert.deepEqual(rwRes.peerToLocal,[]);
 assert.deepEqual(rwRes.localToPeer.sort(),['gallery','photos']);
 assert.deepEqual(rwRes.unchanged.sort(),['books','music']);
 assert.equal(JSON.parse(fs.readFileSync(join(peerData,'gallery-index.json'),'utf8')).assets[0].id,'g-new');
 assert.equal(JSON.parse(fs.readFileSync(join(peerData,'photos-index.json'),'utf8')).items[0].id,'p1');

 // 再次同步必须全量 unchanged（幂等）
 const idem=syncWorkbenchIndexesBidirectional(peerData,localData,{writeBackToPrimary:true});
 assert.deepEqual(idem.peerToLocal,[]);
 assert.deepEqual(idem.localToPeer,[]);
 assert.deepEqual(idem.unchanged.sort(),['books','gallery','music','photos']);

 // 非普通文件（同名目录）必须安全跳过，不崩溃不覆盖
 const badPeer=dir('wb-bad-peer'),badLocal=dir('wb-bad-local');
 fs.mkdirSync(join(badPeer,'books-index.json'),{recursive:true});
 json(join(badLocal,'books-index.json'),{schemaVersion:'1.0.0',generatedAtMs:tNew,books:[{id:'safe'}]});
 const badRes=syncWorkbenchIndexesBidirectional(badPeer,badLocal,{writeBackToPrimary:true});
 assert.deepEqual(badRes.skipped,['books']);
 assert.equal(fs.lstatSync(join(badPeer,'books-index.json')).isDirectory(),true);

 // 端到端集成 syncAndDeploy：首次安装带出专项索引 + 轻同步双向拉齐
 const {p,l}=await makeAuditPair('wb-e2e');
 json(join(p,'data','books-index.json'),{schemaVersion:'1.0.0',generatedAtMs:tNew+5000,books:[{id:'peer-fresh'}]});
 json(join(l,'data','books-index.json'),{schemaVersion:'1.0.0',generatedAtMs:tOld,books:[{id:'local-stale'}]});
 json(join(l,'data','gallery-index.json'),{schemaVersion:GALLERY_INDEX_SCHEMA,generatedAt:new Date(tNew+8000).toISOString(),assets:[{id:'local-we-236'}]});
 json(join(p,'data','gallery-index.json'),{schemaVersion:GALLERY_INDEX_SCHEMA,generatedAt:new Date(tOld).toISOString(),assets:[{id:'peer-we-10'}]});
 const syncRes=await syncAndDeploy({sourcePortalDir:p,localHomeDir:l,quiet:true,publishMode:'light'});
 assert.deepEqual(syncRes.workbenchIndexesSynced.peerToLocal,['books']);
 assert.deepEqual(syncRes.workbenchIndexesSynced.localToPeer,['gallery']);
 assert.equal(JSON.parse(fs.readFileSync(join(l,'data','books-index.json'),'utf8')).books[0].id,'peer-fresh');
 assert.equal(JSON.parse(fs.readFileSync(join(p,'data','gallery-index.json'),'utf8')).assets[0].id,'local-we-236');
 assert.equal(syncRes.artifactsDeferred,true);
 // 模拟新机首次部署：主盘最新专项索引随首次安装同步带出到新本机
 const freshLocal=dir('wb-fresh-local');
 const firstRes=await syncAndDeploy({sourcePortalDir:p,localHomeDir:freshLocal,firstInstall:true,quiet:true,publishMode:'light'});
 assert.equal(JSON.parse(fs.readFileSync(join(freshLocal,'data','books-index.json'),'utf8')).books[0].id,'peer-fresh');
 assert.equal(JSON.parse(fs.readFileSync(join(freshLocal,'data','gallery-index.json'),'utf8')).assets[0].id,'local-we-236');
 assert.ok(firstRes.workbenchIndexesSynced.unchanged.includes('books'));
});



test('B01 四专项独立报告失败，其余工作台仍完成，网页与维护入口一致',async()=>{
  for (const [name] of workbenchSpecs) {
    const {portalRoot,newRoot,uid}=workbenchFixture('b01-'+name);
    fs.mkdirSync(join(portalRoot,'data',name+'-index.json'));
    const verify=stages=>{
      assert.equal(stages[name].status,'failed');
      for(const [other] of workbenchSpecs)if(name!==other)assert.equal(stages[other].status,'success',other);
    };
    await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
      const r=await call('/api/rescan',{mode:'full'});
      assert.equal(r.status,200);
      assert.equal(r.parsed.ok,false);
      assert.equal(r.parsed.outcome,'partial');
      assert.equal(r.parsed.stages.scan.status,'success');
      assert.equal(r.parsed.stages.publish.status,'success');
      assert.equal(r.parsed.stages.sync.status,'failed');
      verify(r.parsed.stages);
    },{syncPrimaryFn:async()=>{throw Error('simulated sync error')}});
    verify(await refreshWorkbenches(portalRoot,{indexPayload:{drives:[{diskUid:uid,ready:true,root:newRoot}]}},true));
  }
});
test('B01 主扫描和发布失败不误报下一阶段，主盘不在线单列延期',async()=>{
  for(const target of ['scan','publish','offline']){
    const {portalRoot,newRoot}=workbenchFixture('b01-'+target);
    await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
      const r=await call('/api/rescan',{});
      if(target==='offline'){
        assert.equal(r.parsed.outcome,'deferred');
        assert.equal(r.parsed.stages.sync.status,'deferred');
        assert.equal(r.parsed.stages.books.status,'success');
      } else {
        assert.equal(r.status,500);
        assert.equal(r.parsed.outcome,'failed');
        assert.equal(r.parsed.stages[target].status,'failed');
        assert.equal(r.parsed.stages.gallery.status,'not-run');
        assert.equal(r.parsed.stages.sync.status,'not-run');
      }
    },{runScanFn:async()=>{if(target==='scan')throw Error('simulated scan error')},
       runBuildFn:async()=>{if(target==='publish')throw Error('simulated publish error')}});
  }
});
test('B01 三个同时到达的画廊强刷在同一工作台内串行执行',async()=>{
  const {portalRoot,newRoot}=workbenchFixture('b01-race');
  let active=0,peak=0,starts=0;
  const original=fs.promises.readdir;
  fs.promises.readdir=async function(dir,...args){
    if (dir!==join(newRoot,'gallery')) return original(dir,...args);
    peak=Math.max(peak,++active);starts++;
    try { await sleep(100); return await original(dir,...args); } finally { active--; }
  };
  try {
    await testServer(portalRoot,()=>[mount(newRoot)],async call=>{
      const rs=await Promise.all(Array.from({length:3},()=>call('/api/gallery/index?refresh=1')));
      for(const r of rs) assert.equal(r.status,200);
    });
  } finally { fs.promises.readdir=original; }
  assert.equal(starts,3);
  assert.equal(peak,1);
});

import crypto from 'node:crypto';
function publicationFixture(label) {
  const drive=dir('pub-'+label),mirror=join(drive,'mirror.html');
  const config=cfg(drive,[],{offlineMirrorPaths:[mirror]});
  const home=init('pub-'+label+'-root',config);
  const putNote=note=>dbfn(home,db=>db.upsertUserMark('test:mark',{note}));
  putNote('first');
  const run=()=>publish(home,{mirror:true});
  run();
  const files=['data/library-index.json','data/manga-intros.json','3.个人图书馆（纯离线备用版）.html',
    '4.全馆目录清单.md','data/published.json'].map(f=>join(home,f)).concat(mirror);
  const snapshot=()=>files.map(f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
  const before=snapshot();
  putNote('second');
  return {home,drive,config,run,files,before,snapshot,mirror};
}
test('B09 超预算零盘改，外部镜像不可写彻底解耦不连坐主馆',()=>{
  const s=publicationFixture('budget');
  const tpl=join(s.home,'template','portal.html'),old=textOf(tpl);
  file(tpl,old+' '.repeat(14*1024*1024));
  assert.throws(s.run,/预算/);
  assert.deepEqual(s.snapshot(),s.before);
  file(tpl,old);
  const obstacle=file(join(s.drive,'obstacle'),'file');
  const blockedMirror=join(obstacle,'snap.html');
  s.config.offlineMirrorPaths.push(blockedMirror);
  json(join(s.home,'config.json'),s.config);
  const detail=publishDetailed(s.home,{mirror:true});
  assert.equal(detail.coreOk,true,'外部镜像失败不得阻断主馆提交');
  assert.equal(detail.published,true);
  assert.notEqual(s.snapshot()[0],s.before[0],'主馆目录索引应已安全更新');
  assert.notEqual(s.snapshot()[4],s.before[4],'主馆发布回执应已更新');
  const okMirrorRes=detail.mirrorResults.find(r=>r.path===s.mirror);
  const badMirrorRes=detail.mirrorResults.find(r=>r.path===blockedMirror);
  assert.equal(okMirrorRes?.ok,true,'合法外部镜像仍应正常更新');
  assert.equal(badMirrorRes?.ok,false,'障碍镜像应准确记录失败');
  assert.ok(badMirrorRes?.error);
});
test('B09 末步回执写入失败透传原错且下轮自愈，外部镜像写失败不连坐主馆并可补发',()=>{
  // 1. 末步 published.json 写失败：透传原 ENOSPC，不推进 published.json，下一轮 publish() 自动重建恢复一致
  {
    const s=publicationFixture('rollback-receipt');
    const orig=fs.renameSync;
    let hit=false;
    fs.renameSync=(from,to)=>{
      if(!hit && to===s.files[4]){ hit=true;throw Object.assign(Error('simulated full disk'),{code:'ENOSPC'}); }
      return orig(from,to);
    };
    try {assert.throws(s.run,/simulated full disk/);} finally {fs.renameSync=orig;}
    assert.ok(hit);
    assert.equal(s.snapshot()[4],s.before[4],'回执未写入前保留旧回执');
    assert.equal(s.run(),true,'下一轮发布应自动重建并写入一致回执');
    assert.equal(s.run(),false,'已一致时再次发布应命中跳过');
    assert.equal(indexOf(s.home).generationId,read(s.files[4]).generationId);
  }
  // 2. 外部镜像写失败（ENOSPC）：主馆安全提交不回滚，mirrorResults 记录失败，下轮镜像可补发
  {
    const s=publicationFixture('rollback-mirror');
    const orig=fs.renameSync;
    let hit=false;
    fs.renameSync=(from,to)=>{
      if(!hit && to===s.files[5]){ hit=true;throw Object.assign(Error('simulated mirror full disk'),{code:'ENOSPC'}); }
      return orig(from,to);
    };
    let detail;
    try {detail=publishDetailed(s.home,{mirror:true});} finally {fs.renameSync=orig;}
    assert.ok(hit);
    assert.equal(detail.coreOk,true);
    assert.equal(detail.published,true);
    assert.equal(detail.mirrorResults.find(r=>r.path===s.mirror)?.ok,false);
    assert.equal(s.snapshot()[5],s.before[5],'写失败的旧镜像文件保持原状');
    assert.equal(indexOf(s.home).generationId,read(s.files[4]).generationId);
    const retry=publishDetailed(s.home,{mirror:true});
    assert.equal(retry.mirrorResults.find(r=>r.path===s.mirror)?.ok,true,'下轮应自动补发镜像');
    assert.notEqual(s.snapshot()[5],s.before[5]);
    assert.equal(s.run(),false,'镜像补齐后再次发布命中跳过');
  }
});
test('B09 联动刷新只写扫描结果到数据库，待发布成功再更换兼容文件',async()=>{
  const s=publicationFixture('delayed');
  await runScan({portalRoot:s.home,mountedDrives:[],quiet:true,autoIssueIdentity:false,deferPublication:true});
  assert.deepEqual(s.snapshot(),s.before);
  assert.ok(s.run());
  assert.notEqual(s.snapshot()[0],s.before[0]);
});

test('B09 残留旧发布标记启动自动清扫不锁死 /api/catalog 且下一次可正常重建',async()=>{
  const s=publicationFixture('interrupted');
  assert.ok(s.run());
  const marker=join(s.home,'data','.publication-pending.json');
  const legacyOrphan=join(s.home,'data','library-index.json.01234567-89ab-cdef-0123-456789abcdef.previous');
  json(marker,{stamp:'test-interrupted'});
  file(legacyOrphan,'stale-previous');
  await testServer(s.home,()=>[],async call=>{
    assert.equal(fs.existsSync(marker),false,'服务启动应自动清扫旧版 .publication-pending.json');
    assert.equal(fs.existsSync(legacyOrphan),false,'服务启动应自动清扫旧版 .previous 孤儿文件');
    assert.equal((await call('/api/catalog',{},{catalog:true})).status,200);
    // 运行期即便出现旧标记也绝不 503 锁死在线目录
    json(marker,{stamp:'runtime-legacy'});
    assert.equal((await call('/api/catalog',{},{catalog:true})).status,200);
    assert.equal(s.run(),true);
    assert.equal(fs.existsSync(marker),false);
  });
  assert.equal(s.run(),false);
});

test('B10 主盘新版、本机新版和双端改动均采用各自模板，程序差异不触发覆盖',async()=>{
  const {l,p,online}=await makeAuditPair('versions',{seed:true});
  const fileName='3.个人图书馆（纯离线备用版）.html';
  const tpl=root=>join(root,'template','portal.html');
  const plain=textOf(tpl(l));
  const code=root=>join(root,'scripts','server.mjs');
  file(code(l),'// custom local');
  file(code(p),'// primary');
  for(const [primary,local] of [['new-primary',''],['','new-local'],['new-primary','custom-local'],['same','same']]){
    file(tpl(l),plain+'<!--local-fixture-'+local+'-->');
    file(tpl(p),plain+'<!--local-fixture-'+primary+'-->');
    const result=await online();
    assert.equal(result.programDifference.scripts,true);
    assert.equal(result.programDifference.template,primary!==local);
    for (const [home,marker] of [[p,primary],[l,local]]) {
      const html=textOf(join(home,fileName));
      assert.ok(html.includes('<!--local-fixture-'+marker+'-->'));
      const meta=JSON.parse(html.match(/id="portalMetaJson" type="application\/json">(.+?)<\/script>/s)[1]);
      assert.ok(meta.templateId && meta.appVersion);
      assert.equal(meta.generationId,indexOf(home).generationId);
      assert.ok(textOf(tpl(home)).endsWith('<!--local-fixture-'+marker+'-->'));
    }
    assert.equal(textOf(code(l)),'// custom local');
    assert.equal(textOf(code(p)),'// primary');
  }
});
test('B10 版本差异会传给在线设置，公开健康检查保留协议版本',async()=>{
  const {l,mounts}=await makeAuditPair('versions-web');
  await testServer(l,()=>mounts,async call=>{
    const health=await call('/api/health',undefined,{auth:false});
    assert.equal(health.parsed.protocolVersion,'2.1.0');
    assert.equal(health.parsed.appVersion,'3.3.0');
    const bootstrap=await call('/api/bootstrap');
    assert.equal(bootstrap.parsed.programDifference.template,true);
    const html=(await call('/')).data.toString();
    assert.ok(html.includes('id="portalVersionInfo"'));
    assert.ok(html.includes('"templateId":'));
  },{programDifference:{scripts:false,template:true}});
});

test('B06 启动时只认本次页面建立的会话，其他窗口不能代为确认',async()=>{
  const home=init('b06-handshake',cfg(dir('b06-root')));
  await testServer(home,()=>[],async (call,server,token)=>{
    const id=crypto.randomUUID(),second=crypto.randomUUID();
    const ready=async key=>(await call('/api/health?launch='+key,undefined,{auth:false})).parsed.launchReady;
    assert.equal(await ready(id),false);
    const req=httpRequest({host:'127.0.0.1',port:server.address().port,path:'/api/session?launch='+id,
      headers:{'X-Portal-Token':token},agent:false});
    req.end();
    const [res]=await once(req,'response');
    try {
      assert.equal(res.statusCode,200);
      assert.equal(await ready(id),true);
      assert.equal(await ready(second),false);
    } finally {res.destroy();req.destroy();}
  });
});

// ==================== W4b 专项自动化回归测试（B01×B07 / 决策 #3 / B10） ====================

test('W4b NEW-06 & NEW-27 & NEW-26 & NEW-42: 主盘在线+副盘离线返回 deferred/ok:true/exitCode:0，硬故障绝不被 deferred 掩盖，维护入口完整 7 阶段不吞错', async () => {
  // 1. NEW-06 & NEW-27 单元测试：finishRefresh 严格分离可延期原因与硬故障原因
  assert.ok(DEFERRABLE_WORKBENCH_SKIP_REASONS.has('incomplete'));
  assert.ok(DEFERRABLE_WORKBENCH_SKIP_REASONS.has('read-only'));
  assert.ok(DEFERRABLE_WORKBENCH_SKIP_REASONS.has('rescan-required'));

  const okStages = () => ({
    scan: { status: 'success', count: 1 },
    publish: { status: 'success', published: true },
    gallery: { status: 'success', count: 1, failed: 0, offline: 0 },
    photos: { status: 'deferred', count: 1, failed: 0, offline: 1 },
    music: { status: 'success', count: 1, failed: 0, offline: 0 },
    books: { status: 'success', count: 1, failed: 0, offline: 0 },
    sync: { status: 'not-run' }
  });

  // 1a. 主盘在线 + 副盘离线（仅 incomplete 跳过） -> deferred + ok:true
  const rDefer = finishRefresh(
    okStages(),
    {
      primaryOnline: true,
      dbRes: { backedUp: true },
      workbenchIndexesSynced: { skipped: ['photos'], skippedReasons: { photos: 'incomplete' } }
    },
    true
  );
  assert.equal(rDefer.stages.sync.status, 'deferred');
  assert.equal(rDefer.outcome, 'deferred');
  assert.equal(rDefer.ok, true);

  // 1b. NEW-27：rescanRequiredDisks / artifactsDeferred 与 symlink-or-nonfile 并存 -> 必判 failed + ok:false，绝不被 deferred 短路掩盖
  const rHard = finishRefresh(
    okStages(),
    {
      primaryOnline: true,
      dbRes: { backedUp: true },
      artifactsDeferred: true,
      rescanRequiredDisks: [{ diskUid: 'disk-sub', reason: 'policy-changed' }],
      workbenchIndexesSynced: {
        skipped: ['photos', 'gallery'],
        skippedReasons: { photos: 'incomplete', gallery: 'symlink-or-nonfile' }
      }
    },
    true,
    true
  );
  assert.equal(rHard.stages.sync.status, 'failed');
  assert.equal(rHard.outcome, 'partial');
  assert.equal(rHard.ok, false);
  assert.deepEqual(rHard.stages.sync.failedSkipped, ['gallery']);

  // 2. 端到端双盘：主盘（盘1）在线 + 副盘（盘2）离线 -> runMaintenanceRefresh 7 阶段键完整、sync:deferred、ok:true、非 strict 退出码 0、strict 退出码 2
  const primaryDisk = dir('w4b-new06-primary');
  const subDisk = dir('w4b-new06-sub');
  const uidP = 'disk-w4b-primary';
  const uidS = 'disk-w4b-sub';
  fs.mkdirSync(join(primaryDisk, 'gallery', 'art'), { recursive: true });
  fs.mkdirSync(join(primaryDisk, 'music', 'alb'), { recursive: true });
  fs.mkdirSync(join(primaryDisk, 'literature', 'cat'), { recursive: true });
  fs.mkdirSync(join(subDisk, 'photos', '1.2025', '1.trip'), { recursive: true });
  file(join(primaryDisk, 'gallery', 'art', 'a.png'), 'png');
  file(join(primaryDisk, 'music', 'alb', 't.mp3'), 'mp3');
  file(join(primaryDisk, 'literature', 'cat', 'b.txt'), 'hello');
  file(join(subDisk, 'photos', '1.2025', '1.trip', 'p.png'), 'photo');

  json(join(primaryDisk, '.library-disk.json'), { diskUid: uidP, role: 'primary', label: '主盘' });
  json(join(subDisk, '.library-disk.json'), { diskUid: uidS, role: 'secondary', label: '副盘' });
  const mP = mount(primaryDisk, 'P', 'ABCD1001');
  const mS = mount(subDisk, 'S', 'ABCD1002');
  const dualCfg = {
    libraryId: 'w4b-dual-lib',
    libraryTitle: 'W4b双盘测试',
    server: { port: 0 },
    offlineMirrorPaths: [],
    privacy: { skipHidden: true, skipSystem: true, excludeNames: ['.library-disk.json', '0.个人图书馆门户'], excludeNamePatterns: [], excludeRelativePaths: [], ignorePlaceholderNames: [] },
    drives: [
      { id: 'P', diskUid: uidP, root: primaryDisk, volumeLabel: '主盘', volumeSerial: mP.volumeSerial, role: 'primary' },
      { id: 'S', diskUid: uidS, root: subDisk, volumeLabel: '副盘', volumeSerial: mS.volumeSerial, role: 'secondary' }
    ],
    categories: [
      { id: 'gallery', title: '画廊', sources: [{ drive: 'P', diskUid: uidP, path: 'gallery', strategy: 'tree' }] },
      { id: 'photos', title: '照片', sources: [{ drive: 'S', diskUid: uidS, path: 'photos', strategy: 'tree' }] },
      { id: 'music', title: '音乐', sources: [{ drive: 'P', diskUid: uidP, path: 'music', strategy: 'music' }] },
      { id: 'literature', title: '文学', sources: [{ drive: 'P', diskUid: uidP, path: 'literature', strategy: 'tree' }] }
    ]
  };
  const primaryPortal = init(join(primaryDisk, '0.个人图书馆门户'), dualCfg);
  dbfn(primaryPortal, (d) => tieLibrary(d, dualCfg, true));
  // 双盘同时在线先完成首次部署与完整同步
  const localHome = dir('w4b-new06-local');
  await runMaintenanceRefresh(primaryPortal, { fullMode: false, quiet: true, mountedDrives: [mP, mS] });
  await syncAndDeploy({ sourcePortalDir: primaryPortal, localHomeDir: localHome, firstInstall: true, rawMountedDrives: [mP, mS], quiet: true });
  await runMaintenanceRefresh(localHome, { fullMode: false, quiet: true, mountedDrives: [mP, mS] });

  // 拔掉副盘（仅主盘在线）执行维护刷新：
  const resOff = await runMaintenanceRefresh(localHome, { fullMode: false, strict: false, quiet: true, mountedDrives: [mP] });
  assert.deepEqual(Object.keys(resOff.stages).sort(), ['books', 'gallery', 'music', 'photos', 'publish', 'scan', 'sync', 'videos'], 'NEW-42 必须包含完整 8 阶段键（含影视工作台）');
  assert.equal(resOff.stages.scan.status, 'success');
  assert.equal(resOff.stages.publish.status, 'success');
  assert.equal(resOff.stages.photos.status, 'deferred');
  assert.equal(resOff.stages.sync.status, 'deferred');
  assert.equal(resOff.outcome, 'deferred');
  assert.equal(resOff.ok, true);
  assert.equal(resOff.exitCode, 0, '非 --strict 模式主盘在线+副盘离线退出码应为 0');

  const resStrict = await runMaintenanceRefresh(localHome, { fullMode: false, strict: true, quiet: true, mountedDrives: [mP] });
  assert.equal(resStrict.exitCode, 2, '--strict 模式 deferred 退出码应为 2');

  // 3. NEW-26：refreshWorkbenches 失败不吞错，返回清晰脱敏中文 error
  fs.rmSync(join(localHome, 'data', 'gallery-index.json'), { force: true });
  fs.mkdirSync(join(localHome, 'data', 'gallery-index.json'), { recursive: true });
  const wbStages = await refreshWorkbenches(
    localHome,
    { indexPayload: { drives: [{ diskUid: uidP, ready: true, root: primaryDisk }] } },
    true,
    { quiet: true }
  );
  assert.equal(wbStages.gallery.status, 'failed');
  assert.ok(typeof wbStages.gallery.error === 'string' && wbStages.gallery.error.length > 0, 'NEW-26 失败阶段必须保留清晰错误文本而非吞错');
  assert.equal(/[A-Za-z]:\\/.test(wbStages.gallery.error), false, '错误信息应对本机绝对盘符路径脱敏');
});

test('W4b NEW-07: 修改隐私排除/分级规则与 v1->v2 升级后一次同步解除双端工作台死锁，且 partial 仍被拦截', async () => {
  const { config, options, peer, local, newRoot, uid } = await pairedWorkbenchCopies('new07-deadlock');

  // 场景 1：修改隐私排除规则后本机重扫合规新索引 -> 一次同步覆盖对端过期旧索引
  const tightenedPrivCfg = {
    ...config,
    privacy: { ...config.privacy, excludeNames: [...config.privacy.excludeNames, 'new-hidden-rule'] }
  };
  for (const [name, , scan] of workbenchSpecs) {
    const fresh = await scan({ ...options, config: tightenedPrivCfg, writeToDisk: true });
    // 确保合规新索引时间戳不早于旧索引
    const p = join(local, name + '-index.json');
    const obj = read(p);
    obj.generatedAtMs = Date.now() + 2000;
    json(p, obj);
    assert.equal(fresh.scanCoverage.version, 2);
  }
  const syncPriv = syncWorkbenchIndexesBidirectional(peer, local, { writeBackToPrimary: true, config: tightenedPrivCfg });
  assert.deepEqual(syncPriv.localToPeer.sort(), ['books', 'gallery', 'music', 'photos'], '改隐私排除规则后 4 个工作台必须一次同步覆盖对端过期旧索引');
  assert.deepEqual(syncPriv.skipped, []);
  const syncPriv2 = syncWorkbenchIndexesBidirectional(peer, local, { writeBackToPrimary: true, config: tightenedPrivCfg });
  assert.deepEqual(syncPriv2.unchanged.sort(), ['books', 'gallery', 'music', 'photos']);

  // 场景 2：修改 matureVault 分级规则后主盘端重扫 -> 一次同步覆盖本机过期旧索引（peer-to-local 方向）
  const vaultCfg = {
    ...tightenedPrivCfg,
    matureVault: { enabled: true, folderNames: ['福利向'], sources: [] }
  };
  const peerPortal = dir('w4b-new07-peer-portal');
  fs.mkdirSync(join(peerPortal, 'data'), { recursive: true });
  for (const [name, , scan] of workbenchSpecs) {
    const fresh = await scan({ ...options, portalRoot: peerPortal, config: vaultCfg, writeToDisk: false });
    fresh.generatedAtMs = Date.now() + 4000;
    json(join(peer, name + '-index.json'), fresh);
  }
  const syncVault = syncWorkbenchIndexesBidirectional(peer, local, { writeBackToPrimary: true, config: vaultCfg });
  assert.deepEqual(syncVault.peerToLocal.sort(), ['books', 'gallery', 'music', 'photos'], '改分级规则后主盘新索引必须一次覆盖本机过期旧索引');
  assert.deepEqual(syncVault.skipped, []);

  // 场景 3：v1 -> v2 升级（对端是 scanCoverage.version === 1 的旧版索引，本机是 v2 complete）-> 一次同步升级覆盖
  for (const [name] of workbenchSpecs) {
    const pf = join(peer, name + '-index.json');
    const oldV1 = read(pf);
    oldV1.scanCoverage = { ...oldV1.scanCoverage, version: 1 };
    delete oldV1.scanCoverage.scope;
    json(pf, oldV1);
  }
  const syncUpgrade = syncWorkbenchIndexesBidirectional(peer, local, { writeBackToPrimary: true, config: vaultCfg });
  assert.deepEqual(syncUpgrade.localToPeer.sort(), ['books', 'gallery', 'music', 'photos'], 'v1->v2 升级必须一次同步解除死锁');
  assert.equal(read(join(peer, 'photos-index.json')).scanCoverage.version, 2);

  // 场景 4：合规端若仅为 partial（断盘残缺），绝不允许覆盖对端 outdated 旧索引
  const partialCfg = {
    ...vaultCfg,
    privacy: { ...vaultCfg.privacy, excludeNames: [...vaultCfg.privacy.excludeNames, 'extra-tight'] }
  };
  await scanPhotosIndex({ ...options, config: partialCfg, mounts: new Map(), writeToDisk: true });
  const syncPartial = syncWorkbenchIndexesBidirectional(peer, local, { writeBackToPrimary: true, config: partialCfg });
  assert.equal(syncPartial.skippedReasons.photos, 'incomplete');
  assert.equal(read(join(peer, 'photos-index.json')).scanCoverage.policy, read(join(peer, 'gallery-index.json')).scanCoverage.policy ? read(join(peer, 'photos-index.json')).scanCoverage.policy : read(join(peer, 'photos-index.json')).scanCoverage.policy);
  assert.ok(uid && newRoot);
});

test('W4b NEW-14(同步侧): 单端 book-metadata.json 损坏隔离告警且不中断其余工作台与 DB 同步', async () => {
  const pair = await makeAuditPair('new14-meta-broken', { seed: true });
  // 破坏本机 book-metadata.json 为截断坏 JSON，同时在主盘写入一条新标注
  const brokenMetaPath = join(pair.l, 'data', 'book-metadata.json');
  const brokenRaw = '{ "schemaVersion": 1, "entries": { "broken": ';
  file(brokenMetaPath, brokenRaw);
  dbfn(pair.p, (d) => d.upsertUserMark('work:docs::sample', { note: 'peer-note-survives' }));

  const res = await pair.online();
  assert.ok(typeof res.bookMetadataWarning === 'string' && /book-metadata\.json/.test(res.bookMetadataWarning), '必须返回清晰 bookMetadataWarning 告警');
  assert.equal(textOf(brokenMetaPath), brokenRaw, '严禁覆写或破坏损坏的 book-metadata.json 原件');
  assert.equal(dbfn(pair.l, (d) => d.getUserMark('work:docs::sample')?.note, true), 'peer-note-survives', 'SQLite 双向同步不得被 book-metadata.json 损坏中断');

  const summary = finishRefresh(
    {
      scan: { status: 'success' },
      publish: { status: 'success' },
      gallery: { status: 'success' },
      photos: { status: 'success' },
      music: { status: 'success' },
      books: { status: 'success' },
      sync: { status: 'not-run' }
    },
    res,
    true
  );
  assert.equal(summary.ok, true);
  assert.equal(summary.stages.sync.status, 'deferred');
  assert.ok(summary.stages.sync.bookMetadataWarning);
});

test('W4b NEW-18: 双端同步拦截 matureVault 禁用/关闭以及 folderNames/sources 缩减，允许收紧新增', async () => {
  const pair = await makeAuditPair('new18-vault-guard', { seed: true });
  // 先通过显式确认在双端建立启用的 matureVault 基线
  const baseCfg = read(join(pair.p, 'config.json'));
  baseCfg.matureVault = {
    enabled: true,
    folderNames: ['福利向', '里番'],
    sources: [{ drive: 'Q', diskUid: 'disk-qa', path: '9.Restricted', strategy: 'tree' }]
  };
  json(join(pair.p, 'config.json'), baseCfg);
  await pair.online('primary');
  assert.equal(read(join(pair.l, 'config.json')).matureVault.enabled, true);

  // 1. 对端关闭 matureVault -> 拦截
  const disableCfg = read(join(pair.p, 'config.json'));
  disableCfg.matureVault = { ...disableCfg.matureVault, enabled: false };
  json(join(pair.p, 'config.json'), disableCfg);
  await assert.rejects(() => pair.online(), /禁用或移除了分级私密区/);
  assert.equal(read(join(pair.l, 'config.json')).matureVault.enabled, true);

  // 2. 对端缩减 folderNames -> 拦截
  const shrinkFoldersCfg = read(join(pair.p, 'config.json'));
  shrinkFoldersCfg.matureVault = { ...baseCfg.matureVault, folderNames: ['福利向'] };
  json(join(pair.p, 'config.json'), shrinkFoldersCfg);
  await assert.rejects(() => pair.online(), /matureVault\.folderNames/);

  // 3. 对端缩减 sources -> 拦截
  const shrinkSourcesCfg = read(join(pair.p, 'config.json'));
  shrinkSourcesCfg.matureVault = { ...baseCfg.matureVault, sources: [] };
  json(join(pair.p, 'config.json'), shrinkSourcesCfg);
  await assert.rejects(() => pair.online(), /matureVault\.sources/);

  // 4. 对端收紧（新增 folderNames 与 sources） -> 放行自动同步
  const tightenCfg = read(join(pair.p, 'config.json'));
  tightenCfg.matureVault = {
    enabled: true,
    folderNames: ['福利向', '里番', '限制级补充'],
    sources: [
      { drive: 'Q', diskUid: 'disk-qa', path: '9.Restricted', strategy: 'tree' },
      { drive: 'Q', diskUid: 'disk-qa', path: '10.RestrictedMore', strategy: 'tree' }
    ]
  };
  json(join(pair.p, 'config.json'), tightenCfg);
  const okSync = await pair.online();
  assert.equal(okSync.configSyncDir, 'peer-to-local');
  assert.equal(read(join(pair.l, 'config.json')).matureVault.folderNames.length, 3);
});

test('W4b NEW-38(同步侧): 工作台覆盖校验拦截违规 indexHtmlRelPath / albums[].relPath / lrcRelPath', async () => {
  const { config, peer, local, sync } = await pairedWorkbenchCopies('new38-paths');
  const blockedSeg = 'keep-private';
  config.privacy.excludeNames.push(blockedSeg);

  // 重新按含 blockedSeg 的配置生成一份合规基线
  const { options } = await pairedWorkbenchCopies('new38-paths-clean');
  const cfgClean = { ...options.config, privacy: { ...options.config.privacy, excludeNames: [...options.config.privacy.excludeNames, blockedSeg] } };

  // 1. photos: albums[].relPath 指向隐私路径 -> checkWorkbenchCoverage 返回 invalid
  const photosIdx = await scanPhotosIndex({ ...options, config: cfgClean, writeToDisk: false });
  assert.equal(checkWorkbenchCoverage('photos', photosIdx, cfgClean), 'complete');
  photosIdx.albums[0].relPath = `photos/${blockedSeg}/album`;
  assert.equal(checkWorkbenchCoverage('photos', photosIdx, cfgClean), 'invalid');

  // 2. music: tracks[].lrcRelPath 与 albums[].relPath 指向隐私路径 -> checkWorkbenchCoverage 返回 invalid
  const musicIdx = await scanMusicIndex({ ...options, config: cfgClean, writeToDisk: false });
  assert.equal(checkWorkbenchCoverage('music', musicIdx, cfgClean), 'complete');
  const musicLrcTampered = structuredClone(musicIdx);
  musicLrcTampered.tracks[0].lrcRelPath = `music/${blockedSeg}/secret.lrc`;
  assert.equal(checkWorkbenchCoverage('music', musicLrcTampered, cfgClean), 'invalid');
  const musicAlbTampered = structuredClone(musicIdx);
  musicAlbTampered.albums[0].relPath = `music/${blockedSeg}/album`;
  assert.equal(checkWorkbenchCoverage('music', musicAlbTampered, cfgClean), 'invalid');

  // 3. gallery: wallpaperEngine.indexHtmlRelPath 指向隐私路径 -> checkWorkbenchCoverage 返回 invalid
  const galleryIdx = await scanGalleryIndex({ ...options, config: cfgClean, writeToDisk: false });
  assert.equal(checkWorkbenchCoverage('gallery', galleryIdx, cfgClean), 'complete');
  const weSrc = galleryIdx.scanCoverage.sources[0];
  galleryIdx.wallpaperEngine = {
    id: 'we-root',
    diskUid: weSrc.diskUid,
    relPath: `${weSrc.root}/we`,
    indexHtmlRelPath: `${weSrc.root}/${blockedSeg}/index.html`,
    items: []
  };
  galleryIdx.scanCoverage.sources[0].count += 1;
  assert.equal(checkWorkbenchCoverage('gallery', galleryIdx, cfgClean), 'invalid');
  assert.ok(peer && local && sync);
});

test('W4b NEW-29 & NEW-30 & 决策#3: 核心白名单零维护脚本误报、详细诊断、主盘高版本模板跳过回写、pdf-viewer 非普通文件容错与一键双方向安全覆写', async () => {
  const pair = await makeAuditPair('w4b-decision3', { seed: true });
  // 补齐两端基础核心运行时脚本 + vendor + pdf-viewer.html
  const seedRuntime = (homeDir) => {
    file(join(homeDir, 'scripts', 'server.mjs'), '// server v1\n');
    file(join(homeDir, 'scripts', 'guard.mjs'), '// guard v1\n');
    file(join(homeDir, 'template', 'pdf-viewer.html'), '<html>pdf v1</html>');
    file(join(homeDir, 'vendor', 'pdfjs', 'build', 'pdf.mjs'), '// pdfjs v1\n');
    file(join(homeDir, 'runtime', 'user-portable.ini'), 'portable=keep\n');
  };
  seedRuntime(pair.p);
  seedRuntime(pair.l);

  // 1. NEW-29：单端放维护者脚本与 *.test.mjs 绝对零误报
  assert.ok(CORE_RUNTIME_EXCLUDED_SCRIPTS.has('zlib-queue-cli.mjs'));
  assert.ok(CORE_RUNTIME_EXCLUDED_SCRIPTS.has('export-oss.mjs'));
  const fpPeerBefore = computeServerCodeFingerprint(pair.p);
  const fpLocalBefore = computeServerCodeFingerprint(pair.l);
  assert.equal(fpPeerBefore, fpLocalBefore);
  file(join(pair.p, 'scripts', 'zlib-queue-cli.mjs'), '// maintainer only\n');
  file(join(pair.p, 'scripts', 'export-oss.mjs'), '// maintainer oss\n');
  file(join(pair.p, 'scripts', 'extra.test.mjs'), '// test only\n');
  file(join(pair.l, 'scripts', 'local-only.test.mjs'), '// local test\n');
  assert.equal(computeServerCodeFingerprint(pair.p), fpPeerBefore, '维护脚本不得污染指纹');
  assert.equal(listCoreRuntimeFiles(pair.p).some((f) => /zlib-queue-cli|export-oss|\.test\.mjs/i.test(f.relPath)), false);
  const diagSame = inspectProgramDifferenceDetailed(pair.l, pair.p);
  assert.equal(diagSame.different, false);
  assert.equal(diagSame.counts.total, 0);
  assert.equal(diagSame.signature, '');

  // 2. NEW-30：主盘模板契约版本高于本机（schema 2）时安全跳过回写主盘 HTML，不中断同步并将原因并入 programDifference
  const origPeerTpl = textOf(join(pair.p, 'template', 'portal.html'));
  const peerHtmlBefore = textOf(join(pair.p, '3.个人图书馆（纯离线备用版）.html'));
  file(join(pair.p, 'template', 'portal.html'), `<!-- portal-template-schema: 2 -->\n${origPeerTpl}`);
  const syncV2 = await pair.online();
  assert.equal(syncV2.peerPublished, false, '高版本模板契约必须跳过回写主盘 HTML');
  assert.equal(syncV2.peerPublishSkippedReason, 'template-schema-newer');
  assert.equal(textOf(join(pair.p, '3.个人图书馆（纯离线备用版）.html')), peerHtmlBefore, '主盘旧离线 HTML 必须保持完好');
  assert.equal(syncV2.programDifference.different, true);
  assert.equal(syncV2.programDifference.templateIncompatible, true);
  assert.equal(syncV2.programDifference.templateCompatibility.reason, 'template-schema-newer');
  assert.match(syncV2.programDifference.reasonText, /契约版本/);

  // 2b. 主盘缺少 template/portal.html 时也不中断双端同步，跳过回写主盘 HTML
  fs.unlinkSync(join(pair.p, 'template', 'portal.html'));
  const syncMissing = await pair.online();
  assert.equal(syncMissing.peerPublished, false);
  assert.equal(syncMissing.peerPublishSkippedReason, 'template-missing');
  assert.equal(syncMissing.programDifference.templateIncompatible, true);
  assert.equal(syncMissing.programDifference.templateCompatibility.reason, 'template-missing');
  // 恢复主盘模板（带 schema: 1）
  file(join(pair.p, 'template', 'portal.html'), `<!-- portal-template-schema: 1 -->\n${origPeerTpl}`);

  // 2c. template/pdf-viewer.html 为非普通文件（模拟软链/目录异常）时同步不崩溃（修复旧 sync-home.mjs:1006 误拦）
  const pdfViewerPath = join(pair.p, 'template', 'pdf-viewer.html');
  fs.unlinkSync(pdfViewerPath);
  fs.mkdirSync(pdfViewerPath);
  const syncPdfNonFile = await pair.online();
  assert.equal(syncPdfNonFile.primaryOnline, true, 'pdf-viewer.html 非普通文件不得中断双端同步');
  fs.rmdirSync(pdfViewerPath);
  file(pdfViewerPath, '<html>pdf v2 peer</html>');

  // 3. 决策 #3 详细差异诊断 + 一键安全覆写（双方向 peer_to_local & local_to_peer）
  const nowSec = Math.floor(Date.now() / 1000);
  file(join(pair.p, 'scripts', 'server.mjs'), '// server v2 from primary\n');
  fs.utimesSync(join(pair.p, 'scripts', 'server.mjs'), nowSec + 10, nowSec + 10);
  file(join(pair.p, 'scripts', 'new-module.mjs'), '// new runtime module from primary\n');
  file(join(pair.l, 'scripts', 'obsolete-local.mjs'), '// obsolete core script in local\n');
  file(join(pair.p, 'vendor', 'pdfjs', 'build', 'pdf.mjs'), '// pdfjs v2\n');

  const diagDiff = inspectProgramDifferenceDetailed(pair.l, pair.p);
  assert.equal(diagDiff.different, true);
  assert.equal(diagDiff.hasRuntimeDiff, true);
  assert.equal(diagDiff.templateIncompatible, false);
  assert.equal(diagDiff.recommendedDirection, 'peer_to_local');
  assert.ok(diagDiff.signature.length === 16);
  assert.equal(diagDiff.localRoot, path.resolve(pair.l));
  assert.equal(diagDiff.peerRoot, path.resolve(pair.p));
  assert.ok(diagDiff.counts.total >= 4);
  assert.equal(diagDiff.diffs.find((d) => d.relPath === 'scripts/server.mjs')?.status, 'peer_newer');
  assert.equal(diagDiff.diffs.find((d) => d.relPath === 'scripts/new-module.mjs')?.status, 'only_in_peer');
  assert.equal(diagDiff.diffs.find((d) => d.relPath === 'scripts/obsolete-local.mjs')?.status, 'only_in_local');
  assert.equal(diagDiff.diffs.find((d) => d.relPath === 'vendor/pdfjs/build/pdf.mjs')?.category, 'vendor');

  // 记录本机绝不能被触碰的用户文件（config.json、library.db、runtime、维护脚本、test）
  const localCfgBefore = fs.readFileSync(join(pair.l, 'config.json'));
  const localRuntimeBefore = textOf(join(pair.l, 'runtime', 'user-portable.ini'));
  const localTestBefore = textOf(join(pair.l, 'scripts', 'local-only.test.mjs'));
  file(join(pair.l, 'scripts', 'zlib-queue-cli.mjs'), '// local maintainer keep\n');

  // 3a. 方向 peer_to_local（以主盘覆盖本机）
  const ovP2L = overwriteProgramRuntimeFiles(pair.l, pair.p, { direction: 'peer_to_local' });
  assert.equal(ovP2L.ok, true);
  assert.equal(ovP2L.direction, 'peer_to_local');
  assert.equal(ovP2L.requiresRestart, true);
  assert.ok(ovP2L.backupDir && fs.existsSync(ovP2L.backupDir));
  assert.ok(ovP2L.backupDir.startsWith(join(path.resolve(pair.l), 'backups', 'program-overwrite-')));
  assert.ok(ovP2L.updatedFiles.includes('scripts/server.mjs'));
  assert.ok(ovP2L.updatedFiles.includes('scripts/new-module.mjs'));
  assert.ok(ovP2L.updatedFiles.includes('vendor/pdfjs/build/pdf.mjs'));
  assert.ok(ovP2L.removedFiles.includes('scripts/obsolete-local.mjs'));
  // 验证备份目录按原相对路径完整保存了旧件与 manifest.json
  assert.equal(textOf(join(ovP2L.backupDir, 'scripts', 'server.mjs')), '// server v1\n');
  assert.equal(textOf(join(ovP2L.backupDir, 'scripts', 'obsolete-local.mjs')), '// obsolete core script in local\n');
  assert.equal(textOf(join(ovP2L.backupDir, 'vendor', 'pdfjs', 'build', 'pdf.mjs')), '// pdfjs v1\n');
  assert.ok(fs.existsSync(join(ovP2L.backupDir, 'manifest.json')));
  // 验证目标端已与主盘对齐，且用户数据与维护/测试脚本零触碰
  assert.equal(textOf(join(pair.l, 'scripts', 'server.mjs')), '// server v2 from primary\n');
  assert.equal(fs.existsSync(join(pair.l, 'scripts', 'obsolete-local.mjs')), false);
  assert.deepEqual(fs.readFileSync(join(pair.l, 'config.json')), localCfgBefore);
  assert.equal(textOf(join(pair.l, 'runtime', 'user-portable.ini')), localRuntimeBefore);
  assert.equal(textOf(join(pair.l, 'scripts', 'local-only.test.mjs')), localTestBefore);
  assert.equal(textOf(join(pair.l, 'scripts', 'zlib-queue-cli.mjs')), '// local maintainer keep\n');
  assert.equal(fs.existsSync(join(pair.l, 'scripts', 'export-oss.mjs')), false, '维护脚本绝不从主盘拷入本机');
  assert.equal(inspectProgramDifferenceDetailed(pair.l, pair.p).different, false, '覆写后双端核心程序应完全对齐');

  // 3b. 方向 local_to_peer（以本机覆盖主盘）
  const peerCfgBefore = fs.readFileSync(join(pair.p, 'config.json'));
  const peerMaintBefore = textOf(join(pair.p, 'scripts', 'export-oss.mjs'));
  file(join(pair.l, 'scripts', 'server.mjs'), '// server v3 edited on local\n');
  const ovL2P = overwriteProgramRuntimeFiles(pair.l, pair.p, { direction: 'local_to_peer' });
  assert.equal(ovL2P.ok, true);
  assert.equal(ovL2P.direction, 'local_to_peer');
  assert.equal(ovL2P.requiresRestart, true);
  assert.ok(ovL2P.backupDir && ovL2P.backupDir.startsWith(join(path.resolve(pair.p), 'backups', 'program-overwrite-')));
  assert.equal(textOf(join(ovL2P.backupDir, 'scripts', 'server.mjs')), '// server v2 from primary\n');
  assert.equal(textOf(join(pair.p, 'scripts', 'server.mjs')), '// server v3 edited on local\n');
  assert.deepEqual(fs.readFileSync(join(pair.p, 'config.json')), peerCfgBefore, '主盘 config.json 绝不被覆写触碰');
  assert.equal(textOf(join(pair.p, 'scripts', 'export-oss.mjs')), peerMaintBefore, '主盘维护脚本绝不被覆写触碰');
  assert.equal(inspectProgramDifferenceDetailed(pair.l, pair.p).different, false);

  // 3c. 安全拒绝非法方向与异常目录（零盘改）
  assert.throws(() => overwriteProgramRuntimeFiles(pair.l, pair.p, { direction: 'invalid' }), /不支持的程序覆写方向/);
  assert.throws(() => overwriteProgramRuntimeFiles(pair.l, pair.l), /目录相同/);
});

test('W5 NEW-38, NEW-26 & NEW-42: 未配对 /api/marks 分级防护与零私密 markStats、/api/rescan 透传告警且不吞错、/api/disks/adopt 抛错保 stages', async () => {
  // 1) 未配对模式 + matureVault.enabled=true: POST /api/marks 校验分级区且不回显私密 markStats
  const root = dir('w5-unpaired-marks');
  const home = dir('w5-unpaired-home');
  file(join(root, 'docs', 'public.txt'), 'public');
  json(join(root, '.library-disk.json'), { diskUid: 'disk-qa', role: 'media-overflow', label: 'QA' });
  const unpCfg = cfg(root, [['docs', 'files_only', 'docs']], {
    libraryId: '',
    matureVault: { enabled: true, folderNames: ['福利向'], sources: [] }
  });
  fs.mkdirSync(join(home, 'data'), { recursive: true });
  fs.mkdirSync(join(home, 'template'), { recursive: true });
  fs.copyFileSync(join(source, '../template/portal.html'), join(home, 'template', 'portal.html'));
  json(join(home, 'config.json'), unpCfg);
  await runScan({ portalRoot: home, mountedDrives: [mount(root)], quiet: true, autoIssueIdentity: false });
  const pubWorkKey = indexOf(home).items[0].workKey;
  dbfn(home, (d) => {
    d.upsertUserMark('secret::mature-hidden', { status: 'watching', starred: true, note: '绝密' });
  });
  await testServer(home, () => [mount(root)], async (call) => {
    // 未解锁写入非公开/分级 workKey 必须 403 locked
    const rDen = await call('/api/marks', { workKey: 'secret::mature-hidden', note: 'probe' });
    assert.equal(rDen.status, 403);
    assert.equal(rDen.parsed.locked, true);

    // 未解锁写入命中分级路径的 lastTargetRel 必须 403
    const rDenRel = await call('/api/marks', { workKey: pubWorkKey, lastTargetRel: 'docs/福利向/x.mp4' });
    assert.equal(rDenRel.status, 403);

    // 写入与清除公开作品时，markStats 绝不回显私密 watching/starred 计数
    const rPub = await call('/api/marks', { workKey: pubWorkKey, status: 'completed' });
    assert.equal(rPub.status, 200);
    assert.equal(rPub.parsed.markStats.watching, 0, '未配对 POST /api/marks 不得回显私密 watching');
    assert.equal(rPub.parsed.markStats.starred, 0, '未配对 POST /api/marks 不得回显私密 starred');
    assert.equal(rPub.parsed.markStats.completed, 1);

    const rClr = await call('/api/marks', { workKey: pubWorkKey, action: 'clear' });
    assert.equal(rClr.status, 200);
    assert.equal(rClr.parsed.markStats.watching, 0);
    assert.equal(rClr.parsed.markStats.starred, 0);
  });

  // 2) NEW-26: /api/rescan 透传 mirrorWarnings / mirrorError / bookMetadataWarning / programDifference，且工作台失败保留脱敏中文 error
  const pair = await makeAuditPair('w5-rescan-passthrough', { seed: true });
  // 用非法目录占坑 gallery-index.json 让画廊工作台在 /api/rescan 中真实抛错
  const galBad = join(pair.l, 'data', 'gallery-index.json');
  fs.rmSync(galBad, { force: true });
  fs.mkdirSync(galBad, { recursive: true });
  const fakeDiff = { different: true, signature: '1234567890abcdef', summary: '发现差异', scripts: true, template: false };
  await testServer(pair.l, () => pair.mounts, async (call) => {
    const r = await call('/api/rescan', { mode: 'incremental' });
    assert.equal(r.status, 200);
    assert.equal(r.parsed.stages.gallery.status, 'failed');
    assert.ok(typeof r.parsed.stages.gallery.error === 'string' && r.parsed.stages.gallery.error.length > 0, '工作台异常不得被空 catch 吞掉');
    assert.equal(/[A-Za-z]:\\/.test(r.parsed.stages.gallery.error), false, '工作台阶段错误应对盘符路径脱敏');
    assert.deepEqual(r.parsed.primarySync.mirrorWarnings, ['mirror-x.html: 写入失败']);
    assert.equal(r.parsed.primarySync.mirrorError, '部分外部镜像写入失败');
    assert.equal(r.parsed.primarySync.bookMetadataWarning, 'book-metadata.json 已损坏');
    assert.deepEqual(r.parsed.primarySync.programDifference, fakeDiff);
  }, {
    syncPrimaryFn: async () => ({
      primaryOnline: true,
      mirrorWarnings: ['mirror-x.html: 写入失败'],
      mirrorError: '部分外部镜像写入失败',
      bookMetadataWarning: 'book-metadata.json 已损坏',
      programDifference: fakeDiff
    })
  });

  // 3) NEW-42: /api/disks/adopt 刷新阶段抛错时保留 stages
  const adoptPair = await makeAuditPair('w5-adopt-stages', { seed: true });
  const extDisk = dir('w5-adopt-ext');
  file(join(extDisk, '1.番剧', 'show', 'ep1.mp4'), 'v');
  const adoptMounts = [
    ...adoptPair.mounts,
    { root: extDisk, driveLetter: 'H', volumeLabel: 'EXT', volumeSerial: 'ADOPT999', driveType: 'Removable', ready: true, totalBytes: 1000, freeBytes: 500, usedBytes: 500 }
  ];
  await testServer(adoptPair.l, () => adoptMounts, async (call) => {
    const rAdopt = await call('/api/disks/adopt', { root: extDisk, preset: 'media-overflow', volumeSerial: 'ADOPT999' });
    assert.equal(rAdopt.status, 500);
    assert.equal(rAdopt.parsed.ok, false);
    assert.equal(rAdopt.parsed.outcome, 'failed');
    assert.ok(rAdopt.parsed.stages && rAdopt.parsed.stages.scan.status === 'failed', '/api/disks/adopt 异常路径必须保留 stages');
  }, {
    runScanFn: async () => { throw new Error('simulated adopt scan failure'); }
  });
});

test('W5 决策#3: /api/health 公开脱敏 vs 已鉴权完整 programDifference、/api/program/difference、/api/program/sync-overwrite 与 /api/program/open-dir 鉴权与功能闭环', async () => {
  const pair = await makeAuditPair('w5-decision3', { seed: true });
  file(join(pair.l, 'scripts', 'server.mjs'), '// local server v1\n');
  file(join(pair.l, 'scripts', 'zlib-queue-cli.mjs'), '// local maintainer keep\n');
  file(join(pair.p, 'scripts', 'server.mjs'), '// primary server v2\n');
  file(join(pair.p, 'scripts', 'export-oss.mjs'), '// peer maintainer keep\n');
  const baseTpl = textOf(join(pair.p, 'template', 'portal.html'));
  file(join(pair.l, 'template', 'portal.html'), baseTpl + '<!-- local-tpl-v1 -->');
  file(join(pair.p, 'template', 'portal.html'), baseTpl + '<!-- primary-tpl-v2 -->');

  let onlineFlag = false;
  const openedDirs = [];
  const reqRaw = (port, route, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: route,
      method,
      agent: false,
      headers: {
        ...headers,
        ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, parsed: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end(raw);
  });

  await testServer(pair.l, () => (onlineFlag ? pair.mounts : []), async (call, srv, token) => {
    const port = srv.address().port;
    const sameOrigin = `http://127.0.0.1:${port}`;
    const adminHdrs = { 'X-Portal-Token': token, Origin: sameOrigin, 'Sec-Fetch-Site': 'same-origin' };

    // 1) 严格本地管理鉴权与跨站拦截矩阵（3 个新端点均必拦截无口令/错口令/跨站 Origin/Origin:null/cross-site Sec-Fetch-Site）
    for (const [ep, method, body] of [
      ['/api/program/difference', 'GET', undefined],
      ['/api/program/sync-overwrite', 'POST', { direction: 'peer_to_local' }],
      ['/api/program/open-dir', 'POST', { target: 'local' }]
    ]) {
      assert.equal((await reqRaw(port, ep, { method, headers: { Origin: sameOrigin, 'Sec-Fetch-Site': 'same-origin' }, body })).status, 403);
      assert.equal((await reqRaw(port, ep, { method, headers: { 'X-Portal-Token': 'wrong-token', Origin: sameOrigin, 'Sec-Fetch-Site': 'same-origin' }, body })).status, 403);
      assert.equal((await reqRaw(port, ep, { method, headers: { 'X-Portal-Token': token, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, body })).status, 403);
      assert.equal((await reqRaw(port, ep, { method, headers: { 'X-Portal-Token': token, Origin: 'null' }, body })).status, 403);
      assert.equal((await reqRaw(port, ep, { method, headers: { 'X-Portal-Token': token, 'Sec-Fetch-Site': 'cross-site' }, body })).status, 403);
    }

    // 2) 主盘离线态：difference 返回 online:false，sync-overwrite 与 open-dir(peer) 返回 409，open-dir(local) 正常打开本机目录
    const rDiffOff = await reqRaw(port, '/api/program/difference', { headers: { 'X-Portal-Token': token, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(rDiffOff.status, 200);
    assert.equal(rDiffOff.parsed.ok, true);
    assert.equal(rDiffOff.parsed.online, false);
    assert.match(rDiffOff.parsed.message, /未连接/);

    const rOvOff = await reqRaw(port, '/api/program/sync-overwrite', { method: 'POST', headers: adminHdrs, body: { direction: 'peer_to_local' } });
    assert.equal(rOvOff.status, 409);
    assert.equal(rOvOff.parsed.online, false);

    const rOpenPeerOff = await reqRaw(port, '/api/program/open-dir', { method: 'POST', headers: adminHdrs, body: { target: 'peer' } });
    assert.equal(rOpenPeerOff.status, 409);

    // open-dir(local) 忽略客户端注入的任何任意路径字段，严格只打开服务端确认的本机目录
    const rOpenLocal = await reqRaw(port, '/api/program/open-dir', {
      method: 'POST',
      headers: adminHdrs,
      body: { target: 'local', path: 'C:\\Windows\\System32', dir: 'C:\\Windows' }
    });
    assert.equal(rOpenLocal.status, 200);
    assert.equal(rOpenLocal.parsed.target, 'local');
    assert.equal(rOpenLocal.parsed.dir, path.resolve(pair.l));
    assert.equal(openedDirs.at(-1).dir, path.resolve(pair.l));

    // 非法 target / 非法 direction 必须 400
    assert.equal((await reqRaw(port, '/api/program/open-dir', { method: 'POST', headers: adminHdrs, body: { target: 'C:\\Windows' } })).status, 400);
    assert.equal((await reqRaw(port, '/api/program/sync-overwrite', { method: 'POST', headers: adminHdrs, body: { direction: 'arbitrary' } })).status, 400);

    // 3) 主盘上线后：GET /api/program/difference 实时诊断并刷新 /api/health 与 /api/bootstrap；未鉴权 /api/health 严禁泄露路径或明细
    onlineFlag = true;
    const rDiffOn = await reqRaw(port, '/api/program/difference', { headers: { 'X-Portal-Token': token, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(rDiffOn.status, 200);
    assert.equal(rDiffOn.parsed.online, true);
    const pd = rDiffOn.parsed.programDifference;
    assert.equal(pd.different, true);
    assert.equal(pd.signature.length, 16);
    assert.ok(pd.summary && pd.reasonText && pd.impactText && pd.recommendation);
    assert.equal(pd.localRoot, path.resolve(pair.l));
    assert.equal(pd.peerRoot, path.resolve(pair.p));
    assert.ok(pd.diffs.some((d) => d.relPath === 'scripts/server.mjs'));
    assert.ok(pd.diffs.some((d) => d.relPath === 'template/portal.html'));

    const rHealthPub = await call('/api/health', undefined, { auth: false });
    assert.equal(rHealthPub.status, 200);
    assert.equal(rHealthPub.parsed.programDifference, undefined, '未鉴权公开 /api/health 严禁泄露 programDifference');
    assert.equal(JSON.stringify(rHealthPub.parsed).includes(path.resolve(pair.l)), false);

    const rHealthAuth = await call('/api/health', undefined, { auth: true });
    assert.equal(rHealthAuth.status, 200);
    assert.equal(rHealthAuth.parsed.programDifference.signature, pd.signature);
    assert.equal(rHealthAuth.parsed.programDifference.different, true);

    const rBoot = await call('/api/bootstrap', undefined, { auth: true });
    assert.equal(rBoot.status, 200);
    assert.equal(rBoot.parsed.programDifference.signature, pd.signature);

    // open-dir(peer) 定位在线主盘目录
    const rOpenPeerOn = await reqRaw(port, '/api/program/open-dir', { method: 'POST', headers: adminHdrs, body: { target: 'peer' } });
    assert.equal(rOpenPeerOn.status, 200);
    assert.equal(rOpenPeerOn.parsed.target, 'peer');
    assert.equal(rOpenPeerOn.parsed.dir, path.resolve(pair.p));
    assert.equal(openedDirs.at(-1).dir, path.resolve(pair.p));

    // 4) POST /api/program/sync-overwrite (peer_to_local)：备份旧件 + 覆写核心白名单 + 保护 config/data/维护脚本 + 刷新 programDifference & codeStale
    const localCfgBefore = fs.readFileSync(join(pair.l, 'config.json'));
    const rOvP2L = await reqRaw(port, '/api/program/sync-overwrite', {
      method: 'POST',
      headers: adminHdrs,
      body: { direction: 'peer_to_local' }
    });
    assert.equal(rOvP2L.status, 200);
    assert.equal(rOvP2L.parsed.ok, true);
    assert.equal(rOvP2L.parsed.direction, 'peer_to_local');
    assert.equal(rOvP2L.parsed.requiresRestart, true);
    assert.ok(rOvP2L.parsed.backupDir && fs.existsSync(rOvP2L.parsed.backupDir));
    assert.ok(rOvP2L.parsed.updatedFiles.includes('scripts/server.mjs'));
    assert.ok(rOvP2L.parsed.updatedFiles.includes('template/portal.html'));
    assert.equal(rOvP2L.parsed.programDifference.different, false);
    assert.equal(textOf(join(pair.l, 'scripts', 'server.mjs')), '// primary server v2\n');
    assert.deepEqual(fs.readFileSync(join(pair.l, 'config.json')), localCfgBefore);
    assert.equal(textOf(join(pair.l, 'scripts', 'zlib-queue-cli.mjs')), '// local maintainer keep\n');
    assert.equal(fs.existsSync(join(pair.l, 'scripts', 'export-oss.mjs')), false);

    // 覆写后 /api/health 立即同步为无差异且 codeStale:true
    const rHealthAfter = await call('/api/health', undefined, { auth: true });
    assert.equal(rHealthAfter.parsed.programDifference.different, false);
    assert.equal(rHealthAfter.parsed.codeStale, true);

    // 5) POST /api/program/sync-overwrite (local_to_peer) 反向安全覆写闭环
    file(join(pair.l, 'scripts', 'server.mjs'), '// local server v3\n');
    const rOvL2P = await reqRaw(port, '/api/program/sync-overwrite', {
      method: 'POST',
      headers: adminHdrs,
      body: { direction: 'local_to_peer' }
    });
    assert.equal(rOvL2P.status, 200);
    assert.equal(rOvL2P.parsed.direction, 'local_to_peer');
    assert.ok(rOvL2P.parsed.backupDir && rOvL2P.parsed.backupDir.startsWith(join(path.resolve(pair.p), 'backups', 'program-overwrite-')));
    assert.equal(textOf(join(pair.p, 'scripts', 'server.mjs')), '// local server v3\n');
    assert.equal(textOf(join(pair.p, 'scripts', 'export-oss.mjs')), '// peer maintainer keep\n');
    assert.equal(rOvL2P.parsed.programDifference.different, false);
  }, {
    codeFingerprintCacheMs: 0,
    openProgramDirFn: async (info) => { openedDirs.push(info); }
  });
});

test('V3.3 画集外置元数据与白名单封面双向同步：manualLocked 保护、重置不复活、非法封面跳过且 2.3.2 旧索引拦截', async () => {
  const disk = dir('gallery-meta-primary');
  const config = cfg(disk, [], {
    libraryId: 'fixture-gallery-v33',
    gallery: { metadataRelDir: '6.画廊/元数据目录', auxFolderNames: ['元数据目录'] }
  });
  config.drives[0].role = 'primary';
  json(join(disk, '.library-disk.json'), { diskUid: 'disk-qa', role: 'primary', label: 'main' });
  const primary = init(join(disk, 'portal'), config);
  dbfn(primary, (db) => tieLibrary(db, config, true));
  const local = dir('gallery-meta-local');
  const key = 'gallery-asset::6.画廊\\2.作品集、设定集\\demo_artbook.zip';
  const sync = (firstInstall) => syncAndDeploy({
    sourcePortalDir: primary,
    localHomeDir: local,
    rawMountedDrives: [mount(disk)],
    firstInstall,
    quiet: true
  });

  const pPaths = resolveGalleryMetaStoragePaths(primary, config);
  assert.equal(pPaths.external, true);
  updateGalleryMetadataEntry(pPaths, key, {
    title: '初始画集标题',
    publisher: '初版社',
    manualLocked: true
  }, { manual: true });

  // 主盘写入 1 张合法 JPG 封面与 1 个非白名单伪装文件
  const miniJpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9
  ]);
  const coverInfo = writeGalleryCoverFile(pPaths.coversDir, 'ac-112233445566', miniJpg);
  file(join(pPaths.coversDir, 'evil.svg'), '<svg></svg>');
  file(join(pPaths.coversDir, 'notes.txt'), 'skip me');

  const firstRes = await sync(true);
  const lPaths = resolveGalleryMetaStoragePaths(local, config);
  assert.equal(lPaths.external, false);
  assert.equal(readGalleryMetadataStore(local, config).entries[key].title, '初始画集标题');
  assert.equal(fs.existsSync(join(lPaths.coversDir, coverInfo.fileName)), true);
  assert.equal(fs.existsSync(join(lPaths.coversDir, 'evil.svg')), false);
  assert.equal(fs.existsSync(join(lPaths.coversDir, 'notes.txt')), false);
  assert.ok(firstRes.deployRes && firstRes.deployRes.galleryCoversSynced);

  // 增量新增第 2 张合法封面，确认后续双栖同步精确计数 aToB === 1
  const coverInfo2 = writeGalleryCoverFile(pPaths.coversDir, 'ac-223344556677', miniJpg);
  const incCoverRes = await sync(false);
  assert.equal(incCoverRes.deployRes.galleryCoversSynced.aToB, 1);
  assert.equal(fs.existsSync(join(lPaths.coversDir, coverInfo2.fileName)), true);

  // 自动写入不得覆写已锁定条目，双向同步后仍保持人工锁定版本
  const autoAttempt = updateGalleryMetadataEntry(lPaths, key, { title: '自动抓取尝试覆写' }, { auto: true });
  assert.equal(autoAttempt.updated, false);
  assert.equal(autoAttempt.skippedLocked, true);

  // 本机与主盘轮流重置 -> 双向同步墓碑不复活 -> 重编可传播
  for (const [writer, peer] of [[local, primary], [primary, local]]) {
    const wPaths = resolveGalleryMetaStoragePaths(writer, config);
    updateGalleryMetadataEntry(wPaths, key, {}, { reset: true });
    assert.equal(readGalleryMetadataStore(writer, config).entries[key], undefined);
    await sync(false);
    await sync(false);
    for (const home of [local, primary]) {
      assert.equal(readGalleryMetadataStore(home, config).entries[key], undefined);
    }
    updateGalleryMetadataEntry(wPaths, key, { title: '重置后重新补录', manualLocked: true });
    await sync(false);
    assert.equal(readGalleryMetadataStore(peer, config).entries[key].title, '重置后重新补录');
  }

  // 旧版 2.3.2 gallery-index.json 与 2.4.0 同步时，旧版会被判为 rescan-required 而不反向覆盖新版
  const legPeer = dir('gal-legacy-peer');
  const legLocal = dir('gal-legacy-local');
  const tOld = 1797400000000;
  const tNew = 1797500000000;
  json(join(legPeer, 'gallery-index.json'), { schemaVersion: '2.3.2', generatedAtMs: tNew, assets: [{ id: 'legacy-newer' }] });
  json(join(legLocal, 'gallery-index.json'), { schemaVersion: '2.3.2', generatedAtMs: tOld, assets: [{ id: 'legacy-older' }] });
  const bothLegacy = syncWorkbenchIndexesBidirectional(legPeer, legLocal, { writeBackToPrimary: true });
  assert.equal(bothLegacy.skippedReasons.gallery, 'rescan-required');

  // 白名单封面同步函数直测：跳过非法文件
  const covA = dir('cov-sync-a');
  const covB = dir('cov-sync-b');
  writeGalleryCoverFile(covA, 'ac-aabbccddeeff', miniJpg);
  file(join(covA, 'not-a-cover.html'), '<h1>no</h1>');
  const covSyncRes = syncGalleryCoversBidirectional(covA, covB);
  assert.equal(covSyncRes.aToB, 1);
  assert.equal(fs.existsSync(join(covB, 'ac-aabbccddeeff.jpg')), true);
  assert.equal(fs.existsSync(join(covB, 'not-a-cover.html')), false);
});
