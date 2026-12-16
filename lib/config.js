// Session Mind 使用者設定（Obsidian Vault 路徑、各專案 ADR 路徑覆寫、知識卡貼入模式、ADR 中文摘要自動產生），
// 存在 ~/.session-mind/settings.json（可透過 SESSION_MIND_DATA_DIR 覆寫目錄）。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'settings.json');

function detectDefaultVault() {
  if (process.env.SESSION_MIND_OBSIDIAN_VAULT) {
    const envPath = path.resolve(process.env.SESSION_MIND_OBSIDIAN_VAULT);
    if (fs.existsSync(envPath)) return envPath;
  }
  const candidates = [
    path.join(os.homedir(), 'Notes'),
    path.join(os.homedir(), 'Documents', 'Notes'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'Concepts')) && fs.statSync(path.join(dir, 'Concepts')).isDirectory()) {
        return dir;
      }
    } catch { /* ignore */ }
  }
  return '';
}

let state = {
  version: 1,
  obsidianVault: '',
  adrPaths: {},       // { "<normalizedRepoRoot>": "<adrDirPath>" }
  cardPasteMode: 'compact', // 'compact' | 'path'
  adrZhAutoSummary: false,  // 開啟 ADR 頁籤時自動為缺少的 ADR 產生中文摘要（會消耗 token，預設關閉）
};
let rev = 0;

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      state = {
        version: 1,
        obsidianVault: typeof raw.obsidianVault === 'string' ? raw.obsidianVault : '',
        adrPaths: (raw.adrPaths && typeof raw.adrPaths === 'object' && !Array.isArray(raw.adrPaths)) ? { ...raw.adrPaths } : {},
        cardPasteMode: raw.cardPasteMode === 'path' ? 'path' : 'compact',
        adrZhAutoSummary: raw.adrZhAutoSummary === true,
      };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('settings.json 讀取失敗，改用預設設定：', e.message);
    }
  }
}
load();

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);
  rev++;
}

function normalizeRepoKey(p) {
  if (!p) return '';
  const resolved = path.resolve(String(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getObsidianVault() {
  if (state.obsidianVault) return state.obsidianVault;
  return detectDefaultVault();
}

function getAll() {
  return {
    obsidianVault: getObsidianVault(),
    obsidianVaultConfigured: state.obsidianVault,
    adrPaths: { ...state.adrPaths },
    cardPasteMode: state.cardPasteMode,
    adrZhAutoSummary: state.adrZhAutoSummary === true,
  };
}

function update(patch = {}) {
  if (patch.obsidianVault !== undefined) {
    const v = String(patch.obsidianVault || '').trim();
    if (v) {
      const resolved = path.resolve(v);
      let st;
      try { st = fs.statSync(resolved); } catch { throw Object.assign(new Error(`找不到目錄：${resolved}`), { code: 400 }); }
      if (!st.isDirectory()) throw Object.assign(new Error(`路徑不是資料夾：${resolved}`), { code: 400 });
      state.obsidianVault = resolved;
    } else {
      state.obsidianVault = '';
    }
  }
  if (patch.cardPasteMode !== undefined) {
    const mode = String(patch.cardPasteMode || '').trim();
    if (mode !== 'compact' && mode !== 'path') throw Object.assign(new Error('cardPasteMode 必須為 compact 或 path'), { code: 400 });
    state.cardPasteMode = mode;
  }
  if (patch.adrZhAutoSummary !== undefined) {
    state.adrZhAutoSummary = patch.adrZhAutoSummary === true;
  }
  if (patch.adrPath && typeof patch.adrPath === 'object') {
    const repoKey = normalizeRepoKey(patch.adrPath.repoRoot);
    if (!repoKey) throw Object.assign(new Error('缺少 repoRoot'), { code: 400 });
    const dir = String(patch.adrPath.dir || '').trim();
    if (!dir) delete state.adrPaths[repoKey];
    else state.adrPaths[repoKey] = dir;
  }
  save();
  return getAll();
}

function getAdrOverride(repoRoot) {
  const key = normalizeRepoKey(repoRoot);
  return key ? (state.adrPaths[key] || '') : '';
}

module.exports = {
  getAll,
  update,
  getObsidianVault,
  getAdrOverride,
  normalizeRepoKey,
  rev: () => rev,
  FILE,
};
