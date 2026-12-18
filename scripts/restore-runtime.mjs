#!/usr/bin/env node
/**
 * 个人图书馆门户 · 便携运行库体检与防杀毒误删一键还原工具（零第三方依赖）
 *
 * 用法：
 *   node scripts/restore-runtime.mjs --generate-manifest   生成/刷新 runtime/manifest.json 校验清单
 *   node scripts/restore-runtime.mjs --check               体检全部便携组件与防误删压缩包状态
 *   node scripts/restore-runtime.mjs --restore             自动从 runtime/_archives/ 解压还原缺失或损坏的组件
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PORTAL_ROOT = path.resolve(__dirname, '..');

export const RUNTIME_COMPONENTS = Object.freeze([
  { id: 'node', label: '便携版 Node.js 运行时', targetRelDir: 'runtime\\node', keyExeRel: 'runtime\\node\\node.exe', archivePrefix: 'node.7z' },
  { id: 'ffmpeg', label: '便携版 ffmpeg / ffprobe', targetRelDir: 'runtime\\ffmpeg', keyExeRel: 'runtime\\ffmpeg\\ffmpeg.exe', archivePrefix: 'ffmpeg.7z' },
  { id: '7z', label: '便携版 7-Zip 解压引擎', targetRelDir: 'runtime\\7z', keyExeRel: 'runtime\\7z\\7z.exe', archivePrefix: '7z.7z' },
  { id: 'mpvnet', label: '便携版 mpv.net 视频播放器', targetRelDir: 'runtime\\mpvnet', keyExeRel: 'runtime\\mpvnet\\mpvnet.exe', archivePrefix: 'mpvnet.7z' },
  { id: 'neeview', label: '便携版 NeeView 看图/漫画器', targetRelDir: 'runtime\\neeview', keyExeRel: 'runtime\\neeview\\NeeView.exe', archivePrefix: 'neeview.7z' },
  { id: 'foobar2000', label: '便携版 foobar2000 音频播放器', targetRelDir: 'runtime\\foobar2000', keyExeRel: 'runtime\\foobar2000\\foobar2000.exe', archivePrefix: 'foobar2000.7z' },
  { id: 'browser-primary', label: '主力便携浏览器 (Ungoogled-Chromium)', targetRelDir: 'runtime\\browsers\\primary', keyExeRel: 'runtime\\browsers\\primary\\chrome.exe', archivePrefix: 'browser-primary-' },
  { id: 'browser-backup', label: '兜底便携浏览器 (Google Chrome Portable)', targetRelDir: 'runtime\\browsers\\backup', keyExeRel: 'runtime\\browsers\\backup\\chrome.exe', archivePrefix: 'browser-backup-' },
  {
    id: 'launchers',
    label: '根目录三枚无箭头启动器 (.exe)',
    targetRelDir: '.',
    keyExeRel: '1.【点我打开】个人图书馆（完整版）.exe',
    extraExeRels: [
      '1.5.【异机随身零留痕】个人图书馆（全便携版）.exe',
      '2.一键刷新目录与本机快照.exe'
    ],
    archivePrefix: 'launchers.7z'
  }
]);

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').toUpperCase();
}

function findArchiveForComponent(archivesDir, prefix) {
  if (!fs.existsSync(archivesDir)) return '';
  const files = fs.readdirSync(archivesDir);
  const exact = files.find((f) => f.toLowerCase() === prefix.toLowerCase());
  if (exact) return exact;
  const matched = files.filter((f) => f.toLowerCase().startsWith(prefix.toLowerCase()) && /\.(7z|zip)$/i.test(f));
  matched.sort();
  return matched[matched.length - 1] || '';
}

export function generateRuntimeManifest(portalRoot = DEFAULT_PORTAL_ROOT) {
  const runtimeDir = path.join(portalRoot, 'runtime');
  const archivesDir = path.join(runtimeDir, '_archives');
  const manifestPath = path.join(runtimeDir, 'manifest.json');

  const components = [];
  for (const spec of RUNTIME_COMPONENTS) {
    const exeAbs = path.join(portalRoot, spec.keyExeRel);
    const exeExists = fs.existsSync(exeAbs) && fs.statSync(exeAbs).isFile();
    const archiveName = findArchiveForComponent(archivesDir, spec.archivePrefix);
    const archiveAbs = archiveName ? path.join(archivesDir, archiveName) : '';
    const archiveExists = Boolean(archiveAbs && fs.existsSync(archiveAbs));
    const extraExes = (spec.extraExeRels || []).map((rel) => {
      const abs = path.join(portalRoot, rel);
      const ok = fs.existsSync(abs) && fs.statSync(abs).isFile();
      return {
        rel,
        sha256: ok ? sha256File(abs) : '',
        sizeBytes: ok ? fs.statSync(abs).size : 0
      };
    });
    components.push({
      id: spec.id,
      label: spec.label,
      targetRelDir: spec.targetRelDir,
      keyExeRel: spec.keyExeRel,
      keyExeSha256: exeExists ? sha256File(exeAbs) : '',
      keyExeSizeBytes: exeExists ? fs.statSync(exeAbs).size : 0,
      ...(extraExes.length > 0 ? { extraExes } : {}),
      archiveRelPath: archiveExists ? `runtime\\_archives\\${archiveName}` : '',
      archiveSha256: archiveExists ? sha256File(archiveAbs) : '',
      archiveSizeBytes: archiveExists ? fs.statSync(archiveAbs).size : 0
    });
  }

  const manifest = {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    components
  };
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { manifestPath, manifest };
}

export function inspectRuntimeHealth(portalRoot = DEFAULT_PORTAL_ROOT) {
  const manifestPath = path.join(portalRoot, 'runtime', 'manifest.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  const manifestById = new Map((manifest?.components || []).map((c) => [c.id, c]));

  const results = [];
  for (const spec of RUNTIME_COMPONENTS) {
    const rec = manifestById.get(spec.id) || {};
    const exeAbs = path.join(portalRoot, spec.keyExeRel);
    const exeExists = fs.existsSync(exeAbs) && fs.statSync(exeAbs).isFile();
    const archiveRel = rec.archiveRelPath || (() => {
      const n = findArchiveForComponent(path.join(portalRoot, 'runtime', '_archives'), spec.archivePrefix);
      return n ? `runtime\\_archives\\${n}` : '';
    })();
    const archiveAbs = archiveRel ? path.join(portalRoot, archiveRel) : '';
    const archiveExists = Boolean(archiveAbs && fs.existsSync(archiveAbs));
    let status = 'ok';
    let actualSha = '';
    if (!exeExists) {
      status = 'missing';
    } else if (rec.keyExeSha256) {
      actualSha = sha256File(exeAbs);
      if (actualSha !== String(rec.keyExeSha256).toUpperCase()) {
        status = 'hash_mismatch';
      }
    }
    // 若组件包含多枚附属入口（如三枚根目录启动壳），逐一核验存在性与 SHA-256
    if (status === 'ok' && Array.isArray(spec.extraExeRels) && spec.extraExeRels.length > 0) {
      const expectedByRel = new Map((rec.extraExes || []).map((e) => [String(e.rel || '').toLowerCase(), e]));
      for (const extraRel of spec.extraExeRels) {
        const extraAbs = path.join(portalRoot, extraRel);
        if (!fs.existsSync(extraAbs) || !fs.statSync(extraAbs).isFile()) {
          status = 'missing';
          break;
        }
        const exp = expectedByRel.get(extraRel.toLowerCase());
        if (exp && exp.sha256) {
          const got = sha256File(extraAbs);
          if (got !== String(exp.sha256).toUpperCase()) {
            status = 'hash_mismatch';
            break;
          }
        }
      }
    }
    results.push({
      id: spec.id,
      label: spec.label,
      status,
      exeRel: spec.keyExeRel,
      targetRelDir: spec.targetRelDir,
      archiveRel,
      archiveExists,
      expectedSha256: rec.keyExeSha256 || '',
      actualSha256: actualSha
    });
  }
  return results;
}

function extractArchiveToDir(archiveAbs, targetAbsDir, sevenZipExe, portalRoot = DEFAULT_PORTAL_ROOT) {
  const ext = path.extname(archiveAbs).toLowerCase();
  const runtimeDir = path.join(portalRoot, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const tmpDir = path.join(runtimeDir, `._restore_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    if (sevenZipExe && fs.existsSync(sevenZipExe)) {
      execFileSync(sevenZipExe, ['x', '-y', `-o${tmpDir}`, archiveAbs], { windowsHide: true, stdio: 'pipe' });
    } else if (ext === '.zip') {
      execFileSync('powershell.exe', [
        '-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${archiveAbs.replace(/'/g, "''")}' -DestinationPath '${tmpDir.replace(/'/g, "''")}' -Force`
      ], { windowsHide: true, stdio: 'pipe' });
    } else {
      throw new Error('缺少 7z.exe，无法解压 .7z 冷备压缩包');
    }

    const entries = fs.readdirSync(tmpDir, { withFileTypes: true });
    const srcRoot = (entries.length === 1 && entries[0].isDirectory())
      ? path.join(tmpDir, entries[0].name)
      : tmpDir;

    fs.mkdirSync(targetAbsDir, { recursive: true });
    for (const ent of fs.readdirSync(srcRoot)) {
      const from = path.join(srcRoot, ent);
      const to = path.join(targetAbsDir, ent);
      fs.rmSync(to, { recursive: true, force: true });
      fs.renameSync(from, to);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function restoreMissingRuntime(portalRoot = DEFAULT_PORTAL_ROOT, { onlyIds = null, force = false } = {}) {
  const report = inspectRuntimeHealth(portalRoot);
  let sevenZipExe = path.join(portalRoot, 'runtime', '7z', '7z.exe');
  if (!fs.existsSync(sevenZipExe)) {
    const mpv7z = path.join(portalRoot, 'runtime', 'mpvnet', '7z.exe');
    if (fs.existsSync(mpv7z)) sevenZipExe = mpv7z;
  }

  const actions = [];
  for (const item of report) {
    if (onlyIds && !onlyIds.has(item.id)) continue;
    if (!force && item.status === 'ok') {
      actions.push({ id: item.id, action: 'skip_ok' });
      continue;
    }
    if (!item.archiveExists) {
      actions.push({ id: item.id, action: 'failed_no_archive', status: item.status });
      continue;
    }
    try {
      extractArchiveToDir(path.join(portalRoot, item.archiveRel), path.join(portalRoot, item.targetRelDir), sevenZipExe, portalRoot);
      const exeAbs = path.join(portalRoot, item.exeRel);
      const spec = RUNTIME_COMPONENTS.find((s) => s.id === item.id);
      const allExtrasOk = !(spec && Array.isArray(spec.extraExeRels)) || spec.extraExeRels.every((r) => fs.existsSync(path.join(portalRoot, r)));
      const okNow = fs.existsSync(exeAbs) && allExtrasOk;
      actions.push({ id: item.id, action: okNow ? 'restored' : 'failed_after_extract' });
    } catch (err) {
      actions.push({ id: item.id, action: 'error', error: err.message });
    }
  }
  return actions;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const rootDir = (rootIdx >= 0 && args[rootIdx + 1]) ? path.resolve(args[rootIdx + 1]) : DEFAULT_PORTAL_ROOT;

  if (args.includes('--generate-manifest')) {
    const { manifestPath, manifest } = generateRuntimeManifest(rootDir);
    console.log(`已生成运行库校验清单：${manifestPath}`);
    for (const c of manifest.components) {
      console.log(`  - ${c.id.padEnd(16)} exe=${c.keyExeSha256 ? c.keyExeSha256.slice(0, 12) : 'MISSING'}  archive=${c.archiveRelPath || 'MISSING'}`);
    }
  } else if (args.includes('--restore')) {
    const force = args.includes('--force');
    const actions = restoreMissingRuntime(rootDir, { force });
    for (const a of actions) {
      console.log(`  - ${a.id.padEnd(16)} ${a.action}${a.error ? ' (' + a.error + ')' : ''}`);
    }
    if (actions.some((a) => a.action.startsWith('failed') || a.action === 'error')) {
      process.exit(1);
    }
  } else {
    const report = inspectRuntimeHealth(rootDir);
    let anyBad = false;
    for (const r of report) {
      if (r.status !== 'ok') anyBad = true;
      console.log(`  [${r.status.toUpperCase().padEnd(13)}] ${r.id.padEnd(16)} ${r.label} | archive=${r.archiveExists ? 'OK' : 'MISSING'}`);
    }
    if (anyBad) process.exit(2);
  }
}
