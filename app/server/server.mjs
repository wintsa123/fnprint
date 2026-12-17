// 打印中心 服务端。
// 运行在飞牛统一网关之后：只监听 Unix Socket（TRIM_APPDEST/app.sock），
// 网关校验会话后注入 X-Trim-Userid / X-Trim-Isadmin。
// 另可选启用直连端口（局域网/公网 + 令牌），用于没有网关的场景。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import * as cups from './lib/cups.mjs';
import { parseMultipart, MultipartError } from './lib/multipart.mjs';
import * as convert from './lib/convert.mjs';
import * as store from './lib/store.mjs';
import * as drivers from './lib/drivers.mjs';
import * as browse from './lib/browse.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const SOCKET_PATH = process.env.SOCKET_PATH || path.join(process.env.TRIM_APPDEST || '/tmp', 'app.sock');
const DIRECT_PORT = Number(process.env.FNPRINT_DIRECT_PORT || 0);
const MAX_UPLOAD = Number(process.env.FNPRINT_MAX_UPLOAD || 4 * 1024 * 1024 * 1024);

const VERSION = '0.3.3';
const CUPS_INSTANCE = process.env.FNPRINT_CUPS_ROOT ? 'docker' : undefined;

function hasLiveJob(job) {
  return job?.cupsId && job.cupsInstance === CUPS_INSTANCE;
}

/** 终态：这些状态下的作业不可能再被取消/暂停/恢复。 */
const TERMINAL_STATUS = ['completed', 'canceled', 'failed'];
// 网关不剥前缀，socket 上收到的路径是 /app/fnprint/...，这里统一去掉。
const BASE_PREFIX = (process.env.GATEWAY_PREFIX || '/app/fnprint').replace(/\/+$/, '');

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */

const MIME_STATIC = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
};

function send(res, code, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  res.writeHead(code, {
    'Content-Type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function json(res, code, obj, headers) {
  send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}

function fail(res, code, message, extra) {
  json(res, code, { ok: false, error: message, ...(extra || {}) });
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function nowIso() {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ */
/* 鉴权                                                               */
/* ------------------------------------------------------------------ */

/**
 * 两种访问路径：
 *  1) 网关：X-Trim-Userid 存在即视为已登录，X-Trim-Isadmin / X-Trim-Username 提供身份信息。
 *  2) 直连：Authorization: Bearer <token>，或 ?token= / Cookie fnprint_token。
 */
function authenticate(req, url, isDirect) {
  if (!isDirect) {
    const uid = req.headers['x-trim-userid'];
    if (!uid || !/^\d+$/.test(String(uid))) return null;
    return {
      via: 'gateway',
      userId: String(uid),
      isAdmin: String(req.headers['x-trim-isadmin']) === 'true',
      username: decodeURIComponentSafe(String(req.headers['x-trim-username'] || `user${uid}`)),
    };
  }
  const cfg = store.getConfig();
  if (!cfg.direct.enabled) return null;
  const expected = cfg.direct.token;
  if (!expected) return null;

  let token = '';
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) token = auth.slice(7).trim();
  if (!token) token = String(url.searchParams.get('token') || '');
  if (!token) {
    const cookie = String(req.headers.cookie || '');
    const m = cookie.match(/fnprint_token=([^;]+)/);
    if (m) token = decodeURIComponent(m[1]);
  }
  if (!token) return null;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { via: 'direct', userId: 'direct', isAdmin: true, username: '直连用户' };
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/* ------------------------------------------------------------------ */
/* 打印机能力 → 打印选项校验                                            */
/* ------------------------------------------------------------------ */

const PAPER_ALIASES = {
  A4: ['iso_a4_210x297mm', 'a4', 'iso-a4'],
  A3: ['iso_a3_297x420mm', 'a3'],
  A5: ['iso_a5_148x210mm', 'a5'],
  A6: ['iso_a6_105x148mm', 'a6'],
  A0: ['iso_a0_841x1189mm'],
  A1: ['iso_a1_594x841mm'],
  A2: ['iso_a2_420x594mm'],
  B4: ['iso_b4_250x353mm', 'jis_b4_257x364mm'],
  B5: ['iso_b5_176x250mm', 'jis_b5_182x257mm'],
  B6: ['iso_b6_125x176mm'],
  Letter: ['na_letter_8.5x11in', 'letter'],
  Legal: ['na_legal_8.5x14in', 'legal'],
  Tabloid: ['na_tabloid_11x17in', 'na_ledger_11x17in', 'tabloid'],
  Executive: ['na_executive_7.25x10.5in'],
  Statement: ['na_statement_5.5x8.5in'],
  '4x6': ['na_index-4x6_4x6in', '4x6'],
  '5x7': ['na_index-5x7_5x7in'],
  '3x5': ['na_index-3x5_3x5in'],
  '10x14': ['na_10x14_10x14in'],
  C5: ['iso_c5_162x229mm'],
  DL: ['iso_dl_110x220mm', 'na_dl_3.87x8.66in'],
  Com10: ['na_number-10_4.125x9.5in'],
};

function pickMedia(capMedia, paperKey) {
  if (!paperKey) return null;
  const list = Array.isArray(capMedia) ? capMedia : [];
  const aliases = PAPER_ALIASES[paperKey] || [String(paperKey).toLowerCase()];
  for (const alias of aliases) {
    const hit = list.find((m) => String(m).toLowerCase() === alias);
    if (hit) return hit;
  }
  for (const alias of aliases) {
    const hit = list.find((m) => String(m).toLowerCase().includes(alias.split('_')[0]) && String(m).toLowerCase().includes(alias));
    if (hit) return hit;
  }
  // 自定义尺寸 mm
  const custom = String(paperKey).match(/^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(mm|in)?$/);
  if (custom) {
    const w = Number(custom[1]);
    const h = Number(custom[2]);
    const unit = custom[3] || 'mm';
    const key = unit === 'mm' ? `custom_${w}x${h}mm` : `custom_${w}x${h}in`;
    const hit = list.find((m) => String(m) === key);
    if (hit) return hit;
    return key;
  }
  return null;
}

const SIDES_VALUES = {
  'one-sided': ['one-sided', 'one-sided-short-edge'],
  'two-sided-long-edge': ['two-sided-long-edge', 'two-sided-short-edge'],
  'two-sided-short-edge': ['two-sided-short-edge', 'two-sided-long-edge'],
};

const ORIENTATION_ENUM = { portrait: 3, landscape: 4, 'reverse-landscape': 5, 'reverse-portrait': 6 };
const QUALITY_ENUM = { draft: 3, normal: 4, high: 5 };

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function parseRanges(input, maxPages) {
  if (!input) return null;
  const items = Array.isArray(input) ? input : String(input).split(',');
  const out = [];
  for (const raw of items) {
    const s = String(raw).trim();
    if (!s) continue;
    const m = s.match(/^(\d+)\s*(?:-\s*(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a < 1) continue;
    const hi = maxPages > 0 ? Math.min(b, maxPages) : b;
    if (hi < a) continue;
    out.push([a, hi]);
  }
  return out.length ? out : null;
}

/**
 * 把界面选项翻译成 IPP 属性，并按打印机支持集做取舍。
 * 返回 { attrs, applied, dropped, warnings }
 */
export function buildIppAttrs({ options, caps, pages }) {
  const attrs = [];
  const applied = {};
  const dropped = [];
  const warnings = [];

  const supports = (field) => Array.isArray(caps?.[field]) && caps[field].length > 0;

  const add = (name, type, value, label) => {
    attrs.push([name, type, value]);
    applied[label] = value;
  };

  // 纸张
  if (options.paper) {
    const media = pickMedia(caps?.media, options.paper);
    if (media) {
      if (supports('media') && !caps.media.map(String).includes(media)) {
        // 自定义尺寸，CUPS 可能仍接受
        add('media', 'keyword', media, 'paper');
        warnings.push(`纸型 ${options.paper} 不在打印机声明列表内，按 ${media} 尝试`);
      } else {
        add('media', 'keyword', media, 'paper');
      }
    } else {
      dropped.push(`纸型 ${options.paper} 无对应 media 名`);
    }
  }

  // 单双面
  if (options.sides) {
    const want = SIDES_VALUES[options.sides] || [options.sides];
    const hit = supports('sides') ? want.find((v) => caps.sides.includes(v)) : null;
    if (hit) add('sides', 'keyword', hit, 'sides');
    else if (options.sides !== 'one-sided') dropped.push('打印机不支持双面打印');
    else add('sides', 'keyword', 'one-sided', 'sides');
  }

  // 份数
  if (options.copies !== undefined && options.copies !== null && options.copies !== '') {
    const range = Array.isArray(caps?.copies) ? caps.copies : [1, 999];
    const copies = clampInt(options.copies, Math.max(1, Number(range[0]) || 1), Number(range[1]) || 999, 1);
    add('copies', 'integer', copies, 'copies');
  }

  // 每张页数
  if (options.numberUp && Number(options.numberUp) > 1) {
    const want = Number(options.numberUp);
    if (supports('numberUp')) {
      const hit = caps.numberUp.includes(want) ? want : null;
      if (hit) add('number-up', 'integer', hit, 'numberUp');
      else dropped.push(`打印机不支持每张 ${want} 页`);
    } else {
      add('number-up', 'integer', want, 'numberUp');
    }
  }

  // 页码范围：rangeOfInteger 的多值必须显式标记为数组，否则会被当成单个 [start,end] 编码。
  if (options.pageRanges) {
    const ranges = parseRanges(options.pageRanges, pages);
    if (ranges) {
      attrs.push(['page-ranges', 'rangeOfInteger', ranges, true]);
      applied.pageRanges = ranges.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(',');
    } else {
      dropped.push(`页码范围 ${options.pageRanges} 无效`);
    }
  }

  // 缩放
  if (options.scaling) {
    const allowed = ['auto', 'auto-fit', 'fit', 'fill', 'none'];
    if (allowed.includes(options.scaling)) add('print-scaling', 'keyword', options.scaling, 'scaling');
  }

  // 方向
  if (options.orientation && ORIENTATION_ENUM[options.orientation] !== undefined) {
    const val = ORIENTATION_ENUM[options.orientation];
    if (!supports('orientation') || caps.orientation.includes(val)) add('orientation-requested', 'enum', val, 'orientation');
    else dropped.push('打印机不支持该方向');
  }

  // 彩色
  if (options.colorMode) {
    if (supports('colorMode') && !caps.colorMode.includes(options.colorMode)) {
      dropped.push(`打印机不支持 ${options.colorMode === 'color' ? '彩色' : '黑白'} 模式`);
    } else add('print-color-mode', 'keyword', options.colorMode, 'colorMode');
  }

  // 质量
  if (options.quality && QUALITY_ENUM[options.quality] !== undefined) {
    const val = QUALITY_ENUM[options.quality];
    if (!supports('quality') || caps.quality.includes(val)) add('print-quality', 'enum', val, 'quality');
    else dropped.push('打印机不支持该打印质量');
  }

  // 分辨率
  if (Array.isArray(options.resolution) && options.resolution.length >= 2) {
    const [x, y] = options.resolution.map(Number);
    if (x > 0 && y > 0) add('printer-resolution', 'resolution', [Math.round(x), Math.round(y), 3], 'resolution');
  }

  // 进纸盒
  if (options.mediaSource) {
    if (!supports('mediaSource') || caps.mediaSource.includes(options.mediaSource)) {
      add('media-source', 'keyword', options.mediaSource, 'mediaSource');
    } else dropped.push('打印机不支持该进纸盒');
  }

  // 纸张类型
  if (options.mediaType) {
    if (!supports('mediaType') || caps.mediaType.includes(options.mediaType)) {
      add('media-type', 'keyword', options.mediaType, 'mediaType');
    } else dropped.push('打印机不支持该纸张类型');
  }

  // 出纸口
  if (options.outputBin) {
    if (!supports('outputBin') || caps.outputBin.includes(options.outputBin)) {
      add('output-bin', 'keyword', options.outputBin, 'outputBin');
    } else dropped.push('打印机不支持该出纸口');
  }

  // 封面/封底
  if (options.jobSheets) {
    add('job-sheets', 'keyword', options.jobSheets, 'jobSheets');
  }

  return { attrs, applied, dropped, warnings };
}

/* ------------------------------------------------------------------ */
/* 路由                                                              */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url, auth) {
  const p = url.pathname.replace(/^\/api/, '') || '/';
  const method = req.method || 'GET';
  const seg = p.split('/').filter(Boolean);

  /* ---- 状态 ---- */
  if (p === '/state' && method === 'GET') {
    const cfg = store.getConfig();
    const [printers, health] = await Promise.all([
      cups.listPrinters().catch((e) => ({ error: e.message, list: [] })),
      cups.health(),
    ]);
    const list = Array.isArray(printers) ? printers : [];
    // 顺带问一下设备本身的状态。CUPS 队列的 state 只反映"本地有没有被停用"，
    // 卡纸/缺纸时它仍可能显示 idle，看着一切正常但一打就失败。
    // 只对当前默认打印机查，避免 N 台设备串行探测把接口拖慢。
    const probeTarget = list.find((x) => x.name === (cfg.defaultPrinter || list[0]?.name));
    if (probeTarget) {
      let dev = await cups.deviceStatus(probeTarget.deviceUri).catch(() => null);
      // 队列被后端失败停用、但设备其实已经好了 → 自动恢复，省掉用户去点"恢复"。
      if (dev && !dev.blocked && probeTarget.state === 'stopped') {
        const rec = await cups.autoRecover(probeTarget).catch(() => null);
        if (rec?.recovered) {
          log(`打印机 ${probeTarget.name} 设备已恢复，队列已自动启用`);
          const fresh = await cups.getPrinter(probeTarget.name).catch(() => null);
          if (fresh) Object.assign(probeTarget, fresh);
          dev = rec.device;
        }
      }
      if (dev) {
        probeTarget.device = dev;
        if (dev.message) probeTarget.deviceMessage = dev.message;
        // 用设备真值覆盖队列里的历史告警（CUPS 的 state-reasons 会粘住）。
        const cleaned = cups.preferDeviceTruth(probeTarget, dev);
        Object.assign(probeTarget, cleaned);
        probeTarget.device = dev;
        if (dev.message) probeTarget.deviceMessage = dev.message;
        if (dev.blocked) {
          probeTarget.reasonText = dev.reasonText.length ? dev.reasonText : probeTarget.reasonText;
        }
      }
    }
    let defaultPrinter = cfg.defaultPrinter;
    if (!defaultPrinter || !list.some((x) => x.name === defaultPrinter)) {
      defaultPrinter = list[0]?.name || '';
    }
    return json(res, 200, {
      ok: true,
      version: VERSION,
      server: {
        hostname: os.hostname(),
        platform: `${os.type()} ${os.release()}`,
        cups: health,
        time: nowIso(),
      },
      user: auth,
      printers: list,
      defaultPrinter,
      config: publicConfig(cfg),
      counts: {
        jobs: store.listStoredJobs().filter((j) => ['queued', 'printing', 'converting'].includes(j.status)).length,
        history: store.listStoredJobs().length,
      },
    });
  }

  /* ---- 打印机 ---- */
  if (p === '/printers' && method === 'GET') {
    return json(res, 200, { ok: true, printers: await cups.listPrinters() });
  }

  if (p === '/discover' && method === 'GET') {
    // force=1 供界面「重新扫描」按钮强制刷新，其余走 15 秒缓存。
    const force = ['1', 'true'].includes(String(url.searchParams.get('force') || ''));
    const [disc, drivers] = await Promise.all([cups.discover({ force }), cups.driverList()]);
    return json(res, 200, { ok: true, ...disc, drivers });
  }

  if (p === '/drivers' && method === 'GET') {
    const cfg = store.getConfig();
    const manifest = await drivers.loadManifest(cfg.drivers?.manifestUrl || '');
    const installed = drivers.installedDrivers();
    const models = await cups.driverList();
    return json(res, 200, {
      ok: true,
      drivers: models,
      manifest,
      installed: installed.drivers || {},
      localPpd: drivers.installedPpdList(),
      health: drivers.driverHealth(models),
    });
  }

  /* ---- 驱动查询 ---- */
  if (p === '/drivers/health' && method === 'GET') {
    return json(res, 200, { ok: true, ...drivers.driverHealth(await cups.driverList()) });
  }

  if (p === '/drivers/manifest' && method === 'GET') {
    const cfg = store.getConfig();
    const force = ['1', 'true'].includes(String(url.searchParams.get('force') || ''));
    const manifest = await drivers.loadManifest(cfg.drivers?.manifestUrl || '');
    return json(res, 200, { ok: true, manifest, force });
  }

  if (p === '/drivers/suggest' && method === 'POST') {
    const body = await readJson(req);
    const cfg = store.getConfig();
    const manifest = await drivers.loadManifest(cfg.drivers?.manifestUrl || '');
    const list = drivers.suggestDrivers(manifest, {
      makeModel: body.makeModel || '',
      pdl: body.pdl || '',
      formats: body.formats || [],
    });
    const models = await cups.driverList();
    const installed = drivers.installedDrivers().drivers || {};
    return json(res, 200, {
      ok: true,
      suggestions: list.map((d) => ({
        id: d.id,
        name: d.name,
        vendor: d.vendor || '',
        pkg: d.pkg || '',
        size: d.size || 0,
        summary: d.summary || '',
        score: d.score || 0,
        generic: !d.pkg,
        model: d.model || '',
        installed: Boolean(installed[d.id]),
        ppds: d.pkg ? drivers.bundledModels(d, models) : [],
        uncovered: d.uncovered === true,
        why: d.why || '',
      })),
    });
  }

  if (seg[0] === 'drivers' && seg[1] === 'install' && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    return fail(res, 403, '请选择容器内置驱动');
  }

  if (seg[0] === 'drivers' && seg.length === 2 && method === 'DELETE') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    return fail(res, 403, '驱动随应用版本更新');
  }

  if (seg[0] === 'printers' && seg.length === 1 && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const body = await readJson(req);
    if (!body.name || !body.deviceUri) return fail(res, 400, '缺少打印机名称或设备地址');
    if (!/^[A-Za-z0-9_.-]{1,127}$/.test(body.name)) return fail(res, 400, '打印机名称只能包含字母、数字、下划线、点和连字符');
    if (!/^[a-z]+:\/\//i.test(body.deviceUri)) return fail(res, 400, '设备地址需以协议开头，例如 ipp:// 或 socket://');
    // localPpd：界面选中的是「已安装驱动」里的 PPD，直接按绝对路径交给 lpadmin。
    let localPpd = '';
    if (body.ppd) {
      const candidate = path.join(drivers.DRIVER_DIR, 'ppd', String(body.ppd).replace(/^\/+/, ''));
      const real = path.resolve(candidate);
      const ppdRoot = path.resolve(path.join(drivers.DRIVER_DIR, 'ppd'));
      if (!real.startsWith(ppdRoot + path.sep)) return fail(res, 400, '驱动路径非法');
      if (!fs.existsSync(real)) return fail(res, 400, `驱动 PPD 不存在：${body.ppd}`);
      localPpd = real;
    }
    const result = await cups.upsertPrinter({
      name: body.name,
      deviceUri: body.deviceUri,
      model: body.model || 'auto',
      localPpd,
      info: body.info || '',
      location: body.location || '',
      shared: body.shared !== false,
      options: body.options || {},
    });
    if (body.setDefault) {
      store.patchConfig({ defaultPrinter: body.name });
      await cups.setDefaultPrinter(body.name);
    }
    return json(res, 200, { ok: true, printer: await cups.getPrinter(body.name), model: result.model });
  }

  if (seg[0] === 'printers' && seg.length === 2 && method === 'GET') {
    const name = decodeURIComponent(seg[1]);
    const [printer, options] = await Promise.all([cups.getPrinter(name), cups.ppdOptions(name)]);
    if (!printer) return fail(res, 404, '打印机不存在');
    return json(res, 200, { ok: true, printer, ppdOptions: options });
  }

  if (seg[0] === 'printers' && seg.length === 2 && method === 'DELETE') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const name = decodeURIComponent(seg[1]);
    await cups.deletePrinter(name);
    const cfg = store.getConfig();
    if (cfg.defaultPrinter === name) store.patchConfig({ defaultPrinter: '' });
    return json(res, 200, { ok: true });
  }

  if (seg[0] === 'printers' && seg[2] === 'default' && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const name = decodeURIComponent(seg[1]);
    await cups.setDefaultPrinter(name);
    store.patchConfig({ defaultPrinter: name });
    return json(res, 200, { ok: true, defaultPrinter: name });
  }

  if (seg[0] === 'printers' && seg[2] === 'control' && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const name = decodeURIComponent(seg[1]);
    const body = await readJson(req);
    await cups.controlPrinter(name, body.action);
    return json(res, 200, { ok: true, printer: await cups.getPrinter(name) });
  }

  if (seg[0] === 'printers' && seg[2] === 'native-test' && method === 'POST') {
    const name = decodeURIComponent(seg[1]);
    const printer = await cups.getPrinter(name);
    if (!printer) return fail(res, 404, `打印机 ${name} 不存在`);
    if (!printer.nativeTest?.supported) {
      return fail(res, 409, '这台打印机的当前驱动不支持原生自检，请使用“打印测试 1 页”');
    }
    const blocker = cups.printerBlocker(printer);
    if (blocker.blocked) {
      return fail(res, 409, blocker.title, {
        detail: blocker.detail,
        reasons: printer.stateReasons || [],
      });
    }
    let result;
    try {
      result = await cups.printNativeTest(printer, { user: auth.username });
    } catch (err) {
      return fail(res, 502, err.message || '提交原生测试失败');
    }
    const job = {
      id: store.newJobId(),
      printer: name,
      printerInfo: printer.info || printer.model,
      title: '打印机原生打印测试',
      files: [],
      options: {},
      status: 'queued',
      user: auth.username,
      userId: auth.userId,
      via: auth.via,
      cupsId: result.cupsId,
      cupsInstance: CUPS_INSTANCE,
      pages: 0,
      note: result.method === 'pjl' ? 'PJL 原生自检' : 'CUPS 原生自检',
      message: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.addStoredJob(job);
    trackJob(job.id, result.cupsId);
    return json(res, 202, { ok: true, job, method: result.method });
  }

  /* ---- 上传 ---- */
  if (p === '/upload' && method === 'POST') {
    let parsed;
    try {
      parsed = await parseMultipart(req, {
        uploadDir: store.TMP_DIR,
        maxFileBytes: MAX_UPLOAD,
        maxTotalBytes: MAX_UPLOAD,
        maxFiles: 20,
      });
    } catch (err) {
      const code = err instanceof MultipartError ? 400 : 500;
      return fail(res, code, err.message);
    }
    const files = [];
    for (const f of parsed.files) {
      if (!f.size) {
        try { fs.unlinkSync(f.path); } catch { /* 忽略 */ }
        continue;
      }
      const id = store.newFileId();
      const kind = convert.kindOf(f.filename);
      // 浏览器/curl 常把 csv、md 之类的文本文件报成 application/octet-stream，
      // 这时按扩展名纠正，界面上的类型标签才不会显示成“未知”。
      const guess = convert.mimeOf(f.filename);
      const declared = String(f.mime || '');
      const mime = !declared || declared === 'application/octet-stream' ? guess : declared;
      const meta = {
        id,
        name: f.filename,
        field: f.field,
        mime,
        kind,
        size: f.size,
        path: f.path,
        createdAt: Date.now(),
      };
      store.addStoredFile(meta);
      files.push(publicFile(meta));
    }
    if (!files.length) return fail(res, 400, '没有收到有效文件');
    return json(res, 200, { ok: true, files });
  }

  if (seg[0] === 'files' && seg.length === 2 && method === 'DELETE') {
    const meta = store.getStoredFile(seg[1]);
    if (!meta) return fail(res, 404, '文件不存在');
    removeFile(meta);
    return json(res, 200, { ok: true });
  }

  // 打印效果预览：/api/files/:id/preview?page=N&printer=X&paper=A4&numberUp=2...
  // 带 printer 参数时用该打印机的真 PPD 走 pdftopdf，得到与出纸一致的排布。
  // ?meta=1 只返回页数等元信息，前端用它做翻页器。
  if (seg[0] === 'files' && seg[2] === 'preview' && method === 'GET') {
    const meta = store.getStoredFile(seg[1]);
    if (!meta) return fail(res, 404, '文件不存在');
    const q = url.searchParams;
    const full = ['1', 'true'].includes(String(q.get('full') || ''));

    const printerName = String(q.get('printer') || '').trim();
    const wantImpose = Boolean(printerName) && ['1', 'true'].includes(String(q.get('impose') || '1'));
    let ppd = null;
    let caps = null;
    let printer = null;
    if (printerName) {
      printer = await cups.getPrinter(printerName).catch(() => null);
      caps = printer?.capabilities || null;
      if (wantImpose) ppd = printerPpd(printerName);
    }

    // 参数 → IPP 名（media/number-up 等），复用 buildIppAttrs 的翻译规则
    const rawOpts = {
      paper: q.get('paper') || '',
      sides: q.get('sides') || 'one-sided',
      numberUp: Number(q.get('numberUp')) || 1,
      orientation: q.get('orientation') || '',
      scaling: q.get('scaling') || '',
      pageRanges: q.get('pageRanges') || '',
      docmode: q.get('docmode') || '',
    };
    const media = rawOpts.paper ? pickMedia(caps?.media, rawOpts.paper) : null;
    const orientationEnum = ORIENTATION_ENUM[rawOpts.orientation];

    // 证件模式也要进签名：勾选后预览必须重算，否则看到的还是未增强的旧图。
    const docmode = rawOpts.docmode === 'certificate' ? 'certificate' : '';

    const imposeOpts = {
      impose: wantImpose && Boolean(ppd),
      ppd,
      media,
      numberUp: rawOpts.numberUp,
      sides: rawOpts.sides,
      orientation: orientationEnum,
      scaling: rawOpts.scaling,
      pageRanges: rawOpts.pageRanges,
      docmode,
      signature: [
        printerName || 'nop',
        media || 'na',
        rawOpts.numberUp,
        rawOpts.sides,
        orientationEnum || 0,
        rawOpts.scaling || '-',
        rawOpts.pageRanges || '-',
        docmode || '-',
      ].join('_').replace(/[^A-Za-z0-9_.-]/g, '-'),
    };

    if (['1', 'true'].includes(String(q.get('meta') || ''))) {
      // 只报元信息：总页数（转换后、拼版前）
      const work = path.join(store.TMP_DIR, `meta-${meta.id}`);
      fs.mkdirSync(work, { recursive: true });
      try {
        const conv = await convert.toPdf(meta.path, path.join(work, 'm'), {});
        const info = await convert.pdfPageCount(conv.pdf);
        return json(res, 200, {
          ok: true,
          pages: info.pages,
          size: info.size,
          imposed: imposeOpts.impose,
          kind: meta.kind,
        });
      } finally {
        try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 忽略 */ }
      }
    }

    const page = q.get('page');
    const out = await previewFor(meta, page, full, imposeOpts);
    if (!out) return fail(res, 404, '无预览');
    return send(res, 200, fs.readFileSync(out.file), {
      'Content-Type': 'image/png',
      'Cache-Control': 'private, max-age=300',
      'X-Fnprint-Imposed': out.imposed ? '1' : '0',
      'X-Fnprint-Pages': String(out.totalPages || 1),
    });
  }

  /* ---- NAS 文件浏览 ---- */
  // 让用户直接在网页里挑 NAS 上已有的文件，不必先下载再上传。
  if (p === '/browse/roots' && method === 'GET') {
    const roots = browse.roots();
    return json(res, 200, {
      ok: true,
      roots,
      authorized: browse.authorizedPaths(),
      hint: roots.length ? '' : '共享目录不可用，请使用本地上传。',
    });
  }

  if (p === '/browse/list' && method === 'GET') {
    const target = url.searchParams.get('path') || '';
    if (!target) {
      const roots = browse.roots();
      return json(res, 200, {
        ok: true,
        path: '',
        roots,
        entries: roots.map((r) => ({
          name: r.label, path: r.path, dir: true, size: 0, mtime: 0,
          readable: true, printable: false, root: r.key, hint: r.hint,
        })),
        hint: roots.length ? '' : '共享目录不可用，请使用本地上传。',
      });
    }
    const listed = await browse.listDir(target);
    return json(res, 200, listed);
  }

  if (p === '/browse/grant' && method === 'POST') {
    return json(res, 200, {
      ok: false,
      manual: true,
      error: '请从打印中心的共享目录选择文件，或直接上传。',
      authorized: browse.authorizedPaths(),
    });
  }

  // 把 NAS 上的文件复制进暂存区，之后与上传文件一视同仁（可预览、可打印）。
  if (p === '/browse/import' && method === 'POST') {
    const body = await readJson(req);
    const items = Array.isArray(body.paths) ? body.paths : (body.path ? [body.path] : []);
    if (!items.length) return fail(res, 400, '请选择文件');
    const files = [];
    const skipped = [];
    for (const raw of items) {
      const src = browse.resolveTarget(raw);
      if (!src) { skipped.push(`${raw}：路径不合法`); continue; }
      let st;
      try { st = fs.statSync(src); } catch { skipped.push(`${path.basename(String(raw))}：不存在`); continue; }
      if (!st.isFile()) { skipped.push(`${path.basename(src)}：不是文件`); continue; }
      // 只导入能打印的格式：3 GB 的 rar 复制进来毫无意义，还白占空间
      if (convert.kindOf(path.basename(src), convert.mimeOf(path.basename(src))) === 'unknown') {
        skipped.push(`${path.basename(src)}：不是可打印格式`);
        continue;
      }
      if (st.size > MAX_UPLOAD) { skipped.push(`${path.basename(src)}：超过 ${Math.round(MAX_UPLOAD / 1073741824)} GB`); continue; }
      const id = store.newFileId();
      const dest = path.join(store.FILE_DIR, id);
      try {
        fs.copyFileSync(src, dest);
      } catch (err) {
        skipped.push(`${path.basename(src)}：无权读取（uid ${process.getuid?.() ?? '?'}，${err.code || err.message}）`);
        continue;
      }
      const name = path.basename(src);
      const guess = convert.mimeOf(name);
      const kind = convert.kindOf(name, guess);
      const meta = {
        id,
        name,
        field: 'browse',
        mime: guess,
        kind,
        size: st.size,
        path: dest,
        createdAt: Date.now(),
        source: 'nas',
        sourcePath: src,
      };
      store.addStoredFile(meta);
      files.push(publicFile(meta));
    }
    if (!files.length) return fail(res, 400, skipped.join('；') || '没有可导入的文件');
    return json(res, 200, { ok: true, files, skipped });
  }

  /* ---- URL 拉取 ---- */
  if (p === '/fetch' && method === 'POST') {
    const body = await readJson(req);
    if (!body.url) return fail(res, 400, '缺少 URL');
    const fetched = await fetchRemote(body.url);
    store.addStoredFile(fetched);
    return json(res, 200, { ok: true, files: [publicFile(fetched)] });
  }

  /* ---- 打印 ---- */
  if (p === '/print' && method === 'POST') {
    const body = await readJson(req, 1024 * 1024);
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds : (body.fileId ? [body.fileId] : []);
    if (!fileIds.length) return fail(res, 400, '请先选择文件');
    const printerName = body.printer || store.getConfig().defaultPrinter;
    if (!printerName) return fail(res, 400, '请选择打印机');
    const printer = await cups.getPrinter(printerName);
    if (!printer) return fail(res, 404, `打印机 ${printerName} 不存在`);
    // 卡纸/缺纸/盖板开这类故障会让设备自己停收作业。直接说"配置不正确"
    // 会把人引向错误方向，这里按 printer-state-reasons 给出真实原因。
    let blocker = cups.printerBlocker(printer);
    if (blocker.blocked && printer.state === 'stopped') {
      // 队列被后端停用了，但设备可能早就恢复（卡纸已清、面板显示就绪）。
      // 先试着自动恢复一次，再判断要不要拦。
      const rec = await cups.autoRecover(printer).catch(() => null);
      if (rec?.recovered) {
        log(`打印前检测到 ${printer.name} 设备已恢复，队列已自动启用`);
        const fresh = await cups.getPrinter(printerName).catch(() => null);
        if (fresh) {
          Object.assign(printer, fresh);
          blocker = cups.printerBlocker(printer);
        }
      }
    }
    if (blocker.blocked) {
      return fail(res, 409, blocker.title, { detail: blocker.detail, reasons: printer.stateReasons || [] });
    }

    // CUPS 队列说"好的"不代表设备能打：cupsenable 只清本地标记，硬件还在
    // 卡纸的话 ipp 后端照样返回 status 4，然后 CUPS 报"配置不正确"。所以
    // 再直接问一次设备本身。查不到就放行（socket/lpd 没有状态接口）。
    const device = await cups.deviceStatus(printer.deviceUri).catch(() => null);
    if (device?.blocked) {
      const why = device.reasonText.length ? device.reasonText.join('、') : '设备自报不可接单';
      return fail(res, 409, `打印机当前无法接收作业：${why}`, {
        detail: device.message
          ? `设备返回：${device.message}。请先排除该故障，再重试。`
          : '请先在打印机上排除该故障，再重试。',
        reasons: device.reasons.length ? device.reasons : [],
        device: { uri: device.uri, state: device.state, accepting: device.accepting },
      });
    }

    const metas = fileIds.map((id) => store.getStoredFile(id)).filter(Boolean);
    if (!metas.length) return fail(res, 404, '文件已过期，请重新上传');

    // 作业名可来自顶层 title，也可来自 options.title（前端放在参数里）。
    const opts = body.options || {};
    const jobTitle = String(body.title || opts.title || '').trim()
      || metas.map((m) => m.name).join(' + ');

    const job = {
      id: store.newJobId(),
      printer: printerName,
      printerInfo: printer.info || printer.model,
      title: jobTitle,
      files: metas.map(publicFile),
      options: opts,
      status: 'converting',
      user: auth.username,
      userId: auth.userId,
      via: auth.via,
      cupsId: null,
      pages: 0,
      note: '',
      message: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.addStoredJob(job);
    json(res, 202, { ok: true, job });

    // 异步执行：转换 → 提交 → 跟踪状态
    setImmediate(() => {
      runJob(job.id, metas, printer, { ...opts, title: jobTitle }).catch((err) => {
        store.updateStoredJob(job.id, { status: 'failed', message: err.message, updatedAt: Date.now() });
      });
    });
    return;
  }

  if (p === '/jobs' && method === 'GET') {
    const stored = store.listStoredJobs();
    const live = await cups.listJobs({ which: 'not-completed' }).catch(() => []);
    const liveMap = new Map(live.map((j) => [`${j.cupsPrinter}-${j.cupsId}`, j]));
    const merged = stored.map((j) => {
      const key = `${j.printer}-${j.cupsId}`;
      const l = hasLiveJob(j) ? liveMap.get(key) : null;
      return l ? { ...j, live: l, status: mapJobStatus(l.cupsState, j.status) } : j;
    });
    // 未在本地历史里的外部作业也显示出来
    const extra = live.filter((l) => !stored.some((j) => hasLiveJob(j) && j.cupsId === l.cupsId && j.printer === l.cupsPrinter));
    return json(res, 200, { ok: true, jobs: merged, external: extra.map((l) => ({ ...l, external: true })) });
  }

  if (seg[0] === 'jobs' && seg.length === 2 && method === 'DELETE') {
    const job = store.getStoredJob(seg[1]);
    if (job?.cupsId && !hasLiveJob(job)) return fail(res, 409, '旧打印队列的作业只能在原打印服务中取消');
    if (hasLiveJob(job)) await cups.cancelJob(job.cupsId).catch(() => {});
    store.updateStoredJob(seg[1], { status: 'canceled', message: '已取消', updatedAt: Date.now() });
    return json(res, 200, { ok: true });
  }

  if (seg[0] === 'jobs' && seg[2] === 'cancel' && method === 'POST') {
    const job = store.getStoredJob(seg[1]);
    if (!job) return fail(res, 404, '作业不存在');
    // 已经结束的作业再点一次"取消"是正常操作（用户连点/页面没刷新），
    // 幂等返回成功，不要弹红字。
    if (TERMINAL_STATUS.includes(job.status)) {
      return json(res, 200, { ok: true, already: true, status: job.status });
    }
    if (!hasLiveJob(job)) return fail(res, 409, '当前打印队列没有该作业');
    await cups.cancelJob(job.cupsId);
    store.updateStoredJob(job.id, { status: 'canceled', message: '已取消', updatedAt: Date.now() });
    return json(res, 200, { ok: true });
  }

  if (seg[0] === 'jobs' && seg[2] === 'action' && method === 'POST') {
    const job = store.getStoredJob(seg[1]);
    if (!job) return fail(res, 404, '作业不存在');
    const body = await readJson(req);
    if (body.action === 'reprint') {
      if (!job.files?.length) return fail(res, 409, '原始文件已清理，无法重打');
      const metas = job.files.map((f) => store.getStoredFile(f.id)).filter(Boolean);
      if (!metas.length) return fail(res, 409, '原始文件已清理，无法重打');
      const printer = await cups.getPrinter(job.printer);
      if (!printer) return fail(res, 404, '打印机不存在');
      const next = { ...job, id: store.newJobId(), status: 'converting', cupsId: null, createdAt: Date.now(), updatedAt: Date.now(), message: '' };
      store.addStoredJob(next);
      setImmediate(() => runJob(next.id, metas, printer, job.options || {}).catch((e) => {
        store.updateStoredJob(next.id, { status: 'failed', message: e.message, updatedAt: Date.now() });
      }));
      return json(res, 202, { ok: true, job: next });
    }
    if (!hasLiveJob(job)) return fail(res, 409, '当前打印队列没有该作业');
    await cups.jobAction(job.cupsId, body.action);
    store.updateStoredJob(job.id, { message: `已${body.action === 'hold' ? '暂停' : body.action === 'release' ? '恢复' : '重试'}`, updatedAt: Date.now() });
    return json(res, 200, { ok: true });
  }

  /* ---- 配置 ---- */
  if (p === '/config' && method === 'GET') {
    // reveal=1：管理员可读取完整令牌（设置页“显示完整令牌”）。
    // 令牌是访问本机打印机队列的凭证，非管理员一律返回掩码。
    const reveal = ['1', 'true'].includes(String(url.searchParams.get('reveal') || '')) && auth.isAdmin;
    return json(res, 200, { ok: true, config: publicConfig(store.getConfig(), reveal) });
  }

  if (p === '/config' && method === 'PUT') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const body = await readJson(req);
    const next = store.patchConfig(body);
    return json(res, 200, { ok: true, config: publicConfig(next) });
  }

  if (p === '/token/reset' && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const token = crypto.randomBytes(16).toString('hex');
    const cfg = store.patchConfig({ direct: { token } });
    return json(res, 200, { ok: true, token: cfg.direct.token });
  }

  if (p === '/direct' && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const body = await readJson(req);
    const cfg = store.getConfig();
    const enabled = body.enabled === undefined ? cfg.direct.enabled : !!body.enabled;
    const port = body.port ? Number(body.port) : cfg.direct.port;
    const allowLan = body.allowLan === undefined ? cfg.direct.allowLan !== false : !!body.allowLan;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(res, 400, '端口需在 1-65535 之间');
    if (enabled) {
      const r = await startDirect(port, allowLan);
      if (!r.ok) return fail(res, 400, r.error);
    } else {
      await stopDirect();
    }
    const next = store.patchConfig({ direct: { enabled, port, allowLan } });
    return json(res, 200, { ok: true, config: publicConfig(next), listen: directState() });
  }

  if (p === '/inbox' && method === 'POST') {
    if (!auth.isAdmin) return fail(res, 403, '需要管理员权限');
    const body = await readJson(req);
    const cfg = store.patchConfig({ inbox: body });
    if (cfg.inbox.enabled) await scanInbox(true);
    return json(res, 200, { ok: true, config: publicConfig(cfg) });
  }

  if (p === '/inbox/scan' && method === 'POST') {
    const r = await scanInbox(true);
    return json(res, 200, { ok: true, ...r, config: publicConfig(store.getConfig()) });
  }

  if (p === '/logs' && method === 'GET') {
    const lines = Number(url.searchParams.get('lines') || 120);
    return json(res, 200, { ok: true, log: tailLog(lines) });
  }

  return fail(res, 404, `未知接口 ${method} ${url.pathname}`);
}

function mapJobStatus(cupsState, fallback) {
  switch (cupsState) {
    case 'pending':
    case 'pending-held':
      return 'queued';
    case 'processing':
    case 'processing-stopped':
      return 'printing';
    case 'completed':
      return 'completed';
    case 'canceled':
      return 'canceled';
    case 'aborted':
      return 'failed';
    default:
      return fallback;
  }
}

function publicConfig(cfg, reveal = false) {
  return {
    defaultPrinter: cfg.defaultPrinter,
    defaults: cfg.defaults,
    direct: {
      enabled: cfg.direct.enabled,
      port: cfg.direct.port,
      // 默认只回显尾部；管理员显式 reveal 时才返回完整令牌。
      tokenMasked: cfg.direct.token ? `••••••••${cfg.direct.token.slice(-4)}` : '',
      ...(reveal && cfg.direct.token ? { token: cfg.direct.token } : {}),
    },
    inbox: cfg.inbox,
    ui: cfg.ui,
    drivers: {
      manifestUrl: cfg.drivers?.manifestUrl || '',
      autoInstall: cfg.drivers?.autoInstall === true,
    },
    limits: { maxUpload: MAX_UPLOAD },
  };
}

function publicFile(meta) {
  return {
    id: meta.id,
    name: meta.name,
    mime: meta.mime,
    kind: meta.kind,
    size: meta.size,
    createdAt: meta.createdAt,
    preview: `/api/files/${meta.id}/preview`,
  };
}

function removeFile(meta) {
  try { fs.unlinkSync(meta.path); } catch { /* 忽略 */ }
  store.removeStoredFile(meta.id);
}

/* ------------------------------------------------------------------ */
/* 预览                                                               */
/* ------------------------------------------------------------------ */

function printerPpd(printerName) {
  if (!/^[A-Za-z0-9_.-]{1,127}$/.test(printerName || '')) return null;
  for (const dir of [cups.PPD_DIR, path.join(process.env.TRIM_PKGVAR || store.DATA_DIR, 'ppd')]) {
    const ppd = path.join(dir, `${printerName}.ppd`);
    try {
      fs.accessSync(ppd, fs.constants.R_OK);
      if (fs.statSync(ppd).size > 200) return ppd;
    } catch { /* 使用下一份可读 PPD */ }
  }
  return null;
}

/**
 * 打印效果预览：把源文件转成 PDF，再交给 CUPS 的 pdftopdf 用真实 PPD 做
 * 纸张/拼版/双面/方向/缩放变换，最后栅格化成 PNG。
 *
 * 为什么不用自己画：拼版（N-up）的页边距、缩放比例、双面翻页顺序都由
 * pdftopdf 按 PPD 里的实际尺寸计算，自己实现必然和真机输出有偏差。
 * 用同一个 filter、同一份 PPD，预览就是打印结果的忠实呈现。
 */
async function previewFor(meta, page, full = false, opts = {}) {
  const cacheDir = path.join(store.TMP_DIR, 'preview');
  fs.mkdirSync(cacheDir, { recursive: true });

  const dpi = full ? 130 : 70;
  const maxSide = full ? [2200, 3000] : [900, 1200];

  // 缓存键包含打印参数和页码：同一文件换纸型/拼版要重新算，
  // 不同页也必须各存一份，否则翻页会一直看到第一张。
  const sig = opts.signature || 'plain';
  const wantedPage = Math.max(1, Number(page) || 1);
  const cacheName = `${meta.id}-${sig}-p${wantedPage}${full ? '-full' : ''}.png`;
  const target = path.join(cacheDir, cacheName);
  const sidecar = `${target}.json`;
  if (fs.existsSync(target)) {
    // 页数必须一起缓存：拼版后总页数变了，只缓存图片会让翻页器读到 1
    let totalPages = 1;
    try { totalPages = Number(JSON.parse(fs.readFileSync(sidecar, 'utf8')).pages) || 1; } catch { /* 旧缓存无旁注 */ }
    return { file: target, imposed: Boolean(opts.impose), totalPages };
  }

  const work = path.join(store.TMP_DIR, `prev-${meta.id}-${sig}`);
  fs.mkdirSync(work, { recursive: true });
  try {
    if (meta.kind === 'image' && !opts.impose) {
      const r = await convert.run(convert.BIN.python3, ['-c', `
import sys
from PIL import Image
im = Image.open(sys.argv[1])
im.thumbnail((int(sys.argv[3]), int(sys.argv[4])))
if im.mode in ("RGBA","LA","P"):
    im = im.convert("RGBA")
    bg = Image.new("RGB", im.size, (255,255,255))
    bg.paste(im, mask=im.split()[-1])
    im = bg
else:
    im = im.convert("RGB")
im.save(sys.argv[2], "PNG")
`, meta.path, target, String(maxSide[0]), String(maxSide[1])], { timeout: 60000 });
      return r.ok ? { file: target, imposed: false } : null;
    }

    const conv = await convert.toPdf(meta.path, path.join(work, 'src'), { docmode: opts.docmode });
    let pdf = conv.pdf;
    let imposed = false;

    // 有打印参数才做拼版预览，否则就是原样渲染
    if (opts.impose && opts.ppd) {
      const imposedPdf = path.join(work, 'imposed.pdf');
      const r = await convert.imposePreview(pdf, imposedPdf, {
        ppd: opts.ppd,
        media: opts.media,
        numberUp: opts.numberUp,
        sides: opts.sides,
        orientation: opts.orientation,
        // print-scaling 的取值在 pdftopdf 里有限，自己映射
        scaling: opts.scaling === 'fit' ? 'auto-fit' : (opts.scaling === 'fill' ? 'fill' : 'none'),
        pageRanges: opts.pageRanges,
      });
      if (r.ok && r.size > 0) { pdf = imposedPdf; imposed = true; }
    }

    const pageNo = Number(page) > 0 ? Number(page) : 1;
    // 拼版后总页数会变（6 页 4-up 只剩 2 张），前端翻页器必须用拼版后的页数，
    // 否则会翻到不存在的页。这里顺带算出总页数一并返回。
    const totalPages = (await convert.pdfPageCount(pdf)).pages || 1;
    const clamped = Math.min(pageNo, Math.max(1, totalPages));
    const outBase = path.join(work, 'pv');
    const pngs = await convert.renderPreview(pdf, outBase, { pages: clamped, dpi });
    if (!pngs.length) return null;
    const pick = pngs[clamped - 1] || pngs[0];
    fs.renameSync(pick, target);
    try { fs.writeFileSync(sidecar, JSON.stringify({ pages: totalPages, imposed })); } catch { /* 忽略 */ }
    return { file: target, imposed, totalPages };
  } catch {
    return null;
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}
/* ------------------------------------------------------------------ */
/* URL 拉取打印                                                       */
/* ------------------------------------------------------------------ */

const BLOCKED_HOST = /^(localhost|127\.|0\.0\.0\.0|::1|\[::1\])/i;

async function fetchRemote(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('URL 格式不正确');
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http/https');
  // 内网地址允许（用户就是要打印内网文件服务器上的东西），但禁止显然的元数据端点
  if (u.hostname === '169.254.169.254') throw new Error('该地址不允许');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const resp = await fetch(u, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'fnPrint/0.1' } });
    if (!resp.ok) throw new Error(`下载失败：HTTP ${resp.status}`);
    const len = Number(resp.headers.get('content-length') || 0);
    if (len > MAX_UPLOAD) throw new Error('远端文件超过大小限制');

    let name = '';
    const cd = resp.headers.get('content-disposition') || '';
    const m = cd.match(/filename\*?=(?:"([^"]+)"|([^;]+))/i);
    if (m) name = decodeFileName(m[1] || m[2]);
    if (!name) {
      const base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      name = base || `download-${Date.now()}`;
    }
    if (!path.extname(name)) {
      const ct = resp.headers.get('content-type') || '';
      name += extFromMime(ct);
    }
    name = path.basename(name).replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_').slice(0, 180) || 'download';

    const id = store.newFileId();
    const dest = path.join(store.TMP_DIR, `${id}-${name}`);

    // 流式落盘，避免大文件把内存吃满。
    const { Readable } = await import('node:stream');
    const { pipeline } = await import('node:stream/promises');
    let written = 0;
    if (resp.body) {
      await pipeline(
        Readable.fromWeb(resp.body),
        async function* (source) {
          for await (const chunk of source) {
            written += chunk.length;
            if (written > MAX_UPLOAD) throw new Error('远端文件超过大小限制');
            yield chunk;
          }
        },
        fs.createWriteStream(dest),
      );
    } else {
      const buf = Buffer.from(await resp.arrayBuffer());
      written = buf.length;
      if (written > MAX_UPLOAD) throw new Error('远端文件超过大小限制');
      fs.writeFileSync(dest, buf);
    }
    if (!written) {
      try { fs.unlinkSync(dest); } catch { /* 忽略 */ }
      throw new Error('远端文件为空');
    }

    // Content-Type 可能带参数（如 `application/pdf; qs=0.001`），只保留主类型；
    // octet-stream 一律按扩展名纠正。
    const rawCt = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const mime = !rawCt || rawCt === 'application/octet-stream' ? convert.mimeOf(name) : rawCt;
    const meta = {
      id,
      name,
      field: 'file',
      mime,
      kind: convert.kindOf(name),
      size: written,
      path: dest,
      createdAt: Date.now(),
      source: rawUrl,
    };
    return meta;
  } finally {
    clearTimeout(timer);
  }
}

function decodeFileName(s) {
  let v = String(s || '').trim().replace(/^UTF-8''/i, '');
  try { v = decodeURIComponent(v); } catch { /* 保留原文 */ }
  return v;
}

function extFromMime(ct) {
  const c = String(ct).split(';')[0].trim().toLowerCase();
  const map = {
    'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg',
    'image/gif': '.gif', 'image/bmp': '.bmp', 'image/webp': '.webp', 'image/tiff': '.tif',
    'application/postscript': '.ps', 'text/plain': '.txt', 'text/html': '.html',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.ms-excel': '.xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.ms-powerpoint': '.ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'application/zip': '.zip',
  };
  return map[c] || '.bin';
}

/* ------------------------------------------------------------------ */
/* 作业执行                                                           */
/* ------------------------------------------------------------------ */

async function runJob(jobId, metas, printer, options) {
  const work = path.join(store.TMP_DIR, `job-${jobId}`);
  fs.mkdirSync(work, { recursive: true });
  try {
    const pdfs = [];
    let pages = 0;
    const notes = [];
    for (const meta of metas) {
      if (!fs.existsSync(meta.path)) throw new Error(`文件 ${meta.name} 已不在暂存区`);
      const conv = await convert.toPdf(meta.path, path.join(work, meta.id), {
        paper: options.paper,
        grayscale: options.colorMode === 'monochrome',
        rotate: options.rotate,
        // 证件模式：压白底 + 提对比 + 锐化 + 300dpi。只对图片生效，
        // PDF 走 gs 链路本来就有向量精度，不需要也不该二次处理。
        docmode: options.docmode,
      });
      pdfs.push(conv.pdf);
      pages += conv.pages || 0;
      if (conv.note) notes.push(`${meta.name}: ${conv.note}`);
    }

    const merged = pdfs.length > 1
      ? await convert.mergePdfs(pdfs, path.join(work, 'merged.pdf'))
      : pdfs[0];

    if (options.pageRanges) {
      const ranges = parseRanges(options.pageRanges, pages);
      if (!ranges) {
        store.updateStoredJob(jobId, { status: 'failed', message: '页码范围无效', updatedAt: Date.now() });
        return;
      }
    }

    const built = buildIppAttrs({ options, caps: printer.capabilities, pages });
    const result = await cups.printJob({
      printer: printer.name,
      filePath: merged,
      title: options.title || metas.map((m) => m.name).join(' + '),
      ippAttrs: built.attrs,
      // 不要用 TRIM_RUN_USERNAME：root 模式下降权后它仍指向 root，
      // 作业会被记到 root 名下，之后 Cancel-Job 的 @OWNER 校验必然失败（HTTP 401）。
      // 交给 cups.printJob 用真实进程用户（os.userInfo().username）。
    });

    store.updateStoredJob(jobId, {
      status: 'queued',
      cupsId: result.cupsId,
      cupsInstance: CUPS_INSTANCE,
      pages,
      applied: built.applied,
      dropped: built.dropped,
      warnings: built.warnings,
      note: notes.join('；'),
      unsupported: result.unsupported || [],
      message: '',
      updatedAt: Date.now(),
    });

    trackJob(jobId, result.cupsId);
  } finally {
    // 转换产物清理，原始上传文件保留一段时间供重打
    setTimeout(() => {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }, 5000);
  }
}

const trackers = new Map();

function trackJob(jobId, cupsId) {
  if (trackers.has(jobId)) return;
  const state = { tries: 0 };
  trackers.set(jobId, state);
  const tick = async () => {
    state.tries += 1;
    try {
      const live = await cups.getJob(cupsId);
      if (!live) {
        // 作业已从 CUPS 队列消失：多数情况是被系统清理，按完成处理。
        store.updateStoredJob(jobId, { status: 'completed', message: '作业已从打印队列移除', updatedAt: Date.now() });
        trackers.delete(jobId);
        return;
      }
      const status = mapJobStatus(live.cupsState, 'queued');
      store.updateStoredJob(jobId, {
        status,
        live,
        message: live.stateMessage || '',
        sheets: live.sheetsCompleted,
        updatedAt: Date.now(),
      });
      if (['completed', 'canceled', 'failed'].includes(status) || state.tries > 3600) {
        trackers.delete(jobId);
        return;
      }
    } catch {
      /* 轮询失败忽略，下轮重试 */
    }
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 1500);
}

/**
 * 启动时对齐历史作业状态。
 * 服务重启会丢失内存中的 trackers，若不校正，作业会永远停在“打印中”。
 */
async function reconcileJobs() {
  const pending = store.listStoredJobs()
    .filter((j) => ['queued', 'printing', 'converting'].includes(j.status));
  for (const job of pending) {
    try {
      if (!job.cupsId) {
        store.updateStoredJob(job.id, { status: 'failed', message: '作业未提交到打印机', updatedAt: Date.now() });
        continue;
      }
      if (!hasLiveJob(job)) {
        store.updateStoredJob(job.id, { status: 'failed', message: '该作业属于升级前的打印服务，请在原队列查看结果', updatedAt: Date.now() });
        continue;
      }
      const live = await cups.getJob(job.cupsId);
      if (!live) {
        store.updateStoredJob(job.id, { status: 'completed', message: '作业已从打印队列移除', updatedAt: Date.now() });
        continue;
      }
      const status = mapJobStatus(live.cupsState, job.status);
      store.updateStoredJob(job.id, { status, live, sheets: live.sheetsCompleted, updatedAt: Date.now() });
      if (!['completed', 'canceled', 'failed'].includes(status)) trackJob(job.id, job.cupsId);
    } catch {
      /* CUPS 不可用时保持原状态，下次启动再校 */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 直连端口                                                           */
/* ------------------------------------------------------------------ */

let directServer = null;
let directInfo = null;

function directState() {
  if (!directServer) return null;
  const addr = directServer.address();
  if (!addr || typeof addr !== 'object') return null;
  return { port: addr.port, address: addr.address, host: addr.address };
}

function stripPrefix(pathname) {
  if (pathname === BASE_PREFIX) return '/';
  if (pathname.startsWith(`${BASE_PREFIX}/`)) return pathname.slice(BASE_PREFIX.length);
  return pathname;
}

function createServer(isDirect) {
  return http.createServer((req, res) => {
    const raw = req.url || '/';
    const url = new URL(raw, `http://${req.headers.host || 'localhost'}`);
    if (!isDirect) url.pathname = stripPrefix(url.pathname);
    handleRequest(req, res, url, isDirect).catch((err) => {
      if (!res.headersSent) fail(res, 500, err.message || '服务端异常');
      else try { res.end(); } catch { /* 忽略 */ }
    });
  });
}

async function startDirect(port, allowLan = true) {
  // allowLan=false 时只监听回环，适合把端口交给同机反向代理使用。
  const host = allowLan ? '0.0.0.0' : '127.0.0.1';
  if (directServer) {
    const cur = directState();
    if (cur && cur.port === port && cur.host === host) return { ok: true };
    await stopDirect();
  }
  return new Promise((resolve) => {
    const srv = createServer(true);
    srv.once('error', (err) => resolve({ ok: false, error: `端口 ${port} 监听失败：${err.message}` }));
    srv.listen(port, host, () => {
      directServer = srv;
      directInfo = directState();
      log(`直连端口已启动：${host}:${port}`);
      resolve({ ok: true });
    });
  });
}

async function stopDirect() {
  if (!directServer) return;
  const srv = directServer;
  directServer = null;
  directInfo = null;
  await new Promise((resolve) => srv.close(() => resolve()));
  log('直连端口已停止');
}

/* ------------------------------------------------------------------ */
/* 共享目录投递                                                       */
/* ------------------------------------------------------------------ */

const seenInbox = new Set();

// 定时器与手动“立即扫描”可能同时进入，用一次只允许一个扫描的闩锁保护。
let inboxBusy = false;

async function scanInbox(force = false) {
  const cfg = store.getConfig();
  const inbox = cfg.inbox;
  if (!inbox.enabled || !inbox.dir) return { scanned: 0, printed: 0, note: '未启用' };
  if (!force && inboxBusy) return { scanned: 0, printed: 0, note: '扫描进行中' };
  inboxBusy = true;
  try {
    return await scanInboxOnce(inbox, force);
  } finally {
    inboxBusy = false;
  }
}

async function scanInboxOnce(inbox, force) {
  let entries = [];
  try {
    entries = fs.readdirSync(inbox.dir, { withFileTypes: true });
  } catch (err) {
    return { scanned: 0, printed: 0, note: `无法读取目录：${err.message}` };
  }
  // 跳过临时文件与隐藏文件，避免把编辑中的副本送进打印队列。
  const files = entries
    .filter((e) => e.isFile() && !e.name.startsWith('.') && !/\.(tmp|part|crdownload|download)$/i.test(e.name))
    .map((e) => path.join(inbox.dir, e.name));
  let printed = 0;
  let skipped = 0;
  for (const file of files) {
    let sig = file;
    try {
      const st = fs.statSync(file);
      sig = `${file}:${st.size}:${st.mtimeMs}`;
    } catch { continue; }
    if (seenInbox.has(sig)) continue;
    const printerName = inbox.printer || store.getConfig().defaultPrinter;
    if (!printerName) { skipped += 1; continue; }
    const printer = await cups.getPrinter(printerName).catch(() => null);
    if (!printer) { skipped += 1; continue; }
    // 只有在确认可以投递后才登记签名，避免打印机暂时不可用时文件被永久忽略。
    seenInbox.add(sig);
    const id = store.newFileId();
    const dest = path.join(store.TMP_DIR, `${id}-${path.basename(file)}`);
    try {
      fs.copyFileSync(file, dest);
    } catch {
      continue;
    }
    const meta = {
      id, name: path.basename(file), field: 'inbox', mime: convert.mimeOf(file),
      kind: convert.kindOf(file), size: fs.statSync(dest).size, path: dest,
      createdAt: Date.now(), source: file,
    };
    store.addStoredFile(meta);
    const job = {
      id: store.newJobId(), printer: printer.name, title: meta.name,
      files: [publicFile(meta)], options: store.getConfig().defaults,
      status: 'converting', user: '共享目录', userId: 'inbox', via: 'inbox',
      cupsId: null, pages: 0, note: '', message: '', createdAt: Date.now(), updatedAt: Date.now(),
    };
    store.addStoredJob(job);
    runJob(job.id, [meta], printer, store.getConfig().defaults).catch((err) => {
      store.updateStoredJob(job.id, { status: 'failed', message: err.message, updatedAt: Date.now() });
    });
    if (!inbox.keepOriginal) {
      // 投递成功后移入归档目录，避免误删用户放进来的原文件；
      // 归档目录优先用共享目录 archive（用户可见、可清理），否则用应用内部目录。
      const archiveDir = store.defaultArchiveDir() || store.ARCHIVE_DIR;
      try {
        fs.mkdirSync(archiveDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        fs.renameSync(file, path.join(archiveDir, `${stamp}-${path.basename(file)}`));
      } catch {
        try { fs.unlinkSync(file); } catch { /* 忽略 */ }
      }
    }
    printed += 1;
  }
  if (force) log(`扫描共享目录：${files.length} 个文件，投递 ${printed} 个${skipped ? `，跳过 ${skipped} 个` : ''}`);
  return { scanned: files.length, printed, skipped };
}

/* ------------------------------------------------------------------ */
/* 日志                                                               */
/* ------------------------------------------------------------------ */

const LOG_FILE = path.join(process.env.TRIM_PKGVAR || '/tmp', 'fnprint.log');

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* 忽略 */ }
}

function tailLog(lines = 120) {
  try {
    const raw = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n');
    return raw.slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* 静态文件 + 入口                                                    */
/* ------------------------------------------------------------------ */

function serveStatic(req, res, url) {
  let rel = url.pathname;
  if (rel === '' || rel === '/') rel = '/index.html';
  const target = path.normalize(path.join(PUBLIC_DIR, decodeURIComponentSafe(rel)));
  if (!target.startsWith(PUBLIC_DIR)) return fail(res, 403, '路径非法');
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    // SPA 回退
    const idx = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(idx)) return send(res, 200, fs.readFileSync(idx), { 'Content-Type': MIME_STATIC['.html'] });
    return fail(res, 404, '未找到页面');
  }
  if (st.isDirectory()) {
    const idx = path.join(target, 'index.html');
    if (fs.existsSync(idx)) return send(res, 200, fs.readFileSync(idx), { 'Content-Type': MIME_STATIC['.html'] });
    return fail(res, 404, '未找到页面');
  }
  const ext = path.extname(target).toLowerCase();
  const mime = MIME_STATIC[ext] || 'application/octet-stream';

  // 升级后必须立刻拿到新的 app.js。
  // 原来给了 public, max-age=300，用户装完新版点开还是旧界面，
  // 会出现"勾了证件模式但请求里根本没这个参数"这种诡异现象。
  // 改成 no-cache + 内容指纹 ETag：没变就走 304 不重传，变了立刻生效。
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  return send(res, 200, fs.readFileSync(target), {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
    ETag: etag,
  });
}

async function handleRequest(req, res, url, isDirect) {
  const pathname = url.pathname;

  // 直连模式的登录页与令牌校验
  if (isDirect) {
    if (pathname === '/api/login' && req.method === 'POST') {
      const body = await readJson(req);
      const cfg = store.getConfig();
      const token = String(body.token || '').trim();
      if (!cfg.direct.token || token !== cfg.direct.token) return fail(res, 401, '令牌不正确');
      return json(res, 200, { ok: true, token }, {
        'Set-Cookie': `fnprint_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
      });
    }
    if (pathname === '/api/ping') return json(res, 200, { ok: true, direct: true, version: VERSION });
  }

  if (pathname.startsWith('/api/')) {
    const auth = authenticate(req, url, isDirect);
    if (!auth) {
      return fail(res, 401, isDirect ? '需要令牌登录' : '未通过网关认证', { direct: isDirect });
    }
    return handleApi(req, res, url, auth);
  }

  if (pathname === '/healthz') return json(res, 200, { ok: true, version: VERSION });
  return serveStatic(req, res, url);
}

/* ------------------------------------------------------------------ */
/* 启动                                                               */
/* ------------------------------------------------------------------ */

function prepareSocket() {
  try {
    const st = fs.lstatSync(SOCKET_PATH);
    if (st.isSocket() || st.isFile()) fs.unlinkSync(SOCKET_PATH);
  } catch { /* 不存在 */ }
  fs.mkdirSync(path.dirname(SOCKET_PATH), { recursive: true });
}

async function main() {
  prepareSocket();
  const server = createServer(false);
  const gid = process.env.SOCKET_GID;
  const umask = process.umask(0o077);
  try {
    server.listen(SOCKET_PATH, () => {
      try {
        if (gid) fs.chownSync(SOCKET_PATH, -1, Number(gid));
        fs.chmodSync(SOCKET_PATH, gid ? 0o660 : 0o600);
      } catch (err) {
        log(`设置网关 socket 权限失败：${err.message}`);
        console.error(err);
        process.exit(1);
      }
      log(`服务已启动 socket=${SOCKET_PATH} version=${VERSION}`);
      console.log(`fnprint listening on ${SOCKET_PATH}`);
    });
  } finally {
    process.umask(umask);
  }
  server.on('error', (err) => {
    log(`socket 监听失败：${err.message}`);
    console.error(err);
    process.exit(1);
  });

  const cfg = store.getConfig();
  if (cfg.direct.enabled) {
    const r = await startDirect(cfg.direct.port, cfg.direct.allowLan !== false);
    if (!r.ok) log(r.error);
  }

  // 对齐上次运行遗留的在途作业，避免重启后永远显示“打印中”。
  reconcileJobs().catch(() => {});

  // 清理过期文件（默认 7 天），每小时一次。
  const prune = () => {
    try { store.pruneFiles(); } catch { /* 忽略 */ }
  };
  prune();
  const pruneTimer = setInterval(prune, 3600 * 1000);
  pruneTimer.unref?.();

  // 共享目录轮询：配置可能在运行期被界面改动，因此每一轮重新读取配置。
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    const cur = store.getConfig().inbox;
    if (!cur.enabled || !cur.dir) return;
    const every = Math.max(5, cur.pollSeconds || 10);
    if (tick % Math.max(1, Math.round(every / 5)) !== 0) return;
    scanInbox().catch(() => {});
  }, 5000);
  timer.unref?.();

  const shutdown = async (sig) => {
    log(`收到 ${sig}，正在退出`);
    await stopDirect().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// 直接运行时启动服务；被测试脚本 import 时不自动监听。
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    log(`启动失败：${err.stack || err.message}`);
    console.error(err);
    process.exit(1);
  });
}
