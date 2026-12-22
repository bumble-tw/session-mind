// B 方案：把「根 → 指定回合」這條路徑串流複製成一個新的 session 檔，原檔完全不動。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { isNoteRecord } = require('./branch-note');

function writeLine(ws, chunk) {
  if (ws.write(chunk)) return null;
  return new Promise((resolve, reject) => {
    const onDrain = () => { ws.off('error', onErr); resolve(); };
    const onErr = (err) => { ws.off('drain', onDrain); reject(err); };
    ws.once('drain', onDrain);
    ws.once('error', onErr);
  });
}

async function forkSession(state, turnId, existingTurns = null) {
  const sel = state.pathRecords(turnId, existingTurns);
  if (!sel) throw new Error('這個節點不能分岔');
  const newId = crypto.randomUUID();
  const file = path.join(path.dirname(state.file), newId + '.jsonl');

  const rs = fs.createReadStream(state.file, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input: rs, crlfDelay: Infinity });
  const ws = fs.createWriteStream(file, { encoding: 'utf8', flags: 'wx' });

  // 分支說明寫在該分支第一則訊息之前，會被歸到分岔點那一回合；從同一節點再開分支時不可夾帶兄弟分支的說明。
  // 因此遇到說明先暫存：後面還有對話才原樣寫出（保留歷史與快取），否則在結尾捨棄並接回 parentUuid。
  let held = [];
  const writeRecord = (r) => writeLine(ws, JSON.stringify(r) + '\n');

  let endSeen = false;
  try {
    for await (const line of rl) {
      if (!line || !line.includes('"uuid"')) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r.uuid || !sel.uuids.has(r.uuid)) continue;
      if (r.sessionId) r.sessionId = newId;
      if (r.session_id) r.session_id = newId;
      if (held.length && (r.type === 'user' || r.type === 'assistant')) {
        for (const h of held) await writeRecord(h);
        held = [];
      }
      if (held.length || isNoteRecord(r)) held.push(r);
      else {
        const p = writeRecord(r);
        if (p) await p;
      }
      if (r.uuid === sel.end) { endSeen = true; break; }
    }
    rl.close();
    rs.destroy();
    if (!endSeen) throw new Error('找不到該回合的最後一筆紀錄');
    const dropped = new Map();
    for (const h of held) {
      if (dropped.has(h.parentUuid)) h.parentUuid = dropped.get(h.parentUuid);
      if (isNoteRecord(h)) dropped.set(h.uuid, h.parentUuid || null);
      else await writeRecord(h);
    }

    let firstPrompt = null;
    for (const r of state.records.values()) {
      if (r.kind === 'prompt') { firstPrompt = r; break; }
    }
    const base = String(state.title || (firstPrompt && firstPrompt.text) || '分岔對話').replace(/^(⑂\s*)+/, '').split('\n')[0].slice(0, 60);
    const title = `⑂ ${base}`;
    const tailP = writeLine(ws, JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: newId }) + '\n');
    if (tailP) await tailP;

    await new Promise((resolve, reject) => {
      ws.once('finish', resolve);
      ws.once('error', reject);
      ws.end();
    });
    return { id: newId, file, title, project: path.basename(path.dirname(state.file)) };
  } catch (err) {
    try { rl.close(); } catch { /* ignore */ }
    try { rs.destroy(); } catch { /* ignore */ }
    try { ws.destroy(); } catch { /* ignore */ }
    try { await fs.promises.unlink(file); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = { forkSession };
