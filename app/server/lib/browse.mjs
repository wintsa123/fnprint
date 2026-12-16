// NAS 文件浏览只访问 Compose 挂载的打印中心共享目录。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** 这些目录没有浏览价值，直接隐藏。 */
const HIDE_NAMES = new Set([
  '@appcenter', '@appconf', '@appdata', '@apphome', '@appmeta', '@appshare',
  '@apptemp', '@sync', '@tmp', 'lost+found', '.@', '.snapshot', '.Trash-0',
  'node_modules', '.git', '.cache',
]);

/** 视为可打印的扩展名。 */
const PRINTABLE_EXT = new Set([
  '.pdf', '.ps', '.eps',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.heic', '.heif',
  '.txt', '.md', '.log', '.csv', '.tsv',
  '.doc', '.docx', '.odt', '.rtf', '.wps',
  '.xls', '.xlsx', '.ods', '.et',
  '.ppt', '.pptx', '.odp', '.dps',
  '.html', '.htm', '.xhtml',
]);

/** 应用可浏览的目录列表。 */
export function authorizedPaths() {
  const raw = process.env.TRIM_DATA_ACCESSIBLE_PATHS || '';
  const out = [];
  const seen = new Set();
  for (const item of raw.split(':')) {
    const p = item.trim();
    if (!p || !path.isAbsolute(p)) continue;
    const norm = path.resolve(p);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/** 每个可访问的共享目录对应一个浏览入口。 */
export function roots() {
  return authorizedPaths().flatMap((p) => {
    try {
      if (!fs.statSync(p).isDirectory() || !canEnter(p)) return [];
    } catch { return []; }
    return [{
      key: `auth-${p.replaceAll('/', '-')}`,
      label: path.basename(p),
      hint: p,
      path: p,
      dir: true,
    }];
  });
}

/** 路径是否落在某个授权目录之内（含等于）。 */
export function inScope(target) {
  const real = path.resolve(target);
  for (const root of authorizedPaths()) {
    if (real === root) return true;
    if (real.startsWith(`${root}${path.sep}`)) return true;
  }
  return false;
}

/** 解析用户传来的路径：必须是绝对路径且落在授权目录内。 */
export function resolveTarget(input) {
  const raw = String(input || '').trim();
  if (!raw || !raw.startsWith('/') || raw.includes('\0')) return null;
  const norm = path.resolve(raw);
  if (!inScope(norm)) return null;
  try {
    const real = fs.realpathSync(norm);
    return inScope(real) ? real : null;
  } catch {
    return null;
  }
}

function isPrintable(name) {
  return PRINTABLE_EXT.has(path.extname(name).toLowerCase());
}

function canRead(p) {
  try { fs.accessSync(p, fs.constants.R_OK); return true; } catch { return false; }
}

function canEnter(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

/**
 * 列目录。不抛异常，权限不足时返回 needGrant=true 让前端给出指引。
 * @returns {Promise<{ok:boolean, path:string, parent:string|null, entries:Array, needGrant:boolean, error?:string}>}
 */
export async function listDir(dirPath) {
  const dir = resolveTarget(dirPath);
  if (!dir) {
    return {
      ok: false,
      path: String(dirPath || ''),
      entries: [],
      needGrant: true,
      outOfScope: true,
      error: '该路径不在已授权目录中',
    };
  }
  let st;
  try {
    st = await fsp.stat(dir);
  } catch {
    return { ok: false, path: dir, entries: [], error: '路径不存在' };
  }
  if (!st.isDirectory()) return { ok: false, path: dir, entries: [], error: '不是目录' };

  if (!canEnter(dir) || !canRead(dir)) {
    return { ok: false, path: dir, entries: [], needGrant: true, error: '当前应用无权读取该目录' };
  }

  let names;
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    return { ok: false, path: dir, entries: [], needGrant: err.code === 'EACCES', error: '读取目录失败' };
  }

  const entries = [];
  for (const name of names) {
    if (name.startsWith('.') || HIDE_NAMES.has(name)) continue;
    const full = path.join(dir, name);
    if (!resolveTarget(full)) continue;
    let s;
    try {
      s = await fsp.stat(full);
    } catch {
      continue;
    }
    const isDir = s.isDirectory();
    if (!isDir && !isPrintable(name)) continue;
    entries.push({
      name,
      path: full,
      dir: isDir,
      size: isDir ? 0 : s.size,
      mtime: s.mtimeMs,
      readable: isDir ? canEnter(full) : canRead(full),
      printable: !isDir && isPrintable(name),
    });
  }

  entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  const parent = path.dirname(dir);
  return {
    ok: true,
    path: dir,
    parent: parent !== dir && inScope(parent) ? parent : null,
    entries,
    needGrant: false,
  };
}

/** 统计授权目录下的可打印文件数量（首页提示用，最深 2 层）。 */
export async function quickCount(depth = 2) {
  let n = 0;
  const walk = async (d, left) => {
    if (n > 5000) return;
    let names;
    try { names = await fsp.readdir(d); } catch { return; }
    for (const name of names) {
      if (name.startsWith('.') || HIDE_NAMES.has(name)) continue;
      const full = path.join(d, name);
      let s;
      try { s = await fsp.stat(full); } catch { continue; }
      if (s.isDirectory()) {
        if (left > 1 && canEnter(full)) await walk(full, left - 1);
      } else if (isPrintable(name)) {
        n += 1;
      }
    }
  };
  for (const root of authorizedPaths()) {
    let st;
    try { st = await fsp.stat(root); } catch { continue; }
    if (st.isDirectory()) await walk(root, depth);
    else if (isPrintable(root)) n += 1;
  }
  return n;
}
