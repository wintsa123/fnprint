// CUPS 门面：把 IPP 细节收敛成应用可用的打印机/作业操作。
// 查询与打印走 IPP（精确控制属性），打印机增删改走 lpadmin（复用 CUPS 的
// 驱动解析与错误信息，必要时回退到 CUPS-Add-Modify-Printer）。

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ippRequest, first, all, OPERATION, PRINTER_STATE, JOB_STATE } from './ipp.mjs';

const execFileAsync = promisify(execFile);

const CUPS_SOCKET = '/run/cups/cups.sock';
export const PPD_DIR = path.join(process.env.FNPRINT_CUPS_ROOT || '/', 'etc', 'ppd');
const LPADMIN = '/usr/sbin/lpadmin';
const LPINFO = '/usr/sbin/lpinfo';
const LPOPTIONS = '/usr/bin/lpoptions';
const LPSTAT = '/usr/bin/lpstat';
const USB_BACKEND = '/usr/lib/cups/backend/usb';

export class CupsError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'CupsError';
    this.detail = detail;
  }
}

/**
 * 把 CUPS 的 IPP 状态码翻成用户能理解的说法。
 * 原来的实现直接把 `client-error-not-possible` 或 `CUPS HTTP 401` 抛给界面，
 * 用户看到只会以为是应用坏了——实际上多半是"作业已结束"这种正常情况。
 */
const IPP_HINTS = {
  0x0401: '请求参数不被打印机接受',
  0x0402: '没有操作权限（需要管理员）',
  0x0403: '身份校验未通过（缺少或错误的用户名）',
  0x0404: '当前状态下无法执行该操作（作业可能已结束或已完成）',
  0x0405: '该操作不受支持',
  0x0406: '作业或打印机不存在',
  0x0407: '作业已被取消或已结束',
  0x0408: '目标已存在',
  0x040a: '该作业已被系统处理，无法中断',
  0x0501: '打印机内部错误',
  0x0502: '打印机服务暂时不可用',
  0x0503: '打印机暂时不可用',
  0x0504: '打印机无响应',
};

function ippHint(code) {
  if (code === undefined || code === null) return '';
  const h = IPP_HINTS[code];
  return h ? `（${h}）` : '';
}

/**
 * printer-state-reasons 是 CUPS 给机器可读的原因码，直接抛给用户没人看得懂。
 * 更重要的是：卡纸、缺纸、门开这类原因会让设备自己停收作业，而 ipp 后端
 * 只会回 status 4，最终错误是"打印机配置不正确或打印机已不存在"，
 * 完全误导人。这里把原因码翻成能直接指导用户动作的说明。
 */
const REASON_TEXT = {
  'media-jam': '卡纸',
  'media-empty': '缺纸',
  'media-needed': '缺纸',
  'media-low': '纸张即将用完',
  'toner-empty': '碳粉耗尽',
  'toner-low': '碳粉不足',
  'ink-empty': '墨水耗尽',
  'ink-low': '墨水不足',
  'marker-supply-empty': '耗材耗尽',
  'marker-supply-low': '耗材不足',
  'cover-open': '盖板未关',
  'door-open': '门未关',
  'interlock-open': '安全联锁未闭合',
  'jam': '卡纸',
  'offline': '设备离线',
  'shutdown': '设备已关机',
  'paused': '已暂停',
  'moving-to-paused': '正在暂停',
  'stopping': '正在停止',
  'stopped-partly': '部分停止',
  'spool-area-full': '缓存区已满',
  'timed-out': '设备无响应',
  'cups-waiting-for-job-completed': '等待上一个作业完成',
  'cups-insecure-filter-warning': '过滤器存在安全隐患',
  'cups-missing-filter-warning': '缺少过滤器',
  'cups-filter-crashed': '过滤器崩溃',
  'cups-backend-error': '后端通信失败',
};

/** 这些原因码只是在复述 printer-state 本身，单独展示没有信息量。 */
const STATE_ECHO = ['已暂停', '正在暂停', '正在停止', '部分停止', '等待上一个作业完成'];

/** 把一组原因码翻译成中文短语（保留未识别的原始码）。 */
export function describeReasons(reasons = []) {
  const out = [];
  for (const r of reasons) {
    if (!r || r === 'none') continue;
    // `-error` / `-warning` / `-report` 后缀只表示严重程度，不影响含义
    const key = String(r).replace(/-(error|warning|report)$/, '');
    const text = REASON_TEXT[r] || REASON_TEXT[key];
    if (text && !out.includes(text)) out.push(text);
    else if (!text && !out.includes(r)) out.push(r);
  }
  return out;
}

/**
 * 判断这台打印机"现在能不能收作业"，并给出人能照做的建议。
 * 返回 { blocked, title, detail }。
 */
export function printerBlocker(printer) {
  if (!printer) return { blocked: true, title: '打印机不存在', detail: '请重新接入该打印机。' };
  const reasons = describeReasons(printer.stateReasons || []);
  const hardReasons = (printer.stateReasons || []).filter((r) => {
    const k = String(r).replace(/-(error|warning|report)$/, '');
    return ['media-jam', 'jam', 'media-empty', 'media-needed', 'toner-empty', 'ink-empty',
      'marker-supply-empty', 'cover-open', 'door-open', 'interlock-open', 'offline',
      'shutdown', 'stopped-partly'].includes(k);
  });

  if (!printer.accepting && printer.state === 'stopped') {
    const sayable = reasons.filter((t) => !STATE_ECHO.includes(t));
    return {
      blocked: true,
      title: sayable.length ? `打印机当前不可用：${sayable.join('、')}` : '打印机已暂停',
      detail: hardReasons.length
        ? '需要在打印机面板或机身上处理该故障（例如清除卡纸、装入纸张、关好盖板），处理后会自动恢复。'
        : '可在「打印机」页对它点「恢复」。',
    };
  }
  if (!printer.accepting) {
    return {
      blocked: true,
      title: '打印机当前不接受新作业',
      detail: reasons.length ? `原因：${reasons.join('、')}。` : '可在「打印机」页对它点「接受作业」。',
    };
  }
  if (printer.state === 'stopped') {
    // 'paused'/'stopping' 这些原因码只是在复述 state 本身，拼进标题会变成
    // 「打印机已暂停：卡纸、已暂停」这种自我重复。
    const sayable = reasons.filter((t) => !STATE_ECHO.includes(t));
    return {
      blocked: true,
      title: sayable.length ? `打印机已暂停：${sayable.join('、')}` : '打印机已暂停',
      detail: hardReasons.length
        ? '请先在打印机上排除该故障（清除卡纸、装入纸张、关好盖板等），再点「恢复」。'
        : '可在「打印机」页对它点「恢复」。',
    };
  }
  return { blocked: false, title: '', detail: '', reasons };
}


/** 选择与 cupsd 通信的方式：优先本机 Unix Socket。 */
export function connection() {
  if (process.env.CUPS_SERVER) return { socketPath: process.env.CUPS_SERVER };
  try {
    const st = fs.statSync(CUPS_SOCKET);
    if (st.isSocket()) return { socketPath: CUPS_SOCKET };
  } catch { /* 继续回退 */ }
  return { host: '127.0.0.1', port: 631 };
}

function ipp(opts) {
  return ippRequest({ ...connection(), ...opts });
}

async function run(cmd, args, { timeout = 30000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message, code: err.code };
  }
}

/**
 * CUPS 的 @OWNER 校验看的是请求里的 requesting-user-name 属性，不是连接凭据。
 * 受 @OWNER/@SYSTEM 限制的操作（Cancel-Job / Hold-Job / Release-Job /
 * Restart-Job …）如果缺这个属性，CUPS 直接回 client-error-not-authenticated，
 * 在 HTTP 层就是 401。
 *
 * 必须用真实执行用户（os.userInfo().username），不能用
 * process.env.TRIM_RUN_USERNAME：本应用里该变量记录的是启动脚本的执行者
 * （root 模式降权前是 root），而降权后的服务进程实际是 fnprint。
 * 用错会让作业被记到 root 名下，取消时 @OWNER 校验永远不通过。
 */
const RUN_USER = (() => {
  const override = String(process.env.FNPRINT_CUPS_USER || '').trim();
  if (override) return override;
  try {
    const u = os.userInfo().username;
    if (u) return u;
  } catch { /* 极端受限环境取不到 */ }
  return String(process.env.TRIM_USERNAME || '').trim() || 'fnprint';
})();

const OPERATION_ATTRS = (extra = [], { identify = false } = {}) => [
  ['attributes-charset', 'charset', 'utf-8'],
  ['attributes-natural-language', 'naturalLanguage', 'zh-cn'],
  ...(identify ? [['requesting-user-name', 'nameWithoutLanguage', RUN_USER]] : []),
  ...extra,
];

/* ------------------------------------------------------------------ */
/* 打印机                                                              */
/* ------------------------------------------------------------------ */

const PRINTER_ATTRS = [
  'printer-name', 'printer-uri-supported', 'printer-state', 'printer-state-message',
  'printer-state-reasons', 'printer-is-accepting-jobs', 'printer-is-shared', 'printer-info',
  'printer-location', 'printer-make-and-model', 'device-uri', 'printer-type',
  'media-supported', 'media-default', 'media-ready', 'media-source-supported',
  'sides-supported', 'sides-default', 'number-up-supported', 'copies-supported',
  'orientation-requested-supported', 'print-color-mode-supported', 'print-color-mode-default',
  'print-quality-supported', 'printer-resolution-supported', 'printer-resolution-default',
  'output-bin-supported', 'finishings-supported', 'media-type-supported', 'marker-levels',
  'document-format-supported', 'printer-commands', 'printer-more-info',
  'job-creation-attributes-supported', 'printer-uuid',
];

/** 列出所有打印机（含能力）。 */
export async function listPrinters() {
  const res = await ipp({
    operationId: OPERATION['CUPS-Get-Printers'],
    path: '/',
    groups: [
      { tag: 0x01, attrs: OPERATION_ATTRS([['requested-attributes', 'keyword', PRINTER_ATTRS, true]]) },
    ],
  });
  if (res.statusCode >= 0x0400) throw new CupsError(`读取打印机列表失败：${res.status}`, res.status);
  const printers = [];
  for (const g of res.groups) {
    if (g.tag !== 0x04) continue;
    const get = (n) => {
      const e = g.attrs.get(n);
      return e && e.values.length ? e.values[0] : undefined;
    };
    const getName = get('printer-name');
    if (!getName) continue;
    printers.push(normalizePrinter(g));
  }
  return printers;
}

/**
 * 判断这台打印机能否执行“打印机原生自检”。
 * 1) CUPS 标准命令：驱动声明 printer-commands 且支持 command 格式。
 * 2) Brother 打印机常见支持 PJL 的 TESTPRINT 命令，作为 raw 作业发送。
 * 返回 'cups-command' | 'pjl' | ''。
 */
export function nativeTestMethod(printer) {
  const caps = printer?.capabilities || {};
  const commands = (Array.isArray(caps.commands) ? caps.commands : [caps.commands])
    .filter(Boolean)
    .map((c) => String(c).toLowerCase());
  const formats = (Array.isArray(caps.documentFormats) ? caps.documentFormats : [caps.documentFormats])
    .filter(Boolean)
    .map((f) => String(f).toLowerCase());
  if (commands.includes('printselftestpage')
    && formats.includes('application/vnd.cups-command')) {
    return 'cups-command';
  }
  const scheme = String(printer?.deviceUri || '').split(':')[0].toLowerCase();
  // 队列名可以由用户随意起，不能作为设备身份；只认描述、型号和设备 URI。
  const identity = `${printer?.info || ''} ${printer?.model || ''} ${printer?.deviceUri || ''}`;
  if (/brother/i.test(identity)
    && formats.includes('application/vnd.cups-raw')
    && ['socket', 'usb', 'lpd'].includes(scheme)) {
    return 'pjl';
  }
  return '';
}

function normalizePrinter(group) {
  const get = (n) => {
    const e = group.attrs.get(n);
    return e && e.values.length ? e.values[0] : undefined;
  };
  const getAll = (n) => {
    const e = group.attrs.get(n);
    return e ? e.values : [];
  };
  const name = get('printer-name');
  const stateCode = get('printer-state');
  const info = get('printer-info') || '';
  const model = get('printer-make-and-model') || '';
  const deviceUri = get('device-uri') || '';
  const capabilities = {
    media: getAll('media-supported'),
    mediaDefault: get('media-default'),
    mediaReady: getAll('media-ready'),
    mediaSource: getAll('media-source-supported'),
    mediaType: getAll('media-type-supported'),
    sides: getAll('sides-supported'),
    sidesDefault: get('sides-default'),
    numberUp: getAll('number-up-supported'),
    copies: get('copies-supported'),
    orientation: getAll('orientation-requested-supported'),
    colorMode: getAll('print-color-mode-supported'),
    quality: getAll('print-quality-supported'),
    resolution: getAll('printer-resolution-supported'),
    outputBin: getAll('output-bin-supported'),
    finishings: getAll('finishings-supported'),
    documentFormats: getAll('document-format-supported'),
    commands: getAll('printer-commands').map(String),
    markerLevels: getAll('marker-levels'),
  };
  const nativeMethod = nativeTestMethod({ name, info, model, deviceUri, capabilities });
  return {
    name,
    uri: get('printer-uri-supported') || `ipp://localhost:631/printers/${encodeURIComponent(name)}`,
    state: PRINTER_STATE[stateCode] || 'unknown',
    stateMessage: get('printer-state-message') || '',
    stateReasons: getAll('printer-state-reasons'),
    // 中文原因，前端直接显示，避免只看到 media-jam 这种代码。
    // 过滤掉"已暂停"这类复述 —— 界面左侧的状态徽章已经在说这件事了。
    reasonText: describeReasons(getAll('printer-state-reasons'))
      .filter((t) => !STATE_ECHO.includes(t)),
    accepting: get('printer-is-accepting-jobs') === true,
    shared: get('printer-is-shared') === true,
    info,
    location: get('printer-location') || '',
    model,
    deviceUri,
    uuid: get('printer-uuid') || '',
    nativeTest: { supported: Boolean(nativeMethod), method: nativeMethod },
    capabilities,
  };
}

/** 读取单台打印机属性，不存在时返回 null。 */
export async function getPrinter(name) {
  const res = await ipp({
    operationId: OPERATION['Get-Printer-Attributes'],
    path: `/printers/${encodeURIComponent(name)}`,
    groups: [
      {
        tag: 0x01,
        attrs: OPERATION_ATTRS([
          ['printer-uri', 'uri', `ipp://localhost:631/printers/${encodeURIComponent(name)}`],
          ['requested-attributes', 'keyword', PRINTER_ATTRS, true],
        ]),
      },
    ],
  });
  if (res.statusCode === 0x0406) return null;
  if (res.statusCode >= 0x0400) throw new CupsError(`读取打印机 ${name} 失败：${res.status}`, res.status);
  const g = res.groups.find((x) => x.tag === 0x04);
  return g ? normalizePrinter(g) : null;
}

/** 通过 lpoptions 读取 PPD 层面可选项（本地驱动），失败则返回空。 */
export async function ppdOptions(name) {
  const r = await run(LPOPTIONS, ['-p', name, '-l']);
  if (!r.ok) return [];
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const [keyPart, valuePart] = [m[1].trim(), m[2].trim()];
    if (!keyPart) continue;
    let key = keyPart;
    let label = keyPart;
    const slash = keyPart.indexOf('/');
    if (slash > 0) {
      key = keyPart.slice(0, slash);
      label = keyPart.slice(slash + 1);
    }
    const values = valuePart.split(/\s+/).filter(Boolean).map((v) => {
      const def = v.startsWith('*');
      return { value: def ? v.slice(1) : v, label: def ? v.slice(1) : v, default: def };
    });
    if (!values.length) continue;
    out.push({ key, label, values, multiple: false });
  }
  return out;
}

/**
 * CUPS 的 printer-state-reasons 是粘性的：一次卡纸之后，即使打印机已经恢复、
 * 测试页也打出来了，`media-jam-warning` 仍可能挂在队列上，直到有作业成功跑完
 * 才清除。这时候界面一直显示"卡纸"，用户会以为打印机坏了。
 *
 * 所以只要设备本身能问出状态、并且它说自己是好的，就以设备为准，
 * 把队列里的历史告警压掉。
 */
export function preferDeviceTruth(printer, device) {
  if (!printer || !device || device.blocked) return printer;
  const stale = (printer.stateReasons || []).filter((r) => {
    const k = String(r).replace(/-(error|warning|report)$/, '');
    return ['media-jam', 'jam', 'media-empty', 'media-needed', 'toner-empty', 'ink-empty',
      'marker-supply-empty', 'cover-open', 'door-open', 'interlock-open', 'offline',
      'shutdown', 'stopped-partly', 'timed-out'].includes(k);
  });
  if (!stale.length) return printer;
  return {
    ...printer,
    stateReasons: (printer.stateReasons || []).filter((r) => !stale.includes(r)),
    reasonText: (printer.reasonText || []).filter((t) => !describeReasons(stale).includes(t)),
    staleReasons: stale,
  };
}

/**
 * 队列被后端失败停用后，如果设备其实已经恢复了，就自动把它恢复回来。
 *
 * CUPS 在 backend 返回 status 4 时会把队列 disable 并写一句
 * "Rendering completed"（这句本身有误导性，它是 backend 的收尾消息）。
 * 用户清完卡纸、打印机面板显示就绪之后，队列仍然是 disabled，
 * 下次打印直接失败——需要有人点"恢复"。这件事可以自动做，但必须确认
 * 设备真的好了，否则会把故障队列反复拉起。
 */
export async function autoRecover(printer) {
  if (!printer || printer.state !== 'stopped') return { recovered: false };
  const dev = await deviceStatus(printer.deviceUri).catch(() => null);
  if (!dev || dev.blocked) return { recovered: false, device: dev };
  try {
    await run('/usr/sbin/cupsenable', [printer.name]);
    await run('/usr/sbin/cupsaccept', [printer.name]);
  } catch {
    return { recovered: false, device: dev };
  }
  return { recovered: true, device: dev };
}

/** 新增或修改打印机：按候选驱动依次尝试，失败自动降级。 */
export async function upsertPrinter({ name, deviceUri, model, localPpd, info, location, shared = true, options = {} }) {
  // 先把失效的设备地址换掉，否则加进去也打不出来（详见 resolveDeviceUri 注释）。
  // 校验失败不阻塞添加——用户可能就是离线接一台以后再用的打印机。
  const resolved = await resolveDeviceUri(deviceUri).catch(() => ({ uri: deviceUri, changed: false }));
  if (resolved.changed) {
    deviceUri = resolved.uri;
  }
  const uriNote = resolved.changed ? `（${resolved.reason}）` : '';

  // localPpd：驱动库编译出的 PPD 绝对路径（由 drivers.mjs 解析）。
  // 走 `lpadmin -P` 直接用，不需要把 PPD 复制进 /usr/share/cups/model（那要 root）。
  if (localPpd) {
    if (!fs.existsSync(localPpd)) {
      throw new CupsError(`驱动 PPD 不存在：${localPpd}`, []);
    }
    const r = await addPrinter({ name, deviceUri, ppdPath: localPpd, info, location, shared, options });
    if (r.ok) return { name, model: path.basename(localPpd), deviceUri, note: `驱动库 PPD${uriNote}` };
    throw new CupsError(`添加打印机失败：${r.stderr}`, [r.stderr]);
  }

  // 队列已存在且没有给新驱动时，保留原样，避免「重新添加」把可用队列打坏。
  if (localPpd === undefined && (model === undefined || model === null || model === '')) {
    const existing = await getPrinter(name);
    if (existing) return { name, model: existing.model || '', note: '已存在，未改动' };
  }

  const wanted = (model || 'auto').trim();
  const candidates = wanted === 'auto'
    ? await autoModelCandidates(deviceUri)
    : [{ model: wanted, note: '' }, ...fallbackModels().filter((x) => x.model !== wanted)];

  const errors = [];
  for (const cand of candidates) {
    const r = await addPrinter({ name, deviceUri, model: cand.model, info, location, shared, options });
    if (r.ok) {
      const label = cand.model || 'raw';
      return { name, model: label, deviceUri, note: `${cand.note || ''}${uriNote}` };
    }
    errors.push(`${cand.model || 'raw'}: ${r.stderr}`);
  }
  throw new CupsError(`添加打印机失败：${errors.join(' / ')}`, errors);
}

/** 执行一次 lpadmin 添加/修改。 */
async function addPrinter({ name, deviceUri, model, ppdPath, info, location, shared, options }) {
  const args = ['-p', name, '-v', deviceUri];
  // ppdPath 优先：驱动库里编译好的 PPD 用绝对路径交给 lpadmin，
  // 免去把 PPD 复制进 /usr/share/cups/model（那需要 root）。
  if (ppdPath) args.push('-P', ppdPath);
  else args.push('-m', model || 'raw');
  if (info) args.push('-D', info);
  if (location) args.push('-L', location);
  args.push('-o', `printer-is-shared=${shared ? 'true' : 'false'}`);
  for (const [k, v] of Object.entries(options || {})) {
    if (k.startsWith('__') || v === undefined || v === null || v === '') continue;
    args.push('-o', `${k}=${v}`);
  }
  args.push('-E');
  const r = await run(LPADMIN, args);
  const stderr = (r.stderr || '').split('\n').filter((l) => l && !/deprecated/i.test(l)).join(' ').trim();
  if (!r.ok) return { ok: false, stderr };

  // lpadmin 对 PPD 生成失败仍返回 0（CUPS 只把错误写进 error_log），
  // 因此必须确认 PPD 真的落地，否则队列会变成没有纸型能力的 Local Raw Printer。
  if (ppdPath || (model && model !== 'raw')) {
    const ppd = path.join(PPD_DIR, `${name}.ppd`);
    let size = 0;
    try { size = fs.statSync(ppd).size; } catch { size = 0; }
    if (size < 200) {
      return { ok: false, stderr: stderr || `驱动 ${model || ppdPath} 未能生成 PPD（设备可能不提供 IPP 属性）` };
    }
  }
  return { ok: true, stderr };
}

/** 通用降级链。 */
function fallbackModels() {
  return [
    { model: 'drv:///sample.drv/generpcl.ppd', note: 'PCL 兼容驱动（回退）' },
    { model: 'drv:///sample.drv/generic.ppd', note: 'PostScript 兼容驱动（回退）' },
    { model: 'drv:///cupsfilters.drv/pwgrast.ppd', note: 'PWG Raster 驱动（回退）' },
    { model: '', note: 'raw 队列（回退）' },
  ];
}

/** 从 1284 device-id 里取出厂商、型号与指令集。 */
export function parseLpinfoUsb(text) {
  const devices = [];
  let cur = null;
  const flush = () => {
    if (!cur || !cur.uri) return;
    const id = cur.deviceId || '';
    const fields = {};
    for (const part of id.split(';')) {
      const sep = part.indexOf(':');
      if (sep <= 0) continue;
      const key = part.slice(0, sep).trim().toUpperCase();
      const value = part.slice(sep + 1).trim();
      if (key && value) fields[key] = value;
    }
    const fromUri = parseUsbUriParts(cur.uri);
    const mfg = fields.MFG || fields.MANUFACTURER || fields.MANUFACTURE || fromUri.vendor || '';
    const mdl = fields.MDL || fields.MODEL || fromUri.model || '';
    let makeModel = cur.makeModel || '';
    if (!makeModel || /^unknown/i.test(makeModel)) makeModel = [mfg, mdl].filter(Boolean).join(' ').trim();
    const commands = (fields.CMD || fields.COMMANDS || fields.PDL || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && !/^PJL$/i.test(s));
    const device = {
      source: 'usb',
      service: 'usb',
      title: makeModel || cur.info || `${mfg} ${mdl}`.trim() || cur.uri,
      makeModel,
      pdl: commands.join(','),
      deviceId: id,
      serial: fromUri.serial,
      info: cur.info || '',
      uri: cur.uri,
    };
    if (!devices.some((d) => sameUsbUri(d.uri, device.uri))) devices.push(device);
  };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    const head = line.match(/^\s*Device:\s+uri\s*=\s*(.+?)\s*$/);
    if (head) {
      flush();
      // lpinfo 即使加了 --include-schemes usb，也会把 beh/http/socket 等
      // network 后端作为 Device 打出来；它们不是 USB 设备，直接跳过。
      cur = /^usb:/i.test(head[1])
        ? { uri: head[1], makeModel: '', info: '', deviceId: '' }
        : null;
      continue;
    }
    if (!cur) continue;
    const field = line.match(/^\s+(class|info|make-and-model|device-id|location)\s*=\s*(.*?)\s*$/);
    if (field) {
      if (field[1] === 'make-and-model') cur.makeModel = field[2];
      else if (field[1] === 'info') cur.info = field[2];
      else if (field[1] === 'device-id') cur.deviceId = field[2];
    }
  }
  flush();
  return devices;
}

/** lpinfo -l -v --include-schemes usb：只枚举 USB 打印机。 */
async function listUsbDevices() {
  const r = await run(LPINFO, ['-l', '-v', '--include-schemes', 'usb'], { timeout: 8000 });
  if (!r.ok) return { devices: [], error: (r.stderr || '').trim() || 'USB 枚举失败' };
  return { devices: parseLpinfoUsb(r.stdout), error: '' };
}

/** 当前容器是否具备访问 USB 打印机的结构条件。 */
export function usbSupport() {
  const reasons = [];
  try {
    fs.accessSync('/dev/bus/usb', fs.constants.R_OK);
  } catch {
    reasons.push('容器未映射 /dev/bus/usb');
  }
  try {
    fs.accessSync(USB_BACKEND, fs.constants.X_OK);
  } catch {
    reasons.push('CUPS USB 后端不可执行');
  }
  return { available: reasons.length === 0, reason: reasons.join('；') };
}

/** 列出当前通过 USB 连接的打印机。 */
export async function usbPrinters() {
  return (await listUsbDevices()).devices;
}

function splitUsbUri(uri) {
  const withoutScheme = String(uri || '').replace(/^usb:\/\//i, '');
  const q = withoutScheme.indexOf('?');
  const pathPart = q >= 0 ? withoutScheme.slice(0, q) : withoutScheme;
  const query = q >= 0 ? withoutScheme.slice(q + 1) : '';
  const slash = pathPart.indexOf('/');
  return {
    vendor: slash >= 0 ? pathPart.slice(0, slash) : pathPart,
    model: slash >= 0 ? pathPart.slice(slash + 1) : '',
    query,
  };
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function parseUsbUriParts(uri) {
  const parts = splitUsbUri(uri);
  let serial = '';
  try {
    serial = new URLSearchParams(parts.query).get('serial') || '';
  } catch { /* 保留空序列号 */ }
  return {
    vendor: safeDecode(parts.vendor.replace(/\+/g, ' ')),
    model: safeDecode(parts.model.replace(/\+/g, ' ')),
    serial: safeDecode(serial),
  };
}

/** CUPS 可能给同一个 USB 地址补上 interface 参数，比较时忽略它。 */
function canonicalUsbUri(uri) {
  let s = String(uri || '').trim();
  try { s = decodeURIComponent(s); } catch { /* 保持原样 */ }
  s = s.replace(/([?&])interface=\d+&?/gi, '$1')
    .replace(/\?&/g, '?')
    .replace(/[?&]+$/g, '');
  return s.toLowerCase();
}

function sameUsbUri(a, b) {
  if (!a || !b) return false;
  if (canonicalUsbUri(a) === canonicalUsbUri(b)) return true;
  // 极少数固件会用不同符号拼型号，以 serial 为准给一次容错机会。
  const pa = parseUsbUriParts(a);
  const pb = parseUsbUriParts(b);
  return !!pa.serial && pa.serial === pb.serial;
}

/** 型号名归一化：去掉厂商、series、驱动后缀和标点，便于跨 PPD 比较。 */
const USB_VENDOR_WORDS = [
  'hewlettpackard', 'konica', 'minolta', 'kyocera', 'samsung', 'lenovo',
  'brother', 'epson', 'canon', 'xerox', 'lexmark', 'ricoh', 'toshiba',
  'sharp', 'pantum', 'dell', 'oki', 'hp',
];

function normalizeUsbModelName(value) {
  let s = String(value || '').toLowerCase();
  s = s.split(/[,(]/)[0];
  s = s.replace(/\s+-\s+.*$/, '');
  s = s.replace(/\s+(using|foomatic|cups\+|hpcups|brlaser|escpr|foo2zjs|requires)\b.*$/, '');
  s = s.replace(/\b(series|professional|pro)\b/g, '');
  s = s.replace(/[^a-z0-9]/g, '');
  for (const v of USB_VENDOR_WORDS) {
    if (s.startsWith(v) && s.length > v.length + 2) {
      s = s.slice(v.length);
      break;
    }
  }
  return s;
}

function usbDriverBonus(label, model) {
  if (/foo2zjs/i.test(label)) return 35;
  if (/brlaser/i.test(label)) return 30;
  if (/escpr/i.test(label)) return 25;
  if (/splix/i.test(label)) return 22;
  if (/cjet|oki/i.test(label)) return 18;
  if (/gutenprint/i.test(label)) return 12;
  if (/hpcups/i.test(label)) return 8;
  return 15;
}

/** 从已安装的 PPD 里挑出型号真正匹配的那一个。 */
export function pickUsbPpdModels(probe, models) {
  const names = [probe.makeModel, probe.title].map(normalizeUsbModelName).filter(Boolean);
  if (!names.length) return [];
  const generic = /sample\.drv|generic|universal|everywhere|pwgrast|\braw\b|lsb\/usr/i;
  const scored = [];
  for (const m of models) {
    const label = String(m.label || '').toLowerCase();
    if (generic.test(m.model) || generic.test(label)) continue;
    // hpcups 的这些 PPD 需要额外闭源插件，容器里没有装，自动选择时跳过。
    if (/requires proprietary plugin/i.test(label)) continue;
    const ln = normalizeUsbModelName(label);
    if (!ln) continue;
    let match = 0;
    for (const dn of names) {
      if (!dn) continue;
      if (ln === dn) match = Math.max(match, 100);
      else if (dn.length >= 5 && ln.startsWith(dn)) match = Math.max(match, 85);
      else if (ln.length >= 5 && dn.startsWith(ln)) match = Math.max(match, 75);
      else if (dn.length >= 6 && ln.includes(dn)) match = Math.max(match, 65);
    }
    if (!match) continue;
    scored.push({
      model: m.model,
      label: m.label,
      score: match + usbDriverBonus(label, m.model) + Math.min(ln.length, 20) / 100,
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map(({ model, label, score }) => ({ model, label, score }));
}

/** 依据设备探测结果排列候选驱动。 */
async function autoModelCandidates(deviceUri) {
  const probe = await probeDevice(deviceUri);
  const pdl = (probe.pdl || '').toLowerCase();
  const formats = (probe.formats || []).join(' ').toLowerCase();
  const model = (probe.makeModel || '').toLowerCase();
  const isIpp = /^(ipp|ipps):/i.test(deviceUri);
  const isUsb = /^usb:/i.test(deviceUri);
  const out = [];

  // USB 打印机没有 IPP Everywhere 可以依赖，先按 1284 设备 ID / 型号
  // 匹配已安装的具体 PPD（尤其 brlaser/escp/foo2zjs/splix），再退回通用链。
  if (isUsb) {
    const models = await driverList().catch(() => []);
    for (const hit of pickUsbPpdModels(probe, models)) {
      out.push({ model: hit.model, note: `型号匹配驱动（${hit.label}）` });
    }
  }

  // IPP 设备先试 IPP Everywhere：能拿到属性时纸型/双面选项最完整。
  if (isIpp) out.push({ model: 'everywhere', note: 'IPP Everywhere 自动驱动' });

  if (pdl.includes('pcl') || /image\/pcl|pcl/.test(formats) || /pcl|laserjet|hl-|brother/.test(model)) {
    out.push({ model: 'drv:///sample.drv/generpcl.ppd', note: 'PCL 兼容驱动' });
  }
  if (pdl.includes('postscript') || /postscript/.test(formats) || /postscript/.test(model)) {
    out.push({ model: 'drv:///sample.drv/generic.ppd', note: 'PostScript 兼容驱动' });
  }
  if (/image\/pwg-raster|image\/urf/.test(formats)) {
    out.push({ model: 'drv:///cupsfilters.drv/pwgrast.ppd', note: 'PWG Raster 驱动' });
  }

  for (const f of fallbackModels()) {
    if (!out.some((x) => x.model === f.model)) out.push(f);
  }
  return out;
}

/** 探测设备：IPP 走 IPP 属性查询，socket/lpd 走 DNS-SD 记录匹配。 */
async function probeDevice(deviceUri) {
  const info = { pdl: '', makeModel: '', rp: '', host: '', formats: [], media: [], reachable: false };
  if (!deviceUri) return info;

  if (/^(ipp|ipps|http|https):/i.test(deviceUri)) {
    try {
      const u = new URL(deviceUri);
      const port = Number(u.port) || (u.protocol === 'ipps:' ? 443 : 631);
      const res = await ippRequest({
        host: u.hostname,
        port,
        path: u.pathname || '/',
        operationId: OPERATION['Get-Printer-Attributes'],
        groups: [{
          tag: 0x01,
          attrs: [
            ['attributes-charset', 'charset', 'utf-8'],
            ['attributes-natural-language', 'naturalLanguage', 'en'],
            ['printer-uri', 'uri', deviceUri],
            ['requested-attributes', 'keyword', [
              'printer-make-and-model', 'document-format-supported',
              'media-supported', 'printer-resolution-supported',
            ], true],
          ],
        }],
        timeout: 8000,
      });
      info.reachable = true;
      info.makeModel = (first(res, 'printer-make-and-model') || '').toString();
      info.formats = all(res, 'document-format-supported').map(String);
      info.media = all(res, 'media-supported').map(String);
      return info;
    } catch {
      return info;
    }
  }

  // USB：lpinfo 的 1284 设备 ID 提供厂商、型号和指令集。
  if (/^usb:/i.test(deviceUri)) {
    try {
      const found = (await listUsbDevices()).devices
        .find((d) => sameUsbUri(d.uri, deviceUri) || sameUsbUri(d.uri, canonicalUsbUri(deviceUri)));
      if (found) {
        info.pdl = found.pdl || '';
        info.makeModel = found.makeModel || found.title || '';
        info.reachable = true;
      }
      if (!info.makeModel) {
        const parts = parseUsbUriParts(deviceUri);
        info.makeModel = [parts.vendor, parts.model].filter(Boolean).join(' ').trim();
      }
    } catch { /* 探测失败时仍允许使用通用驱动 */ }
    return info;
  }


  // socket / lpd：用 DNS-SD 记录匹配地址，拿到 PDL 与型号。
  const m = deviceUri.match(/^(socket|lpd):\/\/([^/:]+)(?::(\d+))?/i);
  if (m) {
    const host = m[2];
    const found = (await avahiPrinters().catch(() => []))
      .find((p) => p.address === host || p.host === host || (p.host || '').startsWith(host));
    if (found) {
      info.pdl = found.pdl || '';
      info.makeModel = found.makeModel || '';
      info.reachable = true;
    }
    return info;
  }
  return info;
}

/**
 * 直接向设备本身查状态，绕过 CUPS 队列。
 *
 * 为什么需要：`cupsenable` 只能清掉 CUPS 自己打的"停用"标记；如果打印机
 * 硬件还在卡纸/缺纸，ipp 后端照样返回 status 4，CUPS 把队列重新停用并报
 * "打印机配置不正确或打印机已不存在"——用户会去怀疑 IP、驱动、CUPS 配置，
 * 而真正要做的只是到机器前抽一张纸。
 *
 * 支持 ipp/ipps/http(s) 设备。socket/lpd 没有状态查询能力，返回 null。
 */
export async function deviceStatus(deviceUri) {
  for (const target of statusTargets(deviceUri)) {
    const st = await queryDevice(target);
    if (st) return st;
  }
  return null;
}

/**
 * 从 CUPS 里的 device-uri 推导出"能用 IPP 问状态"的地址列表。
 *
 * socket://、lpd:// 没有状态查询能力，但很多网络打印机的 9100 和 631 是同一个
 * 设备：CUPS 为了可靠性用 socket://ip:9100 出图，我们仍然可以走 631 问状态。
 * 不这么做的话，队列一旦改成 socket://（这是修复"IPP 路径失效"的正确做法），
 * 设备故障就再也看不到了。
 */
function statusTargets(deviceUri) {
  if (!deviceUri) return [];
  const m = /^(socket|lpd):\/\/([^/:]+)(?::(\d+))?/i.exec(deviceUri);
  if (m) {
    return [
      `ipp://${m[2]}/ipp/port1`,
      `ipp://${m[2]}/`,
    ];
  }
  if (!/^(ipp|ipps|http|https):/i.test(deviceUri)) return [];
  let u;
  try { u = new URL(deviceUri); } catch { return [] }
  // 设备上的 printer-uri 与 CUPS 里的 device-uri 不一定一致（Brother 会同时
  // 暴露 /duerqxesz5090、/ipp/duerqxesz5090、/ipp/port1 等多个入口），
  // 而且**这些入口会失效**：实测 /duerqxesz5090 曾返回
  // server-error-internal-error（HTTP/1.0），而 /ipp/port1 正常。
  // 所以按可靠度排序，逐个试。
  const list = [
    `${u.protocol}//${u.host}/ipp/port1`,
    `${u.protocol}//${u.host}/`,
  ];
  if (u.pathname && u.pathname !== '/' && !/^\/ipp\/port1$/.test(u.pathname)) {
    list.push(deviceUri);
  }
  return [...new Set(list)];
}

/**
 * 验证一个 device-uri 是否真的能用来打印；不能则换成可用的等价地址。
 *
 * 为什么需要：打印机固件升级、恢复出厂、换网络之后，设备上原本的 IPP 入口
 * 会失效——实测 Brother HL-2250DN 的 /duerqxesz5090 后来返回
 * `server-error-internal-error`（HTTP/1.0 malformed），但 /ipp/port1 与根路径
 * 都正常，9100 也照旧能收 PCL。CUPS 里留着旧地址，打印时 ipp 后端返回
 * status 4，CUPS 只报一句"打印机配置不正确或打印机已不存在"，用户根本猜不到
 * 是这个原因，而且重装、重加打印机还会再踩一次。
 *
 * 这里在**添加/更新打印机时**就检查：IPP 地址问不到 printer-state 就不再信任
 * 它，按可靠性顺序找替代（socket:9100 最稳，因为它不做协议协商）。
 */
export async function resolveDeviceUri(deviceUri) {
  if (!deviceUri) return { uri: deviceUri, changed: false };
  if (!/^(ipp|ipps|http|https):/i.test(deviceUri)) return { uri: deviceUri, changed: false };

  // 原地址能用就直接用，不要平白改配置。
  if (await queryDevice(deviceUri)) return { uri: deviceUri, changed: false };

  // 原地址问不动了：说明这个 IPP 入口已失效。按顺序试替代方案。
  let host = '';
  const m = /^(?:ipp|ipps|http|https|socket|lpd):\/\/([^/:]+)/i.exec(deviceUri);
  if (m) host = m[1];

  const alts = [];
  if (host) {
    alts.push(`socket://${host}:9100`);
    alts.push(`ipp://${host}/ipp/port1`);
    alts.push(`ipp://${host}/`);
  }

  for (const alt of alts) {
    if (alt === deviceUri) continue;
    if (/^(ipp|ipps|http|https):/i.test(alt)) {
      if (await queryDevice(alt)) return { uri: alt, changed: true, reason: '原 IPP 入口无响应，已改用可用入口' };
    } else if (host) {
      // socket:// 没有协议可问，只能确认端口开着
      const open = await new Promise((resolve) => {
        const sock = net.connect({ host, port: 9100 }, () => { sock.destroy(); resolve(true); });
        sock.setTimeout(2500, () => { sock.destroy(); resolve(false); });
        sock.on('error', () => resolve(false));
      });
      if (open) return { uri: alt, changed: true, reason: '原 IPP 入口无响应，已改用 9100 端口直连' };
    }
  }
  return { uri: deviceUri, changed: false, reason: '所有入口都无响应' };
}

/** 向单个地址发 Get-Printer-Attributes；拿不到有用信息就返回 null。 */
async function queryDevice(uri) {
  let u;
  try { u = new URL(uri); } catch { return null; }
  const port = Number(u.port) || (u.protocol === 'ipps:' ? 443 : 631);

  let res;
  try {
    res = await ippRequest({
        host: u.hostname,
        port,
        path: new URL(uri).pathname || '/',
        operationId: OPERATION['Get-Printer-Attributes'],
        groups: [{
          tag: 0x01,
          attrs: [
            ['attributes-charset', 'charset', 'utf-8'],
            ['attributes-natural-language', 'naturalLanguage', 'en'],
            ['printer-uri', 'uri', uri],
            ['requested-attributes', 'keyword', [
              'printer-state', 'printer-state-reasons', 'printer-state-message',
              'printer-is-accepting-jobs', 'printer-make-and-model',
            ], true],
          ],
        }],
      timeout: 5000,
    });
  } catch {
    return null;
  }
  // 设备没给出 printer-state 就说明这个入口不是真的 IPP 服务（Brother 有些
  // 路径会回 successful-ok 但只有 charset/language 两个属性）。
  if (!res || res.statusCode >= 0x0400) return null;
  if (first(res, 'printer-state') === undefined) return null;

  const stateCode = first(res, 'printer-state');
  const reasons = all(res, 'printer-state-reasons').map(String);
  const accepting = first(res, 'printer-is-accepting-jobs');
  const sayable = describeReasons(reasons).filter((t) => !STATE_ECHO.includes(t));
  return {
    uri,
    state: PRINTER_STATE[stateCode] || 'unknown',
    reasons,
    reasonText: sayable,
    message: String(first(res, 'printer-state-message') || ''),
    accepting: accepting === true,
    makeModel: String(first(res, 'printer-make-and-model') || ''),
    // 硬件自报不可接单，或者报了明确的故障原因 → 现在打不了
    blocked: accepting === false || sayable.length > 0,
  };
}


/** 删除打印机。 */
export async function deletePrinter(name) {
  const r = await run(LPADMIN, ['-x', name]);
  if (!r.ok) throw new CupsError(`删除打印机失败：${(r.stderr || '').trim()}`, r.stderr);
  return true;
}

/** 设置默认打印机。 */
export async function setDefaultPrinter(name) {
  const r = await run(LPADMIN, ['-d', name]);
  if (!r.ok) throw new CupsError(`设置默认打印机失败：${(r.stderr || '').trim()}`, r.stderr);
  return true;
}

/** 暂停/恢复/接受/拒绝作业。 */
export async function controlPrinter(name, action) {
  // lpadmin 的 -o printer-state=... 并不会改状态：CUPS 的状态由 cupsenable /
  // cupsdisable / cupsaccept / cupsreject 这四个命令控制。
  const CUPSENABLE = '/usr/sbin/cupsenable';
  const CUPSDISABLE = '/usr/sbin/cupsdisable';
  const CUPSACCEPT = '/usr/sbin/cupsaccept';
  const CUPSREJECT = '/usr/sbin/cupsreject';

  let cmd;
  let args;
  switch (action) {
    case 'pause':
    case 'stop':
    case 'disable':
      cmd = CUPSDISABLE;
      args = ['-r', 'Paused by fnPrint', name];
      break;
    case 'resume':
    case 'start':
    case 'enable':
      cmd = CUPSENABLE;
      args = [name];
      break;
    case 'accept':
      cmd = CUPSACCEPT;
      args = [name];
      break;
    case 'reject':
      cmd = CUPSREJECT;
      args = [name];
      break;
    default:
      throw new CupsError(`未知的打印机操作：${action}`);
  }
  const r = await run(cmd, args, { timeout: 20000 });
  if (!r.ok) throw new CupsError(`打印机操作失败：${(r.stderr || '').trim()}`, r.stderr);
  return true;
}

/* ------------------------------------------------------------------ */
/* 设备发现                                                            */
/* ------------------------------------------------------------------ */

/** 解析 avahi-browse 的 -rtp 输出，得到局域网打印机列表。 */
export async function avahiPrinters() {
  // avahi-browse 一次只接受一个服务类型（多参数会报 Too many arguments），逐个查询后合并。
  // 注意：-t 输出里的 service 字段是本地化的服务描述（如 Internet Printer），并非 _ipp._tcp，
  // 因此这里按查询的类型回填真实 service 名。
  const TYPES = ['_ipp._tcp', '_ipps._tcp', '_pdl-datastream._tcp', '_printer._tcp'];
  const results = await Promise.all(TYPES.map((t) => run('/usr/bin/avahi-browse', ['-rtp', t], { timeout: 3500 })
    .catch(() => ({ stdout: '' }))
    .then((r) => ({ type: t, stdout: r.stdout || '' }))));
  const seen = new Map();
  for (const { type, stdout } of results) {
    for (const line of stdout.split('\n')) {
      if (!line.startsWith('=')) continue;
      const parts = parseAvahiLine(line);
      if (!parts) continue;
      const key = `${parts.host}:${parts.port}:${parts.rp}`;
      const prev = seen.get(key);
      const entry = {
        source: 'dnssd',
        service: type,
        title: unescapeDnssd(parts.name),
        host: parts.host,
        address: parts.address,
        port: parts.port,
        rp: parts.rp,
        pdl: parts.txt.pdl || '',
        makeModel: parts.txt.ty || parts.txt.product || '',
        uuid: parts.txt.uuid || '',
        color: parts.txt.Color === 'T',
        duplex: parts.txt.Duplex === 'T',
        note: parts.txt.note || '',
      };
      // 同一设备会以多种服务类型出现：优先保留 IPP，其次 IPPS，再次 PDL，最后 LPD。
      const rank = (s) => ({ '_ipp._tcp': 0, '_ipps._tcp': 1, '_pdl-datastream._tcp': 2 }[s] ?? 3);
      if (!prev || rank(entry.service) < rank(prev.service)) seen.set(key, entry);
    }
  }
  return [...seen.values()];
}

function parseAvahiLine(line) {
  // 去掉前导 "=;" 后字段为：iface;proto;name;service;domain;host;address;port;"txt"
  const fields = splitSemicolon(line.slice(2));
  if (fields.length < 9) return null;
  const [iface, proto, name, service, domain, host, address, port, txt] = fields;
  const txtMap = {};
  const txtRaw = txt || '';
  for (const m of txtRaw.matchAll(/"([^"]+)"/g)) {
    const kv = m[1];
    const eq = kv.indexOf('=');
    if (eq > 0) txtMap[kv.slice(0, eq)] = kv.slice(eq + 1);
    else txtMap[kv] = '';
  }
  return { iface, proto, name, service, domain, host, address, port: Number(port), rp: txtMap.rp || '', txt: txtMap };
}

function splitSemicolon(s) {
  const out = [];
  let cur = '';
  let inQuote = false;
  for (const ch of s) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === ';' && !inQuote) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function unescapeDnssd(s) {
  return String(s || '').replace(/\\(\d{3})/g, (_, d) => String.fromCharCode(parseInt(d, 10)));
}

/** lpinfo -v 的设备 URI 列表。 */
export async function lpinfoDevices() {
  const r = await run(LPINFO, ['-v']);
  const out = [];
  for (const line of (r.stdout || '').split('\n')) {
    const m = line.match(/^network\s+(\S+)$/);
    if (!m) continue;
    const uri = m[1];
    if (/^(dnssd|ipp|ipps|socket|lpd|http|https|smb):/.test(uri)) out.push({ source: 'lpinfo', uri });
  }
  return out;
}

/** 驱动（PPD）列表，供手工选择。 */
export async function driverList() {
  const r = await run(LPINFO, ['-m']);
  const out = [];
  for (const line of (r.stdout || '').split('\n')) {
    const m = line.match(/^(\S+)\s+(.+)$/);
    if (!m) continue;
    out.push({ model: m[1], label: m[2] });
  }
  return out;
}

/** 合并发现结果，生成可供 UI 选择的候选设备。 */
// 设备发现要跑 avahi-browse（4 个类型）和 lpinfo -v（DNS-SD 扫描约 4 秒），
// 界面反复刷新时缓存 15 秒，避免每次点“扫描局域网”都等 4 秒。
let discoverCache = { at: 0, data: null };
const DISCOVER_TTL = 15000;

export async function discover({ force = false } = {}) {
  if (!force && discoverCache.data && Date.now() - discoverCache.at < DISCOVER_TTL) {
    return discoverCache.data;
  }
  // lpinfo -v 会把 CUPS 自己的 DNS-SD 浏览跑满（约 4 秒），而结果与 avahi 高度重叠。
  // 因此先只跑 avahi（约 1 秒）；avahi 一无所获时才补一次 lpinfo 兜底。
  const [avahi, existing, usbList] = await Promise.all([
    avahiPrinters(),
    listPrinters().catch(() => []),
    listUsbDevices().catch(() => ({ devices: [], error: '' })),
  ]);
  const usb = usbList.devices;
  const lpinfo = avahi.length ? [] : await lpinfoDevices().catch(() => []);
  const existingUris = new Set(existing.map((p) => p.deviceUri));
  const candidates = [];

  // USB 打印机是直连设备，不会出现在 DNS-SD 广播里；单独列成候选。
  for (const d of usb) {
    const installed = existing.some((p) => sameUsbUri(p.deviceUri, d.uri));
    candidates.push({
      id: `usb-${Buffer.from(d.uri).toString('hex').slice(0, 24)}`,
      source: 'usb',
      title: d.makeModel || d.title,
      makeModel: d.makeModel || d.title,
      address: '',
      port: 0,
      service: 'usb',
      services: ['usb'],
      rp: '',
      pdl: d.pdl,
      deviceId: d.deviceId,
      serial: d.serial || '',
      color: false,
      duplex: false,
      uris: [{ uri: d.uri, label: 'USB 直连' }],
      suggestedModel: 'auto',
      installed,
    });
  }

  // 同一台物理打印机常同时广播 _ipp._tcp / _pdl-datastream._tcp / _printer._tcp，
  // 按「地址 + 型号」合并成一张卡片，避免界面出现三条重复设备。
  const RANK = { '_ipp._tcp': 0, '_ipps._tcp': 1, '_pdl-datastream._tcp': 2, '_printer._tcp': 3 };
  const byDevice = new Map();
  for (const p of avahi) {
    const ip = p.address || p.host;
    if (!ip) continue;
    const key = `${ip}|${(p.makeModel || p.title || '').toLowerCase()}`;
    const cur = byDevice.get(key);
    const rank = RANK[p.service] ?? 9;
    if (!cur) {
      byDevice.set(key, { primary: p, entries: [p], rank });
    } else {
      cur.entries.push(p);
      if (rank < cur.rank) { cur.primary = p; cur.rank = rank; }
    }
  }

  for (const { primary, entries } of byDevice.values()) {
    const ip = primary.address || primary.host;
    const uris = [];
    const push = (uri, label) => { if (!uris.some((u) => u.uri === uri)) uris.push({ uri, label }); };

    for (const e of entries) {
      const port = e.port || (e.service === '_ipp._tcp' || e.service === '_ipps._tcp' ? 631 : e.service === '_printer._tcp' ? 515 : 9100);
      const rp = e.rp || '';
      if (e.service === '_ipp._tcp' || e.service === '_ipps._tcp') {
        if (rp) {
          push(`ipp://${ip}:${port}/${rp}`, 'IPP（推荐）');
          push(`ipps://${ip}:${port}/${rp}`, 'IPPS 加密');
        }
      } else if (e.service === '_pdl-datastream._tcp') {
        push(`socket://${ip}:${port}`, 'Socket/9100 直连');
      } else if (e.service === '_printer._tcp') {
        push(`lpd://${ip}/${rp || 'BINARY_P1'}`, 'LPD 打印');
      }
    }
    // IPP 存在时补一条裸流备选，老设备 IPP 不通时可切 sockets。
    if (entries.some((e) => e.service === '_ipp._tcp' || e.service === '_ipps._tcp')) {
      push(`socket://${ip}:9100`, 'Socket/9100 直连');
    }
    if (!uris.length) push(`socket://${ip}:${primary.port || 9100}`, 'Socket/9100 直连');

    const pdl = (primary.pdl || '').toLowerCase();
    const hasIpp = entries.some((e) => e.service === '_ipp._tcp' || e.service === '_ipps._tcp');
    const suggestedModel = hasIpp
      ? 'auto'
      : (pdl.includes('pcl') ? 'drv:///sample.drv/generpcl.ppd' : 'auto');

    candidates.push({
      id: `dnssd-${ip}`,
      title: primary.title,
      makeModel: primary.makeModel || primary.title,
      address: ip,
      port: primary.port || 0,
      service: primary.service,
      services: entries.map((e) => e.service),
      rp: primary.rp || '',
      pdl: primary.pdl || '',
      color: entries.some((e) => e.color),
      duplex: entries.some((e) => e.duplex),
      uris,
      suggestedModel,
      installed: uris.some((u) => existingUris.has(u.uri)),
    });
  }

  // lpinfo 会把同一台网络打印机再列出 dnssd:// / lpd://<打印机主机名> 两种形式，
  // 这些与 avahi 结果是同一设备，按主机名与型号做包含匹配后跳过。
  const avahiKeys = new Set();
  for (const p of avahi) {
    for (const k of [p.host, p.makeModel, p.title]) {
      if (!k) continue;
      const norm = String(k).toLowerCase().replace(/\.local\.?$/, '').replace(/[^a-z0-9]/g, '');
      if (norm.length >= 4) avahiKeys.add(norm);
    }
  }
  const sameAsAvahi = (uri) => {
    // URI 里的 %20 等转义与用户名大小写会干扰匹配，统一归一化后比较。
    let norm = String(uri).toLowerCase().replace(/\.local\.?/g, '');
    try { norm = decodeURIComponent(norm); } catch { /* 保持原样 */ }
    norm = norm.replace(/[^a-z0-9]/g, '');
    for (const k of avahiKeys) if (norm.includes(k)) return true;
    return false;
  };

  for (const d of lpinfo) {
    if (candidates.some((c) => c.uris.some((u) => u.uri === d.uri))) continue;
    if (sameAsAvahi(d.uri)) continue;
    candidates.push({
      id: `uri-${Buffer.from(d.uri).toString('hex').slice(0, 24)}`,
      title: d.uri.replace(/^[a-z]+:\/\//, ''),
      makeModel: '',
      address: '',
      port: 0,
      service: 'manual',
      rp: '',
      pdl: '',
      color: false,
      duplex: false,
      uris: [{ uri: d.uri, label: '系统已识别' }],
      suggestedModel: 'auto',
      installed: existingUris.has(d.uri),
    });
  }

  const usbState = usbSupport();
  const result = {
    candidates,
    printers: existing,
    scannedAt: Date.now(),
    usbAvailable: usbState.available,
    usbReason: usbList.error || usbState.reason || '',
  };
  discoverCache = { at: Date.now(), data: result };
  return result;
}

/* ------------------------------------------------------------------ */
/* 作业                                                               */
/* ------------------------------------------------------------------ */

const JOB_ATTRS = [
  'job-id', 'job-name', 'job-printer-uri', 'job-originating-user-name', 'job-state',
  'job-state-reasons', 'job-state-message', 'job-k-octets', 'job-impressions',
  'job-impressions-completed', 'job-media-sheets-completed', 'time-at-creation',
  'time-at-processing', 'time-at-completed', 'job-printer-state-message',
  'date-time-at-creation', 'copies', 'media', 'sides', 'number-up', 'page-ranges',
  'job-originating-host-name', 'document-format',
];

function normalizeJob(group) {
  const get = (n) => {
    const e = group.attrs.get(n);
    return e && e.values.length ? e.values[0] : undefined;
  };
  const getArr = (n) => {
    const e = group.attrs.get(n);
    return e ? e.values : [];
  };
  const stateCode = get('job-state');
  const uri = get('job-printer-uri') || '';
  const printer = decodeURIComponent(uri.split('/').pop() || '');
  const t = (v) => (typeof v === 'number' ? v * 1000 : null);
  return {
    cupsId: get('job-id'),
    cupsPrinter: printer,
    title: get('job-name') || '(无标题)',
    cupsUser: get('job-originating-user-name') || '',
    cupsState: JOB_STATE[stateCode] || 'unknown',
    cakesStateCode: stateCode,
    stateReasons: getArr('job-state-reasons'),
    stateMessage: get('job-state-message') || get('job-printer-state-message') || '',
    kb: get('job-k-octets'),
    impressions: get('job-impressions'),
    impressionsCompleted: get('job-impressions-completed'),
    sheetsCompleted: get('job-media-sheets-completed'),
    createdAt: t(get('time-at-creation')),
    processedAt: t(get('time-at-processing')),
    completedAt: t(get('time-at-completed')),
    copies: get('copies'),
    media: get('media'),
    sides: get('sides'),
    numberUp: get('number-up'),
    pageRanges: getArr('page-ranges'),
    format: get('document-format') || '',
  };
}

/** 列出作业。which: 'not-completed' | 'completed' | 'all' */
export async function listJobs({ which = 'not-completed', limit = 0, printer } = {}) {
  // CUPS 要求 Get-Jobs 必须带 printer-uri：查全部作业时用 printers 根 URI。
  const printerUri = `ipp://localhost:631/printers/${printer ? encodeURIComponent(printer) : ''}`;
  const attrs = [
    ['printer-uri', 'uri', printerUri],
    ['which-jobs', 'keyword', which],
    ['requested-attributes', 'keyword', JOB_ATTRS, true],
  ];
  if (limit) attrs.push(['limit', 'integer', limit]);
  const res = await ipp({
    operationId: OPERATION['Get-Jobs'],
    path: printer ? `/printers/${encodeURIComponent(printer)}` : '/printers/',
    groups: [{ tag: 0x01, attrs: OPERATION_ATTRS(attrs) }],
  });
  if (res.statusCode >= 0x0400) throw new CupsError(`读取作业失败：${res.status}`, res.status);
  return res.groups.filter((g) => g.tag === 0x02).map(normalizeJob).filter((j) => j.cupsId);
}

/** 读取单个作业。CUPS 的 Get-Job-Attributes 在 /jobs 上要求 job-uri，printer 可选但更稳妥。 */
export async function getJob(cupsId) {
  const res = await ipp({
    operationId: OPERATION['Get-Job-Attributes'],
    path: '/jobs/',
    groups: [
      {
        tag: 0x01,
        attrs: OPERATION_ATTRS([
          ['job-uri', 'uri', `ipp://localhost:631/jobs/${cupsId}`],
          ['requested-attributes', 'keyword', JOB_ATTRS, true],
        ]),
      },
    ],
  });
  if (res.statusCode === 0x0406) return null;
  if (res.statusCode >= 0x0400) throw new CupsError(`读取作业 ${cupsId} 失败：${res.status}`, res.status);
  const g = res.groups.find((x) => x.tag === 0x02);
  return g ? normalizeJob(g) : null;
}

/** 取消作业。Cancel-Job 受 @OWNER/@SYSTEM 限制，必须带 requesting-user-name。 */
export async function cancelJob(cupsId, { purge = false } = {}) {
  const res = await ipp({
    operationId: OPERATION['Cancel-Job'],
    path: '/jobs/',
    groups: [
      {
        tag: 0x01,
        attrs: OPERATION_ATTRS(
          [['job-uri', 'uri', `ipp://localhost:631/jobs/${cupsId}`]],
          { identify: true },
        ),
      },
    ],
  });
  if (purge) await run('/usr/bin/cancel', ['-x', String(cupsId)]);
  if (res.statusCode >= 0x0400 && res.statusCode !== 0x0407) {
    // 0x0407 = 作业已经不存在（已取消/已打印完），对用户来说就是"已经没了"，
    // 不应当成错误弹给他。
    if (res.statusCode === 0x0406 || res.statusCode === 0x0404) {
      throw new CupsError('作业已结束，无需取消', res.statusCode);
    }
    throw new CupsError(`取消作业失败${ippHint(res.statusCode)}`, res.statusCode);
  }
  return true;
}

/** 暂停/恢复/重打作业。这三个操作同样受 @OWNER/@SYSTEM 限制。 */
export async function jobAction(cupsId, action) {
  const op = { hold: 'Hold-Job', release: 'Release-Job', restart: 'Restart-Job' }[action];
  if (!op) throw new CupsError(`未知作业操作：${action}`);
  const res = await ipp({
    operationId: OPERATION[op],
    path: '/jobs/',
    groups: [
      {
        tag: 0x01,
        attrs: OPERATION_ATTRS(
          [['job-uri', 'uri', `ipp://localhost:631/jobs/${cupsId}`]],
          { identify: true },
        ),
      },
    ],
  });
  if (res.statusCode >= 0x0400) {
    const label = { hold: '暂停', release: '恢复', restart: '重新打印' }[action] || '操作';
    if (res.statusCode === 0x0404 && action === 'restart') {
      throw new CupsError('只能重新打印已经结束的作业；当前作业仍在队列中，无需重打', res.statusCode);
    }
    throw new CupsError(`${label}作业失败${ippHint(res.statusCode)}`, res.statusCode);
  }
  return true;
}

/** 提交打印作业。options 为已校验的 IPP 属性集合。 */
export async function printJob({ printer, filePath, title, ippAttrs = [], user, documentFormat = 'application/pdf' }) {
  const attrs = OPERATION_ATTRS([
    ['printer-uri', 'uri', `ipp://localhost:631/printers/${encodeURIComponent(printer)}`],
    ['job-name', 'nameWithoutLanguage', title || path.basename(filePath)],
    ['document-format', 'mimeMediaType', documentFormat],
  ]);
  // 作业归属由此属性决定；传错会让作业挂到别人名下，之后连取消都做不了。
  attrs.push(['requesting-user-name', 'nameWithoutLanguage', user || RUN_USER]);
  for (const a of ippAttrs) attrs.push(a);

  const res = await ipp({
    operationId: OPERATION['Print-Job'],
    path: `/printers/${encodeURIComponent(printer)}`,
    groups: [{ tag: 0x01, attrs }],
    filePath,
  });
  if (res.statusCode === 0x0402 || res.statusCode === 0x0403) {
    throw new CupsError('CUPS 拒绝该作业：需要管理员权限或打印机不允许提交作业。', res.status);
  }
  if (res.statusCode >= 0x0400) throw new CupsError(`提交打印失败：${res.status}`, res.status);
  const jobId = first(res, 'job-id');
  if (!jobId) throw new CupsError('CUPS 未返回作业号', res.status);
  const unsupported = all(res, 'unsupported-attributes');
  return { cupsId: jobId, status: res.status, unsupported };
}

const NATIVE_TEST_COMMAND = '#CUPS-COMMAND\nPrintSelfTestPage\n';
const NATIVE_TEST_PJL = '\x1b%-12345X@PJL\r\n@PJL EXECUTE TESTPRINT\r\n\x1b%-12345X\r\n';

/**
 * 提交打印机原生自检作业。
 * CUPS 支持的机型走 `application/vnd.cups-command`（scheduler 生成自检页）；
 * 老款 Brother 机型通常没有 CUPS command 支持，但支持 PJL TESTPRINT，
 * 这里用 raw 作业把 PJL 命令直接发给打印机。
 */
export async function printNativeTest(printer, { user } = {}) {
  const method = nativeTestMethod(printer);
  if (!method) throw new CupsError('这台打印机的当前驱动不支持原生自检，请使用“打印测试 1 页”');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnprint-native-test-'));
  const file = path.join(dir, 'native-test');
  try {
    fs.writeFileSync(file, method === 'cups-command' ? NATIVE_TEST_COMMAND : NATIVE_TEST_PJL, { mode: 0o600 });
    const result = await printJob({
      printer: printer.name,
      filePath: file,
      title: '打印机原生打印测试',
      documentFormat: method === 'cups-command' ? 'application/vnd.cups-command' : 'application/vnd.cups-raw',
      user,
    });
    return { ...result, method };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

/** 服务健康检查。 */
export async function health() {
  try {
    await ipp({
      operationId: OPERATION['CUPS-Get-Default'],
      path: '/',
      groups: [{ tag: 0x01, attrs: OPERATION_ATTRS([['requested-attributes', 'keyword', ['printer-name'], true]]) }],
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export { LPSTAT, LPADMIN, LPINFO, LPOPTIONS };
