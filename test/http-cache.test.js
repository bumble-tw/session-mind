'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const httpCache = require('../lib/http-cache');

// 最小的假 req/res：記錄 writeHead 與 end 的內容
function fakeReq(headers = {}, method = 'GET') {
  return { method, headers };
}
function fakeRes() {
  return {
    statusCode: 0, headers: null, body: null, headersSent: false, writableEnded: false,
    writeHead(code, h) { this.statusCode = code; this.headers = h || {}; this.headersSent = true; },
    end(b) { this.body = b === undefined ? null : b; this.writableEnded = true; },
  };
}

describe('http-cache: 靜態檔 ETag／304／壓縮與 JSON 壓縮', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-http-cache-'));
  const file = path.join(tmp, 'app.js');
  let sc;

  before(() => {
    fs.writeFileSync(file, 'console.log("hello");\n'.repeat(400), 'utf8');
    sc = httpCache.createStaticCache({ maxEntries: 4 });
  });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

  it('第一次回 200 附 ETag；帶相同 If-None-Match 回 304 且無本文', async () => {
    const r1 = fakeRes();
    await sc.serve(fakeReq(), r1, file, { type: 'text/javascript', cacheControl: 'no-cache' });
    assert.equal(r1.statusCode, 200);
    assert.ok(r1.headers.ETag);
    assert.equal(r1.headers['Cache-Control'], 'no-cache');
    assert.equal(r1.headers['Content-Encoding'], undefined);

    const r2 = fakeRes();
    await sc.serve(fakeReq({ 'if-none-match': r1.headers.ETag }), r2, file, { type: 'text/javascript' });
    assert.equal(r2.statusCode, 304);
    assert.equal(r2.body, null);
  });

  it('依 Accept-Encoding 回傳 br 或 gzip，解壓後與原檔一致', async () => {
    const orig = fs.readFileSync(file);
    const rb = fakeRes();
    await sc.serve(fakeReq({ 'accept-encoding': 'gzip, deflate, br' }), rb, file, { type: 'text/javascript' });
    assert.equal(rb.headers['Content-Encoding'], 'br');
    assert.equal(rb.headers.Vary, 'Accept-Encoding');
    assert.ok(rb.body.length < orig.length);
    assert.deepEqual(zlib.brotliDecompressSync(rb.body), orig);

    const rg = fakeRes();
    await sc.serve(fakeReq({ 'accept-encoding': 'gzip' }), rg, file, { type: 'text/javascript' });
    assert.equal(rg.headers['Content-Encoding'], 'gzip');
    assert.deepEqual(zlib.gunzipSync(rg.body), orig);
  });

  it('檔案改動（mtime/size 變）後快取失效，ETag 改變且舊 ETag 不再 304', async () => {
    const r1 = fakeRes();
    await sc.serve(fakeReq(), r1, file, { type: 'text/javascript' });
    const oldEtag = r1.headers.ETag;
    fs.writeFileSync(file, 'console.log("changed");\n'.repeat(300), 'utf8');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    const r2 = fakeRes();
    await sc.serve(fakeReq({ 'if-none-match': oldEtag }), r2, file, { type: 'text/javascript' });
    assert.equal(r2.statusCode, 200);
    assert.notEqual(r2.headers.ETag, oldEtag);
    assert.ok(String(r2.body).includes('changed'));
  });

  it('不存在的檔案回 404', async () => {
    const r = fakeRes();
    await sc.serve(fakeReq(), r, path.join(tmp, 'nope.js'), { type: 'text/javascript' });
    assert.equal(r.statusCode, 404);
  });

  it('etagMatches 支援清單、W/ 與 *；pickEncoding 尊重 q=0', () => {
    assert.equal(httpCache.etagMatches('"a", W/"b"', '"b"'), true);
    assert.equal(httpCache.etagMatches('*', '"x"'), true);
    assert.equal(httpCache.etagMatches('"a"', '"b"'), false);
    assert.equal(httpCache.pickEncoding('gzip, br;q=0'), 'gzip');
    assert.equal(httpCache.pickEncoding('identity'), '');
  });

  it('sendCompressible：小於門檻不壓縮；超過門檻依 Accept-Encoding 壓縮', async () => {
    const small = fakeRes();
    await httpCache.sendCompressible(fakeReq({ 'accept-encoding': 'br' }), small, 200, { 'Content-Type': 'application/json' }, '{"a":1}');
    assert.equal(small.headers['Content-Encoding'], undefined);
    assert.equal(String(small.body), '{"a":1}');

    const bigText = JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ i, t: '測試內容' })) });
    const big = fakeRes();
    await httpCache.sendCompressible(fakeReq({ 'accept-encoding': 'gzip' }), big, 200, { 'Content-Type': 'application/json' }, bigText);
    assert.equal(big.headers['Content-Encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(big.body).toString('utf8'), bigText);

    const plain = fakeRes();
    await httpCache.sendCompressible(fakeReq({}), plain, 200, { 'Content-Type': 'application/json' }, bigText);
    assert.equal(plain.headers['Content-Encoding'], undefined);
  });
});
