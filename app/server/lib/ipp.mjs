// 最小可用的 IPP/1.1 + CUPS 扩展客户端。
// 只依赖 Node 标准库：直接与 cupsd 通信（Unix Socket 或 TCP），
// 这样既能精确控制打印属性，也能读取打印机能力与作业状态。

import http from 'node:http';
import fs from 'node:fs';

export const OPERATION = {
  'Print-Job': 0x0002,
  'Print-URI': 0x0003,
  'Validate-Job': 0x0004,
  'Create-Job': 0x0005,
  'Send-Document': 0x0006,
  'Send-URI': 0x0007,
  'Cancel-Job': 0x0008,
  'Get-Job-Attributes': 0x0009,
  'Get-Jobs': 0x000a,
  'Get-Printer-Attributes': 0x000b,
  'Hold-Job': 0x000c,
  'Release-Job': 0x000d,
  'Restart-Job': 0x000e,
  'Pause-Printer': 0x0010,
  'Resume-Printer': 0x0011,
  'Purge-Jobs': 0x0012,
  'CUPS-Get-Default': 0x4001,
  'CUPS-Get-Printers': 0x4002,
  'CUPS-Add-Modify-Printer': 0x4003,
  'CUPS-Delete-Printer': 0x4004,
  'CUPS-Get-Devices': 0x4005,
  'CUPS-Get-PPDs': 0x400c,
  'CUPS-Move-Job': 0x400a,
  'CUPS-Set-Default': 0x400b,
};

export const STATUS = {
  0x0000: 'successful-ok',
  0x0001: 'successful-ok-ignored-or-substituted-attributes',
  0x0002: 'successful-ok-conflicting-attributes',
  0x0400: 'client-error-bad-request',
  0x0401: 'client-error-forbidden',
  0x0402: 'client-error-not-authenticated',
  0x0403: 'client-error-not-authorized',
  0x0404: 'client-error-not-possible',
  0x0405: 'client-error-timeout',
  0x0406: 'client-error-not-found',
  0x0407: 'client-error-gone',
  0x0408: 'client-error-request-entity-too-large',
  0x0409: 'client-error-request-value-too-long',
  0x040a: 'client-error-document-format-not-supported',
  0x040b: 'client-error-attributes-or-values-not-supported',
  0x040c: 'client-error-uri-scheme-not-supported',
  0x040d: 'client-error-charset-not-supported',
  0x040e: 'client-error-conflicting-attributes',
  0x040f: 'client-error-compression-not-supported',
  0x0410: 'client-error-compression-error',
  0x0411: 'client-error-document-format-error',
  0x0412: 'client-error-document-access-error',
  0x0500: 'server-error-internal-error',
  0x0501: 'server-error-operation-not-supported',
  0x0502: 'server-error-service-unavailable',
  0x0503: 'server-error-version-not-supported',
  0x0504: 'server-error-device-error',
  0x0505: 'server-error-temporary-error',
  0x0506: 'server-error-not-accepting-jobs',
  0x0507: 'server-error-busy',
  0x0508: 'server-error-job-canceled',
  0x0509: 'server-error-multiple-document-jobs-not-supported',
};

export const PRINTER_STATE = { 3: 'idle', 4: 'processing', 5: 'stopped' };
export const JOB_STATE = {
  3: 'pending',
  4: 'pending-held',
  5: 'processing',
  6: 'processing-stopped',
  7: 'canceled',
  8: 'aborted',
  9: 'completed',
};

const TYPE_TAG = {
  integer: 0x21,
  boolean: 0x22,
  enum: 0x23,
  octetString: 0x30,
  dateTime: 0x31,
  resolution: 0x32,
  rangeOfInteger: 0x33,
  collection: 0x34,
  textWithLanguage: 0x35,
  nameWithLanguage: 0x36,
  endCollection: 0x37,
  textWithoutLanguage: 0x41,
  nameWithoutLanguage: 0x42,
  keyword: 0x44,
  uri: 0x45,
  uriScheme: 0x46,
  charset: 0x47,
  naturalLanguage: 0x48,
  mimeMediaType: 0x49,
  noValue: 0x13,
  notSet: 0x10,
};

const TAG_NAME = Object.fromEntries(Object.entries(TYPE_TAG).map(([k, v]) => [v, k]));

function encodeValue(type, value) {
  switch (type) {
    case 'integer':
    case 'enum': {
      const b = Buffer.alloc(4);
      b.writeInt32BE(Number(value) | 0, 0);
      return b;
    }
    case 'boolean':
      return Buffer.from([value ? 1 : 0]);
    case 'rangeOfInteger': {
      const b = Buffer.alloc(8);
      b.writeInt32BE(Number(value[0]) | 0, 0);
      b.writeInt32BE(Number(value[1]) | 0, 4);
      return b;
    }
    case 'resolution': {
      const b = Buffer.alloc(9);
      b.writeInt32BE(Number(value[0]) | 0, 0);
      b.writeInt32BE(Number(value[1]) | 0, 4);
      b.writeUInt8(Number(value[2]) || 3, 8);
      return b;
    }
    case 'noValue':
    case 'notSet':
      return Buffer.alloc(0);
    case 'octetString':
      return Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
    default:
      return Buffer.from(String(value), 'utf8');
  }
}

function encodeAttr(name, type, value) {
  const tag = TYPE_TAG[type];
  if (!tag) throw new Error(`未知 IPP 类型: ${type}`);
  const nameBuf = Buffer.from(name, 'utf8');
  const head = Buffer.alloc(3);
  head.writeUInt8(tag, 0);
  head.writeUInt16BE(nameBuf.length, 1);
  const valBuf = encodeValue(type, value);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(valBuf.length, 0);
  return Buffer.concat([head, nameBuf, len, valBuf]);
}

function encodeMulti(name, type, values) {
  const parts = [];
  values.forEach((v, i) => {
    if (i === 0) parts.push(encodeAttr(name, type, v));
    else {
      const valBuf = encodeValue(type, v);
      const head = Buffer.alloc(3);
      head.writeUInt8(TYPE_TAG[type], 0);
      head.writeUInt16BE(0, 1);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(valBuf.length, 0);
      parts.push(Buffer.concat([head, len, valBuf]));
    }
  });
  return Buffer.concat(parts);
}

/**
 * 编码一个 IPP 请求体。
 * groups: [{ tag: 0x01, attrs: [[name, type, value|values, isArray?], ...] }]
 */
export function encodeRequest({ operationId, requestId = 1, groups, version = [1, 1] }) {
  const head = Buffer.alloc(8);
  // IPP 版本按 RFC 8011 由客户端指定。CUPS 自己兼容 1.1 与 2.0，但大量
  // 打印机嵌入式 IPP 服务只实现了 1.1：收到 2.0 直接回 bad-request(0x0400)，
  // 连 status-message 都不给。所以默认用 1.1，需要 2.0 时显式传。
  head.writeUInt8(version[0], 0);
  head.writeUInt8(version[1], 1);
  head.writeUInt16BE(operationId, 2);
  head.writeInt32BE(requestId, 4);
  const chunks = [head];
  for (const group of groups) {
    chunks.push(Buffer.from([group.tag]));
    for (const attr of group.attrs) {
      const [name, type, value, isArray] = attr;
      if (value === undefined || value === null) continue;
      if (isArray || Array.isArray(value) && type !== 'rangeOfInteger' && type !== 'resolution') {
        const list = Array.isArray(value) ? value : [value];
        if (!list.length) continue;
        chunks.push(encodeMulti(name, type, list));
      } else {
        chunks.push(encodeAttr(name, type, value));
      }
    }
  }
  chunks.push(Buffer.from([0x03]));
  return Buffer.concat(chunks);
}

/** 解析 IPP 响应体。 */
export function decodeResponse(buf) {
  if (!buf || buf.length < 8) throw new Error('IPP 响应为空或过短');
  const major = buf.readUInt8(0);
  const minor = buf.readUInt8(1);
  const statusCode = buf.readUInt16BE(2);
  const requestId = buf.readInt32BE(4);
  const out = { version: `${major}.${minor}`, statusCode, status: STATUS[statusCode] || `0x${statusCode.toString(16)}`, requestId, groups: [], attrs: new Map() };

  let pos = 8;
  let current = null;
  const collectionStack = [];

  const readName = () => {
    const len = buf.readUInt16BE(pos);
    pos += 2;
    const name = buf.slice(pos, pos + len).toString('utf8');
    pos += len;
    return name;
  };
  const readValue = (tag) => {
    const len = buf.readUInt16BE(pos);
    pos += 2;
    const raw = buf.slice(pos, pos + len);
    pos += len;
    switch (TAG_NAME[tag]) {
      case 'integer':
      case 'enum':
        return raw.length === 4 ? raw.readInt32BE(0) : null;
      case 'boolean':
        return raw.length >= 1 ? raw.readUInt8(0) === 1 : null;
      case 'rangeOfInteger':
        return raw.length === 8 ? [raw.readInt32BE(0), raw.readInt32BE(4)] : null;
      case 'resolution':
        return raw.length === 9 ? { x: raw.readInt32BE(0), y: raw.readInt32BE(4), units: raw.readUInt8(8) } : null;
      case 'noValue':
      case 'notSet':
        return null;
      default:
        return raw.toString('utf8');
    }
  };

  while (pos < buf.length) {
    const tag = buf.readUInt8(pos);
    if (tag === 0x03) break; // end-of-attributes
    if (tag < 0x10) {
      pos += 1;
      current = { tag, attrs: new Map() };
      out.groups.push(current);
      continue;
    }
    if (!current) {
      pos += 1;
      current = { tag: 0x00, attrs: new Map() };
      out.groups.push(current);
      continue;
    }
    pos += 1;
    const nameLen = buf.readUInt16BE(pos);
    pos += 2;
    let name = '';
    if (nameLen > 0) {
      name = buf.slice(pos, pos + nameLen).toString('utf8');
      pos += nameLen;
    }
    const valueLen = buf.readUInt16BE(pos);
    pos += 2;
    const raw = buf.slice(pos, pos + valueLen);
    pos += valueLen;

    const typeName = TAG_NAME[tag] || 'unknown';

    if (tag === TYPE_TAG.collection) {
      const obj = {};
      collectionStack.push({ obj, name, type: typeName });
      if (name) current.attrs.set(name, { type: typeName, values: [obj] });
      continue;
    }
    if (tag === TYPE_TAG.endCollection) {
      collectionStack.pop();
      continue;
    }
    if (tag === 0x4a) {
      // memberAttrName
      const top = collectionStack[collectionStack.length - 1];
      if (top) top.pendingKey = raw.toString('utf8');
      continue;
    }
    if (collectionStack.length) {
      const top = collectionStack[collectionStack.length - 1];
      const key = top.pendingKey || name;
      let value;
      switch (typeName) {
        case 'integer':
        case 'enum':
          value = raw.length === 4 ? raw.readInt32BE(0) : null;
          break;
        case 'boolean':
          value = raw.length >= 1 ? raw.readUInt8(0) === 1 : null;
          break;
        case 'rangeOfInteger':
          value = raw.length === 8 ? [raw.readInt32BE(0), raw.readInt32BE(4)] : null;
          break;
        case 'resolution':
          value = raw.length === 9 ? { x: raw.readInt32BE(0), y: raw.readInt32BE(4), units: raw.readUInt8(8) } : null;
          break;
        default:
          value = raw.toString('utf8');
      }
      if (key) {
        if (key in top.obj && top.obj[key] !== undefined) {
          if (!Array.isArray(top.obj[key])) top.obj[key] = [top.obj[key]];
          top.obj[key].push(value);
        } else {
          top.obj[key] = value;
        }
      }
      continue;
    }
    if (!name) {
      // 1setOf 的后续成员：名称长度为 0，值追加到同组最近一次出现的属性上。
      const last = current.lastAttr;
      if (last && current.attrs.has(last)) {
        current.attrs.get(last).values.push(readValueFromRaw(typeName, raw));
      }
      continue;
    }
    if (!current.attrs.has(name)) {
      current.attrs.set(name, { type: typeName, values: [readValueFromRaw(typeName, raw)] });
    } else {
      current.attrs.get(name).values.push(readValueFromRaw(typeName, raw));
    }
    current.lastAttr = name;
  }

  for (const group of out.groups) {
    for (const [name, entry] of group.attrs) {
      if (!out.attrs.has(name)) out.attrs.set(name, entry);
    }
  }
  return out;
}

function readValueFromRaw(typeName, raw) {
  switch (typeName) {
    case 'integer':
    case 'enum':
      return raw.length === 4 ? raw.readInt32BE(0) : null;
    case 'boolean':
      return raw.length >= 1 ? raw.readUInt8(0) === 1 : null;
    case 'rangeOfInteger':
      return raw.length === 8 ? [raw.readInt32BE(0), raw.readInt32BE(4)] : null;
    case 'resolution':
      return raw.length === 9 ? { x: raw.readInt32BE(0), y: raw.readInt32BE(4), units: raw.readUInt8(8) } : null;
    case 'noValue':
    case 'notSet':
      return null;
    default:
      return raw.toString('utf8');
  }
}

/** 从解码结果中取第一个值。 */
export function first(ipp, name) {
  const e = ipp.attrs.get(name);
  return e && e.values.length ? e.values[0] : undefined;
}

/** 取全部值。 */
export function all(ipp, name) {
  const e = ipp.attrs.get(name);
  return e ? e.values : [];
}

/**
 * 发送一个 IPP 请求。
 * options: { socketPath, host, port, path, operationId, groups, filePath }
 */
export function ippRequest({ socketPath, host = '127.0.0.1', port = 631, path = '/', operationId, groups, filePath, timeout = 180000, version = [1, 1] }) {
  return new Promise((resolve, reject) => {
    const body = encodeRequest({ operationId, groups, version });
    let size = 0;
    if (filePath) size = fs.statSync(filePath).size;
    const total = body.length + size;

    const opts = {
      method: 'POST',
      path,
      headers: {
        'Content-Type': 'application/ipp',
        'Content-Length': String(total),
        Connection: 'close',
      },
      timeout,
    };
    if (socketPath) opts.socketPath = socketPath;
    else {
      opts.host = host;
      opts.port = port;
    }

    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (res.statusCode !== 200) {
          const hint = {
            401: '打印服务拒绝了请求：操作需要身份校验（缺少 requesting-user-name 或权限不足）',
            403: '打印服务拒绝了请求：没有操作该打印机的权限',
            404: '打印服务找不到目标作业或打印机',
            426: '打印服务要求升级协议版本（IPP 版本不匹配）',
            500: '打印服务内部错误',
            503: '打印服务暂时不可用',
          }[res.statusCode] || `打印服务返回 HTTP ${res.statusCode}`;
          return reject(Object.assign(new Error(hint), { httpStatus: res.statusCode, body: raw.toString('utf8').slice(0, 400) }));
        }
        try {
          resolve(decodeResponse(raw));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('IPP 请求超时')));
    req.on('error', reject);
    req.write(body);
    if (filePath) {
      const rs = fs.createReadStream(filePath);
      rs.on('error', (err) => req.destroy(err));
      rs.pipe(req);
    } else {
      req.end();
    }
  });
}
