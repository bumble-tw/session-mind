// 分支說明：開新分支時，用 SessionStart hook 告訴 Agent「你在分支裡、分支目的是什麼」，避免它繼續主線的工作。
// - 說明以 hook 的 additionalContext 接在歷史之後，不動 system prompt，前面的 prompt cache 可完整沿用；
// - 設定檔以 --settings 只套用到該 session 的終端機，不改使用者的全域設定；
// - 第一次送出後說明就留在對話紀錄裡，因此重開時以標記判斷不重複注入；壓縮後則重新補上。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const wsl = require('./wsl');
const adr = require('./adr');
const stateFile = require('./state-file');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DATA_DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const DIR = path.join(DATA_DIR, 'branch-notes');
const ID_RE = /^[A-Za-z0-9_-]+$/;
const MAX_PURPOSE = 200;
const MAX_STATE_FILES = 5;

const oneLine = (s, max) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
};

// 標記帶有 session id：從分支再開分支時，不會把上一層的說明誤認成自己的
const MARKER = 'session-mind-branch:';
const markerOf = (sessionId) => MARKER + sessionId;

// 對話紀錄中由分支說明 hook 產生的附件
const isNoteRecord = (r) => !!(r && r.type === 'attachment' && r.attachment
  && /^hook_/.test(String(r.attachment.type || '')) && JSON.stringify(r.attachment).includes(MARKER));

function buildNote({ sessionId, anchor = '', purpose = '', laterTurns = 0, stateFiles = [] }) {
  const goal = oneLine(purpose, MAX_PURPOSE);
  const files = stateFiles.slice(0, MAX_STATE_FILES);
  return [
    `[Session Mind 分支說明 ${markerOf(sessionId)}]`,
    '你現在在一條從主線分出的對話分支。若前面有較早的分支說明，以這份為準。',
    `- 分岔點：「${oneLine(anchor, 80) || '（未命名節點）'}」。在此之前的對話只作為背景。`,
    goal
      ? `- 分支目的：${goal}`
      : '- 分支目的：使用者尚未說明，請從使用者的下一則訊息判斷。若訊息沒說清楚要做什麼（例如只說「開始」「繼續」），先問使用者這條分支要做什麼，不要當成主線的下一步。',
    '- 不要主動繼續主線未完成的工作或待辦，以使用者在分支裡的訊息為準。',
    laterTurns > 0
      ? `- 開分支時，分岔點之後已另有 ${laterTurns} 個回合（主線或其他分支），你看不到其內容；檔案可能已變動，修改前先重新讀取。`
      : '- 主線可能同時在進行，檔案可能會變動，修改前先重新讀取。',
    files.length ? `- 需要主線最新進度時再讀取（其中的待辦屬於主線）：${files.join('、')}` : '',
  ].filter(Boolean).join('\n');
}

// 算出節點之後已有幾個對話回合（不含摘要、圖表、子代理等側卡片）
function countLaterTurns(turns, fromId) {
  const children = new Map();
  for (const [id, t] of turns) {
    if (!t || !t.parent) continue;
    if (!children.has(t.parent)) children.set(t.parent, []);
    children.get(t.parent).push(id);
  }
  const seen = new Set([fromId]);
  const stack = [fromId];
  let n = 0;
  while (stack.length) {
    for (const id of children.get(stack.pop()) || []) {
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(id);
      if (turns.get(id).kind === 'prompt') n++;
    }
  }
  return n;
}

// 轉成 hook／CLI 執行環境看得懂的路徑
function toCliPath(file, wslDistro = '') {
  const s = String(file || '');
  if (!wslDistro) return s.replace(/\\/g, '/');
  const unc = s.match(/^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/][^\\/]+([\\/].*)$/i);
  return unc ? unc[1].replace(/\\/g, '/') : wsl.winToWslPath(s);
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function buildSettings({ sessionId, noteFile, transcriptFile }) {
  const cat = `cat ${shQuote(noteFile)}`;
  const hook = (matcher, command) => ({ matcher, hooks: [{ type: 'command', command }] });
  return {
    hooks: {
      SessionStart: [
        hook('resume', `grep -qF ${shQuote(markerOf(sessionId))} ${shQuote(transcriptFile)} || ${cat}`),
        hook('compact', cat),
      ],
    },
  };
}

const settingsPath = (id) => path.join(DIR, `${id}.settings.json`);
const notePath = (id) => path.join(DIR, `${id}.note.json`);

function write({ sessionId, transcriptFile, wslDistro = '', ...info }) {
  if (!ID_RE.test(String(sessionId || ''))) throw new Error('session id 不正確');
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(notePath(sessionId), JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: buildNote({ sessionId, ...info }) },
  }));
  fs.writeFileSync(settingsPath(sessionId), JSON.stringify(buildSettings({
    sessionId,
    noteFile: toCliPath(notePath(sessionId), wslDistro),
    transcriptFile: toCliPath(transcriptFile, wslDistro),
  }), null, 1));
}

// 開分支後呼叫：蒐集後續回合數與狀態檔路徑並寫入說明；失敗只記錄，不影響開分支
async function writeForFork({ cwd = '', turns, fromId, ...info }) {
  try {
    const root = cwd ? await adr.findRepoRootAsync(cwd, { wslDistro: info.wslDistro }) : '';
    write({
      ...info,
      laterTurns: countLaterTurns(turns, fromId),
      stateFiles: root ? stateFile.listStateFiles(root).map(f => f.rel) : [],
    });
  } catch (e) {
    remove(info.sessionId);
    console.error('分支說明寫入失敗（不影響開分支）：', e.message);
  }
}

// 這個 session 若是帶說明的分支，回傳要給 --settings 的路徑；否則回傳空字串
function settingsFor(sessionId, wslDistro = '') {
  if (!ID_RE.test(String(sessionId || ''))) return '';
  const file = settingsPath(sessionId);
  return fs.existsSync(file) && fs.existsSync(notePath(sessionId)) ? toCliPath(file, wslDistro) : '';
}

function remove(sessionId) {
  if (!ID_RE.test(String(sessionId || ''))) return;
  for (const f of [settingsPath(sessionId), notePath(sessionId)]) {
    try { fs.unlinkSync(f); } catch { /* 不存在就略過 */ }
  }
}

module.exports = { buildNote, buildSettings, countLaterTurns, toCliPath, markerOf, isNoteRecord, write, writeForFork, settingsFor, remove, DIR };
