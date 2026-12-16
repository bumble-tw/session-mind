// 非同步檔案系統小工具：限制並行數的 map 與以目錄 mtime 為鍵的目錄清單快取。
// 用途：知識卡／ADR 清單在請求路徑上不可使用同步 fs（WSL UNC 路徑可能卡住事件迴圈數秒）。
'use strict';
const fsp = require('fs').promises;

// 以最多 limit 個並行 worker 依序處理 items，結果順序與輸入相同
async function mapLimit(items, limit, fn) {
  const list = Array.from(items || []);
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  };
  const n = Math.max(1, Math.min(limit || 1, list.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

// 讀取目錄項目；目錄 mtime 未變時直接回傳快取（新增／刪除／改名檔案都會改變目錄 mtime）
// cache: Map(dir -> { mtimeMs, entries })；entries: [{ name, isFile, isDir }]；目錄不存在回傳 null
async function readDirCached(cache, dir) {
  let st;
  try { st = await fsp.stat(dir); } catch { cache.delete(dir); return null; }
  if (!st.isDirectory()) { cache.delete(dir); return null; }
  const hit = cache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.entries;
  let ents;
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return null; }
  const entries = ents.map(d => ({ name: d.name, isFile: d.isFile(), isDir: d.isDirectory() }));
  cache.set(dir, { mtimeMs: st.mtimeMs, entries });
  return entries;
}

// 檔案解析快取：stat 後 mtime/size 未變則沿用上次解析結果，否則重新讀檔並 parse
// cache: Map(filePath -> { mtimeMs, size, value })；超過 maxBytes 或讀取失敗回傳 null
async function readParsedCached(cache, filePath, parse, { maxBytes = Infinity } = {}) {
  let st;
  try { st = await fsp.stat(filePath); } catch { cache.delete(filePath); return null; }
  if (st.size > maxBytes) return null;
  const hit = cache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return { value: hit.value, st };
  let raw;
  try { raw = await fsp.readFile(filePath, 'utf8'); } catch { return null; }
  const value = parse(raw);
  cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
  return { value, st };
}

module.exports = { mapLimit, readDirCached, readParsedCached };
