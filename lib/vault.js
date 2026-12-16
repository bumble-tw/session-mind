// Obsidian Vault 知識卡整合（零同步、單一真相來源）：
// 直接讀寫使用者的 Obsidian Notes vault（Concepts/、Interactive/、ProjectMaps/、Maps/），
// 並遵循 vault 內的 CLAUDE.md 與 Templates/Concept.md 規範。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const fsAsync = require('./fs-async');

const CUSTOM_DATA_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DATA_DIR = CUSTOM_DATA_DIR ? path.resolve(CUSTOM_DATA_DIR) : path.join(os.homedir(), '.session-mind');
const BACKUP_DIR = path.join(DATA_DIR, 'concept-backups');

const MAX_MD_BYTES = 2 * 1024 * 1024;
const MAX_HTML_BYTES = 8 * 1024 * 1024;

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isInside(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sanitizeCardFilename(name) {
  return String(name || '')
    .trim()
    .replace(/\.md$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function normalizeFolder(folder) {
  return String(folder || '').trim().toLowerCase() === 'inbox' ? 'inbox' : 'concepts';
}

function folderDirName(folder) {
  return normalizeFolder(folder) === 'inbox' ? 'Inbox' : 'Concepts';
}

function parseCardRef(name, folder = '') {
  let rawName = String(name || '').trim().replace(/\\/g, '/');
  let explicitFolder = String(folder || '').trim().toLowerCase();
  if (/^inbox\//i.test(rawName)) {
    explicitFolder = 'inbox';
    rawName = rawName.replace(/^inbox\//i, '');
  } else if (/^concepts\//i.test(rawName)) {
    explicitFolder = 'concepts';
    rawName = rawName.replace(/^concepts\//i, '');
  }
  return { clean: sanitizeCardFilename(rawName), explicitFolder };
}

function normalizeAliases(raw, excludeTitle = '') {
  const list = Array.isArray(raw) ? raw : (raw ? [String(raw)] : []);
  const ex = String(excludeTitle || '').trim().toLowerCase();
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (ex && key === ex) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

// 解析 YAML frontmatter（支援簡易陣列 [a, b]、多行陣列、引號字串）
function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { fm: {}, body: text, rawFm: '' };
  const rawFm = m[1];
  const body = text.slice(m[0].length);
  const fm = {};
  const lines = rawFm.split(/\r?\n/);
  let currentKey = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const itemMatch = line.match(/^\s+-\s+(.*)$/);
    if (itemMatch && currentKey) {
      if (!Array.isArray(fm[currentKey])) fm[currentKey] = [];
      fm[currentKey].push(stripQuotes(itemMatch[1].trim()));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    currentKey = key;
    if (!val) {
      fm[key] = '';
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      fm[key] = inner
        ? splitInlineArray(inner).map(s => stripQuotes(s.trim())).filter(Boolean)
        : [];
    } else {
      fm[key] = stripQuotes(val);
    }
  }
  return { fm, body, rawFm };
}

function stripQuotes(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"');
  }
  return s;
}

function splitInlineArray(str) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote && str[i - 1] !== '\\') quote = '';
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// 擷取 > [!abstract] 一句話定位
function extractOneLiner(body) {
  const lines = String(body || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^>\s*\[!abstract\]/i.test(lines[i])) {
      const parts = [];
      for (let j = i + 1; j < lines.length; j++) {
        const lm = lines[j].match(/^>\s?(.*)$/);
        if (!lm) break;
        const txt = lm[1].trim();
        if (txt) parts.push(txt);
      }
      if (parts.length) return parts.join(' ').slice(0, 400);
    }
  }
  // 降級：取第一段非標題文字
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('<!--') || t.startsWith('---')) continue;
    return t.replace(/^>\s*/, '').slice(0, 240);
  }
  return '';
}

// 切出所有 ## 段落（供前端「單一段落貼入終端機」與精簡脈絡過濾使用）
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

function extractInteractiveName(fm, body) {
  const raw = fm && fm.interactive ? String(fm.interactive) : '';
  const m = raw.match(/\[\[([^\]|]+?\.html)(?:\|[^\]]*)?\]\]/i) || raw.match(/([^/\\]+\.html)$/i);
  if (m) return m[1].trim();
  const bm = String(body || '').match(/\[\[([^\]|]+?\.html)(?:\|[^\]]*)?\]\]/i);
  return bm ? bm[1].trim() : '';
}

function extractInteractiveLinks(fm, body) {
  const seen = new Set();
  const list = [];
  const add = (n) => {
    const clean = String(n || '').trim();
    if (clean && /\.html$/i.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
    }
  };
  const primary = extractInteractiveName(fm, body);
  if (primary) add(primary);
  const re = /\[\[([^\]|]+?\.html)(?:\|[^\]]*)?\]\]/gi;
  let m;
  while ((m = re.exec(String(body || ''))) !== null) add(m[1]);
  return list;
}

function buildObsidianUri(vaultDir, relPath) {
  const vaultName = path.basename(path.resolve(vaultDir));
  const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/\.md$/i, '');
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(cleanRel)}`;
}

// 精簡脈絡模式：濾掉 frontmatter、白話類比、待釐清、自測，只保留對 AI 最有價值的核心知識
const SKIP_SECTION_RE = /^(?:我的白話類比|待釐清|自測|相關的人)/;
function buildCompactContext(card) {
  const lines = [`【知識卡：${card.title}】`];
  if (card.oneLiner) lines.push(`一句話定位：${card.oneLiner}`);
  for (const sec of (card.sections || [])) {
    if (SKIP_SECTION_RE.test(sec.heading)) continue;
    if (!sec.content) continue;
    // 濾掉 HTML 註解
    const cleaned = sec.content.replace(/<!--[\s\S]*?-->/g, '').trim();
    if (!cleaned) continue;
    lines.push(`\n## ${sec.heading}\n${cleaned}`);
  }
  const full = lines.join('\n').trim();
  return full.length > 4000 ? full.slice(0, 4000) + '\n…（其餘見原知識卡：' + card.filePath + '）' : full;
}

function buildPasteText(card, mode = 'compact') {
  if (mode === 'path') {
    return `請參考知識卡「${card.title}」：${card.filePath}`;
  }
  return buildCompactContext(card);
}

// ---- 知識卡清單（含快取）----
// 解析結果以「檔案路徑 + mtime/size」快取、目錄項目以「目錄 mtime」快取；切換群組時不必重讀全部 .md。
// 同一行程內的寫入（writeConceptCard / renameConcept / setStatus / markReviewed）會主動清快取。
const LIST_CONCURRENCY = 8;
const conceptParseCache = new Map(); // filePath -> { mtimeMs, size, value }
const vaultDirCache = new Map(); // dir -> { mtimeMs, entries }

function invalidateListCache() {
  conceptParseCache.clear();
  vaultDirCache.clear();
}

// 單張卡片「與查詢無關」的欄位（可快取）；projectScore 與互動頁是否存在於組裝時再算
function parseConceptRaw(raw, fileName) {
  const { fm, body } = parseFrontmatter(raw);
  const name = fileName.replace(/\.md$/i, '');
  const h1 = body.match(/^#\s+(.+?)\s*$/m);
  const title = h1 ? h1[1].trim() : name;
  const status = ['seedling', 'growing', 'evergreen'].includes(String(fm.status || '').toLowerCase())
    ? String(fm.status).toLowerCase()
    : 'seedling';
  const tags = Array.isArray(fm.tags) ? fm.tags : (fm.tags ? [String(fm.tags)] : []);
  const aliases = normalizeAliases(fm.aliases || fm.alias, title);
  const related = Array.isArray(fm.related) ? fm.related : [];
  return {
    name,
    title,
    status,
    tags,
    aliases,
    related,
    oneLiner: extractOneLiner(body),
    interactiveLinks: extractInteractiveLinks(fm, body),
    source: String(fm.source || ''),
    created: String(fm.created || ''),
    lastReview: String(fm.last_review || ''),
  };
}

function buildCardFromParsed(p, { vaultDir, folder, fileName, filePath, mtimeMs, interactiveExists, hintLower, hintTokens }) {
  const interactiveList = p.interactiveLinks.filter(interactiveExists);
  const hay = `${p.name} ${p.title} ${p.aliases.join(' ')} ${p.tags.join(' ')} ${p.oneLiner} ${p.source}`.toLowerCase();
  let projectScore = 0;
  if (hintLower && hay.includes(hintLower)) projectScore += 3;
  for (const tok of hintTokens) {
    if (hay.includes(tok)) projectScore += 1;
  }
  const relPath = `${folderDirName(folder)}/${fileName}`;
  return {
    name: p.name,
    cardId: folder === 'inbox' ? `Inbox/${p.name}` : p.name,
    folder,
    title: p.title,
    aliases: p.aliases.slice(),
    status: p.status,
    tags: p.tags.slice(),
    related: p.related.slice(),
    oneLiner: p.oneLiner,
    source: p.source,
    created: p.created,
    lastReview: p.lastReview,
    interactive: interactiveList[0] || '',
    interactiveList,
    filePath,
    relPath,
    obsidianUri: buildObsidianUri(vaultDir, relPath),
    mtimeMs,
    projectScore,
  };
}

function hintParts(projectHint) {
  const hintLower = String(projectHint || '').toLowerCase();
  const hintTokens = hintLower.split(/[-_\s/\\]+/).filter(t => t.length >= 3);
  return { hintLower, hintTokens };
}

function sortCards(cards) {
  cards.sort((a, b) => (b.projectScore - a.projectScore) || (b.mtimeMs - a.mtimeMs) || a.title.localeCompare(b.title));
  return cards;
}

// 掃描 Vault/Concepts/*.md 與 Vault/Inbox/*.md（清單不含全文，保持輕量）
// 非同步版（fs.promises + 限制並行數 + 快取），供 HTTP 請求路徑使用
async function listConcepts(vaultDir, { projectHint = '' } = {}) {
  if (!vaultDir) return { ok: false, vaultDir: '', cards: [], error: '尚未設定 Obsidian Vault 路徑' };
  const conceptsDir = path.join(vaultDir, 'Concepts');
  const inboxDir = path.join(vaultDir, 'Inbox');
  const interactiveDir = path.join(vaultDir, 'Interactive');
  const [conceptsEntries, inboxEntries, interactiveEntries] = await Promise.all([
    fsAsync.readDirCached(vaultDirCache, conceptsDir),
    fsAsync.readDirCached(vaultDirCache, inboxDir),
    fsAsync.readDirCached(vaultDirCache, interactiveDir),
  ]);
  if (!conceptsEntries && !inboxEntries) {
    return { ok: false, vaultDir, cards: [], error: `找不到 Concepts 資料夾：${conceptsDir}` };
  }
  // 互動頁存在與否改用一次目錄清單判斷（取代每個連結一次 existsSync）；Windows 檔名不分大小寫
  const fold = process.platform === 'win32' ? (s => s.toLowerCase()) : (s => s);
  const interactiveNames = new Set((interactiveEntries || []).filter(e => e.isFile).map(e => fold(e.name)));
  const { hintLower, hintTokens } = hintParts(projectHint);

  const jobs = [];
  for (const [dirPath, entries, folder] of [[conceptsDir, conceptsEntries, 'concepts'], [inboxDir, inboxEntries, 'inbox']]) {
    for (const e of (entries || [])) {
      if (e.isFile && /\.md$/i.test(e.name)) jobs.push({ dirPath, folder, fileName: e.name });
    }
  }
  const parsed = await fsAsync.mapLimit(jobs, LIST_CONCURRENCY, async (job) => {
    const filePath = path.join(job.dirPath, job.fileName);
    const r = await fsAsync.readParsedCached(conceptParseCache, filePath, raw => parseConceptRaw(raw, job.fileName), { maxBytes: MAX_MD_BYTES });
    return r ? { ...job, filePath, p: r.value, mtimeMs: r.st.mtimeMs } : null;
  });
  // 含路徑分隔符的互動頁連結（少見）才逐一非同步 stat
  const nested = new Map();
  for (const it of parsed) {
    if (!it) continue;
    for (const f of it.p.interactiveLinks) {
      if (/[\\/]/.test(f) && !nested.has(f)) {
        nested.set(f, await fs.promises.stat(path.join(interactiveDir, f)).then(s => s.isFile(), () => false));
      }
    }
  }
  const interactiveExists = f => (/[\\/]/.test(f) ? !!nested.get(f) : interactiveNames.has(fold(f)));

  const cards = [];
  for (const it of parsed) {
    if (!it) continue;
    cards.push(buildCardFromParsed(it.p, {
      vaultDir, folder: it.folder, fileName: it.fileName, filePath: it.filePath, mtimeMs: it.mtimeMs,
      interactiveExists, hintLower, hintTokens,
    }));
  }
  return { ok: true, vaultDir, cards: sortCards(cards) };
}

// 同步版：僅供使用者明確觸發的動作（lookupTerms）使用，不在切換群組的熱路徑上；共用解析快取
function listConceptsSync(vaultDir, { projectHint = '' } = {}) {
  if (!vaultDir) return { ok: false, vaultDir: '', cards: [], error: '尚未設定 Obsidian Vault 路徑' };
  const conceptsDir = path.join(vaultDir, 'Concepts');
  const inboxDir = path.join(vaultDir, 'Inbox');
  const interactiveDir = path.join(vaultDir, 'Interactive');
  let conceptsEntries = null;
  let inboxEntries = null;
  try { conceptsEntries = fs.readdirSync(conceptsDir, { withFileTypes: true }); } catch { conceptsEntries = null; }
  try { inboxEntries = fs.readdirSync(inboxDir, { withFileTypes: true }); } catch { inboxEntries = null; }
  if (!conceptsEntries && !inboxEntries) {
    return { ok: false, vaultDir, cards: [], error: `找不到 Concepts 資料夾：${conceptsDir}` };
  }
  const { hintLower, hintTokens } = hintParts(projectHint);
  const interactiveExists = f => { try { return fs.existsSync(path.join(interactiveDir, f)); } catch { return false; } };
  const cards = [];
  for (const [dirPath, entries, folder] of [[conceptsDir, conceptsEntries, 'concepts'], [inboxDir, inboxEntries, 'inbox']]) {
    for (const d of (entries || [])) {
      if (!d.isFile() || !/\.md$/i.test(d.name)) continue;
      const filePath = path.join(dirPath, d.name);
      let st;
      try { st = fs.statSync(filePath); } catch { continue; }
      if (st.size > MAX_MD_BYTES) continue;
      let p;
      const hit = conceptParseCache.get(filePath);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        p = hit.value;
      } else {
        let raw;
        try { raw = fs.readFileSync(filePath, 'utf8'); } catch { continue; }
        p = parseConceptRaw(raw, d.name);
        conceptParseCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: p });
      }
      cards.push(buildCardFromParsed(p, {
        vaultDir, folder, fileName: d.name, filePath, mtimeMs: st.mtimeMs, interactiveExists, hintLower, hintTokens,
      }));
    }
  }
  return { ok: true, vaultDir, cards: sortCards(cards) };
}

function getConcept(vaultDir, name, { folder = '' } = {}) {
  if (!vaultDir) throw Object.assign(new Error('尚未設定 Obsidian Vault 路徑'), { code: 400 });
  const { clean, explicitFolder } = parseCardRef(name, folder);
  if (!clean) throw Object.assign(new Error('知識卡名稱不正確'), { code: 400 });

  const candidates = explicitFolder
    ? [normalizeFolder(explicitFolder)]
    : ['concepts', 'inbox'];

  let resolvedFolder = '';
  let filePath = '';
  let st = null;
  for (const cand of candidates) {
    const dir = path.join(vaultDir, folderDirName(cand));
    const fp = path.join(dir, `${clean}.md`);
    if (!isInside(dir, fp)) throw Object.assign(new Error('非法路徑'), { code: 400 });
    try {
      const s = fs.statSync(fp);
      resolvedFolder = cand;
      filePath = fp;
      st = s;
      break;
    } catch { /* try next */ }
  }
  if (!st) throw Object.assign(new Error(`找不到知識卡：${clean}`), { code: 404 });
  if (!st.isFile() || st.size > MAX_MD_BYTES) throw Object.assign(new Error('無效的知識卡檔案'), { code: 400 });
  const raw = fs.readFileSync(filePath, 'utf8');
  const { fm, body } = parseFrontmatter(raw);
  const h1 = body.match(/^#\s+(.+?)\s*$/m);
  const title = h1 ? h1[1].trim() : clean;
  const interactiveDir = path.join(vaultDir, 'Interactive');
  const interactiveList = extractInteractiveLinks(fm, body).filter(f => {
    try { return fs.existsSync(path.join(interactiveDir, f)); } catch { return false; }
  });
  const dirName = folderDirName(resolvedFolder);
  const relPath = `${dirName}/${clean}.md`;
  const card = {
    name: clean,
    cardId: resolvedFolder === 'inbox' ? `Inbox/${clean}` : clean,
    folder: resolvedFolder,
    title,
    aliases: normalizeAliases(fm.aliases || fm.alias, title),
    status: String(fm.status || 'seedling').toLowerCase(),
    tags: Array.isArray(fm.tags) ? fm.tags : (fm.tags ? [String(fm.tags)] : []),
    related: Array.isArray(fm.related) ? fm.related : [],
    source: String(fm.source || ''),
    created: String(fm.created || ''),
    lastReview: String(fm.last_review || ''),
    oneLiner: extractOneLiner(body),
    interactive: interactiveList[0] || '',
    interactiveList,
    sections: extractSections(body),
    body,
    raw,
    filePath,
    relPath,
    obsidianUri: buildObsidianUri(vaultDir, relPath),
    mtimeMs: st.mtimeMs,
  };
  card.compactText = buildCompactContext(card);
  card.pathText = buildPasteText(card, 'path');
  return card;
}

// 重新命名知識卡（於原資料夾 Inbox/ 或 Concepts/ 內改檔名並同步更新 # H1 標題）
function renameConcept(vaultDir, name, newName, { folder = '' } = {}) {
  const card = getConcept(vaultDir, name, { folder });
  const rawNew = String(newName || '').trim();
  const cleanNew = sanitizeCardFilename(rawNew);
  if (!cleanNew) throw Object.assign(new Error('新名稱不可為空'), { code: 400 });
  const dirName = folderDirName(card.folder);
  const dir = path.join(vaultDir, dirName);
  const newFilePath = path.join(dir, `${cleanNew}.md`);
  if (!isInside(dir, newFilePath)) throw Object.assign(new Error('非法路徑'), { code: 400 });

  const sameFile = path.resolve(card.filePath).toLowerCase() === path.resolve(newFilePath).toLowerCase();
  if (!sameFile && fs.existsSync(newFilePath)) {
    throw Object.assign(new Error(`目標名稱「${cleanNew}」已存在`), { code: 409 });
  }

  // 更新 frontmatter（若原輸入含檔名禁用字元如 ?，保留進 aliases）與 H1 標題
  const { fm, body } = parseFrontmatter(card.raw);
  const needAlias = rawNew && rawNew !== cleanNew ? [rawNew] : [];
  let fmBlock = '';
  const fmMatch = card.raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (fmMatch) {
    let fmText = fmMatch[2];
    if (needAlias.length) {
      const merged = normalizeAliases([...normalizeAliases(fm.aliases || fm.alias, cleanNew), ...needAlias], cleanNew);
      if (merged.length) {
        fmText = /^aliases\s*:.*(?:\r?\n\s+-\s+.*)*$/m.test(fmText)
          ? fmText.replace(/^aliases\s*:.*(?:\r?\n\s+-\s+.*)*$/m, `aliases: ${formatYamlArray(merged)}`)
          : `${fmText}\naliases: ${formatYamlArray(merged)}`;
      }
    }
    fmBlock = fmMatch[1] + fmText + fmMatch[3];
  }

  let nextBody = body;
  if (/^#\s+.+$/m.test(nextBody)) {
    nextBody = nextBody.replace(/^#\s+.+$/m, `# ${cleanNew}`);
  }
  const updatedRaw = fmBlock ? (fmBlock + nextBody) : nextBody;

  const tmp = newFilePath + '.tmp';
  fs.writeFileSync(tmp, updatedRaw, 'utf8');
  fs.renameSync(tmp, newFilePath);
  invalidateListCache();
  if (!sameFile) {
    try { fs.unlinkSync(card.filePath); } catch { /* ignore */ }
  }
  const relPath = `${dirName}/${cleanNew}.md`;
  return {
    ok: true,
    oldName: card.name,
    name: cleanNew,
    cardId: card.folder === 'inbox' ? `Inbox/${cleanNew}` : cleanNew,
    title: cleanNew,
    folder: card.folder,
    filePath: newFilePath,
    relPath,
    obsidianUri: buildObsidianUri(vaultDir, relPath),
  };
}

// 切換知識卡狀態（seedling / growing / evergreen）：只更新 frontmatter 的 status
function setStatus(vaultDir, name, status, { folder = '' } = {}) {
  const cleanStatus = String(status || '').trim().toLowerCase();
  if (!['seedling', 'growing', 'evergreen'].includes(cleanStatus)) {
    throw Object.assign(new Error('狀態必須為 seedling、growing 或 evergreen'), { code: 400 });
  }
  const card = getConcept(vaultDir, name, { folder });
  let updated;
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(card.raw)) {
    const m = card.raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
    let fmText = m[2];
    if (/^status\s*:/m.test(fmText)) {
      fmText = fmText.replace(/^status\s*:.*$/m, `status: ${cleanStatus}`);
    } else {
      fmText = `${fmText}\nstatus: ${cleanStatus}`;
    }
    updated = m[1] + fmText + m[3] + card.raw.slice(m[0].length);
  } else {
    updated = `---\ntype: concept\nstatus: ${cleanStatus}\n---\n${card.raw}`;
  }
  const tmp = card.filePath + '.tmp';
  fs.writeFileSync(tmp, updated, 'utf8');
  fs.renameSync(tmp, card.filePath);
  invalidateListCache();
  return { ok: true, name: card.name, folder: card.folder, status: cleanStatus };
}

// 標記已複習：只更新 frontmatter 的 last_review 為今天（不改動其他內容）
function markReviewed(vaultDir, name, { folder = '' } = {}) {
  const card = getConcept(vaultDir, name, { folder });
  const today = todayStr();
  let updated;
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(card.raw)) {
    const m = card.raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
    let fmText = m[2];
    if (/^last_review\s*:/m.test(fmText)) {
      fmText = fmText.replace(/^last_review\s*:.*$/m, `last_review: ${today}`);
    } else {
      fmText = `${fmText}\nlast_review: ${today}`;
    }
    updated = m[1] + fmText + m[3] + card.raw.slice(m[0].length);
  } else {
    updated = `---\ntype: concept\nstatus: seedling\nlast_review: ${today}\n---\n${card.raw}`;
  }
  const tmp = card.filePath + '.tmp';
  fs.writeFileSync(tmp, updated, 'utf8');
  fs.renameSync(tmp, card.filePath);
  invalidateListCache();
  return { ok: true, name: card.name, folder: card.folder, lastReview: today };
}

// 列出 ProjectMaps/<repo>/ 底下的互動地圖 HTML（非同步；每層目錄以 mtime 快取項目清單）
async function listProjectMaps(vaultDir, repoName = '') {
  if (!vaultDir) return [];
  const root = path.join(vaultDir, 'ProjectMaps');
  const results = [];
  const walk = async (dir, depth = 0) => {
    if (depth > 3) return;
    const items = await fsAsync.readDirCached(vaultDirCache, dir);
    if (!items) return;
    const subdirs = [];
    for (const d of items) {
      const full = path.join(dir, d.name);
      if (d.isDir) subdirs.push(full);
      else if (d.isFile && /\.html$/i.test(d.name)) {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        const topRepo = rel.split('/')[0] || '';
        results.push({
          name: d.name.replace(/\.html$/i, ''),
          repo: topRepo,
          relPath: rel,
          filePath: full,
          matchesRepo: !!(repoName && topRepo.toLowerCase() === String(repoName).toLowerCase()),
        });
      }
    }
    await fsAsync.mapLimit(subdirs, LIST_CONCURRENCY, sub => walk(sub, depth + 1));
  };
  await walk(root);
  results.sort((a, b) => (Number(b.matchesRepo) - Number(a.matchesRepo)) || a.relPath.localeCompare(b.relPath));
  return results;
}

function resolveInteractiveHtml(vaultDir, fileName) {
  if (!vaultDir) throw Object.assign(new Error('尚未設定 Obsidian Vault 路徑'), { code: 400 });
  const base = path.join(vaultDir, 'Interactive');
  const clean = path.basename(String(fileName || '').trim());
  if (!clean || !/\.html$/i.test(clean)) throw Object.assign(new Error('無效的互動頁檔名'), { code: 400 });
  const full = path.join(base, clean);
  if (!isInside(base, full)) throw Object.assign(new Error('非法路徑'), { code: 400 });
  let st;
  try { st = fs.statSync(full); } catch { throw Object.assign(new Error('找不到互動頁檔案'), { code: 404 }); }
  if (!st.isFile() || st.size > MAX_HTML_BYTES) throw Object.assign(new Error('檔案過大或無效'), { code: 400 });
  return { filePath: full, html: fs.readFileSync(full, 'utf8'), mtimeMs: st.mtimeMs };
}

function resolveProjectMapHtml(vaultDir, relPath) {
  if (!vaultDir) throw Object.assign(new Error('尚未設定 Obsidian Vault 路徑'), { code: 400 });
  const base = path.join(vaultDir, 'ProjectMaps');
  const clean = String(relPath || '').trim().replace(/\\/g, '/');
  if (!clean || clean.includes('..') || !/\.html$/i.test(clean)) throw Object.assign(new Error('無效的專案地圖路徑'), { code: 400 });
  const full = path.resolve(base, clean);
  if (!isInside(base, full)) throw Object.assign(new Error('非法路徑'), { code: 400 });
  let st;
  try { st = fs.statSync(full); } catch { throw Object.assign(new Error('找不到專案地圖檔案'), { code: 404 }); }
  if (!st.isFile() || st.size > MAX_HTML_BYTES) throw Object.assign(new Error('檔案過大或無效'), { code: 400 });
  return { filePath: full, html: fs.readFileSync(full, 'utf8'), mtimeMs: st.mtimeMs };
}

// 查詢 Maps/術語表.md 與 Concepts/*.md，供「多名詞探索」在開分支前先檢索已有知識
function lookupTerms(vaultDir, terms) {
  const list = (Array.isArray(terms) ? terms : []).map(t => String(t || '').trim()).filter(Boolean);
  if (!list.length) return [];
  const concepts = vaultDir ? listConceptsSync(vaultDir).cards : [];
  let glossaryLines = [];
  if (vaultDir) {
    try {
      const gPath = path.join(vaultDir, 'Maps', '術語表.md');
      glossaryLines = fs.readFileSync(gPath, 'utf8').split(/\r?\n/);
    } catch { /* 沒有術語表 */ }
  }
  return list.map(term => {
    const tl = term.toLowerCase();
    // 優先精準命中標題或別名，其次包含關係
    let conceptCard = concepts.find(c =>
      c.name.toLowerCase() === tl ||
      c.title.toLowerCase() === tl ||
      (c.aliases || []).some(a => a.toLowerCase() === tl)
    ) || null;
    if (!conceptCard) {
      conceptCard = concepts.find(c =>
        c.name.toLowerCase().includes(tl) ||
        c.title.toLowerCase().includes(tl) ||
        (c.aliases || []).some(a => a.toLowerCase().includes(tl)) ||
        (c.tags || []).some(tag => tag.toLowerCase() === tl)
      ) || null;
    }
    let glossaryEntry = null;
    for (const line of glossaryLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || /^\|[\s:-]+\|$/.test(trimmed)) continue;
      // 表格列：| 名詞 | 說明 | ...
      if (trimmed.startsWith('|')) {
        const cols = trimmed.split('|').map(c => c.trim()).filter(Boolean);
        if (cols.length >= 2) {
          const firstClean = cols[0].replace(/[*`]/g, '').toLowerCase();
          if (firstClean === tl || firstClean.includes(tl)) {
            glossaryEntry = { term: cols[0].replace(/[*`]/g, ''), definition: cols.slice(1).join(' · ') };
            break;
          }
        }
      } else if (/^[-*]\s+\*\*/.test(trimmed)) {
        const bm = trimmed.match(/^[-*]\s+\*\*([^*]+)\*\*\s*[:：—-]\s*(.+)$/);
        if (bm && bm[1].toLowerCase().includes(tl)) {
          glossaryEntry = { term: bm[1].trim(), definition: bm[2].trim() };
          break;
        }
      }
    }
    return {
      term,
      hit: !!(conceptCard || glossaryEntry),
      conceptCard: conceptCard ? {
        name: conceptCard.name,
        title: conceptCard.title,
        status: conceptCard.status,
        oneLiner: conceptCard.oneLiner,
        interactive: conceptCard.interactive,
        obsidianUri: conceptCard.obsidianUri,
      } : null,
      glossaryEntry,
    };
  });
}

// 寫入一筆到 Maps/術語表.md
function appendGlossary(vaultDir, { term, definition }) {
  if (!vaultDir) throw Object.assign(new Error('尚未設定 Obsidian Vault 路徑'), { code: 400 });
  const t = String(term || '').trim();
  const def = String(definition || '').trim().replace(/\r?\n+/g, ' ');
  if (!t || !def) throw Object.assign(new Error('請填寫名詞與一行解釋'), { code: 400 });
  const mapsDir = path.join(vaultDir, 'Maps');
  fs.mkdirSync(mapsDir, { recursive: true });
  const filePath = path.join(mapsDir, '術語表.md');
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { raw = '# 術語表\n\n| 術語 | 說明 |\n|---|---|\n'; }
  const escapedT = t.replace(/\|/g, '\\|');
  const escapedDef = def.replace(/\|/g, '\\|');
  const row = `| ${escapedT} | ${escapedDef} |`;
  const sep = raw.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(filePath, raw + sep + row + '\n', 'utf8');
  return { ok: true, filePath, row };
}

// 寫入待查（Maps/待查.md）或待問（Maps/待問問題.md）
function appendTodoOrQuestion(vaultDir, { kind = 'lookup', text, context = '' }) {
  if (!vaultDir) throw Object.assign(new Error('尚未設定 Obsidian Vault 路徑'), { code: 400 });
  const t = String(text || '').trim().replace(/\r?\n+/g, ' ');
  const ctx = String(context || '').trim().replace(/\r?\n+/g, ' ');
  if (!t) throw Object.assign(new Error('請填寫內容'), { code: 400 });
  const mapsDir = path.join(vaultDir, 'Maps');
  fs.mkdirSync(mapsDir, { recursive: true });
  const isQ = kind === 'question';
  const filePath = path.join(mapsDir, isQ ? '待問問題.md' : '待查.md');
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { raw = isQ ? '# 待問問題\n\n' : '# 待查\n\n'; }
  const line = isQ
    ? `- [ ] ${t}${ctx ? ` — ${ctx}` : ''}（${todayStr()}）`
    : `- [ ] #待查 ${t}${ctx ? ` — ${ctx}` : ''}`;
  const sep = raw.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(filePath, raw + sep + line + '\n', 'utf8');
  return { ok: true, filePath, line };
}

// 建構 Concept 知識卡起草 Prompt（遵守 vault/CLAUDE.md 與 Templates/Concept.md）
async function buildConceptDraftPrompt({ vaultDir, branchText, customDirection = '', existingCard = null }) {
  const existingNames = vaultDir
    ? (await listConcepts(vaultDir)).cards.map(c => c.name).slice(0, 80)
    : [];
  const isUpgrade = !!existingCard;
  const rules = [
    '使用繁體中文，內容精簡清晰，專為剛接觸專案的工程師快速回憶而寫。',
    '嚴禁編造不確定的公司內部原因；不確定的地方放進 nextSteps 並標上 #待查。',
    '「我的白話類比」絕對不代寫（留空給使用者自己填）。',
    'related 陣列請從「既有知識卡清單」挑選至少 2 個最相關的名稱（寫成 [[名稱]] 格式）。',
    '回傳純 JSON，不要包在 markdown 說明文字外。',
  ];
  const schemaHint = isUpgrade
    ? `{
  "title": "維持既有卡片名稱",
  "oneLiner": "精煉後的一句話定位（含在公司怎麼用）",
  "whyItExists": "第二階段：為什麼會出現（痛點與邊界：什麼時候不該用）",
  "companyScenarios": "第二階段：在公司的 2~3 個場景與常見地雷",
  "extraSelfTest": [{ "q": "自測問題", "a": "簡短答案" }],
  "related": ["[[既有卡1]]", "[[既有卡2]]"],
  "tags": ["tag1", "tag2"]
}`
    : `{
  "title": "簡短清楚的概念名稱（適合當檔名，不含特殊符號）",
  "oneLiner": "一句話定位：這是什麼、在專案裡什麼時候會用到它",
  "howItWorks": "運作方式與上下游（精簡一屏內看完，可用簡短條列或小表格，不畫 mermaid）",
  "nextSteps": ["待釐清問題或動手練習（可標 #待查）"],
  "selfTestQ": "自測 1 題（檢驗是否真懂）",
  "selfTestA": "簡短解答",
  "related": ["[[既有卡1]]", "[[既有卡2]]"],
  "tags": ["tag1", "tag2"]
}`;
  const parts = [
    isUpgrade
      ? `你是 Obsidian 知識卡整理助手。請將既有 Concept 卡「${existingCard.title}」結合下方新的對話支線，起草第二階段（升 growing）的深度補充內容。`
      : '你是 Obsidian 知識卡整理助手。請閱讀以下對話支線，依循「第一階段 seedling」規範起草一張精簡的 Concept 知識卡。',
    '\n規則：\n' + rules.map(r => `- ${r}`).join('\n'),
    existingNames.length ? `\n既有知識卡清單（供 related 挑選 [[連結]]）：\n${existingNames.join('、')}` : '',
    existingCard ? `\n既有卡片摘要：\n一句話定位：${existingCard.oneLiner}\n` : '',
    customDirection ? `\n使用者指定整理方向：${customDirection}` : '',
    `\n輸出 JSON 格式：\n${schemaHint}`,
    `\n--- 對話支線內容 ---\n${String(branchText || '').slice(0, 24000)}`,
  ];
  return parts.filter(Boolean).join('\n');
}

function parseConceptDraftOutput(stdout, tryParseJson) {
  const parsed = tryParseJson(stdout);
  if (!parsed || typeof parsed !== 'object') {
    throw Object.assign(new Error('無法解析 AI 起草的知識卡 JSON'), { code: 502 });
  }
  const obj = parsed.structured_output || (typeof parsed.result === 'string' ? tryParseJson(parsed.result) : null) || parsed;
  if (!obj || typeof obj !== 'object' || !obj.title) {
    throw Object.assign(new Error('AI 起草結果缺少 title 欄位'), { code: 502 });
  }
  return obj;
}

function formatYamlArray(arr) {
  const list = (Array.isArray(arr) ? arr : []).map(s => String(s || '').trim()).filter(Boolean);
  if (!list.length) return '[]';
  return '[' + list.map(s => (/[[\]:,#{}&*!|>'"%@`?\s]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s)).join(', ') + ']';
}

function renderSeedlingMarkdown(draft, { source = '', interactiveFile = '' } = {}) {
  const today = todayStr();
  const title = sanitizeCardFilename(draft.title);
  const aliases = normalizeAliases(draft.aliases, title);
  const related = (Array.isArray(draft.related) ? draft.related : [])
    .map(r => {
      const s = String(r || '').trim();
      if (!s) return '';
      return s.startsWith('[[') ? s : `[[${s.replace(/^\[+|\]+$/g, '')}]]`;
    })
    .filter(Boolean);
  const tags = (Array.isArray(draft.tags) ? draft.tags : []).map(t => String(t || '').trim().replace(/^#/, '')).filter(Boolean);
  const nextSteps = (Array.isArray(draft.nextSteps) ? draft.nextSteps : []).map(s => String(s || '').trim()).filter(Boolean);
  const interactiveFm = interactiveFile ? `"[[${interactiveFile}]]"` : '';
  const lines = [
    '---',
    'type: concept',
    'status: seedling',
    ...(aliases.length ? [`aliases: ${formatYamlArray(aliases)}`] : []),
    `source: ${source ? `"${String(source).replace(/"/g, '\\"')}"` : ''}`,
    `related: ${formatYamlArray(related)}`,
    `interactive: ${interactiveFm}`,
    `created: ${today}`,
    `last_review: ${today}`,
    `tags: ${formatYamlArray(tags)}`,
    '---',
    `# ${title}`,
    '',
    '> [!abstract] 一句話定位',
    `> ${String(draft.oneLiner || '').replace(/\r?\n/g, '\n> ').trim()}`,
    '',
    '## 運作方式與上下游',
    String(draft.howItWorks || '').trim(),
    interactiveFile ? `\n互動頁：[[${interactiveFile}]]（打開後按 Scripts: ON）` : '',
    '',
    '## 我的白話類比',
    '<!-- 留給自己寫：用已知的技術或生活經驗類比。Claude 不代寫 -->',
    '- ',
    '',
    '## 待釐清 / 下一步 ❓',
    ...(nextSteps.length ? nextSteps.map(s => `- [ ] ${s.replace(/^- \[.\]\s*/, '')}`) : ['- [ ] ']),
    '',
    '## 自測',
    `> [!question]- Q1：${String(draft.selfTestQ || '').trim()}`,
    `> A：${String(draft.selfTestA || '').replace(/\r?\n/g, '\n> ').trim()}`,
    '',
  ];
  return lines.join('\n');
}

function renderInboxMarkdown(draft, { source = '', rawText = '' } = {}) {
  const today = todayStr();
  const rawTitle = String((draft && draft.title) || '').trim();
  const title = sanitizeCardFilename(rawTitle);
  const aliases = normalizeAliases([rawTitle, ...(Array.isArray(draft && draft.aliases) ? draft.aliases : [])], title);
  const tags = (Array.isArray(draft && draft.tags) ? draft.tags : []).map(t => String(t || '').trim().replace(/^#/, '')).filter(Boolean);
  const cleanRaw = String(rawText || '').trim();
  const lines = [
    '---',
    'type: concept',
    'status: seedling',
    ...(aliases.length ? [`aliases: ${formatYamlArray(aliases)}`] : []),
    `source: ${source ? `"${String(source).replace(/"/g, '\\"')}"` : ''}`,
    `created: ${today}`,
    `last_review: ${today}`,
    `tags: ${formatYamlArray(tags)}`,
    '---',
    `# ${title}`,
    '',
    ...(cleanRaw ? ['## 原始對話紀錄', '', cleanRaw, ''] : ['## 筆記內容', '', '']),
  ];
  return lines.join('\n');
}

// 寫入新 Concept 卡（Inbox/ 或 Concepts/），或將既有卡升階為 growing（附備份）
function writeConceptCard(vaultDir, draft, { updateExisting = false, folder = 'concepts', source = '', archifySourcePath = '' } = {}) {
  if (!vaultDir) throw Object.assign(new Error('尚未設定 Obsidian Vault 路徑'), { code: 400 });
  const title = sanitizeCardFilename(draft && draft.title);
  if (!title) throw Object.assign(new Error('知識卡名稱不可為空'), { code: 400 });
  const targetFolder = updateExisting ? normalizeFolder(folder) : normalizeFolder(folder);
  const dirName = folderDirName(targetFolder);
  const targetDir = path.join(vaultDir, dirName);
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, `${title}.md`);
  if (!isInside(targetDir, filePath)) throw Object.assign(new Error('非法路徑'), { code: 400 });

  let interactiveFile = '';
  if (archifySourcePath) {
    let st;
    try { st = fs.statSync(archifySourcePath); } catch { st = null; }
    if (st && st.isFile() && /\.html?$/i.test(archifySourcePath) && st.size <= MAX_HTML_BYTES) {
      const interactiveDir = path.join(vaultDir, 'Interactive');
      fs.mkdirSync(interactiveDir, { recursive: true });
      interactiveFile = `${title}.html`;
      const destHtml = path.join(interactiveDir, interactiveFile);
      if (isInside(interactiveDir, destHtml)) {
        fs.copyFileSync(archifySourcePath, destHtml);
      } else {
        interactiveFile = '';
      }
    }
  }

  const relPath = `${dirName}/${title}.md`;
  if (!updateExisting) {
    if (fs.existsSync(filePath)) {
      throw Object.assign(new Error(`${dirName}/ 中已存在「${title}」，請改名或改用「擴充既有卡」`), { code: 409 });
    }
    const md = draft.markdown
      ? String(draft.markdown)
      : renderSeedlingMarkdown(draft, { source, interactiveFile });
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, md, 'utf8');
    fs.renameSync(tmp, filePath);
    invalidateListCache();
    return {
      ok: true,
      name: title,
      cardId: targetFolder === 'inbox' ? `Inbox/${title}` : title,
      folder: targetFolder,
      filePath,
      relPath,
      interactiveFile,
      obsidianUri: buildObsidianUri(vaultDir, relPath),
    };
  }

  // 更新既有卡（先備份，升 status 為 growing 並附加第二階段段落）
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error(`找不到既有知識卡「${title}」`), { code: 404 });
  }
  const existingRaw = fs.readFileSync(filePath, 'utf8');
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(BACKUP_DIR, `${title}-${stamp}.md`), existingRaw, 'utf8');

  let updated = existingRaw;
  const today = todayStr();
  const incomingAliases = normalizeAliases(draft && draft.aliases, title);
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(updated)) {
    const m = updated.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
    let fmText = m[2];
    const parsedFm = parseFrontmatter(updated).fm;
    const mergedAliases = normalizeAliases([...normalizeAliases(parsedFm.aliases || parsedFm.alias, title), ...incomingAliases], title);
    fmText = /^status\s*:/m.test(fmText)
      ? fmText.replace(/^status\s*:.*$/m, 'status: growing')
      : `${fmText}\nstatus: growing`;
    fmText = /^last_review\s*:/m.test(fmText)
      ? fmText.replace(/^last_review\s*:.*$/m, `last_review: ${today}`)
      : `${fmText}\nlast_review: ${today}`;
    if (incomingAliases.length && mergedAliases.length) {
      fmText = /^aliases\s*:.*(?:\r?\n\s+-\s+.*)*$/m.test(fmText)
        ? fmText.replace(/^aliases\s*:.*(?:\r?\n\s+-\s+.*)*$/m, `aliases: ${formatYamlArray(mergedAliases)}`)
        : `${fmText}\naliases: ${formatYamlArray(mergedAliases)}`;
    }
    if (interactiveFile) {
      fmText = /^interactive\s*:/m.test(fmText)
        ? fmText.replace(/^interactive\s*:.*$/m, `interactive: "[[${interactiveFile}]]"`)
        : `${fmText}\ninteractive: "[[${interactiveFile}]]"`;
    }
    updated = m[1] + fmText + m[3] + updated.slice(m[0].length);
  }

  const stage2Parts = [`\n---\n\n## 第二階段補充（${today}）`];
  if (draft.whyItExists) stage2Parts.push(`\n### 為什麼會出現與邊界\n${String(draft.whyItExists).trim()}`);
  if (draft.companyScenarios) stage2Parts.push(`\n### 在公司的場景與常見地雷\n${String(draft.companyScenarios).trim()}`);
  if (interactiveFile) stage2Parts.push(`\n互動頁：[[${interactiveFile}]]（打開後按 Scripts: ON）`);
  if (Array.isArray(draft.extraSelfTest) && draft.extraSelfTest.length) {
    stage2Parts.push('\n### 延伸自測');
    draft.extraSelfTest.forEach((item, idx) => {
      if (!item || !item.q) return;
      stage2Parts.push(`> [!question]- Q+${idx + 1}：${String(item.q).trim()}\n> A：${String(item.a || '').replace(/\r?\n/g, '\n> ').trim()}`);
    });
  }
  const finalMd = draft.markdown ? String(draft.markdown) : (updated.trimEnd() + '\n' + stage2Parts.join('\n') + '\n');
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, finalMd, 'utf8');
  fs.renameSync(tmp, filePath);
  invalidateListCache();
  return {
    ok: true,
    name: title,
    cardId: targetFolder === 'inbox' ? `Inbox/${title}` : title,
    folder: targetFolder,
    filePath,
    relPath,
    interactiveFile,
    obsidianUri: buildObsidianUri(vaultDir, relPath),
  };
}

module.exports = {
  parseFrontmatter,
  extractOneLiner,
  extractSections,
  buildCompactContext,
  buildPasteText,
  buildObsidianUri,
  listConcepts,
  listConceptsSync,
  invalidateListCache,
  getConcept,
  renameConcept,
  setStatus,
  markReviewed,
  listProjectMaps,
  resolveInteractiveHtml,
  resolveProjectMapHtml,
  lookupTerms,
  appendGlossary,
  appendTodoOrQuestion,
  buildConceptDraftPrompt,
  parseConceptDraftOutput,
  renderSeedlingMarkdown,
  renderInboxMarkdown,
  writeConceptCard,
  sanitizeCardFilename,
  normalizeAliases,
};
