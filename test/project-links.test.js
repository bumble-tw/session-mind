'use strict';
const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-links-test-'));
process.env.SESSION_MIND_DATA_DIR = path.join(tmpRoot, 'data');
const vaultDir = path.join(tmpRoot, 'vault');
process.env.SESSION_MIND_OBSIDIAN_VAULT = vaultDir;
delete process.env.SESSION_MIND_SUMMARY_MOCK;

function write(file, text = '# t\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

// 範例 repo：原生專案技能、另一個技能資料夾、ADR、概念文件、node_modules 雜訊
const repo = path.join(tmpRoot, 'demo-repo');
fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
write(path.join(repo, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: 部署\n---\n本文');
write(path.join(repo, 'tools', 'skills', 'lint-fix', 'SKILL.md'), '---\nname: lint-fix\ndescription: 修 lint\n---\n修正');
write(path.join(repo, 'docs', 'decisions', '0001-use-sqlite.md'), '# Use SQLite\n');
write(path.join(repo, 'docs', 'decisions', '0002-use-node.md'), '# Use Node\n');
write(path.join(repo, 'docs', 'concepts', 'event-bus.md'), '# 事件匯流排\n\n用來解耦模組的發佈訂閱機制。\n');
write(path.join(repo, 'node_modules', 'pkg', 'README.md'));
write(path.join(vaultDir, 'Concepts', 'x.md'));
write(path.join(vaultDir, 'Projects', 'demo-repo', '規格.md'), '# 規格翻譯\n內容');
write(path.join(vaultDir, 'Projects', 'other', 'a.md'));

const links = require('../lib/project-links');
const skills = require('../lib/skills');

after(() => {
  links.setRunner(null);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('project-links：AI 偵測專案資料夾並依 repo 記住', () => {
  let calls;
  beforeEach(() => {
    calls = [];
    links.remove(repo);
    links.setRunner(async ({ prompt }) => {
      calls.push(prompt);
      return {
        data: {
          skillsDirs: ['R:tools/skills', 'R:not/in/list'],
          cardDirs: ['V:Projects/demo-repo', 'R:docs/concepts', 'V:../../etc'],
          adrDir: 'R:docs/decisions',
          reason: '依資料夾名稱判斷',
        },
      };
    });
  });

  it('候選清單排除 node_modules，標出技能與 ADR 樣式', async () => {
    const cands = await links.scanRepo(repo);
    const rels = cands.map(c => c.rel);
    assert.ok(rels.includes('.claude/skills'));
    assert.ok(rels.includes('docs/decisions'));
    assert.ok(!rels.some(r => r.startsWith('node_modules')));
    assert.equal(cands.find(c => c.rel === 'docs/decisions').adrLike, 2);
    assert.equal(cands.find(c => c.rel === 'tools/skills').skills, 1);
  });

  it('只接受候選清單內的代號，並一律納入 .claude/skills', async () => {
    const e = await links.detect(repo);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /V:Projects\/demo-repo/);
    assert.deepEqual(e.skillsDirs, [path.join(repo, '.claude', 'skills'), path.join(repo, 'tools', 'skills')]);
    assert.deepEqual(e.cardDirs, [path.join(vaultDir, 'Projects', 'demo-repo'), path.join(repo, 'docs', 'concepts')]);
    assert.equal(e.adrDir, path.join(repo, 'docs', 'decisions'));
    assert.equal(e.by, 'ai');
  });

  it('同一個 repo 第二次（含子資料夾 cwd）直接用記憶，不再呼叫 AI', async () => {
    await links.detect(repo);
    const again = await links.detect(path.join(repo, 'docs'));
    assert.equal(calls.length, 1);
    assert.equal(again.cached, true);
    const look = await links.lookup(path.join(repo, 'docs', 'concepts'));
    assert.equal(look.status, 'done');
    // 寫入磁碟：重新載入後仍在
    links._reload();
    assert.ok(links.get(repo));
  });

  it('force 會重新偵測；同時多次呼叫只跑一次', async () => {
    await links.detect(repo);
    await Promise.all([links.detect(repo, { force: true }), links.detect(repo, { force: true })]);
    assert.equal(calls.length, 2);
  });

  it('家目錄不偵測', async () => {
    await assert.rejects(() => links.detect(os.homedir()), /家目錄/);
    assert.equal((await links.lookup(os.homedir())).status, 'unsupported');
  });

  it('AI 失敗時記錄錯誤狀態、不寫入紀錄', async () => {
    links.setRunner(async () => { throw new Error('boom'); });
    await assert.rejects(() => links.detect(repo), /boom/);
    const look = await links.lookup(repo);
    assert.equal(look.status, 'error');
    assert.equal(look.entry, null);
  });

  it('專案筆記清單與讀取；路徑穿越被擋下', async () => {
    const e = await links.detect(repo);
    const notes = await links.listNotes(e);
    const titles = notes.map(n => n.title).sort();
    assert.deepEqual(titles, ['事件匯流排', '規格翻譯']);
    const ev = notes.find(n => n.title === '事件匯流排');
    assert.equal(ev.oneLiner, '用來解耦模組的發佈訂閱機制。');
    const full = links.getNote(e, ev.id);
    assert.match(full.body, /發佈訂閱/);
    assert.throws(() => links.getNote(e, '1:../decisions/0001-use-sqlite.md'), /不在專案筆記資料夾內/);
  });

  it('skills.list 合併專案技能並標示 native', async () => {
    const e = await links.detect(repo);
    const list = skills.list(e.skillsDirs, { repoRoot: repo });
    const deploy = list.find(s => s.name === 'deploy');
    const lint = list.find(s => s.name === 'lint-fix');
    assert.equal(deploy.scope, 'project');
    assert.equal(deploy.native, true);
    assert.equal(lint.native, false);
    assert.ok(skills.get('lint-fix', e.skillsDirs, { repoRoot: repo }).body.includes('修正'));
    assert.equal(skills.get('lint-fix'), null);
  });
});
