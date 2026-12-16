'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vault-test-'));
const dataDir = path.join(tmpRoot, 'data');
const vaultDir = path.join(tmpRoot, 'Notes');
process.env.SESSION_MIND_DATA_DIR = dataDir;

const vault = require('../lib/vault');

describe('vault: Obsidian Concepts 知識卡讀寫、複習與術語表整合', () => {
  before(() => {
    fs.mkdirSync(path.join(vaultDir, 'Concepts'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Interactive'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Maps'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'ProjectMaps', 'metis-platform', 'org'), { recursive: true });

    fs.writeFileSync(path.join(vaultDir, 'Concepts', 'Metis Platform.md'), `---
type: concept
status: growing
source: "repo"
related: ["[[Terraform]]", "[[Data Platform]]"]
interactive: "[[Metis Platform.html]]"
created: 2026-11-20
last_review: 2026-11-24
tags: [metis, 架構]
---
# Metis Platform

> [!abstract] 一句話定位
> 公司內部的事件與資料自動化平台。

## 運作方式與上下游
由 API Gateway 接收請求並分派給 workflow 與 skill_module。

## 我的白話類比
- 像是一個中央調度總站

## 待釐清 / 下一步 ❓
- [ ] 確認權限設定

## 自測
> [!question]- Q1：平台分成哪兩層？
> A：Event Platform 與 Data Platform。
`, 'utf8');

    fs.writeFileSync(path.join(vaultDir, 'Interactive', 'Metis Platform.html'), '<html><body><svg></svg></body></html>', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'ProjectMaps', 'metis-platform', 'org', 'org.html'), '<html><body>map</body></html>', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'Maps', '術語表.md'), '# 術語表\n\n| 術語 | 說明 |\n|---|---|\n| SDD | Spec-Driven Development |\n', 'utf8');
  });

  after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('listConcepts 與 getConcept 應正確解析 frontmatter、一句話定位、互動頁與精簡脈絡', async () => {
    const res = await vault.listConcepts(vaultDir, { projectHint: 'metis-platform' });
    assert.equal(res.ok, true);
    assert.equal(res.cards.length, 1);
    const c = res.cards[0];
    assert.equal(c.title, 'Metis Platform');
    assert.equal(c.status, 'growing');
    assert.equal(c.interactive, 'Metis Platform.html');
    assert.ok(c.oneLiner.includes('事件與資料自動化平台'));
    assert.ok(c.projectScore > 0);

    const detail = vault.getConcept(vaultDir, 'Metis Platform');
    assert.ok(detail.compactText.includes('運作方式與上下游'));
    assert.ok(!detail.compactText.includes('我的白話類比'), '精簡脈絡應濾掉白話類比以省 token');
    assert.ok(!detail.compactText.includes('自測'), '精簡脈絡應濾掉自測題');
    assert.ok(detail.pathText.includes('Metis Platform.md'));
  });

  it('markReviewed 與 setStatus 應分別更新 last_review 與 status 而不破壞原有內容', () => {
    const r = vault.markReviewed(vaultDir, 'Metis Platform');
    assert.equal(r.ok, true);
    assert.match(r.lastReview, /^\d{4}-\d{2}-\d{2}$/);
    const s = vault.setStatus(vaultDir, 'Metis Platform', 'evergreen');
    assert.equal(s.ok, true);
    assert.equal(s.status, 'evergreen');
    const afterCard = vault.getConcept(vaultDir, 'Metis Platform');
    assert.equal(afterCard.lastReview, r.lastReview);
    assert.equal(afterCard.status, 'evergreen');
    assert.ok(afterCard.body.includes('中央調度總站'));
  });

  it('lookupTerms 應同時檢索 Concepts 與 Maps/術語表.md', () => {
    const hits = vault.lookupTerms(vaultDir, ['Metis Platform', 'SDD', '未知概念XYZ']);
    assert.equal(hits[0].hit, true);
    assert.equal(hits[0].conceptCard.name, 'Metis Platform');
    assert.equal(hits[1].hit, true);
    assert.ok(hits[1].glossaryEntry.definition.includes('Spec-Driven'));
    assert.equal(hits[2].hit, false);
  });

  it('appendGlossary 與 appendTodoOrQuestion 應寫入對應 Maps 檔案', () => {
    const g = vault.appendGlossary(vaultDir, { term: 'LF tag', definition: 'Lake Formation 標籤權限' });
    assert.equal(g.ok, true);
    assert.ok(fs.readFileSync(path.join(vaultDir, 'Maps', '術語表.md'), 'utf8').includes('LF tag'));

    const t1 = vault.appendTodoOrQuestion(vaultDir, { kind: 'lookup', text: 'Glue 通知路由', context: '追查失敗時' });
    assert.ok(t1.line.includes('#待查'));
    assert.ok(fs.readFileSync(path.join(vaultDir, 'Maps', '待查.md'), 'utf8').includes('Glue 通知路由'));

    const t2 = vault.appendTodoOrQuestion(vaultDir, { kind: 'question', text: 'UAT 帳號誰開通' });
    assert.ok(fs.readFileSync(path.join(vaultDir, 'Maps', '待問問題.md'), 'utf8').includes('UAT 帳號誰開通'));
  });

  it('writeConceptCard 應建立 seedling 新卡、支援附帶 Archify 圖，並支援升階 growing 附備份', () => {
    const sampleHtml = path.join(tmpRoot, 'sample-archify.html');
    fs.writeFileSync(sampleHtml, '<html><body>diagram</body></html>', 'utf8');

    const created = vault.writeConceptCard(vaultDir, {
      title: 'Lake Formation Grant',
      oneLiner: '控管資料表存取權限的機制',
      howItWorks: '透過 LF tag 綁定 Role 與資料表。',
      nextSteps: ['#待查 確認跨帳號 grant'],
      selfTestQ: 'LF tag 有什麼好處？',
      selfTestA: '用標籤批次管理權限。',
      related: ['Metis Platform'],
      tags: ['aws', 'data'],
    }, { source: 'test', archifySourcePath: sampleHtml });

    assert.equal(created.ok, true);
    assert.equal(created.interactiveFile, 'Lake Formation Grant.html');
    assert.ok(fs.existsSync(path.join(vaultDir, 'Interactive', 'Lake Formation Grant.html')));

    const card = vault.getConcept(vaultDir, 'Lake Formation Grant');
    assert.equal(card.status, 'seedling');
    assert.ok(card.body.includes('## 我的白話類比'));

    // 同名新建應拒絕（409）
    assert.throws(() => vault.writeConceptCard(vaultDir, { title: 'Lake Formation Grant' }), { code: 409 });

    // 擴充既有卡升 growing
    const upgraded = vault.writeConceptCard(vaultDir, {
      title: 'Lake Formation Grant',
      whyItExists: '避免每個 IAM role 逐表授權太混亂',
      companyScenarios: '所有 Glue job 透過 LF tag 讀取目錄',
    }, { updateExisting: true });
    assert.equal(upgraded.ok, true);
    const afterUp = vault.getConcept(vaultDir, 'Lake Formation Grant');
    assert.equal(afterUp.status, 'growing');
    assert.ok(afterUp.body.includes('避免每個 IAM role 逐表授權'));
  });

  it('listProjectMaps 應找出並優先排序對應 repo 的互動地圖', async () => {
    const maps = await vault.listProjectMaps(vaultDir, 'metis-platform');
    assert.equal(maps.length, 1);
    assert.equal(maps[0].matchesRepo, true);
    assert.equal(maps[0].name, 'org');
  });

  it('aliases 應保留使用者自訂名稱（含問號與空白）、支援查詢與升階合併', async () => {
    const created = vault.writeConceptCard(vaultDir, {
      title: 'Data Platform 規範文件地圖',
      aliases: ['Policy 是什麼?', 'Data Platform 規範文件地圖'],
      oneLiner: '整理 Policy 與相關規範文件。',
      howItWorks: 'Policy 管做什麼，指南管怎麼做。',
      tags: ['policy'],
    }, { source: 'test' });
    assert.equal(created.ok, true);

    const card = vault.getConcept(vaultDir, 'Data Platform 規範文件地圖');
    assert.deepEqual(card.aliases, ['Policy 是什麼?']);

    const list = await vault.listConcepts(vaultDir);
    const listed = list.cards.find(c => c.name === 'Data Platform 規範文件地圖');
    assert.deepEqual(listed.aliases, ['Policy 是什麼?']);

    const hits = vault.lookupTerms(vaultDir, ['Policy 是什麼?']);
    assert.equal(hits[0].hit, true);
    assert.equal(hits[0].conceptCard.name, 'Data Platform 規範文件地圖');

    // 升階 growing 時應合併新別名且不重複
    vault.writeConceptCard(vaultDir, {
      title: 'Data Platform 規範文件地圖',
      aliases: ['Policy 是什麼?', '資料平台規範'],
      whyItExists: '統一規範查閱入口',
    }, { updateExisting: true });
    const afterUp = vault.getConcept(vaultDir, 'Data Platform 規範文件地圖');
    assert.deepEqual(afterUp.aliases, ['Policy 是什麼?', '資料平台規範']);
  });

  it('應支援寫入 Inbox/ 收件匣、於清單呈現並透過 renameConcept 重新命名', async () => {
    const saved = vault.writeConceptCard(vaultDir, {
      title: 'Policy 是什麼?',
      aliases: ['Policy 是什麼?'],
      oneLiner: '快速記下 Policy 的核心用途',
      howItWorks: '待盤點後整合進 Concepts/',
      tags: ['policy'],
    }, { folder: 'inbox', source: 'test' });
    assert.equal(saved.ok, true);
    assert.equal(saved.folder, 'inbox');
    assert.equal(saved.name, 'Policy 是什麼');
    assert.equal(saved.relPath, 'Inbox/Policy 是什麼.md');
    assert.ok(fs.existsSync(path.join(vaultDir, 'Inbox', 'Policy 是什麼.md')));

    const list = await vault.listConcepts(vaultDir);
    const found = list.cards.find(c => c.cardId === 'Inbox/Policy 是什麼');
    assert.ok(found, 'listConcepts 應包含 Inbox/ 內的知識卡');
    assert.equal(found.folder, 'inbox');

    const renamed = vault.renameConcept(vaultDir, 'Inbox/Policy 是什麼', 'Data Platform Policy 筆記?');
    assert.equal(renamed.ok, true);
    assert.equal(renamed.folder, 'inbox');
    assert.equal(renamed.name, 'Data Platform Policy 筆記');
    assert.ok(!fs.existsSync(path.join(vaultDir, 'Inbox', 'Policy 是什麼.md')));
    assert.ok(fs.existsSync(path.join(vaultDir, 'Inbox', 'Data Platform Policy 筆記.md')));

    const after = vault.getConcept(vaultDir, 'Inbox/Data Platform Policy 筆記');
    assert.equal(after.title, 'Data Platform Policy 筆記');
    assert.ok(after.aliases.includes('Data Platform Policy 筆記?'));
    assert.ok(after.body.includes('# Data Platform Policy 筆記'));
  });

  it('renderInboxMarkdown 應直接保留使用者標題與原始對話內容而不觸發摘要改名', () => {
    const md = vault.renderInboxMarkdown(
      { title: 'IAM Role 怎麼切換?' },
      { source: 'Session Mind 對話 g-demo', rawText: '[使用者]\nIAM Role 怎麼切換?\n\n[AI 回覆]\n透過 aws sts assume-role。' }
    );
    assert.ok(md.includes('# IAM Role 怎麼切換'));
    assert.ok(md.includes('aliases: ["IAM Role 怎麼切換?"]'));
    assert.ok(md.includes('## 原始對話紀錄'));
    assert.ok(md.includes('透過 aws sts assume-role'));
  });

  it('listConcepts 快取：外部修改（mtime/size 變動）與新增檔案後應反映新內容', async () => {
    const file = path.join(vaultDir, 'Concepts', 'Cache Probe.md');
    fs.writeFileSync(file, '# Cache Probe\n\n> [!abstract] 一句話定位\n> 第一版\n', 'utf8');
    const first = (await vault.listConcepts(vaultDir)).cards.find(c => c.name === 'Cache Probe');
    assert.equal(first.oneLiner, '第一版');
    // 未變動時重複呼叫應得到相同結果（走快取）
    const again = (await vault.listConcepts(vaultDir)).cards.find(c => c.name === 'Cache Probe');
    assert.equal(again.oneLiner, '第一版');
    // 模擬外部編輯器（Obsidian）改檔：不經過本模組寫入 API，改 mtime 與 size
    fs.writeFileSync(file, '# Cache Probe\n\n> [!abstract] 一句話定位\n> 第二版內容更長\n', 'utf8');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    const changed = (await vault.listConcepts(vaultDir)).cards.find(c => c.name === 'Cache Probe');
    assert.equal(changed.oneLiner, '第二版內容更長');
    fs.rmSync(file);
    const removed = (await vault.listConcepts(vaultDir)).cards.find(c => c.name === 'Cache Probe');
    assert.equal(removed, undefined);
  });
});
