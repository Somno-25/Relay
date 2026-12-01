'use strict';
/**
 * Immich 客户端。
 *
 * 只做这条链需要的三件事：验连接、查重、上传。
 * 没有 SDK，全部裸露 HTTP —— 少一层依赖，出问题时错误信息也更接近真相。
 *
 * 只管「上传」这一条路：文件由本应用 POST 上去，Immich 自己存一份。
 * 外部库扫描不在范围内 —— 那是另一套模型（照片留在原地、Immich 只建索引），
 * 两者混在一起会让「这个文件到底在哪」变得说不清。
 *
 * 三个刻意的选择：
 *
 * 1. 上传手写 multipart，不用 FormData。
 *    一张 NEF 50MB、一段 4K 视频 1GB+，把文件读进内存再拼 body 会直接把主进程撑爆。
 *    这里用 Readable.from(async generator) 边读边发，内存恒定，且能拿到真实上传进度。
 *
 * 2. 先 bulk-check 再传。
 *    Immich 用 SHA1 判重，`/api/assets/bulk-upload-check` 一次能问 100 个。
 *    已经传过的照片不用再走一遍网络——这对「每天跑一次流程」是决定性的差别。
 *
 * 3. 同时带上 x-immich-checksum。
 *    查重时已经算过 SHA1 了，带上它 Immich 就不必收到文件后再算一遍，省服务端 CPU。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { Readable } = require('stream');

const DEVICE_ID = 'photo-flow';

/** 自签证书在自建 NAS 上很常见，遇到再降级，不默认放弃校验 */
const CERT_ERRORS = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const MIME = {
  '.nef': 'image/x-nikon-nef',
  '.nrw': 'image/x-nikon-nrw',
  '.nrf': 'image/x-nikon-nrf',
  '.cr2': 'image/x-canon-cr2',
  '.cr3': 'image/x-canon-cr3',
  '.arw': 'image/x-sony-arw',
  '.dng': 'image/x-adobe-dng',
  '.raf': 'image/x-fuji-raf',
  '.orf': 'image/x-olympus-orf',
  '.rw2': 'image/x-panasonic-rw2',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.avi': 'video/x-msvideo',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mxf': 'application/mxf', // 专业机（XDCAM / P2）的封装，漏了会被当成八位字节流
};

function mimeOf(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/** 用户可能填 'nas:2283' 或 'http://nas:2283/' —— 补全成可用的 base */
function normalizeServer(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/+$/, '');
}

function apiUrl(server, p) {
  return `${normalizeServer(server)}/api${p}`;
}

/* ---------- 裸 HTTP ---------- */

function rawRequest({ method, url, headers, body, timeout = 30000, insecure = false }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        method,
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        headers,
        rejectUnauthorized: !insecure,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);

    if (body && typeof body.pipe === 'function') {
      body.on('error', (err) => req.destroy(err));
      body.pipe(req);
    } else if (body) {
      req.write(body);
      req.end();
    } else {
      req.end();
    }
  });
}

/**
 * 发起 HTTP 请求。
 *
 * 之前非流式请求遇自签证书会自动降级重试，而流式上传不能重试——
 * 结果是「测试连接」绿灯、真正上传却报错，行为分裂。
 * 现在统一由显式开关 insecure 控制：未开启时测试与上传同样报证书错，
 * 开启后两者统一信任自签证书。
 */
async function request(opts) {
  try {
    return await rawRequest(opts);
  } catch (err) {
    if (CERT_ERRORS.has(err.code) && !opts.insecure) {
      const e = new Error('服务器证书不受信任（自签证书常见）。请改用 http 地址，或在节点设置里勾选「允许自签证书」');
      e.code = err.code;
      e.selfSigned = true;
      throw e;
    }
    throw err;
  }
}

async function jsonRequest({ server, apiKey, method = 'GET', p, data, timeout, insecure = false }) {
  const headers = {
    Accept: 'application/json',
    'x-api-key': apiKey || '',
  };
  let body;
  if (data !== undefined) {
    body = Buffer.from(JSON.stringify(data), 'utf8');
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = body.length;
  }
  const res = await request({ method, url: apiUrl(server, p), headers, body, timeout, insecure });
  let parsed = null;
  try {
    parsed = res.text ? JSON.parse(res.text) : null;
  } catch {
    /* 非 JSON（比如反代返回的 HTML 错误页），保留原文让上层显示 */
  }
  return { ...res, json: parsed };
}

function apiError(res, fallback) {
  const msg = (res.json && (res.json.message || res.json.error)) || fallback || `HTTP ${res.status}`;
  const err = new Error(Array.isArray(msg) ? msg.join('；') : String(msg));
  err.status = res.status;
  return err;
}

/* ---------- 连接与信息 ---------- */

/**
 * 验证服务器地址与 API Key 是否可用。
 * 版本端点在新旧版本里改过名，两个都试。
 */
async function ping({ server, apiKey, insecure = false }) {
  if (!normalizeServer(server)) return { ok: false, error: '还没填服务器地址' };
  if (!apiKey) return { ok: false, error: '还没填 API Key' };

  let version = '';
  for (const p of ['/server/about', '/server-info']) {
    try {
      const res = await jsonRequest({ server, apiKey, p, timeout: 8000, insecure });
      if (res.status === 200 && res.json) {
        version = res.json.version || res.json.versionString || '';
        if (version) break;
      }
    } catch (err) {
      if (err.selfSigned) {
        return { ok: false, selfSigned: true, error: err.message };
      }
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
        return { ok: false, error: `连不上服务器：${err.message}` };
      }
    }
  }

  try {
    const me = await jsonRequest({ server, apiKey, p: '/users/me', timeout: 8000, insecure });
    if (me.status === 401 || me.status === 403) {
      return { ok: false, error: 'API Key 无效或没有权限' };
    }
    if (me.status !== 200) throw apiError(me, '无法读取当前用户');
    return {
      ok: true,
      version,
      user: (me.json && (me.json.name || me.json.email)) || '',
      isAdmin: !!(me.json && me.json.isAdmin),
    };
  } catch (err) {
    return { ok: false, selfSigned: !!err.selfSigned, error: err.message };
  }
}

/* ---------- 哈希 ---------- */

/** Immich 的 checksum 是 SHA1，base64 编码 */
function sha1File(file, onBytes) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    const rs = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
    rs.on('data', (c) => {
      h.update(c);
      if (onBytes) onBytes(c.length);
    });
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('base64')));
  });
}

/* ---------- 查重 ---------- */

/**
 * 批量问 Immich：这些 checksum 里哪些已经有了。
 * @returns {Map<string, {action:string, assetId?:string, reason?:string}>} 以 checksum 为键
 */
async function bulkCheck({ server, apiKey, items, insecure = false }) {
  const out = new Map();
  const CHUNK = 100;
  for (let i = 0; i < items.length; i += CHUNK) {
    const slice = items.slice(i, i + CHUNK);
    const res = await jsonRequest({
      server,
      apiKey,
      method: 'POST',
      p: '/assets/bulk-upload-check',
      data: { assets: slice.map((it) => ({ id: it.id, checksum: it.checksum })) },
      timeout: 60000,
      insecure,
    });
    if (res.status === 401 || res.status === 403) throw apiError(res, 'API Key 没有上传权限');
    if (res.status !== 200) throw apiError(res, '查重请求失败');

    const results = (res.json && res.json.results) || [];
    for (const r of results) {
      const item = slice.find((s) => s.id === r.id);
      if (!item) continue;
      out.set(item.checksum, { action: r.action, assetId: r.assetId, reason: r.reason });
    }
    // 服务端没给结论的，当作可以传，交给上传接口自己判断
    for (const it of slice) {
      if (!out.has(it.checksum)) out.set(it.checksum, { action: 'accept' });
    }
  }
  return out;
}

/* ---------- 上传 ---------- */

function escapeName(s) {
  return String(s).replace(/["\r\n]/g, '_');
}

/**
 * 手工拼 multipart 流。
 * 字段顺序：普通字段 → 文件 → 结束边界。
 */
function multipartBody({ fields, filePath, fileName, mime, boundary, size, onBytes }) {
  const head = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    const safeVal = String(v).replace(/[\r\n]+/g, ' ');
    head.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${safeVal}\r\n`, 'utf8')
    );
  }
  head.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="assetData"; filename="${escapeName(fileName)}"\r\n` +
        `Content-Type: ${mime}\r\n\r\n`,
      'utf8'
    )
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  async function* gen() {
    for (const b of head) yield b;
    const rs = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    for await (const chunk of rs) {
      if (onBytes) onBytes(chunk.length);
      yield chunk;
    }
    yield tail;
  }

  // 长度是可以精确算出来的：各段头 + 文件大小 + 结尾边界。
  // 不声明的话请求会走 chunked，个别反向代理会直接拒掉大文件上传
  const headBytes = head.reduce((sum, b) => sum + b.length, 0);
  return { stream: Readable.from(gen()), length: headBytes + size + tail.length };
}

/**
 * 上传一个文件。
 * @returns {{id:string, status:'created'|'replaced'|'duplicate'}}
 */
async function uploadAsset({
  server,
  apiKey,
  filePath,
  fileName,
  checksum,
  createdAt,
  modifiedAt,
  onBytes,
  timeout = 0,
  insecure = false,
}) {
  const boundary = `----photoflow${crypto.randomBytes(12).toString('hex')}`;
  const name = fileName || path.basename(filePath);
  const created = (createdAt instanceof Date && !isNaN(createdAt) ? createdAt : new Date()).toISOString();
  const modified = (modifiedAt instanceof Date && !isNaN(modifiedAt) ? modifiedAt : new Date()).toISOString();

  const fields = {
    deviceAssetId: checksum,
    deviceId: DEVICE_ID,
    fileCreatedAt: created,
    fileModifiedAt: modified,
    filename: escapeName(name),
    isFavorite: 'false',
  };

  const { size } = await fsp.stat(filePath);
  const { stream, length } = multipartBody({
    fields,
    filePath,
    fileName: name,
    mime: mimeOf(name),
    boundary,
    size,
    onBytes,
  });

  const headers = {
    Accept: 'application/json',
    'x-api-key': apiKey || '',
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    'Content-Length': String(length),
    'x-immich-checksum': checksum,
  };

  const res = await request({
    method: 'POST',
    url: apiUrl(server, '/assets'),
    headers,
    body: stream,
    timeout,
    insecure,
  });

  if (res.status === 401 || res.status === 403) throw apiError(res, 'API Key 没有上传权限');
  if (res.status !== 200 && res.status !== 201) {
    let msg = '';
    try {
      const j = JSON.parse(res.text);
      msg = Array.isArray(j.message) ? j.message.join('；') : j.message || j.error;
    } catch {
      msg = res.text ? res.text.slice(0, 200) : '';
    }
    const err = new Error(msg || `上传失败 HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  let body = null;
  try {
    body = res.text ? JSON.parse(res.text) : null;
  } catch {
    /* 201 但没 body，按成功算 */
  }
  return {
    id: (body && body.id) || '',
    status: (body && body.status) || 'created',
  };
}

module.exports = {
  MIME,
  normalizeServer,
  ping,
  sha1File,
  bulkCheck,
  uploadAsset,
  mimeOf,
  DEVICE_ID,
};
