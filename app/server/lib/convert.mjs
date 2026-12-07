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
#
# 这类图通常是手机翻拍件，比普通图片多三个麻烦：
#   1. 卡片外还有一圈桌面/纸张背景，直接印出来就是两片黑块
#   2. 卡片内是防伪网纹（周期 3~4px，灰度 140~200），激光半色调把它
#      落成稀疏墨点 —— 用户看到的就是"整张发灰、还有细网格"
#   3. 有效分辨率往往只有 150dpi 左右，笔画发虚
#
# 处理顺序按影响从大到小：先裁掉卡外背景，再去网纹，最后拉对比 + 锐化。
if docmode == "certificate":
    import numpy as np
    from PIL import ImageFilter

    def _card_crop(a, dark=115, cap=0.06, inset=0.04):
        """裁掉卡片外的拍摄背景，以及卡片自身的暗边框。

        翻拍件里卡片外面还有桌面/白纸，那部分印出来就是几片实心黑块。
        判据分两层：先按"非白外接框"求范围，再从四边往里跳过硬投影
        （卡片边缘的阴影，灰度 60~90，卡片本体最暗也在 125 以上）。
        最后按 inset 再往里收一圈 —— 复印件里卡片本身的边框也是暗的，
        不收的话成品四周会留一圈黑框。
        """
        H, W = a.shape
        mx, my = int(W * cap), int(H * cap)

        def walk(line, limit):
            i = 0
            while i < limit and line[i] < dark:
                i += 1
            return i

        t = walk(a[:, W // 2], my)
        b = walk(a[::-1, W // 2], my)
        l = walk(a[H // 2, :], mx)
        r = walk(a[H // 2, ::-1], mx)

        d = a < 246
        rows = np.where(d.any(axis=1))[0]
        cols = np.where(d.any(axis=0))[0]
        y0 = max(int(rows.min()) if len(rows) else 0, t)
        y1 = min((int(rows.max()) + 1) if len(rows) else H, H - b)
        x0 = max(int(cols.min()) if len(cols) else 0, l)
        x1 = min((int(cols.max()) + 1) if len(cols) else W, W - r)
        if x1 - x0 < 40 or y1 - y0 < 40:
            return 0, 0, W, H
        dx = int((x1 - x0) * inset)
        dy = int((y1 - y0) * inset)
        return x0 + dx, y0 + dy, x1 - dx, y1 - dy

    def _flatten(g):
        """光照均匀化：估出整卡明暗分布再除回去。"""
        a = np.asarray(g).astype(np.float32)
        r = max(50, g.width // 5)
        base = np.asarray(g.filter(ImageFilter.GaussianBlur(radius=r))).astype(np.float32)
        base[base < 10] = 10
        return np.clip(a / base * 250.0, 0, 255)

    def _kill_texture(a, size=19, k_ratio=0.62, k_cap=120.0, k_floor=16.0):
        """用「局部最大值 - 自适应阈值」干掉防伪网纹。

        取每个像素周围 size x size 窗口的最亮与最暗，两者之差是这个
        窗口的局部动态范围：

          - 底纹区：最亮接近白、最暗是网纹线，范围小（几十级）
          - 文字区：最亮是纸白、最暗是笔画，范围大（一百多级）

        阈值 K 按范围自适应。范围小就多打白（吃掉网纹），范围大就保守
        （保住笔画和照片）。固定 K 要么网纹留残留，要么把照片打成白块。
        """
        ui = a.astype(np.uint8)
        gmax = np.asarray(Image.fromarray(ui).filter(ImageFilter.MaxFilter(size=size))).astype(np.float32)
        gmin = np.asarray(Image.fromarray(ui).filter(ImageFilter.MinFilter(size=size))).astype(np.float32)
        rng = np.maximum(0.0, gmax - gmin)
        K = np.clip(rng * k_ratio, k_floor, k_cap)
        return np.where(a > (gmax - K), 255.0, a)

    def _levels(a, lo=150.0, hi=240.0):
        """只抬浅色，中低频（照片中间调）保留。"""
        out = a.copy()
        out[out > hi] = 255.0
        band = (out > lo) & (out <= hi)
        out[band] = 255.0 * (out[band] - lo) / (hi - lo)
        return np.clip(out, 0, 255)

    def _box_mean(a, r):
        """积分图求方框均值，O(n) 而不是 O(n*r^2)。"""
        p = np.pad(a, ((r, r), (r, r)), mode="edge")
        ii = np.pad(p.cumsum(0).cumsum(1), ((1, 0), (1, 0)), mode="constant")
        k = 2 * r + 1
        s = ii[k:, k:] - ii[:-k, k:] - ii[k:, :-k] + ii[:-k, :-k]
        return s[: a.shape[0], : a.shape[1]] / (k * k)

    def _despeckle(a, r=2, min_ratio=0.28):
        """扫掉孤立墨点。

        笔画是连续的，一个 5x5 窗口里暗像素密集；网纹残留是零散的点，
        窗口里暗像素很少。低于阈值直接打白，笔画不受影响。
        """
        ink = (a < 128).astype(np.float32)
        dens = _box_mean(ink, r)
        return np.where((ink > 0) & (dens < min_ratio), 255.0, a)

    def _blank_zone(a, r=15, ink_thresh=0.10, grey=150.0):
        """空白区强化。

        证件左右两侧只有网纹、没有内容。这类区域的特征是"大窗口内
        几乎没有笔画"，那就把里面的中间灰全打白。文字和照片周围暗像素
        密集，不会被误伤。
        """
        ink = (a < 110).astype(np.float32)
        dens = _box_mean(ink, r)
        flat = dens < ink_thresh
        return np.where(flat & (a > grey), 255.0, a)

    def _certificate(g):
        a = np.asarray(g).astype(np.float32)
        x0, y0, x1, y1 = _card_crop(a)
        g = g.crop((x0, y0, x1, y1))
        a = _flatten(g)
        a = _kill_texture(a)
        a = _levels(a)
        a = _despeckle(a)
        a = _blank_zone(a)
        im = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8), "L")
        im = im.filter(ImageFilter.UnsharpMask(radius=1.2, percent=100, threshold=3))
        # 裁切后最外圈可能还剩一圈卡片投影，直接压白，省得成品带黑边
        W, H = im.size
        edge = max(2, int(min(W, H) * 0.008))
        arr = np.asarray(im).astype(np.uint8)
        arr[:edge, :] = 255
        arr[-edge:, :] = 255
        arr[:, :edge] = 255
        arr[:, -edge:] = 255
        return Image.fromarray(arr, "L")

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
        im = _certificate(im.convert("L")).convert("RGB")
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
