'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const artifacts = require('../lib/artifacts');
const archify = require('../lib/archify');
const { SessionState, assemble, turnDetail } = require('../lib/parse');
const { AgySessionState, assembleAgy } = require('../lib/parse-agy');
const { buildExportJson } = require('../lib/export');

describe('artifacts: MD / HTML 偵測、雜訊過濾與內容萃取', () => {
  it('isNoiseArtifactPath 應排除常見專案雜訊檔與系統目錄，但保留一般文件與信件草稿', () => {
    assert.equal(artifacts.isNoiseArtifactPath('/repo/README.md'), true);
    assert.equal(artifacts.isNoiseArtifactPath('/repo/CLAUDE.md'), true);
    assert.equal(artifacts.isNoiseArtifactPath('/repo/public/index.html'), true);
    assert.equal(artifacts.isNoiseArtifactPath('/repo/node_modules/pkg/doc.md'), true);
    assert.equal(artifacts.isNoiseArtifactPath('/repo/test-results/report.html'), true);
    assert.equal(artifacts.isNoiseArtifactPath('/repo/playwright-report/trace.html'), true);

    assert.equal(artifacts.isNoiseArtifactPath('/repo/drafts/client-email.html'), false);
    assert.equal(artifacts.isNoiseArtifactPath('/repo/notes/followup-mail.md'), false);
    assert.equal(artifacts.isNoiseArtifactPath('C:\\Users\\me\\drafts\\quarterly-update.md'), false);
  });

  it('extractMdMeta 與 extractHtmlMeta 應正確擷取標題、信件主旨與摘要預覽', () => {
    const md1 = artifacts.extractMdMeta('---\ntype: mail\n---\n主旨：下週專案進度同步\n\n各位好：\n本週已完成三項核心優化。', 'mail.md');
    assert.equal(md1.title, '下週專案進度同步');
    assert.ok(md1.previewText.includes('本週已完成三項核心優化'));

    const md2 = artifacts.extractMdMeta('# 季度產品更新信\n\n第一段內容\n- 重點一', 'q3.md');
    assert.equal(md2.title, '季度產品更新信');
    assert.ok(md2.previewText.includes('第一段內容'));

    const html = artifacts.extractHtmlMeta('<!doctype html><html><head><title>客戶合作邀約信</title><style>body{color:red}</style></head><body><h1>您好</h1><p>誠摯邀請參與本週產品展示。</p></body></html>', 'invite.html');
    assert.equal(html.title, '客戶合作邀約信');
    assert.ok(html.previewText.includes('誠摯邀請參與本週產品展示'));
    assert.ok(!html.previewText.includes('color:red'));
  });

  it('Claude 會話：自動掛載 .md 與一般 .html 信件草稿，排除 README.md / index.html 與重複的 Archify 圖表', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-art-claude-'));
    try {
      const projDir = path.join(tmp, 'mail-proj');
      const draftsDir = path.join(projDir, 'drafts');
      fs.mkdirSync(draftsDir, { recursive: true });

      const mailMd = path.join(draftsDir, 'followup-mail.md');
      const mailHtml = path.join(draftsDir, 'followup-mail.html');
      const readmeMd = path.join(projDir, 'README.md');
      const indexHtml = path.join(projDir, 'index.html');
      const archHtml = path.join(projDir, 'arch.html');

      fs.writeFileSync(mailMd, '# 專案進度回覆信\n\n您好，以下整理三點最新進度：\n1. API 已上線\n2. 測試全數通過', 'utf8');
      fs.writeFileSync(mailHtml, '<!doctype html><html><head><title>專案進度回覆信（HTML版）</title></head><body><h2>專案進度</h2><p>您好，附件為本週進度摘要。</p></body></html>', 'utf8');
      fs.writeFileSync(readmeMd, '# Project README\n說明文字', 'utf8');
      fs.writeFileSync(indexHtml, '<!doctype html><html><head><title>App</title></head><body>Hello</body></html>', 'utf8');
      fs.writeFileSync(archHtml, '<!doctype html><html><head><meta name="archify:type" content="architecture"><title>Arch</title></head><body><svg class="diagram-svg" viewBox="0 0 100 100"><rect width="50" height="50"/></svg></body></html>', 'utf8');

      const sessFile = path.join(tmp, 'sess-mail.jsonl');
      fs.writeFileSync(sessFile, [
        JSON.stringify({
          type: 'user', uuid: 'u-mail-1', parentUuid: null, timestamp: '2026-12-08T12:00:00Z',
          sessionId: 'sess-mail', cwd: projDir,
          message: { role: 'user', content: '幫我把這封回覆客戶的信整理成 MD 和 HTML 檔' },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'a-mail-1', parentUuid: 'u-mail-1', timestamp: '2026-12-08T12:00:03Z',
          sessionId: 'sess-mail', cwd: projDir,
          message: {
            id: 'm-mail-1',
            content: [
              { type: 'tool_use', id: 'tw-1', name: 'Write', input: { file_path: mailMd, content: '...' } },
              { type: 'tool_use', id: 'tw-2', name: 'Write', input: { file_path: mailHtml, content: '...' } },
              { type: 'tool_use', id: 'tw-3', name: 'Write', input: { file_path: readmeMd, content: '...' } },
              { type: 'tool_use', id: 'tw-4', name: 'Write', input: { file_path: indexHtml, content: '...' } },
              { type: 'tool_use', id: 'tw-5', name: 'Write', input: { file_path: archHtml, content: '...' } },
              { type: 'text', text: '已產出 MD 與 HTML 版本信件。' },
            ],
          },
        }),
        JSON.stringify({
          type: 'user', uuid: 'u-mail-res', parentUuid: 'a-mail-1', timestamp: '2026-12-08T12:00:05Z',
          sessionId: 'sess-mail', cwd: projDir,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tw-1', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'tw-2', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'tw-3', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'tw-4', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'tw-5', content: 'ok' },
            ],
          },
        }),
      ].join('\n') + '\n', 'utf8');

      archify.clearArchifyCache();
      artifacts.clearArtifactsCache();
      const s = new SessionState(sessFile);
      s.update();
      const a = assemble([s]);

      const artNodes = a.out.filter(n => n.kind === 'artifact');
      assert.equal(artNodes.length, 2, '應只掛載 followup-mail.md 與 followup-mail.html，排除 README/index/Archify');
      const mdNode = artNodes.find(n => n.artifactType === 'md');
      const htmlNode = artNodes.find(n => n.artifactType === 'html');
      assert.ok(mdNode);
      assert.ok(htmlNode);
      assert.equal(mdNode.text, '專案進度回覆信');
      assert.equal(htmlNode.text, '專案進度回覆信（HTML版）');
      assert.equal(mdNode.parent, 'u-mail-1');
      assert.equal(htmlNode.parent, 'u-mail-1');

      // Archify 應該維持獨立 diagram 節點
      const diagNodes = a.out.filter(n => n.kind === 'diagram');
      assert.equal(diagNodes.length, 1);

      // artifact 節點不可用於分岔
      assert.equal(s.pathRecords(mdNode.id, a.turns), null);

      // turnDetail 支援 artifact 自身與父節點 artifacts 清單
      const detail = turnDetail(a.turns, htmlNode.id);
      assert.equal(detail.kind, 'artifact');
      assert.equal(detail.artifactType, 'html');
      const parentDetail = turnDetail(a.turns, 'u-mail-1');
      assert.equal(parentDetail.artifacts.length, 2);

      // 匯出 JSON 包含 artifact 欄位
      const exported = buildExportJson({
        key: 'g-mail', source: 'claude', title: a.title, cwd: projDir,
        sessions: [{ id: 'sess-mail', leafId: 'u-mail-1' }], turns: a.turns,
      });
      const expArts = exported.nodes.filter(n => n.kind === 'artifact');
      assert.equal(expArts.length, 2);
      assert.ok(expArts.some(n => n.artifact && n.artifact.type === 'html'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Antigravity (agy) 會話：write_file 寫出的 .md 與 .html 信件草稿可自動掛載', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-art-agy-'));
    try {
      const projDir = path.join(tmp, 'agy-mail');
      fs.mkdirSync(projDir, { recursive: true });
      const htmlDraft = path.join(projDir, 'welcome-email.html');
      fs.writeFileSync(htmlDraft, '<!doctype html><html><head><title>歡迎信模板</title></head><body><p>歡迎加入！</p></body></html>', 'utf8');

      const transcript = path.join(tmp, 'transcript.jsonl');
      fs.writeFileSync(transcript, [
        JSON.stringify({
          type: 'USER_INPUT', step_index: 1, created_at: '2026-12-08T12:10:00Z',
          content: '<USER_REQUEST>幫我寫一封 HTML 歡迎信</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-12-08T12:10:02Z',
          tool_calls: [{
            name: 'write_file',
            args: { Path: JSON.stringify(htmlDraft) },
          }],
          content: '已建立歡迎信 HTML。',
        }),
      ].join('\n') + '\n', 'utf8');

      artifacts.clearArtifactsCache();
      const st = new AgySessionState('conv-mail', transcript);
      st.update();
      const a = assembleAgy(st);

      const artNodes = a.out.filter(n => n.kind === 'artifact');
      assert.equal(artNodes.length, 1);
      assert.equal(artNodes[0].parent, 'agy-conv-mail-1');
      assert.equal(artNodes[0].artifactType, 'html');
      assert.equal(artNodes[0].text, '歡迎信模板');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('artifacts: 收納匣判斷（Agent 最終輸出是否提到檔案）', () => {
  const items = [
    { blocks: [
      { t: 'text', text: '我先讀 notes/plan.md 看一下' },
      { t: 'tool', name: 'Read', id: 'a' },
      { t: 'text', text: '中途：寫一份 scratch.md' },
      { t: 'tool', name: 'Write', id: 'b' },
    ] },
    { blocks: [{ t: 'text', text: '完成，信件草稿在 drafts/Client-Mail.html' }] },
  ];

  it('finalReplyText 只取最後一次工具呼叫之後的文字', () => {
    assert.equal(artifacts.finalReplyText(items), '完成，信件草稿在 drafts/Client-Mail.html');
    assert.equal(artifacts.finalReplyText([{ blocks: [{ t: 'tool', name: 'Bash' }] }]), '');
  });

  it('isPathMentioned 以檔名比對，不分大小寫與斜線方向', () => {
    const fin = artifacts.finalReplyText(items);
    assert.equal(artifacts.isPathMentioned('C:\\repo\\drafts\\client-mail.html', fin), true);
    assert.equal(artifacts.isPathMentioned('/repo/scratch.md', fin), false);
    assert.equal(artifacts.isPathMentioned('/repo/notes/plan.md', fin), false);
  });
});

describe('artifacts: 從最終回覆貼出的絕對路徑產生節點', () => {
  let tmp;
  let proj;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-art-reply-'));
    proj = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
    archify.clearArchifyCache();
    artifacts.clearArtifactsCache();
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const put = (rel, body = '<title>報表</title><p>內容</p>') => {
    const f = path.join(proj, rel);
    fs.writeFileSync(f, body);
    return f;
  };
  // 每回合：{ id, parent（上一回合 id）, tools: [{ name, input }], reply }
  const build = (specs) => {
    const file = path.join(tmp, 's.jsonl');
    const base = { sessionId: 's', cwd: proj };
    const lines = [];
    specs.forEach((x, i) => {
      const ts = (s) => `2026-12-22T0${i}:00:0${s}Z`;
      lines.push({ ...base, type: 'user', uuid: x.id, parentUuid: x.parent ? `${x.parent}-a` : null, timestamp: ts(0), message: { role: 'user', content: `提問 ${x.id}` } });
      let last = x.id;
      (x.tools || []).forEach((tool, k) => {
        lines.push({ ...base, type: 'assistant', uuid: `${x.id}-t${k}`, parentUuid: last, timestamp: ts(1), message: { id: `${x.id}-mt${k}`, content: [{ type: 'tool_use', id: `${x.id}-u${k}`, ...tool }] } });
        lines.push({ ...base, type: 'user', uuid: `${x.id}-r${k}`, parentUuid: `${x.id}-t${k}`, timestamp: ts(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${x.id}-u${k}`, content: 'ok' }] } });
        last = `${x.id}-r${k}`;
      });
      lines.push({ ...base, type: 'assistant', uuid: `${x.id}-a`, parentUuid: last, timestamp: ts(3), message: { id: `${x.id}-m`, content: [{ type: 'text', text: x.reply }] } });
    });
    fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    const s = new SessionState(file);
    s.update();
    const a = assemble([s]);
    return { a, cards: a.out.filter(n => n.kind === 'artifact') };
  };

  it('只貼 file:/// 連結、沒有用工具的回合也有節點（含編碼過的中文與空白檔名）', () => {
    const f = put('docs/週報 最終.html');
    const { cards } = build([{ id: 'u1', reply: `連結：${pathToFileURL(f).href}` }]);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].parent, 'u1');
    assert.equal(cards[0].stashed, false);
    assert.equal(cards[0].text, '報表');
  });

  it('python 寫檔後於回覆附絕對路徑應有節點', () => {
    const f = put('docs/out.html');
    const { cards } = build([{ id: 'u1', tools: [{ name: 'Bash', input: { command: "python - <<'E'\nopen(p,'w')\nE" } }], reply: `已寫入 ${f}。` }]);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].stashed, false);
  });

  it('相對路徑、不存在的檔案與雜訊檔不產生節點', () => {
    put('docs/x.md', '# x');
    const readme = put('README.md', '# r');
    const { cards } = build([{ id: 'u1', reply: `見 docs/x.md、${path.join(proj, 'docs', 'missing.md')}、${readme}` }]);
    assert.equal(cards.length, 0);
  });

  it('同回合用 Write 寫檔又在回覆提到只產生一張', () => {
    const f = put('docs/mail.html');
    const { cards } = build([{ id: 'u1', tools: [{ name: 'Write', input: { file_path: f } }], reply: `完成：\`${f}\`` }]);
    assert.equal(cards.length, 1);
  });

  it('Archify 圖出現在回覆時不重複掛成 artifact', () => {
    const f = put('docs/arch.html', '<html><head><meta name="archify:type" content="architecture"><title>A</title></head><body><svg class="diagram-svg" viewBox="0 0 9 9"></svg></body></html>');
    assert.equal(build([{ id: 'u1', reply: `圖在 ${f}` }]).cards.length, 0);
  });

  it('跨回合重複時只有同一路徑上最新的顯示，另一條分支的卡片不受影響', () => {
    const f = put('docs/r.html');
    const reply = `檔案：${f}`;
    const { a, cards } = build([
      { id: 'u1', reply },
      { id: 'u2', parent: 'u1', reply },
      { id: 'u3', parent: 'u2', reply },
      { id: 'v2', parent: 'u1', reply },
    ]);
    const stashed = Object.fromEntries(cards.map(n => [n.parent, n.stashed]));
    assert.deepEqual(stashed, { u1: true, u2: true, u3: false, v2: false });
    for (const n of cards) assert.equal(a.turns.get(n.id).stashed, n.stashed);
  });

  it('較新的卡片本身是收起的，不會連帶收起較舊的', () => {
    const f = put('docs/r.html');
    const { cards } = build([
      { id: 'u1', reply: `檔案：${f}` },
      { id: 'u2', parent: 'u1', tools: [{ name: 'Edit', input: { file_path: f } }], reply: '改好了' },
    ]);
    assert.deepEqual(cards.map(n => [n.parent, n.stashed]), [['u1', false], ['u2', true]]);
  });

  it('agy 對話只貼連結也有節點', () => {
    const f = put('docs/agy.html');
    const file = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(file, [
      { type: 'USER_INPUT', step_index: 1, created_at: '2026-12-22T00:00:00Z', content: '<USER_REQUEST>再貼一次</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-12-22T00:00:01Z', content: `在 ${pathToFileURL(f).href}` },
    ].map(l => JSON.stringify(l)).join('\n') + '\n');
    const st = new AgySessionState('c', file);
    st.update();
    const cards = assembleAgy(st).out.filter(n => n.kind === 'artifact');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].stashed, false);
  });

  it('extractReplyArtifactPaths 只收絕對路徑，排除網址、網路路徑與 ~/', () => {
    const text = '[a](C:/a/c d.html) `/mnt/c/e.md`，檔案：/tmp/f.md。D:\\r.md:12 docs/x.md ./y/z.md ~/h.md 筆記/k.md https://a.com/w.html //host/s.md file:////host/z.md C:/a/q.md.bak';
    assert.deepEqual(artifacts.extractReplyArtifactPaths(text), ['C:/a/c d.html', '/mnt/c/e.md', '/tmp/f.md', 'D:\\r.md']);
  });

  it('latestPerFile 同一檔案只留最後一筆', () => {
    const list = [{ id: 1, filePath: '/a/x.md' }, { id: 2, filePath: '/a/y.md' }, { id: 3, filePath: '/a/x.md' }];
    assert.deepEqual(artifacts.latestPerFile(list).map(x => x.id), [2, 3]);
  });
});
