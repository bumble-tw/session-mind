'use strict';
// 節點全文檢索：在後端對「已組裝的回合」(a.turns，含提問、回覆、工具摘要、子代理、AI 摘要、名詞探索、
// MD/HTML 文件預覽、Git Diff 路徑) 與節點標註（自訂名稱／備註／標籤）做關鍵字搜尋。
// 畫布前端只拿到截斷後的文字（提問 600 字、回覆 400 字），所以必須在這裡用記憶體中的完整版本搜尋。
//
// 規則：
// - 不分大小寫；以空白分隔多個關鍵字時採 AND（同一節點的所有欄位合起來要包含每個關鍵字）。
// - 每個節點回傳一筆，附上最先命中的欄位與前後文片段（snippet），以及命中次數供排序參考。
// - 結果依畫布上的節點順序（a.out）排列，讓使用者由上而下對照心智圖。

const MAX_QUERY_LEN = 200;
const SNIPPET_RADIUS = 48;
const DEFAULT_LIMIT = 200;

// 欄位優先順序：同一節點命中多個欄位時，片段取排在前面的欄位
const FIELD_LABELS = {
  title: '名稱',
  prompt: '提問',
  reply: '回覆',
  tool: '工具',
  summary: '摘要',
  explore: '探索',
  file: '檔案',
  note: '備註',
  tag: '標籤',
};

function normQuery(q) {
  const s = String(q == null ? '' : q).replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LEN);
  if (!s) return [];
  const seen = new Set();
  const terms = [];
  for (const raw of s.split(' ')) {
    const t = raw.toLowerCase();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    terms.push(t);
  }
  return terms.slice(0, 8);
}

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

// 把一個回合拆成 [{ field, text }]，順序即欄位優先順序
function turnFields(t, ann) {
  const fields = [];
  const push = (field, text) => {
    const s = str(text);
    if (s.trim()) fields.push({ field, text: s });
  };
  if (ann) push('title', ann.title);
  const k = t.kind;
  if (k === 'summary') {
    push('title', t.text);
    for (const it of Array.isArray(t.summaryItems) ? t.summaryItems : []) {
      push('summary', [it && it.label, it && it.detail].filter(Boolean).join('：'));
    }
  } else if (k === 'explore') {
    push('title', t.exploreTerm || t.text);
    push('explore', t.exploreSummary);
    push('explore', t.exploreExplanation);
    for (const p of Array.isArray(t.exploreKeyPoints) ? t.exploreKeyPoints : []) push('explore', typeof p === 'string' ? p : (p && (p.text || p.label)) || '');
  } else if (k === 'diagram' || k === 'artifact') {
    push('title', t.text);
    push('file', t.displayPath || t.filePath);
    if (k === 'artifact') push('reply', t.previewText);
  } else if (k === 'diff') {
    push('title', t.text);
    for (const p of Array.isArray(t.paths) ? t.paths : []) push('file', p);
  } else {
    push('prompt', t.summaryText || t.text);
    for (const it of Array.isArray(t.items) ? t.items : []) {
      if (it.userText && it.userText !== t.text) push('prompt', it.userText);
      for (const b of Array.isArray(it.blocks) ? it.blocks : []) {
        if (b.t === 'text') push('reply', b.text);
        else if (b.t === 'tool') push('tool', [b.name, b.summary].filter(Boolean).join(' · '));
      }
      if (it.note) push('reply', it.note);
    }
    if (k === 'subagent' && t.fallbackResult && t.fallbackResult.text) push('reply', t.fallbackResult.text);
  }
  if (ann) {
    push('note', ann.note);
    if (Array.isArray(ann.tags) && ann.tags.length) push('tag', ann.tags.map(x => '#' + x).join(' '));
  }
  return fields;
}

function countOcc(hay, needle) {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0 && n < 999; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

// 以第一個命中的關鍵字為中心取片段；回傳 { text, marks: [[start, end], ...] }（marks 為片段內所有關鍵字位置）
function makeSnippet(text, terms) {
  const flat = text.replace(/\s+/g, ' ');
  const low = flat.toLowerCase();
  let at = -1;
  let len = 0;
  for (const t of terms) {
    const i = low.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) { at = i; len = t.length; }
  }
  if (at < 0) at = 0;
  let start = Math.max(0, at - SNIPPET_RADIUS);
  let end = Math.min(flat.length, at + len + SNIPPET_RADIUS * 2);
  // 避免切在代理字元中間
  if (start > 0 && /[\uDC00-\uDFFF]/.test(flat[start])) start--;
  if (end < flat.length && /[\uD800-\uDBFF]/.test(flat[end - 1])) end++;
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  const body = flat.slice(start, end);
  const lowBody = body.toLowerCase();
  const marks = [];
  for (const t of terms) {
    for (let i = lowBody.indexOf(t); i >= 0; i = lowBody.indexOf(t, i + t.length)) {
      marks.push([i + prefix.length, i + prefix.length + t.length]);
      if (marks.length > 40) break;
    }
  }
  marks.sort((a, b) => a[0] - b[0]);
  // 合併重疊區段
  const merged = [];
  for (const m of marks) {
    const last = merged[merged.length - 1];
    if (last && m[0] <= last[1]) last[1] = Math.max(last[1], m[1]);
    else merged.push([m[0], m[1]]);
  }
  return { text: prefix + body + suffix, marks: merged };
}

/**
 * @param {Map<string, object>} turns 已組裝的回合（assemble 回傳的 a.turns）
 * @param {Array<object>} order       畫布節點順序（a.out），用來排序結果
 * @param {string} query
 * @param {{ getAnn?: (id: string) => object|null, limit?: number }} opts
 */
function searchTurns(turns, order, query, { getAnn = () => null, limit = DEFAULT_LIMIT } = {}) {
  const terms = normQuery(query);
  if (!terms.length) return { query: '', terms: [], total: 0, results: [], truncated: false };
  const ids = Array.isArray(order) && order.length ? order.map(t => t.id) : [...turns.keys()];
  const results = [];
  let total = 0;
  for (const id of ids) {
    if (!id || id === 'root') continue;
    const t = turns.get(id);
    if (!t) continue;
    const ann = getAnn(id) || null;
    const fields = turnFields(t, ann);
    if (!fields.length) continue;
    const lows = fields.map(f => f.text.toLowerCase());
    const all = lows.join('\n');
    if (!terms.every(term => all.includes(term))) continue;
    total++;
    if (results.length >= limit) continue;
    let hits = 0;
    for (const term of terms) hits += countOcc(all, term);
    // 片段欄位：命中最多關鍵字的欄位；同分取排在前面的
    let best = 0;
    let bestScore = -1;
    lows.forEach((low, i) => {
      const score = terms.reduce((s, term) => s + (low.includes(term) ? 1 : 0), 0);
      if (score > bestScore) { bestScore = score; best = i; }
    });
    const f = fields[best];
    const matchedFields = [...new Set(fields.filter((_, i) => terms.some(term => lows[i].includes(term))).map(x => x.field))];
    results.push({
      id,
      kind: t.kind || 'prompt',
      field: f.field,
      fieldLabel: FIELD_LABELS[f.field] || f.field,
      fields: matchedFields,
      hits,
      snippet: makeSnippet(f.text, terms),
      ts: t.ts || null,
    });
  }
  return { query: terms.join(' '), terms, total, results, truncated: total > results.length };
}

module.exports = { searchTurns, normQuery, makeSnippet, turnFields, FIELD_LABELS };
