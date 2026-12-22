'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sm branch'note-"));
process.env.SESSION_MIND_DATA_DIR = TMP;
const note = require('../lib/branch-note');
const terminal = require('../lib/terminal');

const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;

describe('branch-note: 開分支時告訴 Agent 它在分支裡', () => {
  const transcript = path.join(TMP, 'sid-1.jsonl');
  before(() => fs.writeFileSync(transcript, '{"uuid":"a"}\n'));
  after(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('說明應包含分岔點、目的、後續回合數與狀態檔路徑', () => {
    const t = note.buildNote({ sessionId: 's', anchor: '討論\n權限', purpose: ' 只想弄懂\nLF tag ', laterTurns: 3, stateFiles: ['notes/x_build_state.md'] });
    assert.match(t, /「討論 權限」/);
    assert.match(t, /分支目的：只想弄懂 LF tag/);
    assert.match(t, /3 個回合/);
    assert.match(t, /notes\/x_build_state\.md/);
    assert.match(t, /不要主動繼續主線/);
  });

  it('目的留空與沒有狀態檔時應有合理的預設說明', () => {
    const t = note.buildNote({ sessionId: 's' });
    assert.match(t, /使用者尚未說明/);
    assert.match(t, /先問使用者/);
    assert.doesNotMatch(t, /最新進度/);
    assert.ok(note.buildNote({ sessionId: 's', purpose: 'x'.repeat(5000) }).length < 800);
  });

  it('countLaterTurns 只計節點之後的對話回合，不含側卡片與祖先', () => {
    const turns = new Map([
      ['root', { kind: 'root' }],
      ['a', { kind: 'prompt', parent: 'root' }],
      ['b', { kind: 'prompt', parent: 'a' }],
      ['c', { kind: 'prompt', parent: 'b' }],
      ['d', { kind: 'prompt', parent: 'a' }],
      ['s', { kind: 'summary', parent: 'b' }],
    ]);
    assert.equal(note.countLaterTurns(turns, 'a'), 3);
    assert.equal(note.countLaterTurns(turns, 'b'), 1);
    assert.equal(note.countLaterTurns(turns, 'c'), 0);
  });

  it('toCliPath 應轉成 WSL 內部可讀的路徑', () => {
    assert.equal(note.toCliPath('C:\\a\\b.json'), 'C:/a/b.json');
    assert.equal(note.toCliPath('C:\\a\\b.json', 'Ubuntu'), '/mnt/c/a/b.json');
    assert.equal(note.toCliPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\x.jsonl', 'Ubuntu'), '/home/me/x.jsonl');
  });

  it('hook：首次開啟注入、已注入過則略過、壓縮後補上；上一層分支的標記不影響', { skip: !hasSh }, () => {
    note.write({ sessionId: 'sid-1', transcriptFile: transcript, purpose: '試 $HOME `x` "引號"' });
    const entries = JSON.parse(fs.readFileSync(note.settingsFor('sid-1'), 'utf8')).hooks.SessionStart;
    const run = (m) => spawnSync('sh', ['-c', entries.find(e => e.matcher === m).hooks[0].command], { encoding: 'utf8' }).stdout;

    fs.appendFileSync(transcript, note.markerOf('parent') + '\n');
    const out = JSON.parse(run('resume')).hookSpecificOutput;
    assert.equal(out.hookEventName, 'SessionStart');
    assert.ok(out.additionalContext.includes('試 $HOME `x` "引號"'));

    fs.appendFileSync(transcript, note.markerOf('sid-1') + '\n');
    assert.equal(run('resume'), '');
    assert.ok(run('compact').includes('分支說明'));
  });

  it('forkSession：不夾帶兄弟分支的說明並接回父節點，但保留歷史中間的說明', async () => {
    const { forkSession } = require('../lib/fork');
    const n = (uuid, parentUuid) => ({ type: 'attachment', uuid, parentUuid, sessionId: 'src', attachment: { type: 'hook_additional_context', content: [note.markerOf('sib')] } });
    const recs = [
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'src' },
      n('n1', 'u1'),
      { type: 'assistant', uuid: 'a1', parentUuid: 'n1', sessionId: 'src' },
      n('n2', 'a1'),
      n('n3', 'n2'),
      { type: 'system', uuid: 'x1', parentUuid: 'n3', sessionId: 'src' },
    ];
    const file = path.join(TMP, 'src.jsonl');
    fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
    const f = await forkSession({ file, title: 'T', records: new Map(), pathRecords: () => ({ uuids: new Set(recs.map(r => r.uuid)), end: 'x1' }) }, 'u1');
    const out = fs.readFileSync(f.file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.uuid);
    assert.deepEqual(out.map(r => [r.uuid, r.parentUuid]), [['u1', null], ['n1', 'u1'], ['a1', 'n1'], ['x1', 'a1']]);
    assert.ok(out.every(r => r.sessionId === f.id));
  });

  it('settingsFor 對一般 session、非法 id 與已移除者回傳空字串', () => {
    assert.equal(note.settingsFor('other'), '');
    assert.equal(note.settingsFor('../x'), '');
    note.write({ sessionId: 'sid-2', transcriptFile: transcript });
    assert.ok(note.settingsFor('sid-2'));
    note.remove('sid-2');
    assert.equal(note.settingsFor('sid-2'), '');
  });

  it('spawnCommand 只在有設定檔時加上 --settings', () => {
    const base = { engine: 'claude', sessionId: 's', resume: true };
    assert.ok(!terminal.spawnCommand(base).args.includes('--settings'));
    assert.deepEqual(terminal.spawnCommand({ ...base, settingsFile: 'C:/x.json' }).args.slice(-4), ['--resume', 's', '--settings', 'C:/x.json']);
  });

  it('WSL 啟動腳本：設定檔讀得到才帶 --settings，讀不到仍保留 --resume', { skip: process.platform !== 'win32' || !hasSh }, () => {
    const run = (f) => {
      const a = terminal.spawnCommand({ engine: 'claude', sessionId: 's', resume: true, wslDistro: 'Ubuntu', settingsFile: f }).args;
      const i = a.indexOf('-lc');
      return spawnSync('sh', ['-c', a[i + 1].replace('exec claude', 'printf "%s|"'), ...a.slice(i + 2)], { encoding: 'utf8' }).stdout;
    };
    const ok = transcript.replace(/\\/g, '/');
    assert.equal(run(ok), `--settings|${ok}|--resume|s|`);
    assert.equal(run('/nope/x.json'), '--resume|s|');
  });
});
