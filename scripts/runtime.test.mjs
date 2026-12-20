/**
 * 个人图书馆门户 V3.0 — 全离线便携运行库、动态盘符调度与双浏览器双保险自动化测试
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  buildPortableBrowserArgs,
  expandPlayerCandidatePaths,
  isRelativeWinPath,
  resolvePortableBrowsers,
  resolvePortableFfmpegExe,
  resolvePortableNodeExe
} from './runtime-paths.mjs';
import { EventEmitter } from 'node:events';
import { openBrowser, resolveBrowserLaunchPlan } from './server.mjs';
import {
  RUNTIME_COMPONENTS,
  generateRuntimeManifest,
  inspectRuntimeHealth,
  isMatchingArchiveName,
  restoreMissingRuntime
} from './restore-runtime.mjs';

test('V3-B1 相对路径播放器候选动态解析（任意盘符/门户目录与在线主盘优先级，拦截路径穿越）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-v3-rt-'));
  try {
    const localHome = path.join(tmp, 'localHome');
    const primaryPortal = path.join(tmp, 'driveX', '0.个人图书馆门户');
    fs.mkdirSync(path.join(primaryPortal, 'runtime', 'mpvnet'), { recursive: true });
    fs.mkdirSync(path.join(primaryPortal, 'runtime', 'node'), { recursive: true });
    fs.mkdirSync(path.join(primaryPortal, 'runtime', 'ffmpeg'), { recursive: true });

    const mpvPath = path.join(primaryPortal, 'runtime', 'mpvnet', 'mpvnet.exe');
    const nodePath = path.join(primaryPortal, 'runtime', 'node', 'node.exe');
    const ffPath = path.join(primaryPortal, 'runtime', 'ffmpeg', 'ffmpeg.exe');
    fs.writeFileSync(mpvPath, 'MPV');
    fs.writeFileSync(nodePath, 'NODE');
    fs.writeFileSync(ffPath, 'FF');

    assert.equal(isRelativeWinPath('runtime\\mpvnet\\mpvnet.exe'), true);
    assert.equal(isRelativeWinPath('D:\\Tools\\mpvnet\\mpvnet.exe'), false);
    assert.equal(isRelativeWinPath('\\\\server\\share\\a.exe'), false);

    const expanded = expandPlayerCandidatePaths(
      ['runtime\\mpvnet\\mpvnet.exe', '..\\evil.exe', 'D:\\Tools\\mpvnet\\mpvnet.exe'],
      { portalRoot: localHome, primaryPortalDir: primaryPortal }
    );
    assert.ok(!expanded.some((p) => p.includes('evil.exe')), '应拦截包含 .. 的相对路径');
    assert.equal(expanded[0], path.win32.normalize(path.join(localHome, 'runtime\\mpvnet\\mpvnet.exe')));
    assert.equal(expanded[1], path.win32.normalize(mpvPath));
    assert.equal(expanded[2], 'D:\\Tools\\mpvnet\\mpvnet.exe');

    assert.equal(resolvePortableNodeExe({ portalRoot: localHome, primaryPortalDir: primaryPortal }), path.win32.normalize(nodePath));
    assert.equal(resolvePortableFfmpegExe({ portalRoot: localHome, primaryPortalDir: primaryPortal }), path.win32.normalize(ffPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3-B2 双便携浏览器双保险调度：主力优先 → 异常自动切兜底 Chrome → 全缺回退系统浏览器', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-v3-br-'));
  try {
    const portal = path.join(tmp, 'portal');
    const primExe = path.join(portal, 'runtime', 'browsers', 'primary', 'chrome.exe');
    const backExe = path.join(portal, 'runtime', 'browsers', 'backup', 'chrome.exe');
    fs.mkdirSync(path.dirname(primExe), { recursive: true });
    fs.mkdirSync(path.dirname(backExe), { recursive: true });
    fs.writeFileSync(primExe, 'PRIMARY');
    fs.writeFileSync(backExe, 'BACKUP');

    const probed = resolvePortableBrowsers({ portalRoot: portal });
    assert.equal(probed.primary.available, true);
    assert.equal(probed.backup.available, true);

    // 1. portable 模式默认拉起主力 Ungoogled-Chromium（--app + 盘内 profile）
    const p1 = resolveBrowserLaunchPlan('http://127.0.0.1:18420/', { portalRoot: portal, mode: 'portable' });
    assert.equal(p1.mode, 'primary');
    assert.equal(p1.exePath, path.win32.normalize(primExe));
    assert.ok(p1.args.includes('--app=http://127.0.0.1:18420/'));
    assert.ok(p1.args.some((a) => a.startsWith('--user-data-dir=') && a.includes('profile-primary')));

    // 2. backup 模式直接切备用保险 Google Chrome Portable
    const p2 = resolveBrowserLaunchPlan('http://127.0.0.1:18420/', { portalRoot: portal, mode: 'backup' });
    assert.equal(p2.mode, 'backup');
    assert.equal(p2.exePath, path.win32.normalize(backExe));
    assert.ok(p2.args.some((a) => a.startsWith('--user-data-dir=') && a.includes('profile-backup')));

    // 3. 模拟主力浏览器被杀毒误删 → portable 模式自动无缝切到兜底备用浏览器
    fs.unlinkSync(primExe);
    const p3 = resolveBrowserLaunchPlan('http://127.0.0.1:18420/', { portalRoot: portal, mode: 'portable' });
    assert.equal(p3.mode, 'backup');
    assert.equal(p3.exePath, path.win32.normalize(backExe));

    // 4. 两者均缺失 → 自动优雅回退系统浏览器（且无 --app 崩溃）
    fs.unlinkSync(backExe);
    const p4 = resolveBrowserLaunchPlan('http://127.0.0.1:18420/', { portalRoot: portal, mode: 'portable' });
    assert.equal(p4.mode, 'system');
    assert.equal(p4.exePath, 'cmd.exe');

    const argsClean = buildPortableBrowserArgs('http://127.0.0.1:18420/', 'D:\\PortalDemo\\runtime\\browsers\\profile-primary');
    assert.ok(argsClean.includes('--start-maximized'), '便携浏览器应默认传入 --start-maximized 以最大化启动');
    assert.ok(argsClean.includes('--disable-background-networking'));
    assert.ok(argsClean.includes('--disable-component-update'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3-B3 防杀毒误删冷备体检与自动解压还原闭环（含 SHA-256 一致性验收）', () => {
  const realPortalRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const real7z = path.join(realPortalRoot, 'runtime', '7z', '7z.exe');
  const real7zDll = path.join(realPortalRoot, 'runtime', '7z', '7z.dll');
  if (!fs.existsSync(real7z) || !fs.existsSync(real7zDll)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-v3-restore-'));
  try {
    const portal = path.join(tmp, 'portal');
    fs.mkdirSync(path.join(portal, 'runtime', 'node'), { recursive: true });
    fs.mkdirSync(path.join(portal, 'runtime', '7z'), { recursive: true });
    fs.mkdirSync(path.join(portal, 'runtime', '_archives'), { recursive: true });
    fs.copyFileSync(real7z, path.join(portal, 'runtime', '7z', '7z.exe'));
    fs.copyFileSync(real7zDll, path.join(portal, 'runtime', '7z', '7z.dll'));

    const fakeNode = path.join(portal, 'runtime', 'node', 'node.exe');
    const payload = Buffer.from('SYNTHETIC_PORTABLE_NODE_BINARY_V3');
    fs.writeFileSync(fakeNode, payload);
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex').toUpperCase();

    execFileSync(real7z, ['a', '-t7z', path.join(portal, 'runtime', '_archives', 'node.7z'), fakeNode], { windowsHide: true, stdio: 'pipe' });

    const { manifest } = generateRuntimeManifest(portal);
    const nodeEntry = manifest.components.find((c) => c.id === 'node');
    assert.equal(nodeEntry.keyExeSha256, expectedSha);

    // 模拟实时保护误删 node.exe
    fs.unlinkSync(fakeNode);
    const badReport = inspectRuntimeHealth(portal);
    assert.equal(badReport.find((r) => r.id === 'node').status, 'missing');

    // 自动还原并复检
    const acts = restoreMissingRuntime(portal, { onlyIds: new Set(['node']) });
    assert.equal(acts.find((a) => a.id === 'node').action, 'restored');
    const okReport = inspectRuntimeHealth(portal);
    assert.equal(okReport.find((r) => r.id === 'node').status, 'ok');
    assert.deepEqual(fs.readFileSync(fakeNode), payload);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3-B4 三枚无箭头原生启动器(.exe)端到端实跑、防误删还原、mpv.net 无边框防回退与播放器工作目录验收', async () => {
  const realPortal = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const exeFull = path.join(realPortal, '1.【点我打开】个人图书馆（完整版）.exe');
  const exePortable = path.join(realPortal, '1.5.【异机随身零留痕】个人图书馆（全便携版）.exe');
  const exeRefresh = path.join(realPortal, '2.一键刷新目录与本机快照.exe');
  const silentVbs = path.join(realPortal, 'scripts', 'launch-silent.vbs');
  const refreshBat = path.join(realPortal, 'scripts', 'refresh.bat');

  for (const oldName of [
    '1.【点我打开】个人图书馆（完整版）.lnk',
    '1.5.【异机随身零留痕】个人图书馆（全便携版）.bat',
    '1.5.【异机随身零留痕】个人图书馆（全便携版）.vbs',
    '2.一键刷新目录与本机快照.lnk'
  ]) {
    assert.equal(fs.existsSync(path.join(realPortal, oldName)), false, `旧入口 ${oldName} 应已移除`);
  }
  const hasCompiledLaunchers = [exeFull, exePortable, exeRefresh].every((p) => fs.existsSync(p));
  assert.equal(fs.existsSync(silentVbs), true, '应存在 scripts/launch-silent.vbs');

  // 校验 launch-silent.vbs 含 UTF-16LE BOM（防中文路径/提示乱码）
  const vbsRaw = fs.readFileSync(silentVbs);
  assert.equal(vbsRaw[0], 0xFF, 'launch-silent.vbs 应含 UTF-16LE BOM');
  assert.equal(vbsRaw[1], 0xFE, 'launch-silent.vbs 应含 UTF-16LE BOM');

  if (hasCompiledLaunchers) {
    for (const exePath of [exeFull, exePortable, exeRefresh]) {
      const head = fs.readFileSync(exePath).subarray(0, 2).toString('ascii');
      assert.equal(head, 'MZ', `${path.basename(exePath)} 应为有效 Win32 PE 可执行文件`);
    }

    // 1) 在隔离临时目录中真实执行 1.5.exe / 1.exe / 2.exe 验证跨任意盘符动态解析与参数透传
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-v3-exe-'));
    try {
      const fakePortal = path.join(tmp, '0.个人图书馆门户');
      const fakeScripts = path.join(fakePortal, 'scripts');
      const fakeLocalHome = path.join(tmp, 'local-home');
      const fakeLocalScripts = path.join(fakeLocalHome, 'scripts');
      const probePortable = path.join(fakePortal, 'probe-portable.json');
      const probeFull = path.join(fakePortal, 'probe-full.json');
      const probeRefresh = path.join(fakePortal, 'probe-refresh.json');

      fs.mkdirSync(fakeScripts, { recursive: true });
      fs.mkdirSync(fakeLocalScripts, { recursive: true });
      fs.copyFileSync(exeFull, path.join(fakePortal, path.basename(exeFull)));
      fs.copyFileSync(exePortable, path.join(fakePortal, path.basename(exePortable)));
      fs.copyFileSync(exeRefresh, path.join(fakePortal, path.basename(exeRefresh)));
      fs.copyFileSync(silentVbs, path.join(fakeScripts, 'launch-silent.vbs'));
      fs.copyFileSync(refreshBat, path.join(fakeScripts, 'refresh.bat'));

      fs.writeFileSync(
        path.join(fakeScripts, 'server.mjs'),
        `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(probePortable)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }), 'utf8');\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(fakeLocalScripts, 'server.mjs'),
        `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(probeFull)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }), 'utf8');\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(fakeLocalScripts, 'maintenance.mjs'),
        `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(probeRefresh)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }), 'utf8');\n`,
        'utf8'
      );

      // 实测 1.5 全便携入口
      execFileSync(path.join(fakePortal, path.basename(exePortable)), ['--backup-browser'], {
        windowsHide: true,
        timeout: 15000
      });
      let deadline = Date.now() + 8000;
      while (!fs.existsSync(probePortable) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(fs.existsSync(probePortable), true, '1.5.exe 应静默完成 launch-silent.vbs --portable -> server.mjs 链路');
      const p15 = JSON.parse(fs.readFileSync(probePortable, 'utf8'));
      assert.equal(path.win32.normalize(p15.cwd).toLowerCase(), path.win32.normalize(fakePortal).toLowerCase());
      assert.deepEqual(p15.argv, ['--open', '--auto-exit', '--portable-home', '--backup-browser']);

      // 实测 1 完整版入口
      execFileSync(path.join(fakePortal, path.basename(exeFull)), [], {
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, LIBRARY_PORTAL_LOCAL_HOME: fakeLocalHome }
      });
      deadline = Date.now() + 8000;
      while (!fs.existsSync(probeFull) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(fs.existsSync(probeFull), true, '1.exe 应静默完成 launch-silent.vbs -> localHome/server.mjs 链路');
      const p1 = JSON.parse(fs.readFileSync(probeFull, 'utf8'));
      assert.equal(path.win32.normalize(p1.cwd).toLowerCase(), path.win32.normalize(fakeLocalHome).toLowerCase());
      assert.deepEqual(p1.argv, ['--open', '--auto-exit']);

      // 实测 2 一键刷新入口（PORTAL_NO_PAUSE=1 无阻塞直跑并透传 --full）
      execFileSync(path.join(fakePortal, path.basename(exeRefresh)), ['--full'], {
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, LIBRARY_PORTAL_LOCAL_HOME: fakeLocalHome, PORTAL_NO_PAUSE: '1' }
      });
      assert.equal(fs.existsSync(probeRefresh), true, '2.exe 应通过 refresh.bat 完成 maintenance.mjs 链路');
      const p2 = JSON.parse(fs.readFileSync(probeRefresh, 'utf8'));
      assert.deepEqual(p2.argv, ['--full']);

      // 实测 launchers 防误删冷备还原（仅误删三枚中的 1.5.exe 时也能精准检出并还原）
      const realArchive = path.join(realPortal, 'runtime', '_archives', 'launchers.7z');
      const real7zDir = path.join(realPortal, 'runtime', '7z');
      if (fs.existsSync(realArchive) && fs.existsSync(path.join(real7zDir, '7z.exe'))) {
        fs.mkdirSync(path.join(fakePortal, 'runtime', '_archives'), { recursive: true });
        fs.mkdirSync(path.join(fakePortal, 'runtime', '7z'), { recursive: true });
        fs.copyFileSync(realArchive, path.join(fakePortal, 'runtime', '_archives', 'launchers.7z'));
        fs.copyFileSync(path.join(real7zDir, '7z.exe'), path.join(fakePortal, 'runtime', '7z', '7z.exe'));
        fs.copyFileSync(path.join(real7zDir, '7z.dll'), path.join(fakePortal, 'runtime', '7z', '7z.dll'));
        generateRuntimeManifest(fakePortal);
        fs.rmSync(path.join(fakePortal, path.basename(exePortable)), { force: true });
        const bad = inspectRuntimeHealth(fakePortal).find((r) => r.id === 'launchers');
        assert.equal(bad.status, 'missing', '误删三枚启动器之一时应被检出 missing');
        const acts = restoreMissingRuntime(fakePortal, { onlyIds: new Set(['launchers']) });
        assert.equal(acts.find((a) => a.id === 'launchers').action, 'restored');
        const ok = inspectRuntimeHealth(fakePortal).find((r) => r.id === 'launchers');
        assert.equal(ok.status, 'ok', '从 launchers.7z 还原后三枚启动器应全部恢复 OK');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 校验便携 mpv.net 无边框防回退契约与 server.mjs 外部播放器 cwd 对齐
  const mpvPersistConf = path.join(realPortal, 'runtime', 'mpvnet', 'portable_config', 'script-opts', 'persist_properties.conf');
  const mpvPersistJson = path.join(realPortal, 'runtime', 'mpvnet', 'portable_config', 'persistent_config.json');
  if (fs.existsSync(mpvPersistConf)) {
    const confTxt = fs.readFileSync(mpvPersistConf, 'utf8');
    assert.ok(!/(^|,)\s*border\s*(,|$)/m.test(confTxt), 'persist_properties.conf 不应持久化 border 以免覆盖 mpv.conf 的 border = no');
  }
  if (fs.existsSync(mpvPersistJson)) {
    const pj = JSON.parse(fs.readFileSync(mpvPersistJson, 'utf8'));
    assert.notEqual(pj.border, true, '便携 mpv.net persistent_config.json 中 border 不应为 true');
  }
  const serverSrc = fs.readFileSync(path.join(realPortal, 'scripts', 'server.mjs'), 'utf8');
  assert.ok(serverSrc.includes('cwd: path.win32.dirname(normExe)'), '拉起外部播放器时应将 cwd 对齐为播放器所在目录');
  assert.ok(serverSrc.includes("pathname === '/favicon.ico'"), 'server.mjs 应提供 /favicon.ico 路由防止 --app 任务栏掉成灰地球');
  for (const tpl of ['portal.html', 'pdf-viewer.html']) {
    const html = fs.readFileSync(path.join(realPortal, 'template', tpl), 'utf8');
    assert.ok(html.includes('rel="icon"') && html.includes('/favicon.ico'), `${tpl} 应声明高清图标与 /favicon.ico`);
  }
});

const runtimeTestTools=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../runtime/7z');
const archiveTest=fs.existsSync(path.join(runtimeTestTools,'7z.exe')) && fs.existsSync(path.join(runtimeTestTools,'7z.dll'))?test:test.skip;
function backupFixture(t,{wrong=false,component='node',truncated=false,archiveExt='.7z'}={}) {
  const app=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-check-'));
  t.after(()=>fs.rmSync(app,{recursive:true,force:true,maxRetries:3}));
  const spec=RUNTIME_COMPONENTS.find(s=>s.id===component);
  const zipRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../runtime/7z');
  const pack=path.join(app,'fixture');
  const arch=path.join(app,'runtime','_archives',`${spec.archivePrefix}${archiveExt}`);
  fs.mkdirSync(pack);
  fs.mkdirSync(path.dirname(arch),{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','7z'),{recursive:true});
  for(const name of ['7z.exe','7z.dll'])fs.copyFileSync(path.join(zipRoot,name),path.join(app,'runtime','7z',name));
  const files=[spec.keyExeRel,...(spec.extraExeRels || [])].map(f=>path.join(app,f));
  files.forEach((f,i)=>{
    fs.mkdirSync(path.dirname(f),{recursive:true});
    fs.writeFileSync(f,'correct-'+i);
    if(!truncated || !i)fs.writeFileSync(path.join(pack,path.basename(f)),wrong?'wrong':'correct-'+i);
  });
  execFileSync(path.join(zipRoot,'7z.exe'),['a',archiveExt==='.zip'?'-tzip':'-t7z',arch,'.'],{cwd:pack,windowsHide:true,stdio:'pipe'});
  generateRuntimeManifest(app);
  const check=()=>inspectRuntimeHealth(app).find(r=>r.id===component);
  const restore=(opts={})=>restoreMissingRuntime(app,{onlyIds:new Set([component]),...opts})[0];
  return {app,files,arch,check,restore};
}
archiveTest('B05 缺包与损坏冷备独立告警，不动完好的运行程序',t=>{
  const s=backupFixture(t);
  assert.equal(s.check().archiveStatus,'ok');
  fs.appendFileSync(s.arch,'damaged');
  assert.equal(s.check().status,'ok');
  assert.equal(s.check().archiveStatus,'hash_mismatch');
  assert.equal(s.restore().action,'skip_ok');
  fs.unlinkSync(s.files[0]);
  assert.match(s.restore().action,/^failed/);
  assert.equal(fs.existsSync(s.files[0]),false);
  fs.unlinkSync(s.arch);
  assert.equal(s.check().archiveStatus,'missing');
});
archiveTest('B05 包校验通过但程序版本错误或缺少配套文件，恢复前停止',t=>{
  for(const opts of [{wrong:true},{component:'ffmpeg',truncated:true}]){
    const s=backupFixture(t,opts);
    fs.writeFileSync(s.files.at(-1),'old');
    assert.ok(['missing','hash_mismatch'].includes(s.check().status));
    assert.notEqual(s.restore().action,'restored');
    assert.equal(fs.readFileSync(s.files.at(-1),'utf8'),'old');
  }
});
archiveTest('B05 启动器中途切换失败时三件套一起回滚，重试成功且保留旧版',t=>{
  const s=backupFixture(t,{component:'launchers'});
  for(const f of s.files)fs.writeFileSync(f,'before');
  const rename=fs.renameSync;
  let hit=false;
  fs.renameSync=(a,b)=>{
    if(b===s.files[1] && !hit){hit=true;throw Error('test interruption');}
    return rename(a,b);
  };
  try {assert.notEqual(s.restore().action,'restored');} finally {fs.renameSync=rename;}
  assert.ok(hit);
  for(const f of s.files)assert.equal(fs.readFileSync(f,'utf8'),'before');
  const result=s.restore();
  assert.equal(result.action,'restored');
  assert.equal(s.check().status,'ok');
  assert.equal(fs.readFileSync(path.join(result.backupDir,path.basename(s.files[1])),'utf8'),'before');
});
archiveTest('B05 仅缺 ffprobe 可从正确的整包修复，解压失败时原件仍在',t=>{
  const s=backupFixture(t,{component:'ffmpeg'});
  fs.unlinkSync(s.files[1]);
  assert.equal(s.check().status,'missing');
  assert.equal(s.restore().action,'restored');
  assert.equal(s.check().status,'ok');
  fs.writeFileSync(s.arch,'not an archive');
  generateRuntimeManifest(s.app);
  fs.writeFileSync(s.files[0],'old');
  assert.notEqual(s.restore().action,'restored');
  assert.equal(fs.readFileSync(s.files[0],'utf8'),'old');
});

test('B05 自检批处理区分可运行与坏包，保留恢复过程失败码且 stderr 为空',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-batch-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const bat='5.【运行库自检与防误删还原】.bat';
  const home=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const raw=fs.readFileSync(path.join(home,bat));
  // 强制校验 5.bat 为纯 ASCII (0x00-0x7F) + CRLF (\r\n) 且无 chcp 65001
  for(let i=0;i<raw.length;i++){
    assert.ok(raw[i]<=0x7f, `5.bat 第 ${i} 字节为非 ASCII: 0x${raw[i].toString(16)}`);
    if(raw[i]===0x0a) assert.equal(raw[i-1], 0x0d, `5.bat 第 ${i} 字节存在孤立 LF`);
  }
  const batText=raw.toString('ascii');
  assert.equal(/chcp\s+65001/i.test(batText), false, '5.bat 不应依赖 chcp 65001');

  fs.copyFileSync(path.join(home,bat),path.join(dir,'check.bat'));
  fs.mkdirSync(path.join(dir,'scripts'));
  fs.writeFileSync(path.join(dir,'scripts','restore-runtime.mjs'),
    "process.exit(process.argv.includes('--restore')?5:Number(process.env.FIXTURE_CHECK));");
  for(const [code,expected] of [[0,0],[3,3],[2,5]]){
    const result=spawnSync('cmd.exe',['/d','/c','check.bat'],{cwd:dir,windowsHide:true,timeout:10000,encoding:'utf8',
      env:{...process.env,PORTAL_NO_PAUSE:'1',FIXTURE_CHECK:String(code),PATH:path.dirname(process.execPath)+';'+path.join(process.env.SystemRoot,'System32')}});
    assert.equal(result.status,expected);
    assert.equal(result.stderr,'',`批处理退出码 ${code} 分支 stderr 必须为空，实际: ${result.stderr}`);
  }
});

archiveTest('B05-NEW-11 便携组件还原保留用户配置（foobar2000/mpvnet/neeview），冲突文件进时间戳备份且 CLI 打印路径',t=>{
  const app=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-usercfg-'));
  t.after(()=>fs.rmSync(app,{recursive:true,force:true,maxRetries:3}));
  const zipRoot=runtimeTestTools;
  const sevenZip=path.join(zipRoot,'7z.exe');
  const scriptPath=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'restore-runtime.mjs');

  fs.mkdirSync(path.join(app,'runtime','7z'),{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','_archives'),{recursive:true});
  for(const name of ['7z.exe','7z.dll']) fs.copyFileSync(path.join(zipRoot,name),path.join(app,'runtime','7z',name));

  // 1) foobar2000：冷备包仅含程序与 shared.dll，用户另有 configuration/playlists/user-components/theme.fth
  const fbDir=path.join(app,'runtime','foobar2000');
  const fbPack=path.join(app,'pack-fb');
  fs.mkdirSync(fbDir,{recursive:true});
  fs.mkdirSync(fbPack,{recursive:true});
  fs.writeFileSync(path.join(fbDir,'foobar2000.exe'),'FB-EXE-GOOD');
  fs.writeFileSync(path.join(fbDir,'shared.dll'),'FB-DLL-GOOD');
  fs.writeFileSync(path.join(fbPack,'foobar2000.exe'),'FB-EXE-GOOD');
  fs.writeFileSync(path.join(fbPack,'shared.dll'),'FB-DLL-GOOD');
  execFileSync(sevenZip,['a','-t7z',path.join(app,'runtime','_archives','foobar2000.7z'),'.'],{cwd:fbPack,windowsHide:true,stdio:'pipe'});

  // 2) mpvnet：冷备包同时自带出厂 portable_config/mpv.conf，但用户修改了 mpv.conf 并新增了 input.conf
  const mpvDir=path.join(app,'runtime','mpvnet');
  const mpvPack=path.join(app,'pack-mpv');
  fs.mkdirSync(path.join(mpvDir,'portable_config'),{recursive:true});
  fs.mkdirSync(path.join(mpvPack,'portable_config'),{recursive:true});
  fs.writeFileSync(path.join(mpvDir,'mpvnet.exe'),'MPV-EXE-GOOD');
  fs.writeFileSync(path.join(mpvPack,'mpvnet.exe'),'MPV-EXE-GOOD');
  fs.writeFileSync(path.join(mpvPack,'portable_config','mpv.conf'),'border=no\n# factory-default\n');
  execFileSync(sevenZip,['a','-t7z',path.join(app,'runtime','_archives','mpvnet.7z'),'.'],{cwd:mpvPack,windowsHide:true,stdio:'pipe'});

  // 3) neeview：冷备包仅含主程序，用户另有 Profile/settings.json 与 UserSetting.json
  const nvDir=path.join(app,'runtime','neeview');
  const nvPack=path.join(app,'pack-nv');
  fs.mkdirSync(nvDir,{recursive:true});
  fs.mkdirSync(nvPack,{recursive:true});
  fs.writeFileSync(path.join(nvDir,'NeeView.exe'),'NV-EXE-GOOD');
  fs.writeFileSync(path.join(nvPack,'NeeView.exe'),'NV-EXE-GOOD');
  execFileSync(sevenZip,['a','-t7z',path.join(app,'runtime','_archives','neeview.7z'),'.'],{cwd:nvPack,windowsHide:true,stdio:'pipe'});

  generateRuntimeManifest(app);

  // 写入用户长期积累的便携配置，并模拟杀软误删主程序 + 旧版冲突文件
  fs.mkdirSync(path.join(fbDir,'configuration'),{recursive:true});
  fs.mkdirSync(path.join(fbDir,'playlists'),{recursive:true});
  fs.mkdirSync(path.join(fbDir,'user-components'),{recursive:true});
  fs.writeFileSync(path.join(fbDir,'configuration','theme.cfg'),'USER-DARK-THEME');
  fs.writeFileSync(path.join(fbDir,'playlists','favorites.fpl'),'USER-FAV-LIST');
  fs.writeFileSync(path.join(fbDir,'user-components','foo_out.dll'),'USER-COMPONENT');
  fs.writeFileSync(path.join(fbDir,'theme.fth'),'USER-THEME-FTH');
  fs.unlinkSync(path.join(fbDir,'foobar2000.exe'));
  fs.writeFileSync(path.join(fbDir,'shared.dll'),'FB-DLL-CORRUPTED');

  fs.writeFileSync(path.join(mpvDir,'portable_config','mpv.conf'),'border=no\nvolume=72\n# user-custom\n');
  fs.writeFileSync(path.join(mpvDir,'portable_config','input.conf'),'SPACE cycle pause\n');
  fs.writeFileSync(path.join(mpvDir,'mpvnet.exe'),'MPV-EXE-BROKEN');

  fs.mkdirSync(path.join(nvDir,'Profile'),{recursive:true});
  fs.writeFileSync(path.join(nvDir,'Profile','settings.json'),'{"pageMode":"wide"}');
  fs.writeFileSync(path.join(nvDir,'UserSetting.json'),'{"lang":"zh-CN"}');
  fs.unlinkSync(path.join(nvDir,'NeeView.exe'));

  // 通过 CLI 还原 foobar2000，断言 stdout 显式打印实际时间戳备份目录路径且无临时目录残留
  const cliRes=spawnSync(process.execPath,[scriptPath,'--root',app,'--restore','--only','foobar2000'],{
    windowsHide:true,encoding:'utf8'
  });
  assert.equal(cliRes.status,0,`CLI 还原 foobar2000 应成功，输出: ${cliRes.stdout} ${cliRes.stderr}`);
  assert.equal(cliRes.stderr,'');
  assert.equal(fs.readFileSync(path.join(fbDir,'foobar2000.exe'),'utf8'),'FB-EXE-GOOD');
  assert.equal(fs.readFileSync(path.join(fbDir,'shared.dll'),'utf8'),'FB-DLL-GOOD');
  assert.equal(fs.readFileSync(path.join(fbDir,'configuration','theme.cfg'),'utf8'),'USER-DARK-THEME');
  assert.equal(fs.readFileSync(path.join(fbDir,'playlists','favorites.fpl'),'utf8'),'USER-FAV-LIST');
  assert.equal(fs.readFileSync(path.join(fbDir,'user-components','foo_out.dll'),'utf8'),'USER-COMPONENT');
  assert.equal(fs.readFileSync(path.join(fbDir,'theme.fth'),'utf8'),'USER-THEME-FTH');

  const backupsRoot=path.join(app,'runtime','backups');
  const fbBackups=fs.readdirSync(backupsRoot).filter(n=>n.startsWith('restore-foobar2000-'));
  assert.equal(fbBackups.length,1,'冲突文件应移入时间戳备份目录');
  const fbBackupDir=path.join(backupsRoot,fbBackups[0]);
  assert.equal(fs.readFileSync(path.join(fbBackupDir,'shared.dll'),'utf8'),'FB-DLL-CORRUPTED');
  assert.ok(cliRes.stdout.includes(fbBackupDir),'CLI 输出必须显式打印实际生成的备份目录路径');

  // 还原 mpvnet（常规模式应保留用户已修改的 mpv.conf 和新增的 input.conf，并备份损坏的 mpvnet.exe）
  const mpvAct=restoreMissingRuntime(app,{onlyIds:new Set(['mpvnet'])})[0];
  assert.equal(mpvAct.action,'restored');
  assert.ok(mpvAct.backupDir && fs.existsSync(mpvAct.backupDir));
  assert.equal(fs.readFileSync(path.join(mpvAct.backupDir,'mpvnet.exe'),'utf8'),'MPV-EXE-BROKEN');
  assert.equal(fs.readFileSync(path.join(mpvDir,'mpvnet.exe'),'utf8'),'MPV-EXE-GOOD');
  assert.equal(fs.readFileSync(path.join(mpvDir,'portable_config','mpv.conf'),'utf8'),'border=no\nvolume=72\n# user-custom\n');
  assert.equal(fs.readFileSync(path.join(mpvDir,'portable_config','input.conf'),'utf8'),'SPACE cycle pause\n');

  // 若用户连 mpv.conf 也误删，常规还原应自动补回；强制还原时冲突 mpv.conf 先进时间戳备份目录且仍保留 input.conf
  fs.unlinkSync(path.join(mpvDir,'portable_config','mpv.conf'));
  fs.unlinkSync(path.join(mpvDir,'mpvnet.exe'));
  assert.equal(restoreMissingRuntime(app,{onlyIds:new Set(['mpvnet'])})[0].action,'restored');
  assert.equal(fs.readFileSync(path.join(mpvDir,'portable_config','mpv.conf'),'utf8'),'border=no\n# factory-default\n');

  fs.writeFileSync(path.join(mpvDir,'portable_config','mpv.conf'),'border=no\n# user-custom-v2\n');
  const forceMpv=restoreMissingRuntime(app,{onlyIds:new Set(['mpvnet']),force:true})[0];
  assert.equal(forceMpv.action,'restored');
  assert.ok(forceMpv.backupDir && fs.existsSync(forceMpv.backupDir));
  assert.equal(fs.readFileSync(path.join(forceMpv.backupDir,'portable_config','mpv.conf'),'utf8'),'border=no\n# user-custom-v2\n');
  assert.equal(fs.readFileSync(path.join(mpvDir,'portable_config','mpv.conf'),'utf8'),'border=no\n# factory-default\n');
  assert.equal(fs.readFileSync(path.join(mpvDir,'portable_config','input.conf'),'utf8'),'SPACE cycle pause\n');

  // 还原 neeview（无冲突文件时不生成多余备份目录，同时完好保留 Profile 与 UserSetting.json）
  const nvAct=restoreMissingRuntime(app,{onlyIds:new Set(['neeview'])})[0];
  assert.equal(nvAct.action,'restored');
  assert.equal(nvAct.backupDir,null);
  assert.equal(fs.readFileSync(path.join(nvDir,'NeeView.exe'),'utf8'),'NV-EXE-GOOD');
  assert.equal(fs.readFileSync(path.join(nvDir,'Profile','settings.json'),'utf8'),'{"pageMode":"wide"}');
  assert.equal(fs.readFileSync(path.join(nvDir,'UserSetting.json'),'utf8'),'{"lang":"zh-CN"}');

  // 验证临时目录彻底清零无残留
  const strayTmp=fs.readdirSync(path.join(app,'runtime')).filter(n=>n.startsWith('._restore'));
  assert.deepEqual(strayTmp,[],'还原完成后不应残留任何 ._restore 临时目录');
});

archiveTest('B05-NEW-12 5.bat 全分支实测（健康0/冷备坏3/自动还原/无系统Node版本号包冷自举/失败1）均 stderr==="" 且兼容盘根路径',t=>{
  const home=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const batSrc=path.join(home,'5.【运行库自检与防误删还原】.bat');
  const scriptSrc=path.join(home,'scripts','restore-runtime.mjs');
  const sevenZip=path.join(runtimeTestTools,'7z.exe');

  // 1) 完整真实 9 组件沙箱（含中文、空格、括号目录名）：验证健康 RC=0、自动还原 RC=0、系统 Node 回退、冷备坏 RC=3，全分支 stderr === ''
  const appBase=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-bat-full-'));
  const app=path.join(appBase,'0.个人图书馆门户 (测试)');
  t.after(()=>fs.rmSync(appBase,{recursive:true,force:true,maxRetries:3}));
  fs.mkdirSync(path.join(app,'scripts'),{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','_archives'),{recursive:true});
  fs.copyFileSync(batSrc,path.join(app,'5.【运行库自检与防误删还原】.bat'));
  fs.copyFileSync(scriptSrc,path.join(app,'scripts','restore-runtime.mjs'));

  for(const spec of RUNTIME_COMPONENTS){
    const pack=path.join(app,'packs',spec.id);
    fs.mkdirSync(pack,{recursive:true});
    const rels=[spec.keyExeRel,...(spec.extraExeRels || [])];
    for(const rel of rels){
      const dest=path.join(app,rel);
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      if(spec.id==='7z'){
        fs.copyFileSync(path.join(runtimeTestTools,path.basename(rel)),dest);
        fs.copyFileSync(path.join(runtimeTestTools,path.basename(rel)),path.join(pack,path.basename(rel)));
      } else if(spec.id==='node'){
        // 使用真实 node.exe（-mx=0 仅 ~90ms），实测 5.bat 便携 Node 校验与执行闭环
        fs.copyFileSync(process.execPath,dest);
        fs.copyFileSync(process.execPath,path.join(pack,path.basename(rel)));
      } else {
        fs.writeFileSync(dest,`BIN-${spec.id}-${path.basename(rel)}`);
        fs.writeFileSync(path.join(pack,path.basename(rel)),`BIN-${spec.id}-${path.basename(rel)}`);
      }
    }
    const archName=spec.id==='node'?'node-v24.15.0.7z':`${spec.archivePrefix}.7z`;
    execFileSync(sevenZip,['a','-t7z','-mx=0',path.join(app,'runtime','_archives',archName),'.'],{
      cwd:pack,windowsHide:true,stdio:'pipe'
    });
  }
  generateRuntimeManifest(app);

  const sysEnv={
    ...process.env,
    PORTAL_NO_PAUSE:'1',
    PATH:path.dirname(process.execPath)+';'+path.join(process.env.SystemRoot,'System32')
  };

  // 1a) 全绿健康 RC=0（便携 Node 路径）
  const okRun=spawnSync('cmd.exe',['/d','/c','5.【运行库自检与防误删还原】.bat'],{
    cwd:app,windowsHide:true,timeout:20000,encoding:'utf8',env:sysEnv
  });
  assert.equal(okRun.status,0,`健康分支应退出 0，实际 ${okRun.status}，stdout=${okRun.stdout}`);
  assert.equal(okRun.stderr,'','健康分支 stderr 必须为空');
  assert.ok(okRun.stdout.includes('[通过]'),'中文汇总应由 Node 输出');

  // 1b) 篡改 foobar2000.exe 触发 RC=2 -> 自动恢复并复检 -> 最终 RC=0 且输出备份目录、保留用户配置
  fs.mkdirSync(path.join(app,'runtime','foobar2000','playlists'),{recursive:true});
  fs.writeFileSync(path.join(app,'runtime','foobar2000','playlists','my.fpl'),'KEEP-ME');
  fs.writeFileSync(path.join(app,'runtime','foobar2000','foobar2000.exe'),'DAMAGED-FB');
  const healRun=spawnSync('cmd.exe',['/d','/c','5.【运行库自检与防误删还原】.bat'],{
    cwd:app,windowsHide:true,timeout:20000,encoding:'utf8',env:sysEnv
  });
  assert.equal(healRun.status,0,`自动恢复后复检应退出 0，实际 ${healRun.status}，stdout=${healRun.stdout}`);
  assert.equal(healRun.stderr,'','自动恢复分支 stderr 必须为空');
  assert.ok(healRun.stdout.includes('restore-foobar2000-'),'自动恢复输出应打印实际备份目录路径');
  assert.equal(fs.readFileSync(path.join(app,'runtime','foobar2000','playlists','my.fpl'),'utf8'),'KEEP-ME');

  // 1c) 删掉便携 node.exe -> 自动回退系统 Node (>=18) 并自动恢复便携 node.exe，全程 stderr === ''
  fs.unlinkSync(path.join(app,'runtime','node','node.exe'));
  const sysFallbackRun=spawnSync('cmd.exe',['/d','/c','5.【运行库自检与防误删还原】.bat'],{
    cwd:app,windowsHide:true,timeout:25000,encoding:'utf8',env:sysEnv
  });
  assert.equal(sysFallbackRun.status,0,`系统 Node 回退恢复便携 Node 应退出 0，实际 ${sysFallbackRun.status}`);
  assert.equal(sysFallbackRun.stderr,'','系统 Node 回退分支 stderr 必须为空');
  assert.equal(fs.existsSync(path.join(app,'runtime','node','node.exe')),true);

  // 1d) 损坏冷备包（程序仍完好）-> RC=3 且 stderr === ''
  fs.appendFileSync(path.join(app,'runtime','_archives','neeview.7z'),'corrupt');
  const badArcRun=spawnSync('cmd.exe',['/d','/c','5.【运行库自检与防误删还原】.bat'],{
    cwd:app,windowsHide:true,timeout:20000,encoding:'utf8',env:sysEnv
  });
  assert.equal(badArcRun.status,3,`冷备损坏分支应退出 3，实际 ${badArcRun.status}`);
  assert.equal(badArcRun.stderr,'','冷备损坏分支 stderr 必须为空');
  assert.ok(badArcRun.stdout.includes('[提醒]'),'冷备损坏中文提示应由 Node 输出');

  // 2) 无系统 Node 时从带版本号的 node-v24.15.0.7z 冷自举真实便携 node.exe
  const boot=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-bat-boot-'));
  const bootTmp=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-bat-temp-'));
  t.after(()=>{
    fs.rmSync(boot,{recursive:true,force:true,maxRetries:3});
    fs.rmSync(bootTmp,{recursive:true,force:true,maxRetries:3});
  });
  fs.mkdirSync(path.join(boot,'scripts'),{recursive:true});
  fs.mkdirSync(path.join(boot,'runtime','7z'),{recursive:true});
  fs.mkdirSync(path.join(boot,'runtime','node'),{recursive:true});
  fs.mkdirSync(path.join(boot,'runtime','_archives'),{recursive:true});
  fs.copyFileSync(batSrc,path.join(boot,'check.bat'));
  fs.copyFileSync(scriptSrc,path.join(boot,'scripts','restore-runtime.mjs'));
  for(const name of ['7z.exe','7z.dll']) fs.copyFileSync(path.join(runtimeTestTools,name),path.join(boot,'runtime','7z',name));
  fs.copyFileSync(process.execPath,path.join(boot,'runtime','node','node.exe'));
  execFileSync(sevenZip,['a','-t7z','-mx=0',path.join(boot,'runtime','_archives','node-v24.15.0.7z'),path.join(boot,'runtime','node','node.exe')],{
    windowsHide:true,stdio:'pipe'
  });
  generateRuntimeManifest(boot);
  // 模拟无便携 node.exe 且 PATH 中无系统 node.exe
  fs.unlinkSync(path.join(boot,'runtime','node','node.exe'));
  const noNodeEnv={
    ...process.env,
    PORTAL_NO_PAUSE:'1',
    TEMP:bootTmp,
    TMP:bootTmp,
    PATH:path.join(process.env.SystemRoot,'System32')
  };
  const bootRun=spawnSync('cmd.exe',['/d','/c','check.bat'],{
    cwd:boot,windowsHide:true,timeout:30000,encoding:'utf8',env:noNodeEnv
  });
  assert.equal(bootRun.stderr,'','冷自举分支 stderr 必须为空');
  assert.equal(fs.existsSync(path.join(boot,'runtime','node','node.exe')),true,'应从 node-v24.15.0.7z 动态冷自举恢复便携 node.exe');
  assert.deepEqual(fs.readdirSync(bootTmp),[],'冷自举完成后 TEMP 中不应有任何临时目录残留');

  // 3) 无系统 Node 且无便携 7z 时，仍可从 node.zip 经 PowerShell Expand-Archive 冷自举便携 node.exe
  fs.unlinkSync(path.join(boot,'runtime','_archives','node-v24.15.0.7z'));
  execFileSync(sevenZip,['a','-tzip','-mx=0',path.join(boot,'runtime','_archives','node.zip'),path.join(boot,'runtime','node','node.exe')],{
    windowsHide:true,stdio:'pipe'
  });
  generateRuntimeManifest(boot);
  fs.unlinkSync(path.join(boot,'runtime','node','node.exe'));
  fs.unlinkSync(path.join(boot,'runtime','7z','7z.exe'));
  const zipBootRun=spawnSync('cmd.exe',['/d','/c','check.bat'],{
    cwd:boot,windowsHide:true,timeout:30000,encoding:'utf8',env:noNodeEnv
  });
  assert.equal(zipBootRun.stderr,'','node.zip 冷自举分支 stderr 必须为空');
  assert.equal(fs.existsSync(path.join(boot,'runtime','node','node.exe')),true,'无 7z 时应能从 node.zip 冷自举恢复便携 node.exe');
  assert.deepEqual(fs.readdirSync(bootTmp),[],'node.zip 冷自举完成后 TEMP 必须零残留');

  // 4) 无系统 Node 且冷备缺失 -> 退出 1，不泄露 PowerShell 英文堆栈，TEMP 零残留
  fs.unlinkSync(path.join(boot,'runtime','node','node.exe'));
  fs.rmSync(path.join(boot,'runtime','_archives','node.zip'));
  const failBoot=spawnSync('cmd.exe',['/d','/c','check.bat'],{
    cwd:boot,windowsHide:true,timeout:20000,encoding:'utf8',env:noNodeEnv
  });
  assert.equal(failBoot.status,1);
  assert.equal(failBoot.stderr,'','无可用 Node 失败分支 stderr 必须为空（绝不泄露英文异常堆栈）');
  assert.deepEqual(fs.readdirSync(bootTmp),[],'失败分支 TEMP 也必须零残留');

  // 5) 盘根路径 X:\ 切片兼容逻辑验证（复用 5.bat 真实行，验证 X:\ 不被错切成 X: 且普通目录正确去掉尾反斜杠）
  const batLines=fs.readFileSync(batSrc,'ascii').split('\r\n');
  const sliceLine=batLines.find(l=>l.includes('PORTAL_DIR:~-2'));
  assert.ok(sliceLine,'5.bat 应包含盘根保护切片逻辑');
  const probeBat=path.join(boot,'probe-root.bat');
  fs.writeFileSync(probeBat,[
    '@echo off',
    'setlocal',
    'set "PORTAL_DIR=%PROBE_IN%"',
    sliceLine,
    'echo %PORTAL_DIR%'
  ].join('\r\n')+'\r\n','ascii');
  const rootCase=spawnSync('cmd.exe',['/d','/c',probeBat],{windowsHide:true,encoding:'utf8',env:{...process.env,PROBE_IN:'X:\\'}});
  assert.equal(rootCase.stderr,'');
  assert.equal(rootCase.stdout.trim(),'X:\\','盘根路径 X:\\ 不得被错切成 X:');
  const subCase=spawnSync('cmd.exe',['/d','/c',probeBat],{windowsHide:true,encoding:'utf8',env:{...process.env,PROBE_IN:'C:\\Portal Demo\\'}});
  assert.equal(subCase.stderr,'');
  assert.equal(subCase.stdout.trim(),'C:\\Portal Demo','普通目录应正确移除末尾反斜杠');
});

archiveTest('B05-NEW-31 支持 .zip（无 7z 走 PowerShell 兜底）、带版本号 .7z、分卷 .7z.001 及子目录 exe 校验',t=>{
  const app=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-new31-'));
  t.after(()=>fs.rmSync(app,{recursive:true,force:true,maxRetries:3}));
  const sevenZip=path.join(runtimeTestTools,'7z.exe');

  // 前缀边界正则测试（不误匹配相似词，拒绝非首页分卷）
  assert.equal(isMatchingArchiveName('node.zip','node'),true);
  assert.equal(isMatchingArchiveName('node-v24.15.0.7z','node'),true);
  assert.equal(isMatchingArchiveName('mpvnet.7z.001','mpvnet'),true);
  assert.equal(isMatchingArchiveName('mpvnet.7z.002','mpvnet'),false);
  assert.equal(isMatchingArchiveName('nodemon.7z','node'),false);
  assert.equal(isMatchingArchiveName('browser-backup-v130.7z.001','browser-backup'),true);

  fs.mkdirSync(path.join(app,'runtime','_archives'),{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','7z'),{recursive:true});
  for(const name of ['7z.exe','7z.dll']) fs.copyFileSync(path.join(runtimeTestTools,name),path.join(app,'runtime','7z',name));

  // 1) .zip 包：在完全没有 7z 时靠 PowerShell Expand-Archive 成功恢复 node
  const nodePack=path.join(app,'pack-node');
  fs.mkdirSync(nodePack,{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','node'),{recursive:true});
  fs.writeFileSync(path.join(app,'runtime','node','node.exe'),'NODE-ZIP-BIN');
  fs.writeFileSync(path.join(nodePack,'node.exe'),'NODE-ZIP-BIN');
  execFileSync(sevenZip,['a','-tzip',path.join(app,'runtime','_archives','node.zip'),'.'],{cwd:nodePack,windowsHide:true,stdio:'pipe'});

  // 2) 带版本号的 ffmpeg-7.1.7z
  const ffPack=path.join(app,'pack-ff');
  fs.mkdirSync(ffPack,{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','ffmpeg'),{recursive:true});
  fs.writeFileSync(path.join(app,'runtime','ffmpeg','ffmpeg.exe'),'FF-71');
  fs.writeFileSync(path.join(app,'runtime','ffmpeg','ffprobe.exe'),'FP-71');
  fs.writeFileSync(path.join(ffPack,'ffmpeg.exe'),'FF-71');
  fs.writeFileSync(path.join(ffPack,'ffprobe.exe'),'FP-71');
  execFileSync(sevenZip,['a','-t7z',path.join(app,'runtime','_archives','ffmpeg-7.1.7z'),'.'],{cwd:ffPack,windowsHide:true,stdio:'pipe'});

  // 3) 真实分卷包 mpvnet.7z.001 + mpvnet.7z.002（不可压缩随机数据迫使 7z 分出 >=2 卷）
  const mpvPack=path.join(app,'pack-mpv');
  fs.mkdirSync(mpvPack,{recursive:true});
  fs.mkdirSync(path.join(app,'runtime','mpvnet'),{recursive:true});
  const bigRandom=crypto.randomBytes(24*1024);
  fs.writeFileSync(path.join(app,'runtime','mpvnet','mpvnet.exe'),bigRandom);
  fs.writeFileSync(path.join(mpvPack,'mpvnet.exe'),bigRandom);
  execFileSync(sevenZip,['a','-t7z','-mx=0','-v10k',path.join(app,'runtime','_archives','mpvnet.7z'),'.'],{
    cwd:mpvPack,windowsHide:true,stdio:'pipe'
  });
  assert.ok(fs.existsSync(path.join(app,'runtime','_archives','mpvnet.7z.001')));
  assert.ok(fs.existsSync(path.join(app,'runtime','_archives','mpvnet.7z.002')));

  const {manifest}=generateRuntimeManifest(app);
  const mpvRec=manifest.components.find(c=>c.id==='mpvnet');
  assert.equal(mpvRec.archiveRelPath,'runtime\\_archives\\mpvnet.7z.001');
  assert.ok(Array.isArray(mpvRec.archiveParts) && mpvRec.archiveParts.length>=1,'应登记分卷后续卷校验信息');

  const health=inspectRuntimeHealth(app);
  assert.equal(health.find(r=>r.id==='node').archiveStatus,'ok');
  assert.equal(health.find(r=>r.id==='ffmpeg').archiveStatus,'ok');
  assert.equal(health.find(r=>r.id==='mpvnet').archiveStatus,'ok');

  // 3a) 无 7z（删除便携 7z 且禁用系统 7z）下，node.zip 仍能靠 PowerShell Expand-Archive 恢复
  fs.unlinkSync(path.join(app,'runtime','node','node.exe'));
  fs.unlinkSync(path.join(app,'runtime','7z','7z.exe'));
  const zipAct=restoreMissingRuntime(app,{onlyIds:new Set(['node']),allowSystem7z:false})[0];
  assert.equal(zipAct.action,'restored');
  assert.equal(fs.readFileSync(path.join(app,'runtime','node','node.exe'),'utf8'),'NODE-ZIP-BIN');

  // 恢复便携 7z 以测试带版本号 .7z 和分卷 .7z.001 还原与分卷篡改告警
  fs.copyFileSync(sevenZip,path.join(app,'runtime','7z','7z.exe'));
  fs.unlinkSync(path.join(app,'runtime','ffmpeg','ffmpeg.exe'));
  assert.equal(restoreMissingRuntime(app,{onlyIds:new Set(['ffmpeg'])})[0].action,'restored');
  assert.equal(fs.readFileSync(path.join(app,'runtime','ffmpeg','ffmpeg.exe'),'utf8'),'FF-71');

  fs.unlinkSync(path.join(app,'runtime','mpvnet','mpvnet.exe'));
  assert.equal(restoreMissingRuntime(app,{onlyIds:new Set(['mpvnet'])})[0].action,'restored');
  assert.deepEqual(fs.readFileSync(path.join(app,'runtime','mpvnet','mpvnet.exe')),bigRandom);

  // 篡改 .002 分卷应立即检出 archiveStatus === 'hash_mismatch'
  fs.appendFileSync(path.join(app,'runtime','_archives','mpvnet.7z.002'),'X');
  assert.equal(inspectRuntimeHealth(app).find(r=>r.id==='mpvnet').archiveStatus,'hash_mismatch');

  // 4) checkProgram 子目录路径校验（不削平子目录，顶层伪造同名文件必须报 missing）
  const subApp=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-subdir-'));
  t.after(()=>fs.rmSync(subApp,{recursive:true,force:true,maxRetries:3}));
  const subComponents=[
    RUNTIME_COMPONENTS[0],
    {
      id:'subapp',
      label:'子目录测试组件',
      targetRelDir:'runtime\\subapp',
      keyExeRel:'runtime\\subapp\\App\\bin\\sub.exe',
      extraExeRels:['runtime\\subapp\\App\\bin\\helper.dll'],
      archivePrefix:'subapp'
    }
  ];
  fs.mkdirSync(path.join(subApp,'runtime','subapp','App','bin'),{recursive:true});
  fs.mkdirSync(path.join(subApp,'runtime','_archives'),{recursive:true});
  fs.mkdirSync(path.join(subApp,'runtime','7z'),{recursive:true});
  for(const name of ['7z.exe','7z.dll']) fs.copyFileSync(path.join(runtimeTestTools,name),path.join(subApp,'runtime','7z',name));
  fs.writeFileSync(path.join(subApp,'runtime','subapp','App','bin','sub.exe'),'SUB-EXE');
  fs.writeFileSync(path.join(subApp,'runtime','subapp','App','bin','helper.dll'),'SUB-DLL');
  execFileSync(sevenZip,['a','-t7z',path.join(subApp,'runtime','_archives','subapp.7z'),'App'],{
    cwd:path.join(subApp,'runtime','subapp'),windowsHide:true,stdio:'pipe'
  });
  generateRuntimeManifest(subApp,{components:subComponents});

  // 完好子目录必须报 ok
  assert.equal(inspectRuntimeHealth(subApp,{components:subComponents}).find(r=>r.id==='subapp').status,'ok');

  // 删除 App\bin 但在顶层伪造同名 sub.exe / helper.dll -> 必须报 missing（严禁削平误判 ok）
  fs.rmSync(path.join(subApp,'runtime','subapp','App'),{recursive:true,force:true});
  fs.writeFileSync(path.join(subApp,'runtime','subapp','sub.exe'),'SUB-EXE');
  fs.writeFileSync(path.join(subApp,'runtime','subapp','helper.dll'),'SUB-DLL');
  assert.equal(inspectRuntimeHealth(subApp,{components:subComponents}).find(r=>r.id==='subapp').status,'missing');

  // 还原后 App\bin\sub.exe 与 App\bin\helper.dll 准确就位（包顶层仅有 App 目录时不会误剥 App）
  const subAct=restoreMissingRuntime(subApp,{onlyIds:new Set(['subapp']),components:subComponents})[0];
  assert.equal(subAct.action,'restored');
  assert.equal(inspectRuntimeHealth(subApp,{components:subComponents}).find(r=>r.id==='subapp').status,'ok');
  assert.equal(fs.readFileSync(path.join(subApp,'runtime','subapp','App','bin','sub.exe'),'utf8'),'SUB-EXE');
});

archiveTest('B05-NEW-32&44 真实 mklink /J 联接目录友好、7z 首位优先恢复、actualSha256 排障值与旧 1.0.0 清单兼容',t=>{
  assert.equal(RUNTIME_COMPONENTS[0].id,'7z','7z 组件必须排在恢复列表首位');

  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'runtime-junc-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3}));
  const realPortal=path.join(tmp,'real-portal');
  const junctionPortal=path.join(tmp,'portal-junction');
  const sevenZip=path.join(runtimeTestTools,'7z.exe');

  fs.mkdirSync(path.join(realPortal,'runtime','7z'),{recursive:true});
  fs.mkdirSync(path.join(realPortal,'runtime','ffmpeg'),{recursive:true});
  fs.mkdirSync(path.join(realPortal,'runtime','_archives'),{recursive:true});
  for(const name of ['7z.exe','7z.dll']) fs.copyFileSync(path.join(runtimeTestTools,name),path.join(realPortal,'runtime','7z',name));
  fs.writeFileSync(path.join(realPortal,'runtime','ffmpeg','ffmpeg.exe'),'FF-REAL');
  fs.writeFileSync(path.join(realPortal,'runtime','ffmpeg','ffprobe.exe'),'FP-REAL');

  // 7z 用 .zip 打包，ffmpeg 用 .7z 打包
  execFileSync(sevenZip,['a','-tzip',path.join(realPortal,'runtime','_archives','7z.zip'),'.'],{
    cwd:path.join(realPortal,'runtime','7z'),windowsHide:true,stdio:'pipe'
  });
  execFileSync(sevenZip,['a','-t7z',path.join(realPortal,'runtime','_archives','ffmpeg.7z'),'.'],{
    cwd:path.join(realPortal,'runtime','ffmpeg'),windowsHide:true,stdio:'pipe'
  });
  generateRuntimeManifest(realPortal);

  // 创建真实 NTFS Junction
  const mk=spawnSync('cmd.exe',['/d','/c','mklink','/J',junctionPortal,realPortal],{windowsHide:true,encoding:'utf8'});
  assert.equal(mk.status,0,`mklink /J 失败: ${mk.stdout} ${mk.stderr}`);
  t.after(()=>{
    // 先移除 Junction 再清理真实目录，防止误删
    try { fs.unlinkSync(junctionPortal); } catch {}
  });

  // 1) 通过 Junction 访问全部组件与冷备均应识别为 ok
  const jHealth=inspectRuntimeHealth(junctionPortal);
  assert.equal(jHealth.find(r=>r.id==='7z').status,'ok');
  assert.equal(jHealth.find(r=>r.id==='7z').archiveStatus,'ok');
  assert.equal(jHealth.find(r=>r.id==='ffmpeg').status,'ok');
  assert.equal(jHealth.find(r=>r.id==='ffmpeg').archiveStatus,'ok');

  // 2) 篡改 ffmpeg.exe 验证 NEW-44 actualSha256 不再为空串，而是实际文件真实 SHA-256
  const tampered=Buffer.from('TAMPERED-FF-CONTENT');
  const tamperedSha=crypto.createHash('sha256').update(tampered).digest('hex').toUpperCase();
  fs.writeFileSync(path.join(junctionPortal,'runtime','ffmpeg','ffmpeg.exe'),tampered);
  const badFf=inspectRuntimeHealth(junctionPortal).find(r=>r.id==='ffmpeg');
  assert.equal(badFf.status,'hash_mismatch');
  assert.equal(badFf.actualSha256,tamperedSha,'hash_mismatch 时 actualSha256 必须返回当前文件真实哈希');
  assert.notEqual(badFf.actualSha256,badFf.expectedSha256);

  // 3) 7z 与 ffmpeg 同时缺失（且禁用系统 7z）：通过 Junction 一次恢复，7z 优先经 7z.zip 恢复，再恢复 ffmpeg.7z
  fs.unlinkSync(path.join(junctionPortal,'runtime','7z','7z.exe'));
  fs.unlinkSync(path.join(junctionPortal,'runtime','ffmpeg','ffmpeg.exe'));
  const acts=restoreMissingRuntime(junctionPortal,{onlyIds:new Set(['7z','ffmpeg']),allowSystem7z:false});
  assert.deepEqual(acts.map(a=>[a.id,a.action]),[['7z','restored'],['ffmpeg','restored']]);
  assert.equal(inspectRuntimeHealth(junctionPortal).find(r=>r.id==='7z').status,'ok');
  assert.equal(inspectRuntimeHealth(junctionPortal).find(r=>r.id==='ffmpeg').status,'ok');

  // 4) 组件内部若存在指向外部的 Junction，仍必须严格拒绝（不逃逸组件根）
  const outside=path.join(tmp,'outside-dir');
  fs.mkdirSync(outside,{recursive:true});
  fs.writeFileSync(path.join(outside,'ffmpeg.exe'),'FF-REAL');
  fs.writeFileSync(path.join(outside,'ffprobe.exe'),'FP-REAL');
  fs.rmSync(path.join(realPortal,'runtime','ffmpeg'),{recursive:true,force:true});
  const mkInner=spawnSync('cmd.exe',['/d','/c','mklink','/J',path.join(realPortal,'runtime','ffmpeg'),outside],{windowsHide:true,encoding:'utf8'});
  assert.equal(mkInner.status,0);
  try {
    assert.equal(inspectRuntimeHealth(junctionPortal).find(r=>r.id==='ffmpeg').status,'missing');
    const blocked=restoreMissingRuntime(junctionPortal,{onlyIds:new Set(['ffmpeg'])})[0];
    assert.equal(blocked.action,'error');
  } finally {
    try { fs.unlinkSync(path.join(realPortal,'runtime','ffmpeg')); } catch {}
  }

  // 5) 向后兼容旧 1.0.0 清单（不含 extraExes）
  const mPath=path.join(realPortal,'runtime','manifest.json');
  const mObj=JSON.parse(fs.readFileSync(mPath,'utf8'));
  mObj.schemaVersion='1.0.0';
  for(const c of mObj.components){
    if(c.id==='7z') delete c.extraExes;
  }
  fs.writeFileSync(mPath,JSON.stringify(mObj,null,2),'utf8');
  const legacyOk=inspectRuntimeHealth(junctionPortal).find(r=>r.id==='7z');
  assert.equal(legacyOk.status,'ok');
  assert.deepEqual(legacyOk.unverifiedExtras,['runtime\\7z\\7z.dll']);
  fs.unlinkSync(path.join(realPortal,'runtime','7z','7z.dll'));
  assert.equal(inspectRuntimeHealth(junctionPortal).find(r=>r.id==='7z').status,'missing');
});

function mockLaunch(t) {
  const portalRoot=fs.mkdtempSync(path.join(os.tmpdir(),'browser-plan-'));
  t.after(()=>fs.rmSync(portalRoot,{recursive:true,force:true,maxRetries:3}));
  for(const mode of ['primary','backup']){
    const dir=path.join(portalRoot,'runtime','browsers',mode);
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'chrome.exe'),'simulated');
  }
  return async (scenario,mode='portable')=>{
    const attempts=[],ids=new Set();
    let handoff=false;
    const hooks={
      intervalMs:2,timeoutMs:55,exitGraceMs:35,
      spawn(exe,args){
        const id=new URL(args.find(a=>a.startsWith('--app=')).slice(6)).searchParams.get('launch');
        assert.ok(id && !ids.has(id));
        ids.add(id);
        const key=path.basename(path.dirname(exe));
        attempts.push(key);
        const kind=scenario[key];
        if (kind==='throw') throw Error('cannot start');
        const child=new EventEmitter();child.unref=()=>{};
        if (kind==='error')setImmediate(()=>child.emit('error',Error('async failure')));
        if (kind==='exit'||kind==='reuse')setImmediate(()=>child.emit('exit',0));
        if (kind==='reuse')setTimeout(()=>{handoff=true},10);
        return child;
      },
      ready:async (url,id,plan)=>scenario[plan.mode]==='ready'||handoff,
      warn:async()=>attempts.push('notice'),system:async()=>attempts.push('system')
    };
    const opened=await openBrowser('http://127.0.0.1:18420/',{portalRoot,mode},hooks);
    return {attempts,opened};
  };
}
test('B06 主浏览器抛错、异步失败、早退或没有页面会话时依次尝试备用',async t=>{
  const start=mockLaunch(t);
  for (const primary of ['throw','error','exit','timeout']){
    const r=await start({primary,backup:'ready'});
    assert.equal(r.opened.mode,'backup');
    assert.deepEqual(r.attempts,['primary','backup']);
  }
  assert.deepEqual((await start({primary:'ready',backup:'exit'},'backup')).attempts,['backup','primary']);
});
test('B06 已有窗口接管时不再开第二个窗口，双失败先提示再开系统浏览器',async t=>{
  const start=mockLaunch(t);
  assert.deepEqual((await start({primary:'reuse'})).attempts,['primary']);
  assert.deepEqual((await start({primary:'error',backup:'exit'})).attempts,['primary','backup','notice','system']);
  assert.deepEqual((await start({},'system')).attempts,['system']);
});

test('W5 NEW-33: B06 旧服 ready===null 最低稳定存活观察窗拦截 60ms 崩溃与异步 error 并切备选，稳定存活则正常放行', async (t) => {
  const portalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-legacy-obs-'));
  t.after(() => fs.rmSync(portalRoot, { recursive: true, force: true, maxRetries: 3 }));
  for (const mode of ['primary', 'backup']) {
    const dir = path.join(portalRoot, 'runtime', 'browsers', mode);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'chrome.exe'), 'simulated');
  }

  // 1) 主浏览器在 60ms 崩溃退出，旧服返回 ready===null -> 必须在观察窗内捕获并切至 backup
  for (const crashKind of ['exit60', 'error60']) {
    const attempts = [];
    const opened = await openBrowser('http://127.0.0.1:18420/', { portalRoot, mode: 'portable' }, {
      intervalMs: 10,
      timeoutMs: 1500,
      exitGraceMs: 100,
      legacyObserveMs: 180,
      spawn(exe) {
        const key = path.basename(path.dirname(exe));
        attempts.push(key);
        const child = new EventEmitter();
        child.unref = () => {};
        if (key === 'primary') {
          setTimeout(() => {
            if (crashKind === 'exit60') child.emit('exit', 1);
            else child.emit('error', new Error('delayed crash'));
          }, 60);
        }
        return child;
      },
      ready: async () => null,
      warn: async () => attempts.push('notice'),
      system: async () => attempts.push('system')
    });
    assert.equal(opened.mode, 'backup', `旧服 ${crashKind} 必须故障转移至备用浏览器`);
    assert.deepEqual(attempts, ['primary', 'backup']);
  }

  // 2) 主浏览器稳定存活超过观察窗 -> 返回 primary 且实际等待了观察窗时长
  const startedAt = Date.now();
  const attemptsStable = [];
  const stable = await openBrowser('http://127.0.0.1:18420/', { portalRoot, mode: 'portable' }, {
    intervalMs: 10,
    timeoutMs: 1500,
    legacyObserveMs: 160,
    spawn(exe) {
      attemptsStable.push(path.basename(path.dirname(exe)));
      const child = new EventEmitter();
      child.unref = () => {};
      return child;
    },
    ready: async () => null,
    warn: async () => attemptsStable.push('notice'),
    system: async () => attemptsStable.push('system')
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(stable.mode, 'primary');
  assert.deepEqual(attemptsStable, ['primary']);
  assert.ok(elapsed >= 130, `旧服观察窗应真实观察存活时长（实际 ${elapsed}ms）`);
});
