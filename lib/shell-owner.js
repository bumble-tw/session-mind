// 判斷「某個 claude 程序是否在某個內嵌 CLI 分頁裡執行」。
// CLI 分頁是使用者自己在 shell 裡啟動 claude，伺服器事前不知道 session id；若只看「最新出現的紀錄檔」，
// 會漏掉 --resume 既有對話，還會誤抓別的終端機（WezTerm…）剛開的對話。這裡改以程序證據判定：
// - WSL / Linux：讀 /proc/<pid>/environ，比對分頁啟動時注入的 SESSION_MIND_TERM_ID
// - Windows / macOS：沿父程序往上找，看是否會走到分頁的 shell pid
'use strict';
const fs = require('fs');
const { execFile } = require('child_process');

const TERM_ENV = 'SESSION_MIND_TERM_ID';
const START_TOLERANCE_MS = 60_000; // 容忍 WSL2 VM 與主機的時鐘偏移
const UNKNOWN_RETRY_MS = 15_000;
const TABLE_TTL_MS = 3000;

// 在環境變數加上分頁標記；WSLENV 讓它能跟著使用者手動執行的 wsl.exe 進到 distro
function withTermEnv(env, termId, platform = process.platform) {
  env[TERM_ENV] = String(termId);
  if (platform === 'win32') {
    const parts = String(env.WSLENV || '').split(':').filter(p => p && p.split('/')[0] !== TERM_ENV);
    env.WSLENV = parts.concat(`${TERM_ENV}/u`).join(':');
  }
  return env;
}

function verdictFromEnviron(text, termId) {
  const hit = String(text || '').split('\0').find(l => l.startsWith(`${TERM_ENV}=`));
  return hit && hit.slice(TERM_ENV.length + 1) === termId ? 'mine' : 'foreign';
}

// table：Map<pid, { ppid, startedAt }>（startedAt 為 0 代表未知）
function verdictFromAncestry(pid, term, table) {
  let cur = Number(pid);
  let childStart = Infinity;
  const seen = new Set();
  while (cur > 0 && !seen.has(cur)) {
    seen.add(cur);
    const p = table.get(cur);
    if (!p) return 'unknown';                                      // 中間程序已結束，鏈斷了
    if (p.startedAt && p.startedAt > childStart) return 'unknown'; // 父程序比子程序晚啟動：pid 已被重用
    if (cur === term.pid) return 'mine';
    // 分頁內的程序必定晚於分頁啟動；走到更早的程序就代表來自別處
    if (p.startedAt && p.startedAt < term.startedAt - 1000) return 'foreign';
    if (p.startedAt) childStart = p.startedAt;
    cur = p.ppid;
  }
  return 'unknown';
}

function parseProcessTable(text) {
  const table = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)(?:\s+(\d+))?$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), startedAt: Number(m[3]) || 0 });
  }
  return table;
}

let tableCache = { at: 0, table: null };
let tableInFlight = null;
function readProcessTable() {
  if (tableCache.table && Date.now() - tableCache.at < TABLE_TTL_MS) return Promise.resolve(tableCache.table);
  if (tableInFlight) return tableInFlight;
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,$(if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}) }"]]
    : ['ps', ['-A', '-o', 'pid=,ppid=']];
  tableInFlight = new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000, maxBuffer: 4 << 20 }, (err, stdout) => {
      const table = err ? new Map() : parseProcessTable(stdout);
      if (table.size) tableCache = { at: Date.now(), table };
      tableInFlight = null;
      resolve(table);
    });
  });
  return tableInFlight;
}

async function probe(term, entry) {
  if (entry.wslDistro || process.platform === 'linux') {
    const file = entry.wslDistro ? `\\\\wsl.localhost\\${entry.wslDistro}\\proc\\${entry.pid}\\environ` : `/proc/${entry.pid}/environ`;
    try { return verdictFromEnviron(await fs.promises.readFile(file, 'utf8'), term.id); }
    catch (e) { return e.code === 'ENOENT' ? 'dead' : 'unknown'; }
  }
  return verdictFromAncestry(entry.pid, term, await readProcessTable());
}

// entries：~/.claude/sessions/<pid>.json 的內容（WSL 來源需帶 wslDistro）
// 回傳 mine（在此分頁執行，最近啟動者在前）與 foreign（確定在別處執行的 session id）；無法判定者兩邊都不列
async function classify(term, entries, { probeFn = probe, now = Date.now() } = {}) {
  const cache = term._ownerCache || (term._ownerCache = new Map());
  const mine = [];
  const foreign = new Set();
  await Promise.all(entries.map(async (e) => {
    let verdict = 'foreign';
    if (Number(e.startedAt || 0) >= term.startedAt - START_TOLERANCE_MS) {
      const key = `${e.wslDistro || ''}:${e.pid}:${e.startedAt}`;
      const hit = cache.get(key);
      if (hit && (hit.verdict !== 'unknown' || now - hit.at < UNKNOWN_RETRY_MS)) verdict = hit.verdict;
      else {
        verdict = await probeFn(term, e);
        if (verdict !== 'dead') cache.set(key, { verdict, at: now });
      }
    }
    if (verdict === 'mine') mine.push(e);
    else if (verdict === 'foreign') foreign.add(e.sessionId);
  }));
  mine.sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
  for (const e of mine) foreign.delete(e.sessionId);
  return { mine, foreign };
}

module.exports = { TERM_ENV, withTermEnv, verdictFromEnviron, verdictFromAncestry, parseProcessTable, readProcessTable, classify };
