'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stateFile = require('../lib/state-file');

function mkRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'state-file-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'state-home-'));
  return { root, home };
}

describe('state-file', () => {
  it('列出 notes/*_build_state.md，忽略其他檔案', () => {
    const { root, home } = mkRepo();
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'notes', '133_build_state.md'), '# 進度\n- step 1');
    fs.writeFileSync(path.join(root, 'notes', 'other.md'), 'x');
    const s = stateFile.status(root, { home });
    assert.equal(s.files.length, 1);
    assert.equal(s.files[0].rel, 'notes/133_build_state.md');
    assert.match(s.files[0].content, /step 1/);
    assert.equal(s.hook.configured, false);
  });

  it('偵測 settings.local.json 的 SessionStart hook', () => {
    const { root, home } = mkRepo();
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({
      hooks: { SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: 'cat "$CLAUDE_PROJECT_DIR"/notes/*_build_state.md' }] }] },
    }));
    const s = stateFile.status(root, { home });
    assert.deepEqual(s.hook, { configured: true, where: '.claude/settings.local.json', matcher: 'compact' });
  });

  it('沒有 notes 資料夾或空 root 時回傳空清單', () => {
    const { root, home } = mkRepo();
    assert.deepEqual(stateFile.status(root, { home }).files, []);
    assert.deepEqual(stateFile.status('').files, []);
  });

  it('超過 64KB 的檔案會截斷並標記', () => {
    const { root, home } = mkRepo();
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'notes', 'big_build_state.md'), 'a'.repeat(70 * 1024));
    const f = stateFile.status(root, { home }).files[0];
    assert.equal(f.truncated, true);
    assert.equal(f.content.length, 64 * 1024);
  });
});
