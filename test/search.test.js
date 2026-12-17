'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { searchTurns, normQuery, makeSnippet } = require('../lib/search');

function mkTurns() {
  const list = [
    { id: 'root', kind: 'root', text: '' },
    {
      id: 'a', kind: 'prompt', text: '怎麼設定 S3 bucket policy？', ts: '2026-12-01T00:00:00Z',
      items: [{ userText: '怎麼設定 S3 bucket policy？', blocks: [
        { t: 'text', text: '前言'.repeat(300) + '要在 Principal 欄位指定 IAM role，並以 Condition 限制來源 VPC endpoint。' },
        { t: 'tool', name: 'Bash', summary: 'aws s3api get-bucket-policy' },
      ] }],
    },
    { id: 'b', kind: 'prompt', text: 'Lambda 冷啟動', items: [{ blocks: [{ t: 'text', text: '用 provisioned concurrency' }] }] },
    { id: 's', kind: 'summary', text: 'AI 摘要', summaryItems: [{ label: '權限', detail: 'bucket policy 搭配 IAM role' }] },
    { id: 'd', kind: 'diff', text: 'Git Diff', paths: ['lib/search.js'] },
    { id: 'x', kind: 'explore', text: 'VPC endpoint', exploreTerm: 'VPC endpoint', exploreSummary: '私有網路連到 AWS 服務的入口' },
  ];
  const turns = new Map(list.map(t => [t.id, t]));
  return { turns, out: list };
}

describe('search: normQuery', () => {
  it('不分大小寫、去重、空白分隔', () => {
    assert.deepEqual(normQuery('  Bucket   bucket POLICY '), ['bucket', 'policy']);
    assert.deepEqual(normQuery(''), []);
    assert.deepEqual(normQuery(null), []);
  });
});

describe('search: searchTurns', () => {
  it('能找到截斷位置之後的回覆全文（畫布只帶前 400 字）', () => {
    const { turns, out } = mkTurns();
    const r = searchTurns(turns, out, 'condition');
    assert.equal(r.total, 1);
    assert.equal(r.results[0].id, 'a');
    assert.equal(r.results[0].field, 'reply');
    assert.match(r.results[0].snippet.text, /Condition/);
    const [s, e] = r.results[0].snippet.marks[0];
    assert.equal(r.results[0].snippet.text.slice(s, e).toLowerCase(), 'condition');
  });

  it('多關鍵字為 AND，可跨欄位命中；結果依畫布順序', () => {
    const { turns, out } = mkTurns();
    const r = searchTurns(turns, out, 'bucket iam');
    assert.deepEqual(r.results.map(x => x.id), ['a', 's']);
    assert.ok(r.results[0].fields.includes('prompt'));
    assert.ok(r.results[0].fields.includes('reply'));
  });

  it('搜尋 AI 摘要、Diff 路徑、名詞探索與工具摘要', () => {
    const { turns, out } = mkTurns();
    assert.deepEqual(searchTurns(turns, out, 'search.js').results.map(x => x.id), ['d']);
    assert.equal(searchTurns(turns, out, 'search.js').results[0].field, 'file');
    assert.deepEqual(searchTurns(turns, out, '私有網路').results.map(x => x.id), ['x']);
    assert.equal(searchTurns(turns, out, 'get-bucket-policy').results[0].field, 'tool');
  });

  it('搜尋節點標註（名稱、備註、標籤），名稱優先作為片段欄位', () => {
    const { turns, out } = mkTurns();
    const anns = { b: { title: '冷啟動結論', note: '改用 SnapStart', tags: ['perf'] } };
    const getAnn = (id) => anns[id] || null;
    const r1 = searchTurns(turns, out, '冷啟動', { getAnn });
    assert.equal(r1.results[0].field, 'title');
    assert.equal(r1.results[0].fieldLabel, '名稱');
    assert.equal(searchTurns(turns, out, 'snapstart', { getAnn }).results[0].field, 'note');
    assert.equal(searchTurns(turns, out, '#perf', { getAnn }).results[0].field, 'tag');
  });

  it('不回傳 root；空查詢回傳空結果；limit 截斷但 total 保留', () => {
    const { turns, out } = mkTurns();
    assert.equal(searchTurns(turns, out, '   ').total, 0);
    const r = searchTurns(turns, out, 'a', { limit: 2 });
    assert.ok(r.total > 2);
    assert.equal(r.results.length, 2);
    assert.equal(r.truncated, true);
    assert.ok(!r.results.some(x => x.id === 'root'));
  });
});

describe('search: makeSnippet', () => {
  it('長文以命中位置為中心截取並加上省略號', () => {
    const text = 'x'.repeat(500) + 'NEEDLE' + 'y'.repeat(500);
    const sn = makeSnippet(text, ['needle']);
    assert.ok(sn.text.startsWith('…'));
    assert.ok(sn.text.endsWith('…'));
    assert.ok(sn.text.length < 220);
    assert.equal(sn.text.slice(sn.marks[0][0], sn.marks[0][1]), 'NEEDLE');
  });
  it('重疊的關鍵字區段會合併', () => {
    const sn = makeSnippet('abcdef', ['abc', 'bcd']);
    assert.deepEqual(sn.marks, [[0, 4]]);
  });
});
