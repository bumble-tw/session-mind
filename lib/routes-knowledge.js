// 知識卡（Obsidian Vault）、ADR 唯讀掛載、設定管理與多名詞探索分支的 HTTP 路由模組。
// 獨立於 server.js，避免核心伺服器單檔持續膨脹。
'use strict';
const path = require('path');
const fs = require('fs');
const config = require('./config');
const vault = require('./vault');
const adr = require('./adr');
const adrZh = require('./adr-zh');
const projectLinks = require('./project-links');
const wsl = require('./wsl');
const explore = require('./explore');
const annotations = require('./annotations');
const archify = require('./archify');
const summaries = require('./summaries');
const { forkSession } = require('./fork');
const branchNote = require('./branch-note');

const CONCEPT_DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    oneLiner: { type: 'string' },
    howItWorks: { type: 'string' },
    nextSteps: { type: 'array', items: { type: 'string' } },
    selfTestQ: { type: 'string' },
    selfTestA: { type: 'string' },
    whyItExists: { type: 'string' },
    companyScenarios: { type: 'string' },
    extraSelfTest: {
      type: 'array',
      items: {
        type: 'object',
        properties: { q: { type: 'string' }, a: { type: 'string' } },
      },
    },
    related: { type: 'array', items: { type: 'string' } },
    tags: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'oneLiner'],
};

function createKnowledgeRouter(deps) {
  const {
    json,
    readBody,
    isLocalOrigin,
    buildGroup,
    turnDetail,
    getGroupCwdAndSource,
    invalidateGroup,
    notifyGroupStreams,
    ID_RE,
  } = deps;

  function requireLocalWrite(req, res) {
    if (!isLocalOrigin(req, true)) {
      json(res, 403, { error: 'forbidden' });
      return false;
    }
    return true;
  }

  // 會消耗 token 的動作：除了本機 Origin，另要求與 server.js allowAction 相同的自訂標頭與 JSON content-type
  function requireLocalAction(req, res) {
    const hdr = req.headers['x-session-mind'] === '1' || req.headers['x-claude-tree'] === '1';
    const isJson = String(req.headers['content-type'] || '').startsWith('application/json');
    if (!isLocalOrigin(req, true) || !hdr || !isJson) {
      json(res, 403, { error: 'forbidden' });
      return false;
    }
    return true;
  }

  function requireLocalRead(req, res) {
    if (!isLocalOrigin(req, false)) {
      json(res, 403, { error: 'forbidden' });
      return false;
    }
    return true;
  }

  async function collectBranchPlainText(key, turnId, scope = 'branch') {
    const built = await buildGroup(key, { includePayload: false });
    const a = built.a;
    // 若目標是探索子節點，直接使用其背景＋解釋內容
    const expNode = explore.get(turnId);
    if (expNode) {
      return {
        source: expNode.source || 'claude',
        cwd: built.cwd || '',
        wslDistro: built.wslDistro || '',
        archifyDiagrams: [],
        text: [
          `名詞：${expNode.term}`,
          expNode.seedContext ? `背景脈絡：\n${expNode.seedContext}` : '',
          expNode.summary ? `一句話定位：${expNode.summary}` : '',
          expNode.explanation ? `詳細解析：\n${expNode.explanation}` : '',
        ].filter(Boolean).join('\n\n'),
      };
    }
    const turn = a.turns.get(turnId);
    if (!turn) throw Object.assign(new Error('找不到目標節點'), { code: 404 });
    const forkedIds = new Set();
    for (const n of (a.out || [])) {
      if (n && n.forkedBranch) forkedIds.add(n.id);
    }
    const ids = scope === 'branch'
      ? summaries.collectBranchTurnIds(a.turns, turnId, { forkedIds })
      : [turnId];
    const parts = [];
    const archifyDiagrams = [];
    const idSet = new Set(ids);
    for (const n of (a.out || [])) {
      if (n && n.kind === 'diagram' && n.filePath && idSet.has(n.parent)) {
        archifyDiagrams.push({ id: n.id, title: n.text || path.basename(n.filePath), filePath: n.filePath });
      }
    }
    for (const id of ids) {
      const d = turnDetail(a.turns, id, { includeChildren: false });
      if (!d) continue;
      const q = (d.text || '').trim();
      const ans = (d.items || [])
        .filter(it => it && it.t === 'text' && it.text)
        .map(it => it.text.trim())
        .join('\n');
      parts.push(`[使用者]\n${q}\n\n[AI 回覆]\n${ans.slice(0, 4000)}`);
    }
    const meta = await getGroupCwdAndSource(key);
    return {
      source: meta.source || 'claude',
      cwd: meta.cwd || '',
      wslDistro: meta.wslDistro || '',
      archifyDiagrams,
      text: parts.join('\n\n---\n\n'),
    };
  }

  // 解析 ADR 所在 repo 的 WSL distro（未指定時自動探測）與使用者自訂 ADR 目錄
  // 探測結果快取：cwd -> { at, distro }（UNC 路徑的存在檢查很慢，切換群組時不重複探測）
  const adrDistroCache = new Map();
  const ADR_DISTRO_TTL_MS = 5 * 60 * 1000;
  async function probeWslDistro(cwd) {
    const hit = adrDistroCache.get(cwd);
    // 找不到時只快取 30 秒（distro 可能剛啟動）
    if (hit && Date.now() - hit.at < (hit.distro ? ADR_DISTRO_TTL_MS : 30 * 1000)) return hit.distro;
    const distros = await wsl.listWslDistros();
    // 各 distro 平行以 fs.promises 探測，依原順序取第一個存在者
    const found = await Promise.all(distros.map(d =>
      fs.promises.access(adr.toFsPath(cwd, d)).then(() => true, () => false)));
    const distro = distros[found.indexOf(true)] || '';
    adrDistroCache.set(cwd, { at: Date.now(), distro });
    if (adrDistroCache.size > 50) adrDistroCache.delete(adrDistroCache.keys().next().value);
    return distro;
  }

  async function resolveAdrCtx(cwd, wslDistroIn) {
    let wslDistro = String(wslDistroIn || '');
    if (!wslDistro && process.platform === 'win32' && cwd.startsWith('/') && !wsl.wslToWinPath(cwd)) {
      wslDistro = await probeWslDistro(cwd);
    }
    const repoRoot = await adr.findRepoRootAsync(cwd, { wslDistro });
    const manualOverride = config.getAdrOverride(repoRoot);
    // 優先序：使用者手動指定 > AI 偵測並記住的 ADR 資料夾 > adr.js 內建候選路徑
    const linked = projectLinks.get(repoRoot);
    const linkedAdrDir = (linked && linked.adrDir) || '';
    return { wslDistro, overrideDir: manualOverride || linkedAdrDir, manualOverride, linkedAdrDir };
  }

  async function resolveWslDistro(cwd, wslDistroIn) {
    let wslDistro = String(wslDistroIn || '');
    if (!wslDistro && process.platform === 'win32' && cwd.startsWith('/') && !wsl.wslToWinPath(cwd)) {
      wslDistro = await probeWslDistro(cwd);
    }
    return wslDistro;
  }

  async function handleRequest(req, res, url) {
    const p = url.pathname;

    try {
      // ---- 設定 API ----
      if (p === '/api/settings') {
        if (req.method === 'GET') {
          if (!requireLocalRead(req, res)) return true;
          json(res, 200, config.getAll());
          return true;
        }
        if (req.method === 'POST') {
          if (!requireLocalWrite(req, res)) return true;
          const body = await readBody(req);
          const updated = config.update(body || {});
          json(res, 200, { ok: true, settings: updated });
          return true;
        }
      }

      // ---- Obsidian Vault 知識卡 API ----
      if (p === '/api/vault/concepts' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const vaultDir = config.getObsidianVault();
        const projectHint = url.searchParams.get('project') || '';
        const cwd = url.searchParams.get('cwd') || '';
        const notesP = (async () => {
          if (!cwd) return [];
          const wd = await resolveWslDistro(cwd, url.searchParams.get('wslDistro'));
          const { entry } = await projectLinks.lookup(cwd, { wslDistro: wd });
          return entry ? projectLinks.listNotes(entry) : [];
        })().catch(() => []);
        const [list, projectMaps, projectNotes] = await Promise.all([
          vault.listConcepts(vaultDir, { projectHint }),
          vaultDir ? vault.listProjectMaps(vaultDir, projectHint) : [],
          notesP,
        ]);
        json(res, 200, { ...list, projectMaps, projectNotes, cardPasteMode: config.getAll().cardPasteMode });
        return true;
      }

      if (p === '/api/vault/concept' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const vaultDir = config.getObsidianVault();
        const name = url.searchParams.get('name') || '';
        const folder = url.searchParams.get('folder') || '';
        const card = vault.getConcept(vaultDir, name, { folder });
        json(res, 200, { ok: true, card });
        return true;
      }

      if (p === '/api/vault/review' && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const body = await readBody(req);
        const vaultDir = config.getObsidianVault();
        const out = vault.markReviewed(vaultDir, body && body.name, { folder: body && body.folder });
        json(res, 200, out);
        return true;
      }

      if (p === '/api/vault/status' && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const body = await readBody(req);
        const vaultDir = config.getObsidianVault();
        const out = vault.setStatus(vaultDir, body && body.name, body && body.status, { folder: body && body.folder });
        json(res, 200, out);
        return true;
      }

      if (p === '/api/vault/rename' && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const body = await readBody(req);
        const vaultDir = config.getObsidianVault();
        const out = vault.renameConcept(vaultDir, body && body.name, body && body.newName, { folder: body && body.folder });
        json(res, 200, out);
        return true;
      }

      if (p === '/api/vault/interactive' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const vaultDir = config.getObsidianVault();
        const file = url.searchParams.get('file') || '';
        const mode = url.searchParams.get('mode') || 'embed';
        const resolved = vault.resolveInteractiveHtml(vaultDir, file);
        const html = mode === 'open' ? resolved.html : archify.prepareEmbedHtml(resolved.html);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          // 獨立開啟（mode=open）也 sandbox 且不給 allow-same-origin，避免筆記庫 HTML 同源呼叫本機 API
          'Content-Security-Policy': 'sandbox allow-scripts allow-downloads allow-popups allow-forms allow-modals',
        });
        res.end(html);
        return true;
      }

      if (p === '/api/vault/project-map' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const vaultDir = config.getObsidianVault();
        const file = url.searchParams.get('file') || '';
        const mode = url.searchParams.get('mode') || 'embed';
        const resolved = vault.resolveProjectMapHtml(vaultDir, file);
        const html = mode === 'open' ? resolved.html : archify.prepareEmbedHtml(resolved.html);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          // 獨立開啟（mode=open）也 sandbox 且不給 allow-same-origin，避免筆記庫 HTML 同源呼叫本機 API
          'Content-Security-Policy': 'sandbox allow-scripts allow-downloads allow-popups allow-forms allow-modals',
        });
        res.end(html);
        return true;
      }

      if (p === '/api/vault/glossary' && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const body = await readBody(req);
        const vaultDir = config.getObsidianVault();
        const out = vault.appendGlossary(vaultDir, body || {});
        json(res, 200, out);
        return true;
      }

      if (p === '/api/vault/todo' && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const body = await readBody(req);
        const vaultDir = config.getObsidianVault();
        const out = vault.appendTodoOrQuestion(vaultDir, body || {});
        json(res, 200, out);
        return true;
      }

      if (p === '/api/vault/save' && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const body = await readBody(req);
        const vaultDir = config.getObsidianVault();
        const draft = (body && body.draft) || {};
        const rawTitle = String(draft.title || '').trim();
        const cleanTitle = vault.sanitizeCardFilename(rawTitle);
        if (!cleanTitle) throw Object.assign(new Error('請輸入知識卡標題'), { code: 400 });
        const aliases = vault.normalizeAliases([rawTitle, ...(Array.isArray(draft.aliases) ? draft.aliases : [])], cleanTitle);
        const folder = (body && body.folder) === 'concepts' ? 'concepts' : 'inbox';
        const md = draft.markdown
          ? String(draft.markdown)
          : vault.renderInboxMarkdown({ ...draft, title: cleanTitle, aliases }, { source: 'Session Mind' });
        const saved = vault.writeConceptCard(vaultDir, { ...draft, title: cleanTitle, aliases, markdown: md }, {
          updateExisting: false,
          folder,
          source: 'Session Mind',
        });
        json(res, 200, saved);
        return true;
      }

      // ---- 專案關聯資料夾（AI 偵測技能／知識卡／ADR 資料夾，依 repo 記住） ----
      if (p === '/api/project-links' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const cwd = url.searchParams.get('cwd') || '';
        if (!cwd) { json(res, 200, { repoRoot: '', status: 'none', entry: null }); return true; }
        const wd = await resolveWslDistro(cwd, url.searchParams.get('wslDistro'));
        json(res, 200, { ...(await projectLinks.lookup(cwd, { wslDistro: wd })), wslDistro: wd });
        return true;
      }

      // { cwd, wslDistro, force }：已有紀錄且非 force 時直接回傳，不呼叫 AI
      if (p === '/api/project-links/detect' && req.method === 'POST') {
        if (!requireLocalAction(req, res)) return true;
        const body = (await readBody(req)) || {};
        const cwd = String(body.cwd || '');
        if (!cwd) throw Object.assign(new Error('缺少 cwd'), { code: 400 });
        const wd = await resolveWslDistro(cwd, body.wslDistro);
        const entry = await projectLinks.detect(cwd, { wslDistro: wd, force: body.force === true });
        json(res, 200, { ok: true, entry });
        return true;
      }

      if (p === '/api/project-links/note' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const cwd = url.searchParams.get('cwd') || '';
        const wd = await resolveWslDistro(cwd, url.searchParams.get('wslDistro'));
        const { entry } = await projectLinks.lookup(cwd, { wslDistro: wd });
        if (!entry) throw Object.assign(new Error('此專案尚未偵測關聯資料夾'), { code: 404 });
        const note = projectLinks.getNote(entry, url.searchParams.get('id') || '');
        const body = String(note.body || '').trim();
        note.pathText = `請參考專案筆記「${note.title}」：${note.filePath}`;
        note.compactText = `【專案筆記：${note.title}】（${note.filePath}）\n${body.length > 6000 ? body.slice(0, 6000) + '\n…（以下省略，完整內容請讀取上述檔案）' : body}`;
        json(res, 200, { ok: true, note });
        return true;
      }

      // ---- 專案 ADR 唯讀 API ----
      if (p === '/api/adr/list' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const cwd = url.searchParams.get('cwd') || '';
        const { wslDistro, overrideDir, manualOverride, linkedAdrDir } = await resolveAdrCtx(cwd, url.searchParams.get('wslDistro'));
        const list = await adr.listAdrs(cwd, { overrideDir, wslDistro });
        // 附上已快取的中文摘要（不觸發生成）
        for (const it of list.adrs) {
          const zh = adrZh.cachedFor(it);
          it.zh = zh ? { title: zh.title, tldr: zh.tldr, hasFull: zh.hasFull } : null;
        }
        json(res, 200, { ...list, overrideDir: manualOverride, linkedAdrDir, wslDistro, zhAutoSummary: config.getAll().adrZhAutoSummary });
        return true;
      }

      if (p === '/api/adr/get' && req.method === 'GET') {
        if (!requireLocalRead(req, res)) return true;
        const cwd = url.searchParams.get('cwd') || '';
        const rel = url.searchParams.get('rel') || '';
        const { wslDistro, overrideDir } = await resolveAdrCtx(cwd, url.searchParams.get('wslDistro'));
        const item = adr.getAdr(cwd, rel, { overrideDir, wslDistro });
        const zh = adrZh.cachedFor(item);
        item.zh = zh ? { title: zh.title, tldr: zh.tldr, markdown: zh.hasFull ? zh.markdown : '' } : null;
        json(res, 200, { ok: true, adr: item });
        return true;
      }

      // ---- ADR 繁體中文層（快取於 ~/.session-mind/adr-zh.json，絕不改動 ADR 原檔） ----
      // 批次產生中文標題＋一句話摘要：{ cwd, wslDistro, relPaths: [...] }
      if (p === '/api/adr/zh/summary' && req.method === 'POST') {
        if (!requireLocalAction(req, res)) return true;
        const body = (await readBody(req)) || {};
        const cwd = String(body.cwd || '');
        const relPaths = Array.isArray(body.relPaths)
          ? [...new Set(body.relPaths.map(r => String(r || '').trim()).filter(Boolean))].slice(0, 50)
          : [];
        if (!relPaths.length) throw Object.assign(new Error('缺少 relPaths'), { code: 400 });
        const { wslDistro, overrideDir } = await resolveAdrCtx(cwd, body.wslDistro);
        const items = {};
        const errors = {};
        // 併發上限由 adr-zh 模組統一控管（同時最多 2 個 CLI）
        await Promise.all(relPaths.map(async (rel) => {
          try {
            const item = adr.getAdr(cwd, rel, { overrideDir, wslDistro });
            const s = await adrZh.ensureSummary(item, { wslDistro });
            items[rel] = { title: s.title, tldr: s.tldr, cached: s.cached };
          } catch (err) {
            errors[rel] = String((err && err.message) || err).slice(0, 240);
          }
        }));
        json(res, 200, { ok: true, items, errors });
        return true;
      }

      // 全文中文翻譯（已快取則直接回傳）：{ cwd, wslDistro, rel }
      if (p === '/api/adr/zh/full' && req.method === 'POST') {
        if (!requireLocalAction(req, res)) return true;
        const body = (await readBody(req)) || {};
        const cwd = String(body.cwd || '');
        const rel = String(body.rel || '');
        const { wslDistro, overrideDir } = await resolveAdrCtx(cwd, body.wslDistro);
        const item = adr.getAdr(cwd, rel, { overrideDir, wslDistro });
        // 中文標題摘要順帶補齊（便宜）；失敗不影響全文翻譯
        const sumP = adrZh.ensureSummary(item, { wslDistro }).catch(() => null);
        const full = await adrZh.ensureFull(item, { wslDistro });
        const s = await sumP;
        json(res, 200, {
          ok: true,
          rel,
          zh: { title: (s && s.title) || '', tldr: (s && s.tldr) || '', markdown: full.markdown },
          cached: full.cached,
        });
        return true;
      }

      // ---- 群組動作：知識卡／ADR 連線、收錄至 Obsidian、多名詞探索 ----
      const gm = p.match(/^\/api\/group\/([^/]+)\/(card-link|adr-link|explore-plan|explore|explore-delete|vault-draft|vault-save)$/);
      if (gm && req.method === 'POST') {
        if (!requireLocalWrite(req, res)) return true;
        const key = decodeURIComponent(gm[1]);
        const action = gm[2];
        if (!ID_RE.test(key)) {
          json(res, 400, { error: 'bad key' });
          return true;
        }
        const body = await readBody(req);

        if (action === 'card-link') {
          const turnId = String((body && body.turnId) || '').trim();
          const cardName = String((body && body.card) || '').trim();
          const unlink = !!(body && body.unlink);
          const r = annotations.setCardLink(turnId, cardName, { unlink, groupKey: key });
          invalidateGroup(key);
          notifyGroupStreams(key);
          json(res, 200, { ok: true, changed: r.changed, ann: r.ann });
          return true;
        }

        if (action === 'adr-link') {
          const turnId = String((body && body.turnId) || '').trim();
          const adrRel = String((body && body.adr) || '').trim();
          const unlink = !!(body && body.unlink);
          const r = annotations.setAdrLink(turnId, adrRel, { unlink, groupKey: key });
          invalidateGroup(key);
          notifyGroupStreams(key);
          json(res, 200, { ok: true, changed: r.changed, ann: r.ann });
          return true;
        }

        if (action === 'explore-plan') {
          const turnId = String((body && body.turnId) || '').trim();
          const terms = body && body.terms;
          const built = await buildGroup(key, { includePayload: false });
          const turn = (built.a.out || []).find(n => n.id === turnId) || built.a.turns.get(turnId) || null;
          const meta = await getGroupCwdAndSource(key);
          const plan = explore.planExploration({
            vaultDir: config.getObsidianVault(),
            terms,
            turn,
            source: meta.source || 'claude',
          });
          json(res, 200, { ok: true, plan });
          return true;
        }

        if (action === 'explore') {
          const turnId = String((body && body.turnId) || '').trim();
          const terms = explore.normalizeTerms(body && body.terms);
          const strategy = (body && body.strategy) === 'fork' ? 'fork' : 'seed';
          if (!turnId || !ID_RE.test(turnId)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
          if (!terms.length) throw Object.assign(new Error('請至少輸入一個名詞'), { code: 400 });

          if (strategy === 'fork') {
            const built = await buildGroup(key, { includePayload: false });
            const meta = await getGroupCwdAndSource(key);
            if (meta.source !== 'claude' || !built.forkStateForTurn) {
              throw Object.assign(new Error('此對話來源不支援直接 Fork，請改用「精煉 Seed」策略'), { code: 400 });
            }
            const state = built.forkStateForTurn(turnId);
            if (!state) throw Object.assign(new Error('這個節點無法分岔'), { code: 400 });
            const forked = [];
            for (const term of terms) {
              const f = await forkSession(state, turnId, built.a.turns);
              const fromTurn = built.a.turns.get(turnId);
              await branchNote.writeForFork({
                sessionId: f.id,
                transcriptFile: f.file,
                wslDistro: wsl.detectWslDistroFromPath(f.file),
                cwd: state.launchCwd,
                turns: built.a.turns,
                fromId: turnId,
                anchor: (fromTurn && (fromTurn.summaryText || fromTurn.text)) || '',
                purpose: `弄懂「${term}」在本專案中的角色與運作方式`,
              });
              forked.push({
                term,
                sessionId: f.id,
                title: f.title,
                prompt: `請針對「${term}」詳細解釋它在本專案中的角色、前因後果、運作方式與相關程式碼位置。`,
              });
            }
            invalidateGroup(key);
            notifyGroupStreams(key);
            json(res, 200, { ok: true, strategy: 'fork', forked });
            return true;
          }

          const ctx = await collectBranchPlainText(key, turnId, 'branch');
          const created = await explore.runSeedExploration({
            groupKey: key,
            parentTurnId: turnId,
            terms,
            branchText: ctx.text,
            source: ctx.source,
            cwd: ctx.cwd,
            wslDistro: ctx.wslDistro,
            spawnStructuredCli: summaries.spawnStructuredCli,
            tryParseJson: summaries.tryParseJsonObject,
            onUpdate: () => {
              invalidateGroup(key);
              notifyGroupStreams(key);
            },
          });
          json(res, 200, { ok: true, strategy: 'seed', items: created });
          return true;
        }

        if (action === 'explore-delete') {
          const expId = String((body && body.id) || '').trim();
          const removed = explore.remove(expId);
          invalidateGroup(key);
          notifyGroupStreams(key);
          json(res, 200, { ok: true, removed });
          return true;
        }

        if (action === 'vault-draft') {
          const turnId = String((body && body.turnId) || '').trim();
          const scope = (body && body.scope) === 'turn' ? 'turn' : 'branch';
          const explicitTitle = String((body && body.title) || '').trim();
          const customDirection = String((body && body.direction) || '').trim();
          const existingName = String((body && body.existingName) || '').trim();
          const targetFolder = (body && body.folder) === 'concepts' ? 'concepts' : 'inbox';
          const vaultDir = config.getObsidianVault();
          if (!vaultDir) throw Object.assign(new Error('請先設定 Obsidian Vault 路徑'), { code: 400 });
          const existingCard = existingName ? vault.getConcept(vaultDir, existingName) : null;
          const ctx = await collectBranchPlainText(key, turnId, scope);
          const prompt = await vault.buildConceptDraftPrompt({
            vaultDir,
            branchText: ctx.text,
            customDirection: [explicitTitle ? `指定卡片標題：${explicitTitle}` : '', customDirection].filter(Boolean).join('\n'),
            existingCard,
          });
          const mock = process.env.SESSION_MIND_SUMMARY_MOCK === '1';
          let draft;
          if (mock) {
            draft = existingCard
              ? {
                title: existingCard.title,
                oneLiner: existingCard.oneLiner || '模擬更新的一句話定位',
                whyItExists: '解決跨模組協調的痛點與邊界條件。',
                companyScenarios: '在公司專案中用於核心管線流程，注意環境變數一致性。',
                extraSelfTest: [{ q: '何時不該使用此機制？', a: '當單純批次任務不需要事件驅動時。' }],
                related: existingCard.related || [],
                tags: existingCard.tags || ['mock'],
              }
              : {
                title: explicitTitle ? explicitTitle.slice(0, 60) : (customDirection ? customDirection.slice(0, 30) : '新概念知識卡'),
                oneLiner: '從對話支線濃縮出的核心定位與使用時機。',
                howItWorks: '輸入 → 核心處理流程 → 輸出給下游模組。',
                nextSteps: ['#待查 進一步確認實作檔案位置'],
                selfTestQ: '這個機制主要解決什麼問題？',
                selfTestA: '統一脈絡與介面規範。',
                related: [],
                tags: ['入職'],
              };
          } else {
            const resCli = await summaries.spawnStructuredCli({
              source: ctx.source,
              prompt,
              cwd: ctx.cwd,
              wslDistro: ctx.wslDistro,
              schema: CONCEPT_DRAFT_SCHEMA,
              parse: (stdout) => ({ data: vault.parseConceptDraftOutput(stdout, summaries.tryParseJsonObject) }),
              label: existingCard ? '擴充知識卡' : '起草知識卡',
            });
            draft = (resCli && resCli.data) || resCli;
          }
          if (existingCard) {
            draft.title = existingCard.title;
            if (customDirection) {
              const baseAliases = Array.isArray(draft.aliases) ? draft.aliases : [];
              draft.aliases = vault.normalizeAliases([customDirection, ...baseAliases], draft.title);
            }
          } else if (explicitTitle) {
            // 新建卡片時，使用者若有填標題就直接採用為檔名（只清理非法檔名字元），不再讓 AI 自行改名；
            // 若原輸入含問號等被清理的字元，額外保留進 aliases 方便在 smind 與 Obsidian 搜尋。
            const userTitle = vault.sanitizeCardFilename(explicitTitle);
            if (userTitle) {
              draft.title = userTitle;
              const baseAliases = Array.isArray(draft.aliases) ? draft.aliases : [];
              draft.aliases = vault.normalizeAliases([explicitTitle, ...baseAliases], userTitle);
            }
          }
          const previewMarkdown = existingCard
            ? ''
            : vault.renderSeedlingMarkdown(draft, {
              source: `Session Mind 對話 ${key}`,
              interactiveFile: '',
            });
          json(res, 200, {
            ok: true,
            draft,
            previewMarkdown,
            updateExisting: !!existingCard,
            folder: existingCard ? existingCard.folder : targetFolder,
            archifyDiagrams: ctx.archifyDiagrams,
          });
          return true;
        }

        if (action === 'vault-save') {
          const vaultDir = config.getObsidianVault();
          const draft = (body && body.draft) || {};
          const updateExisting = !!(body && body.updateExisting);
          const folder = (body && body.folder) === 'inbox' ? 'inbox' : 'concepts';
          const archifyId = String((body && body.archifyDiagramId) || '').trim();
          let archifySourcePath = '';
          if (archifyId) {
            const built = await buildGroup(key, { includePayload: false });
            const dNode = built.a.turns.get(archifyId);
            if (dNode && dNode.kind === 'diagram' && dNode.filePath) archifySourcePath = dNode.filePath;
          }
          if (body && body.directCapture) {
            const rawTitle = String(draft.title || '').trim();
            const cleanTitle = vault.sanitizeCardFilename(rawTitle);
            if (!cleanTitle) throw Object.assign(new Error('請輸入知識卡標題'), { code: 400 });
            const turnId = String((body && body.turnId) || '').trim();
            const scope = (body && body.scope) === 'turn' ? 'turn' : 'branch';
            let rawText = '';
            if (turnId) {
              const ctx = await collectBranchPlainText(key, turnId, scope);
              rawText = ctx.text || '';
            }
            const aliases = vault.normalizeAliases([rawTitle, ...(Array.isArray(draft.aliases) ? draft.aliases : [])], cleanTitle);
            const md = draft.markdown
              ? String(draft.markdown)
              : vault.renderInboxMarkdown({ ...draft, title: cleanTitle, aliases }, { source: `Session Mind 對話 ${key}`, rawText });
            const saved = vault.writeConceptCard(vaultDir, { ...draft, title: cleanTitle, aliases, markdown: md }, {
              updateExisting: false,
              folder: 'inbox',
              source: `Session Mind 對話 ${key}`,
              archifySourcePath,
            });
            json(res, 200, saved);
            return true;
          }
          const saved = vault.writeConceptCard(vaultDir, draft, {
            updateExisting,
            folder,
            source: `Session Mind 對話 ${key}`,
            archifySourcePath,
          });
          json(res, 200, saved);
          return true;
        }
      }

      return false;
    } catch (err) {
      const code = (err && err.code && Number.isInteger(err.code) && err.code >= 400 && err.code < 600) ? err.code : 500;
      json(res, code, { error: String((err && err.message) || '內部錯誤') });
      return true;
    }
  }

  return { handleRequest };
}

module.exports = { createKnowledgeRouter };
