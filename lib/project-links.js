// 專案關聯資料夾（AI 偵測＋依 repo 記憶）：為每個專案找出「技能」「知識卡（專案筆記）」「ADR」各自對應的資料夾。
// 流程：Node 先唯讀掃描 repo 目錄樹（只列含 .md / SKILL.md 的資料夾）與 Vault 的 Projects/、ProjectMaps/ 子資料夾，
// 把這份「候選清單」交給無頭 Claude（Haiku，不開任何工具）挑選；AI 只能從候選清單中選，回傳後再逐一驗證存在。
// 結果以 repo 根目錄為鍵存在 ~/.session-mind/project-links.json，同一個 repo 之後開 session 不再重跑（可手動重新偵測）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const adr = require('./adr');
const summaries = require('./summaries');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'project-links.json');

const LIMITS = {
  maxDepth: 4,          // repo 目錄掃描深度
  maxDirs: 1500,        // 最多走訪的資料夾數（避免巨大 monorepo 掃太久）
  maxCandidates: 160,   // 交給 AI 的 repo 候選資料夾上限
  maxVaultCandidates: 60,
  maxPick: 6,           // 每一類最多記住幾個資料夾
  maxNotes: 200,        // 「專案筆記」清單上限
  noteDepth: 2,
  maxNoteBytes: 1024 * 1024,
  timeoutMs: 120000,
};

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor', '__pycache__', '.venv', 'venv',
  '.next', '.nuxt', '.cache', 'coverage', '.terraform', '.idea', '.vscode', '.pytest_cache', '.mypy_cache',
  '.gradle', 'bin', 'obj', '.turbo', '.parcel-cache', 'playwright-report', 'test-results', '.archify',
]);

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['skillsDirs', 'cardDirs', 'adrDir', 'reason'],
  properties: {
    skillsDirs: { type: 'array', items: { type: 'string' }, description: '放技能（每個子資料夾含 SKILL.md）的上層資料夾代號' },
    cardDirs: { type: 'array', items: { type: 'string' }, description: '此專案的知識筆記／概念說明文件資料夾代號' },
    adrDir: { type: 'string', description: '架構決策紀錄（ADR）資料夾代號，沒有則空字串' },
    reason: { type: 'string', description: '一句話繁體中文說明判斷依據' },
  },
};

let db = { version: 1, items: {} };
const inFlight = new Map();   // repoKey -> Promise
const lastError = new Map();  // repoKey -> message
let customRunner = null;      // 單元測試注入

function load() {
  db = { version: 1, items: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
      db = { version: 1, items: raw.items };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      try { fs.copyFileSync(FILE, FILE + '.broken-' + Date.now()); } catch { /* ignore */ }
    }
  }
}
load();

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, FILE);
}

const keyOf = (repoRoot) => config.normalizeRepoKey(repoRoot);

function get(repoRoot) {
  const k = keyOf(repoRoot);
  return k ? (db.items[k] || null) : null;
}

function remove(repoRoot) {
  const k = keyOf(repoRoot);
  if (k && db.items[k]) { delete db.items[k]; save(); }
}

function statusOf(repoRoot) {
  const k = keyOf(repoRoot);
  if (!k) return 'none';
  if (inFlight.has(k)) return 'running';
  if (db.items[k]) return 'done';
  if (lastError.has(k)) return 'error';
  return 'none';
}

// 家目錄、磁碟根目錄不是「專案」：不偵測（避免開在家目錄的 session 掃描整個家目錄）
function isSupportedRoot(repoRoot) {
  if (!repoRoot) return false;
  const r = path.resolve(repoRoot);
  if (path.dirname(r) === r) return false;
  return keyOf(r) !== keyOf(os.homedir());
}

const ADR_DIR_RE = /(^|[/_-])(adrs?|decisions?|architect(ure)?_decisions?)([/_-]|$)/i;
const ADR_HEAD_RE = /^(\*\*status:?\*\*|status\s*:|>\s*\*\*tl;dr|##\s+(decision|context|consequences|status)\b)/im;
async function looksLikeAdr(file) {
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(1536);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return ADR_HEAD_RE.test(buf.toString('utf8', 0, bytesRead));
    } finally { await fh.close(); }
  } catch { return false; }
}

async function isDir(p) {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

// 掃描 repo：回傳含 .md 的資料夾摘要（相對路徑、.md 數、ADR 樣式檔數、技能子資料夾數）
async function scanRepo(repoRoot) {
  const stats = new Map(); // rel -> { md, adrLike, skills, sample: [] }
  const ensure = (rel) => {
    let s = stats.get(rel);
    if (!s) { s = { md: 0, adrLike: 0, subAdr: 0, skills: 0, sniffed: 0, sample: [] }; stats.set(rel, s); }
    return s;
  };
  const queue = [{ abs: repoRoot, rel: '', depth: 0 }];
  let visited = 0;
  while (queue.length && visited < LIMITS.maxDirs) {
    const { abs, rel, depth } = queue.shift();
    visited++;
    let ents;
    try { ents = await fs.promises.readdir(abs, { withFileTypes: true }); } catch { continue; }
    for (const d of ents) {
      if (d.isFile()) {
        if (d.name === 'SKILL.md' && rel) {
          ensure(rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '').skills++;
        } else if (/\.md$/i.test(d.name)) {
          const s = ensure(rel);
          s.md++;
          if (/^\d{4}[-_ ]/.test(d.name) || /(^|[^a-z])adr([^a-z]|$)/i.test(d.name) || ADR_DIR_RE.test(rel)) {
            s.adrLike++;
          } else if (s.sniffed < 3) {
            // 檔名看不出來時，抽樣讀前 1.5KB 找 ADR 特徵（Status、TL;DR、## Decision／Context…）
            s.sniffed++;
            if (await looksLikeAdr(path.join(abs, d.name))) s.adrLike++;
          }
          if (s.sample.length < 3 && !/^readme\.md$/i.test(d.name)) s.sample.push(d.name);
        }
      } else if (d.isDirectory() && depth < LIMITS.maxDepth) {
        if (SKIP_DIRS.has(d.name) || (d.name.startsWith('.') && d.name !== '.claude')) continue;
        const childRel = rel ? `${rel}/${d.name}` : d.name;
        queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
      }
    }
  }
  // ADR 常依狀態分子資料夾（confirmed/、observing/）：把上層也列為候選，讓 AI 能選上層
  for (const [rel, s] of [...stats]) {
    if (!s.adrLike || !rel.includes('/')) continue;
    ensure(rel.slice(0, rel.lastIndexOf('/'))).subAdr += s.adrLike;
  }
  const out = [];
  for (const [rel, s] of stats) {
    if (!rel) continue; // repo 根目錄本身（README 等）不當成候選
    if (!s.md && !s.skills && !s.subAdr) continue;
    out.push({ rel, ...s });
  }
  // 技能與 ADR 樣式優先，其次是 .md 多的資料夾
  out.sort((a, b) => (b.skills - a.skills) || ((b.adrLike + b.subAdr) - (a.adrLike + a.subAdr)) || (b.md - a.md) || a.rel.localeCompare(b.rel));
  return out.slice(0, LIMITS.maxCandidates);
}

// Vault 的 Projects/<x>、ProjectMaps/<x>（只列出含 .md 的子資料夾）
async function scanVault(vaultDir) {
  if (!vaultDir) return [];
  const out = [];
  for (const top of ['Projects', 'ProjectMaps']) {
    let ents;
    try { ents = await fs.promises.readdir(path.join(vaultDir, top), { withFileTypes: true }); } catch { continue; }
    for (const d of ents) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      let md = 0;
      try {
        const files = await fs.promises.readdir(path.join(vaultDir, top, d.name), { withFileTypes: true });
        md = files.filter(f => f.isFile() && /\.md$/i.test(f.name)).length;
      } catch { /* ignore */ }
      if (md) out.push({ rel: `${top}/${d.name}`, md });
      if (out.length >= LIMITS.maxVaultCandidates) return out;
    }
  }
  return out;
}

function buildPrompt({ repoName, repoCands, vaultCands }) {
  const lines = [
    `你要替專案「${repoName}」找出三類資料所在的資料夾。只能從下方候選清單中挑選，並原樣回傳代號（R:... 或 V:...）。`,
    '1. skillsDirs：放 Claude Code 技能的上層資料夾（標有 skills=N 者，例如 .claude/skills）。',
    '2. cardDirs：與這個專案相關的知識筆記、概念說明、規格翻譯、設計說明文件資料夾。',
    '   優先挑 Vault 中名稱與專案相符的資料夾（V:...）；repo 內只挑真正的說明文件夾（如 docs/concepts、docs/guide），',
    '   不要挑 ADR 資料夾、CHANGELOG、範本、測試資料或程式原始碼附帶的零散 README。',
    '3. adrDir：架構決策紀錄（ADR）資料夾（檔名常為 0001-xxx.md，或資料夾名含 adr、decision）。若 ADR 分散在 confirmed/observing 等狀態子資料夾，選標有「子資料夾adr」的上層。沒有就回傳空字串。',
    '每一類最多 6 個；沒有合適的就回傳空陣列。reason 用一句繁體中文說明。',
    '',
    '--- repo 內候選（R:相對路徑  md=.md 檔數  adr=ADR 樣式檔數  skills=含 SKILL.md 的子資料夾數  例=檔名範例） ---',
  ];
  for (const c of repoCands) {
    const tags = [`md=${c.md}`];
    if (c.adrLike) tags.push(`adr=${c.adrLike}`);
    if (c.subAdr) tags.push(`子資料夾adr=${c.subAdr}`);
    if (c.skills) tags.push(`skills=${c.skills}`);
    if (c.sample.length) tags.push(`例=${c.sample.join(', ')}`);
    lines.push(`R:${c.rel}  ${tags.join('  ')}`);
  }
  if (!repoCands.length) lines.push('（無）');
  lines.push('', '--- Obsidian Vault 候選（V:相對路徑  md=.md 檔數） ---');
  for (const c of vaultCands) lines.push(`V:${c.rel}  md=${c.md}`);
  if (!vaultCands.length) lines.push('（無）');
  lines.push('', '只輸出 JSON 物件：{"skillsDirs":[],"cardDirs":[],"adrDir":"","reason":""}');
  return lines.join('\n');
}

function parseOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('CLI 未回傳任何內容');
  const tp = summaries.tryParseJsonObject;
  const fits = (o) => !!o && typeof o === 'object' && (Array.isArray(o.skillsDirs) || Array.isArray(o.cardDirs) || typeof o.adrDir === 'string');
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
  throw Object.assign(new Error('AI 未回傳可解析的資料夾判斷'), { code: 502 });
}

function runCli({ prompt, wslDistro }) {
  if (typeof customRunner === 'function') return Promise.resolve(customRunner({ prompt, wslDistro }));
  if (process.env.SESSION_MIND_SUMMARY_MOCK === '1') {
    return Promise.resolve({ data: { skillsDirs: [], cardDirs: [], adrDir: '', reason: '（模擬模式：未呼叫 AI）' } });
  }
  return summaries.spawnStructuredCli({
    source: 'claude',
    prompt,
    wslDistro: wslDistro || '',
    schema: SCHEMA,
    parse: parseOutput,
    label: '專案資料夾偵測',
    timeoutMs: LIMITS.timeoutMs,
  });
}

// 把 AI 回傳的代號對回候選清單（只接受清單內的代號），轉成絕對路徑
function resolvePicks(raw, { repoRoot, vaultDir, repoSet, vaultSet }) {
  const toAbs = (code) => {
    const s = String(code || '').trim().replace(/^["'`]|["'`]$/g, '');
    const m = s.match(/^([RV]):(.+)$/);
    if (!m) return '';
    const rel = m[2].trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (m[1] === 'R' && repoSet.has(rel)) return path.join(repoRoot, ...rel.split('/'));
    if (m[1] === 'V' && vaultDir && vaultSet.has(rel)) return path.join(vaultDir, ...rel.split('/'));
    return '';
  };
  const many = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map(toAbs).filter(Boolean))].slice(0, LIMITS.maxPick);
  return {
    skillsDirs: many(raw.skillsDirs),
    cardDirs: many(raw.cardDirs),
    adrDir: toAbs(raw.adrDir),
    reason: String(raw.reason || '').trim().slice(0, 300),
  };
}

// 偵測（同一 repo 已有紀錄且非 force 時直接回傳紀錄，不呼叫 AI）
async function detect(cwd, { wslDistro = '', force = false } = {}) {
  const repoRoot = await adr.findRepoRootAsync(cwd, { wslDistro });
  if (!repoRoot) throw Object.assign(new Error('無法判斷專案根目錄'), { code: 400 });
  if (!isSupportedRoot(repoRoot)) throw Object.assign(new Error('家目錄或磁碟根目錄不做專案資料夾偵測'), { code: 400 });
  if (!(await isDir(repoRoot))) throw Object.assign(new Error(`找不到專案目錄：${repoRoot}`), { code: 400 });
  const k = keyOf(repoRoot);
  if (!force && db.items[k]) return { ...db.items[k], cached: true };
  if (inFlight.has(k)) return inFlight.get(k);

  const p = (async () => {
    const vaultDir = config.getObsidianVault();
    const [repoCands, vaultCands] = await Promise.all([scanRepo(repoRoot), scanVault(vaultDir)]);
    const nativeSkills = path.join(repoRoot, '.claude', 'skills');
    const hasNative = repoCands.some(c => c.rel === '.claude/skills' && c.skills > 0);

    let picks = { skillsDirs: [], cardDirs: [], adrDir: '', reason: '' };
    let by = 'scan';
    if (repoCands.length || vaultCands.length) {
      const res = await runCli({
        prompt: buildPrompt({ repoName: path.basename(repoRoot), repoCands, vaultCands }),
        wslDistro,
      });
      const raw = (res && res.data) || res || {};
      picks = resolvePicks(raw, {
        repoRoot,
        vaultDir,
        repoSet: new Set(repoCands.map(c => c.rel)),
        vaultSet: new Set(vaultCands.map(c => c.rel)),
      });
      by = 'ai';
    } else {
      picks.reason = '專案內沒有任何 Markdown 文件，也沒有對應的 Vault 專案資料夾';
    }
    // Claude Code 原生的專案技能目錄一律納入（不依賴 AI 判斷）
    if (hasNative && !picks.skillsDirs.some(d => keyOf(d) === keyOf(nativeSkills))) picks.skillsDirs.unshift(nativeSkills);

    const entry = {
      repoRoot,
      repoName: path.basename(repoRoot),
      skillsDirs: picks.skillsDirs,
      cardDirs: picks.cardDirs,
      adrDir: picks.adrDir,
      reason: picks.reason,
      by,
      at: new Date().toISOString(),
    };
    db.items[k] = entry;
    lastError.delete(k);
    save();
    return { ...entry, cached: false };
  })();
  inFlight.set(k, p);
  try {
    return await p;
  } catch (err) {
    lastError.set(k, String((err && err.message) || err).slice(0, 240));
    throw err;
  } finally {
    inFlight.delete(k);
  }
}

// 依 cwd 讀取已記住的紀錄（不觸發偵測）
async function lookup(cwd, { wslDistro = '' } = {}) {
  const repoRoot = await adr.findRepoRootAsync(cwd, { wslDistro });
  if (!repoRoot) return { repoRoot: '', status: 'none', entry: null, error: '' };
  if (!isSupportedRoot(repoRoot)) return { repoRoot, status: 'unsupported', entry: null, error: '' };
  const k = keyOf(repoRoot);
  return { repoRoot, status: statusOf(repoRoot), entry: db.items[k] || null, error: lastError.get(k) || '' };
}

// ---- 專案筆記（cardDirs 內的 .md） ----
function firstTitle(text, fallback) {
  const m = String(text || '').match(/^#\s+(.+?)\s*$/m);
  return (m ? m[1] : fallback).trim();
}
function firstLine(text) {
  const src = String(text || '').replace(/^---\n[\s\S]*?\n---\n?/, '');
  for (const line of src.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('---') || t.startsWith('<!--') || t.startsWith('```')) continue;
    return t.replace(/^>\s*(\[![^\]]+\]\s*)?/, '').slice(0, 200);
  }
  return '';
}

async function listNotes(entry) {
  const notes = [];
  if (!entry || !Array.isArray(entry.cardDirs)) return notes;
  for (let di = 0; di < entry.cardDirs.length; di++) {
    const base = entry.cardDirs[di];
    const label = path.basename(base);
    const walk = async (abs, rel, depth) => {
      let ents;
      try { ents = await fs.promises.readdir(abs, { withFileTypes: true }); } catch { return; }
      for (const d of ents) {
        if (notes.length >= LIMITS.maxNotes) return;
        if (d.name.startsWith('.')) continue;
        const childAbs = path.join(abs, d.name);
        const childRel = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (depth < LIMITS.noteDepth && !SKIP_DIRS.has(d.name)) await walk(childAbs, childRel, depth + 1);
        } else if (d.isFile() && /\.md$/i.test(d.name)) {
          let st;
          try { st = await fs.promises.stat(childAbs); } catch { continue; }
          if (st.size > LIMITS.maxNoteBytes) continue;
          let head = '';
          try {
            const fh = await fs.promises.open(childAbs, 'r');
            try {
              const buf = Buffer.alloc(Math.min(st.size, 4096));
              await fh.read(buf, 0, buf.length, 0);
              head = buf.toString('utf8');
            } finally { await fh.close(); }
          } catch { /* ignore */ }
          notes.push({
            id: `${di}:${childRel}`,
            dir: label,
            relPath: childRel,
            title: firstTitle(head, d.name.replace(/\.md$/i, '')),
            oneLiner: firstLine(head),
            filePath: childAbs,
            mtimeMs: st.mtimeMs,
          });
        }
      }
    };
    await walk(base, '', 0);
  }
  notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return notes;
}

function getNote(entry, id) {
  const m = String(id || '').match(/^(\d+):(.+)$/);
  if (!entry || !m) throw Object.assign(new Error('無效的筆記代號'), { code: 400 });
  const base = (entry.cardDirs || [])[Number(m[1])];
  if (!base) throw Object.assign(new Error('找不到筆記資料夾'), { code: 404 });
  const abs = path.resolve(base, ...m[2].split('/'));
  const rel = path.relative(path.resolve(base), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !/\.md$/i.test(abs)) {
    throw Object.assign(new Error('路徑不在專案筆記資料夾內'), { code: 403 });
  }
  let st;
  try { st = fs.statSync(abs); } catch { throw Object.assign(new Error('找不到筆記'), { code: 404 }); }
  if (!st.isFile() || st.size > LIMITS.maxNoteBytes) throw Object.assign(new Error('筆記檔過大或不是檔案'), { code: 413 });
  const body = fs.readFileSync(abs, 'utf8');
  return {
    id,
    title: firstTitle(body, path.basename(abs, path.extname(abs))),
    dir: path.basename(base),
    relPath: m[2],
    filePath: abs,
    body,
    mtimeMs: st.mtimeMs,
  };
}

function setRunner(fn) { customRunner = fn; }

module.exports = {
  detect,
  lookup,
  get,
  remove,
  statusOf,
  listNotes,
  getNote,
  scanRepo,
  scanVault,
  buildPrompt,
  isSupportedRoot,
  resolvePicks,
  setRunner,
  _reload: load,
  FILE,
};
