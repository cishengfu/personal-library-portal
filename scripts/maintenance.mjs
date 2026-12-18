import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { runScan } from './scan.mjs';
import { scanGalleryIndex } from './gallery.mjs';
import { scanPhotosIndex } from './photos.mjs';
import { scanMusicIndex } from './music.mjs';
import { scanBooksIndex } from './books.mjs';
import { readJson, publish } from './projection.mjs';
import { lockHomes } from './guard.mjs';
import { syncIfPrimaryOnline } from './sync-home.mjs';

const __filename = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tryBindPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((s) => s.destroy());
    server.once('error', (err) => {
      try { server.close(); } catch {}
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
    const scanned = await runScan({ portalRoot: local, fullMode, autoIssueIdentity: false });
    const unlock = lockHomes([local]);
    try { publish(local, { mirror: true }); } finally { unlock(); }
    try {
      const gIdx = await scanGalleryIndex({
        config: readJson(path.join(local, 'config.json')),
        portalRoot: local,
        previousIndex: fullMode ? null : undefined,
        writeToDisk: true
      });
      console.log('画廊索引已同步刷新：' + gIdx.assets.length + ' 张单图，' + gIdx.artistCollections.length + ' 部作品集');
    } catch (gErr) {
      console.warn('画廊索引同步刷新跳过：' + (gErr?.message || gErr));
    }
    try {
      const pIdx = await scanPhotosIndex({
        config: readJson(path.join(local, 'config.json')),
        portalRoot: local,
        previousIndex: fullMode ? null : undefined,
        writeToDisk: true
      });
      console.log('照片索引已同步刷新：' + pIdx.items.length + ' 项');
    } catch (pErr) {
      console.warn('照片索引同步刷新跳过：' + (pErr?.message || pErr));
    }
    try {
      const mIdx = await scanMusicIndex({
        config: readJson(path.join(local, 'config.json')),
        portalRoot: local,
        previousIndex: fullMode ? null : undefined,
        writeToDisk: true
      });
      console.log('音乐索引已同步刷新：' + mIdx.tracks.length + ' 首曲目，' + mIdx.albums.length + ' 张专辑');
    } catch (mErr) {
      console.warn('音乐索引同步刷新跳过：' + (mErr?.message || mErr));
    }
    try {
      const bIdx = await scanBooksIndex({
        config: readJson(path.join(local, 'config.json')),
        portalRoot: local,
        previousIndex: fullMode ? null : undefined,
        writeToDisk: true
      });
      console.log('文学索引已同步刷新：' + bIdx.books.length + ' 部书籍');
    } catch (bErr) {
      console.warn('文学索引同步刷新跳过：' + (bErr?.message || bErr));
    }
    console.log('本机已刷新 ' + scanned.indexPayload.items.length + ' 项');
    let r = await syncIfPrimaryOnline({ localHomeDir: local });
    if (r.primaryOnline && r.configSyncDir === 'peer-to-local' && r.rescanRequiredDisks?.length > 0) {
      console.log('主盘配置策略已更新，正在按最新策略自动补扫在线硬盘...');
      const rescan2 = await runScan({ portalRoot: local, fullMode, autoIssueIdentity: false });
      const unlock2 = lockHomes([local]);
      try { publish(local, { mirror: true }); } finally { unlock2(); }
      try {
        await scanGalleryIndex({
          config: readJson(path.join(local, 'config.json')),
          portalRoot: local,
          previousIndex: fullMode ? null : undefined,
          writeToDisk: true
        });
      } catch {}
      try {
        await scanPhotosIndex({
          config: readJson(path.join(local, 'config.json')),
          portalRoot: local,
          previousIndex: fullMode ? null : undefined,
          writeToDisk: true
        });
      } catch {}
      try {
        await scanMusicIndex({
          config: readJson(path.join(local, 'config.json')),
          portalRoot: local,
          previousIndex: fullMode ? null : undefined,
          writeToDisk: true
        });
      } catch {}
      try {
        await scanBooksIndex({
          config: readJson(path.join(local, 'config.json')),
          portalRoot: local,
          previousIndex: fullMode ? null : undefined,
          writeToDisk: true
        });
      } catch {}
      console.log('按新策略补扫完成：' + rescan2.indexPayload.items.length + ' 项');
      r = await syncIfPrimaryOnline({ localHomeDir: local });
    }
    console.log(r.dbRes?.backedUp ? '主盘已同步' : '主盘未连接或未获批准，已保留本机版本');
    if (r.rescanRequiredDisks?.length > 0) {
      const names = r.rescanRequiredDisks.map((d) => `${d.label || d.diskUid}(${d.reason})`).join('、');
      console.log('以下硬盘策略已过期，待对应硬盘连接后请再次刷新：' + names);
    }
  } catch (e) {
    console.error(e.message || '刷新失败');
    process.exitCode = 1;
  } finally {
    if (reservation && reservation.listening) reservation.close();
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  main();
}
