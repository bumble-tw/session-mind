'use strict';
const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-adrzh-test-'));
process.env.SESSION_MIND_DATA_DIR = path.join(tmpRoot, 'data');
delete process.env.SESSION_MIND_SUMMARY_MOCK;

const adrZh = require('../lib/adr-zh');

after(() => {
  adrZh.setRunner(null);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

let seq = 0;
function makeAdr(body = '# Use SQLite\n\n> **TL;DR:** Keep it simple.\n\n## Context\nZero deps.\n') {
  const file = path.join(tmpRoot, `adr-${++seq}.md`);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}
function itemFor(file) {
  const st = fs.statSync(file);
  const body = fs.readFileSync(file, 'utf8');
  return { filePath: file, title: 'Use SQLite', tldr: 'Keep it simple.', body, mtimeMs: st.mtimeMs, size: st.size };
}

describe('adr-zh: ADR 繁體中文層快取', () => {
  let calls;
  beforeEach(() => {
    calls = [];
    adrZh.setRunner(async (args) => {
      calls.push(args);
      if (args.kind === 'summary') return { data: { titleZh: '採用 SQLite', tldrZh: '為了零依賴部署而採用 SQLite。' } };
      return { data: { markdown: `中文：${args.input}` } };
    });
  });

  it('產生摘要後寫入 adr-zh.json，並可由 cachedFor 讀回', async () => {
    const file = makeAdr();
    const item = itemFor(file);
    assert.equal(adrZh.cachedFor(item), null);
    const s = await adrZh.ensureSummary(item);
    assert.equal(s.title, '採用 SQLite');
    assert.equal(s.cached, false);
    assert.equal(calls.length, 1);

    const again = await adrZh.ensureSummary(item);
    assert.equal(again.cached, true);
    assert.equal(calls.length, 1, '命中快取時不應再次呼叫 CLI');

    const c = adrZh.cachedFor(item);
    assert.equal(c.title, '採用 SQLite');
    assert.equal(c.hasFull, false);

    // 持久化：重新從磁碟載入仍存在
    const onDisk = JSON.parse(fs.readFileSync(adrZh.FILE, 'utf8'));
    assert.ok(Object.values(onDisk.items).some(e => e.summary && e.summary.title === '採用 SQLite'));
    adrZh.loadFromDisk();
    assert.equal(adrZh.cachedFor(item).tldr, '為了零依賴部署而採用 SQLite。');
  });

  it('檔案 mtime 或 size 改變時快取失效並重新產生', async () => {
    const file = makeAdr();
    const item = itemFor(file);
    await adrZh.ensureSummary(item);
    await adrZh.ensureFull(item);
    assert.ok(adrZh.cachedFor(item).hasFull);
    assert.equal(calls.length, 2);

    // 只改 mtime（size 不變）
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file, later, later);
    const touched = itemFor(file);
    assert.equal(touched.size, item.size);
    assert.equal(adrZh.cachedFor(touched), null, 'mtime 改變應視為失效');

    // 改內容（size 改變）；以原 mtime 傳入，確認 size 也會讓快取失效
    fs.writeFileSync(file, item.body + '\n## Extra\nMore.\n', 'utf8');
    const grown = { ...itemFor(file), mtimeMs: item.mtimeMs };
    assert.notEqual(grown.size, item.size);
    assert.equal(adrZh.cachedFor(grown), null, 'size 改變應視為失效');

    const s = await adrZh.ensureSummary(touched);
    assert.equal(s.cached, false);
    assert.equal(calls.length, 3);
    // 新簽章的記錄只帶摘要，舊的全文翻譯不應沿用
    assert.equal(adrZh.cachedFor(touched).hasFull, false);
  });

  it('同一檔案的並行請求只會呼叫一次 CLI（in-flight dedupe）', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    adrZh.setRunner(async (args) => {
      calls.push(args);
      await gate;
      return { data: { titleZh: '並行', tldrZh: '只跑一次。' } };
    });
    const item = itemFor(makeAdr());
    const ps = [adrZh.ensureSummary(item), adrZh.ensureSummary(item), adrZh.ensureSummary(item)];
    await new Promise((r) => setImmediate(r));
    assert.equal(adrZh.inFlightCount(), 1);
    release();
    const out = await Promise.all(ps);
    assert.equal(calls.length, 1);
    assert.ok(out.every(o => o.title === '並行'));
    assert.equal(adrZh.inFlightCount(), 0);
  });

  it('生成失敗不寫入快取且可重試', async () => {
    adrZh.setRunner(async () => { throw new Error('boom'); });
    const item = itemFor(makeAdr());
    await assert.rejects(adrZh.ensureSummary(item), /boom/);
    assert.equal(adrZh.cachedFor(item), null);
    assert.equal(adrZh.inFlightCount(), 0);
  });

  it('全文翻譯依 ## 章節切段，且不切斷程式碼區塊', async () => {
    const big = 'x'.repeat(300);
    const body = ['# Title', 'intro', '## A', big, '## B', '```', '## not a heading', big, '```', '## C', big].join('\n');
    const chunks = adrZh.splitIntoChunks(body, 400);
    assert.ok(chunks.length >= 3);
    assert.ok(chunks.some(c => c.includes('## not a heading') && c.includes('## B')), 'code fence 內的 ## 不可當作切點');
    assert.equal(chunks.join('\n'), body);

    const file = makeAdr(body);
    const res = await adrZh.ensureFull(itemFor(file));
    assert.equal(res.cached, false);
    assert.ok(res.markdown.startsWith('中文：'));
  });

  it('adr-zh.json 損毀時備份並改用空白資料', () => {
    fs.mkdirSync(path.dirname(adrZh.FILE), { recursive: true });
    fs.writeFileSync(adrZh.FILE, '{ not json', 'utf8');
    const origErr = console.error;
    console.error = () => {};
    try { adrZh.loadFromDisk(); } finally { console.error = origErr; }
    const backups = fs.readdirSync(path.dirname(adrZh.FILE)).filter(n => n.startsWith('adr-zh.json.broken-'));
    assert.ok(backups.length >= 1, '應產生 .broken-* 備份');
    const item = itemFor(makeAdr());
    assert.equal(adrZh.cachedFor(item), null);
  });

  it('parseStructured 能解析 structured_output 與 result 內嵌 JSON', () => {
    const a = adrZh.parseStructured(JSON.stringify({ structured_output: { titleZh: '甲', tldrZh: '乙' } }), ['titleZh', 'tldrZh']);
    assert.equal(a.data.titleZh, '甲');
    const b = adrZh.parseStructured(JSON.stringify({ result: '```json\n{"markdown":"# 標題"}\n```' }), ['markdown']);
    assert.equal(b.data.markdown, '# 標題');
    assert.throws(() => adrZh.parseStructured(JSON.stringify({ is_error: true, result: 'quota' }), ['markdown']), /quota/);
  });
});
