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

// 将 7z 置于首位：当 7z 与其他 .7z 组件同时缺失时先恢复 7z（可由 7z.zip + PowerShell 兜底自愈），再恢复后续组件。
export const RUNTIME_COMPONENTS = Object.freeze([
  {
    id: '7z',
    label: '便携版 7-Zip 解压引擎',
    targetRelDir: 'runtime\\7z',
    keyExeRel: 'runtime\\7z\\7z.exe',
    extraExeRels: ['runtime\\7z\\7z.dll'],
    archivePrefix: '7z'
  },
  {
    id: 'node',
    label: '便携版 Node.js 运行时',
    targetRelDir: 'runtime\\node',
    keyExeRel: 'runtime\\node\\node.exe',
    archivePrefix: 'node'
  },
  {
    id: 'ffmpeg',
    label: '便携版 ffmpeg / ffprobe',
    targetRelDir: 'runtime\\ffmpeg',
    keyExeRel: 'runtime\\ffmpeg\\ffmpeg.exe',
    extraExeRels: ['runtime\\ffmpeg\\ffprobe.exe'],
    archivePrefix: 'ffmpeg'
  },
  {
    id: 'mpvnet',
    label: '便携版 mpv.net 视频播放器',
    targetRelDir: 'runtime\\mpvnet',
    keyExeRel: 'runtime\\mpvnet\\mpvnet.exe',
    archivePrefix: 'mpvnet',
    preserveUserPaths: ['portable_config']
  },
  {
    id: 'neeview',
    label: '便携版 NeeView 看图/漫画器',
    targetRelDir: 'runtime\\neeview',
    keyExeRel: 'runtime\\neeview\\NeeView.exe',
    archivePrefix: 'neeview',
    preserveUserPaths: ['Profile', 'UserSetting.json', 'History.json', 'Bookmark.json', 'Cache.db']
  },
  {
    id: 'foobar2000',
    label: '便携版 foobar2000 音频播放器',
    targetRelDir: 'runtime\\foobar2000',
    keyExeRel: 'runtime\\foobar2000\\foobar2000.exe',
    archivePrefix: 'foobar2000',
    preserveUserPaths: [
      'configuration',
      'playlists',
      'playlists-v2.0',
      'user-components',
      'user-components-x64',
      'library',
      'index-data',
      'theme.fth',
      'portable_mode_enabled'
    ]
  },
  {
    id: 'browser-primary',
    label: '主力便携浏览器 (Ungoogled-Chromium)',
    targetRelDir: 'runtime\\browsers\\primary',
    keyExeRel: 'runtime\\browsers\\primary\\chrome.exe',
    archivePrefix: 'browser-primary'
  },
  {
    id: 'browser-backup',
    label: '兜底便携浏览器 (Google Chrome Portable)',
    targetRelDir: 'runtime\\browsers\\backup',
    keyExeRel: 'runtime\\browsers\\backup\\chrome.exe',
    archivePrefix: 'browser-backup'
  },
  {
    id: 'launchers',
    label: '根目录三枚无箭头启动器 (.exe)',
    targetRelDir: '.',
    keyExeRel: '1.【点我打开】个人图书馆（完整版）.exe',
    extraExeRels: [
      '1.5.【异机随身零留痕】个人图书馆（全便携版）.exe',
      '2.一键刷新目录与本机快照.exe'
    ],
    archivePrefix: 'launchers'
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

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeArchivePrefix(prefix) {
  return String(prefix || '')
    .replace(/\.(7z|zip)(\.001)?$/i, '')
    .replace(/[-_.]+$/, '');
}

/**
 * 判断压缩包文件名是否匹配指定组件前缀。
 * 支持：.7z、.zip、带版本号（- / _ / . 分隔）及 .7z.001 / .zip.001 分卷首页。
 */
export function isMatchingArchiveName(fileName, prefix) {
  const base = normalizeArchivePrefix(prefix);
  if (!base || !fileName) return false;
  const re = new RegExp(`^${escapeRegExp(base)}(?:(?:[-_.].*)?\\.(?:7z|zip)(?:\\.001)?)$`, 'i');
  return re.test(fileName);
}

function isSubPathCaseInsensitive(parentReal, childReal) {
  const rel = path.win32.relative(parentReal.toLowerCase(), childReal.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel));
}

/**
 * 校验目标路径位于 baseDir 内部且相对路径各段不含符号链接/NTFS Junction。
 * 允许 baseDir 自身及祖先目录位于 Junction / 联接目录中，不误伤合法部署。
 */
function isSafePathInsideBase(baseDir, targetPath) {
  const absBase = path.resolve(baseDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absBase, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;

  if (rel) {
    let cur = absBase;
    for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) break;
      if (st.isSymbolicLink()) return false;
    }
  }

  const baseExists = fs.existsSync(absBase);
  const targetExists = fs.existsSync(absTarget);
  if (baseExists && targetExists) {
    const realBase = fs.realpathSync.native(absBase);
    const realTarget = fs.realpathSync.native(absTarget);
    if (!isSubPathCaseInsensitive(realBase, realTarget)) return false;
  }
  return true;
}

/**
 * 计算组件内文件相对 targetRelDir 的保留子目录相对路径，禁止路径穿越。
 */
function resolveRelInsideTarget(targetRelDir, fileRel) {
  const normTarget = path.win32.normalize(String(targetRelDir || '.'));
  const normFile = path.win32.normalize(String(fileRel || ''));
  const subRel = path.win32.relative(normTarget, normFile);
  if (!subRel || subRel === '.' || subRel.startsWith('..') || path.win32.isAbsolute(subRel)) {
    throw new Error(`组件文件路径超出目标目录范围：${fileRel}`);
  }
  return subRel;
}

function findArchiveForComponent(archivesDir, prefix) {
  if (!fs.existsSync(archivesDir)) return '';
  const base = normalizeArchivePrefix(prefix).toLowerCase();
  if (!base) return '';
  const files = fs.readdirSync(archivesDir).filter((f) => isMatchingArchiveName(f, base));
  if (files.length === 0) return '';

  // 优先精确匹配无版本号包名，其次按自然序取最新版本
  const exactOrder = [`${base}.7z`, `${base}.zip`, `${base}.7z.001`, `${base}.zip.001`];
  for (const name of exactOrder) {
    const hit = files.find((f) => f.toLowerCase() === name);
    if (hit) return hit;
  }
  files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return files[files.length - 1] || '';
}

function findFollowingArchiveParts(archivesDir, firstVolumeName) {
  if (!/\.(7z|zip)\.001$/i.test(firstVolumeName) || !fs.existsSync(archivesDir)) return [];
  const stem = firstVolumeName.slice(0, -3);
  const stemRe = new RegExp(`^${escapeRegExp(stem)}(\\d{3,})$`, 'i');
  const parts = [];
  for (const name of fs.readdirSync(archivesDir)) {
    const m = name.match(stemRe);
    if (!m) continue;
    const num = Number(m[1]);
    if (num >= 2) parts.push({ name, num });
  }
  parts.sort((a, b) => a.num - b.num);
  return parts.map((p) => p.name);
}

function resolvePowershellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

export function generateRuntimeManifest(portalRoot = DEFAULT_PORTAL_ROOT, { components: componentSpecs = RUNTIME_COMPONENTS } = {}) {
  const absRoot = path.resolve(portalRoot);
  const runtimeDir = path.join(absRoot, 'runtime');
  const archivesDir = path.join(runtimeDir, '_archives');
  const manifestPath = path.join(runtimeDir, 'manifest.json');

  const components = [];
  for (const spec of componentSpecs) {
    const exeAbs = path.join(absRoot, spec.keyExeRel);
    const exeSafe = isSafePathInsideBase(absRoot, exeAbs);
    const exeStat = exeSafe ? fs.lstatSync(exeAbs, { throwIfNoEntry: false }) : null;
    const exeExists = Boolean(exeStat?.isFile());

    const archiveName = findArchiveForComponent(archivesDir, spec.archivePrefix);
    const archiveAbs = archiveName ? path.join(archivesDir, archiveName) : '';
    const archiveSafe = Boolean(archiveAbs && isSafePathInsideBase(absRoot, archiveAbs));
    const archiveStat = archiveSafe ? fs.lstatSync(archiveAbs, { throwIfNoEntry: false }) : null;
    const archiveExists = Boolean(archiveStat?.isFile());

    const archiveParts = archiveExists
      ? findFollowingArchiveParts(archivesDir, archiveName).map((partName) => {
          const partAbs = path.join(archivesDir, partName);
          const partSafe = isSafePathInsideBase(absRoot, partAbs);
          const partStat = partSafe ? fs.lstatSync(partAbs, { throwIfNoEntry: false }) : null;
          const ok = Boolean(partStat?.isFile());
          return {
            rel: `runtime\\_archives\\${partName}`,
            sha256: ok ? sha256File(partAbs) : '',
            sizeBytes: ok ? partStat.size : 0
          };
        })
      : [];

    const extraExes = (spec.extraExeRels || []).map((rel) => {
      const abs = path.join(absRoot, rel);
      const safe = isSafePathInsideBase(absRoot, abs);
      const st = safe ? fs.lstatSync(abs, { throwIfNoEntry: false }) : null;
      const ok = Boolean(st?.isFile());
      return {
        rel,
        sha256: ok ? sha256File(abs) : '',
        sizeBytes: ok ? st.size : 0
      };
    });

    components.push({
      id: spec.id,
      label: spec.label,
      targetRelDir: spec.targetRelDir,
      keyExeRel: spec.keyExeRel,
      keyExeSha256: exeExists ? sha256File(exeAbs) : '',
      keyExeSizeBytes: exeExists ? exeStat.size : 0,
      ...(extraExes.length > 0 ? { extraExes } : {}),
      archiveRelPath: archiveExists ? `runtime\\_archives\\${archiveName}` : '',
      archiveSha256: archiveExists ? sha256File(archiveAbs) : '',
      archiveSizeBytes: archiveExists ? archiveStat.size : 0,
      ...(archiveParts.length > 0 ? { archiveParts } : {})
    });
  }

  const manifest = {
    schemaVersion: '1.1.0',
    generatedAt: new Date().toISOString(),
    components
  };
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { manifestPath, manifest };
}

function verifiedFile(baseDir, file, expected) {
  if (!isSafePathInsideBase(baseDir, file)) {
    return { status: 'missing', actualSha256: '' };
  }
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    return { status: 'missing', actualSha256: '' };
  }
  const actualSha256 = sha256File(file);
  if (!expected) {
    return { status: 'unverified', actualSha256 };
  }
  return {
    status: actualSha256 === String(expected).toUpperCase() ? 'ok' : 'hash_mismatch',
    actualSha256
  };
}

function checkProgram(dir, spec, rec, safetyBase = dir) {
  const extras = new Map((rec.extraExes || []).map((e) => [path.win32.normalize(e.rel).toLowerCase(), e.sha256]));
  const unverifiedExtras = [];
  let primaryActualSha256 = '';
  let firstBadStatus = '';

  const allRels = [spec.keyExeRel, ...(spec.extraExeRels || [])];
  for (const rel of allRels) {
    const primary = rel === spec.keyExeRel;
    const subRel = resolveRelInsideTarget(spec.targetRelDir, rel);
    const expected = primary ? rec.keyExeSha256 : extras.get(path.win32.normalize(rel).toLowerCase());
    const { status, actualSha256 } = verifiedFile(safetyBase, path.join(dir, subRel), expected);
    if (primary) primaryActualSha256 = actualSha256;

    // 旧 1.0.0 清单未记录的配套文件仍检查存在性，并明确标出未比对哈希。
    if (!primary && status === 'unverified') {
      unverifiedExtras.push(rel);
      continue;
    }
    if (status !== 'ok' && !firstBadStatus) {
      firstBadStatus = status;
    }
  }

  return {
    status: firstBadStatus || 'ok',
    unverifiedExtras,
    actualSha256: primaryActualSha256
  };
}

function verifyArchiveBundle(portalRoot, archivesDir, spec, rec) {
  const fallbackName = findArchiveForComponent(archivesDir, spec.archivePrefix);
  const archiveRel = rec.archiveRelPath || (fallbackName ? `runtime\\_archives\\${fallbackName}` : '');
  if (!archiveRel) {
    return { archiveRel: '', archiveStatus: 'missing', archiveActualSha256: '' };
  }
  const archiveAbs = path.resolve(portalRoot, archiveRel);
  const inArchivesDir = path.dirname(archiveAbs).toLowerCase() === path.resolve(archivesDir).toLowerCase();
  const validName = isMatchingArchiveName(path.basename(archiveAbs), spec.archivePrefix);
  if (!inArchivesDir || !validName) {
    return { archiveRel, archiveStatus: 'missing', archiveActualSha256: '' };
  }

  const head = verifiedFile(portalRoot, archiveAbs, rec.archiveSha256);
  if (head.status !== 'ok') {
    return { archiveRel, archiveStatus: head.status, archiveActualSha256: head.actualSha256 };
  }

  // 分卷包同步校验所有登记分卷，防任一后续卷缺失或损坏漏检
  if (Array.isArray(rec.archiveParts) && rec.archiveParts.length > 0) {
    for (const part of rec.archiveParts) {
      const partAbs = path.resolve(portalRoot, part.rel || '');
      if (path.dirname(partAbs).toLowerCase() !== path.resolve(archivesDir).toLowerCase()) {
        return { archiveRel, archiveStatus: 'missing', archiveActualSha256: head.actualSha256 };
      }
      const partCheck = verifiedFile(portalRoot, partAbs, part.sha256);
      if (partCheck.status !== 'ok') {
        return { archiveRel, archiveStatus: partCheck.status, archiveActualSha256: head.actualSha256 };
      }
    }
  }

  return { archiveRel, archiveStatus: 'ok', archiveActualSha256: head.actualSha256 };
}

function inspectOne(portalRoot, spec, rec) {
  const absRoot = path.resolve(portalRoot);
  const dir = path.resolve(absRoot, spec.targetRelDir);
  const archives = path.join(absRoot, 'runtime', '_archives');
  const { archiveRel, archiveStatus, archiveActualSha256 } = verifyArchiveBundle(absRoot, archives, spec, rec);
  const program = checkProgram(dir, spec, rec, absRoot);

  return {
    id: spec.id,
    label: spec.label,
    status: program.status,
    unverifiedExtras: program.unverifiedExtras,
    exeRel: spec.keyExeRel,
    targetRelDir: spec.targetRelDir,
    archiveRel,
    archiveExists: archiveStatus !== 'missing',
    archiveStatus,
    archiveActualSha256,
    canRestore: archiveStatus === 'ok' && Boolean(rec.keyExeSha256),
    expectedSha256: rec.keyExeSha256 || '',
    actualSha256: program.actualSha256
  };
}

function records(root) {
  const f = path.join(path.resolve(root), 'runtime', 'manifest.json');
  if (!fs.existsSync(f)) return new Map();
  const manifest = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
  if (!['1.0.0', '1.1.0'].includes(manifest.schemaVersion) || !Array.isArray(manifest.components)) {
    throw new Error('运行库清单版本或结构不兼容。');
  }
  return new Map(manifest.components.map((c) => [c.id, c]));
}

export function inspectRuntimeHealth(portalRoot = DEFAULT_PORTAL_ROOT, { components = RUNTIME_COMPONENTS } = {}) {
  const absRoot = path.resolve(portalRoot);
  const byId = records(absRoot);
  return components.map((spec) => inspectOne(absRoot, spec, byId.get(spec.id) || {}));
}

function requireOrdinaryTree(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink() || !(ent.isFile() || ent.isDirectory())) {
      throw new Error('冷备包内包含不支持的符号链接或特殊文件类型。');
    }
    if (ent.isDirectory()) {
      requireOrdinaryTree(path.join(dir, ent.name));
    }
  }
}

function collectFilesRel(baseDir, currentDir = baseDir, out = []) {
  for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, ent.name);
    if (ent.isDirectory()) {
      collectFilesRel(baseDir, full, out);
    } else if (ent.isFile()) {
      out.push(path.win32.relative(baseDir, full));
    }
  }
  return out;
}

function resolveExtractedSourceDir(tempDir, spec, rec) {
  if (checkProgram(tempDir, spec, rec, tempDir).status === 'ok') {
    return tempDir;
  }
  // 若压缩包顶层只包了一层外框目录（如 node-v24/），自动剥离后再次校验；
  // 若组件本身子目录就在顶层（如 App/bin/sub.exe），上一步已直接命中 tempDir 不会误剥。
  const entries = fs.readdirSync(tempDir, { withFileTypes: true });
  if (entries.length === 1 && entries[0].isDirectory()) {
    const nested = path.join(tempDir, entries[0].name);
    if (checkProgram(nested, spec, rec, nested).status === 'ok') {
      return nested;
    }
  }
  throw new Error('包内程序或配套文件与清单不一致，原件未动。');
}

function isProtectedUserRel(spec, rel, requiredKeySet) {
  const norm = path.win32.normalize(rel).toLowerCase();
  if (requiredKeySet.has(norm)) return false;
  for (const rule of spec.preserveUserPaths || []) {
    const normRule = path.win32.normalize(rule).toLowerCase();
    if (norm === normRule || norm.startsWith(normRule + '\\')) return true;
  }
  return false;
}

function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function filesIdentical(fileA, fileB) {
  const stA = fs.lstatSync(fileA, { throwIfNoEntry: false });
  const stB = fs.lstatSync(fileB, { throwIfNoEntry: false });
  if (!stA?.isFile() || !stB?.isFile()) return false;
  if (stA.size !== stB.size) return false;
  return sha256File(fileA) === sha256File(fileB);
}

function restoreComponent(root, spec, rec, archiveRel, tool, { force = false } = {}) {
  const absRoot = path.resolve(root);
  const runtime = path.join(absRoot, 'runtime');
  const archivesDir = path.join(runtime, '_archives');
  if (!isSafePathInsideBase(absRoot, runtime)) {
    throw new Error('运行库目录包含异常链接，已中止还原。');
  }
  fs.mkdirSync(runtime, { recursive: true });

  const tx = fs.mkdtempSync(path.join(runtime, '._restore-tmp-'));
  const temp = path.join(tx, 'new');
  const backupRoot = path.join(runtime, 'backups');
  const backupDir = path.join(
    backupRoot,
    `restore-${spec.id}-${formatBackupTimestamp()}-${crypto.randomBytes(2).toString('hex')}`
  );
  const target = path.resolve(absRoot, spec.targetRelDir);
  const archiveAbs = path.resolve(absRoot, archiveRel);

  const actions = [];
  const preservedUserFiles = [];
  let hasBackup = false;
  let rollbackFailed = false;

  const ensureBackupParent = (backupPath) => {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    hasBackup = true;
  };

  const ensureSafeDir = (dirPath) => {
    const rel = path.relative(absRoot, path.resolve(dirPath));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('目标目录超出门户根目录范围。');
    }
    let cur = absRoot;
    for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        fs.mkdirSync(cur);
        actions.push({ type: 'mkdir', dir: cur });
      } else if (st.isSymbolicLink()) {
        throw new Error('目标目录内包含符号链接，已中止还原。');
      } else if (!st.isDirectory()) {
        // 中间路径原本是个普通文件（与包内目录结构冲突），先移入备份目录再建目录；按同一 LIFO 栈保证回滚先删目录再还原旧文件
        const relFromTarget = path.win32.relative(target, cur);
        const backupPath = path.join(backupDir, relFromTarget || path.basename(cur));
        ensureBackupParent(backupPath);
        const a = { type: 'file', dest: cur, old: backupPath, next: null, saved: false, switched: false };
        actions.push(a);
        fs.renameSync(cur, backupPath);
        a.saved = true;
        fs.mkdirSync(cur);
        actions.push({ type: 'mkdir', dir: cur });
      }
    }
  };

  try {
    fs.mkdirSync(temp);
    if (verifyArchiveBundle(absRoot, archivesDir, spec, rec).archiveStatus !== 'ok') {
      throw new Error('冷备包校验异常。');
    }

    if (tool) {
      execFileSync(tool, ['x', '-y', '-o' + temp, archiveAbs], { windowsHide: true, stdio: 'pipe' });
    } else if (path.extname(archiveAbs).toLowerCase() === '.zip') {
      execFileSync(
        resolvePowershellExe(),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Expand-Archive -LiteralPath $env:PLP_ARCHIVE -DestinationPath $env:PLP_OUTPUT -Force -ErrorAction Stop"
        ],
        {
          windowsHide: true,
          stdio: 'pipe',
          env: { ...process.env, PLP_ARCHIVE: archiveAbs, PLP_OUTPUT: temp }
        }
      );
    } else {
      throw new Error('没有可用的 7-Zip，请先修复解压工具。');
    }

    requireOrdinaryTree(temp);
    const src = resolveExtractedSourceDir(temp, spec, rec);
    if (verifyArchiveBundle(absRoot, archivesDir, spec, rec).archiveStatus !== 'ok') {
      throw new Error('解压过程中冷备包已改变。');
    }

    const launchers = spec.id === 'launchers';
    const requiredSubRels = [spec.keyExeRel, ...(spec.extraExeRels || [])].map((rel) =>
      resolveRelInsideTarget(spec.targetRelDir, rel)
    );
    const requiredKeySet = new Set(requiredSubRels.map((r) => path.win32.normalize(r).toLowerCase()));

    // 根目录仅允许处理登记的三枚启动器；便携组件按冷备包文件级合并替换，保留冷备包不含的全部用户数据与目录。
    const candidateRels = launchers ? requiredSubRels : collectFilesRel(src);

    if (!isSafePathInsideBase(absRoot, target)) {
      throw new Error('组件目标位置包含符号链接，已中止还原。');
    }
    const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (targetStat && !targetStat.isDirectory()) {
      throw new Error('组件目标位置不是目录，已中止还原。');
    }

    // 预先检测目标树内是否存在符号链接逃逸，避免写到一半才报错
    for (const subRel of candidateRels) {
      const destFile = path.join(target, subRel);
      if (!isSafePathInsideBase(target, destFile)) {
        throw new Error(`组件内部路径不符合预期：${subRel}`);
      }
      const st = fs.lstatSync(destFile, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        throw new Error(`组件内部存在符号链接：${subRel}`);
      }
    }

    if (!launchers) {
      ensureSafeDir(target);
    }

    for (const subRel of candidateRels) {
      const srcFile = path.join(src, subRel);
      const destFile = path.join(target, subRel);
      const st = fs.lstatSync(destFile, { throwIfNoEntry: false });

      // 便携组件在非强制模式下，若激活目录已存在同名用户配置文件，保留用户现行配置不被出厂默认覆盖
      if (!launchers && !force && st?.isFile() && isProtectedUserRel(spec, subRel, requiredKeySet)) {
        preservedUserFiles.push(subRel);
        continue;
      }

      // 目标文件已存在且逐字节完全一致时直接复用，避免产生冗余备份副本
      if (st?.isFile() && filesIdentical(destFile, srcFile)) {
        continue;
      }

      ensureSafeDir(path.dirname(destFile));
      const backupPath = path.join(backupDir, subRel);
      const a = { type: 'file', dest: destFile, old: backupPath, next: srcFile, saved: false, switched: false };
      actions.push(a);

      const curSt = fs.lstatSync(destFile, { throwIfNoEntry: false });
      if (curSt) {
        if (curSt.isSymbolicLink()) throw new Error(`组件位置不符合预期：${subRel}`);
        ensureBackupParent(backupPath);
        fs.renameSync(destFile, backupPath);
        a.saved = true;
      }
      fs.renameSync(srcFile, destFile);
      a.switched = true;
    }

    if (checkProgram(target, spec, rec, absRoot).status !== 'ok') {
      throw new Error('还原后复检失败。');
    }

    return {
      backupDir: hasBackup ? backupDir : null,
      preservedUserFiles
    };
  } catch (err) {
    for (const a of actions.reverse()) {
      try {
        if (a.type === 'mkdir') {
          try {
            fs.rmdirSync(a.dir);
          } catch {
            // 忽略非空目录
          }
          continue;
        }
        if (a.switched && a.next) {
          fs.mkdirSync(path.dirname(a.next), { recursive: true });
          fs.renameSync(a.dest, a.next);
        }
        if (a.saved) {
          fs.mkdirSync(path.dirname(a.dest), { recursive: true });
          fs.renameSync(a.old, a.dest);
        }
      } catch {
        rollbackFailed = true;
      }
    }
    if (!rollbackFailed && hasBackup && isSafePathInsideBase(runtime, backupDir)) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
    if (rollbackFailed) {
      throw new Error(`回滚未完成，原件保留在 ${backupDir}`);
    }
    throw err;
  } finally {
    // 彻底递归清理临时解压目录，修复非空 rmdirSync 静默残留
    const txStat = fs.lstatSync(tx, { throwIfNoEntry: false });
    if (txStat && !txStat.isSymbolicLink() && isSafePathInsideBase(runtime, tx)) {
      try {
        fs.rmSync(tx, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
    // 若 backups 根下为空则顺手清理空外壳
    try {
      if (fs.existsSync(backupRoot) && fs.readdirSync(backupRoot).length === 0) {
        fs.rmdirSync(backupRoot);
      }
    } catch {}
  }
}

export function restoreMissingRuntime(
  portalRoot = DEFAULT_PORTAL_ROOT,
  { onlyIds = null, force = false, allowSystem7z = true, components = RUNTIME_COMPONENTS } = {}
) {
  const root = path.resolve(portalRoot);
  const byId = records(root);
  const actions = [];
  const engine = components.find((s) => s.id === '7z') || RUNTIME_COMPONENTS.find((s) => s.id === '7z');

  for (const spec of components) {
    const id = spec.id;
    if (onlyIds && !onlyIds.has(id)) continue;
    const rec = byId.get(id) || {};
    try {
      const item = inspectOne(root, spec, rec);
      if (!force && item.status === 'ok') {
        actions.push({ id, action: 'skip_ok', archiveStatus: item.archiveStatus });
        continue;
      }
      if (!item.canRestore) {
        actions.push({ id, action: 'failed_archive', archiveStatus: item.archiveStatus });
        continue;
      }

      const engineDir = path.resolve(root, engine.targetRelDir);
      const toolOk = checkProgram(engineDir, engine, byId.get('7z') || {}, root).status === 'ok';
      const installed = allowSystem7z
        ? path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe')
        : '';
      const tool = toolOk
        ? path.resolve(root, engine.keyExeRel)
        : (installed && fs.existsSync(installed) ? installed : null);

      const { backupDir, preservedUserFiles } = restoreComponent(root, spec, rec, item.archiveRel, tool, { force });
      actions.push({
        id,
        action: 'restored',
        backupDir,
        ...(preservedUserFiles.length > 0 ? { preservedUserFiles } : {})
      });
    } catch (err) {
      actions.push({ id, action: 'error', error: err.message });
    }
  }
  return actions;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  try {
    const args = process.argv.slice(2);
    const rootIdx = args.indexOf('--root');
    const rootDir = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : DEFAULT_PORTAL_ROOT;

    if (args.includes('--generate-manifest')) {
      const { manifestPath, manifest } = generateRuntimeManifest(rootDir);
      console.log(`已生成运行库校验清单：${manifestPath}`);
      for (const c of manifest.components) {
        console.log(
          `  - ${c.id.padEnd(16)} exe=${c.keyExeSha256 ? c.keyExeSha256.slice(0, 12) : 'MISSING'}  archive=${c.archiveRelPath || 'MISSING'}`
        );
      }
    } else if (args.includes('--restore')) {
      const force = args.includes('--force');
      const selector = args.indexOf('--only');
      const only = selector === -1 ? null : args[selector + 1];
      if (selector !== -1 && !RUNTIME_COMPONENTS.some((c) => c.id === only)) {
        throw new Error('未识别的组件名称。');
      }
      console.log('个人图书馆 · 正在从已核验的冷备包还原缺失或损坏的组件...');
      const actions = restoreMissingRuntime(rootDir, { force, onlyIds: only ? new Set([only]) : null });
      const backupDirs = [];
      for (const a of actions) {
        const extra = [];
        if (a.error) extra.push(`原因=${a.error}`);
        if (a.backupDir) {
          backupDirs.push(a.backupDir);
          extra.push(`旧文件备份=${a.backupDir}`);
        }
        if (a.preservedUserFiles?.length) {
          extra.push(`保留用户配置=${a.preservedUserFiles.length}项`);
        }
        console.log(`  - ${a.id.padEnd(16)} ${a.action}${extra.length ? '  (' + extra.join('；') + ')' : ''}`);
      }
      if (backupDirs.length > 0) {
        console.log('[备份] 冲突旧文件已移入时间戳备份目录（用户未冲突配置均已原位保留）：');
        for (const dir of backupDirs) {
          console.log(`  ${dir}`);
        }
      }
      if (actions.some((a) => a.action.startsWith('failed') || a.action === 'error')) {
        console.log('[失败] 部分运行库组件未能完成还原，请核查冷备包或上方报错信息。');
        process.exitCode = 1;
      } else {
        console.log('[完成] 运行库还原流程已执行完毕。');
      }
    } else {
      console.log('个人图书馆 · 运行程序与冷备包分项体检');
      const report = inspectRuntimeHealth(rootDir);
      let liveBad = false;
      let backupBad = false;
      for (const r of report) {
        if (r.status !== 'ok') liveBad = true;
        if (!r.canRestore) backupBad = true;
        console.log(
          `  - ${r.id.padEnd(16)} 程序=${r.status.padEnd(13)} 冷备=${r.archiveStatus}` +
            (r.unverifiedExtras.length ? '  （旧清单中部分附属文件仅检查存在性）' : '')
        );
      }
      if (liveBad) {
        console.log('[发现异常] 检测到运行程序缺失或损坏，将尝试从已核验的冷备包自动还原。');
        process.exitCode = 2;
      } else if (backupBad) {
        console.log('[提醒] 当前运行程序可用，但部分冷备包缺失、损坏或未登记，请从可信副本补齐。');
        process.exitCode = 3;
      } else {
        console.log('[通过] 全部运行程序与冷备包校验通过。');
      }
    }
  } catch (err) {
    console.log(`[错误] ${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}
