'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const owner = require('../lib/shell-owner');

const T0 = 1_800_000_000_000;
const term = () => ({ id: 'tab1', pid: 100, startedAt: T0 });
const tbl = (rows) => new Map(rows.map(([pid, ppid, startedAt]) => [pid, { ppid, startedAt }]));

describe('shell-owner: 判定 claude 是否在此 CLI 分頁執行', () => {
  it('withTermEnv 帶入分頁標記，WSLENV 保留既有項目且不重複', () => {
    const env = owner.withTermEnv({ WSLENV: `FOO/p:${owner.TERM_ENV}/u` }, 'tab2', 'win32');
    assert.equal(env[owner.TERM_ENV], 'tab2');
    assert.equal(env.WSLENV, `FOO/p:${owner.TERM_ENV}/u`);
    assert.equal(owner.withTermEnv({}, 'x', 'linux').WSLENV, undefined);
  });

  it('environ 需完全符合分頁 id', () => {
    assert.equal(owner.verdictFromEnviron(`A=1\0${owner.TERM_ENV}=tab1\0`, 'tab1'), 'mine');
    assert.equal(owner.verdictFromEnviron(`${owner.TERM_ENV}=tab12\0`, 'tab1'), 'foreign');
    assert.equal(owner.verdictFromEnviron('A=1\0', 'tab1'), 'foreign');
  });

  it('父程序鏈：分頁內／其他終端機／斷鏈／pid 重用', () => {
    assert.equal(owner.verdictFromAncestry(102, term(), tbl([[102, 101, T0 + 9000], [101, 100, T0 + 5000], [100, 1, T0]])), 'mine');
    assert.equal(owner.verdictFromAncestry(202, term(), tbl([[202, 201, T0 + 9000], [201, 1, T0 - 60_000]])), 'foreign');
    assert.equal(owner.verdictFromAncestry(302, term(), tbl([[302, 301, T0 + 9000]])), 'unknown');
    assert.equal(owner.verdictFromAncestry(402, term(), tbl([[402, 100, T0 + 1000], [100, 1, T0 + 5000]])), 'unknown');
  });

  it('同一 session 另有分頁開著時仍歸給此分頁；別處新開的對話列為 foreign；無法判定者不列入', async () => {
    const entries = [
      { pid: 1, sessionId: 'resumed', startedAt: T0 - 3_000_000, wslDistro: 'd' }, // 舊分頁
      { pid: 2, sessionId: 'resumed', startedAt: T0 + 15_000, wslDistro: 'd' },    // 此分頁手動 --resume
      { pid: 3, sessionId: 'wezterm', startedAt: T0 + 200_000 },
      { pid: 4, sessionId: 'unsure', startedAt: T0 + 300_000 },
      { pid: 5, sessionId: 'gone', startedAt: T0 + 300_000 },
    ];
    const probed = [];
    const probeFn = async (_t, e) => { probed.push(e.pid); return { 2: 'mine', 3: 'foreign', 4: 'unknown', 5: 'dead' }[e.pid]; };
    const t = term();
    const r = await owner.classify(t, entries, { probeFn, now: 1 });
    assert.deepEqual(r.mine.map(e => e.pid), [2]);
    assert.deepEqual([...r.foreign], ['wezterm']);
    assert.deepEqual(probed, [2, 3, 4, 5], '早於分頁啟動的程序不必探測');
    await owner.classify(t, entries, { probeFn, now: 2 });
    assert.deepEqual(probed.slice(4), [5], '已判定者走快取');
  });

  it('真實程序表：子程序可追溯到本程序', async () => {
    const startedAt = Date.now() - 1000;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const table = await owner.readProcessTable();
      assert.equal(owner.verdictFromAncestry(child.pid, { id: 'x', pid: process.pid, startedAt }, table), 'mine');
    } finally { child.kill(); }
  });
});
