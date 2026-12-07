// 文件 → PDF 转换。打印机只接受固定几种 PDL，统一用 PDF 入队，
// 让 CUPS 的滤镜链处理设备相关的光栅化。
//
// 覆盖：
//   PDF/PS/EPS  → ghostscript（可选适配纸型、灰度、旋转）
//   图片        → Pillow（python3，单页或多页，按纸型等比缩放居中）
//   Office/HTML → LibreOffice headless（可写 HOME + 独立 UserInstallation）
//   纯文本      → 自己拼 HTML 再交给 LibreOffice（texttopdf 对中文不可用）

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const BIN = {
  gs: '/bin/gs',
  pdfinfo: '/bin/pdfinfo',
  pdftoppm: '/bin/pdftoppm',
  pdftotext: '/bin/pdftotext',
  soffice: '/bin/soffice',
  python3: '/bin/python3',
  pdftopdf: '/usr/lib/cups/filter/pdftopdf',
};

export class ConvertError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'ConvertError';
    this.detail = detail;
  }
}

export function run(cmd, args, { timeout = 180000, env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8', ...process.env, ...(env || {}) },
    }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, stdout: stdout || '', stderr: stderr || err.message, code: err.code });
      else resolve({ ok: true, stdout: stdout || '', stderr: stderr || '', code: 0 });
    });
  });
}

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.heic', '.heif']);
const OFFICE_EXT = new Set([
  '.doc', '.docx', '.odt', '.rtf', '.txt', '.csv', '.tsv',
  '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp', '.html', '.htm', '.xhtml', '.wps', '.et', '.dps',
]);
const PDF_EXT = new Set(['.pdf']);
const PS_EXT = new Set(['.ps', '.eps']);

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.ps': 'application/postscript',
  '.eps': 'application/postscript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.wps': 'application/vnd.ms-works',
  '.et': 'application/vnd.ms-excel',
  '.dps': 'application/vnd.ms-powerpoint',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xhtml': 'application/xhtml+xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
};

export function extOf(file) {
  return path.extname(String(file || '')).toLowerCase();
}

export function kindOf(file) {
  const ext = extOf(file);
  if (PDF_EXT.has(ext)) return 'pdf';
  if (PS_EXT.has(ext)) return 'postscript';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (ext === '.txt' || ext === '.csv' || ext === '.tsv' || ext === '.log' || ext === '.md') return 'text';
  if (OFFICE_EXT.has(ext)) return 'office';
  return 'unknown';
}

export function mimeOf(file) {
  return MIME_BY_EXT[extOf(file)] || 'application/octet-stream';
}

/** 纸张名 → 毫米尺寸。CUPS 的 media 名与 gs 的 PAPERSIZE 名都要能对上。 */
export const PAPER_MM = {
  A0: [841, 1189], A1: [594, 841], A2: [420, 594], A3: [297, 420], A4: [210, 297],
  A5: [148, 210], A6: [105, 148], B4: [250, 353], B5: [176, 250], B6: [125, 176],
  Letter: [215.9, 279.4], Legal: [215.9, 355.6], Tabloid: [279.4, 431.8],
  '11x17': [279.4, 431.8], Executive: [184.15, 266.7], Statement: [139.7, 215.9],
  '4x6': [101.6, 152.4], '5x7': [127, 177.8], '3x5': [76.2, 127], '10x14': [254, 355.6],
  C5: [162, 229], DL: [110, 220], Monarch: [98.4, 190.5], Com10: [104.8, 241.3],
};

/** 把 CUPS media 名（iso_a4_210x297mm 等）归一成纸张键。 */
export function mediaToPaper(media) {
  const s = String(media || '').toLowerCase();
  if (!s) return null;
  const direct = {
    'iso_a4_210x297mm': 'A4', 'iso_a3_297x420mm': 'A3', 'iso_a5_148x210mm': 'A5',
    'iso_a6_105x148mm': 'A6', 'iso_a0_841x1189mm': 'A0', 'iso_a1_594x841mm': 'A1',
    'iso_a2_420x594mm': 'A2', 'iso_b4_250x353mm': 'B4', 'iso_b5_176x250mm': 'B5',
    'iso_b6_125x176mm': 'B6', 'iso_c5_162x229mm': 'C5', 'iso_dl_110x220mm': 'DL',
    'na_letter_8.5x11in': 'Letter', 'na_legal_8.5x14in': 'Legal',
    'na_tabloid_11x17in': 'Tabloid', 'na_executive_7.25x10.5in': 'Executive',
    'na_statement_5.5x8.5in': 'Statement', 'na_index-4x6_4x6in': '4x6',
    'na_index-5x7_5x7in': '5x7', 'na_index-3x5_3x5in': '3x5',
    'na_ledger_11x17in': 'Tabloid', 'na_number-10_4.125x9.5in': 'Com10',
    'na_monarch_3.875x7.5in': 'Monarch',
  };
  if (direct[s]) return direct[s];
  if (/^a[0-6]$/.test(s)) return s.toUpperCase();
  if (/^b[4-6]$/.test(s)) return s.toUpperCase();
  if (s === 'letter') return 'Letter';
  if (s === 'legal') return 'Legal';
  return null;
}

function paperSizeArgs(paper) {
  const key = mediaToPaper(paper) || paper;
  const mm = PAPER_MM[key];
  if (!mm) return null;
  const pt = (v) => Math.round((v / 25.4) * 72);
  return { width: pt(mm[0]), height: pt(mm[1]), key };
}

/**
 * 把任意文件转成 PDF。
 * @param {string} src 源文件
 * @param {string} workDir 工作目录（放中间产物）
 * @param {{paper?:string, grayscale?:boolean, rotate?:number, fit?:boolean, title?:string}} opts
 * @returns {Promise<{pdf:string, pages:number, kind:string, note:string}>}
 */
export async function toPdf(src, workDir, opts = {}) {
  if (!fs.existsSync(src)) throw new ConvertError('源文件不存在');
  const kind = kindOf(src);
  fs.mkdirSync(workDir, { recursive: true });
  const stem = path.basename(src, path.extname(src)).slice(0, 60) || 'document';
  const out = path.join(workDir, `${stem}.pdf`);

  let pdf = null;
  let note = '';
  switch (kind) {
    case 'pdf':
      pdf = src;
      note = 'PDF 原样入队';
      break;
    case 'postscript': {
      const r = await gsConvert(src, out, opts);
      if (!r.ok) throw new ConvertError('PostScript 转 PDF 失败', r.stderr);
      pdf = out; note = 'Ghostscript 转换';
      break;
    }
    case 'image': {
      const r = await imagesToPdf([src], out, opts);
      if (!r.ok) throw new ConvertError('图片转 PDF 失败', r.stderr);
      pdf = out;
      note = opts.docmode === 'certificate'
        ? '证件优化（压白底 + 提对比 + 锐化，300dpi）'
        : 'Pillow 排版';
      break;
    }
    case 'text': {
      const r = await textToPdf(src, out, workDir, opts);
      if (!r.ok) throw new ConvertError('纯文本转 PDF 失败', r.stderr);
      pdf = out; note = '文本经 LibreOffice 排版（保留 UTF-8）';
      break;
    }
    case 'office': {
      const r = await officeToPdf(src, out, workDir);
      if (!r.ok) throw new ConvertError('文档转 PDF 失败', r.stderr);
      pdf = out; note = 'LibreOffice 转换';
      break;
    }
    default:
      throw new ConvertError(`不支持的文件类型：${extOf(src) || '未知'}`);
  }

  // 纸型/灰度/旋转在 PDF 层统一处理，减少设备端差异。
  const needAdjust = opts.paper || opts.grayscale || opts.rotate;
  let finalPdf = pdf;
  if (needAdjust) {
    const adjusted = path.join(workDir, `${stem}.print.pdf`);
    const r = await gsAdjust(pdf, adjusted, opts);
    if (r.ok) {
      finalPdf = adjusted;
    } else {
      note += `（纸型适配失败：${(r.stderr || '').split('\n')[0]}）`;
    }
  }

  const info = await pdfInfo(finalPdf);
  return { pdf: finalPdf, pages: info.pages, pageSize: info.size, kind, note };
}

/** 合并多个 PDF 为一个（多文件一次打印）。 */
export async function mergePdfs(pdfs, outPath) {
  if (pdfs.length === 1) {
    fs.copyFileSync(pdfs[0], outPath);
    return outPath;
  }
  const args = ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', `-sOutputFile=${outPath}`, ...pdfs];
  const r = await run(BIN.gs, args, { timeout: 300000 });
  if (!r.ok) throw new ConvertError('合并 PDF 失败', r.stderr);
  return outPath;
}

async function gsConvert(src, out, opts) {
  const args = ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', `-sOutputFile=${out}`];
  if (opts.grayscale) args.push('-sColorConversionStrategy=Gray', '-dProcessColorModel=/DeviceGray');
  args.push(src);
  return run(BIN.gs, args);
}

async function gsAdjust(src, out, opts) {
  const args = ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', `-sOutputFile=${out}`];
  const size = opts.paper ? paperSizeArgs(opts.paper) : null;
  if (size) {
    args.push('-dFIXEDMEDIA', '-dPDFFitPage', `-dDEVICEWIDTHPOINTS=${size.width}`, `-dDEVICEHEIGHTPOINTS=${size.height}`);
  }
  if (opts.grayscale) args.push('-sColorConversionStrategy=Gray', '-dProcessColorModel=/DeviceGray');
  if (opts.rotate === 90 || opts.rotate === 180 || opts.rotate === 270) {
    args.push(`-c`, `<</Orientation ${opts.rotate}>> setpagedevice`, '-f');
  }
  args.push(src);
  return run(BIN.gs, args, { timeout: 300000 });
}

export async function pdfPageCount(pdf) {
  return pdfInfo(pdf);
}

async function pdfInfo(pdf) {
  const r = await run(BIN.pdfinfo, [pdf], { timeout: 30000 });
  if (!r.ok) return { pages: 0, size: '' };
  const pages = Number((r.stdout.match(/^Pages:\s+(\d+)/m) || [])[1] || 0);
  const size = (r.stdout.match(/^Page size:\s+(.+)$/m) || [])[1] || '';
  return { pages, size: size.trim() };
}

const IMAGE_SCRIPT = String.raw`
import sys, json
from PIL import Image

spec = json.loads(sys.argv[1])
target_w_mm, target_h_mm = spec["width"], spec["height"]
margin_mm = spec.get("margin", 6)
dpi = spec.get("dpi", 150)
srcs = spec["sources"]
out = spec["out"]
docmode = spec.get("docmode") or ""

MM = 25.4
pw = int(round(target_w_mm / MM * dpi))
ph = int(round(target_h_mm / MM * dpi))
margin = int(round(margin_mm / MM * dpi))

# 证件类输入（身份证/银行卡/护照）的专门处理。
# 这类图通常是手机翻拍件：底纹是 220~245 的浅灰蓝，光照不均，边缘偏软。
# 直接送激光打印机有两个后果：
#   1. 浅底纹在半色调里落成稀疏墨点 → 整张灰蒙蒙，看起来"特别黑"
#   2. 150dpi 嵌图被 600dpi 引擎放大 4 倍 → 笔画发虚，看起来"模糊"
# 处理顺序按影响从大到小排：先抹平光照，再压白点，最后锐化。
if docmode == "certificate":
    import numpy as np
    from PIL import ImageFilter

    def _flatten(im):
        g = im.convert("L")
        a = np.asarray(g).astype(np.float32)
        # 光照不均：用大半径模糊估背景亮度，除回去。
        # 半径取图宽的 1/8，比证件本身大，不会被内容带偏。
        r = max(20, int(im.width / 8))
        bg = np.asarray(g.filter(ImageFilter.GaussianBlur(radius=r))).astype(np.float32)
        bg[bg < 8] = 8
        a = np.clip(a / bg * 205.0, 0, 255)
        return a

    def _levels(a):
        # 白点压到 208：证件底纹、纸黄、反光统统打纯白，不给半色调留噪点。
        # 黑点放在 42：文字本来就在 30 以下，压完更实，同时保住照片暗部层次。
        a = np.clip((a - 42.0) * (255.0 / (208.0 - 42.0)), 0, 255)
        # 软阈值把"接近白"直接打纯白。光照均匀化会把部分区域除到 255 以上，
        # 锐化之后那些边界会变成稀疏噪点（实测整块斑驳）。232 以上直接归零，
        # 下方留 12 级过渡带，避免出现生硬的白色轮廓线。
        hi = 232.0
        a[a > hi] = 255.0
        band = (a > hi - 12) & (a <= hi)
        a[band] = hi + (a[band] - (hi - 12)) * (255.0 - hi) / 12.0
        return a

    def _unsharp(im):
        # 翻拍件边缘偏软；radius 小一点只提局部对比，不产生白边。
        return im.filter(ImageFilter.UnsharpMask(radius=1.5, percent=150, threshold=2))

frames = []
for src in srcs:
    im = Image.open(src)
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        bg = Image.new("RGB", im.size, (255, 255, 255))
        bg.paste(im, mask=im.split()[-1])
        im = bg
    else:
        im = im.convert("RGB")
    if docmode == "certificate":
        a = _levels(_flatten(im))
        im = _unsharp(Image.fromarray(a.astype(np.uint8), "L").convert("RGB"))
    frames.append(im)

pages = []
for im in frames:
    box_w = max(1, pw - 2 * margin)
    box_h = max(1, ph - 2 * margin)
    scale = min(box_w / im.width, box_h / im.height)
    nw, nh = max(1, int(im.width * scale)), max(1, int(im.height * scale))
    resized = im.resize((nw, nh), Image.LANCZOS)
    page = Image.new("RGB", (pw, ph), (255, 255, 255))
    page.paste(resized, ((pw - nw) // 2, (ph - nh) // 2))
    pages.append(page)

pages[0].save(out, "PDF", resolution=dpi, save_all=True, append_images=pages[1:])
print(json.dumps({"pages": len(pages)}))
`;

async function imagesToPdf(srcs, out, opts) {
  const paper = opts.paper || 'A4';
  const size = paperSizeArgs(paper) || { width: 595, height: 842 };
  const mm = PAPER_MM[mediaToPaper(paper) || paper] || [210, 297];
  // 证件模式把内嵌图提到 300dpi：600dpi 引擎会按 2x 插值，笔画仍然利落；
  // 150dpi 要被放大 4 倍，边缘必然发虚。实际占用只多几百 KB，不心疼。
  const dpi = opts.dpi ?? (opts.docmode === 'certificate' ? 300 : 150);
  const spec = {
    width: mm[0], height: mm[1],
    margin: opts.marginMm ?? (opts.docmode === 'certificate' ? 12 : 6),
    dpi,
    docmode: opts.docmode || '',
    sources: srcs,
    out,
  };
  return run(BIN.python3, ['-c', IMAGE_SCRIPT, JSON.stringify(spec)], { timeout: 180000 });
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function textToPdf(src, out, workDir, opts) {
  const raw = fs.readFileSync(src);
  let text = raw.toString('utf8');
  if (text.includes('\uFFFD')) {
    // 不是 UTF-8，按 GB18030 再试（中文环境常见）
    try {
      text = new TextDecoder('gb18030', { fatal: false }).decode(raw);
    } catch { /* 保留 utf8 结果 */ }
  }
  const css = [
    '@page { size: ' + (opts.paper || 'A4') + '; margin: 12mm 12mm 12mm 12mm; }',
    'html,body{margin:0;padding:0;}',
    'body{font-family:"Noto Sans CJK SC","Noto Sans CJK JP","Source Han Sans SC",sans-serif;',
    'font-size:11pt;line-height:1.55;color:#000;}',
    'pre{white-space:pre-wrap;word-wrap:break-word;font-family:"Noto Sans Mono CJK SC","DejaVu Sans Mono",monospace;',
    'font-size:10pt;line-height:1.5;margin:0;}',
  ].join('');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(path.basename(src))}</title><style>${css}</style></head><body><pre>${escapeHtml(text)}</pre></body></html>`;
  const htmlPath = path.join(workDir, `text-${Date.now()}.html`);
  fs.writeFileSync(htmlPath, html, 'utf8');
  try {
    return await officeToPdf(htmlPath, out, workDir);
  } finally {
    try { fs.unlinkSync(htmlPath); } catch { /* 忽略 */ }
  }
}

async function officeToPdf(src, out, workDir) {
  const outDir = path.dirname(out);
  const profile = path.join(workDir, `.lo-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  const ext = path.extname(src).toLowerCase();
  const args = [
    `-env:UserInstallation=file://${profile}`,
    '--headless', '--norestore', '--nolockcheck', '--nodefault', '--nofirststartwizard',
  ];
  // HTML 用默认的 writer_pdf_Export 管道会多出一张空白首页（LibreOffice 的
  // Web/Writer 文档模型差异），显式指定 StarWriter 过滤器可消除该页。
  if (ext === '.html' || ext === '.htm' || ext === '.xhtml') {
    args.push('--infilter=HTML (StarWriter)');
  }
  args.push('--convert-to', 'pdf:writer_pdf_Export', '--outdir', outDir, src);
  const r = await run(BIN.soffice, args, {
    timeout: 240000,
    // LibreOffice 需要可写 HOME，否则 UserInstallation 初始化失败
    env: { HOME: workDir, TMPDIR: workDir, XDG_CACHE_HOME: path.join(workDir, '.cache') },
  });
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 忽略 */ }
  if (!r.ok) return r;
  const produced = path.join(outDir, `${path.basename(src, path.extname(src))}.pdf`);
  if (produced !== out && fs.existsSync(produced)) fs.renameSync(produced, out);
  if (!fs.existsSync(out)) return { ok: false, stderr: 'LibreOffice 未生成 PDF' };

  // 兜底：若首页确实为空白（无任何文字与图形），直接丢弃。
  const trimmed = await dropLeadingBlankPage(out, workDir);
  return { ok: true, stdout: r.stdout, stderr: r.stderr, trimmed };
}

/** 删除 PDF 开头的空白页（仅当首页无文字时）。 */
async function dropLeadingBlankPage(pdf, workDir) {
  try {
    const info = await pdfInfo(pdf);
    if (!info.pages || info.pages < 2) return false;
    const text = await run(BIN.pdftotext, ['-f', '1', '-l', '1', '-layout', pdf, '-'], { timeout: 30000 });
    const content = (text.stdout || '').replace(/[\s\f\u0000]/g, '');
    if (content.length > 0) return false;
    // 用 Ghostscript 只保留第 2 页起的部分
    const out = `${pdf}.trim.pdf`;
    const r = await run(BIN.gs, [
      '-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite',
      '-dFirstPage=2', `-sOutputFile=${out}`, pdf,
    ], { timeout: 120000 });
    if (!r.ok || !fs.existsSync(out)) return false;
    fs.renameSync(out, pdf);
    return true;
  } catch {
    return false;
  }
}

/** 生成缩略图（PNG），用于 UI 预览。 */
/**
 * 用 CUPS 自己的 pdftopdf 滤镜生成「打印后会是什么样」的 PDF。
 *
 * 为什么用它而不是自己算拼版：pdftopdf 是 CUPS 在真正打印时必然会跑的
 * 那个滤镜，它按 PPD 决定纸型、N-up 排布、缩放、旋转。直接调它，得到的就是
 * 打印机将要收到的版面，而不是「我们猜应该长什么样」。
 *
 * 调用方式是坑点：PPD 必须通过环境变量 PPD= 传入，最后一个位置参数是
 * 输入 PDF（不是 PPD 路径）。若把 PPD 当位置参数会报
 * "Document stream is empty"。
 *     PPD=/path/x.ppd pdftopdf JOBID USER TITLE COPIES "OPTS" INPUT.pdf > OUT.pdf
 *
 * @param {string} pdfPath 源 PDF
 * @param {string} outPath 输出 PDF
 * @param {{ppd?:string, media?:string, numberUp?:number, sides?:string,
 *          orientation?:number, scaling?:string, pageRanges?:string}} opts
 * @returns {Promise<{ok:boolean, size:number, stderr:string}>}
 */
export async function imposePreview(pdfPath, outPath, opts = {}) {
  if (!fs.existsSync(pdfPath)) throw new ConvertError('源 PDF 不存在');
  const parts = [];
  if (opts.media) parts.push(`media=${opts.media}`);
  if (opts.numberUp && Number(opts.numberUp) > 1) parts.push(`number-up=${Number(opts.numberUp)}`);
  if (opts.sides && opts.sides !== 'one-sided') {
    parts.push(`sides=${opts.sides}`);
    // 同时给 PPD 层面与 IPP 层面的双面名，让不同驱动的 PPD 都能命中
    if (opts.sides === 'two-sided-long-edge') {
      parts.push('duplex=DuplexNoTumble');
      parts.push('Duplex=DuplexNoTumble');
    } else {
      parts.push('duplex=DuplexTumble');
      parts.push('Duplex=DuplexTumble');
    }
  }
  if (opts.orientation) parts.push(`orientation-requested=${Number(opts.orientation)}`);
  if (opts.scaling) parts.push(`print-scaling=${opts.scaling}`);
  if (opts.pageRanges) parts.push(`page-ranges=${opts.pageRanges}`);
  const jobOpts = parts.join(' ');

  const args = ['1', 'fnprint', 'preview', '1', jobOpts, pdfPath];
  const env = {};
  if (opts.ppd && fs.existsSync(opts.ppd)) env.PPD = opts.ppd;

  const r = await new Promise((resolve) => {
    execFile('/usr/lib/cups/filter/pdftopdf', args, {
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer',
      env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8', ...process.env, ...env },
    }, (err, stdout, stderr) => {
      const errText = stderr ? stderr.toString('utf8') : (err ? err.message : '');
      if (err) return resolve({ ok: false, body: Buffer.alloc(0), stderr: errText });
      resolve({ ok: true, body: stdout || Buffer.alloc(0), stderr: errText });
    });
  });

  if (!r.ok || !r.body || r.body.length === 0) {
    return { ok: false, size: 0, stderr: (r.stderr || 'pdftopdf 未产生输出').slice(0, 500) };
  }
  fs.writeFileSync(outPath, r.body);
  return { ok: true, size: r.body.length, stderr: r.stderr.slice(0, 500) };
}

export async function renderPreview(pdfPath, outBase, { pages = 1, dpi = 60 } = {}) {
  const r = await run(BIN.pdftoppm, ['-png', '-r', String(dpi), '-f', '1', '-l', String(pages), pdfPath, outBase], { timeout: 60000 });
  if (!r.ok) return [];
  const dir = path.dirname(outBase);
  const prefix = path.basename(outBase);
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.png'))
    .sort()
    .map((f) => path.join(dir, f));
}

export { BIN };
