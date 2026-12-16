'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-explore-test-'));
process.env.SESSION_MIND_DATA_DIR = path.join(tmpRoot, 'data');
process.env.SESSION_MIND_SUMMARY_MOCK = '1';

const explore = require('../lib/explore');
const summaries = require('../lib/summaries');
const { SessionState, assemble, turnDetail } = require('../lib/parse');
const { createKnowledgeRouter } = require('../lib/routes-knowledge');

describe('explore: 多名詞探索分支（防兔子洞機制）', () => {
  const vaultDir = path.join(tmpRoot, 'Notes');

  before(() => {
    fs.mkdirSync(path.join(vaultDir, 'Concepts'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Concepts', 'Terraform.md'), '---\nstatus: growing\n---\n# Terraform\n\n> [!abstract] 一句話定位\n> IaC 工具。\n', 'utf8');
  });

  after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('normalizeTerms 應去重、支援中文頓號與換行，並上限 5 個', () => {
    const list = explore.normalizeTerms('Terraform、Glue，Spark\nLambda, S3, Extra6, terraform');
    assert.deepEqual(list, ['Terraform', 'Glue', 'Spark', 'Lambda', 'S3']);
  });

  it('planExploration 應先命中既有知識卡，並依快取冷熱與上下文大小推薦策略 A/B', () => {
    const now = Date.now();
    // 熱快取且上下文小（40k < 100k）→ 建議 fork
    const hotPlan = explore.planExploration({
      vaultDir,
      terms: ['Terraform', 'Glue Catalog'],
      turn: { ctx: 40000, lastTs: new Date(now - 5 * 60_000).toISOString() },
      source: 'claude',
      now,
    });
    assert.equal(hotPlan.recommendedStrategy, 'fork');
    assert.equal(hotPlan.hits[0].hit, true);
    assert.equal(hotPlan.hits[1].hit, false);

    // 主線過大（150k >= 100k）→ 建議 seed
    const heavyPlan = explore.planExploration({
      vaultDir,
      terms: ['Glue Catalog'],
      turn: { ctx: 150000, lastTs: new Date(now - 5 * 60_000).toISOString() },
      source: 'claude',
      now,
    });
    assert.equal(heavyPlan.recommendedStrategy, 'seed');
  });

  it('runSeedExploration（模擬模式）應建立探索子節點並非同步完成更新', async () => {
    let updates = 0;
    const created = await explore.runSeedExploration({
      groupKey: 'g-demo',
      parentTurnId: 'turn-12345678',
      terms: ['Glue Catalog', 'LF tag'],
      branchText: '我們在討論資料管線權限與目錄管理。',
      source: 'claude',
      onUpdate: () => { updates++; },
    });
    assert.equal(created.length, 2);

    // 等待模擬背景任務完成
    await new Promise(r => setTimeout(r, 120));
    const turnsMap = new Map([['turn-12345678', { id: 'turn-12345678' }]]);
    const list = explore.listForTurns(turnsMap);
    assert.equal(list.length, 2);
    assert.equal(list[0].status, 'ready');
    assert.ok(list[0].summary.includes('Glue Catalog'));
    assert.ok(updates >= 2);

    const deepPrompt = explore.buildDeepDivePrompt(list[0], '實作入口在哪？');
    assert.ok(deepPrompt.includes('實作入口在哪？'));

    assert.equal(explore.remove(list[0].id), true);
    assert.equal(explore.removeForParents(['turn-12345678']), 1);
  });

  it('runSeedExploration（非模擬模式）應正確解析 spawnStructuredCli 的 structured_output 與 result 包裝', async () => {
    const prevMock = process.env.SESSION_MIND_SUMMARY_MOCK;
    process.env.SESSION_MIND_SUMMARY_MOCK = '0';
    try {
      const calls = [];
      const fakeSpawnStructuredCli = async (opts) => {
        calls.push(opts.label);
        if (opts.label === '濃縮探索背景') {
          const stdout = JSON.stringify({
            session_id: 'sid-seed',
            structured_output: { seedContext: '精煉後的專案前因後果背景' },
          });
          return opts.parse(stdout);
        }
        const stdout = JSON.stringify({
          conversation_id: 'agy-conv-1',
          result: JSON.stringify({
            summary: 'LF Tag 用於資料湖細粒度權限標記',
            explanation: '## 核心運作\n以標籤綁定資料表與欄位。',
            keyPoints: ['標籤繼承', '降低權限管理複雜度'],
            followUpQuestions: ['與 IAM Policy 的差異？'],
          }),
        });
        return opts.parse(stdout);
      };

      const created = await explore.runSeedExploration({
        groupKey: 'g-real',
        parentTurnId: 'turn-real-1',
        terms: ['LF Tag'],
        branchText: '[使用者]\n什麼是 LF Tag？\n\n[AI 回覆]\nLake Formation Tag 的簡稱。',
        source: 'claude',
        spawnStructuredCli: fakeSpawnStructuredCli,
        tryParseJson: summaries.tryParseJsonObject,
      });
      assert.equal(created.length, 1);

      // 等待背景非同步完成
      for (let i = 0; i < 30; i++) {
        const cur = explore.get(created[0].id);
        if (cur && cur.status !== 'pending') break;
        await new Promise(r => setTimeout(r, 20));
      }

      const done = explore.get(created[0].id);
      assert.equal(done.status, 'ready');
      assert.equal(done.error, '');
      assert.equal(done.seedContext, '精煉後的專案前因後果背景');
      assert.equal(done.summary, 'LF Tag 用於資料湖細粒度權限標記');
      assert.ok(done.explanation.includes('標籤綁定'));
      assert.deepEqual(done.keyPoints, ['標籤繼承', '降低權限管理複雜度']);
      assert.equal(calls.length, 2);

      // 驗證 turnDetail 正確保留 explore* 欄位
      const turnsMap = new Map([
        [done.id, {
          id: done.id,
          parent: 'turn-real-1',
          kind: 'explore',
          text: done.term,
          exploreTerm: done.term,
          exploreStatus: done.status,
          exploreError: done.error,
          exploreSummary: done.summary,
          exploreExplanation: done.explanation,
          exploreSeedContext: done.seedContext,
          exploreKeyPoints: done.keyPoints,
          exploreFollowUps: done.followUpQuestions,
          exploreSource: done.source,
          updatedAt: done.updatedAt,
          ts: done.createdAt,
        }],
      ]);
      const det = turnDetail(turnsMap, done.id);
      assert.equal(det.kind, 'explore');
      assert.equal(det.exploreStatus, 'ready');
      assert.equal(det.exploreSummary, 'LF Tag 用於資料湖細粒度權限標記');
      assert.equal(det.exploreSeedContext, '精煉後的專案前因後果背景');
      assert.deepEqual(det.exploreFollowUps, ['與 IAM Policy 的差異？']);

      explore.remove(done.id);
    } finally {
      process.env.SESSION_MIND_SUMMARY_MOCK = prevMock;
    }
  });

  it('routes-knowledge /explore 呼叫 collectBranchPlainText 不應拋錯並包含使用者與 AI 回覆', async () => {
    const sessDir = path.join(tmpRoot, 'sess');
    fs.mkdirSync(sessDir, { recursive: true });
    const jsonl = path.join(sessDir, 's1.jsonl');
    fs.writeFileSync(jsonl, [
      JSON.stringify({
        type: 'user', uuid: 'u1', parentUuid: null, cwd: sessDir,
        timestamp: '2026-12-15T10:00:00Z',
        message: { role: 'user', content: '解釋一下 Glue Catalog' },
      }),
      JSON.stringify({
        type: 'assistant', uuid: 'a1', parentUuid: 'u1',
        timestamp: '2026-12-15T10:00:05Z',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Glue Catalog 是 AWS 的中繼資料目錄。' }] },
      }),
    ].join('\n') + '\n');
    const st = new SessionState(jsonl);
    st.update();
    const assembled = assemble([st]);

    let statusCode = 0;
    let respBody = null;
    const router = createKnowledgeRouter({
      json: (_res, code, payload) => { statusCode = code; respBody = payload; },
      readBody: async () => ({ turnId: 'u1', terms: 'Glue Catalog', strategy: 'seed' }),
      isLocalOrigin: () => true,
      buildGroup: async () => ({ source: 'claude', a: assembled, cwd: sessDir, wslDistro: '' }),
      turnDetail,
      getGroupCwdAndSource: async () => ({ source: 'claude', cwd: sessDir, wslDistro: '' }),
      invalidateGroup: () => {},
      notifyGroupStreams: () => {},
      ID_RE: /^[A-Za-z0-9._-]+$/,
    });

    const handled = await router.handleRequest(
      { method: 'POST', headers: {} },
      {},
      new URL('http://localhost/api/group/g-test/explore')
    );
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    assert.equal(respBody.ok, true);
    assert.equal(respBody.strategy, 'seed');
    assert.equal(respBody.items.length, 1);

    // 清理
    await new Promise(r => setTimeout(r, 80));
    explore.remove(respBody.items[0].id);
  });
});
