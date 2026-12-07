// 流式 multipart/form-data 解析。
// 只依赖 Node 标准库：文件内容直接落盘，避免大文件占满内存；
// 文本字段聚合成对象，文件字段返回 { field, filename, mime, path, size }。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_FIELD_SIZE = 1024 * 1024; // 单个文本字段上限 1MB

export class MultipartError extends Error {}

function safeName(name) {
  const base = path.basename(String(name || 'file').replace(/\\/g, '/'));
  return base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').slice(0, 180) || 'file';
}

function parseDisposition(disposition) {
  // 优先 RFC 5987 的 filename*
  const star = disposition.match(/filename\*\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  const plain = disposition.match(/\bfilename\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  const nameM = disposition.match(/\bname\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  const name = nameM ? (nameM[1] ?? nameM[2] ?? '').trim() : '';
  let filename = '';
  if (star) {
    let v = (star[1] ?? star[2] ?? '').trim();
    v = v.replace(/^UTF-8''/i, '').replace(/^utf-8''/i, '');
    try { filename = decodeURIComponent(v); } catch { filename = v; }
  } else if (plain) {
    filename = (plain[1] ?? plain[2] ?? '').trim();
    if (/%[0-9a-f]{2}/i.test(filename)) {
      try { filename = decodeURIComponent(filename); } catch { /* 保留原文 */ }
    }
  }
  return { name, filename };
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {{uploadDir:string, maxFileBytes?:number, maxFiles?:number, maxTotalBytes?:number}} opts
 * @returns {Promise<{fields:Record<string,string>, files:Array}>}
 */
export function parseMultipart(req, opts) {
  const uploadDir = opts.uploadDir;
  const maxFileBytes = opts.maxFileBytes ?? 4 * 1024 * 1024 * 1024;
  const maxTotalBytes = opts.maxTotalBytes ?? 8 * 1024 * 1024 * 1024;
  const maxFiles = opts.maxFiles ?? 20;

  const ctype = String(req.headers['content-type'] || '');
  const m = ctype.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!/^multipart\/form-data/i.test(ctype) || !m) {
    return Promise.reject(new MultipartError('请求不是 multipart/form-data'));
  }
  const boundary = (m[1] || m[2]).trim();
  const dashBoundary = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);

  fs.mkdirSync(uploadDir, { recursive: true });

  const fields = Object.create(null);
  const files = [];

  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let phase = 'start'; // start | headers | body | done
    let part = null;
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (part?.stream) part.stream.destroy();
      for (const f of files) {
        try { fs.unlinkSync(f.path); } catch { /* 忽略 */ }
      }
      reject(err);
    };

    const closePart = () => {
      if (!part) return;
      if (part.kind === 'file') {
        try { part.stream.end(); } catch { /* 忽略 */ }
        files.push({
          field: part.name,
          filename: part.filename,
          mime: part.mime,
          path: part.filePath,
          size: part.size,
        });
      } else if (part.name) {
        fields[part.name] = Buffer.concat(part.chunks).toString('utf8');
      }
      part = null;
    };

    const writeChunk = (chunk) => {
      if (!chunk.length || !part) return;
      if (part.kind === 'file') {
        part.size += chunk.length;
        total += chunk.length;
        if (part.size > maxFileBytes) throw new MultipartError(`文件 ${part.filename} 超过大小限制（${Math.round(maxFileBytes / 1048576)} MB）`);
        if (total > maxTotalBytes) throw new MultipartError('上传总量超过限制');
        part.stream.write(chunk);
      } else {
        part.chunks.push(chunk);
        part.size += chunk.length;
        if (part.size > MAX_FIELD_SIZE) throw new MultipartError(`字段 ${part.name} 过大`);
      }
    };

    const startPart = (headerText) => {
      const lines = headerText.split('\r\n');
      let disposition = '';
      let mime = 'application/octet-stream';
      let transfer = '';
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const k = line.slice(0, idx).trim().toLowerCase();
        const v = line.slice(idx + 1).trim();
        if (k === 'content-disposition') disposition = v;
        else if (k === 'content-type') mime = v;
        else if (k === 'content-transfer-encoding') transfer = v.toLowerCase();
      }
      if (!disposition && !mime) throw new MultipartError('分片头部缺少 Content-Disposition');
      if (transfer && !['binary', '8bit', '7bit'].includes(transfer)) {
        throw new MultipartError(`不支持的 Content-Transfer-Encoding: ${transfer}`);
      }
      const { name, filename } = parseDisposition(disposition);
      if (filename) {
        if (files.length >= maxFiles) throw new MultipartError(`一次最多上传 ${maxFiles} 个文件`);
        const stored = `${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}-${safeName(filename)}`;
        const filePath = path.join(uploadDir, stored);
        const stream = fs.createWriteStream(filePath);
        stream.on('error', (e) => fail(e));
        part = { kind: 'file', name, filename: safeName(filename), mime, filePath, stream, size: 0 };
      } else {
        part = { kind: 'field', name, chunks: [], size: 0 };
      }
    };

    const pump = () => {
      for (;;) {
        if (settled) return;

        if (phase === 'start') {
          if (buf.length < dashBoundary.length + 2) return;
          // 允许前导 CRLF（部分客户端会多发一个空行）
          if (buf.slice(0, 2).toString() === '\r\n') { buf = buf.slice(2); continue; }
          if (buf.slice(0, dashBoundary.length).compare(dashBoundary) !== 0) {
            return fail(new MultipartError('multipart 分隔符不匹配'));
          }
          buf = buf.slice(dashBoundary.length);
          if (buf.length < 2) return;
          if (buf.slice(0, 2).toString() === '--') { phase = 'done'; return; }
          if (buf.length < 2) return;
          if (buf.slice(0, 2).toString() !== '\r\n') return fail(new MultipartError('multipart 分隔符后缺少 CRLF'));
          buf = buf.slice(2);
          phase = 'headers';
          continue;
        }

        if (phase === 'headers') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (buf.length > 64 * 1024) return fail(new MultipartError('分片头部过长'));
            return;
          }
          const head = buf.slice(0, idx).toString('utf8');
          buf = buf.slice(idx + 4);
          startPart(head);
          phase = 'body';
          continue;
        }

        if (phase === 'body') {
          const idx = buf.indexOf(delimiter);
          if (idx >= 0) {
            writeChunk(buf.slice(0, idx));
            buf = buf.slice(idx + delimiter.length);
            closePart();
            if (buf.length < 2) {
              // 等剩余字节（结尾 `--` 或 `\r\n`）
              phase = 'boundary-tail';
              return;
            }
            if (buf.slice(0, 2).toString() === '--') { phase = 'done'; return; }
            if (buf.slice(0, 2).toString() !== '\r\n') return fail(new MultipartError('分隔符后格式异常'));
            buf = buf.slice(2);
            phase = 'headers';
            continue;
          }
          // 保留可能被切断的分隔符前缀
          const keep = delimiter.length + 4;
          if (buf.length > keep) {
            writeChunk(buf.slice(0, buf.length - keep));
            buf = buf.slice(buf.length - keep);
          }
          return;
        }

        if (phase === 'boundary-tail') {
          if (buf.length < 2) return;
          if (buf.slice(0, 2).toString() === '--') { phase = 'done'; return; }
          if (buf.slice(0, 2).toString() !== '\r\n') return fail(new MultipartError('分隔符后格式异常'));
          buf = buf.slice(2);
          phase = 'headers';
          continue;
        }

        return;
      }
    };

    req.on('data', (chunk) => {
      if (settled) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try { pump(); } catch (err) { fail(err); }
    });

    req.on('end', () => {
      if (settled) return;
      try {
        if (phase === 'body' && part) {
          // 客户端未发送收尾分隔符：尽量保留内容
          writeChunk(buf);
          buf = Buffer.alloc(0);
          closePart();
        } else if (phase === 'done' || phase === 'boundary-tail') {
          closePart();
        }
        settled = true;
        resolve({ fields, files });
      } catch (err) {
        fail(err);
      }
    });

    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(new MultipartError('上传中断')));
  });
}
