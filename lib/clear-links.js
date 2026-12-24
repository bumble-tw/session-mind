// /clear 接續關聯：Claude Code 執行 /clear 後會開新的 session 檔，檔內沒有任何欄位指回原本的對話，
// 因此由伺服器在改綁終端機時記下「新對話的 /clear 節點接在哪個節點之後」，畫布才能留在同一個畫板。
// 只影響顯示與分組，不改動 Claude 的紀錄檔；存在 ~/.session-mind/clear-links.json。
// 格式：{ "version": 1, "links": { "<新對話第一個節點 uuid>": { "anchor": "<接續的節點 uuid>", "root": "<畫板根 uuid>", "at": "ISO" } } }
// 以節點 uuid（而非 session id）為 key：從 /clear 後的節點再開分支時，分岔檔保留原 uuid，會自動歸到同一畫板。
'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

const DIR = path.dirname(config.FILE);
const FILE = path.join(DIR, 'clear-links.json');
const ID_RE = /^[\w-]{1,64}$/;
const CLEAR_CMD_RE = /<command-name>\/(?:clear|reset|new)<\/command-name>/;
const SEEN_TOLERANCE_MS = 5000;
const WSL_TOLERANCE_MS = 60_000; // 容忍 WSL2 VM 與主機的時鐘偏移

let links = {};
let rev = 0;

try {
  const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  for (const [id, l] of Object.entries((j && j.links) || {})) {
    if (ID_RE.test(id) && l && ID_RE.test(l.anchor) && ID_RE.test(l.root)) links[id] = l;
  }
} catch (e) {
  if (e.code !== 'ENOENT') {
    try { fs.copyFileSync(FILE, `${FILE}.broken-${Date.now()}`); } catch { /* 無法備份就算了 */ }
    console.error('clear-links.json 讀取失敗，已備份並改用空白資料：', e.message);
  }
}

const own = (id) => (Object.prototype.hasOwnProperty.call(links, id) ? links[id] : null);
const anchorOf = (id) => { const l = own(id); return l ? l.anchor : ''; };

// 沿著關聯往上找到畫板的根（連續 /clear 會一路接下去）
function rootOf(id) {
  const seen = new Set();
  let cur = id;
  while (own(cur) && !seen.has(cur)) { seen.add(cur); cur = own(cur).root; }
  return cur;
}

function add(id, { anchor, root }) {
  if (![id, anchor, root].every(x => ID_RE.test(String(x || '')))) return false;
  if (own(id) || anchor === id || rootOf(root) === id) return false; // 已有關聯，或會形成循環
  const next = { ...links, [id]: { anchor, root: rootOf(root), at: new Date().toISOString() } };
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, links: next }, null, 1));
  fs.renameSync(tmp, FILE);
  links = next;
  rev++;
  return true;
}

// 分頁的 session 改變時，判斷是否為「同一個 claude 程序執行 /clear」；用 /resume 切到別的對話則不是。
// seen：上次看到此分頁仍在原 session 時的 { pid, startedAt, sessionId, at }
function isClearOf({ seen, entry, prevSessionId, rootIsClear, rootTs, isWsl = false }) {
  if (!rootIsClear || !seen || seen.sessionId !== prevSessionId) return false;
  if (seen.pid !== entry.pid || seen.startedAt !== entry.startedAt) return false;
  // /clear 必定發生在最後一次看到原 session 之後；較早的是用 /resume 開回以前清除過的對話
  return Date.parse(rootTs) >= seen.at - (isWsl ? WSL_TOLERANCE_MS : SEEN_TOLERANCE_MS);
}

module.exports = { FILE, CLEAR_CMD_RE, anchorOf, rootOf, add, isClearOf, rev: () => rev };
