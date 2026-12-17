// 打印中心 前端。零依赖，纯 ESM。

/* ---------------- 基础 ---------------- */

const BASE = (() => {
  let p = location.pathname;
  p = p.replace(/index\.html?$/i, '');
  if (!p.endsWith('/')) p += '/';
  return p;
})();

const API = (p) => `${BASE}api/${String(p).replace(/^\/+/, '')}`;

/* 直连令牌：URL ?token= 优先，其次 localStorage。
   直连模式下首屏就要带上令牌，否则静态页能打开但所有 /api 都 401，
   界面会被登录遮罩挡住（网关模式下这个值为空，不受影响）。 */
const TOKEN = (() => {
  try {
    const fromUrl = new URLSearchParams(location.search).get('token');
    if (fromUrl) {
      localStorage.setItem('fnprint_token', fromUrl);
      return fromUrl;
    }
    return localStorage.getItem('fnprint_token') || '';
  } catch {
    return '';
  }
})();

/** 给内部接口补上令牌查询参数。 */
function withToken(url) {
  if (!TOKEN) return url;
  return url + (url.includes('?') ? '&' : '?') + `token=${encodeURIComponent(TOKEN)}`;
}

const state = {
  printers: [],
  defaultPrinter: '',
  config: null,
  user: null,
  files: [],
  jobs: [],
  externalJobs: [],
  drivers: [],
  candidates: [],
  usbPrinters: [],
  scanMode: 'network',
  scanLoaded: false,
  scanAt: 0,
  usbAvailable: true,
  usbReason: '',
  selectedCandidate: null,
  caps: null,
  direct: null,
  reachable: false,
  // 正在上传的任务（进度存在数据里，不依赖 DOM，见 uploadFiles 注释）
  uploads: [],
  // 预览状态：当前文件、当前页、总页数、是否显示打印效果
  preview: null,
  // NAS 浏览状态
  nas: null,
  // 打印参数面板折叠状态
  optCollapsed: false,
};

const PAPER_LABELS = {
  A4: 'A4 (210×297)', A3: 'A3 (297×420)', A5: 'A5 (148×210)', A6: 'A6 (105×148)',
  A0: 'A0', A1: 'A1', A2: 'A2', B4: 'B4 (250×353)', B5: 'B5 (176×250)', B6: 'B6',
  Letter: 'Letter (8.5×11)', Legal: 'Legal (8.5×14)', Tabloid: 'Tabloid (11×17)',
  Executive: 'Executive', Statement: 'Statement (5.5×8.5)', '4x6': '4×6 英寸',
  '5x7': '5×7 英寸', '3x5': '3×5 英寸', '10x14': '10×14 英寸',
  C5: 'C5 信封', DL: 'DL 信封', Com10: '#10 信封', Monarch: 'Monarch 信封',
};

const MEDIA_TO_PAPER = {
  iso_a4_210x297mm: 'A4', iso_a3_297x420mm: 'A3', iso_a5_148x210mm: 'A5',
  iso_a6_105x148mm: 'A6', iso_a0_841x1189mm: 'A0', iso_a1_594x841mm: 'A1',
  iso_a2_420x594mm: 'A2', iso_b4_250x353mm: 'B4', iso_b5_176x250mm: 'B5',
  iso_b6_125x176mm: 'B6', iso_c5_162x229mm: 'C5', iso_dl_110x220mm: 'DL',
  'na_letter_8.5x11in': 'Letter', 'na_legal_8.5x14in': 'Legal',
  'na_tabloid_11x17in': 'Tabloid', 'na_ledger_11x17in': 'Tabloid',
  'na_executive_7.25x10.5in': 'Executive', 'na_statement_5.5x8.5in': 'Statement',
  'na_index-4x6_4x6in': '4x6', 'na_index-5x7_5x7in': '5x7', 'na_index-3x5_3x5in': '3x5',
  'na_number-10_4.125x9.5in': 'Com10', 'na_monarch_3.875x7.5in': 'Monarch',
  'na_10x14_10x14in': '10x14',
};

const SIDES_LABELS = {
  'one-sided': '单面',
  'two-sided-long-edge': '双面 · 长边翻转（书籍式）',
  'two-sided-short-edge': '双面 · 短边翻转（便签式）',
};

const ORIENTATION_LABELS = {
  portrait: '纵向', landscape: '横向',
  'reverse-landscape': '横向（旋转 180°）', 'reverse-portrait': '纵向（旋转 180°）',
};

const SCALING_LABELS = {
  auto: '自动', 'auto-fit': '自动适配（不放大）', fit: '缩放填满', fill: '裁剪填满', none: '不缩放',
};

const QUALITY_LABELS = { draft: '草稿', normal: '标准', high: '高质量' };

/* ---------------- 工具 ---------------- */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = 'toast'; }, type === 'err' ? 5200 : 3200);
}

function fmtBytes(n) {
  if (!n && n !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

function fillSelect(sel, options, value) {
  sel.innerHTML = '';
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    if (opt.disabled) o.disabled = true;
    sel.appendChild(o);
  }
  if (value !== undefined && value !== null) {
    const has = options.some((o) => String(o.value) === String(value));
    if (has) sel.value = value;
  }
  syncDropmenu(sel);
}

function syncDropmenu(sel) {
  const menu = sel?._dropmenu;
  if (!menu) return;
  const selected = sel.selectedOptions[0];
  menu.trigger.textContent = selected?.textContent || '请选择';
  menu.trigger.disabled = sel.disabled;
  menu.trigger.classList.toggle('has-value', !!selected);
  menu.list.replaceChildren(...Array.from(sel.options, (option) => {
    // 隐藏的占位项只用于让触发按钮显示动作名称，不应出现在展开的菜单里。
    if (option.hidden) return null;
    const item = el('button', {
      type: 'button', class: `dropmenu-option${option.value === sel.value ? ' selected' : ''}`,
      role: 'option', 'aria-selected': option.value === sel.value ? 'true' : 'false',
      disabled: option.disabled,
      title: option.title || null,
      text: option.textContent,
      onclick: () => {
        sel.value = option.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        closeDropmenus();
        menu.trigger.focus();
      },
    });
    return item;
  }).filter(Boolean));
}

function closeDropmenus(returnFocus = false) {
  document.querySelectorAll('.dropmenu.open').forEach((menu) => {
    menu.classList.remove('open');
    const trigger = menu.querySelector('.dropmenu-trigger');
    const list = menu._select._dropmenu.list;
    trigger.setAttribute('aria-expanded', 'false');
    list.hidden = true;
    menu.appendChild(list);
    if (returnFocus) trigger.focus();
  });
}

function initDropmenus() {
  for (const sel of $$('select:not(.dropmenu-source)')) {
    const isActionMenu = sel.classList.contains('action-menu-select');
    const label = $$('label[for]').find((item) => item.htmlFor === sel.id);
    const labelledby = label ? (label.id || (label.id = `${sel.id}Label`)) : null;
    const trigger = el('button', {
      type: 'button', class: 'dropmenu-trigger', role: 'combobox', 'aria-haspopup': 'listbox',
      'aria-controls': `${sel.id}Dropmenu`,
      'aria-expanded': 'false', 'aria-labelledby': labelledby, 'aria-label': label ? null : (sel.getAttribute('aria-label') || sel.id),
      onclick: () => {
        const menu = sel._dropmenu.root;
        const opening = !menu.classList.contains('open');
        closeDropmenus();
        menu.classList.toggle('open', opening);
        trigger.setAttribute('aria-expanded', String(opening));
        list.hidden = !opening;
        if (opening) {
          const rect = trigger.getBoundingClientRect();
          const roomBelow = window.innerHeight - rect.bottom - 16;
          const roomAbove = rect.top - 16;
          const openAbove = roomBelow < 180 && roomAbove > roomBelow;
          const menuWidth = Math.max(rect.width, isActionMenu ? 168 : 0);
          list.style.position = 'fixed';
          list.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8))}px`;
          list.style.width = `${menuWidth}px`;
          list.style.maxHeight = `${Math.max(96, Math.min(260, openAbove ? roomAbove : roomBelow))}px`;
          list.style.top = openAbove ? 'auto' : `${rect.bottom + 6}px`;
          list.style.bottom = openAbove ? `${window.innerHeight - rect.top + 6}px` : 'auto';
          document.body.appendChild(list);
          const option = list.querySelector('.selected:not(:disabled)') || list.querySelector('.dropmenu-option:not(:disabled)');
          option?.focus();
        }
      },
      onkeydown: (event) => {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
          event.preventDefault();
          if (!sel._dropmenu.root.classList.contains('open')) trigger.click();
        }
      },
    });
    const list = el('div', {
      id: `${sel.id}Dropmenu`, class: `dropmenu-list${isActionMenu ? ' action-menu-list' : ''}`, role: 'listbox', hidden: true,
      onkeydown: (event) => {
        const items = Array.from(list.querySelectorAll('.dropmenu-option:not(:disabled)'));
        const current = items.indexOf(document.activeElement);
        let next = current;
        if (event.key === 'ArrowDown') next = Math.min(items.length - 1, current + 1);
        else if (event.key === 'ArrowUp') next = Math.max(0, current - 1);
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        else if (event.key === 'Escape') { event.preventDefault(); closeDropmenus(true); return; }
        else if (event.key === 'Tab') { closeDropmenus(true); return; }
        else return;
        event.preventDefault();
        items[next]?.focus();
      },
    });
    const root = el('div', { class: `dropmenu${isActionMenu ? ' action-menu' : ''}` }, [trigger, list]);
    root._select = sel;
    sel.classList.add('dropmenu-source');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    sel.insertAdjacentElement('afterend', root);
    sel._dropmenu = { root, trigger, list };
    sel.addEventListener('change', () => syncDropmenu(sel));
    label?.addEventListener('click', (event) => { event.preventDefault(); trigger.focus(); trigger.click(); });
    syncDropmenu(sel);
  }
  if (!initDropmenus.bound) {
    document.addEventListener('click', (event) => {
      if (!event.target.closest('.dropmenu, .dropmenu-list')) closeDropmenus();
    });
    window.addEventListener('resize', () => closeDropmenus());
    initDropmenus.bound = true;
  }
}

/* ---------------- API ---------------- */

async function api(path, { method = 'GET', body, raw, headers } = {}) {
  const opts = { method, headers: { ...(headers || {}) }, credentials: 'same-origin' };
  if (body !== undefined && !raw) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  } else if (raw) {
    opts.body = raw;
  }
  const resp = await fetch(withToken(API(path)), opts);
  let data = null;
  const ctype = resp.headers.get('content-type') || '';
  if (ctype.includes('application/json')) {
    data = await resp.json().catch(() => null);
  } else {
    data = await resp.text().catch(() => '');
  }
  if (resp.status === 401) {
    const d = data && typeof data === 'object' ? data : {};
    if (d.direct) showLogin();
  }
  if (!resp.ok) {
    const msg = (data && typeof data === 'object' && (data.error || data.message)) || `请求失败（HTTP ${resp.status}）`;
    throw new Error(msg);
  }
  return data;
}

/* ---------------- 登录（直连模式） ---------------- */

function showLogin() {
  $('#loginOverlay').classList.add('show');
  $('#loginToken').focus();
}

async function doLogin() {
  const token = $('#loginToken').value.trim();
  if (!token) { $('#loginErr').textContent = '请输入令牌'; return; }
  try {
    await api('login', { method: 'POST', body: { token } });
    $('#loginOverlay').classList.remove('show');
    toast('登录成功', 'ok');
    await boot();
  } catch (err) {
    $('#loginErr').textContent = err.message;
  }
}

/* ---------------- 状态 ---------------- */

async function loadState() {
  const data = await api('state');
  state.printers = data.printers || [];
  state.defaultPrinter = data.defaultPrinter || '';
  state.config = data.config;
  state.user = data.user;
  state.reachable = true;
  state.direct = data.config?.direct || null;

  const pill = $('#cupsPill');
  const ok = data.server?.cups?.ok;
  pill.className = `pill ${ok ? '' : 'bad'}`;
  pill.querySelector('span').textContent = ok
    ? `CUPS 正常 · ${state.printers.length} 台打印机`
    : 'CUPS 不可用';

  const maxSize = data.config?.limits?.maxUpload;
  if (maxSize) $('#maxSize').textContent = fmtBytes(maxSize);

  renderPrinterSelect();
  renderSysInfo(data);
  return data;
}

function renderSysInfo(data) {
  const box = $('#sysInfo');
  if (!box) return;
  box.innerHTML = '';
  const rows = [
    ['应用版本', data.version],
    ['主机', data.server?.hostname],
    ['系统', data.server?.platform],
    ['访问方式', data.user?.via === 'gateway' ? '飞牛网关（已登录）' : data.user?.via === 'direct' ? '直连令牌' : '未知'],
    ['当前用户', `${data.user?.username || ''}${data.user?.isAdmin ? '（管理员）' : '（只读）'}`],
    ['打印机', `${state.printers.length} 台`],
    ['CUPS', data.server?.cups?.ok ? '正常' : (data.server?.cups?.error || '异常')],
  ];
  for (const [k, v] of rows) {
    box.appendChild(el('dt', { text: k }));
    box.appendChild(el('dd', { text: v === undefined || v === null || v === '' ? '—' : String(v) }));
  }
}

/* ---------------- 打印机选择与能力 ---------------- */

function renderPrinterSelect() {
  const sel = $('#printerSelect');
  const list = state.printers;
  if (!list.length) {
    fillSelect(sel, [{ value: '', label: '尚未接入打印机，请到“打印机”页扫描' }]);
    sel.disabled = true;
    syncDropmenu(sel);
    $('#printBtn').disabled = true;
    return;
  }
  sel.disabled = false;
  syncDropmenu(sel);
  fillSelect(sel, list.map((p) => ({
    value: p.name,
    label: `${p.name}${p.location ? ` · ${p.location}` : ''}${p.state !== 'idle' ? `（${stateLabel(p.state)}）` : ''}`,
  })), state.defaultPrinter || list[0].name);
  onPrinterChange();
}

function stateLabel(s) {
  return { idle: '空闲', processing: '打印中', stopped: '已暂停', unknown: '未知' }[s] || s;
}

function currentPrinter() {
  const name = $('#printerSelect').value;
  return state.printers.find((p) => p.name === name) || null;
}

function onPrinterChange() {
  const p = currentPrinter();
  state.caps = p ? p.capabilities : null;
  renderOptions(p);
  updatePrintButton();
}

function renderOptions(printer) {
  const caps = printer?.capabilities || {};
  const cfgDefaults = state.config?.defaults || {};

  // 纸张
  const paperSel = $('#optPaper');
  const papers = [];
  const seen = new Set();
  const capMedia = Array.isArray(caps.media) ? caps.media : [];
  for (const m of capMedia) {
    const key = MEDIA_TO_PAPER[m] || (m.startsWith('custom_') ? m : null);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    papers.push({ value: key, label: PAPER_LABELS[key] || key });
  }
  if (!papers.length) {
    for (const k of Object.keys(PAPER_LABELS)) papers.push({ value: k, label: PAPER_LABELS[k] });
  }
  fillSelect(paperSel, papers, cfgDefaults.paper || (caps.mediaDefault ? MEDIA_TO_PAPER[caps.mediaDefault] : 'A4'));

  // 单双面
  const sides = caps.sides && caps.sides.length ? caps.sides : ['one-sided'];
  fillSelect($('#optSides'), sides.map((v) => ({ value: v, label: SIDES_LABELS[v] || v })), cfgDefaults.sides || sides[0]);

  // 每张页数
  const nu = Array.isArray(caps.numberUp) && caps.numberUp.length ? caps.numberUp : [1];
  fillSelect($('#optNumberUp'), nu.map((n) => ({ value: n, label: n === 1 ? '1（正常）' : `${n} 页` })), cfgDefaults.numberUp || 1);

  // 方向
  const ors = Array.isArray(caps.orientation) && caps.orientation.length ? caps.orientation : [3, 4, 5, 6];
  const orMap = { 3: 'portrait', 4: 'landscape', 5: 'reverse-landscape', 6: 'reverse-portrait' };
  fillSelect($('#optOrientation'), ors.map((v) => ({ value: orMap[v] || 'portrait', label: ORIENTATION_LABELS[orMap[v]] || String(v) })), cfgDefaults.orientation || 'portrait');

  // 缩放（IPP print-scaling，与设备能力无关）
  fillSelect($('#optScaling'), Object.entries(SCALING_LABELS).map(([v, l]) => ({ value: v, label: l })), cfgDefaults.scaling || 'fit');

  // 色彩
  const cm = Array.isArray(caps.colorMode) && caps.colorMode.length ? caps.colorMode : ['monochrome'];
  fillSelect($('#optColor'), cm.map((v) => ({ value: v, label: v === 'color' ? '彩色' : v === 'monochrome' ? '黑白' : v })), cfgDefaults.colorMode || cm[0]);

  // 质量
  const q = Array.isArray(caps.quality) && caps.quality.length ? caps.quality : [3, 4, 5];
  const qMap = { 3: 'draft', 4: 'normal', 5: 'high' };
  fillSelect($('#optQuality'), q.map((v) => ({ value: qMap[v] || 'normal', label: QUALITY_LABELS[qMap[v]] || String(v) })), cfgDefaults.quality || 'normal');

  // 进纸盒
  const src = Array.isArray(caps.mediaSource) ? caps.mediaSource : [];
  fillSelect($('#optSource'), [{ value: '', label: '自动' }, ...src.map((v) => ({ value: v, label: prettyMediaSource(v) }))], '');

  // 纸张类型
  const mt = Array.isArray(caps.mediaType) ? caps.mediaType : [];
  fillSelect($('#optMediaType'), [{ value: '', label: '自动' }, ...mt.map((v) => ({ value: v, label: prettyMediaType(v) }))], '');

  // 出纸口
  const ob = Array.isArray(caps.outputBin) ? caps.outputBin : [];
  fillSelect($('#optOutput'), [{ value: '', label: '默认' }, ...ob.map((v) => ({ value: v, label: v === 'face-down' ? '正面朝下' : v === 'face-up' ? '正面朝上' : v }))], '');

  // 份数
  const copiesRange = Array.isArray(caps.copies) ? caps.copies : [1, 999];
  const copies = $('#optCopies');
  copies.min = Math.max(1, Number(copiesRange[0]) || 1);
  copies.max = Number(copiesRange[1]) || 999;
  copies.value = cfgDefaults.copies || 1;

  // 能力提示
  const hints = [];
  if (Array.isArray(caps.sides) && caps.sides.length === 1 && caps.sides[0] === 'one-sided') hints.push('不支持双面');
  if (Array.isArray(caps.colorMode) && caps.colorMode.length === 1 && caps.colorMode[0] === 'monochrome') hints.push('仅黑白');
  if (Array.isArray(caps.resolution) && caps.resolution.length) {
    hints.push(`分辨率 ${caps.resolution.map((r) => `${r.x}dpi`).join('/')}`);
  }
  $('#capHint').textContent = hints.length ? hints.join(' · ') : '选项随所选打印机能力变化';

  applyCapabilityVisibility(caps);
}

/**
 * 按打印机能力隐藏无意义的参数项。
 *
 * 判据：该能力在 caps 里是空数组 = 设备明确不支持（IPP 返回了空列表），
 * 显示一个只有「自动」的下拉只会让人以为坏了。但规矩是：
 *   * 只隐藏**明确为空**的；caps 里没这个字段（undefined）= 不知道，保持显示
 *   * 纸张和份数永远显示（任何打印机都有默认纸型与至少 1 份）
 */
function applyCapabilityVisibility(caps) {
  const fields = document.querySelectorAll('[data-cap]');
  let hidden = 0;
  for (const field of fields) {
    const key = field.getAttribute('data-cap');
    const val = caps?.[key];
    // 空数组 = 明确不支持；只有 1 个可选值 = 没得选。
    // 两种情况都藏掉：留下一个只有单项的下拉，用户会以为功能坏了。
    const unsupported = Array.isArray(val) && val.length <= 1;
    // 用 hidden 属性而不是 style.display：grid 布局里 display:none 会留下
    // 空网格单元，.opt-grid .field[hidden] 才能在网格上真正让位。
    field.hidden = unsupported;
    if (unsupported) hidden += 1;
  }
  // 提示条上补一句，让「少了几项」有解释
  const hint = $('#capHint');
  if (hint && hidden) {
    const base = hint.textContent || '';
    if (!base.includes('已隐藏')) hint.textContent = `${base} · 已隐藏 ${hidden} 项该打印机不支持的设置`;
  }
}

function prettyMediaSource(v) {
  const map = {
    'auto': '自动选择', 'main': '主纸盒', 'tray-1': '纸盒 1', 'tray-2': '纸盒 2',
    'tray-3': '纸盒 3', 'manual': '手动进纸', 'by-pass-tray': '旁路纸盒',
    'mp-tray': '多功能纸盒', 'large-capacity': '大容量纸盒',
  };
  return map[v] || v;
}

function prettyMediaType(v) {
  const map = {
    'stationery': '普通纸', 'stationery-letterhead': '信纸', 'photographic': '照片纸',
    'photographic-glossy': '光面相纸', 'photographic-matte': '哑光相纸',
    'envelope': '信封', 'labels': '标签纸', 'transparency': '透明胶片',
    'cardstock': '卡纸', 'bond': '胶版纸', 'recycled': '再生纸', 'pre-printed': '预印纸',
  };
  return map[v] || v;
}

/* ---------------- 文件 ---------------- */

function renderFiles() {
  const box = $('#fileList');
  box.innerHTML = '';

  // 上传中的任务优先渲染：它们是数据驱动的一份状态，不会被清空列表弄丢
  for (const task of state.uploads) {
    const failed = task.status === 'error';
    const pct = task.size ? Math.min(100, Math.round((task.loaded / task.size) * 100)) : 0;
    const card = el('div', { class: `filecard uploading${failed ? ' failed' : ''}`, 'data-upload': task.id }, [
      el('div', { class: 'preview' }, [
        el('div', { class: 'ph' }, [
          el('div', { class: 'ext', text: failed ? '!' : '↑' }),
          el('div', { text: failed ? '失败' : `${pct}%` }),
        ]),
      ]),
      el('div', { class: 'bar' }, [el('i', { style: `width:${pct}%` })]),
      el('div', { class: 'info' }, [
        el('div', { class: 'name', text: task.name }),
        el('div', {
          class: 'sub',
          text: failed ? (task.error || '上传失败') : `${fmtBytes(task.size)} · 上传中 ${pct}%`,
        }),
      ]),
    ]);
    // 失败的任务允许清除；上传中的不能删（删了也停不了请求，只会让人误解）
    if (failed) {
      card.appendChild(el('button', {
        class: 'del', title: '清除', text: '×',
        onclick: (e) => {
          e.stopPropagation();
          state.uploads = state.uploads.filter((t) => t.id !== task.id);
          renderFiles();
        },
      }));
    }
    box.appendChild(card);
  }

  if (!state.files.length) {
    updatePrintButton();
    return;
  }
  for (const f of state.files) {
    const previewable = f.kind === 'image' || f.kind === 'pdf' || f.kind === 'office' || f.kind === 'text';
    const ext = extLabel(f.name);

    const previewBox = el('div', { class: 'preview' });
    if (previewable) {
      const img = el('img', {
        src: withToken(`${API(`files/${f.id}/preview`)}?t=${f.createdAt}`),
        alt: f.name,
        loading: 'lazy',
      });
      img.addEventListener('error', () => {
        previewBox.innerHTML = '';
        previewBox.appendChild(el('div', { class: 'ph' }, [
          el('div', { class: 'ext', text: ext }),
          el('div', { text: '无预览' }),
        ]));
      });
      previewBox.appendChild(img);
    } else {
      previewBox.appendChild(el('div', { class: 'ph' }, [
        el('div', { class: 'ext', text: ext }),
        el('div', { text: '无预览' }),
      ]));
    }

    const card = el('div', { class: 'filecard', title: `${f.name}\n点击预览` }, [
      previewBox,
      el('div', { class: 'bar' }, [el('i', { style: 'width:100%' })]),
      el('div', { class: 'info' }, [
        el('div', { class: 'name', text: f.name }),
        el('div', { class: 'sub', text: `${fmtBytes(f.size)} · ${kindLabel(f.kind)}` }),
      ]),
    ]);

    card.addEventListener('click', () => openFilePreview(f));

    const del = el('button', {
      class: 'del',
      title: '从列表移除',
      text: '×',
      onclick: async (e) => {
        e.stopPropagation();
        state.files = state.files.filter((x) => x.id !== f.id);
        renderFiles();
        api(`files/${f.id}`, { method: 'DELETE' }).catch(() => {});
      },
    });
    card.appendChild(del);
    box.appendChild(card);
  }
  updatePrintButton();
}

/**
 * 打印效果预览。
 *
 * 打开时先问后端要总页数，再按「打印效果」模式取图：
 * 后端把源文件转 PDF 后，用该打印机的真 PPD 跑 CUPS 的 pdftopdf，
 * 做纸张/拼版/双面/方向/缩放变换，再栅格化。这样看到的排布就是
 * 出纸的排布，而不是原始文件的样子。
 *
 * 取消勾选「打印效果」则退化为原样渲染（看内容用）。
 */
async function openFilePreview(f, fixedOpts = null) {
  const body = $('#previewBody');
  const title = $('#previewName');
  const sizeEl = $('#previewSize');
  title.textContent = f.name;
  sizeEl.textContent = `${fmtBytes(f.size)} · ${kindLabel(f.kind)}`;
  body.innerHTML = '<div class="nopreview">加载中…</div>';
  $('#previewOverlay').classList.add('show');

  state.preview = {
    file: f,
    page: 1,
    pages: 1,
    imposed: $('#previewImposed').checked,
    // 历史作业预览时用作业当时保存的参数，而不是当前面板上的值，
    // 否则看到的是"现在这么打"而不是"当时那么打"。
    opts: fixedOpts,
    loading: false,
    zoom: 1,
    fit: true,
    x: 0,
    y: 0,
  };
  if (fixedOpts) {
    $('#previewImposed').checked = true;
    state.preview.imposed = true;
  }
  resetViewer();
  syncPreviewToolbar();

  // 先拿页数（无页数信息时退化为单页）
  try {
    const meta = await api(`files/${f.id}/preview?meta=1`);
    if (state.preview && state.preview.file.id === f.id) {
      state.preview.pages = Math.max(1, Number(meta.pages) || 1);
      syncPreviewToolbar();
    }
  } catch { /* 页数拿不到就按 1 页处理 */ }

  await loadPreviewImage();
}

/** 当前打印参数 → 预览查询串（与真正提交打印用的是同一份取值）。 */
function previewQuery(page) {
  const p = state.preview;
  const printer = currentPrinter();
  const qs = new URLSearchParams();
  qs.set('full', '1');
  qs.set('page', String(page));
  qs.set('t', String(p.file.createdAt || 0));
  const o = p.opts || collectOptions();
  if (p.imposed) {
    // 历史作业自带打印机名；实时预览用当前选中的那台。
    if (p.opts && p.opts._printer) qs.set('printer', p.opts._printer);
    else if (printer) qs.set('printer', printer.name);
    if (o.paper) qs.set('paper', o.paper);
    if (o.numberUp) qs.set('numberUp', o.numberUp);
    if (o.sides) qs.set('sides', o.sides);
    if (o.orientation) qs.set('orientation', o.orientation);
    if (o.scaling) qs.set('scaling', o.scaling);
    if (o.pageRanges) qs.set('pageRanges', o.pageRanges);
  }
  // 证件模式和拼版无关：不勾拼版也要让预览走增强，否则勾了开关画面没反应。
  if (o.docmode) qs.set('docmode', o.docmode);
  return qs.toString();
}

async function loadPreviewImage() {
  const p = state.preview;
  if (!p || p.loading) return;
  p.loading = true;
  const body = $('#previewBody');
  const hint = $('#previewModeHint');
  if (hint) hint.textContent = '正在生成…';

  const url = `${API(`files/${p.file.id}/preview`)}?${previewQuery(p.page)}`;

  await new Promise((resolve) => {
    // 用 fetch 取图，才能读到 X-Fnprint-Pages（拼版后总页数）。
    // <img> 无法读响应头，而拼版会让页数变化，翻页器必须知道真实页数。
    fetch(withToken(API(`files/${p.file.id}/preview`) + `?${previewQuery(p.page)}`))
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const pages = Number(resp.headers.get('X-Fnprint-Pages') || 0);
        const imposed = resp.headers.get('X-Fnprint-Imposed') === '1';
        const blob = await resp.blob();
        if (!state.preview || state.preview.file.id !== p.file.id) return resolve();
        const img = new Image();
        const url = URL.createObjectURL(blob);
        img.alt = p.file.name;
        img.onload = () => {
          body.innerHTML = '';
          const canvas = el('div', { class: 'canvas' }, [img]);
          body.appendChild(canvas);
          state.preview.canvas = canvas;
          state.preview.img = img;
          applyViewerTransform();
          if (pages > 0) p.pages = pages;
          if (p.page > p.pages) p.page = p.pages;
          if (hint) {
            hint.textContent = imposed
              ? (currentPrinter() ? `按 ${currentPrinter().name} 的实际排布` : '未选打印机，显示原样')
              : '原样显示（未套用打印参数）';
          }
          URL.revokeObjectURL(url);
          resolve();
        };
        img.onerror = () => { URL.revokeObjectURL(url); onFail(); resolve(); };
        img.src = url;
      })
      .catch(() => { onFail(); resolve(); });

    const onFail = () => {
      body.innerHTML = '';
      body.appendChild(el('div', { class: 'nopreview' }, [
        el('div', { text: p.imposed ? '无法生成打印效果预览' : '该文件无法预览' }),
        el('div', { style: 'margin-top:8px;font-size:12px', text: `${p.file.name} · ${fmtBytes(p.file.size)}` }),
        el('div', { style: 'margin-top:12px;font-size:12px', text: '仍可直接提交打印，转换在服务端完成。' }),
      ]));
      if (hint) hint.textContent = '预览生成失败';
    };

  });

  p.loading = false;
  syncPreviewToolbar();
}

/* ---------------- 预览查看器：缩放 / 拖动 / 全屏 ---------------- */

const ZOOM_MIN = 0.2;
const ZOOM_MAX = 8;
const ZOOM_STEP = 1.25;

/** 适应窗口时视觉上等价于 100%，此时不允许再往外拖。 */
function resetViewer() {
  const p = state.preview;
  if (!p) return;
  p.zoom = 1;
  p.fit = true;
  p.x = 0;
  p.y = 0;
  applyViewerTransform();
}

function applyViewerTransform() {
  const p = state.preview;
  const canvas = p?.canvas;
  if (!canvas) return;
  canvas.style.transform =
    `translate(-50%, -50%) translate(${p.x}px, ${p.y}px) scale(${p.zoom})`;
  const label = $('#previewZoomLabel');
  if (label) label.textContent = `${Math.round(p.zoom * 100)}%`;
}

/**
 * 缩放并保持鼠标所指的位置不动。
 * 不这么做的话，放大后内容会从中心往外"跑"，找不回原来的位置。
 */
function zoomAt(factor, clientX, clientY) {
  const p = state.preview;
  const canvas = p?.canvas;
  if (!canvas) return;
  const body = $('#previewBody');
  const rect = body.getBoundingClientRect();
  const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, p.zoom * factor));
  if (Math.abs(next - p.zoom) < 1e-4) return;

  // 鼠标相对舞台中心的偏移；缩放后该点要停在原处 → 反向补偿平移
  const cx = clientX == null ? rect.width / 2 : clientX - rect.left - rect.width / 2;
  const cy = clientY == null ? rect.height / 2 : clientY - rect.top - rect.height / 2;
  const ratio = next / p.zoom;
  p.x = cx - (cx - p.x) * ratio;
  p.y = cy - (cy - p.y) * ratio;
  p.zoom = next;
  p.fit = false;
  applyViewerTransform();
  clampPan();
}

/** 限制平移范围：图比舞台小时居中，比舞台大时不允许拖出空白。 */
function clampPan() {
  const p = state.preview;
  const canvas = p?.canvas;
  if (!canvas) return;
  const body = $('#previewBody');
  const bw = body.clientWidth;
  const bh = body.clientHeight;
  const cw = canvas.offsetWidth * p.zoom;
  const ch = canvas.offsetHeight * p.zoom;
  const maxX = Math.max(0, (cw - bw) / 2);
  const maxY = Math.max(0, (ch - bh) / 2);
  p.x = Math.min(maxX, Math.max(-maxX, p.x));
  p.y = Math.min(maxY, Math.max(-maxY, p.y));
  if (cw <= bw) p.x = 0;
  if (ch <= bh) p.y = 0;
  applyViewerTransform();
}

function zoomBy(factor, clientX, clientY) {
  const p = state.preview;
  if (!p) return;
  const canvas = p.canvas;
  if (canvas) canvas.classList.add('animating');
  zoomAt(factor, clientX, clientY);
  if (canvas) setTimeout(() => canvas.classList.remove('animating'), 180);
}

function setZoom(value, clientX, clientY) {
  const p = state.preview;
  if (!p) return;
  zoomBy(value / p.zoom, clientX, clientY);
}

function fitToWindow() {
  const p = state.preview;
  if (!p) return;
  p.zoom = 1;
  p.fit = true;
  p.x = 0;
  p.y = 0;
  applyViewerTransform();
}

function togglePreviewFull() {
  const overlay = $('#previewOverlay');
  const on = overlay.classList.toggle('is-full');
  const btn = $('#previewFull');
  if (btn) {
    btn.title = on ? '退出全屏（F）' : '全屏（F）';
    btn.textContent = on ? '⛶' : '⛶';
    btn.classList.toggle('active', on);
  }
  // 全屏切换后舞台尺寸变了，重新按新尺寸约束平移
  setTimeout(() => { if (state.preview) { fitToWindow(); } }, 60);
}

/** 跳页：输入框的值收敛到 [1, pages] 再加载。 */
function gotoPage(num) {
  const p = state.preview;
  if (!p || p.loading) return;
  let n = Number(String(num).replace(/[^0-9]/g, ''));
  if (!Number.isFinite(n) || n < 1) n = 1;
  if (n > p.pages) n = p.pages;
  if (n === p.page) { syncPreviewToolbar(); return; }
  p.page = n;
  syncPreviewToolbar();
  loadPreviewImage();
}

/** 绑定舞台上的滚轮 / 拖动 / 双击。只绑一次。 */
let viewerBound = false;
function bindViewer() {
  if (viewerBound) return;
  const body = $('#previewBody');
  const overlay = $('#previewOverlay');
  if (!body || !overlay) return;
  viewerBound = true;

  // 滚轮缩放：ctrl 或普通滚轮都缩放，避免和浏览器滚动打架
  body.addEventListener('wheel', (e) => {
    if (!state.preview) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomBy(factor, e.clientX, e.clientY);
  }, { passive: false });

  // 拖动平移
  //
  // 监听放在 window 上而不是 body 上：pointer capture 在某些浏览器/组合下
  // 仍会派发 pointerleave，导致拖到一半就被 endDrag 掐断（实测只生效几像素）。
  // 用 window 监听 + 记录 pointerId，拖动过程就不会被元素边界影响。
  let drag = null;
  body.addEventListener('pointerdown', (e) => {
    if (!state.preview || e.button !== 0) return;
    if (e.detail > 1) return; // 双击的第二下不启动拖动
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: state.preview.x, oy: state.preview.y };
    body.classList.add('dragging');
    e.preventDefault();
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag || !state.preview || e.pointerId !== drag.id) return;
    state.preview.x = drag.ox + (e.clientX - drag.sx);
    state.preview.y = drag.oy + (e.clientY - drag.sy);
    applyViewerTransform();
  });
  const endDrag = (e) => {
    if (!drag) return;
    if (e && e.pointerId != null && e.pointerId !== drag.id) return;
    drag = null;
    body.classList.remove('dragging');
    if (state.preview) clampPan();
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  window.addEventListener('blur', endDrag);

  // 双击：在 100% 与 200% 之间切换
  body.addEventListener('dblclick', (e) => {
    const p = state.preview;
    if (!p) return;
    if (Math.abs(p.zoom - 1) < 0.02) setZoom(2, e.clientX, e.clientY);
    else fitToWindow();
  });

  // 触屏双指缩放
  let pinch = null;
  body.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2 || !state.preview) return;
    const [a, b] = e.touches;
    pinch = {
      dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      zoom: state.preview.zoom,
      cx: (a.clientX + b.clientX) / 2,
      cy: (a.clientY + b.clientY) / 2,
    };
  }, { passive: true });
  body.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2 || !state.preview) return;
    e.preventDefault();
    const [a, b] = e.touches;
    const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const target = pinch.zoom * (dist / pinch.dist);
    setZoom(target, pinch.cx, pinch.cy);
  }, { passive: false });
  body.addEventListener('touchend', () => { pinch = null; }, { passive: true });

  // 窗口尺寸变化时重新约束
  window.addEventListener('resize', () => { if (state.preview) clampPan(); });
}

function syncPreviewToolbar() {
  const p = state.preview;
  if (!p) return;
  const prev = $('#previewPrev');
  const next = $('#previewNext');
  const input = $('#previewPageInput');
  const total = $('#previewPageTotal');
  if (prev) prev.disabled = p.page <= 1 || p.loading;
  if (next) next.disabled = p.page >= p.pages || p.loading;
  if (total) total.textContent = `/ ${p.pages}`;
  // 输入框只在用户没聚焦时同步，否则打字会被覆盖
  if (input && document.activeElement !== input) input.value = String(p.page);
  const label = $('#previewZoomLabel');
  if (label) label.textContent = `${Math.round((p.zoom || 1) * 100)}%`;
  const full = $('#previewOverlay')?.classList.contains('is-full');
  const fullBtn = $('#previewFull');
  if (fullBtn) {
    fullBtn.title = full ? '退出全屏（F）' : '全屏（F）';
    fullBtn.classList.toggle('active', Boolean(full));
  }
}

function previewGo(delta) {
  const p = state.preview;
  if (!p || p.loading) return;
  gotoPage(p.page + delta);
}

function closePreview() {
  const overlay = $('#previewOverlay');
  overlay.classList.remove('show', 'is-full');
  $('#previewBody').innerHTML = '';
  state.preview = null;
}

function extLabel(name) {
  const m = String(name).match(/\.([a-z0-9]{1,5})$/i);
  return m ? m[1].toUpperCase().slice(0, 4) : 'FILE';
}

function kindLabel(kind) {
  return {
    pdf: 'PDF 文档', image: '图片', text: '纯文本', office: '办公文档',
    postscript: 'PostScript', unknown: '未知格式',
  }[kind] || kind;
}

function updatePrintButton() {
  $('#printBtn').disabled = !(state.files.length && currentPrinter() && !isBusy);
}

let isBusy = false;

/**
 * 上传任务队列。
 *
 * 为什么要有这个：以前进度条是直接 append 到 #fileList 的 DOM 节点，
 * 而 renderFiles() 会 box.innerHTML = '' 重建整个列表——只要这期间
 * 有新文件加入（比如删除前面的件、或另一个上传完成），正在上传的
 * 进度条就被一起清掉，用户看不到「后面那个还在传」。
 *
 * 现在把任务放进 state.uploads，渲染时一并画出来，进度与状态都存在
 * 数据里，任何一次重绘都不会丢。
 * 每一项：{ id, name, size, loaded, status: 'uploading'|'done'|'error', error }
 */
function addUploadTask(file) {
  const task = {
    id: `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name,
    size: file.size,
    loaded: 0,
    status: 'uploading',
    error: '',
  };
  state.uploads.push(task);
  renderFiles();
  return task;
}

function updateUploadTask(task, patch) {
  Object.assign(task, patch);
  renderUploadProgress(task);
}

/** 只更新单个任务对应的 DOM，避免整表重绘导致图片闪烁。 */
function renderUploadProgress(task) {
  const card = document.querySelector(`[data-upload="${task.id}"]`);
  if (!card) { renderFiles(); return; }
  const bar = card.querySelector('.bar > i');
  const pct = task.size ? Math.min(100, Math.round((task.loaded / task.size) * 100)) : 0;
  if (bar) bar.style.width = `${pct}%`;
  const sub = card.querySelector('.sub');
  if (sub) {
    sub.textContent = task.status === 'error'
      ? (task.error || '上传失败')
      : `${fmtBytes(task.size)} · 上传中 ${pct}%`;
  }
  if (task.status === 'error') card.classList.add('failed');
}

/** 单个文件一条 XHR，互不影响：删掉别的文件不会波及自己的进度。 */
function uploadOne(file, task) {
  return new Promise((resolve) => {
    const form = new FormData();
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', withToken(API('upload')));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        task.loaded = e.loaded;
        renderUploadProgress(task);
      }
    };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 400) throw new Error(data.error || `上传失败（HTTP ${xhr.status}）`);
        const got = data.files || [];
        state.files = [...state.files, ...got];
        task.status = 'done';
        state.uploads = state.uploads.filter((t) => t.id !== task.id);
        resolve({ ok: true, files: got });
      } catch (err) {
        task.status = 'error';
        task.error = err.message;
        renderUploadProgress(task);
        resolve({ ok: false, error: err.message });
      }
    };
    xhr.onerror = () => {
      task.status = 'error';
      task.error = '上传中断，请检查网络';
      renderUploadProgress(task);
      resolve({ ok: false, error: task.error });
    };
    xhr.send(form);
  });
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  // 先全部登记，再并行上传——这样「后面的文件」一进来就有自己的卡片
  const tasks = files.map((f) => {
    const task = {
      id: `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: f.name,
      size: f.size,
      loaded: 0,
      status: 'uploading',
      error: '',
    };
    state.uploads.push(task);
    return { file: f, task };
  });
  renderFiles();

  const results = await Promise.all(tasks.map(({ file, task }) => uploadOne(file, task)));
  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const total = ok.reduce((n, r) => n + r.files.length, 0);

  if (total) toast(`已加入 ${total} 个文件`, 'ok');
  if (failed.length) toast(`${failed.length} 个文件上传失败：${failed[0].error}`, 'err');

  // 成功的任务已从 state.uploads 移除；失败项保留供用户看到原因，点×可清除
  renderFiles();
}

/* ---------------- 从 NAS 打开 ------------- */

/**
 * NAS 文件浏览。
 *
 * 权限提示：fnOS 的 /vol1 用的是 Trim-ACL，普通 POSIX ACL 在那里无效，
 * 所以「我的文件」这类目录默认读不到。用户在这一层看到的是明确提示 +
 * 一键授权按钮，而不是一个空白列表。
 */
async function openNas() {
  $('#nasOverlay').classList.add('show');
  state.nas = { path: '', parent: null, entries: [], selected: new Map(), needGrant: false };
  renderNas();
  await nasOpen('');
}

async function nasOpen(target) {
  const list = $('#nasList');
  list.innerHTML = '<div class="nas-empty">加载中…</div>';
  try {
    const q = target ? `?path=${encodeURIComponent(target)}` : '';
    const data = await api(`browse/list${q}`);
    const selected = state.nas?.selected || new Map();
    state.nas = {
      path: data.path || '',
      parent: data.parent || null,
      entries: data.entries || [],
      roots: data.roots || [],
      selected,
      needGrant: Boolean(data.needGrant),
      outOfScope: Boolean(data.outOfScope),
      hint: data.hint || '',
      error: data.error || '',
    };
    renderNas();
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(el('div', { class: 'nas-empty', text: err.message }));
  }
}

function renderNas() {
  const s = state.nas;
  if (!s) return;
  const input = $('#nasInput');
  if (input && document.activeElement !== input) input.value = s.path || '';
  renderNasCrumb(s.path);
  $('#nasUp').disabled = !s.parent;
  $('#nasHint').textContent = s.needGrant
    ? (s.error || '该目录不在已授权范围内')
    : '选择一个或多个文件，或点文件夹进入';

  const list = $('#nasList');
  list.innerHTML = '';

  if (s.needGrant) {
    list.appendChild(el('div', { class: 'nas-grant-note' }, [
      el('div', { text: '请选择打印中心的共享目录，或从本地上传文件。' }),
      el('button', {
        class: 'btn sm', style: 'margin-top:8px',
        text: '重新加载',
        onclick: () => nasOpen(s.path || ''),
      }),
    ]));
  }

  if (!s.entries.length) {
    if (!s.needGrant) {
      if (!s.path && s.hint) {
        list.appendChild(el('div', { class: 'nas-grant-note' }, [
          el('div', { text: s.hint }),
          el('button', { class: 'btn sm', style: 'margin-top:8px', text: '重新加载', onclick: () => nasOpen('') }),
        ]));
      } else {
        list.appendChild(el('div', { class: 'nas-empty', text: '这里没有可打印的文件' }));
      }
    }
    updateNasFoot();
    return;
  }

  for (const e of s.entries) {
    const checked = s.selected.has(e.path);
    const locked = !e.readable && !e.dir;
    const row = el('div', { class: `nas-row${e.dir ? ' dir' : ''}${locked ? ' locked' : ''}` }, [
      e.dir
        ? el('span', { class: 'chk' })
        : el('input', {
            type: 'checkbox',
            checked,
            onchange: (ev) => {
              ev.stopPropagation();
              if (ev.target.checked) s.selected.set(e.path, e);
              else s.selected.delete(e.path);
              updateNasFoot();
            },
          }),
      el('span', { class: 'ico', text: e.dir ? '📁' : '📄' }),
      el('span', { class: 'nm', text: e.name }),
      el('span', { class: 'sz', text: e.dir ? '' : fmtBytes(e.size) }),
    ]);
    if (e.dir) {
      row.addEventListener('click', () => nasOpen(e.path));
    } else if (locked) {
      row.title = '无权读取，可对该文件所在目录授权';
    }
    list.appendChild(row);
  }
  updateNasFoot();
}

/** 面包屑：/vol1/1000/downloads → 位置 › vol1 › 1000 › downloads（每段可点）。 */
function renderNasCrumb(p) {
  const box = $('#nasCrumb');
  if (!box) return;
  box.innerHTML = '';
  if (!p) {
    box.appendChild(el('span', { class: 'seg', text: '选择位置' }));
    return;
  }
  const roots = state.nas?.roots || [];
  const rootHit = roots.find((r) => p === r.path || p.startsWith(`${r.path}/`));
  const base = rootHit ? rootHit.path : '';
  const headLabel = rootHit ? rootHit.label : '位置';
  const headTarget = rootHit ? rootHit.path : '';

  const push = (text, target, isFirst) => {
    if (!isFirst) box.appendChild(el('span', { class: 'sep', text: '›' }));
    box.appendChild(el('span', { class: 'seg', text, onclick: () => nasOpen(target) }));
  };

  push(headLabel, headTarget, true);
  const rest = base ? p.slice(base.length) : p;
  let acc = base;
  const segs = rest.split('/').filter(Boolean);
  segs.forEach((seg, i) => {
    acc = acc ? `${acc}/${seg}` : `/${seg}`;
    const target = acc;
    push(seg, target, i === 0 ? !headTarget : false);
  });
}

function updateNasFoot() {
  const s = state.nas;
  const n = s?.selected?.size || 0;
  $('#nasSelCount').textContent = `已选 ${n}`;
  $('#nasImport').disabled = n === 0;
}

async function nasImportSelected() {
  const s = state.nas;
  if (!s?.selected?.size) return;
  const btn = $('#nasImport');
  btn.disabled = true; btn.textContent = '导入中…';
  const paths = [...s.selected.keys()];
  try {
    const r = await api('browse/import', { method: 'POST', body: { paths } });
    state.files = [...state.files, ...(r.files || [])];
    renderFiles();
    const n = (r.files || []).length;
    if (n) toast(`已从 NAS 加入 ${n} 个文件`, 'ok');
    if (r.skipped?.length) toast(r.skipped.join('；'), 'err');
    $('#nasOverlay').classList.remove('show');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false; btn.textContent = '加入打印列表';
  }
}

/* ---------------- 打印 ---------------- */

function collectOptions() {
  const opts = {
    paper: $('#optPaper').value,
    sides: $('#optSides').value,
    copies: Number($('#optCopies').value) || 1,
    numberUp: Number($('#optNumberUp').value) || 1,
    orientation: $('#optOrientation').value,
    scaling: $('#optScaling').value,
    colorMode: $('#optColor').value,
    quality: $('#optQuality').value,
    pageRanges: $('#optPages').value.trim(),
    mediaSource: $('#optSource').value,
    mediaType: $('#optMediaType').value,
    outputBin: $('#optOutput').value,
    jobSheets: $('#optJobSheets').checked ? 'standard' : 'none',
    title: $('#optTitle').value.trim(),
  };
  // 证件模式只对图片有意义：PDF/Office 是矢量或已排版内容，再走一遍
  // 灰度增强只会破坏原有对比度，所以按文件类型决定要不要发这个参数。
  if ($('#optDocmode').checked && state.files.some((f) => f.kind === 'image')) {
    opts.docmode = 'certificate';
  }
  for (const k of Object.keys(opts)) {
    if (opts[k] === '' || opts[k] === undefined) delete opts[k];
  }
  return opts;
}

async function submitPrint() {
  if (!state.files.length) return toast('请先选择文件', 'err');
  const printer = currentPrinter();
  if (!printer) return toast('请选择打印机', 'err');
  const opts = collectOptions();
  if (!opts.title && state.files.length) opts.title = state.files.map((f) => f.name).join(' + ');

  isBusy = true;
  updatePrintButton();
  const btn = $('#printBtn');
  btn.textContent = '提交中…';
  try {
    const data = await api('print', {
      method: 'POST',
      body: { printer: printer.name, fileIds: state.files.map((f) => f.id), options: opts },
    });
    toast(`已提交：${data.job.title}`, 'ok');
    state.files = [];
    renderFiles();
    $('#optPages').value = '';
    $('#optTitle').value = '';
    await loadJobs();
    // 按钮在顶栏，提交后不跳转的话用户看不出发生了什么，只能等 toast 消失。
    switchTab('jobs');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    isBusy = false;
    btn.textContent = '开始打印';
    updatePrintButton();
  }
}

/* ---------------- 打印机页 ---------------- */

/**
 * 打印机行的“打印测试页”菜单。
 * 第一项沿用应用生成的一页测试页；第二项让打印机执行自己的原生自检。
 */
function printerTestMenu(p) {
  const supported = Boolean(p.nativeTest?.supported);
  const select = el('select', {
    class: 'action-menu-select',
    id: `printerTest-${p.name}`,
    'aria-label': `测试打印机 ${p.name}`,
    onchange: () => {
      const action = select.value;
      // 这是一组动作，不是选项；执行后回到占位文案，避免菜单显示上次动作。
      select.value = '';
      syncDropmenu(select);
      if (action === 'page') printTestPage(p);
      else if (action === 'native') printNativeTestPage(p);
    },
  }, [
    el('option', { value: '', text: '打印测试页', disabled: true, hidden: true }),
    el('option', { value: 'page', text: '打印测试 1 页' }),
    el('option', {
      value: 'native',
      text: '打印机原生打印测试',
      disabled: !supported,
      title: supported ? '发送打印机自带的自检命令' : '当前驱动未提供原生自检命令',
    }),
  ]);
  select.value = '';
  return select;
}

function renderPrinterList() {
  // 已打开的下拉列表会被临时挂到 body 上，重绘前先收回去，避免留下悬空菜单。
  closeDropmenus();
  const box = $('#printerList');
  box.innerHTML = '';
  if (!state.printers.length) {
    box.appendChild(el('div', { class: 'empty' }, [
      el('div', { text: '还没有接入打印机' }),
      el('div', { style: 'margin-top:12px' }, [
        el('button', { class: 'btn primary', text: '添加打印机', onclick: () => openScan(false, 'network') }),
      ]),
    ]));
    return;
  }
  for (const p of state.printers) {
    const isDefault = p.name === state.defaultPrinter;
    const caps = p.capabilities || {};
    const facts = [];
    if (Array.isArray(caps.sides) && caps.sides.includes('two-sided-long-edge')) facts.push('双面');
    if (Array.isArray(caps.colorMode) && caps.colorMode.includes('color')) facts.push('彩色');
    if (Array.isArray(caps.media) && caps.media.length) facts.push(`${caps.media.length} 种纸型`);
    // reasonText 由后端把 printer-state-reasons 翻译好，未识别时退回原始码
    const reason = Array.isArray(p.reasonText) && p.reasonText.length
      ? p.reasonText.join('、')
      : (Array.isArray(p.stateReasons) ? p.stateReasons.filter((r) => r && r !== 'none').join('、') : '');
    // 指示灯跟设备真实状态走：CUPS 队列可能显示 idle，而硬件还在卡纸，
    // 这时候绿灯会让人以为可以打。设备明确停机就亮红灯。
    const devBlocked = !!(p.device && p.device.blocked);
    const tone = devBlocked || p.state === 'stopped' ? 'stopped'
      : (p.state !== 'idle' ? p.state : 'idle');
    const node = el('div', { class: 'printer' }, [
      el('div', { class: `dot ${tone}` }),
      el('div', { class: 'info' }, [
        el('div', { class: 'title' }, [
          el('span', { text: p.name }),
          isDefault ? el('span', { class: 'badge default', text: '默认' }) : null,
          p.state !== 'idle' ? el('span', { class: `badge ${p.state === 'stopped' ? 'err' : 'warn'}`, text: stateLabel(p.state) }) : null,
          devBlocked && p.state === 'idle' ? el('span', { class: 'badge err', text: '设备故障' }) : null,
          !p.accepting ? el('span', { class: 'badge err', text: '拒绝作业' }) : null,
        ]),
        el('div', { class: 'sub', text: [p.model, p.deviceUri, facts.join(' · ')].filter(Boolean).join(' · ') || p.info || '—' }),
        // 卡纸/缺纸这类原因原先只在 CUPS 里，用户从界面上完全看不到，
        // 打印失败时只能拿到"配置不正确"这种误导信息。
        reason ? el('div', {
          class: 'sub reason-warn',
          text: p.deviceMessage ? `当前故障：${reason}（${p.deviceMessage}）` : `当前故障：${reason}`,
        }) : null,
        p.device && p.device.state === 'stopped' && !reason
          ? el('div', { class: 'sub reason-warn', text: '设备侧报告已停机，请检查打印机面板' })
          : null,
      ]),
      el('div', { class: 'actions' }, [
        isDefault ? null : el('button', { class: 'btn sm', text: '设为默认', onclick: () => setDefault(p.name) }),
        printerTestMenu(p),
        el('button', {
          class: 'btn sm',
          text: p.state === 'stopped' ? '恢复' : '暂停',
          onclick: () => controlPrinter(p.name, p.state === 'stopped' ? 'resume' : 'pause'),
        }),
        el('button', { class: 'btn sm danger', text: '移除', onclick: () => removePrinter(p.name) }),
      ]),
    ]);
    box.appendChild(node);
  }
  // 打印机列表是动态重绘的，新出现的 select 需要再次包成自绘下拉。
  initDropmenus();
}

async function setDefault(name) {
  try {
    await api(`printers/${encodeURIComponent(name)}/default`, { method: 'POST' });
    state.defaultPrinter = name;
    toast('已设为默认打印机', 'ok');
    await loadState();
    renderPrinterList();
    renderJobs();
  } catch (err) { toast(err.message, 'err'); }
}

async function controlPrinter(name, action) {
  try {
    await api(`printers/${encodeURIComponent(name)}/control`, { method: 'POST', body: { action } });
    toast(action === 'pause' ? '已暂停' : '已恢复', 'ok');
    await loadState();
    renderPrinterList();
  } catch (err) { toast(err.message, 'err'); }
}

async function removePrinter(name) {
  if (!confirm(`确定移除打印机 ${name}？这会影响系统 CUPS 中的该打印机。`)) return;
  try {
    await api(`printers/${encodeURIComponent(name)}`, { method: 'DELETE' });
    toast('已移除', 'ok');
    await loadState();
    renderPrinterList();
  } catch (err) { toast(err.message, 'err'); }
}

async function printTestPage(p) {
  try {
    const res = await fetch(withToken(API('upload')), { method: 'POST', body: testPageForm(p.name) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '测试页生成失败');
    const file = data.files[0];
    await api('print', {
      method: 'POST',
      body: {
        printer: p.name,
        fileIds: [file.id],
        options: { paper: state.caps?.mediaDefault ? (MEDIA_TO_PAPER[state.caps.mediaDefault] || 'A4') : 'A4', title: '打印中心 · 测试页' },
      },
    });
    toast('测试页已提交', 'ok');
    await loadJobs();
  } catch (err) { toast(err.message, 'err'); }
}

async function printNativeTestPage(p) {
  try {
    await api(`printers/${encodeURIComponent(p.name)}/native-test`, { method: 'POST' });
    toast('原生测试页已提交', 'ok');
    await loadJobs();
  } catch (err) { toast(err.message, 'err'); }
}

function testPageForm(printerName) {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>body{font-family:"Noto Sans CJK SC",sans-serif;padding:18mm;color:#111}
h1{font-size:22pt;margin:0 0 6mm}
.muted{color:#666;font-size:10pt}
table{margin-top:8mm;font-size:11pt;border-collapse:collapse}
td{padding:3mm 6mm 3mm 0;vertical-align:top}
.bar{margin-top:14mm;height:6mm;background:linear-gradient(90deg,#000,#333,#666,#999,#ccc,#fff);border:1px solid #999}
.box{margin-top:8mm;border:1px dashed #999;height:40mm;display:grid;place-items:center;color:#999}
</style></head><body>
<h1>打印中心 · 测试页</h1>
<div class="muted">${new Date().toLocaleString('zh-CN')}</div>
<table>
<tr><td>打印机</td><td><b>${printerName}</b></td></tr>
<tr><td>主机</td><td>${location.host}</td></tr>
<tr><td>纸张</td><td>请确认下方边框四边完整可见</td></tr>
<tr><td>中文渲染</td><td>中文测试：打印中心 飞牛 NAS ＡＢＣ １２３ ａｂｃ</td></tr>
</table>
<div class="bar"></div>
<div class="box">如果四边边框完整，说明纸型与边距设置正确</div>
</body></html>`;
  const form = new FormData();
  form.append('file', new Blob([html], { type: 'text/html' }), 'fnprint-testpage.html');
  return form;
}

/* ---------------- 扫描接入 ---------------- */

/** 扫描弹窗的两种来源：局域网和 USB 直连。 */
function scanModeName(mode = state.scanMode) {
  return mode === 'usb' ? 'USB 打印机' : '局域网打印机';
}

function isUsbCandidate(c) {
  return c?.source === 'usb' || c?.service === 'usb' || c?.services?.includes('usb');
}

function updateScanModeUI() {
  document.querySelectorAll('[data-scan-mode]').forEach((btn) => {
    const active = btn.dataset.scanMode === state.scanMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function renderScanHint() {
  const hint = $('#scanHint');
  if (!hint) return;
  if (!state.scanLoaded) {
    hint.textContent = '正在扫描局域网与 USB 打印机…';
    return;
  }
  const count = state.scanMode === 'usb' ? state.usbPrinters.length : state.candidates.length;
  let extra = '';
  if (state.scanMode === 'usb' && state.usbAvailable === false) {
    extra = ` · USB 访问未启用${state.usbReason ? `：${state.usbReason}` : ''}`;
  } else if (state.scanMode !== 'usb' && state.usbPrinters.length) {
    extra = ` · 另有 USB 直连打印机 ${state.usbPrinters.length} 台`;
  }
  const when = state.scanAt ? ` · 上次扫描 ${new Date(state.scanAt).toLocaleTimeString('zh-CN')}` : '';
  hint.textContent = `发现 ${count} 台${scanModeName()}${extra}${when}`;
}

function switchScanMode(mode) {
  if (mode !== 'network' && mode !== 'usb') return;
  if (state.scanMode === mode) return;
  state.scanMode = mode;
  updateScanModeUI();
  $('#driverPanel')?.classList.remove('show');
  // 首次扫描还没结束时只切显示模式，结果回来后按新模式渲染。
  if (!state.scanLoaded) {
    $('#scanHint').textContent = '正在扫描局域网与 USB 打印机…';
    return;
  }
  renderCandidates();
  renderScanHint();
}

async function openScan(force = false, mode = null) {
  if (mode === 'network' || mode === 'usb') state.scanMode = mode;
  $('#scanOverlay').classList.add('show');
  updateScanModeUI();
  if (!force && state.scanLoaded) {
    renderCandidates();
    renderScanHint();
  } else {
    $('#candidates').innerHTML = '<div class="empty">正在扫描局域网与 USB 打印机…</div>';
    $('#scanHint').textContent = '正在扫描局域网与 USB 打印机…';
    $('#driverPanel')?.classList.remove('show');
  }
  try {
    const data = await api(`discover${force ? '?force=1' : ''}`);
    const all = data.candidates || [];
    state.candidates = all.filter((c) => !isUsbCandidate(c));
    state.usbPrinters = all.filter(isUsbCandidate);
    state.drivers = data.drivers || [];
    state.scanAt = data.scannedAt || 0;
    state.usbAvailable = data.usbAvailable !== false;
    state.usbReason = data.usbReason || '';
    state.scanLoaded = true;
    renderCandidates();
    renderScanHint();
    await fillDriverSelects();
  } catch (err) {
    state.scanLoaded = false;
    $('#candidates').innerHTML = '';
    $('#candidates').appendChild(el('div', { class: 'empty', text: err.message }));
    $('#scanHint').textContent = '扫描失败';
  }
}

/** 驱动下拉：内置通用驱动 + 驱动库里已安装的 PPD */
async function fillDriverSelects() {
  const sel = $('#newModel');
  if (!sel) return;
  let localPpd = state.localPpd;
  if (!localPpd) {
    try {
      const d = await api('drivers');
      state.localPpd = localPpd = d.localPpd || [];
      state.installedDrivers = d.installed || {};
    } catch { localPpd = []; }
  }
  const installed = state.installedDrivers || {};
  const opts = [
    { value: 'auto', label: '自动选择（优先匹配具体型号，失败回退通用驱动）' },
    { value: 'everywhere', label: 'IPP Everywhere（支持 IPP 2.0 的新机型）' },
    // 已安装驱动的 PPD 现在来自 apt 装包后 CUPS 自带的 model 名
    // （drv:///brlaser.drv/br1510.ppd 之类），可以直接交给 lpadmin -m。
    ...localPpd.map((p) => ({ value: p.model, label: `★ ${p.label}（已安装驱动）` })),
    { value: 'drv:///sample.drv/generpcl.ppd', label: 'Generic PCL Laser（多数 HP/兄弟/联想激光机）' },
    { value: 'drv:///sample.drv/generic.ppd', label: 'Generic PostScript（PS 机型）' },
    { value: 'drv:///cupsfilters.drv/pwgrast.ppd', label: 'PWG Raster' },
    { value: 'raw', label: 'Raw（客户端自带格式）' },
    ...state.drivers.filter((d) => !d.model.includes('sample.drv') && !d.model.startsWith('drv:///fnprint')).map((d) => ({ value: d.model, label: d.label })),
  ];
  const current = sel.value;
  fillSelect(sel, opts, current || 'auto');
}

/** 设备列表：每台一行，右侧独立「添加」按钮 */
function renderCandidates() {
  const box = $('#candidates');
  box.innerHTML = '';
  const list = state.scanMode === 'usb' ? state.usbPrinters : state.candidates;
  if (!list.length) {
    let text = '未发现局域网打印机。展开下方「手动填写设备地址」可直接接入，也可以切到「USB 直连」查看 USB 打印机。';
    if (state.scanMode === 'usb') {
      text = state.usbAvailable === false
        ? `USB 打印机暂不可用：${state.usbReason || '当前应用没有 USB 设备访问权限。'}`
        : '未发现 USB 打印机。请确认打印机已开机并通过 USB 直连 NAS，等待几秒后点右上角「重新扫描」。';
    }
    box.appendChild(el('div', { class: 'empty', text }));
    return;
  }
  for (const c of list) {
    const tags = el('div', { class: 'tags' }, [
      isUsbCandidate(c) ? el('span', { class: 'badge ok', text: 'USB' }) : null,
      c.services?.includes('_ipp._tcp') ? el('span', { class: 'badge ok', text: 'IPP' }) : null,
      c.services?.includes('_pdl-datastream._tcp') ? el('span', { class: 'badge', text: '9100' }) : null,
      c.services?.includes('_printer._tcp') ? el('span', { class: 'badge', text: 'LPD' }) : null,
      c.duplex ? el('span', { class: 'badge', text: '双面' }) : null,
      c.color ? el('span', { class: 'badge', text: '彩色' }) : null,
      c.pdl ? el('span', { class: 'badge', text: c.pdl.split(',')[0].slice(0, 16) }) : null,
    ].filter(Boolean));

    const row = el('div', { class: `device${c.installed ? ' added' : ''}` }, [
      el('div', { class: 'icon', text: '🖨' }),
      el('div', { class: 'info' }, [
        el('div', { class: 'name', text: c.title || c.makeModel || '未知打印机' }),
        el('div', {
          class: 'sub',
          text: isUsbCandidate(c)
            ? [c.makeModel, c.serial ? `S/N ${c.serial}` : ''].filter(Boolean).join(' · ')
            : [c.makeModel, c.address].filter(Boolean).join(' · '),
        }),
        tags,
      ]),
      el('div', { class: 'actions' }, [
        // 已接入的设备也给一个驱动入口：换驱动/重装驱动是常见需求，
        // 而且老机器（如 HL-2250DN）必须显式选 drv 才有纸型可选。
        c.installed
          ? el('span', { class: 'badge ok', text: '已接入' })
          : el('button', {
            class: 'btn primary sm',
            text: '添加',
            onclick: (e) => { e.stopPropagation(); openDriverPicker(c); },
          }),
        el('button', {
          class: 'btn ghost sm',
          text: c.installed ? '驱动' : '选驱动',
          title: c.installed ? '为已接入的打印机更换驱动' : '先选驱动再添加',
          onclick: (e) => { e.stopPropagation(); openDriverPicker(c); },
        }),
      ]),
    ]);
    box.appendChild(row);
  }
}

/** 选中某台设备 → 展开驱动选择面板 */
async function openDriverPicker(c) {
  const panel = $('#driverPanel');
  const body = $('#driverPanelBody') || panel;
  panel.classList.add('show');
  body.innerHTML = '';
  $('#driverDeviceName').textContent = c.title || c.makeModel || '';
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const loading = el('div', { class: 'empty', text: '正在分析设备并匹配驱动…' });
  body.appendChild(loading);

  let suggestions = [];
  try {
    const data = await api('drivers/suggest', {
      method: 'POST',
      body: { makeModel: c.makeModel || c.title || '', pdl: c.pdl || '', formats: [] },
    });
    suggestions = data.suggestions || [];
  } catch (err) {
    loading.textContent = `匹配驱动失败：${err.message}`;
    return;
  }
  body.innerHTML = '';

  suggestions = suggestions.map((s) => ({
    ...s,
    selectedModel: s.generic ? s.model : (!s.uncovered && pickPpdFor(c, s.ppds || [])?.model),
  }));

  const rec = suggestions.find((s) => s.selectedModel);
  const coveredCount = suggestions.filter((s) => s.selectedModel && !s.generic).length;
  if (c.source === 'usb') {
    // USB 的 PPD 不能靠 IPP 探测获取，默认让后端按 1284 设备 ID / 型号
    // 自动挑已安装的精确 PPD，找不到再走 PCL/PostScript/PWG/raw 回退链。
    body.appendChild(el('div', { class: 'driver-opt recommended' }, [
      el('div', { class: 'info' }, [
        el('div', { class: 'name' }, [
          el('span', { text: '自动匹配驱动' }),
          el('span', { class: 'badge ok', style: 'margin-left:8px', text: '推荐' }),
        ]),
        el('div', {
          class: 'sub',
          text: '按 USB 设备 ID 匹配已安装的具体型号驱动；匹配不到时依次回退通用 PCL、PostScript、PWG Raster 与 raw。',
        }),
      ]),
      el('button', {
        class: 'btn primary sm',
        text: c.installed ? '更换' : '使用',
        onclick: () => useDriver(c, { name: '自动匹配驱动', selectedModel: 'auto' }),
      }),
    ]));
    body.appendChild(el('div', { class: 'help', style: 'margin:10px 0' }, [
      el('span', {
        text: coveredCount
          ? `驱动库中有 ${coveredCount} 个厂商驱动覆盖此型号。通常直接用上面的自动匹配即可；也可以从下面手动指定。`
          : '驱动库中没有直接覆盖此型号的厂商驱动。自动匹配会先尝试已安装的具体 PPD，再回退通用驱动；也可以在下面手动指定。',
      }),
    ]));
  } else {
    body.appendChild(el('div', { class: 'help', style: 'margin-bottom:10px' }, [
      el('span', {
        text: coveredCount
          ? `推荐驱动：${rec.name}（共 ${coveredCount} 个厂商驱动覆盖此型号）`
          : `未找到覆盖此型号的厂商驱动，建议先用通用驱动（推荐：${rec ? rec.name : 'Generic PCL'}）`,
      }),
    ]));
  }

  for (const s of suggestions) {
    const isRec = s === rec;
    const row = el('div', { class: `driver-opt${isRec ? ' recommended' : ''}${s.uncovered ? ' uncovered' : ''}` }, [
      el('div', { class: 'info' }, [
        el('div', { class: 'name' }, [
          el('span', { text: s.name }),
          isRec ? el('span', { class: 'badge ok', style: 'margin-left:8px', text: '推荐' }) : null,
          s.uncovered ? el('span', { class: 'badge warn', style: 'margin-left:6px', text: '不覆盖此型号' }) : null,
          s.ppds?.length ? el('span', { class: 'badge ok', style: 'margin-left:6px', text: '内置' }) : null,
        ]),
        el('div', { class: 'sub', text: [s.vendor, s.pkg, s.size ? fmtBytes(s.size) : '内置'].filter(Boolean).join(' · ') }),
        el('div', { class: 'sub', text: s.uncovered ? `${s.summary || ''}（${s.why}，强行使用可能打出乱码）` : (s.summary || '') }),
      ]),
      (() => {
        const blocked = !s.selectedModel;
        return el('button', {
          class: isRec && !blocked ? 'btn primary sm' : 'btn sm',
          text: blocked ? '未匹配型号' : '使用',
          disabled: blocked,
          onclick: () => { if (!blocked) useDriver(c, s); },
        });
      })(),
    ]);
    body.appendChild(row);
  }
  body.appendChild(el('div', { class: 'driver-log', id: 'driverLog', style: 'display:none' }));
}

/**
 * 从装出来的 PPD 里挑最贴近设备的那一个。
 * 驱动包常一次给出几十个型号（brlaser 29 个、escpr 586 个），默认取第一个
 * 会装上完全不相干的机型，纸型/分辨率都对不上。
 */
function pickPpdFor(c, list) {
  const hay = `${c.title || ''} ${c.makeModel || ''} ${c.model || ''}`.toLowerCase();
  const norm = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, '');
  const deviceKey = norm(hay);
  let best = null;
  let bestScore = 0;
  for (const p of list) {
    const label = norm(p.label || '');
    if (!label) continue;
    let score = 0;
    // 型号整体出现在设备名里（Brother HL-2270DW ≈ hl2270dw）
    if (deviceKey.includes(label)) score = 100 + label.length;
    else {
      // 退化到型号主干：设备名里任一段连续字母数字命中
      const tokens = (p.label || '').toLowerCase().match(/[a-z]{1,4}-?\d{3,5}[a-z]{0,4}/g) || [];
      for (const t of tokens) {
        const k = norm(t);
        if (k && deviceKey.includes(k)) score = Math.max(score, 50 + k.length);
      }
    }
    if (score > bestScore) { bestScore = score; best = p; }
  }
  return bestScore > 0 ? best : null;
}

/** 比较设备地址时忽略大小写、转义与 CUPS 追加的 interface 参数。 */
function normalizeScanUri(uri) {
  let s = String(uri || '').trim();
  try { s = decodeURIComponent(s); } catch { /* 保持原样 */ }
  return s
    .replace(/([?&])interface=\d+&?/gi, '$1')
    .replace(/\?&/g, '?')
    .replace(/[?&]+$/g, '')
    .toLowerCase();
}

async function useDriver(c, s) {
  const logBox = $('#driverLog');
  logBox.style.display = 'block';
  logBox.textContent = '';

  const write = (line) => {
    logBox.textContent += `${line}\n`;
    logBox.scrollTop = logBox.scrollHeight;
  };

  const model = s.selectedModel;
  write(`使用内置驱动：${s.name}（${model}）`);

  // 已接入的设备：换驱动要作用在现有的队列上，而不是再建一个同型号队列。
  // CUPS 的 `lpadmin -p 名字 -P ppd` 本身就是原地更新，所以只要沿用原队列名。
  let name = suggestName(c.title || c.makeModel || 'printer');
  let uris = (c.uris || []).map((u) => u.uri);
  let isSwitch = false;
  if (c.installed) {
    const hit = (state.printers || []).find((p) => p.deviceUri && uris.some((u) => normalizeScanUri(u) === normalizeScanUri(p.deviceUri)))
      || (state.printers || []).find((p) => c.source === 'usb' && c.serial && /^usb:/i.test(p.deviceUri || '') && normalizeScanUri(p.deviceUri).includes(String(c.serial).toLowerCase()))
      || (state.printers || []).find((p) => (p.deviceUri || '').includes(c.address || '\u0000'));
    if (hit) {
      name = hit.name;
      uris = [hit.deviceUri, ...uris.filter((u) => u !== hit.deviceUri)];
      isSwitch = true;
      write(`为已接入队列 ${hit.name} 更换驱动（${hit.deviceUri}）`);
    }
  }

  let ok = false;
  for (const uri of uris) {
    write(`尝试接入 ${uri} …`);
    try {
      const body = {
        name,
        deviceUri: uri,
        model: model || 'auto',
        info: c.makeModel || '',
        location: '',
        setDefault: $('#newDefault')?.checked !== false,
        shared: true,
      };
      const r = await api('printers', { method: 'POST', body });
      const done = r.printer?.name || name;
      write(`${isSwitch ? '已切换' : '已接入'}：${done}（驱动 ${r.model}）`);
      ok = true;
      toast(`${isSwitch ? '已切换驱动' : '已添加'} ${done}`, 'ok');
      break;
    } catch (err) {
      write(`  ${uri} 失败：${err.message}`);
    }
  }
  if (!ok) {
    write('所有设备地址都未能接入。可在下方「手动填写设备地址」换协议再试。');
    return;
  }
  await loadState();
  await openScan(true);
  renderPrinterList();
  $('#driverPanel').classList.remove('show');
  $('#scanOverlay').classList.remove('show');
}

function suggestName(title) {
  const base = String(title || 'printer')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return base || `printer_${Date.now().toString(36).slice(-4)}`;
}

async function addPrinter() {
  const modelValue = $('#newModel').value;
  const body = {
    name: $('#newName').value.trim(),
    deviceUri: $('#newUri').value.trim(),
    model: modelValue || 'auto',
    info: $('#newInfo').value.trim(),
    location: $('#newLoc').value.trim(),
    setDefault: $('#newDefault').checked,
    shared: true,
  };
  if (!body.name) return toast('请填写打印机名称', 'err');
  if (!body.deviceUri) return toast('请填写设备地址', 'err');
  const btn = $('#scanAdd');
  btn.disabled = true;
  btn.textContent = '接入中…';
  try {
    const data = await api('printers', { method: 'POST', body });
    toast(`已接入 ${body.name}（驱动：${data.model}）`, 'ok');
    $('#scanOverlay').classList.remove('show');
    await loadState();
    renderPrinterList();
    $('#printerSelect').value = body.name;
    syncDropmenu($('#printerSelect'));
    onPrinterChange();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '接入';
  }
}

/* ---------------- 作业 ---------------- */

async function loadJobs() {
  try {
    const data = await api('jobs');
    state.jobs = data.jobs || [];
    state.externalJobs = data.external || [];
    renderJobs();
  } catch (err) {
    $('#jobList').innerHTML = '';
    $('#jobList').appendChild(el('div', { class: 'empty', text: err.message }));
  }
}

const STATUS_LABEL = {
  converting: '转换中', queued: '排队中', printing: '打印中', completed: '已完成',
  failed: '失败', canceled: '已取消', unknown: '状态未知',
};

function renderJobs() {
  const active = state.jobs.filter((j) => ['converting', 'queued', 'printing'].includes(j.status));
  const history = state.jobs.filter((j) => !['converting', 'queued', 'printing'].includes(j.status));

  const box = $('#jobList');
  box.innerHTML = '';
  if (!active.length && !state.externalJobs.length) {
    box.appendChild(el('div', { class: 'empty', text: '队列为空' }));
  }
  for (const j of active) box.appendChild(jobNode(j));
  for (const j of state.externalJobs) {
    box.appendChild(jobNode({
      id: `ext-${j.cupsPrinter}-${j.cupsId}`,
      title: j.title,
      printer: j.cupsPrinter,
      status: j.cupsState === 'processing' ? 'printing' : 'queued',
      user: j.cupsUser,
      pages: j.impressions,
      external: true,
      createdAt: j.createdAt,
      live: j,
    }));
  }

  const hbox = $('#historyList');
  hbox.innerHTML = '';
  if (!history.length) {
    hbox.appendChild(el('div', { class: 'empty', text: '暂无记录' }));
  } else {
    for (const j of history.slice(0, 60)) hbox.appendChild(jobNode(j, true));
  }
}

function jobNode(j, compact = false) {
  const badgeCls = { completed: 'ok', failed: 'err', canceled: 'warn', printing: '', queued: '', converting: 'warn' }[j.status] || '';
  const percent = j.live?.impressions && j.live?.impressionsCompleted
    ? Math.round((j.live.impressionsCompleted / j.live.impressions) * 100)
    : 0;

  const row2 = [
    j.printer,
    j.pages ? `${j.pages} 页` : null,
    j.user,
    fmtTime(j.createdAt),
    j.via === 'direct' ? '直连' : j.via === 'inbox' ? '共享目录' : null,
    j.dropped?.length ? `已忽略：${j.dropped.join('，')}` : null,
  ].filter(Boolean);

  const actions = [];
  if (!compact && !j.external && ['queued', 'printing', 'converting'].includes(j.status)) {
    actions.push(el('button', {
      class: 'btn sm danger', text: '取消',
      onclick: () => cancelJob(j.id),
    }));
  }
  if (compact && j.files?.length) {
    // 历史作业预览：用作业当时保存的打印参数重算，看到的是"当时那么打"的样子
    if (j.files[0].kind && j.files[0].kind !== 'unknown') {
      actions.push(el('button', {
        class: 'btn sm', text: '预览',
        onclick: () => previewHistoryJob(j),
      }));
    }
    actions.push(el('button', {
      class: 'btn sm', text: '重新打印',
      onclick: () => reprint(j),
    }));
  }

  return el('div', { class: 'job' }, [
    el('div', { class: 'row1' }, [
      el('span', { class: 'title', text: j.title || '(无标题)' }),
      el('span', { class: `badge ${badgeCls}`, text: STATUS_LABEL[j.status] || j.status }),
    ]),
    el('div', { class: 'row2' }, row2.map((t) => el('span', { text: String(t) }))),
    j.message ? el('div', { class: 'row2', style: 'margin-top:4px;color:var(--warn)' }, [el('span', { text: j.message })]) : null,
    j.note ? el('div', { class: 'row2', style: 'margin-top:4px' }, [el('span', { text: j.note })]) : null,
    percent > 0 && percent < 100 ? el('div', { class: 'progress' }, [el('i', { style: `width:${percent}%` })]) : null,
    actions.length ? el('div', { class: 'row3' }, actions) : null,
  ]);
}

async function cancelJob(id) {
  try {
    await api(`jobs/${id}/cancel`, { method: 'POST' });
    toast('已取消', 'ok');
    await loadJobs();
  } catch (err) { toast(err.message, 'err'); }
}

async function previewHistoryJob(j) {
  const f = j.files && j.files[0];
  if (!f) return;
  // 作业里存的 options 少两项：printer 在顶层，页码范围可能为空。
  // 补成一个自洽的参数对象，交给预览链路。
  const opts = { ...(j.options || {}), _printer: j.printer };
  await openFilePreview(f, opts);
}

function reprint(job) {
  const files = job.files || [];
  if (!files.length) return toast('原文件已不可用，无法重新打印', 'err');
  const existing = new Set(state.files.map((f) => f.id));
  state.files = [...files.filter((f) => {
    if (existing.has(f.id)) return false;
    existing.add(f.id);
    return true;
  }), ...state.files];
  renderFiles();
  switchTab('print');
  toast('原文件已加入打印列表，请选择打印配置后手动开始打印', 'ok');
}

/* ---------------- 设置 ---------------- */

function renderSettings() {
  const cfg = state.config || {};
  const d = cfg.defaults || {};

  fillSelect($('#defPaper'), Object.entries(PAPER_LABELS).map(([v, l]) => ({ value: v, label: l })), d.paper || 'A4');
  fillSelect($('#defSides'), Object.entries(SIDES_LABELS).map(([v, l]) => ({ value: v, label: l })), d.sides || 'one-sided');
  $('#defCopies').value = d.copies || 1;

  const direct = cfg.direct || {};
  $('#directPort').value = direct.port || 8099;
  $('#directLan').checked = direct.allowLan !== false;
  $('#tokenBox').value = direct.tokenMasked || '';
  $('#directStatus').textContent = direct.enabled ? `已启用 · 端口 ${direct.port}` : '未启用';
  $('#directToggle').textContent = direct.enabled ? '停用直连' : '启用直连';

  const inbox = cfg.inbox || {};
  $('#inboxEnabled').checked = !!inbox.enabled;
  $('#inboxDir').value = inbox.dir || '';
  $('#inboxPoll').value = inbox.pollSeconds || 10;
  $('#inboxKeep').checked = !!inbox.keepOriginal;
  fillSelect($('#inboxPrinter'), [
    { value: '', label: '跟随默认打印机' },
    ...state.printers.map((p) => ({ value: p.name, label: p.name })),
  ], inbox.printer || '');

  const drv = cfg.drivers || {};
  const mUrl = $('#manifestUrl');
  if (mUrl) mUrl.value = drv.manifestUrl || '';

  const gw = $('#gwUrl');
  gw.textContent = `${location.origin}${BASE}`;

  // 直连地址用当前访问主机名推导，避免固定写 NAS-IP 造成误导。
  const host = location.hostname || 'NAS-IP';
  const directHelp = $('#directHelp');
  if (directHelp) {
    const port = direct.port || 8099;
    directHelp.innerHTML = `直连地址：<code>http://${host}:${port}/?token=令牌</code>，首次打开会写入 Cookie。`;
  }
}

/* ---------------- 驱动清单 ---------------- */

async function loadDriverPanel() {
  const box = $('#installedDrivers');
  if (!box) return;
  try {
    const d = await api('drivers');
    state.localPpd = d.localPpd || [];
    state.installedDrivers = d.installed || {};
    renderInstalledDrivers(box, d);
  } catch (err) {
    box.innerHTML = '';
    box.appendChild(el('div', { class: 'empty', text: err.message }));
  }
}

function renderInstalledDrivers(box, d) {
  box.innerHTML = '';
  const inst = d.installed || {};
  const ids = Object.keys(inst);
  if (!ids.length) {
    box.appendChild(el('div', { class: 'empty', text: '暂无历史驱动安装记录。可在添加打印机时选择 CUPS 已有驱动或通用驱动。' }));
  } else {
    for (const id of ids) {
      const info = inst[id];
      box.appendChild(el('div', { class: 'driver-opt' }, [
        el('div', { class: 'info' }, [
          el('div', { class: 'name', text: info.name || id }),
          el('div', { class: 'sub', text: [info.vendor, info.pkg, `${(info.ppds || []).length} 个 PPD`].filter(Boolean).join(' · ') }),
          el('div', { class: 'sub', text: `安装于 ${new Date(info.installedAt).toLocaleString('zh-CN')}` }),
        ]),
      ]));
    }
  }

  const m = d.manifest || {};
  const st = $('#manifestStatus');
  if (st) {
    st.innerHTML = '';
    const okCount = (m.drivers || []).length;
    const cls = m.warning ? 'warn' : 'ok';
    st.appendChild(el('div', { class: `driver-status ${cls}` }, [
      el('div', { text: m.warning || `清单就绪：${okCount} 个厂商驱动，${(m.generics || []).length} 个内置通用驱动。` }),
      el('div', { style: 'margin-top:4px;font-size:11.5px', text: `来源：${m.source || '内置'}${m.fetchedAt ? ` · 拉取于 ${new Date(m.fetchedAt).toLocaleTimeString('zh-CN')}` : ''}` }),
    ]));
  }

  const health = d.health;
  if (health && st) {
    const bad = (health.checks || []).filter((x) => !x.ok && !x.optional);
    if (bad.length) {
      st.appendChild(el('div', { class: 'driver-status bad', style: 'margin-top:8px' }, [
        el('div', { text: '驱动安装环境有问题：' }),
        ...bad.map((x) => el('div', { style: 'margin-top:4px;font-size:11.5px', text: `· ${x.name}：${x.detail || '不可用'}` })),
      ]));
    }
  }
}

async function saveManifestUrl() {
  const url = $('#manifestUrl').value.trim();
  if (url && !/^https?:\/\//i.test(url)) return toast('清单地址需以 http:// 或 https:// 开头', 'err');
  try {
    await api('config', { method: 'PUT', body: { drivers: { manifestUrl: url } } });
    toast('已保存清单地址', 'ok');
    await loadState();
    loadDriverPanel();
  } catch (err) { toast(err.message, 'err'); }
}

async function checkDriverHealth() {
  const st = $('#manifestStatus');
  try {
    const h = await api('drivers/health');
    if (!st) return;
    st.innerHTML = '';
    st.appendChild(el('div', { class: `driver-status ${h.ok ? 'ok' : 'bad'}` }, [
      el('div', { text: h.ok ? '驱动安装环境正常。' : '驱动安装环境有问题：' }),
      ...(h.checks || []).map((c) => el('div', {
        style: 'margin-top:4px;font-size:11.5px',
        text: `${c.ok ? (c.optional ? '–' : '✓') : '✗'} ${c.name}：${c.detail || ''}`,
      })),
    ]));
  } catch (err) { toast(err.message, 'err'); }
}

async function saveDefaults() {
  try {
    await api('config', {
      method: 'PUT',
      body: { defaults: { paper: $('#defPaper').value, sides: $('#defSides').value, copies: Number($('#defCopies').value) || 1 } },
    });
    toast('已保存', 'ok');
    await loadState();
  } catch (err) { toast(err.message, 'err'); }
}

async function toggleDirect() {
  const enabled = !(state.config?.direct?.enabled);
  const port = Number($('#directPort').value) || 8099;
  const allowLan = $('#directLan').checked;
  try {
    const data = await api('direct', { method: 'POST', body: { enabled, port, allowLan } });
    state.config = { ...state.config, direct: { ...state.config.direct, enabled, port } };
    state.config.direct = data.config.direct;
    $('#directStatus').textContent = data.listen ? `已启用 · 监听 0.0.0.0:${data.listen.port}` : '未启用';
    $('#directToggle').textContent = enabled ? '停用直连' : '启用直连';
    toast(enabled ? `直连已启用：http://NAS-IP:${port}/` : '直连已停用', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

async function resetToken() {
  if (!confirm('重置后旧令牌立即失效，已登录的直连浏览器需要重新输入。继续？')) return;
  try {
    const data = await api('token/reset', { method: 'POST' });
    $('#tokenBox').value = data.token;
    toast('令牌已重置，请复制保存', 'ok');
  } catch (err) { toast(err.message, 'err'); }
}

async function showToken() {
  try {
    const data = await api('config?reveal=1');
    const t = data.config.direct.token;
    if (t) {
      $('#tokenBox').value = t;
      toast('完整令牌已显示，请勿外传', 'ok');
    } else {
      $('#tokenBox').value = data.config.direct.tokenMasked || '';
      toast('当前账号无权查看完整令牌（需管理员）', 'err');
    }
  } catch (err) { toast(err.message, 'err'); }
}

async function saveInbox() {
  const body = {
    enabled: $('#inboxEnabled').checked,
    dir: $('#inboxDir').value.trim(),
    pollSeconds: Number($('#inboxPoll').value) || 10,
    keepOriginal: $('#inboxKeep').checked,
    printer: $('#inboxPrinter').value,
  };
  if (body.enabled && !body.dir) return toast('请填写监视目录', 'err');
  try {
    await api('inbox', { method: 'POST', body });
    toast('已保存', 'ok');
    await loadState();
    renderSettings();
  } catch (err) { toast(err.message, 'err'); }
}

async function scanInbox() {
  try {
    const data = await api('inbox/scan', { method: 'POST' });
    toast(`扫描 ${data.scanned} 个文件，投递 ${data.printed} 个${data.note ? `（${data.note}）` : ''}`, 'ok');
    await loadJobs();
  } catch (err) { toast(err.message, 'err'); }
}

async function loadLogs() {
  try {
    const data = await api('logs?lines=150');
    $('#logBox').textContent = data.log || '（暂无日志）';
    $('#logBox').scrollTop = $('#logBox').scrollHeight;
  } catch (err) {
    $('#logBox').textContent = err.message;
  }
}

/* ---------------- 视图切换 ---------------- */

let currentView = 'print';

function switchTab(view) {
  currentView = view;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  syncPrintButton();
  if (view === 'jobs') loadJobs();
  if (view === 'printers') renderPrinterList();
  if (view === 'settings') { renderSettings(); loadDriverPanel(); loadLogs(); }
}

/**
 * 提交按钮只在「打印」页出现。
 * 它现在在顶栏，任何页面都点得到；在队列/设置页点它会让用户以为在操作当前页，
 * 实际是把打印页里残留的文件提交出去，很容易误触。
 */
function syncPrintButton() {
  const btn = $('#printBtn');
  if (!btn) return;
  const onPrintView = currentView === 'print';
  btn.hidden = !onPrintView;
  if (!isBusy) btn.textContent = '开始打印';
}

/* ---------------- 事件绑定 ---------------- */

function bind() {
  initDropmenus();
  $$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.view)));

  $('#refreshBtn').addEventListener('click', async () => {
    try { await loadState(); renderPrinterList(); await loadJobs(); toast('已刷新'); }
    catch (err) { toast(err.message, 'err'); }
  });

  const dz = $('#dropzone');
  const input = $('#fileInput');

  // 点空白区域也能开选择器，但点按钮时不重复触发（按钮自己处理）
  dz.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    input.click();
  });
  input.addEventListener('change', () => { uploadFiles(input.files); input.value = ''; });

  $('#browseBtn').addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
  $('#nasBtn').addEventListener('click', (e) => { e.stopPropagation(); openNas(); });

  for (const ev of ['dragenter', 'dragover']) {
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); });
  }
  dz.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
  });

  // 整页拖放
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    if (e.target.closest('#dropzone')) return;
    e.preventDefault();
    if (e.dataTransfer?.files?.length) {
      switchTab('print');
      uploadFiles(e.dataTransfer.files);
    }
  });

  $('#fetchBtn').addEventListener('click', async () => {
    const url = $('#urlInput').value.trim();
    if (!url) return toast('请输入网址', 'err');
    const btn = $('#fetchBtn');
    btn.disabled = true; btn.textContent = '拉取中…';
    try {
      const data = await api('fetch', { method: 'POST', body: { url } });
      state.files = [...state.files, ...data.files];
      renderFiles();
      $('#urlInput').value = '';
      toast('已加入列表', 'ok');
    } catch (err) { toast(err.message, 'err'); }
    finally { btn.disabled = false; btn.textContent = '拉取并加入列表'; }
  });

  $('#printerSelect').addEventListener('change', onPrinterChange);
  $('#printBtn').addEventListener('click', submitPrint);
  $('#scanBtn').addEventListener('click', () => openScan(false, 'network'));
  document.querySelectorAll('[data-scan-mode]').forEach((btn) => {
    btn.addEventListener('click', () => switchScanMode(btn.dataset.scanMode));
  });
  $('#scanRefresh')?.addEventListener('click', () => openScan(true));
  $('#scanClose').addEventListener('click', () => $('#scanOverlay').classList.remove('show'));
  $('#previewClose').addEventListener('click', closePreview);
  $('#previewOverlay').addEventListener('click', (e) => {
    if (e.target.id === 'previewOverlay') closePreview();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#previewOverlay').classList.contains('show')) closePreview();
    // 预览打开时用左右方向键翻页
    if (state.preview && $('#previewOverlay').classList.contains('show')) {
      // 输入框里按方向键是移动光标，不要抢
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
      if (!typing) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); previewGo(-1); }
        if (e.key === 'ArrowRight') { e.preventDefault(); previewGo(1); }
        if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(ZOOM_STEP); }
        if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(1 / ZOOM_STEP); }
        if (e.key === '0') { e.preventDefault(); fitToWindow(); }
        if (e.key === 'f' || e.key === 'F') { e.preventDefault(); togglePreviewFull(); }
      }
    }
  });
  $('#previewPrev').addEventListener('click', () => previewGo(-1));
  $('#previewNext').addEventListener('click', () => previewGo(1));
  $('#previewZoomIn').addEventListener('click', () => zoomBy(ZOOM_STEP));
  $('#previewZoomOut').addEventListener('click', () => zoomBy(1 / ZOOM_STEP));
  $('#previewZoomLabel').addEventListener('click', () => setZoom(1));
  $('#previewFit').addEventListener('click', fitToWindow);
  $('#previewFull').addEventListener('click', togglePreviewFull);
  const pageInput = $('#previewPageInput');
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); gotoPage(pageInput.value); pageInput.blur(); }
    if (e.key === 'Escape') { e.preventDefault(); pageInput.value = String(state.preview?.page || 1); pageInput.blur(); }
  });
  pageInput.addEventListener('blur', () => {
    if (state.preview) pageInput.value = String(state.preview.page);
  });
  bindViewer();
  $('#previewImposed').addEventListener('change', () => {
    if (!state.preview) return;
    state.preview.imposed = $('#previewImposed').checked;
    state.preview.page = 1;
    syncPreviewToolbar();
    loadPreviewImage();
  });

  // 证件模式勾选后立刻重算预览：这个开关改的是图像本身，
  // 不重算的话用户看不到任何变化，会以为没生效。
  $('#optDocmode').addEventListener('change', () => {
    if (!state.preview) return;
    state.preview.page = 1;
    loadPreviewImage();
  });

  // 打印参数面板折叠（记住选择，下次打开保持）
  const optToggle = $('#optToggle');
  const optBody = $('#optBody');
  const setCollapsed = (v) => {
    state.optCollapsed = v;
    optBody.classList.toggle('collapsed', v);
    optToggle.textContent = v ? '展开' : '收起';
    optToggle.setAttribute('aria-expanded', String(!v));
    try { localStorage.setItem('fnprint_opt_collapsed', v ? '1' : '0'); } catch { /* 忽略 */ }
  };
  optToggle.addEventListener('click', () => setCollapsed(!state.optCollapsed));
  setCollapsed(localStorage.getItem('fnprint_opt_collapsed') === '1');

  // NAS 浏览
  $('#nasClose').addEventListener('click', () => $('#nasOverlay').classList.remove('show'));
  $('#nasOverlay').addEventListener('click', (e) => {
    if (e.target.id === 'nasOverlay') $('#nasOverlay').classList.remove('show');
  });
  $('#nasUp').addEventListener('click', () => {
    if (state.nas?.parent) nasOpen(state.nas.parent);
  });
  const nasInputEl = $('#nasInput');
  if (nasInputEl) {
    nasInputEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const v = nasInputEl.value.trim();
      if (!v) return;
      nasOpen(v.startsWith('/') ? v : `/${v}`);
    });
  }
  $('#nasImport').addEventListener('click', nasImportSelected);
  $('#scanAdd').addEventListener('click', addPrinter);
  $('#jobsRefresh').addEventListener('click', loadJobs);

  $('#saveDefaults').addEventListener('click', saveDefaults);
  $('#manifestSave').addEventListener('click', saveManifestUrl);
  $('#manifestCheck').addEventListener('click', checkDriverHealth);
  $('#manifestRefresh').addEventListener('click', () => { loadDriverPanel(true); });
  $('#directToggle').addEventListener('click', toggleDirect);
  $('#tokenReset').addEventListener('click', resetToken);
  $('#tokenShow').addEventListener('click', showToken);
  $('#inboxSave').addEventListener('click', saveInbox);
  $('#inboxScan').addEventListener('click', scanInbox);
  $('#logRefresh').addEventListener('click', loadLogs);

  $('#loginBtn').addEventListener('click', doLogin);
  $('#loginToken').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });

  // 作业状态轮询：本应用有活跃作业时 3s，否则 8s
  let pollTimer = null;
  const schedulePoll = () => {
    clearTimeout(pollTimer);
    const active = state.jobs.some((j) => ['converting', 'queued', 'printing'].includes(j.status));
    pollTimer = setTimeout(async () => {
      if (state.reachable) {
        try {
          await loadJobs();
          if (!$('#view-printers').classList.contains('active')) { /* 只在队列页刷新详情 */ }
        } catch { /* 忽略 */ }
      }
      schedulePoll();
    }, active ? 3000 : 8000);
  };
  schedulePoll();
}

/* ---------------- 启动 ---------------- */

async function boot() {
  try {
    await loadState();
    renderPrinterList();
    renderSettings();
    renderFiles();
    await loadJobs();
    if (state.config?.direct?.enabled === false && location.pathname.includes('token')) {
      // 直连已关闭，没什么要做的，网关访问依然可用
    }
  } catch (err) {
    if (!String(err.message).includes('令牌')) {
      $('#cupsPill').className = 'pill bad';
      $('#cupsPill').querySelector('span').textContent = '连接失败';
      toast(err.message, 'err');
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  bind();
  boot();
});
