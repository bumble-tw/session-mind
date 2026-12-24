// Git Diff 支線節點偵測與即時 diff 計算模組。
// 當對話回合提到 git diff、執行 git diff 指令、或 AI 輸出 ```smind-diff 區塊時，
// 自動萃取 AI 指定的檔案路徑與 ref/範圍，掛載為畫布上的 `kind: 'diff'` 支線節點。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const wsl = require('./wsl');
const archify = require('./archify');

const MAX_DIFF_BYTES = 2 * 1024 * 1024;      // 單次 git diff 輸出上限（2 MB）
const MAX_UNTRACKED_BYTES = 256 * 1024;      // 未追蹤單檔預覽上限（256 KB）
const MAX_DIFF_FILES = 40;                   // 單一節點最多顯示的檔案路徑數
const MAX_CANDIDATE_CACHE = 512;
const MAX_RESULT_CACHE = 64;
const RESULT_CACHE_TTL_MS = 3000;
const REPO_ROOT_CACHE_TTL_MS = 5 * 60 * 1000;
const REPO_ROOT_FAIL_TTL_MS = 15000;
const SUMMARY_TTL_MS = 15000;                // 畫布卡片摘要多久後在背景重算一次
const MAX_SUMMARY_CACHE = 1024;
const MAX_BACKGROUND_JOBS = 3;               // 背景同時計算的 diff 數（WSL 每次都要啟動 wsl.exe）
const GIT_TIMEOUT_MS = 8000;

const turnDiffCache = new Map();             // turnSig -> descriptor | null
const diffResultCache = new Map();           // cacheKey -> { at, result }
const repoRootCache = new Map();             // cwdKey -> { at, root }
const repoRootInFlight = new Map();          // cwdKey -> Promise（同一目錄並行查詢共用一次 rev-parse）
const diffInFlight = new Map();              // cacheKey -> Promise（相同查詢共用一次計算）
const summaryCache = new Map();              // cacheKey -> { at, startedAt, summary, immutable }
const summaryJobs = new Map();               // cacheKey -> { node, listeners }（排隊中或計算中）
const summaryQueue = [];                     // 等待背景計算的 cacheKey
let runningSummaryJobs = 0;

// 判斷回合是否有「檢視 / 指出 git diff」意圖
const DIFF_INTENT_RE = /\bgit\s+diff\b|看\s*(?:一下|個)?\s*(?:git\s*)?diff|秀出?\s*(?:git\s*)?diff|顯示\s*(?:git\s*)?diff|指出\s*(?:git\s*)?diff|diff\s*(?:路徑|檔案|清單|節點|內容|差異)|(?:git|檔案|程式碼)\s*(?:的)?\s*diff\b/i;

// 常見程式碼 / 設定檔副檔名（用於從自然語言回覆中辨識路徑，減少誤判）
const KNOWN_FILE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|py|pyw|go|rs|java|kt|kts|scala|c|cc|cpp|cxx|h|hpp|hh|cs|rb|php|swift|m|mm|dart|lua|r|sh|bash|zsh|fish|ps1|bat|cmd|html?|css|scss|sass|less|vue|svelte|astro|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|env|xml|svg|sql|graphql|gql|proto|prisma|md|mdx|markdown|txt|diff|patch|dockerfile|makefile|gradle|tf|tfvars|hcl|nix|ex|exs|erl|clj|cljs|zig|v|nim)$/i;
const KNOWN_BARE_FILES = new Set(['dockerfile', 'makefile', 'gemfile', 'rakefile', 'procfile', 'jenkinsfile', 'vagrantfile', '.gitignore', '.gitattributes', '.env', '.npmrc', '.editorconfig', '.prettierrc', '.eslintrc']);
const PATCH_FILE_RE = /\.(?:diff|patch)$/i;
const WRITE_TOOLS = new Set([
  'write', 'edit', 'multiedit',
  'write_file', 'write_to_file',
  'edit_file', 'replace_file_content', 'multi_replace_file_content',
]);

// 合法 git ref / range 驗證（嚴格防範 flag injection）
const SAFE_REF_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^:@-]{0,120}$/;
const SAFE_RANGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^:@-]{0,120}\.\.\.?[A-Za-z0-9][A-Za-z0-9._/~^:@-]{0,120}$/;

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const v = map.get(key);
  map.delete(key);
  map.set(key, v);
  return v;
}

function lruSet(map, key, val, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) map.delete(map.keys().next().value);
}

function shortHash(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex').slice(0, 12);
}

function sanitizeRefSpec(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === '--staged' || s === '--cached' || s === 'staged' || s === 'cached') return '--staged';
  if (s.startsWith('commit:')) {
    const h = s.slice(7).trim();
    return SAFE_REF_TOKEN_RE.test(h) && !h.startsWith('-') ? `commit:${h}` : '';
  }
  if (s.startsWith('-')) return '';
  if (SAFE_RANGE_RE.test(s) || SAFE_REF_TOKEN_RE.test(s)) return s;
  return '';
}

function formatRefLabel(refSpec) {
  if (!refSpec) return 'HEAD';
  if (refSpec === '--staged') return 'Staged';
  if (refSpec.startsWith('commit:')) return `commit ${refSpec.slice(7)}`;
  return refSpec;
}

function cleanPathToken(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // 去掉開頭清單符號與包覆字元
  s = s.replace(/^[`"'([{<]+/, '').replace(/[`"')\]}>,.;:!?。，；！？]+$/, '').trim();
  if (!s) return '';
  if (/^(?:https?|mailto|data|javascript):/i.test(s)) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname || '');
      if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    } catch { return ''; }
  }
  // 去掉行號後綴例如 lib/parse.js:120 或 lib/parse.js#L10-L20
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  // 去掉 git diff 的 a/ b/ 前綴（只在明確符合時由呼叫端處理，這裡不動一般路徑）
  if (/[\r\n<>|*\x00]/.test(s)) return '';
  // 路徑來自對話文字：拒絕殼層特殊字元，避免經過 shell 時被注入指令
  if (/[;$`()&'"]/.test(s)) return '';
  if (s.startsWith('-')) return '';
  if (s === '.' || s === '..' || s === '/' || s === '\\') return '';
  return s;
}

function looksLikeRepoPath(token, { strict = false } = {}) {
  const s = cleanPathToken(token);
  if (!s || s.length > 260) return false;
  if (/\s{2,}/.test(s)) return false;
  if (s.includes('..') && !/[\\/]/.test(s)) return false; // 像是 git range a..b
  const norm = s.replace(/\\/g, '/');
  const base = norm.split('/').pop().toLowerCase();
  if (!base) return false;
  if (KNOWN_BARE_FILES.has(base)) return true;
  if (KNOWN_FILE_EXT_RE.test(base)) return true;
  if (!strict && norm.includes('/') && !norm.startsWith('http') && /^[A-Za-z0-9._/@-]+$/.test(norm)) {
    // 排除常見非檔案路徑例如 origin/main 或 feature/foo（沒副檔名且只有兩段短英文時在自然語言裡容易跟 branch 混淆）
    const segs = norm.split('/').filter(Boolean);
    if (segs.length >= 2 && /^(?:origin|upstream|refs|heads|tags|remotes)$/i.test(segs[0])) return false;
    return segs.length >= 2 && /\.[A-Za-z0-9]{1,10}$/.test(base);
  }
  return false;
}

function normalizePathForRepo(rawPath, cwd = '', wslDistro = '') {
  let s = cleanPathToken(rawPath);
  if (!s) return '';
  // 若為絕對路徑且位於 cwd 下，轉成相對 POSIX 路徑
  if (cwd) {
    let baseDir = String(cwd).trim();
    if (process.platform === 'win32' && baseDir.startsWith('/')) {
      const mnt = wsl.wslToWinPath(baseDir);
      if (mnt) baseDir = mnt;
      else if (wslDistro) baseDir = `\\\\wsl.localhost\\${wslDistro}\\${baseDir.replace(/^\/+/, '').replace(/\//g, '\\')}`;
    }
    const isAbsWin = /^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s);
    const isAbsPosix = s.startsWith('/');
    if (isAbsWin || isAbsPosix) {
      let hostPath = s;
      if (process.platform === 'win32' && isAbsPosix) {
        const mnt = wsl.wslToWinPath(s);
        if (mnt) hostPath = mnt;
        else if (wslDistro) hostPath = `\\\\wsl.localhost\\${wslDistro}\\${s.replace(/^\/+/, '').replace(/\//g, '\\')}`;
      }
      const normBase = path.normalize(baseDir);
      const normTarget = path.normalize(hostPath);
      const cmpBase = process.platform === 'win32' ? normBase.toLowerCase() : normBase;
      const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
      const prefix = cmpBase.endsWith(path.sep) ? cmpBase : cmpBase + path.sep;
      if (cmpTarget.startsWith(prefix)) {
        const rel = path.relative(normBase, normTarget).replace(/\\/g, '/');
        if (rel && !rel.startsWith('..')) return rel;
      }
      // 不在 cwd 下的絕對路徑：保留標準化 POSIX 形式交由 git rev-parse 階段再判斷
      return normTarget.replace(/\\/g, '/');
    }
  }
  return s.replace(/\\/g, '/').replace(/^\.\//, '');
}

// 解析明確的 ```smind-diff 或 ```git-diff-files 區塊
function parseExplicitDiffBlocks(text) {
  const s = String(text || '');
  const re = /```(?:smind-diff|git-diff-files)[^\n]*\r?\n([\s\S]*?)```/gi;
  const results = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    const body = m[1] || '';
    let refSpec = '';
    let title = '';
    let customCwd = '';
    const paths = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      const meta = line.match(/^(ref|base|range|commit|staged|cached|title|cwd)\s*[:=]\s*(.+)$/i);
      if (meta) {
        const k = meta[1].toLowerCase();
        const v = meta[2].trim().replace(/^["'`]|["'`]$/g, '');
        if (k === 'title') title = v.slice(0, 120);
        else if (k === 'cwd') customCwd = v;
        else if (k === 'staged' || k === 'cached') {
          if (/^(?:true|1|yes|on)$/i.test(v)) refSpec = '--staged';
        } else if (k === 'commit') {
          const clean = sanitizeRefSpec(`commit:${v}`);
          if (clean) refSpec = clean;
        } else {
          const clean = sanitizeRefSpec(v);
          if (clean) refSpec = clean;
        }
        continue;
      }
      // 一般路徑行：去掉清單符號與行尾說明（例如 `lib/parse.js - 新增 diff 偵測`）
      const stripped = line
        .replace(/^(?:[-*+•]|\d+[.)])\s+/, '')
        .replace(/\s+(?:—|–|--| - |#)\s+.*$/, '')
        .trim();
      const cleaned = cleanPathToken(stripped);
      if (cleaned) paths.push(cleaned);
    }
    if (paths.length) {
      results.push({ refSpec, title, cwd: customCwd, paths });
    }
  }
  return results;
}

// 簡單 shell 參數拆解（支援單雙引號）
function splitShellArgs(str) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// 從 shell 指令擷取 git diff 的 refSpec、cwd 與路徑
function parseGitDiffCommand(command, baseCwd = '', wslDistro = '') {
  const cmd = String(command || '');
  if (!cmd || !/\bgit\b[\s\S]*?\bdiff\b/i.test(cmd)) return null;
  const cmdCwd = archify.extractShellCd(cmd, baseCwd, wslDistro);
  // 拆分多個子指令（&&, ;, |, \n）
  const segments = cmd.split(/(?:&&|\|\||[;|\r\n])+/);
  let foundRef = '';
  let foundCwd = cmdCwd;
  const paths = [];
  let matched = false;

  const VALUE_FLAGS = new Set(['-U', '--unified', '-C', '-M', '-O', '-S', '-G', '--output', '--src-prefix', '--dst-prefix', '--diff-filter', '--relative', '--inter-hunk-context', '--line-prefix']);

  for (const seg of segments) {
    const args = splitShellArgs(seg.trim());
    if (!args.length) continue;
    let gi = args.findIndex(a => /(?:^|[\\/])git(?:\.exe)?$/i.test(a));
    if (gi < 0) continue;
    let i = gi + 1;
    let segCwd = cmdCwd;
    // 處理 git -C <dir> 等全域選項
    while (i < args.length && args[i].startsWith('-')) {
      if (args[i] === '-C' && i + 1 < args.length) {
        const dirArg = args[i + 1];
        segCwd = path.isAbsolute(dirArg) ? dirArg : (cmdCwd ? path.resolve(cmdCwd, dirArg) : dirArg);
        i += 2;
      } else if (args[i] === '-c' && i + 1 < args.length) {
        i += 2;
      } else {
        i += 1;
      }
    }
    if (i >= args.length || args[i] !== 'diff') continue;
    matched = true;
    foundCwd = segCwd;
    i++;

    let afterDash = false;
    const refs = [];
    for (; i < args.length; i++) {
      const a = args[i];
      if (afterDash) {
        const cleaned = cleanPathToken(a);
        if (cleaned) paths.push(cleaned);
        continue;
      }
      if (a === '--') {
        afterDash = true;
        continue;
      }
      if (a === '--staged' || a === '--cached') {
        foundRef = '--staged';
        continue;
      }
      if (a.startsWith('-')) {
        if (VALUE_FLAGS.has(a) && !a.includes('=') && i + 1 < args.length) i++;
        continue;
      }
      // 區分 ref 與 path：若有副檔名或含 / 且不像 range/remote ref，視為路徑
      if (a.includes('..') || a.includes('~') || a.includes('^') || /^HEAD$/i.test(a) || /^[0-9a-f]{7,40}$/i.test(a)) {
        const safe = sanitizeRefSpec(a);
        if (safe) refs.push(safe);
      } else if (looksLikeRepoPath(a, { strict: true }) || (a.includes('/') && !/^(?:origin|upstream|refs)\//i.test(a))) {
        const cleaned = cleanPathToken(a);
        if (cleaned) paths.push(cleaned);
      } else {
        const safe = sanitizeRefSpec(a);
        if (safe) refs.push(safe);
      }
    }
    if (!foundRef && refs.length) {
      foundRef = refs.length >= 2 ? sanitizeRefSpec(`${refs[0]}..${refs[1]}`) : refs[0];
    }
  }

  if (!matched) return null;
  return { refSpec: foundRef, cwd: foundCwd, paths };
}

// 從 git diff 輸出文字中擷取 `diff --git a/... b/...` 路徑
function extractPathsFromDiffOutput(text) {
  const s = String(text || '');
  if (!s.includes('diff --git ')) return [];
  const out = [];
  const re = /^diff --git a\/(.+?) b\/(.+?)$/gm;
  let m;
  while ((m = re.exec(s)) !== null) {
    const p = cleanPathToken(m[2] || m[1]);
    if (p) out.push(p);
  }
  return out;
}

// 從自然語言文字中擷取 AI 提到的檔案路徑
function extractPathsFromText(text) {
  const s = String(text || '');
  if (!s) return [];
  const out = [];
  const seen = new Set();
  const push = (raw, strict = false) => {
    const c = cleanPathToken(raw);
    if (!c || seen.has(c)) return;
    if (!looksLikeRepoPath(c, { strict })) return;
    seen.add(c);
    out.push(c);
  };

  // 1. diff --git 標頭
  for (const p of extractPathsFromDiffOutput(s)) push(p, false);

  // 2. Markdown 連結 [label](target)
  const mdLinkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let m;
  while ((m = mdLinkRe.exec(s)) !== null) {
    const target = m[2];
    if (!/^(?:https?|mailto):/i.test(target)) push(target, false);
  }

  // 3. Inline code `path/to/file.ext`
  const codeRe = /`([^`\r\n]{2,220})`/g;
  while ((m = codeRe.exec(s)) !== null) {
    const inner = m[1].trim();
    // 排除明顯的指令（包含空白且不是單純路徑）
    if (/\s/.test(inner) && !/^[A-Za-z]:\\/.test(inner)) continue;
    push(inner, false);
  }

  // 4. 清單項目行（- path/to/file.js 或 * path/to/file.js 或 1. path/to/file.js）
  const listRe = /^\s*(?:[-*+•]|\d+[.)])\s+(?:\*\*)?([^\s*`"'()[\]{}<>]{2,220})(?:\*\*)?(?:\s|$)/gm;
  while ((m = listRe.exec(s)) !== null) {
    push(m[1], true);
  }

  return out;
}

// 從對話文字中嘗試辨識明確提到的 git ref（例如 git diff main...HEAD 或 --staged）
function extractRefFromConversation(text) {
  const s = String(text || '');
  if (!s) return '';
  if (/\bgit\s+diff\s+(?:--staged|--cached)\b/i.test(s) || /(?:staged|暫存區)\s*(?:的)?\s*diff/i.test(s)) {
    return '--staged';
  }
  const cmdRef = s.match(/\bgit\s+diff\s+(?:(?:-[A-Za-z]+|--[a-z-]+)\s+)*([A-Za-z0-9._/~^:@-]+\.\.\.?[A-Za-z0-9._/~^:@-]+|HEAD(?:~\d+|\^\d*)?|[0-9a-f]{7,40})\b/);
  if (cmdRef) {
    const safe = sanitizeRefSpec(cmdRef[1]);
    if (safe) return safe;
  }
  return '';
}

function isPatchFilePath(p) {
  return PATCH_FILE_RE.test(String(p || '').trim());
}

function resolvePatchFilePath(rawPath, { cwd = '', wslDistro = '' } = {}) {
  const cleaned = cleanPathToken(rawPath);
  if (!cleaned || !isPatchFilePath(cleaned)) return '';
  if (cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.normalize(path.join(os.homedir(), cleaned.slice(2)));
  }
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\/.test(cleaned)) {
    return path.normalize(cleaned);
  }
  if (cleaned.startsWith('/')) {
    if (process.platform === 'win32') {
      const mnt = wsl.wslToWinPath(cleaned);
      if (mnt) return path.normalize(mnt);
      const msys = cleaned.match(/^\/([A-Za-z])\/(.*)$/);
      if (msys) return path.normalize(`${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, '\\')}`);
      const distro = wslDistro || (cwd ? wsl.detectWslDistroFromPath(cwd) : '');
      if (distro) return path.normalize(`\\\\wsl.localhost\\${distro}\\${cleaned.replace(/^\/+/, '').replace(/\//g, '\\')}`);
    }
    return path.normalize(cleaned);
  }
  if (!cwd) return '';
  let baseDir = String(cwd).trim();
  if (process.platform === 'win32' && baseDir.startsWith('/')) {
    const mnt = wsl.wslToWinPath(baseDir);
    if (mnt) baseDir = mnt;
    else if (wslDistro) baseDir = `\\\\wsl.localhost\\${wslDistro}\\${baseDir.replace(/^\/+/, '').replace(/\//g, '\\')}`;
  }
  return path.normalize(path.resolve(baseDir, cleaned));
}

function extractShellPatchOutputs(command) {
  const cmd = String(command || '');
  if (!cmd || !/\.(?:diff|patch)\b/i.test(cmd)) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const c = cleanPathToken(raw);
    if (c && isPatchFilePath(c) && !seen.has(c)) { seen.add(c); found.push(c); }
  };
  const redirRe = /(?:>{1,2}|\btee\s+(?:-a\s+)?|--output(?:=|\s+)|-o\s+|\b(?:Out-File|Set-Content)\s+(?:-[A-Za-z]+\s+)*)\s*(?:"([^"\r\n]+\.(?:diff|patch))"|'([^'\r\n]+\.(?:diff|patch))'|([^\s;&|"'<>]+\.(?:diff|patch)))/gi;
  let m;
  while ((m = redirRe.exec(cmd)) !== null) {
    push(m[1] || m[2] || m[3]);
  }
  return found;
}

function extractPatchFilesFromText(text) {
  const s = String(text || '');
  if (!s || !/\.(?:diff|patch)\b/i.test(s)) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const c = cleanPathToken(raw);
    if (c && isPatchFilePath(c) && !seen.has(c)) { seen.add(c); found.push(c); }
  };
  // Markdown links
  const mdRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let m;
  while ((m = mdRe.exec(s)) !== null) {
    if (!/^(?:https?|mailto):/i.test(m[2])) push(m[2]);
  }
  // Inline code
  const codeRe = /`([^`\r\n]{2,260})`/g;
  while ((m = codeRe.exec(s)) !== null) {
    const inner = m[1].trim();
    if (!/\s/.test(inner) || /^[A-Za-z]:\\/.test(inner)) push(inner);
  }
  // Bare paths ending in .diff / .patch
  const bareRe = /(?:file:\/\/\/[^\s"'`<>()[\]]+|(?:[A-Za-z]:[\\/]|~[\\/]|\/|\.\.?[\\/])?[^\s"'`<>()[\],;!?。，；！？]*\.(?:diff|patch))\b/gi;
  while ((m = bareRe.exec(s)) !== null) {
    push(m[0]);
  }
  return found;
}

function parseToolRawInput(b) {
  if (b && b.rawInput && typeof b.rawInput === 'object') return b.rawInput;
  if (b && typeof b.input === 'string' && b.input.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(b.input);
      if (obj && typeof obj === 'object') return obj;
    } catch { /* clipped json */ }
  }
  return null;
}

// 偵測單一回合是否應掛載 Git Diff 支線節點（每回合最多 1 個合併節點）
// Diff 節點是否由 Agent 的最終輸出明確提及（smind-diff 區塊、提到 patch 檔名或談到 diff）；
// 只是 Agent 自己跑 git diff 查看的，回傳 false，交由畫布收納在父節點側邊
function isDiffMentioned(desc, finalText) {
  if (!desc) return false;
  if (desc.source === 'block') return true;
  const text = String(finalText || '');
  if (!text) return false;
  if (desc.diffFilePath) {
    const base = path.basename(String(desc.diffFilePath).replace(/\\/g, '/')).toLowerCase();
    if (base && text.toLowerCase().includes(base)) return true;
  }
  return DIFF_INTENT_RE.test(text) || /\bdiff\b/i.test(text);
}

function detectTurnDiff(turnCtx) {
  const { turnId, promptText = '', cwd = '', wslDistro = '', items = [] } = turnCtx || {};
  if (!turnId || !Array.isArray(items) || !items.length) return null;

  const candKey = `${turnId}|${cwd}|${wslDistro}|${promptText.slice(0, 120)}|${archify.itemsFingerprint(items)}`;
  const cached = lruGet(turnDiffCache, candKey);
  if (cached !== undefined) return cached;

  const resultById = new Map();
  for (const it of items) {
    if (Array.isArray(it.results)) {
      for (const r of it.results) {
        if (r && r.id) resultById.set(r.id, r);
      }
    }
  }

  let latestTs = null;
  const explicitBlocks = [];
  const cmdMatches = [];
  const patchCandidates = []; // { rawPath, cwd, source }
  const assistantTexts = [];

  for (const it of items) {
    if (it.ts && (!latestTs || it.ts > latestTs)) latestTs = it.ts;
    if (!Array.isArray(it.blocks)) continue;
    for (const b of it.blocks) {
      if (!b) continue;
      if (b.t === 'text' && b.text) {
        assistantTexts.push(b.text);
        const blocks = parseExplicitDiffBlocks(b.text);
        for (const blk of blocks) explicitBlocks.push(blk);
      } else if (b.t === 'tool') {
        const toolLow = String(b.name || '').toLowerCase();
        const rawInput = parseToolRawInput(b);
        if (WRITE_TOOLS.has(toolLow)) {
          const fp = String((rawInput && (rawInput.file_path || rawInput.Path || rawInput.TargetFile || rawInput.path)) || '');
          const cleaned = cleanPathToken(fp);
          if (cleaned && isPatchFilePath(cleaned)) {
            patchCandidates.push({ rawPath: cleaned, cwd, source: 'file' });
          }
          continue;
        }
        if (toolLow === 'bash' || toolLow === 'run_command' || toolLow === 'shell') {
          const cmd = String((rawInput && (rawInput.command || rawInput.CommandLine)) || b.summary || '');
          const toolCwd = String((rawInput && (rawInput.cwd || rawInput.Cwd)) || '') || cwd;
          const cmdCwd = archify.extractShellCd(cmd, toolCwd, wslDistro);
          for (const pf of extractShellPatchOutputs(cmd)) {
            patchCandidates.push({ rawPath: pf, cwd: cmdCwd, source: 'file' });
          }
          const parsed = parseGitDiffCommand(cmd, toolCwd, wslDistro);
          if (parsed) {
            const res = b.id ? resultById.get(b.id) : null;
            if (!parsed.paths.length && res && res.text) {
              parsed.paths.push(...extractPathsFromDiffOutput(res.text));
            }
            if (parsed.paths.length) cmdMatches.push(parsed);
          }
        }
      }
    }
  }

  const joinedAssistant = assistantTexts.join('\n');
  for (const pf of extractPatchFilesFromText(joinedAssistant)) {
    patchCandidates.push({ rawPath: pf, cwd, source: 'file' });
  }

  // 若明確區塊裡本身就指向單一 .diff / .patch 檔案，也視為 patch file
  let explicitTitle = '';
  let explicitCwd = '';
  if (explicitBlocks.length) {
    for (const blk of explicitBlocks) {
      if (blk.title) explicitTitle = blk.title;
      if (blk.cwd) explicitCwd = blk.cwd;
      for (const bp of blk.paths) {
        if (isPatchFilePath(bp)) {
          patchCandidates.unshift({ rawPath: bp, cwd: blk.cwd || cwd, source: 'block' });
        }
      }
    }
  }

  // 優先檢查 .diff / .patch 實體檔案（若 AI 寫出或給出 .diff/.patch 路徑）
  if (patchCandidates.length) {
    let chosen = null;
    for (const cand of patchCandidates) {
      const resolved = resolvePatchFilePath(cand.rawPath, { cwd: cand.cwd || cwd, wslDistro });
      if (!resolved) continue;
      if (fs.existsSync(resolved)) {
        chosen = { ...cand, resolved };
        break;
      }
      if (!chosen) chosen = { ...cand, resolved };
    }
    if (chosen) {
      const displayPath = archify.formatDisplayPath(chosen.resolved, explicitCwd || cwd);
      const base = path.basename(chosen.resolved);
      const descriptor = {
        id: `diff-${shortHash(`${turnId}:file:${archify.normalizePathKey(chosen.resolved)}`)}`,
        parent: turnId,
        title: explicitTitle || `Git Diff: ${base}`,
        cwd: explicitCwd || chosen.cwd || cwd,
        wslDistro,
        refSpec: '',
        refLabel: base,
        diffFilePath: chosen.resolved,
        paths: [displayPath || base],
        source: chosen.source,
        ts: latestTs,
      };
      lruSet(turnDiffCache, candKey, descriptor, MAX_CANDIDATE_CACHE);
      return descriptor;
    }
  }

  let source = '';
  let refSpec = '';
  let customTitle = explicitTitle;
  let targetCwd = explicitCwd || cwd;
  const rawPaths = [];

  // 優先度 1：明確的 ```smind-diff 區塊
  if (explicitBlocks.length) {
    source = 'block';
    for (const blk of explicitBlocks) {
      if (blk.refSpec) refSpec = blk.refSpec;
      if (blk.title) customTitle = blk.title;
      if (blk.cwd) targetCwd = blk.cwd;
      rawPaths.push(...blk.paths);
    }
  }

  // 優先度 2：AI 在該回合執行了 git diff 指令
  if (cmdMatches.length) {
    if (!source) source = 'command';
    for (const cm of cmdMatches) {
      if (!refSpec && cm.refSpec) refSpec = cm.refSpec;
      if (cm.cwd && targetCwd === cwd) targetCwd = cm.cwd;
      rawPaths.push(...cm.paths);
    }
  }

  // 優先度 3：對話中有明確 git diff 意圖，自動從 AI 回覆萃取路徑
  const hasDiffIntent = DIFF_INTENT_RE.test(promptText) || DIFF_INTENT_RE.test(joinedAssistant);
  if (hasDiffIntent) {
    const mentionedPaths = extractPathsFromText(joinedAssistant);
    if (mentionedPaths.length) {
      if (!source) source = 'mention';
      rawPaths.push(...mentionedPaths);
    }
    if (!refSpec) {
      refSpec = extractRefFromConversation(`${promptText}\n${joinedAssistant}`);
    }
  }

  // 去重並正規化路徑
  const paths = [];
  const seen = new Set();
  for (const rp of rawPaths) {
    const norm = normalizePathForRepo(rp, targetCwd, wslDistro);
    if (!norm) continue;
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(norm);
    if (paths.length >= MAX_DIFF_FILES) break;
  }

  if (!paths.length) {
    lruSet(turnDiffCache, candKey, null, MAX_CANDIDATE_CACHE);
    return null;
  }

  const refLabel = formatRefLabel(refSpec);
  const title = customTitle
    || (paths.length === 1
      ? `Git Diff: ${path.basename(paths[0])}`
      : `Git Diff (${paths.length} 個檔案)`);

  const descriptor = {
    id: `diff-${shortHash(`${turnId}:${targetCwd}:${refSpec}:${paths.join(',')}`)}`,
    parent: turnId,
    title,
    cwd: targetCwd,
    wslDistro,
    refSpec,
    refLabel,
    diffFilePath: '',
    paths,
    source,
    ts: latestTs,
  };

  lruSet(turnDiffCache, candKey, descriptor, MAX_CANDIDATE_CACHE);
  return descriptor;
}

// ---- Git 執行與 Unified Diff 解析 --------------------------------------------

function resolveExecTarget(cwd, wslDistro = '') {
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) return null;
  if (process.platform === 'win32') {
    const uncDistro = wsl.detectWslDistroFromPath(rawCwd);
    if (uncDistro) {
      const rest = rawCwd.replace(/^\\\\wsl(?:\.localhost|\$)\\[^\\]+/i, '').replace(/\\/g, '/') || '/';
      return { isWsl: true, distro: uncDistro, cwd: rest };
    }
    if (rawCwd.startsWith('/')) {
      const mnt = wsl.wslToWinPath(rawCwd);
      if (mnt) return { isWsl: false, distro: '', cwd: mnt };
      if (wslDistro) return { isWsl: true, distro: wslDistro, cwd: rawCwd };
    }
  }
  return { isWsl: false, distro: '', cwd: rawCwd };
}

function runGit(target, args, { maxBuffer = MAX_DIFF_BYTES + 65536 } = {}) {
  return new Promise((resolve) => {
    const opts = {
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer,
    };
    const cb = (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? (err.message || 'git failed') : '',
      });
    };
    if (target.isWsl) {
      execFile('wsl.exe', ['-d', target.distro, '--exec', 'git', '-C', target.cwd, ...args], opts, cb);
    } else {
      execFile('git', ['-C', target.cwd, ...args], opts, cb);
    }
  });
}

async function getRepoRoot(target) {
  const key = `${target.isWsl ? target.distro : 'host'}:${target.cwd}`;
  const now = Date.now();
  const hit = repoRootCache.get(key);
  if (hit && now - hit.at < (hit.root ? REPO_ROOT_CACHE_TTL_MS : REPO_ROOT_FAIL_TTL_MS)) return hit.root;
  if (repoRootInFlight.has(key)) return repoRootInFlight.get(key);
  const task = (async () => {
    const r = await runGit(target, ['rev-parse', '--show-toplevel']);
    const root = r.ok ? r.stdout.trim() : '';
    repoRootCache.set(key, { at: Date.now(), root });
    return root;
  })();
  repoRootInFlight.set(key, task);
  try { return await task; } finally { repoRootInFlight.delete(key); }
}

function toRepoRelativePaths(paths, repoRoot, target) {
  const normRoot = String(repoRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const rootCmp = (process.platform === 'win32' && !target.isWsl) ? normRoot.toLowerCase() : normRoot;
  return paths.map((p) => {
    let s = String(p || '').replace(/\\/g, '/');
    if (normRoot) {
      const cmp = (process.platform === 'win32' && !target.isWsl) ? s.toLowerCase() : s;
      if (cmp.startsWith(rootCmp + '/')) {
        s = s.slice(normRoot.length + 1);
      }
    }
    return s.replace(/^\.\//, '');
  }).filter(Boolean);
}

function parseUnifiedDiff(rawDiff) {
  const text = String(rawDiff || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return [];
  const files = [];
  let chunks = text.split(/(?=^diff --git )/m).filter(c => c.startsWith('diff --git '));
  // 相容沒有 diff --git 標頭的一般 unified diff（直接以 --- / +++ 開頭）
  if (!chunks.length && /^---\s+.+\n\+\+\+\s+.+/m.test(text)) {
    chunks = text.split(/(?=^---\s+\S)/m).filter(c => /^---\s+/m.test(c) && /^\+\+\+\s+/m.test(c));
  }

  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const head = lines[0] || '';
    const hm = head.match(/^diff --git a\/(.+?) b\/(.+?)$/);
    let oldPath = hm ? hm[1] : '';
    let newPath = hm ? hm[2] : '';
    let status = 'M';
    let binary = false;
    let additions = 0;
    let deletions = 0;
    const hunks = [];
    let curHunk = null;
    let oldLine = 0;
    let newLine = 0;

    const startIdx = hm ? 1 : 0;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (!curHunk) {
        if (line.startsWith('new file mode ')) { status = 'A'; continue; }
        if (line.startsWith('deleted file mode ')) { status = 'D'; continue; }
        if (line.startsWith('rename from ')) { status = 'R'; oldPath = line.slice(12).trim(); continue; }
        if (line.startsWith('rename to ')) { status = 'R'; newPath = line.slice(10).trim(); continue; }
        if (line.startsWith('Binary files ') || line === 'GIT binary patch') { binary = true; continue; }
        if (line.startsWith('--- ')) {
          const p = line.slice(4).trim().split('\t')[0].replace(/^a\//, '');
          if (p === '/dev/null') status = 'A';
          else if (!oldPath) oldPath = p;
          continue;
        }
        if (line.startsWith('+++ ')) {
          const p = line.slice(4).trim().split('\t')[0].replace(/^b\//, '');
          if (p === '/dev/null') status = 'D';
          else if (!newPath) newPath = p;
          continue;
        }
        if (line.startsWith('index ') || line.startsWith('old mode ') || line.startsWith('new mode ') || line.startsWith('similarity index ')) {
          continue;
        }
      }
      const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (hunkMatch) {
        oldLine = Number(hunkMatch[1]);
        newLine = Number(hunkMatch[3]);
        curHunk = {
          header: line,
          oldStart: oldLine,
          newStart: newLine,
          lines: [],
        };
        hunks.push(curHunk);
        continue;
      }
      if (!curHunk) continue;
      // 略過最後切出來的尾端空行
      if (i === lines.length - 1 && line === '') continue;
      if (line.startsWith('+')) {
        additions++;
        curHunk.lines.push({ t: 'add', old: null, new: newLine++, text: line.slice(1) });
      } else if (line.startsWith('-')) {
        deletions++;
        curHunk.lines.push({ t: 'del', old: oldLine++, new: null, text: line.slice(1) });
      } else if (line.startsWith('\\')) {
        curHunk.lines.push({ t: 'meta', old: null, new: null, text: line });
      } else {
        curHunk.lines.push({ t: 'ctx', old: oldLine++, new: newLine++, text: line.startsWith(' ') ? line.slice(1) : line });
      }
    }

    files.push({
      path: newPath || oldPath,
      oldPath: status === 'R' ? oldPath : '',
      status,
      additions,
      deletions,
      binary,
      hunks,
      patch: chunk.trimEnd(),
    });
  }
  return files;
}

async function buildUntrackedFileDiff(repoRoot, relPath, target) {
  if (target.isWsl) return null; // WSL 未追蹤檔案可由呼叫端保留為 status 'U'
  const absPath = path.resolve(repoRoot, relPath);
  let st;
  try { st = await fs.promises.stat(absPath); } catch { return null; }
  if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) {
    return {
      path: relPath,
      oldPath: '',
      status: 'U',
      additions: 0,
      deletions: 0,
      binary: st.isFile() && st.size > MAX_UNTRACKED_BYTES,
      hunks: [],
      patch: '',
    };
  }
  let buf;
  try { buf = await fs.promises.readFile(absPath); } catch { return null; }
  if (buf.includes(0)) {
    return {
      path: relPath,
      oldPath: '',
      status: 'U',
      additions: 0,
      deletions: 0,
      binary: true,
      hunks: [],
      patch: '',
    };
  }
  const content = buf.toString('utf8').replace(/\r\n/g, '\n');
  const rawLines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : (content ? content.split('\n') : []);
  const hunkLines = rawLines.map((text, idx) => ({ t: 'add', old: null, new: idx + 1, text }));
  const header = `@@ -0,0 +1,${rawLines.length} @@`;
  const patch = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    header,
    ...rawLines.map(l => `+${l}`),
  ].join('\n');
  return {
    path: relPath,
    oldPath: '',
    status: 'U',
    additions: rawLines.length,
    deletions: 0,
    binary: false,
    hunks: rawLines.length ? [{ header, oldStart: 0, newStart: 1, lines: hunkLines }] : [],
    patch,
  };
}

async function computePatchFileDiff(diffFilePath, { force = false } = {}) {
  const now = Date.now();
  const refLabel = path.basename(diffFilePath);
  const cacheKey = `file|${diffFilePath}`;
  let st;
  try { st = await fs.promises.stat(diffFilePath); } catch {
    return {
      ok: false,
      error: `找不到 diff 檔案：${diffFilePath}`,
      repoRoot: '',
      refSpec: '',
      refLabel,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      changedCount: 0,
      requestedCount: 1,
      rawDiff: '',
      truncated: false,
      computedAt: now,
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      error: `目標不是一般檔案：${diffFilePath}`,
      repoRoot: '',
      refSpec: '',
      refLabel,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      changedCount: 0,
      requestedCount: 1,
      rawDiff: '',
      truncated: false,
      computedAt: now,
    };
  }
  const sigKey = `${cacheKey}|${st.mtimeMs}:${st.size}`;
  if (!force) {
    const hit = lruGet(diffResultCache, sigKey);
    if (hit) return hit.result;
  }
  let rawDiff = '';
  let truncated = false;
  try {
    if (st.size > MAX_DIFF_BYTES) {
      const fh = await fs.promises.open(diffFilePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(MAX_DIFF_BYTES);
        const { bytesRead } = await fh.read(buf, 0, MAX_DIFF_BYTES, 0);
        rawDiff = buf.toString('utf8', 0, bytesRead);
        truncated = true;
      } finally { await fh.close(); }
    } else {
      rawDiff = await fs.promises.readFile(diffFilePath, 'utf8');
    }
  } catch (err) {
    return {
      ok: false,
      error: `讀取 diff 檔案失敗：${err.message || err}`,
      repoRoot: '',
      refSpec: '',
      refLabel,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      changedCount: 0,
      requestedCount: 1,
      rawDiff: '',
      truncated: false,
      computedAt: now,
    };
  }
  const files = parseUnifiedDiff(rawDiff);
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of files) {
    totalAdditions += f.additions || 0;
    totalDeletions += f.deletions || 0;
  }
  const result = {
    ok: true,
    error: '',
    repoRoot: path.dirname(diffFilePath),
    refSpec: '',
    refLabel,
    files,
    totalAdditions,
    totalDeletions,
    changedCount: files.length,
    requestedCount: files.length,
    rawDiff,
    truncated,
    computedAt: now,
  };
  lruSet(diffResultCache, sigKey, { at: now, result }, MAX_RESULT_CACHE);
  return result;
}

// 兩端都是 commit 雜湊的 diff 內容不會再變（分支名、HEAD、工作區都會變，不算在內）
const IMMUTABLE_REF_RE = /^(?:commit:[0-9a-f]{7,40}|[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40})$/i;
function isImmutableRef(refSpec) {
  return IMMUTABLE_REF_RE.test(String(refSpec || ''));
}

function diffCacheKey(node) {
  if (node && node.diffFilePath) return `file|${node.diffFilePath}`;
  const reqPaths = Array.isArray(node && node.paths) ? node.paths.slice(0, MAX_DIFF_FILES) : [];
  return `${(node && node.cwd) || ''}|${(node && node.wslDistro) || ''}|${sanitizeRefSpec(node && node.refSpec)}|${reqPaths.join(',')}`;
}

// 計算 diff；相同查詢並行時共用一次結果（force 一律重算），並同步更新卡片摘要
async function computeGitDiff(node, { force = false } = {}) {
  const key = diffCacheKey(node);
  if (!force && diffInFlight.has(key)) return diffInFlight.get(key);
  const startedAt = Date.now();
  const task = (async () => {
    const result = await computeGitDiffNow(node, { force });
    const prev = summaryCache.get(key);
    // 較早開始的計算若較晚完成，不可蓋掉較新的結果
    if (!prev || prev.startedAt <= startedAt) {
      lruSet(summaryCache, key, {
        at: Date.now(),
        startedAt,
        summary: summarizeDiffForNode(result),
        immutable: !!result.ok && !(node && node.diffFilePath) && isImmutableRef(result.refSpec),
      }, MAX_SUMMARY_CACHE);
    }
    return result;
  })();
  diffInFlight.set(key, task);
  try { return await task; } finally { if (diffInFlight.get(key) === task) diffInFlight.delete(key); }
}

async function computeGitDiffNow(node, { force = false } = {}) {
  if (node && node.diffFilePath) {
    return computePatchFileDiff(node.diffFilePath, { force });
  }
  const cwd = node && node.cwd ? node.cwd : '';
  const wslDistro = node && node.wslDistro ? node.wslDistro : '';
  const refSpec = sanitizeRefSpec(node && node.refSpec);
  const refLabel = formatRefLabel(refSpec);
  const reqPaths = Array.isArray(node && node.paths) ? node.paths.slice(0, MAX_DIFF_FILES) : [];

  const cacheKey = diffCacheKey(node);
  const now = Date.now();
  if (!force) {
    const hit = lruGet(diffResultCache, cacheKey);
    if (hit && ((hit.result.ok && isImmutableRef(refSpec)) || now - hit.at < RESULT_CACHE_TTL_MS)) return hit.result;
  }

  const target = resolveExecTarget(cwd, wslDistro);
  if (!target) {
    return {
      ok: false,
      error: '缺少工作目錄（cwd），無法執行 git diff',
      refSpec,
      refLabel,
      files: reqPaths.map(p => ({ path: p, status: 'unchanged', additions: 0, deletions: 0, binary: false, hunks: [], patch: '' })),
      totalAdditions: 0,
      totalDeletions: 0,
      changedCount: 0,
      requestedCount: reqPaths.length,
      rawDiff: '',
      truncated: false,
      computedAt: now,
    };
  }

  const repoRoot = await getRepoRoot(target);
  if (!repoRoot) {
    const res = {
      ok: false,
      error: '目前工作目錄不是 Git 儲存庫',
      refSpec,
      refLabel,
      files: reqPaths.map(p => ({ path: p, status: 'unchanged', additions: 0, deletions: 0, binary: false, hunks: [], patch: '' })),
      totalAdditions: 0,
      totalDeletions: 0,
      changedCount: 0,
      requestedCount: reqPaths.length,
      rawDiff: '',
      truncated: false,
      computedAt: now,
    };
    lruSet(diffResultCache, cacheKey, { at: now, result: res }, MAX_RESULT_CACHE);
    return res;
  }

  const relPaths = toRepoRelativePaths(reqPaths, repoRoot, target);
  const baseFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--unified=3'];

  let gitRes;
  if (refSpec === '--staged') {
    gitRes = await runGit(target, ['diff', '--cached', ...baseFlags, '--', ...relPaths]);
  } else if (refSpec.startsWith('commit:')) {
    gitRes = await runGit(target, ['show', '--format=', '--patch', ...baseFlags, refSpec.slice(7), '--', ...relPaths]);
  } else if (refSpec) {
    gitRes = await runGit(target, ['diff', ...baseFlags, refSpec, '--', ...relPaths]);
  } else {
    gitRes = await runGit(target, ['diff', ...baseFlags, 'HEAD', '--', ...relPaths]);
    if (!gitRes.ok && /unknown revision|ambiguous argument 'HEAD'|bad revision/i.test(gitRes.stderr)) {
      gitRes = await runGit(target, ['diff', ...baseFlags, '--', ...relPaths]);
    }
  }

  if (!gitRes.ok && !gitRes.stdout) {
    const res = {
      ok: false,
      error: (gitRes.stderr || gitRes.error || 'git diff 執行失敗').trim().slice(0, 240),
      repoRoot,
      refSpec,
      refLabel,
      files: relPaths.map(p => ({ path: p, status: 'unchanged', additions: 0, deletions: 0, binary: false, hunks: [], patch: '' })),
      totalAdditions: 0,
      totalDeletions: 0,
      changedCount: 0,
      requestedCount: relPaths.length,
      rawDiff: '',
      truncated: false,
      computedAt: now,
    };
    lruSet(diffResultCache, cacheKey, { at: now, result: res }, MAX_RESULT_CACHE);
    return res;
  }

  let rawDiff = gitRes.stdout || '';
  let truncated = false;
  if (Buffer.byteLength(rawDiff, 'utf8') > MAX_DIFF_BYTES) {
    rawDiff = rawDiff.slice(0, MAX_DIFF_BYTES);
    truncated = true;
  }

  const parsedFiles = parseUnifiedDiff(rawDiff);
  const byPath = new Map();
  for (const f of parsedFiles) {
    const k = process.platform === 'win32' ? f.path.toLowerCase() : f.path;
    byPath.set(k, f);
  }

  // 檢查未追蹤檔案（僅限預設工作區模式）
  if (!refSpec && relPaths.length) {
    const missingFromDiff = relPaths.filter(p => !byPath.has(process.platform === 'win32' ? p.toLowerCase() : p));
    if (missingFromDiff.length) {
      const utRes = await runGit(target, ['ls-files', '--others', '--exclude-standard', '--', ...missingFromDiff]);
      if (utRes.ok && utRes.stdout.trim()) {
        const utList = utRes.stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        for (const utPath of utList) {
          const entry = await buildUntrackedFileDiff(repoRoot, utPath, target);
          if (entry) {
            const k = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path;
            byPath.set(k, entry);
            parsedFiles.push(entry);
            if (entry.patch) rawDiff = rawDiff ? `${rawDiff.trimEnd()}\n${entry.patch}\n` : `${entry.patch}\n`;
          }
        }
      }
    }
  }

  // 依請求順序整理清單，並補齊目前無差異的請求檔案
  const finalFiles = [];
  const addedKeys = new Set();
  for (const p of relPaths) {
    const k = process.platform === 'win32' ? p.toLowerCase() : p;
    const hit = byPath.get(k);
    if (hit) {
      finalFiles.push(hit);
      addedKeys.add(k);
    } else {
      // 可能使用者給的是資料夾路徑（例如 lib/），找出該前綴下的所有 diff 檔
      const prefix = k.endsWith('/') ? k : k + '/';
      let matchedDir = false;
      for (const f of parsedFiles) {
        const fk = process.platform === 'win32' ? f.path.toLowerCase() : f.path;
        if (fk.startsWith(prefix) && !addedKeys.has(fk)) {
          finalFiles.push(f);
          addedKeys.add(fk);
          matchedDir = true;
        }
      }
      if (!matchedDir && !addedKeys.has(k)) {
        finalFiles.push({
          path: p,
          oldPath: '',
          status: 'unchanged',
          additions: 0,
          deletions: 0,
          binary: false,
          hunks: [],
          patch: '',
        });
        addedKeys.add(k);
      }
    }
  }
  for (const f of parsedFiles) {
    const fk = process.platform === 'win32' ? f.path.toLowerCase() : f.path;
    if (!addedKeys.has(fk)) {
      finalFiles.push(f);
      addedKeys.add(fk);
    }
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  let changedCount = 0;
  for (const f of finalFiles) {
    totalAdditions += f.additions || 0;
    totalDeletions += f.deletions || 0;
    if (f.status !== 'unchanged' && f.status !== 'missing') changedCount++;
  }

  const result = {
    ok: true,
    error: '',
    repoRoot,
    refSpec,
    refLabel,
    files: finalFiles,
    totalAdditions,
    totalDeletions,
    changedCount,
    requestedCount: relPaths.length,
    rawDiff,
    truncated,
    computedAt: now,
  };
  lruSet(diffResultCache, cacheKey, { at: now, result }, MAX_RESULT_CACHE);
  return result;
}

function summarizeDiffForNode(result) {
  const fileStats = (result.files || []).map(f => ({
    path: f.path,
    status: f.status,
    additions: f.additions || 0,
    deletions: f.deletions || 0,
    binary: !!f.binary,
  }));
  return {
    diffOk: !!result.ok,
    diffError: result.error || '',
    totalAdditions: result.totalAdditions || 0,
    totalDeletions: result.totalDeletions || 0,
    changedCount: result.changedCount || 0,
    fileStats,
  };
}

function applyDiffSummary(assembled, node, summary) {
  if (!summary) return;
  node.diffPending = false;
  node.diffOk = summary.diffOk;
  node.diffError = summary.diffError;
  node.totalAdditions = summary.totalAdditions;
  node.totalDeletions = summary.totalDeletions;
  node.changedCount = summary.changedCount;
  node.fileStats = summary.fileStats;
  const turn = assembled.turns && assembled.turns.get(node.id);
  if (turn) {
    turn.diffOk = summary.diffOk;
    turn.diffError = summary.diffError;
    turn.totalAdditions = summary.totalAdditions;
    turn.totalDeletions = summary.totalDeletions;
    turn.changedCount = summary.changedCount;
    turn.fileStats = summary.fileStats;
  }
}

function pumpSummaryQueue() {
  while (runningSummaryJobs < MAX_BACKGROUND_JOBS && summaryQueue.length) {
    const key = summaryQueue.shift();
    const job = summaryJobs.get(key);
    if (!job) continue;
    // 排隊期間使用者已切走：不再計算，之後切回來會重新排入
    if (![...job.listeners.values()].some(l => l.isWanted())) { summaryJobs.delete(key); continue; }
    runningSummaryJobs++;
    const before = JSON.stringify((summaryCache.get(key) || {}).summary);
    computeGitDiff(job.node)
      .catch((err) => {
        // 記下失敗結果，避免卡片永遠停在「計算中」並不斷重試
        const at = Date.now();
        lruSet(summaryCache, key, {
          at, startedAt: at, immutable: false,
          summary: summarizeDiffForNode({ ok: false, error: `git diff 計算失敗：${(err && err.message) || err}` }),
        }, MAX_SUMMARY_CACHE);
      })
      .then(() => {
        runningSummaryJobs--;
        summaryJobs.delete(key);
        if (JSON.stringify((summaryCache.get(key) || {}).summary) !== before) {
          for (const l of job.listeners.values()) l.onUpdate();
        }
        pumpSummaryQueue();
      });
  }
}

// 立即套用目前已知的 diff 摘要並回傳簽章，不等待 git：
// 沒算過的節點標為 diffPending，過期的先沿用舊值；兩者都排入背景計算，內容有變才呼叫 onUpdate。
// owner 用來識別同一個對話群組；isWanted 回傳 false 時，尚未開始的計算會被捨棄。
function refreshDiffsSignature(assembled, { owner = '', isWanted = () => true, onUpdate = () => {} } = {}) {
  if (!assembled || !Array.isArray(assembled.out)) return '';
  const targets = assembled.out.filter(node => node.kind === 'diff' && (node.diffFilePath || (Array.isArray(node.paths) && node.paths.length)));
  if (!targets.length) return '';
  const now = Date.now();
  const parts = [];
  const stale = [];
  for (const node of targets) {
    const key = diffCacheKey(node);
    const hit = lruGet(summaryCache, key);
    if (hit) {
      const summary = hit.summary;
      applyDiffSummary(assembled, node, summary);
      parts.push(`${node.id}:${summary.diffOk ? 1 : 0}:${summary.changedCount}:${summary.totalAdditions}:${summary.totalDeletions}:${shortHash(JSON.stringify(summary))}`);
    } else {
      node.diffPending = true;
      parts.push(`${node.id}:pending`);
    }
    if (!hit || (!hit.immutable && now - hit.at >= SUMMARY_TTL_MS)) stale.push({ key, node });
  }
  // 畫面上看得到的卡片先算，收在側邊收納匣的後算
  stale.sort((a, b) => (a.node.stashed ? 1 : 0) - (b.node.stashed ? 1 : 0));
  for (const { key, node } of stale) {
    let job = summaryJobs.get(key);
    if (!job) {
      job = { node, listeners: new Map() };
      summaryJobs.set(key, job);
      summaryQueue.push(key);
    }
    job.listeners.set(owner, { isWanted, onUpdate });
  }
  pumpSummaryQueue();
  return parts.join('|');
}

function clearGitDiffCache() {
  turnDiffCache.clear();
  diffResultCache.clear();
  repoRootCache.clear();
  summaryCache.clear();
}

module.exports = {
  detectTurnDiff,
  isDiffMentioned,
  computeGitDiff,
  refreshDiffsSignature,
  parseExplicitDiffBlocks,
  parseGitDiffCommand,
  extractPathsFromText,
  parseUnifiedDiff,
  sanitizeRefSpec,
  formatRefLabel,
  isImmutableRef,
  clearGitDiffCache,
  MAX_DIFF_BYTES,
  MAX_DIFF_FILES,
};
