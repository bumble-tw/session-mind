'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'smind-clear-')));
process.env.SESSION_MIND_DATA_DIR = path.join(tmp, 'unit-data');
const clearLinks = require('../lib/clear-links');
const { SessionState, assemble, slug } = require('../lib/parse');
const { forkSession } = require('../lib/fork');

const user = (uuid, parentUuid, content, ts, extra = {}) => ({ type: 'user', uuid, parentUuid, timestamp: ts, message: { role: 'user', content }, ...extra });
const CLEAR = '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>';
const writeLog = (file, recs) => fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n');

after(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

describe('clear-links: /clear 接續關聯', () => {
  it('rootOf 沿連續 /clear 找回原畫板；重複、循環與格式不符的關聯不寫入', () => {
    assert.equal(clearLinks.add('c1', { anchor: 'p2', root: 'p1' }), true);
    assert.equal(clearLinks.add('c2', { anchor: 'q1', root: 'c1' }), true);
    assert.equal(clearLinks.rootOf('c2'), 'p1');
    assert.equal(clearLinks.rootOf('other'), 'other');
    assert.equal(clearLinks.add('c1', { anchor: 'x', root: 'y' }), false);
    assert.equal(clearLinks.add('p1', { anchor: 'q1', root: 'c2' }), false);
    assert.equal(clearLinks.add('n1', { anchor: '', root: 'p1' }), false);
    assert.equal(clearLinks.anchorOf('constructor'), '');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(clearLinks.FILE, 'utf8')).links), ['c1', 'c2']);
  });

  it('isClearOf 只認同一程序剛執行的 /clear，排除 /resume 與重新啟動的 claude', () => {
    const at = Date.parse('2026-12-24T06:00:00Z');
    const base = {
      seen: { pid: 1, startedAt: 10, sessionId: 'old', at }, entry: { pid: 1, startedAt: 10 },
      prevSessionId: 'old', rootIsClear: true, rootTs: '2026-12-24T06:00:01Z',
    };
    assert.equal(clearLinks.isClearOf(base), true);
    assert.equal(clearLinks.isClearOf({ ...base, rootIsClear: false }), false);
    assert.equal(clearLinks.isClearOf({ ...base, rootTs: '2026-12-24T05:00:00Z' }), false, '以前清除過的對話');
    assert.equal(clearLinks.isClearOf({ ...base, rootTs: '' }), false);
    assert.equal(clearLinks.isClearOf({ ...base, entry: { pid: 2, startedAt: 10 } }), false);
    assert.equal(clearLinks.isClearOf({ ...base, prevSessionId: 'else' }), false);
    assert.equal(clearLinks.isClearOf({ ...base, seen: null }), false);
  });

  it('assemble 把 /clear 節點接在指定節點後，不誤標為分支；從清除後的節點分岔只帶清除後的內容', async () => {
    const dir = path.join(tmp, 'asm');
    fs.mkdirSync(dir);
    writeLog(path.join(dir, 'old.jsonl'), [
      user('p1', null, '提問一', '2026-12-24T01:00:00Z'), user('p2', 'p1', '提問二', '2026-12-24T01:01:00Z'),
    ]);
    writeLog(path.join(dir, 'new.jsonl'), [
      user('cv', null, '<local-command-caveat>x</local-command-caveat>', '2026-12-24T02:00:00Z', { isMeta: true }),
      user('cl', 'cv', CLEAR, '2026-12-24T02:00:00Z'), user('p3', 'cl', '清除後提問', '2026-12-24T02:01:00Z'),
    ]);
    const load = (n) => { const s = new SessionState(path.join(dir, n)); s.update(); return s; };
    const states = [load('old.jsonl'), load('new.jsonl')];
    const linked = assemble(states, { clearAnchorOf: (id) => (id === 'cl' ? 'p2' : '') });
    const cl = linked.out.find(t => t.id === 'cl');
    assert.deepEqual([cl.parent, cl.cleared, cl.forkedBranch], ['p2', true, false]);
    assert.equal(linked.turns.get('p3').parent, 'cl');
    assert.ok(linked.out.find(t => t.id === 'p1').active, '清除前的節點仍在目前路徑上');
    assert.equal(linked.title, '提問一');

    const missing = assemble(states, { clearAnchorOf: () => 'deleted-node' });
    assert.equal(missing.turns.get('cl').parent, 'root', '接續點不存在時退回根節點');

    const f = await forkSession(states[1], 'p3', linked.turns);
    const ids = fs.readFileSync(f.file, 'utf8').trim().split('\n').map(l => JSON.parse(l).uuid).filter(Boolean);
    assert.deepEqual(ids, ['cv', 'cl', 'p3']);
  });
});

// 假的 claude：登錄 sessions/<pid>.json、寫入紀錄檔；收到 /clear 換新 session、/resume <id> 切換對話，其餘輸入當成提問
const FAKE = `
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [,, projects, sessions, flag, sid] = process.argv;
const dir = path.join(projects, process.cwd().replace(/[^A-Za-z0-9]/g, '-')); fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(sessions, { recursive: true });
let cur = sid, parent = null; const startedAt = Date.now();
const file = () => path.join(dir, cur + '.jsonl');
if (fs.existsSync(file())) parent = JSON.parse(fs.readFileSync(file(), 'utf8').trim().split('\\n').pop()).uuid;
const reg = () => fs.writeFileSync(path.join(sessions, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: cur, cwd: process.cwd(), startedAt, kind: 'interactive' }));
const add = (content) => { const uuid = crypto.randomUUID(); fs.appendFileSync(file(), JSON.stringify({ type: 'user', uuid, parentUuid: parent, sessionId: cur, cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role: 'user', content } }) + '\\n'); parent = uuid; };
reg(); console.log('FAKE-READY');
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  l = l.trim(); if (!l) return;
  if (l === '/clear') { cur = crypto.randomUUID(); parent = null; add(${JSON.stringify(CLEAR)}); reg(); }
  else if (l.startsWith('/resume ')) { cur = l.slice(8); reg(); }
  else add(l);
});
`;

describe('clear-links: 在真實終端機分頁執行 /clear（端到端）', { concurrency: true }, () => {
  // 兩個分頁使用不同工作目錄，才能同時執行而不互相影響
  const work = path.join(tmp, 'work');
  const shellWork = path.join(tmp, 'shell-work');
  const projects = path.join(tmp, 'projects');
  const sessions = path.join(tmp, 'cfg', 'sessions');
  const fake = path.join(tmp, 'fake.js');
  let srv, base, port, shellTab;

  const seed = (id, cwd, prompts) => {
    fs.mkdirSync(path.join(projects, slug(cwd)), { recursive: true });
    writeLog(path.join(projects, slug(cwd), `${id}.jsonl`), prompts.map((p, i) => user(`${id}-${i + 1}`, i ? `${id}-${i}` : null, p, `2026-12-20T0${i}:00:00Z`, { cwd })));
  };
  const api = async (p, body) => {
    const r = await fetch(base + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-session-mind': '1', Origin: base }, body: JSON.stringify(body) } : {});
    const j = await r.json();
    assert.ok(r.ok, `${p}: ${JSON.stringify(j)}`);
    return j;
  };
  const until = async (fn, what) => {
    const end = Date.now() + 25_000;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) assert.fail(`逾時：${what}`);
      await new Promise(r => setTimeout(r, 250));
    }
  };
  const termOf = async (id) => (await api('/api/terminals')).find(t => t.id === id);
  const connect = async (id) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term/${id}`, { origin: base });
    let out = '';
    ws.on('message', (d) => { out += String(d); });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    return { type: (s) => ws.send(JSON.stringify({ type: 'input', data: `${s}\r` })), out: () => out };
  };
  const tree = async (key) => (await api(`/api/group/${key}/export`)).nodes;

  before(async () => {
    for (const d of [work, shellWork]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(fake, FAKE);
    const q = (s) => `"${s}"`;
    const bin = path.join(tmp, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    const cmd = [process.execPath, fake, projects, sessions].map(q).join(' ');
    fs.writeFileSync(bin, process.platform === 'win32' ? `@echo off\r\n${cmd} %*\r\n` : `#!/bin/sh\nexec ${cmd} "$@"\n`, { mode: 0o755 });
    seed('aaaa', work, ['主線一', '主線二', '主線三']);
    seed('bbbb', shellWork, ['CLI 分頁提問']);
    seed('cccc', work, ['另一個對話']);
    port = await new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
    base = `http://127.0.0.1:${port}`;
    srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      stdio: 'ignore', windowsHide: true,
      env: { ...process.env, PORT: String(port), CLAUDE_PROJECTS_DIR: projects, CLAUDE_CONFIG_DIR: path.join(tmp, 'cfg'),
        AGY_DATA_DIR: path.join(tmp, 'agy'), SESSION_MIND_DATA_DIR: path.join(tmp, 'data'), CLAUDE_BIN: bin, AGY_BIN: bin, SESSION_MIND_SUMMARY_MOCK: '1' },
    });
    await until(() => fetch(`${base}/api/health`).then(r => r.ok, () => false), '伺服器啟動');
    // CLI 分頁先綁定完成再同時操作：綁定的備援邏輯會猜「最新紀錄檔」，不能與另一分頁產生新檔同時發生
    const since = Date.now();
    const { term } = await api('/api/terminals/new', { engine: 'shell', cwd: shellWork });
    const ws = await connect(term.id);
    await until(() => ws.out().length > 60, 'shell 啟動');
    const quote = (s) => (/\s/.test(s) ? `"${s}"` : s);
    ws.type(`node ${[fake, projects, sessions, '--resume', 'bbbb'].map(s => quote(s.replace(/\\/g, '/'))).join(' ')}`);
    await until(async () => { try { return (await fetch(`${base}/api/find?shellSince=${since}&termId=${term.id}`)).ok; } catch { return false; } }, 'CLI 分頁綁定');
    assert.equal((await termOf(term.id)).groupKey, 'g-bbbb-1');
    shellTab = { term, ws };
  });

  after(async () => {
    if (!srv) return;
    try { for (const t of await api('/api/terminals')) await api(`/api/terminals/${t.id}/close`, {}); } catch { /* 伺服器已結束 */ }
    const gone = new Promise(r => srv.once('exit', r));
    srv.kill();
    await gone;
  });

  it('Claude 分頁：接在該 CLI 停留的節點（分支），連續清除續接同畫板；/resume 到別的對話不併入', async () => {
    // 從中間節點開分支：CLI 停在「主線二」，不是主線末端
    const { term } = await api('/api/group/g-aaaa-1/open', { from: 'aaaa-2', branch: true, confirmed: true });
    const ws = await connect(term.id);
    await until(() => ws.out().includes('FAKE-READY'), '假 claude 啟動');
    await new Promise(r => setTimeout(r, 2500)); // 讓伺服器至少看過一次原 session
    ws.type('/clear');
    const first = await until(async () => { const t = await termOf(term.id); return t.sessionId !== term.sessionId && t; }, '改綁新 session');
    assert.equal(first.groupKey, 'g-aaaa-1', '留在同一個畫板');
    assert.equal(first.label, term.label);
    ws.type('new question');
    const nodes = await until(async () => { const n = await tree('g-aaaa-1'); return n.some(x => x.prompt === 'new question') && n; }, '新節點出現');
    const cl = nodes.find(n => n.prompt === '/clear');
    assert.equal(cl.parentId, 'aaaa-2');
    assert.equal(cl.contextCleared, true);
    assert.equal(nodes.find(n => n.prompt === 'new question').parentId, cl.id);
    assert.ok(nodes.some(n => n.id === 'aaaa-3'), '歷史節點保留');

    await new Promise(r => setTimeout(r, 2500));
    ws.type('/clear');
    const second = await until(async () => { const t = await termOf(term.id); return t.sessionId !== first.sessionId && t; }, '第二次改綁');
    assert.equal(second.groupKey, 'g-aaaa-1');
    const again = (await tree('g-aaaa-1')).filter(n => n.prompt === '/clear');
    assert.equal(again.length, 2);
    assert.equal(again.find(n => n.id !== cl.id).parentId, nodes.find(n => n.prompt === 'new question').id);
    assert.deepEqual((await api('/api/groups')).map(g => [g.key, g.title]).sort(), [['g-aaaa-1', '主線一'], ['g-bbbb-1', 'CLI 分頁提問'], ['g-cccc-1', '另一個對話']]);

    ws.type('/resume cccc');
    const moved = await until(async () => { const t = await termOf(term.id); return t.sessionId === 'cccc' && t; }, '/resume 改綁');
    assert.equal(moved.groupKey, 'g-cccc-1');
  });

  it('單純 CLI 分頁：手動啟動的 claude 執行 /clear 後留在同一個畫板', async () => {
    const { term, ws } = shellTab;
    await new Promise(r => setTimeout(r, 3000));
    ws.type('/clear');
    const t = await until(async () => { const x = await termOf(term.id); return x.sessionId !== 'bbbb' && x; }, 'CLI 分頁改綁');
    assert.equal(t.groupKey, 'g-bbbb-1');
    assert.equal((await tree('g-bbbb-1')).find(n => n.prompt === '/clear').parentId, 'bbbb-1');
  });
});
