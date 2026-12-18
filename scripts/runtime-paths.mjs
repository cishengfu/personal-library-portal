/**
 * 个人图书馆门户 · 全离线便携运行库路径解析器（零第三方依赖）
 *
 * 职责：
 * 1) 消除对固定盘符（F:\ / E:\ / C:\）的硬编码：基于当前门户目录（portalRoot）与在线主盘目录（primaryPortalDir）
 *    动态解析 runtime\ 下的便携版 Node.js、mpv.net、NeeView、foobar2000、ffmpeg/ffprobe、7z 与双便携浏览器；
 * 2) 优先调度门户自带便携组件，保证插到任意 Windows 电脑、断网环境也能 100% 满血运行；
 * 3) 同时兼容本机常驻主场（%LOCALAPPDATA%\PersonalLibraryPortal）与异机原地零留痕启动。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const MODULE_PORTAL_ROOT = path.resolve(__dirname, '..');

export const RUNTIME_DIR_NAME = 'runtime';

export const PORTABLE_PLAYER_REL_PATHS = Object.freeze({
  video: ['runtime\\mpvnet\\mpvnet.exe'],
  audio: ['runtime\\foobar2000\\foobar2000.exe'],
  manga: ['runtime\\neeview\\NeeView.exe']
});

export const PORTABLE_BROWSER_REL_SPECS = Object.freeze({
  primary: Object.freeze({
    key: 'primary',
    label: 'Ungoogled-Chromium（主力便携版）',
    exeRelPath: 'runtime\\browsers\\primary\\chrome.exe',
    profileRelDir: 'runtime\\browsers\\profile-primary'
  }),
  backup: Object.freeze({
    key: 'backup',
    label: 'Google Chrome Portable（兜底保险版）',
    exeRelPath: 'runtime\\browsers\\backup\\chrome.exe',
    profileRelDir: 'runtime\\browsers\\profile-backup'
  })
});

function normalizeWinCandidate(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return path.win32.normalize(trimmed);
}

/**
 * 判断路径是否为相对路径（不含盘符根、UNC 根或根目录前缀）
 */
export function isRelativeWinPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return false;
  if (s.startsWith('\\\\') || s.startsWith('/') || s.startsWith('\\')) return false;
  return true;
}

/**
 * 返回有序去重的运行库搜索根目录列表（portalRoot 优先，其次 primaryPortalDir）
 */
export function collectRuntimeSearchBases({ portalRoot = '', primaryPortalDir = '' } = {}) {
  const effectivePortal = portalRoot || MODULE_PORTAL_ROOT;
  const bases = [];
  const seen = new Set();
  for (const raw of [effectivePortal, primaryPortalDir]) {
    if (!raw || typeof raw !== 'string') continue;
    const resolved = path.win32.normalize(path.resolve(raw));
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    bases.push(resolved);
  }
  return bases;
}

/**
 * 在门户目录与在线主盘目录中按相对路径查找首个存在的便携文件
 */
export function resolvePortableRuntimeFile(relPath, opts = {}) {
  if (!relPath || typeof relPath !== 'string') return '';
  const cleanRel = relPath.replace(/^[/\\]+/, '');
  if (!cleanRel || cleanRel.includes('..')) return '';
  const bases = collectRuntimeSearchBases(opts);
  for (const base of bases) {
    const candidate = path.win32.normalize(path.join(base, cleanRel));
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {}
  }
  return '';
}

/**
 * 将播放器候选路径展开为本机可探测的绝对路径数组：
 * - 若候选是相对路径（如 runtime\mpvnet\mpvnet.exe），自动按当前门户目录与在线主盘目录动态解析；
 * - 若候选是绝对路径（如兼容旧配置本机路径），原样保留。
 */
export function expandPlayerCandidatePaths(candidates = [], opts = {}) {
  const bases = collectRuntimeSearchBases(opts);
  const out = [];
  const seen = new Set();
  const pushUnique = (p) => {
    const norm = normalizeWinCandidate(p);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isRelativeWinPath(trimmed)) {
      if (trimmed.includes('..')) continue;
      for (const base of bases) {
        pushUnique(path.join(base, trimmed));
      }
    } else {
      pushUnique(trimmed);
    }
  }
  return out;
}

/**
 * 探测门户自带的便携版核心二进制工具（Node / ffmpeg / ffprobe / 7z）
 */
export function resolvePortableNodeExe(opts = {}) {
  return resolvePortableRuntimeFile('runtime\\node\\node.exe', opts);
}

export function resolvePortableFfmpegExe(opts = {}) {
  return resolvePortableRuntimeFile('runtime\\ffmpeg\\ffmpeg.exe', opts);
}

export function resolvePortableFfprobeExe(opts = {}) {
  return resolvePortableRuntimeFile('runtime\\ffmpeg\\ffprobe.exe', opts);
}

export function resolvePortable7zExe(opts = {}) {
  return (
    resolvePortableRuntimeFile('runtime\\7z\\7z.exe', opts) ||
    resolvePortableRuntimeFile('runtime\\mpvnet\\7z.exe', opts)
  );
}

/**
 * 探测门户自带的双便携浏览器（主力 Ungoogled-Chromium + 兜底保险 Google Chrome Portable）
 */
export function resolvePortableBrowsers(opts = {}) {
  const bases = collectRuntimeSearchBases(opts);
  const probeSpec = (spec) => {
    for (const base of bases) {
      const exePath = path.win32.normalize(path.join(base, spec.exeRelPath));
      try {
        if (fs.statSync(exePath).isFile()) {
          const profileDir = path.win32.normalize(path.join(base, spec.profileRelDir));
          return {
            key: spec.key,
            label: spec.label,
            available: true,
            exePath,
            profileDir,
            baseDir: base
          };
        }
      } catch {}
    }
    return {
      key: spec.key,
      label: spec.label,
      available: false,
      exePath: '',
      profileDir: '',
      baseDir: ''
    };
  };
  return {
    primary: probeSpec(PORTABLE_BROWSER_REL_SPECS.primary),
    backup: probeSpec(PORTABLE_BROWSER_REL_SPECS.backup)
  };
}

/**
 * 构建绿色便携 Chromium 系浏览器启动参数：
 * - 默认启用 --app=<url>（类原生客户端无地址栏窗口）+ --user-data-dir=<盘内独立资料夹>（宿主机零残留）
 * - 禁用后台联网更新与首次运行欢迎页，确保纯离线环境静默流畅启动
 */
export function buildPortableBrowserArgs(url, profileDir, { appMode = true, startMaximized = true } = {}) {
  const args = [
    appMode ? `--app=${url}` : String(url || ''),
    `--user-data-dir=${path.win32.normalize(String(profileDir || ''))}`,
    ...(startMaximized ? ['--start-maximized'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only'
  ];
  return Array.from(new Set(args.filter(Boolean)));
}
