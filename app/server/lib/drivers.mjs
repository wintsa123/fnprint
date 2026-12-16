// 打印中心 · 驱动推荐与本机 CUPS 驱动查询
import fs from 'node:fs';
import path from 'node:path';
import { LPINFO } from './cups.mjs';

const DATA_DIR = process.env.FNPRINT_DATA || path.join(process.env.TRIM_PKGVAR || '/tmp/fnprint', 'data');
export const DRIVER_DIR = path.join(DATA_DIR, 'drivers');
const MANIFEST_FILE = path.join(DRIVER_DIR, 'installed.json');
const BUILTIN_MANIFEST = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'drivers.json');

/** 内置清单；可被配置里的外部清单覆盖 */
export function builtinManifest() {
  try {
    return JSON.parse(fs.readFileSync(BUILTIN_MANIFEST, 'utf8'));
  } catch {
    return { drivers: [], generics: [] };
  }
}

/** 已安装驱动登记表 */
export function installedDrivers() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  } catch {
    return { drivers: {} };
  }
}

/** 合并内置清单与外部清单（外部可只提供增量） */
export async function loadManifest(url) {
  const base = builtinManifest();
  if (!url) return { ...base, source: 'builtin' };
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const remote = await resp.json();
    const byId = new Map((base.drivers || []).map((d) => [d.id, d]));
    for (const d of remote.drivers || []) byId.set(d.id, { ...byId.get(d.id), ...d });
    const genById = new Map((base.generics || []).map((g) => [g.id, g]));
    for (const g of remote.generics || []) genById.set(g.id, { ...genById.get(g.id), ...g });
    return {
      ...base,
      drivers: [...byId.values()],
      generics: [...genById.values()],
      source: url,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    return { ...base, source: 'builtin', warning: `外部清单不可用（${err.message}），已回退内置清单` };
  }
}

/** 从 "Brother HL-2250DN series" 里取出 "hl2250dn" 这类可比较的型号骨架 */
function extractSeries(makeModel = '') {
  const m = String(makeModel).toLowerCase().match(/\b([a-z]{1,4}-?\d{3,5}[a-z]{0,4})\b/);
  return m ? m[1].replace(/-/g, '') : '';
}

/** 按厂商/型号给打印机推荐驱动，返回按匹配度排序的候选 */
export function suggestDrivers(manifest, { makeModel = '', pdl = '', formats = [] } = {}) {
  const hay = `${makeModel} ${pdl} ${formats.join(' ')}`.toLowerCase();
  const series = extractSeries(makeModel);
  const scored = [];
  for (const d of manifest.drivers || []) {
    let vendorHit = 0;
    for (const m of d.match || []) {
      if (hay.includes(String(m).toLowerCase())) vendorHit += 10;
    }
    if (!vendorHit) continue;

    // 型号覆盖判定：models 是这批驱动实际支持的机型。厂商对上但型号不在
    // 覆盖范围内，说明这个驱动管不了这台机器（例如 brlaser 覆盖 HL-2270DW
    // 却没有 HL-2250DN），这时不能推荐——用错 filter 打出来是乱码或空白，
    // 比用通用 PCL 更糟。
    let modelHit = 0;
    for (const model of d.models || []) {
      const token = String(model).toLowerCase().replace(/\s+series$/i, '').trim();
      if (!token) continue;
      if (hay.includes(token)) modelHit += 25;
      else if (series && token.replace(/-/g, '').includes(series)) modelHit += 12;
    }
    const covered = modelHit > 0 || (d.models || []).length === 0;
    scored.push({ ...d, score: vendorHit + modelHit, covered });
  }

  const covered = scored.filter((d) => d.covered).sort((a, b) => b.score - a.score);
  const uncovered = scored.filter((d) => !d.covered)
    .map((d) => ({ ...d, score: 0, uncovered: true, why: '该驱动未覆盖此型号' }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const generics = (manifest.generics || []).map((g) => ({ ...g, score: 0 }));
  return [...covered, ...generics, ...uncovered];
}

/** 已装驱动里的 PPD 列表（供界面直接选用） */
export function installedPpdList() {
  const data = installedDrivers();
  const out = [];
  for (const [id, info] of Object.entries(data.drivers || {})) {
    for (const ppd of info.ppds || []) {
      out.push({
        model: ppd.model,
        label: ppd.label,
        driverId: id,
        vendor: info.vendor || '',
        local: true,
      });
    }
  }
  return out;
}

export function bundledModels(driver, models) {
  const prefixes = (driver.drvFiles || []).map((file) => `drv:///${file}/`);
  const packagePrefixes = {
    'printer-driver-gutenprint': ['gutenprint.'],
    'printer-driver-escpr': ['escpr:'],
    'printer-driver-splix': ['drv:///splix-'],
    'printer-driver-foo2zjs': ['foo2zjs:'],
    'printer-driver-oki': ['lsb/usr/okidata/'],
  };
  prefixes.push(...(packagePrefixes[driver.pkg] || []));
  return models.filter(({ model }) => prefixes.some((prefix) => model.startsWith(prefix)));
}

export function driverHealth(models) {
  const available = fs.existsSync(LPINFO);
  const count = models.length;
  const installed = Object.keys(installedDrivers().drivers || {});
  return {
    ok: available && count > 0,
    checks: [
      { name: 'lpinfo', ok: available, detail: available ? LPINFO : '缺失，无法枚举可用驱动' },
      { name: '可用 PPD', ok: count > 0, detail: `${count} 个` },
      { name: '已安装驱动', ok: true, detail: installed.length ? installed.join(', ') : '无' },
    ],
    canInstallDrivers: false,
  };
}
