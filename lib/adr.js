// 專案 ADR（Architecture Decision Record）唯讀掛載與解析：
// 絕不複製或雙邊同步，直接依對話 cwd 往上找 repo root 並唯讀掃描 ADR 目錄。
// 優先支援 metis-platform 的 docs/03_architect_decision/{confirmed,observing}/ 架構，
// 並相容一般 docs/adr、docs/adrs、adr 與使用者 per-repo 自訂路徑覆寫。
'use strict';
const fs = require('fs');
const path = require('path');
const wsl = require('./wsl');
const fsAsync = require('./fs-async');

const MAX_ADR_BYTES = 2 * 1024 * 1024;
const AUTO_CANDIDATES = [
  path.join('docs', '03_architect_decision'),
  path.join('docs', 'adr'),
  path.join('docs', 'adrs'),
  'adr',
];

// 將 WSL Linux 路徑（/home/... 或 /mnt/c/...）轉成 Windows Node fs 可直接存取的路徑
function toFsPath(inputPath, wslDistro = '') {
  const s = String(inputPath || '').trim();
  if (!s) return '';
  if (process.platform === 'win32' && s.startsWith('/')) {
    const mnt = wsl.wslToWinPath(s);
    if (mnt) return mnt;
    if (wslDistro) {
      const rest = s.replace(/^\/+/, '').replace(/\//g, '\\');
      return rest ? `\\\\wsl.localhost\\${wslDistro}\\${rest}` : `\\\\wsl.localhost\\${wslDistro}`;
    }
  }
  return path.resolve(s);
}

function isInside(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 從 cwd 往上找 .git，取得 repo root；找不到就回傳轉換後的 cwd 本身
function findRepoRoot(cwd, { wslDistro = '' } = {}) {
  if (!cwd) return '';
  const start = toFsPath(cwd, wslDistro);
  if (!start) return '';
  let cur = start;
  for (let i = 0; i < 10; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch { /* ignore */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return start;
}

function resolveAdrDir(cwd, overrideDir = '', { wslDistro = '' } = {}) {
  const repoRoot = findRepoRoot(cwd, { wslDistro });
  if (!repoRoot) return { repoRoot: '', adrDir: '', source: '' };
  if (overrideDir) {
    const rawOv = String(overrideDir).trim();
    const abs = (rawOv.startsWith('/') || path.isAbsolute(rawOv))
      ? toFsPath(rawOv, wslDistro)
      : path.resolve(repoRoot, rawOv);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        return { repoRoot, adrDir: abs, source: 'override' };
      }
    } catch { /* ignore */ }
    return { repoRoot, adrDir: '', source: 'override-missing', configuredDir: abs };
  }
  for (const rel of AUTO_CANDIDATES) {
    const abs = path.join(repoRoot, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        return { repoRoot, adrDir: abs, source: 'auto' };
      }
    } catch { /* ignore */ }
  }
  return { repoRoot, adrDir: '', source: 'none' };
}

// 擷取 metis-platform 的 > **TL;DR:** ... 或其他開頭 blockquote 摘要
function extractTldr(body) {
  const lines = String(body || '').split(/\r?\n/);
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const line = lines[i];
    if (/^>\s*(?:\*\*TL;DR:?\*\*|TL;DR:)/i.test(line)) {
      const parts = [line.replace(/^>\s*(?:\*\*TL;DR:?\*\*|TL;DR:)\s*/i, '').trim()];
      for (let j = i + 1; j < lines.length; j++) {
        const m = lines[j].match(/^>\s?(.*)$/);
        if (!m) break;
        const txt = m[1].trim();
        if (txt) parts.push(txt);
      }
      return parts.filter(Boolean).join(' ').slice(0, 500);
    }
  }
  // 降級：取第一段非標題文字
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('---') || t.startsWith('<!--')) continue;
    return t.replace(/^>\s*/, '').slice(0, 260);
  }
  return '';
}

function extractSections(body) {
  const lines = String(body || '').split(/\r?\n/);
  const sections = [];
  let cur = null;
  for (const line of lines) {
    const hm = line.match(/^##\s+(.+?)\s*$/);
    if (hm) {
      if (cur) sections.push({ heading: cur.heading, content: cur.lines.join('\n').trim() });
      cur = { heading: hm[1].trim(), lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) sections.push({ heading: cur.heading, content: cur.lines.join('\n').trim() });
  return sections;
}

function inferStatus(relPath, raw) {
  const firstSeg = String(relPath || '').replace(/\\/g, '/').split('/')[0].toLowerCase();
  if (firstSeg === 'confirmed' || firstSeg === 'accepted') return 'confirmed';
  if (firstSeg === 'observing') return 'observing';
  if (firstSeg === 'proposed' || firstSeg === 'draft') return 'proposed';
  if (firstSeg === 'deprecated' || firstSeg === 'superseded' || firstSeg === 'rejected') return 'deprecated';
  const head = String(raw || '').slice(0, 600);
  const m = head.match(/(?:^|\n)(?:\*\*Status:?\*\*|status\s*:)\s*([A-Za-z_-]+)/i);
  if (m) {
    const v = m[1].toLowerCase();
    if (v === 'accepted' || v === 'confirmed') return 'confirmed';
    if (v === 'observing') return 'observing';
    if (v === 'proposed' || v === 'draft') return 'proposed';
    if (v === 'deprecated' || v === 'superseded') return 'deprecated';
  }
  return 'general';
}

function stripFrontmatter(raw) {
  const s = String(raw || '').replace(/^\uFEFF/, '');
  const m = s.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return m ? s.slice(m[0].length) : s;
}

function buildCompactAdr(adr) {
  const lines = [`【架構決策 ADR：${adr.title}（${adr.status}）】`, `檔案：${adr.repoRelPath || adr.filePath}`];
  if (adr.tldr) lines.push(`TL;DR：${adr.tldr}`);
  let len = lines.join('\n').length;
  for (const sec of (adr.sections || [])) {
    if (len > 3200) break;
    const chunk = `\n## ${sec.heading}\n${sec.content}`;
    lines.push(chunk);
    len += chunk.length;
  }
  const out = lines.join('\n').trim();
  return out.length > 3800 ? out.slice(0, 3800) + `\n…（完整決策見 ${adr.repoRelPath || adr.filePath}）` : out;
}

// ---- 非同步版（HTTP 請求路徑用；WSL UNC 路徑的同步 fs 可能卡住事件迴圈數秒）----
const LIST_CONCURRENCY = 8;
const adrParseCache = new Map(); // filePath -> { mtimeMs, size, value }
const adrDirCache = new Map(); // dir -> { mtimeMs, entries }

async function existsAsync(p) {
  try { await fs.promises.access(p); return true; } catch { return false; }
}

async function isDirAsync(p) {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

async function findRepoRootAsync(cwd, { wslDistro = '' } = {}) {
  if (!cwd) return '';
  const start = toFsPath(cwd, wslDistro);
  if (!start) return '';
  let cur = start;
  for (let i = 0; i < 10; i++) {
    if (await existsAsync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return start;
}

async function resolveAdrDirAsync(cwd, overrideDir = '', { wslDistro = '' } = {}) {
  const repoRoot = await findRepoRootAsync(cwd, { wslDistro });
  if (!repoRoot) return { repoRoot: '', adrDir: '', source: '' };
  if (overrideDir) {
    const rawOv = String(overrideDir).trim();
    const abs = (rawOv.startsWith('/') || path.isAbsolute(rawOv))
      ? toFsPath(rawOv, wslDistro)
      : path.resolve(repoRoot, rawOv);
    if (await isDirAsync(abs)) return { repoRoot, adrDir: abs, source: 'override' };
    return { repoRoot, adrDir: '', source: 'override-missing', configuredDir: abs };
  }
  for (const rel of AUTO_CANDIDATES) {
    const abs = path.join(repoRoot, rel);
    if (await isDirAsync(abs)) return { repoRoot, adrDir: abs, source: 'auto' };
  }
  return { repoRoot, adrDir: '', source: 'none' };
}

// 解析單一 ADR 中與路徑無關的欄位（可依 mtime/size 快取）
function parseAdrRaw(raw) {
  const body = stripFrontmatter(raw);
  const h1 = body.match(/^#\s+(.+?)\s*$/m);
  return {
    h1Title: h1 ? h1[1].trim().replace(/`/g, '') : '',
    head: String(raw || '').slice(0, 600),
    tldr: extractTldr(body),
  };
}

// 列出 ADR（非同步 + 限制並行數 + 目錄 mtime／檔案 mtime+size 快取）
async function listAdrs(cwd, { overrideDir = '', wslDistro = '' } = {}) {
  const resolved = await resolveAdrDirAsync(cwd, overrideDir, { wslDistro });
  const repoName = resolved.repoRoot ? path.basename(resolved.repoRoot) : '';
  if (!resolved.adrDir) {
    return {
      ok: false,
      repoRoot: resolved.repoRoot,
      repoName,
      adrDir: '',
      source: resolved.source,
      adrs: [],
    };
  }
  const files = [];
  const walk = async (dir, depth = 0) => {
    if (depth > 2) return;
    const items = await fsAsync.readDirCached(adrDirCache, dir);
    if (!items) return;
    const subdirs = [];
    for (const d of items) {
      if (d.name.startsWith('.')) continue;
      const full = path.join(dir, d.name);
      if (d.isDir) subdirs.push(full);
      else if (d.isFile && /\.md$/i.test(d.name) && d.name.toLowerCase() !== 'readme.md') files.push({ full, name: d.name });
    }
    await fsAsync.mapLimit(subdirs, LIST_CONCURRENCY, sub => walk(sub, depth + 1));
  };
  await walk(resolved.adrDir, 0);
  const parsed = await fsAsync.mapLimit(files, LIST_CONCURRENCY, async (f) => {
    const r = await fsAsync.readParsedCached(adrParseCache, f.full, parseAdrRaw, { maxBytes: MAX_ADR_BYTES });
    if (!r) return null;
    const relPath = path.relative(resolved.adrDir, f.full).replace(/\\/g, '/');
    return {
      relPath,
      repoRelPath: path.relative(resolved.repoRoot, f.full).replace(/\\/g, '/'),
      filePath: f.full,
      fileName: f.name,
      title: r.value.h1Title || f.name.replace(/\.md$/i, ''),
      status: inferStatus(relPath, r.value.head),
      tldr: r.value.tldr,
      mtimeMs: r.st.mtimeMs,
      size: r.st.size,
    };
  });
  const adrs = parsed.filter(Boolean);
  const order = { confirmed: 0, observing: 1, proposed: 2, general: 3, deprecated: 4 };
  adrs.sort((a, b) => ((order[a.status] ?? 9) - (order[b.status] ?? 9)) || a.title.localeCompare(b.title));
  return {
    ok: true,
    repoRoot: resolved.repoRoot,
    repoName,
    adrDir: resolved.adrDir,
    adrRelDir: path.relative(resolved.repoRoot, resolved.adrDir).replace(/\\/g, '/'),
    source: resolved.source,
    adrs,
  };
}

function getAdr(cwd, relPath, { overrideDir = '', wslDistro = '' } = {}) {
  const resolved = resolveAdrDir(cwd, overrideDir, { wslDistro });
  if (!resolved.adrDir) throw Object.assign(new Error('找不到此專案的 ADR 目錄'), { code: 404 });
  const cleanRel = String(relPath || '').trim().replace(/\\/g, '/');
  if (!cleanRel || cleanRel.includes('..')) throw Object.assign(new Error('ADR 路徑不正確'), { code: 400 });
  const full = path.resolve(resolved.adrDir, cleanRel);
  if (!isInside(resolved.adrDir, full)) throw Object.assign(new Error('非法路徑'), { code: 400 });
  let st;
  try { st = fs.statSync(full); } catch { throw Object.assign(new Error(`找不到 ADR：${cleanRel}`), { code: 404 }); }
  if (!st.isFile() || st.size > MAX_ADR_BYTES) throw Object.assign(new Error('無效的 ADR 檔案'), { code: 400 });
  const raw = fs.readFileSync(full, 'utf8');
  const body = stripFrontmatter(raw);
  const h1 = body.match(/^#\s+(.+?)\s*$/m);
  const title = h1 ? h1[1].trim().replace(/`/g, '') : path.basename(full, '.md');
  const status = inferStatus(cleanRel, raw);
  const repoRelPath = path.relative(resolved.repoRoot, full).replace(/\\/g, '/');
  const adr = {
    relPath: cleanRel,
    repoRelPath,
    filePath: full,
    title,
    status,
    tldr: extractTldr(body),
    sections: extractSections(body),
    body,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
  adr.compactText = buildCompactAdr(adr);
  adr.pathText = `請參考並遵守架構決策（ADR）「${adr.title}」：${adr.repoRelPath || adr.filePath}`;
  return adr;
}

module.exports = {
  toFsPath,
  findRepoRoot,
  resolveAdrDir,
  findRepoRootAsync,
  resolveAdrDirAsync,
  listAdrs,
  getAdr,
  extractTldr,
  inferStatus,
  buildCompactAdr,
};
