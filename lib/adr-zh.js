// ADR 繁體中文層：為唯讀掛載的英文 ADR 產生「中文標題＋一句話摘要」與「全文中文翻譯」，
// 快取於 ~/.session-mind/adr-zh.json（可透過 SESSION_MIND_DATA_DIR 覆寫目錄），絕不改動 ADR 原始檔。
// 快取鍵為 ADR 檔案絕對路徑，檔案 mtimeMs 或 size 改變即視為失效（重新產生時整筆覆寫）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const summaries = require('./summaries');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'adr-zh.json');

const LIMITS = {
  title: 120,
  tldr: 400,
  summaryExcerptChars: 4000,
  chunkChars: 9000,               // 全文翻譯每段上限（依 ## 章節切段）
  maxFullChars: 150000,           // 超過此長度不做全文翻譯（避免一次燒掉大量 token）
  maxConcurrent: 2,               // 同時執行的 CLI 數量上限（全模組共用）
  summaryTimeoutMs: 120000,
  chunkTimeoutMs: Number(process.env.SESSION_MIND_ADR_ZH_TIMEOUT_MS) || 240000,
};

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['titleZh', 'tldrZh'],
  properties: {
    titleZh: { type: 'string', description: '繁體中文標題（6-30 字，專有名詞可保留英文）' },
    tldrZh: { type: 'string', description: '一句話繁體中文摘要：決定了什麼、為什麼（20-90 字）' },
  },
};

const FULL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['markdown'],
  properties: {
    markdown: { type: 'string', description: '翻譯成繁體中文後的完整 Markdown 片段' },
  },
};

let db = { version: 1, items: {} };
const inFlight = new Map(); // `${kind}:${filePath}` -> Promise
let customRunner = null;    // 供單元測試注入，取代 spawn claude

function loadFromDisk() {
  db = { version: 1, items: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
      db = { version: raw.version || 1, items: raw.items };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      try { fs.copyFileSync(FILE, FILE + '.broken-' + Date.now()); } catch { /* ignore */ }
      console.error('adr-zh.json 讀取失敗，已備份並改用空白資料：', e.message);
    }
  }
}
loadFromDisk();

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
}

function cacheKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// 取得檔案簽章（mtimeMs + size）；呼叫端已有 stat 結果時直接沿用
function sigOf(item) {
  if (item && Number.isFinite(item.mtimeMs) && Number.isFinite(item.size)) {
    return { mtimeMs: item.mtimeMs, size: item.size };
  }
  const st = fs.statSync(item.filePath);
  return { mtimeMs: st.mtimeMs, size: st.size };
}

function getEntry(filePath, sig) {
  const e = db.items[cacheKey(filePath)];
  if (!e || !sig) return null;
  if (e.mtimeMs !== sig.mtimeMs || e.size !== sig.size) return null;
  return e;
}

function setPart(filePath, sig, part, value) {
  const key = cacheKey(filePath);
  let e = db.items[key];
  if (!e || e.mtimeMs !== sig.mtimeMs || e.size !== sig.size) {
    e = { mtimeMs: sig.mtimeMs, size: sig.size };
    db.items[key] = e;
  }
  e[part] = value;
  save();
  return e;
}

// 清單用：只回傳快取（不觸發生成）
function cachedFor(item) {
  if (!item || !item.filePath) return null;
  let sig;
  try { sig = sigOf(item); } catch { return null; }
  const e = getEntry(item.filePath, sig);
  if (!e) return null;
  return {
    title: (e.summary && e.summary.title) || '',
    tldr: (e.summary && e.summary.tldr) || '',
    hasFull: !!(e.full && typeof e.full.markdown === 'string'),
    markdown: (e.full && typeof e.full.markdown === 'string') ? e.full.markdown : '',
  };
}

// ---- 全模組共用的併發上限 ----
let active = 0;
const waiters = [];
function withLimit(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      active++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active--;
          const next = waiters.shift();
          if (next) next();
        });
    };
    if (active < LIMITS.maxConcurrent) run();
    else waiters.push(run);
  });
}

function dedupe(key, fn) {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const p = Promise.resolve().then(fn).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

// 解析 claude -p 的 JSON 輸出（structured_output、result 內嵌 JSON、圍欄 JSON、NDJSON）
function parseStructured(stdout, keys) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('CLI 未回傳任何內容');
  const tp = summaries.tryParseJsonObject;
  const fits = (o) => !!o && typeof o === 'object' && keys.every(k => typeof o[k] === 'string');
  const cands = [];
  const top = tp(raw);
  if (top) {
    cands.push(top.structured_output, top);
    for (const k of ['result', 'response', 'text', 'output', 'content']) {
      const v = top[k];
      if (v && typeof v === 'object') cands.push(v);
      else if (typeof v === 'string') cands.push(tp(v));
    }
  }
  for (const line of raw.split(/\r?\n/).reverse()) {
    const o = tp(line);
    if (!o) continue;
    cands.push(o.structured_output, o, typeof o.result === 'string' ? tp(o.result) : null);
  }
  for (const c of cands) if (fits(c)) return { data: c };
  if (top && top.is_error && top.result) throw new Error(String(top.result).slice(0, 240));
  throw new Error('無法解析 AI 回傳的翻譯結構，請重試');
}

function mockRun({ kind, title, input }) {
  return new Promise((resolve) => {
    setTimeout(() => {
      if (kind === 'summary') {
        resolve({ data: { titleZh: `（模擬中文）${title}`, tldrZh: '這是模擬產生的中文一句話摘要。' } });
      } else {
        resolve({ data: { markdown: `> （模擬中文翻譯）\n\n${input}` } });
      }
    }, 80);
  });
}

function runCli(args) {
  if (typeof customRunner === 'function') return Promise.resolve(customRunner(args));
  if (process.env.SESSION_MIND_SUMMARY_MOCK === '1') return mockRun(args);
  const keys = args.kind === 'summary' ? ['titleZh', 'tldrZh'] : ['markdown'];
  return summaries.spawnStructuredCli({
    source: 'claude',
    prompt: args.prompt,
    wslDistro: args.wslDistro || '',
    schema: args.kind === 'summary' ? SUMMARY_SCHEMA : FULL_SCHEMA,
    parse: (stdout) => parseStructured(stdout, keys),
    label: args.kind === 'summary' ? 'ADR 中文摘要' : 'ADR 中文翻譯',
    timeoutMs: args.kind === 'summary' ? LIMITS.summaryTimeoutMs : LIMITS.chunkTimeoutMs,
  });
}

function buildSummaryPrompt(item) {
  const body = String(item.body || '');
  return [
    '閱讀以下架構決策紀錄（ADR），產生台灣慣用的繁體中文（zh-TW）標題與一句話摘要。',
    '- titleZh：精簡中文標題（6–30 字）；產品、服務、程式識別字等專有名詞可保留英文。',
    '- tldrZh：一句話說明「決定了什麼、為什麼」（20–90 字），不要加前言。',
    '只輸出 JSON 物件：{"titleZh": "...", "tldrZh": "..."}',
    '',
    '--- ADR ---',
    `標題：${item.title || ''}`,
    item.tldr ? `TL;DR：${item.tldr}` : '',
    '內文（節錄）：',
    body.slice(0, LIMITS.summaryExcerptChars),
  ].filter(s => s !== null).join('\n');
}

function buildFullPrompt(item, chunk, idx, total) {
  return [
    '把以下架構決策紀錄（ADR）的 Markdown 片段翻譯成台灣慣用的繁體中文（zh-TW）。規則：',
    '1. 完整保留 Markdown 結構：標題層級（#、##）、清單、表格、引用、連結網址與 Obsidian callout（> [!type]）語法不變。',
    '2. 程式碼區塊（``` 之間）與行內程式碼（`...`）的內容一律原樣保留、不翻譯。',
    '3. 檔案路徑、URL、程式識別字（函式、類別、變數、環境變數、CLI 指令）、產品與服務名稱保留英文原文。',
    '4. 專有技術名詞第一次出現時可寫成「中文（English）」；沒有通用中譯的名詞直接保留英文。',
    '5. 不增刪內容、不加任何說明或前言，只輸出翻譯結果。',
    '只輸出 JSON 物件：{"markdown": "<翻譯後的 Markdown>"}',
    '',
    `--- ADR：${item.title || ''}${total > 1 ? `（第 ${idx + 1}/${total} 段）` : ''} ---`,
    chunk,
  ].join('\n');
}

// 依 ## 章節切段；單一章節過長時再依「程式碼區塊外的空行」切開，避免切斷 code fence
function splitIntoChunks(body, maxChars = LIMITS.chunkChars) {
  const text = String(body || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const sections = [];
  let cur = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && /^##\s+/.test(line) && cur.length) {
      sections.push(cur.join('\n'));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length) sections.push(cur.join('\n'));

  const pieces = [];
  for (const sec of sections) {
    if (sec.length <= maxChars) { pieces.push(sec); continue; }
    let buf = [];
    let len = 0;
    let fence = false;
    for (const line of sec.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      buf.push(line);
      len += line.length + 1;
      if (!fence && line.trim() === '' && len >= maxChars) {
        pieces.push(buf.join('\n'));
        buf = [];
        len = 0;
      }
    }
    if (buf.length) pieces.push(buf.join('\n'));
  }

  const chunks = [];
  let acc = '';
  for (const p of pieces) {
    if (acc && acc.length + p.length + 1 > maxChars) {
      chunks.push(acc);
      acc = p;
    } else {
      acc = acc ? `${acc}\n${p}` : p;
    }
  }
  if (acc.trim()) chunks.push(acc);
  return chunks;
}

// item：lib/adr.getAdr() 的結果（需含 filePath、title、tldr、body、mtimeMs、size）
function ensureSummary(item, { wslDistro = '' } = {}) {
  if (!item || !item.filePath) return Promise.reject(Object.assign(new Error('缺少 ADR 資料'), { code: 400 }));
  const sig = sigOf(item);
  const hit = getEntry(item.filePath, sig);
  if (hit && hit.summary) return Promise.resolve({ ...hit.summary, cached: true });
  return dedupe(`summary:${cacheKey(item.filePath)}`, async () => {
    const res = await withLimit(() => runCli({
      kind: 'summary',
      prompt: buildSummaryPrompt(item),
      title: item.title || '',
      input: '',
      wslDistro,
    }));
    const data = (res && res.data) || res || {};
    const title = String(data.titleZh || '').trim().slice(0, LIMITS.title);
    const tldr = String(data.tldrZh || '').trim().slice(0, LIMITS.tldr);
    if (!title && !tldr) throw Object.assign(new Error('AI 未回傳中文摘要'), { code: 502 });
    const summary = { title, tldr, at: new Date().toISOString() };
    setPart(item.filePath, sig, 'summary', summary);
    return { ...summary, cached: false };
  });
}

function ensureFull(item, { wslDistro = '' } = {}) {
  if (!item || !item.filePath) return Promise.reject(Object.assign(new Error('缺少 ADR 資料'), { code: 400 }));
  const sig = sigOf(item);
  const hit = getEntry(item.filePath, sig);
  if (hit && hit.full && typeof hit.full.markdown === 'string') {
    return Promise.resolve({ markdown: hit.full.markdown, cached: true });
  }
  const body = String(item.body || '');
  if (body.length > LIMITS.maxFullChars) {
    return Promise.reject(Object.assign(new Error(`ADR 內文過長（${body.length} 字元），不支援全文翻譯`), { code: 413 }));
  }
  return dedupe(`full:${cacheKey(item.filePath)}`, async () => {
    const chunks = splitIntoChunks(body);
    const outs = await Promise.all(chunks.map((chunk, idx) => withLimit(() => runCli({
      kind: 'full',
      prompt: buildFullPrompt(item, chunk, idx, chunks.length),
      title: item.title || '',
      input: chunk,
      wslDistro,
    })).then((res) => {
      const md = String(((res && res.data) || res || {}).markdown || '').trim();
      if (!md) throw Object.assign(new Error(`AI 未回傳第 ${idx + 1} 段翻譯`), { code: 502 });
      return md;
    })));
    const markdown = outs.join('\n\n');
    setPart(item.filePath, sig, 'full', { markdown, chunks: chunks.length, at: new Date().toISOString() });
    return { markdown, cached: false };
  });
}

function setRunner(fn) { customRunner = fn; }

module.exports = {
  FILE,
  LIMITS,
  SUMMARY_SCHEMA,
  FULL_SCHEMA,
  cachedFor,
  ensureSummary,
  ensureFull,
  splitIntoChunks,
  parseStructured,
  buildSummaryPrompt,
  buildFullPrompt,
  setRunner,
  loadFromDisk,
  inFlightCount: () => inFlight.size,
};
