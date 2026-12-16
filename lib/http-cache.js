// HTTP 靜態檔快取與壓縮：
// - 靜態檔內容快取在記憶體（以檔案 mtime + size 判斷失效，開發時改檔立即生效）
// - 以內容雜湊產生 ETag，支援 If-None-Match → 304
// - 依 Accept-Encoding 回傳預先壓縮好的 br / gzip 版本
// - JSON 回應超過門檻時依 Accept-Encoding 壓縮（SSE 不經過這裡）
'use strict';
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/;
const MIN_COMPRESS_BYTES = 1024;
const JSON_COMPRESS_MIN_BYTES = 8 * 1024;
const MAX_CACHED_FILE_BYTES = 8 * 1024 * 1024;

// 解析 Accept-Encoding：用戶端是否接受指定編碼（q=0 視為拒絕，支援 *）
function acceptsEncoding(acceptEncoding, name) {
  const accepted = new Map();
  for (const part of String(acceptEncoding || '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    accepted.set(name, q);
  }
  if (accepted.has(name)) return accepted.get(name) > 0;
  return accepted.has('*') && accepted.get('*') > 0;
}

// 回傳可用的最佳編碼（br > gzip > ''）
function pickEncoding(acceptEncoding) {
  if (acceptsEncoding(acceptEncoding, 'br')) return 'br';
  if (acceptsEncoding(acceptEncoding, 'gzip')) return 'gzip';
  return '';
}

// If-None-Match 是否命中目前 ETag（支援逗號清單、W/ 弱比對與 *）
function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const strip = (t) => t.trim().replace(/^W\//, '');
  const target = strip(etag);
  return String(ifNoneMatch).split(',').some(t => t.trim() === '*' || strip(t) === target);
}

function computeEtag(buf) {
  return `"${crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 22)}"`;
}

// 靜態檔快取：file -> { mtimeMs, size, data, etag, br, gz, type }（簡易 LRU）
function createStaticCache({ maxEntries = 64 } = {}) {
  const cache = new Map();
  const loading = new Map(); // file -> Promise（同一檔案並行請求共用一次讀取與壓縮）

  async function load(file, type) {
    const st = await fs.promises.stat(file);
    if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      cache.delete(file);
      cache.set(file, hit); // LRU：移到最新
      return hit;
    }
    if (loading.has(file)) return loading.get(file);
    const task = (async () => {
      const data = await fs.promises.readFile(file);
      const entry = { mtimeMs: st.mtimeMs, size: st.size, data, etag: computeEtag(data), type, br: null, gz: null };
      if (COMPRESSIBLE_RE.test(type) && data.length >= MIN_COMPRESS_BYTES) {
        // 預先壓縮一次（非同步，不卡事件迴圈）；壓縮後沒有變小就不使用
        const [br, gz] = await Promise.all([
          brotli(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
          gzip(data, { level: 9 }),
        ]);
        if (br.length < data.length) entry.br = br;
        if (gz.length < data.length) entry.gz = gz;
      }
      if (data.length <= MAX_CACHED_FILE_BYTES) {
        cache.set(file, entry);
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
      }
      return entry;
    })();
    loading.set(file, task);
    try { return await task; } finally { loading.delete(file); }
  }

  // 回應靜態檔；cacheControl 例：'no-cache'（每次重新驗證）或 'public, max-age=86400'
  async function serve(req, res, file, { type, cacheControl = 'no-cache' } = {}) {
    let entry;
    try { entry = await load(file, type); } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const headers = {
      'Content-Type': entry.type + '; charset=utf-8',
      'Cache-Control': cacheControl,
      ETag: entry.etag,
    };
    if (entry.br || entry.gz) headers.Vary = 'Accept-Encoding';
    if (etagMatches(req.headers['if-none-match'], entry.etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    const ae = req.headers['accept-encoding'];
    let body = entry.data;
    if (entry.br && acceptsEncoding(ae, 'br')) { body = entry.br; headers['Content-Encoding'] = 'br'; }
    else if (entry.gz && acceptsEncoding(ae, 'gzip')) { body = entry.gz; headers['Content-Encoding'] = 'gzip'; }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  return { serve, load, cache };
}

// 送出字串本文；超過門檻且用戶端接受時壓縮（JSON 用快速壓縮等級，重視延遲）
async function sendCompressible(req, res, code, headers, text, { minBytes = JSON_COMPRESS_MIN_BYTES } = {}) {
  const buf = Buffer.from(String(text), 'utf8');
  const out = { ...headers };
  let body = buf;
  if (req && buf.length >= minBytes) {
    const enc = pickEncoding(req.headers && req.headers['accept-encoding']);
    try {
      if (enc === 'br') {
        body = await brotli(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } });
        out['Content-Encoding'] = 'br';
      } else if (enc === 'gzip') {
        body = await gzip(buf, { level: 4 });
        out['Content-Encoding'] = 'gzip';
      }
    } catch {
      body = buf;
      delete out['Content-Encoding'];
    }
    out.Vary = 'Accept-Encoding';
  }
  out['Content-Length'] = body.length;
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(code, out);
  res.end(body);
}

module.exports = {
  createStaticCache,
  sendCompressible,
  pickEncoding,
  acceptsEncoding,
  etagMatches,
  computeEtag,
  JSON_COMPRESS_MIN_BYTES,
};
