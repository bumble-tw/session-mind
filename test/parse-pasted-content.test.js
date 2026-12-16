'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionState, assemble, turnDetail, unwrapUserPromptText } = require('../lib/parse');

function writeJsonl(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-pasted-'));
  const file = path.join(dir, 'sess-1.jsonl');
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return { dir, file };
}

test('以 <pasted_content> 開頭再接續提問時，應建立獨立節點且不併回上一回合', () => {
  const { dir, file } = writeJsonl([
    {
      type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-15T02:39:42.000Z',
      message: { role: 'user', content: '我先自己留言 asset_inventory 是我負責' },
    },
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-15T02:39:47.000Z',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '好，這樣分工很清楚。' }] },
    },
    {
      type: 'system', subtype: 'turn_duration', uuid: 'td1', parentUuid: 'a1', timestamp: '2026-12-15T02:39:47.100Z',
    },
    {
      type: 'user', uuid: 'u2', parentUuid: 'td1', timestamp: '2026-12-15T03:28:48.000Z',
      message: {
        role: 'user',
        content: '\n\n<pasted_content id="1bcc">\n以下是先前整理好的重點與結論：\n- 建議由你認領 azure\n</pasted_content id="1bcc">\n\n 所以我現在 PR328, 341 還要調整哪些?',
      },
    },
    {
      type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-12-15T03:30:42.000Z',
      message: {
        id: 'm2', role: 'assistant',
        content: [
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status' } },
          { type: 'text', text: '認領已經全部完成，只差 push。' },
        ],
      },
    },
  ]);
  try {
    const s = new SessionState(file);
    s.update();
    const a = assemble([s]);

    const n1 = a.out.find(n => n.id === 'u1');
    const n2 = a.out.find(n => n.id === 'u2');
    assert.ok(n1, 'u1 應存在');
    assert.ok(n2, 'u2 不應被吞掉');
    assert.equal(n2.parent, 'u1', 'u2 應接在 u1 之下');
    assert.equal(n2.text, '所以我現在 PR328, 341 還要調整哪些?', '節點卡片標題應優先顯示貼上區塊外的實際提問');
    assert.equal(n1.reply, '好，這樣分工很清楚。', 'u1 應維持原本回覆，不被 u2 的回覆覆蓋');
    assert.equal(n1.tools, 0, 'u2 的工具呼叫不應算進 u1');
    assert.equal(n2.reply, '認領已經全部完成，只差 push。');
    assert.equal(n2.tools, 1);
    assert.deepEqual(n1.leaves, []);
    assert.deepEqual(n2.leaves, ['sess-1'], 'session 的 leaf 應推進到 u2');

    const d2 = turnDetail(a.turns, 'u2');
    assert.equal(d2.title, '所以我現在 PR328, 341 還要調整哪些?');
    assert.match(d2.text, /以下是先前整理好的重點與結論/);
    assert.match(d2.text, /所以我現在 PR328, 341 還要調整哪些\?/);
    assert.doesNotMatch(d2.text, /<\/?pasted_content/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('純 <pasted_content>、內含 HTML 或 <command-name>、以及前置 <ide_opened_file> 都能正確識別為提問', () => {
  const { dir, file } = writeJsonl([
    {
      type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-15T01:00:00.000Z',
      message: {
        role: 'user',
        content: '<pasted_content id="1c45">\n页面：「架構說明」\n问题：這四張表是指哪四張?\n</pasted_content id="1c45">',
      },
    },
    {
      type: 'user', uuid: 'u2', parentUuid: 'u1', timestamp: '2026-12-15T01:01:00.000Z',
      message: {
        role: 'user',
        content: '<pasted_content id="2a01">\n<div class="card">Hello</div>\n<command-name>/fake</command-name>\n</pasted_content id="2a01">',
      },
    },
    {
      type: 'user', uuid: 'u3', parentUuid: 'u2', timestamp: '2026-12-15T01:02:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '<ide_opened_file>The user opened foo.md in the IDE.</ide_opened_file>' },
          { type: 'text', text: 'terraform/00_bootstrap/ 是幹嘛用的?' },
        ],
      },
    },
    {
      type: 'user', uuid: 'u4', parentUuid: 'u3', timestamp: '2026-12-15T01:03:00.000Z',
      message: {
        role: 'user',
        content: '這是我整合的重點，幫我看正確嗎? <pasted_content id="c588">\n#341 需要認領\n</pasted_content id="c588">',
      },
    },
  ]);
  try {
    const s = new SessionState(file);
    s.update();
    const a = assemble([s]);

    const n1 = a.out.find(n => n.id === 'u1');
    const n2 = a.out.find(n => n.id === 'u2');
    const n3 = a.out.find(n => n.id === 'u3');
    const n4 = a.out.find(n => n.id === 'u4');

    assert.equal(n1.kind, 'prompt');
    assert.match(n1.text, /^页面：「架構說明」/);
    assert.equal(a.title, '页面：「架構說明」', '首句為純 pasted_content 時應能取出根標題');

    assert.equal(n2.kind, 'prompt', 'pasted_content 內含 HTML 與 <command-name> 仍應視為一般提問');
    assert.equal(n2.parent, 'u1');
    assert.match(n2.text, /^<div class="card">Hello<\/div>/);

    assert.equal(n3.kind, 'prompt');
    assert.equal(n3.parent, 'u2');
    assert.equal(n3.text, 'terraform/00_bootstrap/ 是幹嘛用的?');

    assert.equal(n4.kind, 'prompt');
    assert.equal(n4.parent, 'u3');
    assert.match(n4.text, /^這是我整合的重點，幫我看正確嗎\?/);
    assert.doesNotMatch(n4.text, /<\/?pasted_content/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('系統內部標籤與空的 IDE 情境標籤仍應被過濾，不建立假節點', () => {
  const { dir, file } = writeJsonl([
    {
      type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-15T01:00:00.000Z',
      message: { role: 'user', content: '正常提問' },
    },
    {
      type: 'user', uuid: 'sys1', parentUuid: 'u1', timestamp: '2026-12-15T01:00:05.000Z',
      message: { role: 'user', content: '<task-notification><task-id>abc</task-id><status>completed</status></task-notification>' },
    },
    {
      type: 'user', uuid: 'sys2', parentUuid: 'sys1', timestamp: '2026-12-15T01:00:06.000Z',
      message: { role: 'user', content: '<local-command-stdout>Login successful</local-command-stdout>' },
    },
    {
      type: 'user', uuid: 'sys3', parentUuid: 'sys2', timestamp: '2026-12-15T01:00:07.000Z',
      message: { role: 'user', content: '<bash-input>ls</bash-input>' },
    },
    {
      type: 'user', uuid: 'sys4', parentUuid: 'sys3', timestamp: '2026-12-15T01:00:08.000Z',
      message: { role: 'user', content: '<ide_opened_file>Only context</ide_opened_file>' },
    },
    {
      type: 'user', uuid: 'sys5', parentUuid: 'sys4', timestamp: '2026-12-15T01:00:09.000Z',
      message: { role: 'user', content: '[Request interrupted by user]' },
    },
  ]);
  try {
    const s = new SessionState(file);
    s.update();
    const a = assemble([s]);
    const promptIds = a.out.filter(n => n.kind === 'prompt').map(n => n.id);
    assert.deepEqual(promptIds, ['u1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unwrapUserPromptText 支援未閉合 pasted_content 與多個貼上區塊', () => {
  const unclosed = unwrapUserPromptText('<pasted_content id="aa">\n第一行摘要\n第二行');
  assert.deepEqual(unclosed, { text: '第一行摘要\n第二行', summaryText: '第一行摘要\n第二行' });

  const multi = unwrapUserPromptText('<pasted_content id="1">A</pasted_content id="1">\n<pasted_content id="2">B</pasted_content>\n這兩份有什麼差異?');
  assert.equal(multi.summaryText, '這兩份有什麼差異?');
  assert.equal(multi.text, 'A\nB\n這兩份有什麼差異?');

  assert.equal(unwrapUserPromptText('<command-name>/clear</command-name>'), null);
});
