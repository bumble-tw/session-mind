'use strict';
// 分岔／續聊前的 Token 成本提示（皆不強制）：冷快取、接近自動壓縮門檻、節點後已有壓縮。

// 提示快取保留 1 小時；超過即視為冷快取，續聊第一句會整段重寫上下文（寫入 2×，讀取 0.1×）。
// 分級：20k–80k 為輕度冷快取（非阻斷提示）；>= 80k 為高度冷快取（主動操作時彈窗確認）。
const CACHE_TTL_MS = 60 * 60 * 1000;
const COLD_MIN_CTX = 20000;
const COLD_MODAL_MIN_CTX = 80000;
// 自動壓縮門檻：優先取群組內觀察到的最大 preTokens，否則用環境變數或預設 380k
const DEFAULT_COMPACT_AT = Number(process.env.SESSION_MIND_COMPACT_AT) > 0 ? Number(process.env.SESSION_MIND_COMPACT_AT) : 380000;
const PRECOMPACT_WARN_RATIO = 0.85;

function fmtK(n) { return `${Math.round((Number(n) || 0) / 1000)}k`; }
function fmtM(n) { return `${((Number(n) || 0) / 1e6).toFixed(2)}M`; }
function fmtAgo(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} 分鐘`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} 小時 ${r} 分` : `${h} 小時`;
}

function compactThresholdOf(turns) {
  let max = 0;
  for (const t of turns.values()) if (t.kind === 'compact' && t.compactTrigger === 'auto' && t.preTokens > max) max = t.preTokens;
  return max >= 100000 ? max : DEFAULT_COMPACT_AT;
}

// 節點之後緊接著（中間沒有新提問）一次壓縮 → 回傳最近使用過的壓縮節點，分岔改從這裡開始可共用主幹壓縮後的快取
function postCompactTurnOf(turns, from) {
  let best = null;
  for (const t of turns.values()) {
    if (t.parent !== from || t.kind !== 'compact') continue;
    const k = t.lastCallTs || t.ts || '';
    if (!best || k > (best.lastCallTs || best.ts || '')) best = t;
  }
  return best;
}

function cacheStatus(ctx, lastCallTs, now = Date.now()) {
  const nCtx = Number(ctx) || 0;
  const ts = lastCallTs ? Date.parse(lastCallTs) : NaN;
  if (!Number.isFinite(ts)) {
    return { state: 'unknown', ctx: nCtx, lastCallTs: null, agoMs: 0, remainMs: 0, severity: 'none', coldEq: nCtx * 2, warmEq: Math.round(nCtx * 0.1) };
  }
  const agoMs = Math.max(0, now - ts);
  const coldEq = nCtx * 2;
  const warmEq = Math.round(nCtx * 0.1);
  if (agoMs <= CACHE_TTL_MS) {
    return { state: 'warm', ctx: nCtx, lastCallTs, agoMs, remainMs: Math.max(0, CACHE_TTL_MS - agoMs), severity: 'none', coldEq, warmEq };
  }
  const severity = nCtx >= COLD_MODAL_MIN_CTX ? 'high' : (nCtx >= COLD_MIN_CTX ? 'mild' : 'none');
  return { state: 'cold', ctx: nCtx, lastCallTs, agoMs, remainMs: 0, severity, coldEq, warmEq };
}

function coldCheck(ctx, lastCallTs, now = Date.now()) {
  const st = cacheStatus(ctx, lastCallTs, now);
  if (st.state !== 'cold' || st.severity === 'none') return null;
  return { type: 'cold', ctx: st.ctx, lastCallTs: st.lastCallTs, agoMs: st.agoMs, coldEq: st.coldEq, warmEq: st.warmEq, severity: st.severity };
}

function coldMessage(c, verb, { turnId = '', canSummarize = false } = {}) {
  const severity = c.severity || ((Number(c.ctx) || 0) >= COLD_MODAL_MIN_CTX ? 'high' : 'mild');
  const msg = {
    ...c,
    severity,
    lastCallTs: c.lastCallTs || '',
    title: `快取已過期（上次呼叫在 ${fmtAgo(c.agoMs)}前）`,
    body: `提示快取只保留 1 小時。從這裡${verb}，第一句會整段重寫約 ${fmtK(c.ctx)} 上下文，約 ${fmtM(c.coldEq)} 等效 Token；快取有效時只要約 ${fmtM(c.warmEq)}。`,
    tip: '如果只需要延續結論，可以先對節點按「AI 整理」，再把摘要卡拖到新對話接續，上下文小很多。',
    okLabel: `仍要${verb}`,
    dismissKey: 'cold',
    dismissLabel: '不再跳出冷快取確認視窗（休眠狀態列與輕量提示仍會保留）',
    toastText: `快取已過期（${fmtAgo(c.agoMs)}前）：${verb}首句約重寫 ${fmtK(c.ctx)} 上下文（約 ${fmtM(c.coldEq)} 等效 Token）`,
  };
  if (canSummarize && turnId) {
    msg.altLabel = '改用 AI 整理';
    msg.altAction = 'summarize';
    msg.altTurnId = turnId;
    msg.preferAlt = false;
  }
  return msg;
}

function precompactMessage(ctx, threshold) {
  return {
    type: 'precompact', ctx, threshold,
    title: '這個節點快到自動壓縮門檻',
    body: `節點上下文約 ${fmtK(ctx)}，這組對話的自動壓縮門檻約 ${fmtK(threshold)}。從這裡分岔，新分支第一句就會自己壓縮一次並重建快取；多開幾條分支，同一段內容就會被重複壓縮。`,
    tip: '建議先在主幹執行 /compact（或等它自動壓縮），再從畫布上出現的「對話已壓縮」節點分岔，就能共用主幹壓縮後的快取。',
    okLabel: '仍要分岔',
  };
}

// 節點後已有壓縮：建議改從壓縮節點分岔（非強制）。接近門檻時明確建議；離門檻還遠時兩個選項並列
function postCompactMessage(ctx, threshold, post) {
  const near = ctx >= threshold * PRECOMPACT_WARN_RATIO;
  const body = near
    ? `從「對話已壓縮」節點分岔，可以共用主幹壓縮後的快取，比較省 Token。從這裡分岔會帶完整原文約 ${fmtK(ctx)}；因為已接近壓縮門檻約 ${fmtK(threshold)}，新分支問第一句就會再壓縮一次。`
    : `從這裡分岔可以保留完整原文約 ${fmtK(ctx)}；從「對話已壓縮」節點分岔則帶壓縮摘要，能共用主幹的快取，比較省 Token。`;
  return {
    type: 'postcompact', ctx, threshold, near, compactId: post.id, postCtx: post.ctx || 0,
    title: '這個節點後面已經壓縮過了',
    body,
    tip: near ? '畫布上亮起框線的就是「對話已壓縮」節點。' : '需要壓縮前的細節（例如完整 diff 或數字）時，選「仍從這裡分岔」。',
    okLabel: '仍從這裡分岔',
    altLabel: near ? '從已壓縮節點分岔（建議）' : '從已壓縮節點分岔',
    preferAlt: near,
    dismissKey: 'postcompact',
    dismissLabel: '不再提示（節點上的「從這裡分岔較省」標籤仍會保留）',
  };
}

module.exports = {
  CACHE_TTL_MS, COLD_MIN_CTX, COLD_MODAL_MIN_CTX, DEFAULT_COMPACT_AT, PRECOMPACT_WARN_RATIO,
  compactThresholdOf, postCompactTurnOf, cacheStatus, coldCheck, coldMessage, precompactMessage, postCompactMessage,
};
