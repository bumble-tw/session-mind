'use strict';
// 狀態檔（External state file + context rehydration）：
// 專案在 <repo>/notes/*_build_state.md 記錄建置進度，並以 SessionStart hook（matcher: compact）
// 在對話壓縮後自動 cat 回 context。這裡唯讀列出狀態檔內容，並檢查 hook 是否已設定。
const fs = require('fs');
const path = require('path');
const os = require('os');

const NOTES_DIR = 'notes';
const FILE_RE = /_build_state\.md$/i;
const MAX_BYTES = 64 * 1024; // 單檔上限，避免誤放大檔拖慢畫布

function listStateFiles(root) {
  const dir = path.join(root, NOTES_DIR);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!FILE_RE.test(name)) continue;
    const full = path.join(dir, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    let content = '';
    let truncated = false;
    try {
      const buf = fs.readFileSync(full);
      truncated = buf.length > MAX_BYTES;
      content = buf.subarray(0, MAX_BYTES).toString('utf8');
    } catch { continue; }
    out.push({ name, rel: `${NOTES_DIR}/${name}`, path: full, mtime: st.mtimeMs, size: st.size, truncated, content });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// 在 settings 檔裡找會讀回狀態檔的 SessionStart hook
function findHook(settings) {
  const entries = settings && settings.hooks && Array.isArray(settings.hooks.SessionStart) ? settings.hooks.SessionStart : [];
  for (const e of entries) {
    const hooks = Array.isArray(e && e.hooks) ? e.hooks : [];
    if (hooks.some(h => h && typeof h.command === 'string' && /build_state/i.test(h.command))) {
      return { matcher: (e && e.matcher) || '' };
    }
  }
  return null;
}

function hookStatus(root, home = os.homedir()) {
  const candidates = [
    { file: path.join(root, '.claude', 'settings.local.json'), label: '.claude/settings.local.json' },
    { file: path.join(root, '.claude', 'settings.json'), label: '.claude/settings.json' },
    { file: path.join(home, '.claude', 'settings.json'), label: '~/.claude/settings.json' },
  ];
  for (const c of candidates) {
    const hit = findHook(readJson(c.file));
    if (hit) return { configured: true, where: c.label, matcher: hit.matcher };
  }
  return { configured: false, where: '', matcher: '' };
}

function status(root, opts = {}) {
  if (!root) return { root: '', files: [], hook: { configured: false, where: '', matcher: '' } };
  return { root, files: listStateFiles(root), hook: hookStatus(root, opts.home) };
}

module.exports = { status, listStateFiles, hookStatus, findHook };
