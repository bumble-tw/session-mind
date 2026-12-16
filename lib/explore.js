// 多名詞探索分支（防兔子洞機制）：
// 1. 先檢索 Obsidian Concepts/ 與 Maps/術語表.md，已有知識直接提示不重問；
// 2. 依 cost-guard 判斷建議策略：
//    - 策略 A（fork）：熱快取且主線不大（<100k）時，平行 Fork 吃 99.85% Prompt Cache；
//    - 策略 B（seed）：主線較大或快取已冷時，先濃縮一次 ~1k 前因後果 Seed，再平行背景生成解釋子節點；
// 3. 探索子節點持久化於 ~/.session-mind/explorations.json，非破壞性投影到心智圖畫布上。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const costGuard = require('./cost-guard');
const vault = require('./vault');

const CUSTOM_DATA_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DATA_DIR = CUSTOM_DATA_DIR ? path.resolve(CUSTOM_DATA_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DATA_DIR, 'explorations.json');
const MAX_TERMS = 5;
const FORK_CTX_THRESHOLD = 100000;

let db = { version: 1, items: {} };
let rev = 0;

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw.items === 'object') {
      db = { version: raw.version || 1, items: raw.items || {} };
      // 重啟後把殘留的 pending 標為 error，避免永久卡在載入動畫
      let fixed = false;
      for (const item of Object.values(db.items)) {
        if (item && item.status === 'pending') {
          item.status = 'error';
          item.error = '伺服器已重啟，請重新執行探索';
          fixed = true;
        }
      }
      if (fixed) save();
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('explorations.json 讀取失敗：', e.message);
  }
}
load();

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, FILE);
  rev++;
}

function normalizeTerms(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[,，\n、]+/);
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const t = String(r || '').trim().slice(0, 80);
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      out.push(t);
    }
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

// 事前分析：查 Vault 已有卡片／術語表 + 依 cost-guard 給出策略建議
function planExploration({ vaultDir = '', terms = [], turn = null, source = 'claude', now = Date.now() } = {}) {
  const cleanTerms = normalizeTerms(terms);
  const hits = vault.lookupTerms(vaultDir, cleanTerms);
  const ctx = (turn && typeof turn.ctx === 'number') ? turn.ctx : 0;
  const lastTs = (turn && (turn.lastTs || turn.ts)) || null;
  const cache = (source === 'claude' && turn) ? costGuard.cacheStatus(ctx, lastTs, now) : null;
  const remainMin = cache && cache.remainMs ? Math.max(1, Math.round(cache.remainMs / 60000)) : 0;
  let recommendedStrategy = 'seed';
  let reason = '';
  if (source !== 'claude') {
    recommendedStrategy = 'seed';
    reason = '目前為 Antigravity 對話，建議使用「精煉前導 Seed 平行探索」直接於畫布長出解釋子節點。';
  } else if (cache && cache.state === 'warm' && ctx > 0 && ctx < FORK_CTX_THRESHOLD) {
    recommendedStrategy = 'fork';
    reason = `主線快取仍熱（剩餘約 ${remainMin} 分鐘）且上下文約 ${Math.round(ctx / 1000)}k（<100k），直接 Fork 可共享 ~99.8% Prompt Cache；若只想先看解釋卡片再決定要不要深挖，也可改選「精煉 Seed」。`;
  } else if (ctx >= FORK_CTX_THRESHOLD) {
    recommendedStrategy = 'seed';
    reason = `主線上下文已達 ${Math.round(ctx / 1000)}k，改用「精煉前導 Seed（~1k）」開平行探索，後續深挖 10～20 輪都極省 Token。`;
  } else {
    recommendedStrategy = 'seed';
    reason = '主線快取已冷或尚未建立，建議使用「精煉前導 Seed」濃縮前因後果後平行長出解釋子節點，避免冷快取重寫費。';
  }
  return {
    terms: cleanTerms,
    hits,
    ctx,
    cache,
    recommendedStrategy,
    reason,
  };
}

function buildSeedPrompt(branchText, terms) {
  return [
    '你是背景脈絡濃縮助手。使用者正在理解一個專案，想針對以下幾個名詞分別展開深入追問：',
    `名詞清單：${terms.join('、')}`,
    '',
    '請將下方主線對話濃縮成一份「精煉前導背景（500～900 字以內，繁體中文）」：',
    '1. 目前在看哪個專案／哪個問題或流程；',
    '2. 這些名詞是在什麼前因後果下出現的；',
    '3. 對話中提到的關鍵檔案路徑、模組名稱或約束條件。',
    '請只輸出 JSON：{"seedContext": "..."}',
    '',
    '--- 主線對話 ---',
    String(branchText || '').slice(0, 20000),
  ].join('\n');
}

function buildTermExplainPrompt(seedContext, term) {
  return [
    `你是專案導師。請依據下方「主線前因後果背景」，針對名詞「${term}」撰寫一份清楚易懂的解析，幫助工程師快速搞懂它並決定是否要繼續追問。`,
    '',
    '請以繁體中文輸出純 JSON：',
    '{',
    '  "summary": "一句話定位（50字內，說清楚它是什麼、在這裡幹嘛）",',
    '  "explanation": "詳細說明（Markdown 格式，包含：1. 與主線的前因後果關聯 2. 核心運作方式 3. 常見誤區或注意事項，約 250~500 字）",',
    '  "keyPoints": ["重點1", "重點2", "重點3"],',
    '  "followUpQuestions": ["適合繼續追問的問題1", "問題2"]',
    '}',
    '',
    '--- 主線前因後果背景 ---',
    String(seedContext || '').slice(0, 4000),
  ].join('\n');
}

function parseJsonEnvelope(stdout, tryParseJson) {
  const rawStr = String(stdout || '').trim();
  if (!rawStr) return { data: null, conversationId: '' };

  const unwrap = (top) => {
    if (!top || typeof top !== 'object') return null;
    const conversationId = typeof top.session_id === 'string'
      ? top.session_id
      : (typeof top.conversation_id === 'string'
        ? top.conversation_id
        : (typeof top.conversationId === 'string' ? top.conversationId : ''));
    if (top.is_error && top.result) {
      throw new Error(String(top.result).slice(0, 240));
    }
    if (top.structured_output && typeof top.structured_output === 'object') {
      return { data: top.structured_output, conversationId };
    }
    for (const k of ['result', 'response', 'text', 'output', 'content']) {
      const val = top[k];
      if (!val) continue;
      if (typeof val === 'object') return { data: val, conversationId };
      if (typeof val === 'string') {
        const inner = tryParseJson(val);
        if (inner && typeof inner === 'object') return { data: inner, conversationId };
      }
    }
    return { data: top, conversationId };
  };

  const top = tryParseJson(rawStr);
  if (top) {
    const out = unwrap(top);
    if (out && out.data) return out;
  }

  // 逐行嘗試（NDJSON / stream-json）
  for (const line of rawStr.split(/\r?\n/).reverse()) {
    const obj = tryParseJson(line);
    if (!obj) continue;
    const out = unwrap(obj);
    if (out && out.data) return out;
  }

  return { data: null, conversationId: '' };
}

function parseJsonResult(stdout, tryParseJson) {
  return parseJsonEnvelope(stdout, tryParseJson).data;
}

const SEED_JSON_SCHEMA = {
  type: 'object',
  properties: {
    seedContext: { type: 'string' },
  },
  required: ['seedContext'],
};

const EXPLAIN_JSON_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    explanation: { type: 'string' },
    keyPoints: { type: 'array', items: { type: 'string' } },
    followUpQuestions: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'explanation'],
};

// 策略 B：先濃縮 1 次 Seed，再平行背景跑 N 個名詞解釋節點
async function runSeedExploration({
  groupKey,
  parentTurnId,
  terms,
  branchText,
  source = 'claude',
  cwd = '',
  wslDistro = '',
  spawnStructuredCli,
  tryParseJson,
  onUpdate,
}) {
  const cleanTerms = normalizeTerms(terms);
  if (!cleanTerms.length) throw Object.assign(new Error('請至少輸入一個要探索的名詞'), { code: 400 });
  const nowIso = new Date().toISOString();
  const created = cleanTerms.map(term => {
    const id = 'exp-' + crypto.randomUUID().slice(0, 12);
    const rec = {
      id,
      parent: parentTurnId,
      groupKey,
      term,
      source,
      strategy: 'seed',
      status: 'pending',
      seedContext: '',
      summary: '',
      explanation: '',
      keyPoints: [],
      followUpQuestions: [],
      error: '',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    db.items[id] = rec;
    return rec;
  });
  save();
  if (typeof onUpdate === 'function') onUpdate();

  const mock = process.env.SESSION_MIND_SUMMARY_MOCK === '1';

  // 背景非同步執行（不阻塞 HTTP 回應，讓前端立刻看到 pending 子節點）
  (async () => {
    let seedContext = '';
    if (mock) {
      seedContext = `（模擬濃縮背景）本支線正在討論 ${cleanTerms.join('、')} 的關聯與前因後果。`;
    } else {
      try {
        const seedPrompt = buildSeedPrompt(branchText, cleanTerms);
        const res = await spawnStructuredCli({
          source,
          prompt: seedPrompt,
          cwd,
          wslDistro,
          schema: SEED_JSON_SCHEMA,
          parse: (stdout) => {
            const env = parseJsonEnvelope(stdout, tryParseJson);
            return { data: env.data || { seedContext: '' }, conversationId: env.conversationId };
          },
          label: '濃縮探索背景',
        });
        const parsed = (res && res.data) || res;
        seedContext = (parsed && typeof parsed.seedContext === 'string' && parsed.seedContext.trim())
          ? parsed.seedContext.trim()
          : String(branchText || '').slice(0, 2000);
      } catch {
        seedContext = String(branchText || '').slice(0, 2000);
      }
    }

    await Promise.all(created.map(async (rec) => {
      try {
        let parsed;
        if (mock) {
          parsed = {
            summary: `「${rec.term}」在專案中負責核心協作與脈絡橋接。`,
            explanation: `這是針對 **${rec.term}** 的模擬探索解析，包含它與主線的關聯、核心運作方式與注意事項。`,
            keyPoints: [`${rec.term} 的定位`, '與上下游模組的介面', '常見設定注意事項'],
            followUpQuestions: [`${rec.term} 在實際程式碼的入口在哪裡？`, `${rec.term} 有什麼常見地雷？`],
          };
        } else {
          const prompt = buildTermExplainPrompt(seedContext, rec.term);
          const res = await spawnStructuredCli({
            source,
            prompt,
            cwd,
            wslDistro,
            schema: EXPLAIN_JSON_SCHEMA,
            parse: (stdout) => {
              const env = parseJsonEnvelope(stdout, tryParseJson);
              const obj = env.data;
              if (!obj || (!obj.summary && !obj.explanation)) throw new Error('模型未回傳有效的解釋內容');
              return { data: obj, conversationId: env.conversationId };
            },
            label: `探索「${rec.term}」`,
          });
          parsed = (res && res.data) || res;
        }
        if (!parsed || (!parsed.summary && !parsed.explanation)) {
          throw new Error('模型未回傳有效的解釋內容');
        }
        const cur = db.items[rec.id];
        if (!cur) return;
        cur.status = 'ready';
        cur.seedContext = seedContext;
        cur.summary = String(parsed.summary || '').trim().slice(0, 240);
        cur.explanation = String(parsed.explanation || '').trim().slice(0, 8000);
        cur.keyPoints = Array.isArray(parsed.keyPoints)
          ? parsed.keyPoints.map(s => String(s || '').trim()).filter(Boolean).slice(0, 6)
          : [];
        cur.followUpQuestions = Array.isArray(parsed.followUpQuestions)
          ? parsed.followUpQuestions.map(s => String(s || '').trim()).filter(Boolean).slice(0, 4)
          : [];
        cur.error = '';
        cur.updatedAt = new Date().toISOString();
        save();
        if (typeof onUpdate === 'function') onUpdate();
      } catch (err) {
        const cur = db.items[rec.id];
        if (!cur) return;
        cur.status = 'error';
        cur.seedContext = seedContext;
        cur.error = String(err && err.message || '探索失敗').slice(0, 300);
        cur.updatedAt = new Date().toISOString();
        save();
        if (typeof onUpdate === 'function') onUpdate();
      }
    }));
  })();

  return created;
}

function buildDeepDivePrompt(rec, question = '') {
  if (!rec) return '';
  const parts = [
    `【接續深入探索名詞：${rec.term}】`,
    rec.seedContext ? `背景脈絡：\n${rec.seedContext}` : '',
    rec.summary ? `前次重點定位：${rec.summary}` : '',
    rec.explanation ? `前次解釋摘要：\n${rec.explanation.slice(0, 2000)}` : '',
    question ? `\n我想繼續追問：${question}` : `\n我想針對「${rec.term}」繼續深入追問：`,
  ];
  return parts.filter(Boolean).join('\n\n');
}

function listForTurns(turnsMap) {
  if (!turnsMap) return [];
  const out = [];
  for (const item of Object.values(db.items)) {
    if (item && turnsMap.has(item.parent)) out.push(item);
  }
  out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return out;
}

function get(id) {
  return db.items[String(id || '')] || null;
}

function remove(id) {
  const key = String(id || '');
  if (!db.items[key]) return false;
  delete db.items[key];
  save();
  return true;
}

function removeForParents(parentIds) {
  const drop = new Set((parentIds || []).map(String));
  if (!drop.size) return 0;
  let n = 0;
  for (const [id, item] of Object.entries(db.items)) {
    if (item && drop.has(item.parent)) {
      delete db.items[id];
      n++;
    }
  }
  if (n) save();
  return n;
}

module.exports = {
  normalizeTerms,
  planExploration,
  runSeedExploration,
  buildDeepDivePrompt,
  listForTurns,
  get,
  remove,
  removeForParents,
  rev: () => rev,
  FILE,
};
