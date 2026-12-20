#!/usr/bin/env node
/**
 * 个人图书馆分级私密区（Mature Vault）核心模块（零第三方依赖）
 * 职责：
 * 1. 解析 config.json 中的 matureVault 配置，提供路径与目录名判定（始终服从 privacy 绝对隐私黑名单最高优先级）
 * 2. 本机密码锁（Node 原生 scrypt + 随机盐 + 恒定时间比对）与进程内存会话令牌管理（含防爆破退避）
 * 3. 解锁后按需实时内存扫描分级私密区来源（matureVault.sources）与常规分类下的分级子目录（matureVault.folderNames），
 *    磁盘零明文索引文件、离线快照零泄露、个人追踪零记录
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  stripOrderPrefix,
  winNaturalCompare,
  isPrivacyPath,
  isPathWithinRoot,
  normalizeLocalWinPath,
  groupCompanionFiles,
  writeFileAtomic
} from './lib-utils.mjs';
import { buildItemId, buildWorkKey, toDiskRelativePath, normalizeRelPathKey, discoverDrives } from './disk-id.mjs';

export const DEFAULT_VAULT_CATEGORY_ID = 'mature-vault';
export const VAULT_AUTH_FILENAME = 'vault-auth.json';

function cleanRel(p) {
  return String(p || '').trim().replace(/[\\/]+/g, '\\').replace(/^\\+|\\+$/g, '');
}

function normLower(s) {
  return String(s || '').trim().toLowerCase();
}

export function normalizeMatureVaultConfig(config = {}) {
  const raw = config && typeof config.matureVault === 'object' && config.matureVault ? config.matureVault : null;
  const enabled = Boolean(raw && raw.enabled !== false);
  const categoryId = String(raw?.categoryId || DEFAULT_VAULT_CATEGORY_ID).trim() || DEFAULT_VAULT_CATEGORY_ID;
  const title = String(raw?.title || '分级私密区').trim() || '分级私密区';
  const subtitle = String(raw?.subtitle || '密码解锁后可见的限制级馆藏（离线快照与个人追踪均零记录）').trim();
  const icon = String(raw?.icon || 'lock').trim() || 'lock';
  const folderNames = Array.isArray(raw?.folderNames)
    ? raw.folderNames.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const folderNameLowerSet = new Set();
  for (const name of folderNames) {
    folderNameLowerSet.add(name.toLowerCase());
    const stripped = stripOrderPrefix(name).toLowerCase();
    if (stripped) folderNameLowerSet.add(stripped);
  }
  const sources = Array.isArray(raw?.sources)
    ? raw.sources
        .filter((s) => s && typeof s === 'object' && String(s.path || '').trim())
        .map((s) => ({
          drive: String(s.drive || '').trim().toUpperCase(),
          diskUid: String(s.diskUid || '').trim(),
          path: cleanRel(s.path),
          strategy: String(s.strategy || 'tree').trim() || 'tree',
          minShelfDepth: s.minShelfDepth != null ? Math.max(0, Number(s.minShelfDepth) || 0) : 1,
          allowHiddenRoot: Boolean(s.allowHiddenRoot),
          expandChildrenOf: Array.isArray(s.expandChildrenOf) ? s.expandChildrenOf.slice() : [],
          expandSubtreeOf: Array.isArray(s.expandSubtreeOf) ? s.expandSubtreeOf.slice() : [],
          stopNames: Array.isArray(s.stopNames) ? s.stopNames.slice() : []
        }))
    : [];
  return {
    enabled,
    categoryId,
    title,
    subtitle,
    icon,
    folderNames,
    folderNameLowerSet,
    sources
  };
}

export function isMatureFolderName(folderName, config = {}) {
  const vault = normalizeMatureVaultConfig(config);
  if (!vault.enabled || vault.folderNameLowerSet.size === 0) return false;
  const raw = String(folderName || '').trim();
  if (!raw) return false;
  if (vault.folderNameLowerSet.has(raw.toLowerCase())) return true;
  const stripped = stripOrderPrefix(raw).toLowerCase();
  return Boolean(stripped && vault.folderNameLowerSet.has(stripped));
}

export function resolveSourceDiskUid(src, config = {}, { fallbackDefault = true } = {}) {
  const explicit = typeof src?.diskUid === 'string' ? src.diskUid.trim() : '';
  if (explicit) return explicit;
  const driveCode = String(src?.drive || '').trim().toUpperCase();
  if (driveCode) {
    const drives = Array.isArray(config?.drives) ? config.drives : [];
    const matched = drives.find(
      (d) => d && String(d.id || d.displayCode || '').trim().toUpperCase() === driveCode
    );
    if (matched && typeof matched.diskUid === 'string' && matched.diskUid.trim()) {
      return matched.diskUid.trim();
    }
    return `disk-${driveCode.toLowerCase()}`;
  }
  return fallbackDefault ? 'disk-f' : '';
}

function resolveConfiguredDiskUid(src, config = {}) {
  const explicit = typeof src?.diskUid === 'string' ? src.diskUid.trim() : '';
  if (explicit) return explicit;
  const driveCode = String(src?.drive || '').trim().toUpperCase();
  if (!driveCode) return '';
  const drives = Array.isArray(config?.drives) ? config.drives : [];
  const matched = drives.find(
    (d) => d && String(d.id || d.displayCode || '').trim().toUpperCase() === driveCode
  );
  return matched && typeof matched.diskUid === 'string' ? matched.diskUid.trim() : '';
}

function resolveDiskRootForSource(src, config = {}, liveDisks = null, { strictLive = false } = {}) {
  const paired = Boolean(config?.libraryId);
  const targetUid = resolveConfiguredDiskUid(src, config);
  const driveCode = String(src?.drive || '').trim().toUpperCase();

  if (Array.isArray(liveDisks)) {
    if (targetUid) {
      const byUid = liveDisks.find(
        (d) => d && d.diskUid === targetUid && d.isOnline !== false && (d.currentRoot || d.root)
      );
      if (byUid) return byUid.currentRoot || byUid.root;
      // 已明确绑定 diskUid（或处于配对模式/严格在线模式）：找不到该在线盘时绝不回落盘符串扫陌生盘，也绝不放行离线盘旧路径
      if (strictLive || paired) return '';
      // 非严格静态拦截模式下，若该盘符已被另一块在线盘占用，绝不回落避免误杀
      const occupiedByOther = driveCode && liveDisks.some(
        (d) => d && d.isOnline !== false && d.diskUid !== targetUid &&
          String(d.displayCode || d.id || (d.currentRoot || d.root || '').slice(0, 1)).trim().toUpperCase() === driveCode
      );
      if (occupiedByOther) return '';
    } else {
      // 未绑定 diskUid：配对模式严禁回落盘符串扫陌生盘
      if (paired) return '';
      if (driveCode) {
        const byCode = liveDisks.find(
          (d) => d && d.isOnline !== false &&
            String(d.displayCode || d.id || '').trim().toUpperCase() === driveCode &&
            (d.currentRoot || d.root)
        );
        if (byCode) return byCode.currentRoot || byCode.root;
      }
      if (strictLive) return '';
    }
  } else if (strictLive && paired) {
    // 已配对库未传入实时在线盘探测结果时，无法确认目标盘在线，收紧 allowHiddenRoot
    return '';
  }

  if (strictLive && Array.isArray(liveDisks)) return '';

  const drives = Array.isArray(config?.drives) ? config.drives : [];
  const cfgDisk = (targetUid && drives.find((d) => d && d.diskUid === targetUid))
    || (driveCode && drives.find((d) => d && String(d.id || d.displayCode || '').trim().toUpperCase() === driveCode));
  if (cfgDisk?.root) return cfgDisk.root;
  if (driveCode) return `${driveCode}:\\`;
  return '';
}

export function resolveVaultSourceRoots(config = {}, liveDisks = null, options = {}) {
  const vault = normalizeMatureVaultConfig(config);
  if (!vault.enabled) return [];
  const out = [];
  for (const src of vault.sources) {
    const driveRoot = resolveDiskRootForSource(src, config, liveDisks, options);
    if (!driveRoot) continue;
    const absRoot = normalizeLocalWinPath(path.win32.join(driveRoot, src.path));
    if (!absRoot) continue;
    out.push({
      source: src,
      diskUid: resolveSourceDiskUid(src, config, { fallbackDefault: false }),
      driveRoot: normalizeLocalWinPath(driveRoot) || driveRoot,
      absRoot,
      allowHiddenRoot: Boolean(src.allowHiddenRoot)
    });
  }
  return out;
}

/**
 * 统一按 (diskUid, relPath) 判断目标是否命中分级私密区（含目录名规则与按盘归属的私密源）。
 * - 若某私密源绑定了具体 diskUid，且调用方传入了不同的 diskUid，绝不跨盘误杀另一盘同名相对路径。
 */
export function isMatureVaultRelPath(diskUid, relPath, config = {}) {
  const vault = normalizeMatureVaultConfig(config);
  if (!vault.enabled) return false;
  const rel = normalizeRelPathKey(relPath);
  if (!rel) return false;

  if (vault.folderNameLowerSet.size > 0) {
    const segs = rel.split('\\').filter(Boolean);
    for (const seg of segs) {
      if (vault.folderNameLowerSet.has(seg)) return true;
      const stripped = stripOrderPrefix(seg).toLowerCase();
      if (stripped && vault.folderNameLowerSet.has(stripped)) return true;
    }
  }

  const targetUid = typeof diskUid === 'string' ? diskUid.trim() : '';
  for (const src of vault.sources) {
    const srcRel = normalizeRelPathKey(src.path);
    if (!srcRel) continue;
    const srcUid = resolveSourceDiskUid(src, config, { fallbackDefault: false });
    if (srcUid && targetUid && srcUid !== targetUid) continue;
    if (rel === srcRel || rel.startsWith(srcRel + '\\')) return true;
  }
  return false;
}

function matchLiveDiskForAbsPath(absNorm, liveDisks) {
  if (!Array.isArray(liveDisks) || liveDisks.length === 0) return null;
  let best = null;
  let bestRootLen = -1;
  for (const d of liveDisks) {
    if (!d || d.isOnline === false || !d.diskUid) continue;
    const root = normalizeLocalWinPath(d.currentRoot || d.root || '');
    if (!root) continue;
    if (isPathWithinRoot(absNorm, root) && root.length > bestRootLen) {
      best = { disk: d, root };
      bestRootLen = root.length;
    }
  }
  return best;
}

/**
 * 判断路径是否命中分级私密区（包括 matureVault.sources 根下所有路径，以及任一层目录命中 matureVault.folderNames）。
 * 支持通过第四参 { diskUid, relPath } 或 liveDisks 反查优先按 (diskUid, relPath) 判权，避免跨盘同名路径或换盘符误杀。
 */
export function isMatureVaultPath(targetPath, config = {}, liveDisks = null, options = null) {
  const vault = normalizeMatureVaultConfig(config);
  if (!vault.enabled) return false;

  if (options && typeof options === 'object' && typeof options.relPath === 'string' && options.relPath.trim()) {
    return isMatureVaultRelPath(options.diskUid || '', options.relPath, config);
  }

  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  const norm = normalizeLocalWinPath(raw) || raw.replace(/\//g, '\\');

  // 1. 匹配任意一级目录名（命中 matureVault.folderNames，与盘符无关）
  if (vault.folderNameLowerSet.size > 0) {
    const segs = norm.split(/[\\/]+/).filter(Boolean);
    for (const seg of segs) {
      if (isMatureFolderName(seg, config)) return true;
    }
  }

  const isAbs = /^[a-zA-Z]:[\\/]/.test(norm) || norm.startsWith('\\\\');

  // 2. 绝对路径优先结合 liveDisks 反查真实挂载盘的 (diskUid, relPath) 判权
  if (isAbs) {
    const liveHit = matchLiveDiskForAbsPath(norm, liveDisks);
    if (liveHit) {
      const rel = toDiskRelativePath(norm, liveHit.root);
      if (rel) return isMatureVaultRelPath(liveHit.disk.diskUid, rel, config);
      return false;
    }
    for (const r of resolveVaultSourceRoots(config, liveDisks)) {
      if (isPathWithinRoot(norm, r.absRoot)) return true;
    }
    return false;
  }

  // 3. 无盘符相对路径：按 (diskUid, relPath) 判权（若调用方传入 options.diskUid 则严格按盘隔离）
  return isMatureVaultRelPath(options?.diskUid || '', raw, config);
}

/**
 * 仅当目标位于显式声明 allowHiddenRoot=true 且当前确认在线的分级私密区根下时，返回该根路径；
 * 供 check-attr 在已解锁状态下仅豁免该根自身 Hidden 属性，严禁豁免离线盘旧路径、其他隐藏目录或系统文件。
 */
export function findMatchingHiddenAllowedRoot(realPath, config = {}, liveDisks = null) {
  const norm = normalizeLocalWinPath(realPath);
  if (!norm) return '';
  let best = '';
  for (const r of resolveVaultSourceRoots(config, liveDisks, { strictLive: true })) {
    if (!r.allowHiddenRoot) continue;
    if (isPathWithinRoot(norm, r.absRoot) && r.absRoot.length > best.length) {
      best = r.absRoot;
    }
  }
  return best;
}

// =========================================================================
// 密码锁与进程内存会话管理（scrypt 加盐哈希 + 防爆破 + 进程退出自动作废）
// =========================================================================

export function getVaultAuthFilePath(portalRoot) {
  return path.join(path.resolve(portalRoot), 'data', VAULT_AUTH_FILENAME);
}

export function readVaultAuthRecord(portalRoot) {
  const filePath = getVaultAuthFilePath(portalRoot);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (
      raw &&
      raw.algo === 'scrypt' &&
      typeof raw.salt === 'string' && raw.salt.length >= 16 &&
      typeof raw.hash === 'string' && raw.hash.length >= 64
    ) {
      return raw;
    }
  } catch {}
  return null;
}

export function hasVaultPassword(portalRoot) {
  return Boolean(readVaultAuthRecord(portalRoot));
}

export function setVaultPassword(portalRoot, password) {
  const pwd = String(password || '');
  if (pwd.length < 4 || pwd.length > 128) {
    throw Object.assign(new Error('密码长度需为 4~128 位字符'), { statusCode: 400 });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pwd, salt, 64).toString('hex');
  const rec = {
    version: 1,
    algo: 'scrypt',
    salt,
    hash,
    updatedAt: new Date().toISOString()
  };
  const filePath = getVaultAuthFilePath(portalRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, JSON.stringify(rec, null, 2), 'utf8');
  try { fs.chmodSync(filePath, 0o600); } catch {}
  return true;
}

export function verifyVaultPassword(portalRoot, password) {
  const rec = readVaultAuthRecord(portalRoot);
  if (!rec) return false;
  const pwd = String(password || '');
  if (!pwd || pwd.length > 128) return false;
  try {
    const derived = crypto.scryptSync(pwd, rec.salt, 64);
    const expected = Buffer.from(rec.hash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function createVaultSessionManager(portalRoot, { maxFailures = 5, lockoutMs = 30 * 1000 } = {}) {
  const sessions = new Map(); // token -> { createdAt, lastSeenAt }
  let failCount = 0;
  let lockedUntilMs = 0;

  const normalizeToken = (t) => {
    const s = String(t || '').trim();
    return /^[a-f0-9]{48,128}$/i.test(s) ? s : '';
  };

  const issueToken = () => {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    sessions.set(token, { createdAt: now, lastSeenAt: now });
    // 控制最多保留最近 16 个活跃标签页会话
    if (sessions.size > 16) {
      let oldestKey = '';
      let oldestTs = Infinity;
      for (const [k, v] of sessions.entries()) {
        if (v.lastSeenAt < oldestTs) {
          oldestTs = v.lastSeenAt;
          oldestKey = k;
        }
      }
      if (oldestKey) sessions.delete(oldestKey);
    }
    return token;
  };

  const isUnlocked = (rawToken) => {
    const tok = normalizeToken(rawToken);
    if (!tok) return false;
    const hit = sessions.get(tok);
    if (!hit) return false;
    hit.lastSeenAt = Date.now();
    return true;
  };

  const assertNotRateLimited = () => {
    const now = Date.now();
    if (lockedUntilMs > now) {
      const waitSec = Math.max(1, Math.ceil((lockedUntilMs - now) / 1000));
      throw Object.assign(new Error(`密码连续错误次数过多，请 ${waitSec} 秒后再试`), { statusCode: 429, retryAfterSec: waitSec });
    }
  };

  const recordFailure = () => {
    failCount++;
    if (failCount >= maxFailures) {
      lockedUntilMs = Date.now() + lockoutMs;
      failCount = 0;
    }
  };

  return {
    isUnlocked,
    getStatus(rawToken) {
      return {
        hasPassword: hasVaultPassword(portalRoot),
        unlocked: isUnlocked(rawToken)
      };
    },
    setup({ password, currentPassword = '' } = {}) {
      const exists = hasVaultPassword(portalRoot);
      if (exists) {
        assertNotRateLimited();
        if (!verifyVaultPassword(portalRoot, currentPassword)) {
          recordFailure();
          throw Object.assign(new Error('当前密码不正确'), { statusCode: 403 });
        }
        failCount = 0;
        lockedUntilMs = 0;
      }
      setVaultPassword(portalRoot, password);
      // 修改密码后吊销全部旧会话并签发新会话令牌
      sessions.clear();
      const vaultToken = issueToken();
      return {
        hasPassword: true,
        unlocked: true,
        vaultToken
      };
    },
    unlock(password) {
      if (!hasVaultPassword(portalRoot)) {
        throw Object.assign(new Error('尚未设置分级锁密码，请先设置密码'), { statusCode: 400, needsSetup: true });
      }
      assertNotRateLimited();
      if (!verifyVaultPassword(portalRoot, password)) {
        recordFailure();
        throw Object.assign(new Error('密码不正确，请重试'), { statusCode: 403 });
      }
      failCount = 0;
      lockedUntilMs = 0;
      const vaultToken = issueToken();
      return {
        hasPassword: true,
        unlocked: true,
        vaultToken
      };
    },
    lock(rawToken, { lockAll = false } = {}) {
      if (lockAll) {
        sessions.clear();
      } else {
        const tok = normalizeToken(rawToken);
        if (tok) sessions.delete(tok);
      }
      return {
        hasPassword: hasVaultPassword(portalRoot),
        unlocked: false
      };
    }
  };
}

// =========================================================================
// 解锁后实时内存扫描分级私密区（零明文落盘索引，严格遵守 privacy 绝对黑名单）
// =========================================================================

function extractNovelAuthorLight(fileName) {
  const base = path.basename(fileName, path.extname(fileName));
  const m = base.match(/作者[:：]\s*([^\]）】()《》\s]+)/);
  return m ? m[1].trim() : '';
}

function safeReaddir(dirPath, privacyCfg, placeholderSet, driveRoot) {
  if (isPrivacyPath(dirPath,privacyCfg,driveRoot)) return [];
  let raw = [];
  try {
    raw = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const dirent of raw) {
    const rawName = dirent.name;
    if (!rawName || placeholderSet.has(rawName.toLowerCase())) continue;
    const fullPath = path.join(dirPath, rawName);
    if (isPrivacyPath(fullPath, privacyCfg, driveRoot)) continue;
    let st;
    try {
      st = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    const isDir = st.isDirectory();
    const isFile = st.isFile();
    if (!isDir && !isFile) continue;
    out.push({
      rawName,
      displayName: rawName,
      fullPath,
      isDir,
      isFile,
      sizeBytes: isFile ? Number(st.size || 0) : 0,
      mtimeMs: Math.round(Number(st.mtimeMs || 0))
    });
  }
  out.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return winNaturalCompare(a.rawName, b.rawName);
  });
  return out;
}

function measureDirShallowStats(dirPath, privacyCfg, placeholderSet, driveRoot, maxDepth = 4) {
  let sizeBytes = 0;
  let fileCount = 0;
  let latestMtimeMs = 0;
  const walk = (cur, depth) => {
    if (depth > maxDepth) return;
    const entries = safeReaddir(cur, privacyCfg, placeholderSet, driveRoot);
    for (const e of entries) {
      if (e.mtimeMs > latestMtimeMs) latestMtimeMs = e.mtimeMs;
      if (e.isFile) {
        sizeBytes += e.sizeBytes;
        fileCount++;
      } else if (e.isDir) {
        walk(e.fullPath, depth + 1);
      }
    }
  };
  walk(dirPath, 0);
  return { sizeBytes, fileCount, latestMtimeMs };
}

/**
 * 构建分级私密区内存目录（仅解锁后调用）：
 * 1) 扫描 matureVault.sources（独立分级私密源） -> 归入 mature-vault 独立大类
 * 2) 扫描常规分类下被剥离的分级子目录（命中 matureVault.folderNames） -> 保留原 categoryId 与 folderPath
 */
export function buildMatureVaultCatalog({ config = {}, disks = [] } = {}) {
  const vault = normalizeMatureVaultConfig(config);
  const privacyCfg = config.privacy || {};
  const placeholderSet = new Set((privacyCfg.ignorePlaceholderNames || []).map(normLower).filter(Boolean));
  const companionRules = config.companions?.enabled === false ? [] : (config.companions?.rules || []);
  const items = [];
  const whitelistMap = new Map();
  const allowedRoots = [];
  const hiddenAllowedRoots = [];

  const registerAllowedRoot = (rootPath, allowHiddenRoot = false) => {
    const norm = normalizeLocalWinPath(rootPath);
    if (!norm) return;
    if (!allowedRoots.some((r) => r.toLowerCase() === norm.toLowerCase())) {
      allowedRoots.push(norm);
    }
    if (allowHiddenRoot && !hiddenAllowedRoots.some((r) => r.toLowerCase() === norm.toLowerCase())) {
      hiddenAllowedRoots.push(norm);
    }
  };

  const paired = Boolean(config?.libraryId);
  const findLiveDisk = (src) => {
    if (!Array.isArray(disks)) return null;
    const targetUid = resolveConfiguredDiskUid(src, config);
    if (targetUid) {
      // 严禁在 diskUid 缺席或离线时回落盘符串扫陌生盘
      const hit = disks.find((d) => d && d.diskUid === targetUid && d.isOnline !== false);
      return hit || null;
    }
    // 已配对库要求来源必须关联明确 diskUid，绝不按盘符盲扫陌生盘
    if (paired) return null;
    const driveCode = String(src.drive || '').trim().toUpperCase();
    if (driveCode) {
      const hit = disks.find(
        (d) => d && d.isOnline !== false && String(d.displayCode || d.id || '').trim().toUpperCase() === driveCode
      );
      if (hit) return hit;
    }
    return null;
  };

  const pushItem = ({
    categoryId,
    diskInfo,
    fullPath,
    type,
    name,
    rawName,
    folderPath,
    sizeBytes,
    fileCount,
    mtimeMs,
    ext = '',
    meta = {}
  }) => {
    const driveRoot = diskInfo.currentRoot || diskInfo.root || `${diskInfo.displayCode || diskInfo.id}:\\`;
    const driveCode = String(diskInfo.displayCode || diskInfo.id || '').toUpperCase();
    const relPath = toDiskRelativePath(fullPath, driveRoot);
    if (!relPath) return;
    const id = buildItemId(diskInfo.diskUid, relPath);
    const workKey = buildWorkKey(categoryId, name);
    const subCategory = folderPath.length > 0 ? stripOrderPrefix(folderPath[0]) : '';
    const group = folderPath.length > 1 ? folderPath.slice(1).map(stripOrderPrefix).join(' / ') : '';
    const item = {
      id,
      workKey,
      diskUid: diskInfo.diskUid,
      relPath,
      categoryId,
      subCategory,
      group,
      folderPath,
      drive: driveCode,
      type,
      name,
      rawName,
      localizedFromDesktopIni: false,
      path: fullPath,
      sizeBytes: Number(sizeBytes || 0),
      fileCount: type === 'file' ? 1 : Number(fileCount || 0),
      mtimeMs: Number(mtimeMs || 0),
      pinned: false,
      ext,
      meta,
      isMatureVault: true
    };
    items.push(item);
    whitelistMap.set(id, {
      id,
      workKey,
      diskUid: diskInfo.diskUid,
      relPath,
      categoryId,
      name,
      type,
      path: fullPath,
      offline: false,
      isMatureVault: true
    });
  };

  const scanSubtreeToItems = ({ categoryId, diskInfo, dirPath, baseFolderPath, expandDepth = 1, maxDepth = 4 }) => {
    const driveRoot = diskInfo.currentRoot || diskInfo.root;
    const walk = (curDir, relFolders, depth) => {
      const rawEntries = safeReaddir(curDir, privacyCfg, placeholderSet, driveRoot);
      const { entries, companionsByPath } = companionRules.length > 0
        ? groupCompanionFiles(rawEntries, companionRules)
        : { entries: rawEntries, companionsByPath: new Map() };

      for (const entry of entries) {
        if (entry.isFile) {
          const folderPath = [...baseFolderPath, ...relFolders];
          const ext = path.extname(entry.rawName).toLowerCase();
          const meta = {};
          const comps = companionsByPath.get(entry.fullPath);
          if (comps && comps.length > 0) meta.companions = comps;
          if (categoryId === 'literature') {
            const author = extractNovelAuthorLight(entry.rawName);
            if (author) meta.author = author;
          }
          pushItem({
            categoryId,
            diskInfo,
            fullPath: entry.fullPath,
            type: 'file',
            name: entry.displayName,
            rawName: entry.rawName,
            folderPath,
            sizeBytes: entry.sizeBytes,
            fileCount: 1,
            mtimeMs: entry.mtimeMs,
            ext,
            meta
          });
        } else if (entry.isDir) {
          if (depth < expandDepth && depth < maxDepth) {
          const subEntries = safeReaddir(entry.fullPath, privacyCfg, placeholderSet, driveRoot);
            if (subEntries.length === 0) {
              pushItem({
                categoryId,
                diskInfo,
                fullPath: entry.fullPath,
                type: 'dir',
                name: entry.displayName,
                rawName: entry.rawName,
                folderPath: [...baseFolderPath, ...relFolders],
                sizeBytes: 0,
                fileCount: 0,
                mtimeMs: entry.mtimeMs
              });
            } else {
              walk(entry.fullPath, [...relFolders, entry.displayName], depth + 1);
            }
          } else {
          const st = measureDirShallowStats(entry.fullPath, privacyCfg, placeholderSet, driveRoot, 3);
            pushItem({
              categoryId,
              diskInfo,
              fullPath: entry.fullPath,
              type: 'dir',
              name: entry.displayName,
              rawName: entry.rawName,
              folderPath: [...baseFolderPath, ...relFolders],
              sizeBytes: st.sizeBytes,
              fileCount: st.fileCount,
              mtimeMs: st.latestMtimeMs || entry.mtimeMs
            });
          }
        }
      }
    };
    walk(dirPath, [], 0);
  };

  if (!vault.enabled) {
    return {
      vaultCategory: null,
      items: [],
      embeddedFolders: [],
      whitelistMap,
      allowedRoots,
      hiddenAllowedRoots
    };
  }

  // 1) 扫描独立分级私密源（matureVault.sources）
  let vaultSourceCount = 0;
  let vaultSourceSizeBytes = 0;
  const vaultDriveCounts = {};
  for (const src of vault.sources) {
    const diskInfo = findLiveDisk(src);
    if (!diskInfo || !diskInfo.isOnline) continue;
    const driveRoot = diskInfo.currentRoot || diskInfo.root;
    if (!driveRoot) continue;
    const absDir = path.join(driveRoot, src.path);
    if (isPrivacyPath(absDir, privacyCfg, driveRoot)) continue;
    let realDir = '';
    try {
      realDir = fs.realpathSync.native(absDir);
      if (!fs.statSync(realDir).isDirectory()) continue;
    } catch {
      continue;
    }
    registerAllowedRoot(realDir, Boolean(src.allowHiddenRoot));
    const beforeLen = items.length;
    scanSubtreeToItems({
      categoryId: vault.categoryId,
      diskInfo,
      dirPath: realDir,
      baseFolderPath: [],
      expandDepth: src.minShelfDepth != null ? src.minShelfDepth : 1,
      maxDepth: 4
    });
    for (let i = beforeLen; i < items.length; i++) {
      vaultSourceCount++;
      vaultSourceSizeBytes += items[i].sizeBytes || 0;
      const dc = items[i].drive || '';
      if (dc) vaultDriveCounts[dc] = (vaultDriveCounts[dc] || 0) + 1;
    }
  }

  // 2) 扫描常规分类下命中 matureVault.folderNames 的分级子目录
  const embeddedFolders = [];
  if (vault.folderNameLowerSet.size > 0) {
    for (const cat of config.categories || []) {
      for (const src of cat.sources || []) {
        if (src.strategy !== 'tree') continue;
        const diskInfo = findLiveDisk(src);
        if (!diskInfo || !diskInfo.isOnline) continue;
        const driveRoot = diskInfo.currentRoot || diskInfo.root;
        if (!driveRoot) continue;
        const srcRoot = src.path ? path.join(driveRoot, src.path) : driveRoot;
        if (!fs.existsSync(srcRoot)) continue;
        const baseFolderPath = Array.isArray(src.folderPath)
          ? src.folderPath.slice()
          : (src.subCategory ? [src.subCategory] : []);

        // 仅向下探测最多 3 层以找到命中的分级子文件夹（零全盘递归开销）
        const findMatureDirs = (curDir, relFolders, depth) => {
          if (depth > 3) return;
          const entries = safeReaddir(curDir, privacyCfg, placeholderSet, driveRoot);
          for (const entry of entries) {
            if (!entry.isDir) continue;
            if (isMatureFolderName(entry.rawName, config)) {
              let realHit = '';
              try { realHit = fs.realpathSync.native(entry.fullPath); } catch { continue; }
              registerAllowedRoot(realHit, false);
              const fullFolderPath = [...baseFolderPath, ...relFolders, entry.displayName];
              const beforeLen = items.length;
              scanSubtreeToItems({
                categoryId: cat.id,
                diskInfo,
                dirPath: realHit,
                baseFolderPath: fullFolderPath,
                expandDepth: 2,
                maxDepth: 4
              });
              const count = items.length - beforeLen;
              embeddedFolders.push({
                categoryId: cat.id,
                categoryTitle: cat.title || cat.id,
                folderName: stripOrderPrefix(entry.displayName),
                navPath: fullFolderPath.map(stripOrderPrefix),
                itemCount: count
              });
            } else {
              findMatureDirs(entry.fullPath, [...relFolders, entry.displayName], depth + 1);
            }
          }
        };
        findMatureDirs(srcRoot, [], 0);
      }
    }
  }

  const vaultCategory = {
    id: vault.categoryId,
    order: 999,
    title: vault.title,
    subtitle: vault.subtitle,
    icon: vault.icon,
    browseMode: 'tree',
    itemCount: vaultSourceCount,
    totalSizeBytes: vaultSourceSizeBytes,
    driveCounts: vaultDriveCounts,
    subCategories: [],
    isMatureVault: true
  };

  return {
    vaultCategory,
    items,
    embeddedFolders,
    whitelistMap,
    allowedRoots,
    hiddenAllowedRoots
  };
}

/**
 * 获取分级私密区实时内存目录（支持 refresh=true 时强制刷新 liveDisks，解决离线启动热插拔返回 0 项）。
 * - 未传 refreshLiveDisks 时，通过 discoverDrives(..., autoIssueIdentity: false) 只读探测实时挂载盘；
 * - 若传入 cache 容器（{ policy, data, builtAtMs }），在 ttlMs 内命中则直接复用，refresh=true 强制重扫并回写。
 */
export function getVaultCatalog({
  config = {},
  disks = null,
  liveDisks = null,
  refresh = false,
  refreshLiveDisks = null,
  mountedDrives = null,
  cache = null,
  policy = '',
  ttlMs = 10000,
  nowMs = Date.now()
} = {}) {
  if (
    !refresh &&
    cache &&
    cache.data &&
    (!policy || cache.policy === policy) &&
    (nowMs - Number(cache.builtAtMs || 0)) < ttlMs
  ) {
    return cache.data;
  }

  let resolvedDisks = null;
  const providedDisks = Array.isArray(disks) ? disks : (Array.isArray(liveDisks) ? liveDisks : null);
  if (refresh || providedDisks === null) {
    if (typeof refreshLiveDisks === 'function') {
      const refreshed = refreshLiveDisks(config);
      if (Array.isArray(refreshed)) resolvedDisks = refreshed;
      else if (Array.isArray(refreshed?.disks)) resolvedDisks = refreshed.disks;
      else resolvedDisks = [];
    } else {
      const discovered = discoverDrives({
        paired: Boolean(config?.libraryId),
        configDrives: config?.drives || [],
        mountedDrives,
        autoIssueIdentity: false
      });
      resolvedDisks = Array.isArray(discovered?.disks) ? discovered.disks : [];
    }
  } else {
    resolvedDisks = providedDisks;
  }

  const built = buildMatureVaultCatalog({ config, disks: resolvedDisks });
  const result = {
    ...built,
    liveDisks: resolvedDisks
  };
  if (cache && typeof cache === 'object') {
    cache.policy = policy;
    cache.data = result;
    cache.builtAtMs = nowMs;
  }
  return result;
}
