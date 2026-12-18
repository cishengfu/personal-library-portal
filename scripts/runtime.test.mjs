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
import { execFileSync } from 'node:child_process';
import {
  buildPortableBrowserArgs,
  expandPlayerCandidatePaths,
  isRelativeWinPath,
  resolvePortableBrowsers,
  resolvePortableFfmpegExe,
  resolvePortableNodeExe
} from './runtime-paths.mjs';
import { resolveBrowserLaunchPlan } from './server.mjs';
import {
  generateRuntimeManifest,
  inspectRuntimeHealth,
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
