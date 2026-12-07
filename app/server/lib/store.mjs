// 持久化：应用配置、作业历史、直连令牌。
// 数据落在 TRIM_PKGVAR（/vol{n}/@appdata/fnprint），作业文件落在 data/files。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = process.env.FNPRINT_DATA || path.join(process.env.TRIM_PKGVAR || '/tmp/fnprint', 'data');
export const FILE_DIR = path.join(DATA_DIR, 'files');
export const ARCHIVE_DIR = path.join(DATA_DIR, 'archive');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');

for (const d of [DATA_DIR, FILE_DIR, ARCHIVE_DIR, TMP_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const JOBS_LIMIT = 500;

const DEFAULT_CONFIG = {
  version: 1,
  defaultPrinter: '',
  direct: {
    enabled: false,
    port: 8099,
    token: '',
    allowLan: true,
    note: '直连端口用于未登录网关的局域网/公网访问，凭令牌登录。令牌可随时重置。',
  },
  defaults: {
    paper: 'A4',
    sides: 'one-sided',
    copies: 1,
    numberUp: 1,
    scaling: 'fit',
    orientation: 'portrait',
    colorMode: 'monochrome',
    quality: 'normal',
    jobSheets: 'none',
  },
  inbox: {
    enabled: false,
    dir: '',
    pollSeconds: 10,
    printer: '',
    keepOriginal: false,
  },
  ui: {
    showAdvanced: true,
  },
  drivers: {
    // 留空则用内置清单（app/server/data/drivers.json）。
    // 填 URL 时从该地址拉取 JSON，可与内置清单合并（同 id 覆盖）。
    manifestUrl: '',
    // 接入打印机时是否自动尝试联网安装匹配驱动。
    autoInstall: false,
  },
};

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function deepMerge(base, extra) {
  if (Array.isArray(base) || Array.isArray(extra)) return extra === undefined ? base : extra;
  if (typeof base !== 'object' || base === null) return extra === undefined ? base : extra;
  if (typeof extra !== 'object' || extra === null) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) out[k] = deepMerge(base[k], v);
  return out;
}

let configCache = null;

/** config/resource 声明的共享目录，由 cmd/main 通过 TRIM_DATA_SHARE_PATHS 传入（冒号分隔）。 */
export const SHARE_PATHS = String(process.env.TRIM_DATA_SHARE_PATHS || '')
  .split(':')
  .map((s) => s.trim())
  .filter(Boolean);

/** 共享投递目录默认值：优先选名字含 inbox 的共享目录，否则用第一个。 */
export function defaultInboxDir() {
  if (!SHARE_PATHS.length) return '';
  return SHARE_PATHS.find((p) => /inbox/i.test(p)) || SHARE_PATHS[0];
}

/** 共享归档目录：优先选名字含 archive 的共享目录，没有则返回空（退回内部归档目录）。 */
export function defaultArchiveDir() {
  if (!SHARE_PATHS.length) return '';
  return SHARE_PATHS.find((p) => /archive/i.test(p)) || '';
}

export function getConfig() {
  if (!configCache) {
    const stored = readJson(CONFIG_FILE, {});
    configCache = deepMerge(structuredClone(DEFAULT_CONFIG), stored || {});
    let dirty = false;
    if (!configCache.direct.token) {
      configCache.direct.token = crypto.randomBytes(16).toString('hex');
      dirty = true;
    }
    // 共享目录未指定时自动落到系统创建的投递目录，用户可在界面改。
    if (!configCache.inbox.dir) {
      const dir = defaultInboxDir();
      if (dir) {
        configCache.inbox.dir = dir;
        dirty = true;
      }
    }
    if (dirty) saveConfig(configCache);
  }
  return configCache;
}

export function saveConfig(next) {
  configCache = deepMerge(structuredClone(DEFAULT_CONFIG), next || {});
  writeJson(CONFIG_FILE, configCache);
  return configCache;
}

export function patchConfig(patch) {
  const next = deepMerge(getConfig(), patch || {});
  return saveConfig(next);
}

/* ---------------- 作业历史 ---------------- */

let jobsCache = null;

export function listStoredJobs() {
  if (!jobsCache) jobsCache = readJson(JOBS_FILE, []);
  return jobsCache;
}

export function saveStoredJobs(jobs) {
  const trimmed = jobs.slice(0, JOBS_LIMIT);
  jobsCache = trimmed;
  writeJson(JOBS_FILE, trimmed);
  return trimmed;
}

export function addStoredJob(job) {
  const jobs = listStoredJobs();
  jobs.unshift(job);
  return saveStoredJobs(jobs);
}

export function updateStoredJob(id, patch) {
  const jobs = listStoredJobs();
  const idx = jobs.findIndex((j) => j.id === id);
  if (idx < 0) return null;
  jobs[idx] = { ...jobs[idx], ...patch, updatedAt: Date.now() };
  saveStoredJobs(jobs);
  return jobs[idx];
}

export function getStoredJob(id) {
  return listStoredJobs().find((j) => j.id === id) || null;
}

/* ---------------- 暂存文件索引 ---------------- */

const FILES_FILE = path.join(DATA_DIR, 'files.json');
const FILES_LIMIT = 400;
let filesCache = null;

export function listStoredFiles() {
  if (!filesCache) filesCache = readJson(FILES_FILE, []);
  return filesCache;
}

function saveStoredFiles(list) {
  filesCache = list.slice(0, FILES_LIMIT);
  writeJson(FILES_FILE, filesCache);
  return filesCache;
}

export function addStoredFile(meta) {
  const list = listStoredFiles().filter((f) => f.id !== meta.id);
  list.unshift(meta);
  return saveStoredFiles(list);
}

export function getStoredFile(id) {
  return listStoredFiles().find((f) => f.id === id) || null;
}

export function removeStoredFile(id) {
  return saveStoredFiles(listStoredFiles().filter((f) => f.id !== id));
}

/** 清理超过 maxAgeMs 的暂存文件，返回删除数量。 */
export function pruneFiles(maxAgeMs = 7 * 24 * 3600 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  const list = listStoredFiles();
  const keep = [];
  let removed = 0;
  for (const f of list) {
    if (f.createdAt && f.createdAt < cutoff) {
      try { fs.unlinkSync(f.path); } catch { /* 忽略 */ }
      removed += 1;
    } else {
      keep.push(f);
    }
  }
  if (removed) saveStoredFiles(keep);
  return removed;
}

export function newJobId() {
  return `J${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

export function newFileId() {
  return crypto.randomBytes(8).toString('hex');
}
