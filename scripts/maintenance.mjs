import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { runScan } from './scan.mjs';
import { scanGalleryIndex } from './gallery.mjs';
import { scanPhotosIndex } from './photos.mjs';
import { scanMusicIndex } from './music.mjs';
import { scanBooksIndex } from './books.mjs';
import { scanVideosIndex } from './videos.mjs';
import { readJson, publishDetailed } from './projection.mjs';
import { lockHomes, newRefreshStages, workbenchStage, finishRefresh } from './guard.mjs';
import { syncIfPrimaryOnline } from './sync-home.mjs';

const __filename = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 提炼简短脱敏中文阶段错误（剥离多级本机盘符/UNC 绝对路径与换行，保留核心中文说明，绝不吞错）。
 */
export function sanitizeStageError(err, fallback = '读写或校验失败') {
  const raw = String(err?.message || err || '').replace(/[\r\n]+/g, ' ').trim();
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/[A-Za-z]:\\(?:[^\\/:*?"<>|\s]+\\)+([^\\/:*?"<>|\s]+)/g, '…\\$1')
    .replace(/\\\\[^\\/\s]+\\[^\\/\s]+(?:\\[^\\/:*?"<>|\s]+)*/g, '…');
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

function tryBindPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((s) => s.destroy());
    server.once('error', (err) => {
      try { server.close(); } catch (closeErr) { void closeErr; }
      reject(err);
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function probePortalHealth(port, token = '') {
  const headers = token ? { 'X-Portal-Token': token } : {};
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers,
      signal: AbortSignal.timeout(1500),
      redirect: 'error'
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * 占用维护端口（18420）：若检测到门户正在关闭后的退出缓冲或收尾同步中，自动短暂等待其释放，
 * 避免“刚关浏览器立刻点离线刷新”误报端口占用；若网页确实开着则给出明确指引。
 */
export async function acquireMaintenancePort(port, {
  token = '',
  maxWaitMs = 15000,
  pollIntervalMs = 400,
  activeGraceMs = 2000,
  log = console.log
} = {}) {
  try {
    return await tryBindPort(port);
  } catch (err) {
    if (err?.code !== 'EADDRINUSE') throw err;
  }

  const deadline = Date.now() + Math.max(pollIntervalMs, maxWaitMs);
  let health = await probePortalHealth(port, token);
  if (!health || health.service !== 'personal-library-portal') {
    // 刚退出瞬间可能 health 连接被拒，补试一次绑定
    try {
      return await tryBindPort(port);
    } catch (retryErr) {
      if (retryErr?.code !== 'EADDRINUSE') throw retryErr;
    }
    throw Object.assign(
      new Error(`端口 ${port} 已被其他程序占用，可在 config.json 修改 server.port 后重试。`),
      { code: 'EADDRINUSE' }
    );
  }

  // 若已鉴权探测明确看到仍有活跃网页，短暂宽限观察后直接给出指引
  if (Number(health.activeSessions) > 0) {
    const graceUntil = Math.min(deadline, Date.now() + Math.max(0, activeGraceMs));
    while (Date.now() < graceUntil) {
      await sleep(Math.min(pollIntervalMs, Math.max(50, graceUntil - Date.now())));
      try {
        return await tryBindPort(port);
      } catch (retryErr) {
        if (retryErr?.code !== 'EADDRINUSE') throw retryErr;
      }
      health = await probePortalHealth(port, token);
      if (!health) {
        try {
          return await tryBindPort(port);
        } catch (retryErr) {
          if (retryErr?.code !== 'EADDRINUSE') throw retryErr;
        }
        break;
      }
      if (Number(health.activeSessions) === 0) break;
    }
    if (health && Number(health.activeSessions) > 0) {
      throw Object.assign(
        new Error(`门户网页当前正在浏览器中打开（活跃页面 ${health.activeSessions} 个）。请直接在网页右上角点击「刷新索引」，或关闭所有门户标签页后再运行本刷新工具。`),
        { code: 'EADDRINUSE' }
      );
    }
  }

  log(
    health?.rescanning
      ? '检测到门户正在完成上一轮后台刷新与同步，正在自动等待端口释放...'
      : '检测到门户正在运行或后台收尾退出，正在自动等待端口释放（若网页仍开着，请关闭标签页或直接在网页内刷新）...'
  );

  while (Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(50, deadline - Date.now())));
    try {
      return await tryBindPort(port);
    } catch (retryErr) {
      if (retryErr?.code !== 'EADDRINUSE') throw retryErr;
    }
    const nextHealth = await probePortalHealth(port, token);
    if (nextHealth && nextHealth.service === 'personal-library-portal' && Number(nextHealth.activeSessions) > 0) {
      throw Object.assign(
        new Error(`检测到门户网页已重新打开（活跃页面 ${nextHealth.activeSessions} 个）。请直接在网页右上角点击「刷新索引」，或关闭标签页后再试。`),
        { code: 'EADDRINUSE' }
      );
    }
  }

  throw Object.assign(
    new Error('门户仍在运行或后台收尾中（端口持续被占用）。若浏览器中仍开着门户网页，请直接在网页右上角点击「刷新索引」，或关闭门户标签页后再试。'),
    { code: 'EADDRINUSE' }
  );
}

// 主扫描返回的离线项也带有上一次的 root，只能用 ready 明确为真的条目。
export async function refreshWorkbenches(portalRoot, scan, fullMode = false, {quiet=false}={}) {
  const readCurrentConfig=()=>readJson(path.join(portalRoot,'config.json'));
  const config=readCurrentConfig();
  const mounts=new Map();
  for (const d of scan?.indexPayload?.drives || []) {
    if (d?.ready === true && d.diskUid && d.root) mounts.set(d.diskUid,d.root);
  }
  const options = { config, portalRoot, mounts, forceReprobe: fullMode, writeToDisk: true, readCurrentConfig };
  const stages={};
  for (const [key,label,run] of [
    ['gallery','画廊',scanGalleryIndex],['photos','照片',scanPhotosIndex],
    ['music','音乐',scanMusicIndex],['books','文学',scanBooksIndex],
    ['videos','影视',scanVideosIndex]
  ]) {
    try {
      stages[key]=workbenchStage(key,await run(options));
    } catch (err) {
      const error = sanitizeStageError(err, `${label}索引刷新失败`);
      stages[key]={status:'failed',error};
    }
    if (!quiet) {
      const s=stages[key];
      if (s.status==='success') console.log(label+'索引已刷新，共 '+s.count+' 项');
      else if (s.status==='failed') console.warn(`${label}索引刷新失败：${s.error || '请检查读写状态'}`);
      else console.warn(label+'部分来源离线，待重新连接后刷新');
    }
  }
  return stages;
}

/**
 * 执行完整 8 阶段（scan / publish / gallery / photos / music / books / videos / sync）离线维护刷新，
 * 返回结构化结果与建议退出码（0 正常或非严格延期；2 存在硬故障或 --strict 下延期）。
 */
export async function runMaintenanceRefresh(local, {
  fullMode = false,
  strict = false,
  quiet = false,
  mountedDrives = null
} = {}) {
  const cfgPath = path.join(local, 'config.json');
  const cfg = readJson(cfgPath);

  const runOnePass = async () => {
    const stages = newRefreshStages();
    let scanned;
    try {
      scanned = await runScan({
        portalRoot: local,
        fullMode,
        mountedDrives,
        quiet,
        autoIssueIdentity: false,
        deferPublication: true
      });
      stages.scan = { status: 'success', count: scanned.indexPayload.items.length };
    } catch (scanErr) {
      stages.scan = { status: 'failed', error: sanitizeStageError(scanErr, '主目录扫描失败') };
      throw Object.assign(new Error(`主目录扫描失败：${stages.scan.error}`), { stages });
    }

    const unlock = lockHomes([local]);
    try {
      const pubRes = publishDetailed(local, { mirror: true });
      const failedMirrors = (pubRes.mirrorResults || []).filter((m) => !m.ok);
      if (failedMirrors.length > 0) {
        const mirrorWarnings = failedMirrors.map((m) => ({
          path: m.path,
          error: sanitizeStageError(m.error, '离线镜像写入失败')
        }));
        stages.publish = { status: 'deferred', published: Boolean(pubRes.published), mirrorWarnings };
        if (!quiet) {
          console.warn(`主馆快照已安全发布，但 ${failedMirrors.length} 个外部镜像写入失败：${mirrorWarnings.map((w) => w.error).join('；')}`);
        }
      } else {
        stages.publish = { status: 'success', published: Boolean(pubRes.published) };
      }
    } catch (pubErr) {
      stages.publish = { status: 'failed', error: sanitizeStageError(pubErr, '快照发布失败') };
      throw Object.assign(new Error(`快照发布失败：${stages.publish.error}`), { stages });
    } finally {
      unlock();
    }

    Object.assign(stages, await refreshWorkbenches(local, scanned, fullMode, { quiet }));
    if (!quiet) console.log('本机已刷新 ' + scanned.indexPayload.items.length + ' 项');

    let syncResult;
    try {
      syncResult = await syncIfPrimaryOnline({ localHomeDir: local, mountedDrives, quiet });
    } catch (syncErr) {
      syncResult = {
        primaryOnline: true,
        error: sanitizeStageError(syncErr, '主盘同步失败')
      };
    }
    return { scanned, stages, syncResult };
  };

  let pass = await runOnePass();
  if (
    !pass.syncResult?.error &&
    pass.syncResult?.primaryOnline &&
    pass.syncResult?.configSyncDir === 'peer-to-local' &&
    pass.syncResult?.rescanRequiredDisks?.length > 0
  ) {
    if (!quiet) console.log('主盘配置策略已更新，正在按最新策略自动补扫在线硬盘...');
    const followPass = await runOnePass();
    if (!quiet) console.log('按新策略补扫完成：' + followPass.scanned.indexPayload.items.length + ' 项');
    pass = followPass;
  }

  const latestCfg = readJson(cfgPath);
  const summary = finishRefresh(pass.stages, pass.syncResult, Boolean(latestCfg.libraryId || cfg.libraryId));
  const exitCode = (!summary.ok || (strict && summary.outcome === 'deferred')) ? 2 : 0;

  if (!quiet) {
    if (pass.stages.sync.status === 'failed') {
      const detail = pass.stages.sync.error
        || (pass.stages.sync.failedSkipped?.length
          ? `工作台同步异常：${pass.stages.sync.failedSkipped.map((k) => `${k}(${pass.stages.sync.skippedReasons?.[k] || 'failed'})`).join('、')}`
          : '请检查主盘和工作台状态');
      console.warn(`部分同步未完成：${detail}`);
    } else if (pass.stages.sync.status === 'deferred') {
      const reasons = [];
      if (pass.syncResult?.mirrorError) reasons.push(`外部镜像待补发（${pass.syncResult.mirrorError}）`);
      if (pass.syncResult?.bookMetadataWarning) reasons.push(pass.syncResult.bookMetadataWarning);
      if (pass.syncResult?.videoMetadataWarning) reasons.push(pass.syncResult.videoMetadataWarning);
      if (pass.stages.sync.skipped?.length) reasons.push(`部分工作台来源离线或待重扫（${pass.stages.sync.skipped.join('、')}）`);
      console.warn(reasons.length > 0 ? `主盘同步待完成（已保留本机版本）：${reasons.join('；')}` : '主盘同步待完成，已保留本机版本。');
    } else if (pass.stages.sync.status === 'success') {
      console.log('主盘已同步');
    }
    if (pass.syncResult?.programDifference?.different) {
      console.warn(`程序版本差异提醒：${pass.syncResult.programDifference.summary}`);
    }
    if (pass.syncResult?.rescanRequiredDisks?.length > 0) {
      const names = pass.syncResult.rescanRequiredDisks.map((d) => `${d.label || d.diskUid}(${d.reason})`).join('、');
      console.log('以下硬盘策略已过期，待对应硬盘连接后请再次刷新：' + names);
    }
  }

  return {
    ...summary,
    syncResult: pass.syncResult,
    scanned: pass.scanned,
    exitCode
  };
}

async function main() {
  const local = path.resolve(path.dirname(__filename), '..');
  const cfgPath = path.join(local, 'config.json');
  if (!fs.existsSync(cfgPath)) {
    const examplePath = path.join(local, 'config.example.json');
    console.error(`[错误] 未找到配置文件：${cfgPath}`);
    if (fs.existsSync(examplePath)) {
      console.error(`[提示] 请先复制 config.example.json 为 config.json 并配置馆藏目录后再执行刷新。`);
    }
    process.exitCode = 1;
    return;
  }
  const cfg = readJson(cfgPath);
  const port = Number(cfg.server?.port || 18420);
  let reservation = null;
  try {
    reservation = await acquireMaintenancePort(port);
    const fullMode = process.argv.includes('--full');
    const strict = process.argv.includes('--strict');
    const result = await runMaintenanceRefresh(local, { fullMode, strict, quiet: false });
    if (result.exitCode) process.exitCode = result.exitCode;
  } catch (e) {
    console.error(sanitizeStageError(e, '刷新失败'));
    process.exitCode = 1;
  } finally {
    if (reservation && reservation.listening) reservation.close();
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  main();
}
