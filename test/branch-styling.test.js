'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SessionState, assemble } = require('../lib/parse');
const { forkSession } = require('../lib/fork');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-branch-test-'));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('assemble: 葉節點開立第一個分支的 forkedBranch 偵測', () => {
  it('從葉節點分岔出第一個新分支時，新分支首節點應標記 forkedBranch=true，後續延伸維持 false', async () => {
    const f1 = path.join(tmpDir, 'sess-origin.jsonl');
    const baseLines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-09T01:00:00Z', sessionId: 'sess-origin', cwd: tmpDir, message: { role: 'user', content: '第一題' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-09T01:01:00Z', sessionId: 'sess-origin', cwd: tmpDir, message: { id: 'm1', content: [{ type: 'text', text: '回答一' }] } },
      { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-12-09T01:02:00Z', sessionId: 'sess-origin', cwd: tmpDir, message: { role: 'user', content: '第二題（葉節點）' } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-12-09T01:03:00Z', sessionId: 'sess-origin', cwd: tmpDir, message: { id: 'm2', content: [{ type: 'text', text: '回答二' }] } },
    ];
    fs.writeFileSync(f1, baseLines.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8');

    const s1 = new SessionState(f1);
    await s1.updateAsync();

    // 從葉節點 u2 開立第一個分支
    const forked = await forkSession(s1, 'u2');
    const branchExtra = [
      { type: 'user', uuid: 'u3', parentUuid: 'a2', timestamp: '2026-12-09T01:05:00Z', sessionId: forked.id, cwd: tmpDir, message: { role: 'user', content: '分支第一問' } },
      { type: 'assistant', uuid: 'a3', parentUuid: 'u3', timestamp: '2026-12-09T01:06:00Z', sessionId: forked.id, cwd: tmpDir, message: { id: 'm3', content: [{ type: 'text', text: '分支回答' }] } },
      { type: 'user', uuid: 'u4', parentUuid: 'a3', timestamp: '2026-12-09T01:07:00Z', sessionId: forked.id, cwd: tmpDir, message: { role: 'user', content: '分支延伸第二問' } },
      { type: 'assistant', uuid: 'a4', parentUuid: 'u4', timestamp: '2026-12-09T01:08:00Z', sessionId: forked.id, cwd: tmpDir, message: { id: 'm4', content: [{ type: 'text', text: '分支延伸回答' }] } },
    ];
    fs.appendFileSync(forked.file, branchExtra.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8');

    const s2 = new SessionState(forked.file);
    await s2.updateAsync();

    const assembled = assemble([s1, s2]);
    const n2 = assembled.out.find(t => t.id === 'u2');
    const n3 = assembled.out.find(t => t.id === 'u3');
    const n4 = assembled.out.find(t => t.id === 'u4');

    assert.equal(n2.forkedBranch, false);
    assert.equal(n3.forkedBranch, true, '葉節點分岔出的第一個分支首節點應標記 forkedBranch=true');
    assert.equal(n4.forkedBranch, false, '分支上的後續延伸節點應維持 forkedBranch=false');
  });

  it('葉節點曾開立空分支（未發言就關閉）後，原主線接續產生的節點不應被誤判為 forkedBranch', async () => {
    const fOrig = path.join(tmpDir, 'sess-main-resume.jsonl');
    const baseLines = [
      { type: 'user', uuid: 'm1', parentUuid: null, timestamp: '2026-12-09T02:00:00Z', sessionId: 'sess-main-resume', cwd: tmpDir, message: { role: 'user', content: '主線第一題' } },
      { type: 'assistant', uuid: 'ma1', parentUuid: 'm1', timestamp: '2026-12-09T02:01:00Z', sessionId: 'sess-main-resume', cwd: tmpDir, message: { id: 'mm1', content: [{ type: 'text', text: '主線回答一' }] } },
    ];
    fs.writeFileSync(fOrig, baseLines.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8');

    const sOrig = new SessionState(fOrig);
    await sOrig.updateAsync();

    // 開立分支但不輸入任何訊息
    const emptyFork = await forkSession(sOrig, 'm1');
    const sEmptyFork = new SessionState(emptyFork.file);
    await sEmptyFork.updateAsync();

    // 原主線繼續接續對話
    const contLines = [
      { type: 'user', uuid: 'm2', parentUuid: 'ma1', timestamp: '2026-12-09T02:05:00Z', sessionId: 'sess-main-resume', cwd: tmpDir, message: { role: 'user', content: '主線接續第二題' } },
      { type: 'assistant', uuid: 'ma2', parentUuid: 'm2', timestamp: '2026-12-09T02:06:00Z', sessionId: 'sess-main-resume', cwd: tmpDir, message: { id: 'mm2', content: [{ type: 'text', text: '主線回答二' }] } },
    ];
    fs.appendFileSync(fOrig, contLines.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    await sOrig.updateAsync();

    const assembled = assemble([sOrig, sEmptyFork]);
    const nm2 = assembled.out.find(t => t.id === 'm2');
    assert.equal(nm2.forkedBranch, false, '原主線接續節點不應因殘留空分岔而被標記為 forkedBranch');
  });
});
