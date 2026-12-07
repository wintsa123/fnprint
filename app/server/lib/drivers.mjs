// 打印中心 · 驱动管理
//
// 职责：按打印机厂商/型号匹配驱动 → 经 sudo helper 用 apt 安装驱动包 →
//       从 lpinfo 读出该包带来的 PPD → 登记，供「添加打印机」直接选用。
//
// 设计约束（均为实测结论，勿随意改动）：
//   1. **驱动包必须用 apt 安装**，不能只把 filter 二进制拷进
//      /usr/lib/cups/filter。这些 filter 依赖同包里的 .so
//      （如 libescpr.so.1）以及 CUPS 的 libcupsimage.so.2，
//      单拷二进制的结果是 `error while loading shared libraries`。
//   2. 同理，CUPS 只认两条 PPD 通路：`/usr/share/cups/drv/*.drv` 经 ppdc
//      编译（或由包内的 ppd-updater 触发），以及
//      `/usr/lib/cups/driver/*` 的 cups-driver 程序。手工把 PPD 放到别处
//      要么 lpinfo 看不到，要么 filter 启动失败。
//   3. 安装/卸载需要 root → 走 sudo helper，helper 只接受
//      `printer-driver-*` 形式的包名，不是任意 root 执行入口。
//   4. `lpinfo -m` 是「系统现在到底有哪些 PPD 可用」的唯一权威来源，
//      装完包后按包名关键词过滤它，比解析 deb 内容可靠。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const DATA_DIR = process.env.FNPRINT_DATA || path.join(process.env.TRIM_PKGVAR || '/tmp/fnprint', 'data');
export const DRIVER_DIR = path.join(DATA_DIR, 'drivers');
const MANIFEST_FILE = path.join(DRIVER_DIR, 'installed.json');
const BUILTIN_MANIFEST = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'drivers.json');

export const HELPER = '/usr/local/lib/fnprint/fnprint-driver-helper';
export const TRIMACL = '/usr/trim/bin/trimacl';
const BIN = {
  dpkg: '/usr/bin/dpkg',
  lpinfo: '/usr/sbin/lpinfo',
  sudo: '/usr/bin/sudo',
};

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout: opts.timeout || 120000,
      maxBuffer: 32 * 1024 * 1024,
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code ?? 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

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

function saveInstalled(data) {
  ensureDir(DRIVER_DIR);
  fs.writeFileSync(MANIFEST_FILE, JSON.stringify(data, null, 2));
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

/** 查询某个软件包是否已由 dpkg 安装 */
async function dpkgInstalled(pkg) {
  const r = await run(BIN.dpkg, ['-s', pkg], { timeout: 20000 });
  if (!r.ok) return null;
  const m = r.stdout.match(/^Version:\s*(.+)$/m);
  return { installed: true, version: (m ? m[1] : '').trim() };
}

/** 读出 lpinfo 里所有 PPD（{ model, label }），供按关键词过滤 */
async function lpinfoModels() {
  const r = await run(BIN.lpinfo, ['-m'], { timeout: 60000 });
  if (!r.ok) return [];
  return r.stdout.split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const sp = line.indexOf(' ');
      if (sp < 0) return { model: line, label: line };
      return { model: line.slice(0, sp), label: line.slice(sp + 1).trim() };
    });
}

/**
 * 判断某个 PPD 是否由该驱动包提供。
 * drv 方案看 `drv:///<x>.drv/<file>`，driver 方案看 `<name>:0/...`。
 * 包名与 drv 文件名不一定同名（printer-driver-brlaser → brlaser.drv），
 * 所以用清单里声明的 drvFiles / driverName 精确匹配，缺省再回退到包名。
 */
function ppdBelongsTo(driver, entry, pkgBase) {
  const keys = [driver.drvFiles || [], driver.driverName ? [driver.driverName] : [], [pkgBase]]
    .flat().filter(Boolean).map((x) => String(x).toLowerCase());
  const hay = entry.model.toLowerCase();
  return keys.some((k) => hay.includes(k));
}

/**
 * 安装驱动：经 sudo helper 用 apt 装包，然后从 lpinfo 收集新增的 PPD。
 * 返回 { ok, driverId, ppds: [...], log: [...] }
 */
export async function installDriver(manifest, driverId, onLog = () => {}) {
  const d = (manifest.drivers || []).find((x) => x.id === driverId);
  if (!d) throw new Error(`清单中没有驱动 ${driverId}`);
  if (!d.pkg) throw new Error(`驱动 ${driverId} 未声明软件包`);
  if (!/^printer-driver-[a-z0-9][a-z0-9-]*$/.test(d.pkg)) {
    throw new Error(`软件包名不合规（需 printer-driver-* 形式）：${d.pkg}`);
  }

  const log = [];
  const say = (msg) => { log.push(msg); onLog(msg); };

  const before = await lpinfoModels();
  const beforeSet = new Set(before.map((x) => x.model));

  // package 模式（应用商店可上架的形态）下，生命周期脚本没有 root，
  // 装不了 helper 也写不了 sudoers。这时直接给出可操作的说明，
  // 而不是把 `sudo: a password is required` 原样抛给用户。
  if (!fs.existsSync(HELPER)) {
    throw new Error(
      '当前运行形态不支持自动安装厂商驱动：应用以普通用户运行，'
      + '没有安装系统软件包的权限。请在 NAS 上以管理员身份执行：'
      + `sudo apt-get install -y ${d.pkg}，`
      + '装好后回到这里点「重新扫描」即可看到该驱动的 PPD；'
      + '也可以继续使用「通用 PCL / 通用 PostScript / PWG Raster」直接打印。',
    );
  }

  say(`安装 ${d.pkg}（经 apt，包含 filter 所需的共享库）…`);
  const r = await run(BIN.sudo, ['-n', HELPER, 'apt-install', d.pkg], { timeout: 300000 });
  const out = `${r.stdout}${r.stderr}`.trim();
  for (const line of out.split('\n').filter(Boolean).slice(-12)) say(`  ${line}`);
  if (!r.ok) {
    const hint = /lock-frontend|lock/i.test(out)
      ? 'dpkg 锁被其他进程长期占用，等它结束后重试'
      : /Unable to locate|无法定位|找不到/.test(out)
        ? '当前 apt 源中没有该软件包，请先 apt-get update 或更换源'
        : 'apt 安装失败';
    throw new Error(`${hint}（退出码 ${r.code}）`);
  }

  const info = await dpkgInstalled(d.pkg);
  if (!info) throw new Error(`apt 报告成功但 dpkg 中查不到 ${d.pkg}`);

  // CUPS 通过 ppd-updater 触发器在安装时生成 PPD，需要给 cupsd 一点时间
  await new Promise((res) => setTimeout(res, 1200));

  const after = await lpinfoModels();
  const pkgBase = d.pkg.replace(/^printer-driver-/, '');
  const added = after.filter((x) => ppdBelongsTo(d, x, pkgBase));
  const fresh = added.filter((x) => !beforeSet.has(x.model));

  say(`该驱动提供 ${added.length} 个 PPD（本次新增 ${fresh.length} 个）`);
  if (!added.length) {
    // 有些包只有 filter 没有 PPD（依赖 everywher/driverless），这不算失败
    say('该包未提供 PPD，添加打印机时将回退到通用驱动。');
  }

  const data = installedDrivers();
  data.drivers = data.drivers || {};
  data.drivers[driverId] = {
    id: driverId,
    name: d.name,
    vendor: d.vendor || '',
    pkg: d.pkg,
    version: info.version,
    installedAt: new Date().toISOString(),
    ppds: added.map((x) => ({ model: x.model, label: x.label })),
  };
  saveInstalled(data);
  say(`完成：${d.pkg} v${info.version}`);

  return { ok: true, driverId, ppds: data.drivers[driverId].ppds, log };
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

/** 卸载驱动：经 helper 用 apt 移除，尽量不牵连系统其它包 */
export async function removeDriver(driverId) {
  const data = installedDrivers();
  const info = (data.drivers || {})[driverId];
  if (!info) throw new Error(`未安装驱动 ${driverId}`);
  const log = [];
  const r = await run(BIN.sudo, ['-n', HELPER, 'apt-remove', info.pkg], { timeout: 180000 });
  log.push(`${r.ok ? '已卸载' : '卸载失败'}：${info.pkg}`);
  if (!r.ok) {
    const tail = `${r.stdout}${r.stderr}`.trim().split('\n').slice(-3).join(' ');
    throw new Error(`卸载 ${info.pkg} 失败：${tail}`);
  }
  delete data.drivers[driverId];
  saveInstalled(data);
  return { ok: true, log };
}

/** 自检：helper 是否可用、sudoers 是否生效、lpinfo 是否可读 */
export async function driverHealth() {
  const checks = [];
  const helperExists = fs.existsSync(HELPER);
  checks.push({
    name: 'helper 脚本',
    ok: true, // 没有 helper 不算故障：package 模式下这是预期形态
    detail: helperExists ? HELPER : '当前为普通用户运行形态，不自动安装厂商驱动（可手动 apt 安装）',
    optional: !helperExists,
  });

  let sudoOk = false;
  let sudoDetail = '';
  if (helperExists) {
    const r = await run(BIN.sudo, ['-n', HELPER, 'list-filters'], { timeout: 15000 });
    sudoOk = r.ok;
    sudoDetail = r.ok ? 'sudoers 白名单生效' : `${(r.stderr || '').trim().split('\n').pop()}`;
  }
  checks.push({
    name: 'privilege helper 调用',
    ok: helperExists ? sudoOk : true,
    detail: helperExists ? sudoDetail : '跳过（无 helper）',
    optional: !helperExists,
  });

  const lpOk = fs.existsSync(BIN.lpinfo);
  checks.push({ name: 'lpinfo', ok: lpOk, detail: lpOk ? BIN.lpinfo : '缺失，无法枚举可用驱动' });

  const models = await lpinfoModels();
  checks.push({ name: '可用 PPD', ok: models.length > 0, detail: `${models.length} 个` });

  const installed = Object.keys(installedDrivers().drivers || {});
  checks.push({ name: '已安装驱动', ok: true, detail: installed.length ? installed.join(', ') : '无' });

  const bad = checks.filter((c) => !c.ok && c.name !== '已安装驱动');
  return {
    ok: bad.length === 0,
    checks,
    // 前端据此决定是否展示「自动装驱动」按钮，以及提示用户改用通用驱动
    canInstallDrivers: helperExists,
  };
}
