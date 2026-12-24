'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const gitDiff = require('../lib/git-diff');
const { SessionState, assemble, turnDetail } = require('../lib/parse');

const tmpDirs = [];
function makeTmpDir(prefix = 'smind-diff-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('git-diff detection & parsing', () => {
  it('parses explicit ```smind-diff block with ref, title, and paths', () => {
    const blocks = gitDiff.parseExplicitDiffBlocks([
      '以下是你需要檢查的差異：',
      '```smind-diff',
      'title: Auth 重構差異',
      'ref: main...HEAD',
      '- lib/auth.js',
      '- `public/app.js` — 更新 UI',
      '# 忽略註解',
      'server.js',
      '```',
    ].join('\n'));
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].title, 'Auth 重構差異');
    assert.equal(blocks[0].refSpec, 'main...HEAD');
    assert.deepEqual(blocks[0].paths, ['lib/auth.js', 'public/app.js', 'server.js']);
  });

  it('parses git diff shell commands with refs, --staged, and paths', () => {
    const r1 = gitDiff.parseGitDiffCommand('git diff main...HEAD -- lib/parse.js public/app.js', '/repo');
    assert.equal(r1.refSpec, 'main...HEAD');
    assert.deepEqual(r1.paths, ['lib/parse.js', 'public/app.js']);

    const r2 = gitDiff.parseGitDiffCommand('git diff --staged server.js', '/repo');
    assert.equal(r2.refSpec, '--staged');
    assert.deepEqual(r2.paths, ['server.js']);

    const r3 = gitDiff.parseGitDiffCommand('git diff HEAD~1 lib/a.js', '/repo');
    assert.equal(r3.refSpec, 'HEAD~1');
    assert.deepEqual(r3.paths, ['lib/a.js']);
  });

  it('rejects flag injection in sanitizeRefSpec', () => {
    assert.equal(gitDiff.sanitizeRefSpec('--output=/tmp/evil'), '');
    assert.equal(gitDiff.sanitizeRefSpec('--ext-diff'), '');
    assert.equal(gitDiff.sanitizeRefSpec('-U99'), '');
    assert.equal(gitDiff.sanitizeRefSpec('--staged'), '--staged');
    assert.equal(gitDiff.sanitizeRefSpec('main...HEAD'), 'main...HEAD');
    assert.equal(gitDiff.sanitizeRefSpec('HEAD~2'), 'HEAD~2');
    assert.equal(gitDiff.sanitizeRefSpec('commit:abc1234'), 'commit:abc1234');
  });

  it('auto-detects diff node from conversational mention + AI listed paths', () => {
    gitDiff.clearGitDiffCache();
    const desc = gitDiff.detectTurnDiff({
      turnId: 'turn-1',
      promptText: '幫我指出這次修改的 git diff 路徑',
      cwd: 'C:\\repo',
      items: [
        {
          ts: '2026-12-15T10:00:00Z',
          blocks: [
            {
              t: 'text',
              text: '這次有變更的檔案包含：\n- `lib/parse.js`\n- `server.js:120`\n- [style.css](public/style.css)',
            },
          ],
        },
      ],
    });
    assert.ok(desc);
    assert.equal(desc.source, 'mention');
    assert.equal(desc.refLabel, 'HEAD');
    assert.deepEqual(desc.paths, ['public/style.css', 'lib/parse.js', 'server.js']);
  });

  it('does NOT trigger diff node on ordinary turns without git diff intent or explicit block', () => {
    gitDiff.clearGitDiffCache();
    const desc = gitDiff.detectTurnDiff({
      turnId: 'turn-2',
      promptText: '幫我看一下 server.js 的啟動流程',
      cwd: 'C:\\repo',
      items: [
        {
          ts: '2026-12-15T10:01:00Z',
          blocks: [
            { t: 'text', text: '啟動流程在 `server.js` 和 `lib/parse.js` 裡面。' },
          ],
        },
      ],
    });
    assert.equal(desc, null);
  });

  it('extracts paths from git diff tool output when command has no explicit paths', () => {
    gitDiff.clearGitDiffCache();
    const desc = gitDiff.detectTurnDiff({
      turnId: 'turn-3',
      promptText: '看一下改了什麼',
      cwd: 'C:\\repo',
      items: [
        {
          ts: '2026-12-15T10:02:00Z',
          blocks: [
            { t: 'tool', id: 'tc1', name: 'Bash', rawInput: { command: 'git diff --staged' } },
          ],
          results: [
            {
              id: 'tc1',
              text: 'diff --git a/lib/foo.js b/lib/foo.js\n--- a/lib/foo.js\n+++ b/lib/foo.js\n@@ -1 +1 @@\n-old\n+new\n',
            },
          ],
        },
      ],
    });
    assert.ok(desc);
    assert.equal(desc.source, 'command');
    assert.equal(desc.refSpec, '--staged');
    assert.equal(desc.refLabel, 'Staged');
    assert.deepEqual(desc.paths, ['lib/foo.js']);
  });
});

describe('git-diff live repo execution & parse integration', () => {
  it('computes real git diff for modified, untracked, unchanged, and staged files', async () => {
    const repo = makeTmpDir();
    const git = (args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe', encoding: 'utf8' });
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const a = 1;\nconst b = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'same.js'), 'const same = true;\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    // 修改 a.js、新增未追蹤 new.js、保持 same.js 不變
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const a = 10;\nconst b = 2;\nconst c = 3;\n');
    fs.writeFileSync(path.join(repo, 'src', 'new.js'), 'export const x = 42;\n');

    gitDiff.clearGitDiffCache();
    const res = await gitDiff.computeGitDiff({
      cwd: repo,
      refSpec: '',
      paths: ['src/a.js', 'src/new.js', 'src/same.js'],
    }, { force: true });

    assert.equal(res.ok, true);
    assert.equal(res.changedCount, 2);
    assert.equal(res.totalAdditions, 3); // a.js +2, new.js +1
    assert.equal(res.totalDeletions, 1); // a.js -1

    const byPath = new Map(res.files.map(f => [f.path, f]));
    assert.equal(byPath.get('src/a.js').status, 'M');
    assert.equal(byPath.get('src/a.js').additions, 2);
    assert.equal(byPath.get('src/a.js').deletions, 1);
    assert.equal(byPath.get('src/new.js').status, 'U');
    assert.equal(byPath.get('src/new.js').additions, 1);
    assert.equal(byPath.get('src/same.js').status, 'unchanged');

    // Stage a.js and test --staged
    git(['add', 'src/a.js']);
    const stagedRes = await gitDiff.computeGitDiff({
      cwd: repo,
      refSpec: '--staged',
      paths: ['src/a.js', 'src/same.js'],
    }, { force: true });
    assert.equal(stagedRes.ok, true);
    assert.equal(stagedRes.refLabel, 'Staged');
    assert.equal(stagedRes.changedCount, 1);
    assert.equal(stagedRes.totalAdditions, 2);
    assert.equal(stagedRes.totalDeletions, 1);
  });

  it('attaches diff node in SessionState assemble() and exposes it in turnDetail()', () => {
    const dir = makeTmpDir('smind-session-');
    const jsonl = path.join(dir, 'sess-1.jsonl');
    const records = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        cwd: dir,
        timestamp: '2026-12-15T10:00:00Z',
        message: { role: 'user', content: '幫我秀出 git diff' },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-12-15T10:00:05Z',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: '請查看以下檔案：\n```smind-diff\ntitle: 核心改動\nlib/parse.js\nserver.js\n```',
            },
          ],
        },
      },
    ];
    fs.writeFileSync(jsonl, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const st = new SessionState(jsonl);
    st.update();
    const assembled = assemble([st]);
    const diffNode = assembled.out.find(n => n.kind === 'diff');
    assert.ok(diffNode, 'expected a diff node in assembled.out');
    assert.equal(diffNode.parent, 'u1');
    assert.equal(diffNode.text, '核心改動');
    assert.deepEqual(diffNode.paths, ['lib/parse.js', 'server.js']);

    const diffDetail = turnDetail(assembled.turns, diffNode.id);
    assert.equal(diffDetail.kind, 'diff');
    assert.deepEqual(diffDetail.paths, ['lib/parse.js', 'server.js']);

    const parentDetail = turnDetail(assembled.turns, 'u1');
    assert.equal(parentDetail.diffs.length, 1);
    assert.equal(parentDetail.diffs[0].id, diffNode.id);
  });

  it('detects and reads .diff/.patch files via Write tool, shell redirect, and AI reply', async () => {
    const dir = makeTmpDir('smind-patch-');
    const diffPath = path.join(dir, 'review.diff');
    fs.writeFileSync(diffPath, [
      'diff --git a/src/app.js b/src/app.js',
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,2 +1,3 @@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 20;',
      '+const z = 30;',
    ].join('\n') + '\n');

    const jsonl = path.join(dir, 'sess-patch.jsonl');
    const records = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        cwd: dir,
        timestamp: '2026-12-15T11:00:00Z',
        message: { role: 'user', content: '把變更存成 diff 檔給我' },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-12-15T11:00:03Z',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git diff > review.diff' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'tr1',
        parentUuid: 'a1',
        timestamp: '2026-12-15T11:00:04Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '' }] },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'tr1',
        timestamp: '2026-12-15T11:00:05Z',
        message: {
          id: 'm2',
          role: 'assistant',
          content: [{ type: 'text', text: `已輸出到 \`${diffPath}\`` }],
        },
      },
    ];
    fs.writeFileSync(jsonl, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    gitDiff.clearGitDiffCache();
    const st = new SessionState(jsonl);
    st.update();
    const assembled = assemble([st]);
    const diffNode = assembled.out.find(n => n.kind === 'diff');
    assert.ok(diffNode, 'expected diff node for .diff file');
    assert.equal(diffNode.diffFilePath, path.normalize(diffPath));

    const res = await gitDiff.computeGitDiff(diffNode, { force: true });
    assert.equal(res.ok, true);
    assert.equal(res.refLabel, 'review.diff');
    assert.equal(res.changedCount, 1);
    assert.equal(res.totalAdditions, 2);
    assert.equal(res.totalDeletions, 1);
    assert.equal(res.files[0].path, 'src/app.js');
  });
});

describe('cleanPathToken 拒絕殼層特殊字元', () => {
  it('含 ; $ ` ( ) & 引號 的路徑不會被擷取', () => {
    const text = '改了 `a;id;.js`、`lib/$(whoami).js`、`x&calc.js`、`lib/ok.js`';
    const paths = gitDiff.extractPathsFromText(text);
    assert.deepEqual(paths, ['lib/ok.js']);
  });
});

describe('git-diff: 收納匣判斷', () => {
  const gd = require('../lib/git-diff');
  it('smind-diff 區塊一律顯示；Agent 自己跑 git diff 且最終輸出沒提到 diff 則收納', () => {
    assert.equal(gd.isDiffMentioned({ source: 'block' }, ''), true);
    assert.equal(gd.isDiffMentioned({ source: 'command' }, '已修好登入流程'), false);
    assert.equal(gd.isDiffMentioned({ source: 'command' }, '可以看一下 git diff'), true);
    assert.equal(gd.isDiffMentioned({ source: 'file', diffFilePath: '/r/out/fix.patch' }, '已產生 fix.patch'), true);
    assert.equal(gd.isDiffMentioned({ source: 'file', diffFilePath: '/r/out/fix.patch' }, '完成'), false);
  });
});

describe('git-diff: 卡片摘要先回已知結果、背景計算', () => {
  const waitFor = async (fn, ms = 10000) => {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error('等待逾時');
      await new Promise(r => setTimeout(r, 20));
    }
  };
  const makeRepo = () => {
    const repo = makeTmpDir();
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 2;\nconst b = 3;\n');
    return repo;
  };
  const makeTree = (repo, extra = {}) => ({
    turns: new Map(),
    out: [{ id: 'd1', kind: 'diff', cwd: repo, refSpec: '', paths: ['a.js'], ...extra }],
  });

  it('首次不等 git 就回傳 pending，算完通知一次，之後直接套用結果', async () => {
    gitDiff.clearGitDiffCache();
    const tree = makeTree(makeRepo());
    let updates = 0;
    const first = gitDiff.refreshDiffsSignature(tree, { owner: 'g1', onUpdate: () => { updates++; } });
    assert.equal(typeof first, 'string', '必須同步回傳，不可等待 git');
    assert.equal(first, 'd1:pending');
    assert.equal(tree.out[0].diffPending, true);

    await waitFor(() => updates > 0);
    const second = gitDiff.refreshDiffsSignature(tree, { owner: 'g1', onUpdate: () => { updates++; } });
    assert.notEqual(second, first);
    assert.equal(tree.out[0].diffPending, false);
    assert.equal(tree.out[0].totalAdditions, 2);
    assert.equal(tree.out[0].totalDeletions, 1);
    assert.equal(updates, 1);
  });

  it('手動重新整理後，卡片摘要立即採用新結果', async () => {
    gitDiff.clearGitDiffCache();
    const repo = makeRepo();
    const tree = makeTree(repo);
    await gitDiff.computeGitDiff(tree.out[0], { force: true });
    fs.appendFileSync(path.join(repo, 'a.js'), 'const c = 4;\n');
    await gitDiff.computeGitDiff(tree.out[0], { force: true });
    gitDiff.refreshDiffsSignature(tree);
    assert.equal(tree.out[0].totalAdditions, 3);
  });

  it('使用者已離開的對話不啟動計算，回來後會重新排入', async () => {
    gitDiff.clearGitDiffCache();
    const tree = makeTree(makeRepo());
    let updates = 0;
    const onUpdate = () => { updates++; };
    gitDiff.refreshDiffsSignature(tree, { owner: 'g1', isWanted: () => false, onUpdate });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(updates, 0);
    assert.equal(gitDiff.refreshDiffsSignature(tree, { owner: 'g1', onUpdate }), 'd1:pending');
    await waitFor(() => updates === 1);
  });

  it('無法計算的節點會顯示錯誤，不會停在 pending 反覆重試', async () => {
    gitDiff.clearGitDiffCache();
    const tree = makeTree('');
    let updates = 0;
    const onUpdate = () => { updates++; };
    gitDiff.refreshDiffsSignature(tree, { onUpdate });
    await waitFor(() => updates === 1);
    gitDiff.refreshDiffsSignature(tree, { onUpdate });
    assert.equal(tree.out[0].diffPending, false);
    assert.equal(tree.out[0].diffOk, false);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(updates, 1);
  });

  it('只有兩端都是 commit 雜湊才視為不變', () => {
    for (const ok of ['commit:abc1234', 'abc1234..def5678', 'abc1234...def5678']) assert.equal(gitDiff.isImmutableRef(ok), true, ok);
    for (const no of ['', '--staged', 'HEAD~1', 'main...HEAD', 'abc1234', 'commit:HEAD', 'abc1234..main']) assert.equal(gitDiff.isImmutableRef(no), false, no);
  });
});
