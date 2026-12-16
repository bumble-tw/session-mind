// Session Mind 知識卡（Obsidian Vault）、ADR 唯讀掛載與多名詞探索前端模組
// 獨立於 app.js，透過 window.SMBridge 與核心畫布／終端機互動。
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const kn = {
    activeTab: null, // null | 'cards' | 'adr'
    vaultDir: '',
    pasteMode: 'compact', // 'compact' | 'path'
    cards: [],
    projectMaps: [],
    projectNotes: [],           // AI 偵測到的專案筆記資料夾中的 .md（project-links）
    links: { repoRoot: '', status: 'none', entry: null, error: '', cwd: '' }, // 目前專案的關聯資料夾紀錄
    cardsLoaded: false,
    cardsError: '',
    adrs: [],
    adrRepoRoot: '',
    adrRepoName: '',
    adrRelDir: '',
    adrOverrideDir: '',
    adrLoadedCwd: null,
    adrWslDistro: '',
    adrZhAuto: false,           // 設定：開啟 ADR 頁籤時自動產生中文摘要
    zhJob: null,                // { done, total, failed } 批次產生中文摘要進度
    zhAutoFailed: new Set(),    // 自動產生失敗的 relPath（本次頁面期間不再自動重試）
    zhTranslating: new Set(),   // 正在全文翻譯中的 relPath
    search: '',
    statusFilter: 'all',
    readerHistory: [],
    readerCurrent: null, // { kind: 'card'|'adr', data }
    captureTurnId: null,
    captureDraft: null,
    captureIntent: 'inbox',     // 'inbox' | 'extend' | 'glossary' | 'todo'
    captureAiMode: false,       // inbox 下改走「用 AI 整理成正式卡」（Concepts/）
    exploreTurnId: null,
    exploreRecommended: '',     // 探索評估建議的策略（seed | fork）
    lastGroupKey: '',
  };

  function bridge() { return window.SMBridge || null; }
  function esc(s) {
    const b = bridge();
    if (b && b.esc) return b.esc(s);
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function ico(name, cls = 'ico-xs') {
    const b = bridge();
    return (b && b.ico) ? b.ico(name, cls) : '';
  }
  function toast(msg, ms = 3200) {
    const b = bridge();
    if (b && b.toast) b.toast(msg, ms);
  }
  async function apiGet(url) {
    const r = await fetch(url, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  async function apiPost(url, body) {
    const b = bridge();
    if (b && b.post) return b.post(url, body);
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Mind': '1' },
      body: JSON.stringify(body || {}),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }

  function currentCwd() {
    const b = bridge();
    const st = b ? b.getState() : null;
    return (st && st.tree && st.tree.cwd) || (st && st.current && st.current.cwd) || '';
  }
  function currentWslDistro() {
    const b = bridge();
    const st = b ? b.getState() : null;
    return (st && st.tree && st.tree.wslDistro) || (st && st.current && st.current.wslDistro) || '';
  }
  // ADR 狀態的中文顯示（CSS class 仍以原始英文狀態為鍵）
  const ADR_STATUS_ZH = {
    confirmed: '已確認',
    observing: '觀察中',
    accepted: '已採納',
    proposed: '提議中',
    deprecated: '已棄用',
    superseded: '已取代',
    general: '一般',
  };
  function adrStatusLabel(status) {
    const s = String(status || '');
    return ADR_STATUS_ZH[s.toLowerCase()] || s;
  }

  // 閱讀器語言偏好（中／英），記在 localStorage；讀寫失敗時退回預設「中」
  const READER_LANG_KEY = 'sm.adrReaderLang';
  function getReaderLangPref() {
    try { return localStorage.getItem(READER_LANG_KEY) === 'en' ? 'en' : 'zh'; } catch { return 'zh'; }
  }
  function setReaderLangPref(v) {
    try { localStorage.setItem(READER_LANG_KEY, v === 'en' ? 'en' : 'zh'); } catch { /* ignore */ }
  }

  function currentRepoHint() {
    const cwd = currentCwd();
    if (!cwd) return '';
    const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function updateTabButtons() {
    const cardBtn = $('cardToggle');
    const adrBtn = $('adrToggle');
    if (!cardBtn || !adrBtn) return;
    const isCards = kn.activeTab === 'cards';
    const isAdr = kn.activeTab === 'adr';
    cardBtn.classList.toggle('is-active', isCards);
    adrBtn.classList.toggle('is-active', isAdr);
    cardBtn.setAttribute('aria-expanded', String(isCards));
    adrBtn.setAttribute('aria-expanded', String(isAdr));
    const chev = (on) => (on ? ico('chevron-up', 'ico-xs') : '');
    cardBtn.innerHTML = `${ico('book-open', 'ico-xs')}<span>知識卡</span><span class="concl-cnt">${(kn.cards.length + kn.projectNotes.length) || ''}</span>${chev(isCards)}`;
    adrBtn.innerHTML = `${ico('shield', 'ico-xs')}<span>ADR</span><span class="concl-cnt">${kn.adrs.length || ''}</span>${chev(isAdr)}`;
    const body = $('knowledgeBody');
    const conclBody = $('conclBody');
    const drawer = $('conclDrawer');
    if (body && conclBody && drawer) {
      if (isCards || isAdr) {
        conclBody.classList.add('hidden');
        conclBody.style.display = 'none';
        body.classList.remove('hidden');
        body.style.display = 'flex';
        drawer.classList.add('open', 'tab-knowledge');
      } else {
        const wasKnowledge = drawer.classList.contains('tab-knowledge');
        body.classList.add('hidden');
        body.style.display = 'none';
        conclBody.classList.remove('hidden');
        conclBody.style.display = '';
        drawer.classList.remove('tab-knowledge');
        if (wasKnowledge) drawer.classList.remove('open');
      }
    }
  }

  async function loadConcepts({ force = false } = {}) {
    if (kn.cardsLoaded && !force) return;
    try {
      const hint = currentRepoHint();
      const d = await apiGet(`/api/vault/concepts?project=${encodeURIComponent(hint)}&cwd=${encodeURIComponent(currentCwd())}&wslDistro=${encodeURIComponent(currentWslDistro())}`);
      kn.projectNotes = Array.isArray(d.projectNotes) ? d.projectNotes : [];
      kn.vaultDir = d.vaultDir || '';
      kn.cards = Array.isArray(d.cards) ? d.cards : [];
      kn.projectMaps = Array.isArray(d.projectMaps) ? d.projectMaps : [];
      kn.cardsError = d.ok ? '' : (d.error || '');
      kn.pasteMode = d.cardPasteMode === 'path' ? 'path' : 'compact';
      kn.cardsLoaded = true;
      syncPasteModeBtn();
      updateTabButtons();
      if (kn.activeTab === 'cards') renderKnowledgeList();
    } catch (err) {
      kn.cardsError = err.message;
      if (kn.activeTab === 'cards') renderKnowledgeList();
    }
  }

  async function loadAdrs({ force = false } = {}) {
    const cwd = currentCwd();
    if (!force && kn.adrLoadedCwd === cwd) return;
    kn.adrLoadedCwd = cwd;
    if (!cwd) {
      kn.adrs = [];
      kn.adrRepoRoot = '';
      kn.adrRepoName = '';
      kn.adrRelDir = '';
      updateTabButtons();
      if (kn.activeTab === 'adr') renderKnowledgeList();
      return;
    }
    try {
      const wd = currentWslDistro();
      const d = await apiGet(`/api/adr/list?cwd=${encodeURIComponent(cwd)}&wslDistro=${encodeURIComponent(wd)}`);
      kn.adrs = Array.isArray(d.adrs) ? d.adrs : [];
      kn.adrRepoRoot = d.repoRoot || '';
      kn.adrRepoName = d.repoName || '';
      kn.adrRelDir = d.adrRelDir || '';
      kn.adrOverrideDir = d.overrideDir || '';
      kn.adrLinkedDir = d.linkedAdrDir || '';
      kn.adrWslDistro = d.wslDistro || wd || '';
      kn.adrZhAuto = d.zhAutoSummary === true;
      updateTabButtons();
      if (kn.activeTab === 'adr') {
        renderKnowledgeList();
        maybeAutoGenerateZh();
      }
    } catch {
      kn.adrs = [];
      updateTabButtons();
      if (kn.activeTab === 'adr') renderKnowledgeList();
    }
  }

  function syncPasteModeBtn() {
    const btn = $('knPasteModeBtn');
    if (!btn) return;
    btn.textContent = kn.pasteMode === 'path' ? '路徑引用' : '精簡脈絡';
    btn.title = kn.pasteMode === 'path'
      ? '目前為「檔案路徑引用模式」：點擊切換為「精簡脈絡模式」'
      : '目前為「精簡脈絡模式」：點擊切換為「檔案路徑引用模式」';
  }

  function renderFilters() {
    const box = $('knFilters');
    if (!box) return;
    const opts = kn.activeTab === 'adr'
      ? [['all', '全部'], ['confirmed', adrStatusLabel('confirmed')], ['observing', adrStatusLabel('observing')]]
      : [['all', '全部'], ...(kn.projectNotes.length ? [['project', '📁 專案筆記']] : []), ['inbox', '📥 inbox'], ['seedling', '🌱 seedling'], ['growing', '🌿 growing'], ['evergreen', '🌲 evergreen']];
    box.innerHTML = opts.map(([val, lbl]) =>
      `<button type="button" class="kn-flt${kn.statusFilter === val ? ' is-on' : ''}" data-kn-flt="${val}" aria-pressed="${kn.statusFilter === val}">${esc(lbl)}</button>`
    ).join('');
    const pmBtn = $('knProjMapsBtn');
    if (pmBtn) {
      pmBtn.classList.toggle('hidden', kn.activeTab !== 'cards' || !kn.projectMaps.length);
    }
    const addBtn = $('knAddCardBtn');
    if (addBtn) {
      addBtn.classList.toggle('hidden', kn.activeTab !== 'cards');
    }
    syncZhBtn();
  }

  // ---- ADR 中文摘要：批次產生（需使用者點擊，或在設定中開啟自動產生） ----
  function adrsMissingZh() {
    return kn.adrs.filter(a => !(a.zh && (a.zh.title || a.zh.tldr)));
  }

  function syncZhBtn() {
    const btn = $('knAdrZhBtn');
    if (!btn) return;
    const missing = kn.activeTab === 'adr' ? adrsMissingZh().length : 0;
    const job = kn.zhJob;
    btn.classList.toggle('hidden', kn.activeTab !== 'adr' || (!job && !missing));
    btn.disabled = !!job;
    btn.setAttribute('aria-busy', String(!!job));
    if (job) {
      btn.textContent = `產生中文摘要中 ${job.done}/${job.total}…`;
      btn.title = '正在以 Claude（Haiku）產生 ADR 中文標題與一句話摘要，可繼續操作';
    } else {
      btn.textContent = `產生中文摘要（${missing}）`;
      btn.title = `為 ${missing} 份尚無中文摘要的 ADR 產生中文標題與一句話摘要（使用 Claude Haiku，會消耗少量 token；結果會快取，不會改動 ADR 原檔）`;
    }
  }

  async function generateZhSummaries(targets, { auto = false } = {}) {
    if (kn.zhJob || !targets.length) return;
    const cwd = kn.adrLoadedCwd || '';
    const wd = kn.adrWslDistro;
    kn.zhJob = { done: 0, total: targets.length, failed: 0 };
    syncZhBtn();
    let lastErr = '';
    const BATCH = 2;
    try {
      for (let i = 0; i < targets.length; i += BATCH) {
        const slice = targets.slice(i, i + BATCH).map(a => a.relPath);
        let r;
        try {
          r = await apiPost('/api/adr/zh/summary', { cwd, wslDistro: wd, relPaths: slice });
        } catch (err) {
          r = { items: {}, errors: Object.fromEntries(slice.map(p => [p, err.message])) };
        }
        // 期間切換到別的專案：停止（避免把結果寫到錯的清單）
        if ((kn.adrLoadedCwd || '') !== cwd) break;
        for (const rel of slice) {
          const z = r.items && r.items[rel];
          const a = kn.adrs.find(x => x.relPath === rel);
          if (z && a) {
            a.zh = { ...(a.zh || {}), title: z.title, tldr: z.tldr };
          } else {
            kn.zhJob.failed++;
            lastErr = (r.errors && r.errors[rel]) || lastErr;
            if (auto) kn.zhAutoFailed.add(rel);
          }
        }
        kn.zhJob.done = Math.min(targets.length, i + slice.length);
        if (kn.activeTab === 'adr') renderKnowledgeList();
        else syncZhBtn();
      }
      const { total, failed, done } = kn.zhJob;
      if (failed) toast(`中文摘要完成 ${done - failed}/${total}，${failed} 份失敗${lastErr ? `：${lastErr}` : ''}`, 5000);
      else if (!auto && done === total) toast(`已產生 ${total} 份 ADR 中文摘要`, 2600);
    } finally {
      kn.zhJob = null;
      if (kn.activeTab === 'adr') renderKnowledgeList();
      else syncZhBtn();
    }
  }

  function maybeAutoGenerateZh() {
    if (!kn.adrZhAuto || kn.zhJob) return;
    const targets = adrsMissingZh().filter(a => !kn.zhAutoFailed.has(a.relPath));
    if (targets.length) generateZhSummaries(targets, { auto: true });
  }

  // 清單最多渲染 LIST_LIMIT 筆；超過時於尾端明確提示，避免使用者誤以為只有這些
  const LIST_LIMIT = 60;
  function listCapNote(total) {
    if (total <= LIST_LIMIT) return '';
    return `<div class="concl-empty kn-list-cap" role="note">顯示 ${LIST_LIMIT} / ${total} 筆，請用搜尋或篩選縮小範圍</div>`;
  }

  // 專案關聯資料夾狀態列（尚未偵測／偵測中／失敗時才顯示；偵測一律由使用者手動觸發）
  function linksBannerHtml() {
    const L = kn.links;
    if (!L.repoRoot) return '';
    if (L.status === 'none') {
      return `<div class="kn-links-banner" role="note"><span>此專案尚未偵測技能／專案筆記／ADR 資料夾</span><button type="button" class="mini" data-kn-links-detect="1" title="以 AI 掃描此 repo 與 Vault 專案夾，結果依專案記住，之後不用再偵測">以 AI 偵測</button></div>`;
    }
    if (L.status === 'running') {
      return `<div class="kn-links-banner is-running" role="status">${ico('loader-circle', 'ico-xs spin')}<span>正在以 AI 偵測此專案的技能／專案筆記／ADR 資料夾（每個專案只做一次）…</span></div>`;
    }
    if (L.status === 'error') {
      return `<div class="kn-links-banner is-error" role="status"><span>專案資料夾偵測失敗：${esc(L.error || '未知錯誤')}</span><button type="button" class="mini" data-kn-links-detect="1">重試</button></div>`;
    }
    return '';
  }

  function noteRowHtml(n) {
    const tip = [n.title, `位置：${n.dir}/${n.relPath}`, n.oneLiner || ''].filter(Boolean).join('\n');
    return `<div class="kn-card is-note" role="listitem" draggable="true" data-kn-kind="note" data-kn-id="${esc(n.id)}">
          <button type="button" class="kn-card-main" data-kn-open-note="${esc(n.id)}" title="${esc(tip)}">
            <div class="kn-card-head">
              <span class="kn-status-dot" aria-hidden="true">📁</span>
              <span class="kn-card-title">${esc(n.title)}</span>
              <span class="kn-chip is-project" title="AI 偵測到的專案筆記資料夾：${esc(n.dir)}">${esc(n.dir)}</span>
            </div>
            <div class="kn-card-sub">${esc(n.oneLiner || n.relPath)}</div>
          </button>
          <button type="button" class="concl-port kn-port" data-kn-port-kind="note" data-kn-port-id="${esc(n.id)}" title="按住拖曳到下方終端機貼入此專案筆記" aria-label="拖曳專案筆記 ${esc(n.title)} 到終端機">${ico('link', 'ico-xs')}</button>
        </div>`;
  }

  function renderKnowledgeList() {
    renderFilters();
    const listEl = $('knList');
    if (!listEl) return;
    const q = kn.search.trim().toLowerCase();
    const banner = linksBannerHtml();

    if (kn.activeTab === 'cards') {
      const notes = (kn.statusFilter === 'all' || kn.statusFilter === 'project')
        ? kn.projectNotes.filter(n => !q || `${n.title} ${n.relPath} ${n.dir} ${n.oneLiner}`.toLowerCase().includes(q))
        : [];
      const notesHtml = notes.length
        ? `<div class="kn-section-label" role="presentation">📁 專案筆記 · ${notes.length}</div>${notes.slice(0, LIST_LIMIT).map(noteRowHtml).join('')}`
        : '';
      if (kn.statusFilter === 'project') {
        listEl.innerHTML = banner + (notesHtml || '<div class="concl-empty">沒有符合條件的專案筆記</div>');
        return;
      }
      if (!kn.cards.length) {
        listEl.innerHTML = banner + notesHtml + `<div class="concl-empty">${esc(kn.cardsError || '尚未找到 Concepts/*.md 知識卡')} · <button type="button" class="mini" data-kn-open-settings>設定 Vault 路徑</button></div>`;
        return;
      }
      const filtered = kn.cards.filter(c => {
        if (kn.statusFilter === 'inbox') {
          if (c.folder !== 'inbox') return false;
        } else if (kn.statusFilter !== 'all' && c.status !== kn.statusFilter) {
          return false;
        }
        if (!q) return true;
        return `${c.title} ${c.name} ${(c.aliases || []).join(' ')} ${c.oneLiner} ${(c.tags || []).join(' ')}`.toLowerCase().includes(q);
      });
      if (!filtered.length) {
        listEl.innerHTML = banner + notesHtml + '<div class="concl-empty">沒有符合篩選條件的知識卡</div>';
        return;
      }
      const cardsLabel = notesHtml ? `<div class="kn-section-label" role="presentation">📚 知識卡 · ${filtered.length}</div>` : '';
      listEl.innerHTML = banner + notesHtml + cardsLabel + filtered.slice(0, LIST_LIMIT).map(c => {
        const isInbox = c.folder === 'inbox';
        const cid = c.cardId || c.name;
        const dot = isInbox ? '📥' : (c.status === 'evergreen' ? '🌲' : (c.status === 'growing' ? '🌿' : '🌱'));
        const aliases = Array.isArray(c.aliases) ? c.aliases : [];
        const aliasHtml = aliases.length
          ? `<div class="kn-card-aliases">${aliases.slice(0, 2).map(a => `<span class="kn-alias-tag" title="自訂名稱 / 別名：${esc(a)}">${esc(a)}</span>`).join('')}${aliases.length > 2 ? `<span class="kn-alias-more" title="${esc(aliases.join('、'))}">+${aliases.length - 2}</span>` : ''}</div>`
          : '';
        const tip = [c.title, isInbox ? '位置：Inbox/（待盤點收件匣）' : '', aliases.length ? `自訂名稱：${aliases.join('、')}` : '', c.oneLiner || ''].filter(Boolean).join('\n');
        return `<div class="kn-card" role="listitem" draggable="true" data-kn-kind="card" data-kn-id="${esc(cid)}">
          <button type="button" class="kn-card-main" data-kn-open-card="${esc(cid)}" title="${esc(tip)}">
            <div class="kn-card-head">
              <span class="kn-status-dot" aria-hidden="true">${dot}</span>
              <span class="kn-card-title">${esc(c.title)}</span>
              ${isInbox ? '<span class="kn-chip is-inbox" title="位於 Obsidian Inbox/（待盤點收件匣）">Inbox</span>' : ''}
              ${c.interactive ? `<span class="kn-chip" title="含互動架構圖：${esc(c.interactive)}">圖</span>` : ''}
            </div>
            ${aliasHtml}
            <div class="kn-card-sub">${esc(c.oneLiner || '（點擊檢視知識卡內容）')}</div>
          </button>
          <button type="button" class="concl-port kn-port" data-kn-port-kind="card" data-kn-port-id="${esc(cid)}" title="按住拖曳 Path 到畫布節點載入，或直接拖曳卡片到下方終端機貼入" aria-label="拖曳知識卡 ${esc(c.title)} 到節點">${ico('link', 'ico-xs')}</button>
        </div>`;
      }).join('') + listCapNote(filtered.length);
      return;
    }

    if (kn.activeTab === 'adr') {
      if (!kn.adrs.length) {
        const hint = kn.adrRepoName ? `在 ${kn.adrRepoName} 找不到預設 ADR 目錄` : '請先選擇一個有工作目錄的對話';
        listEl.innerHTML = banner + `<div class="concl-empty">${esc(hint)} · <button type="button" class="mini" data-kn-open-settings>指定 ADR 路徑</button></div>`;
        return;
      }
      const filtered = kn.adrs.filter(a => {
        if (kn.statusFilter !== 'all' && a.status !== kn.statusFilter) return false;
        if (!q) return true;
        const zh = a.zh || {};
        return `${a.title} ${a.relPath} ${a.tldr} ${zh.title || ''} ${zh.tldr || ''}`.toLowerCase().includes(q);
      });
      if (!filtered.length) {
        listEl.innerHTML = banner + '<div class="concl-empty">沒有符合條件的 ADR 文件</div>';
        return;
      }
      listEl.innerHTML = banner + filtered.slice(0, LIST_LIMIT).map(a => {
        const zh = a.zh || {};
        const hasZhTitle = !!zh.title;
        const mainTitle = zh.title || a.title;
        const sub = zh.tldr || a.tldr || a.repoRelPath;
        const tip = [mainTitle, hasZhTitle ? a.title : '', sub, zh.tldr && a.tldr ? a.tldr : ''].filter(Boolean).join('\n');
        return `<div class="kn-card is-adr" role="listitem" draggable="true" data-kn-kind="adr" data-kn-id="${esc(a.relPath)}">
          <button type="button" class="kn-card-main" data-kn-open-adr="${esc(a.relPath)}" title="${esc(tip)}">
            <div class="kn-card-head">
              <span class="kn-adr-pill is-${esc(a.status)}">${esc(adrStatusLabel(a.status))}</span>
              <span class="kn-card-title">${esc(mainTitle)}</span>
            </div>
            ${hasZhTitle ? `<div class="kn-card-en" lang="en">${esc(a.title)}</div>` : ''}
            <div class="kn-card-sub">${esc(sub)}</div>
          </button>
          <button type="button" class="concl-port kn-port" data-kn-port-kind="adr" data-kn-port-id="${esc(a.relPath)}" title="按住拖曳 Path 到畫布節點載入此 ADR，或直接拖曳卡片到終端機" aria-label="拖曳 ADR ${esc(a.title)} 到節點">${ico('link', 'ico-xs')}</button>
        </div>`;
      }).join('') + listCapNote(filtered.length);
    }
  }

  // ---- Obsidian Callout 與 [[wikilink]] 渲染器 ----
  function renderObsidianMarkdown(mdText, { isCard = false } = {}) {
    const b = bridge();
    const lines = String(mdText || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;
    let secIdx = 0; // ## 章節序號：中文翻譯模式下用來對回英文原文章節
    while (i < lines.length) {
      const cm = lines[i].match(/^>\s*\[!([a-zA-Z0-9_-]+)\]([+-])?\s*(.*)$/);
      if (cm) {
        const ctype = cm[1].toLowerCase();
        const fold = cm[2] || '';
        const title = (cm[3] || ctype).trim();
        const bodyLines = [];
        i++;
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          bodyLines.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        const innerHtml = b && b.renderMd ? b.renderMd(bodyLines.join('\n')) : esc(bodyLines.join('\n'));
        if (fold === '-' || ctype === 'example' || ctype === 'question') {
          const openAttr = fold === '+' ? ' open' : '';
          out.push(`<details class="obs-callout is-${esc(ctype)}"${openAttr}><summary>${esc(title)}</summary><div class="obs-callout-body">${innerHtml}</div></details>`);
        } else {
          out.push(`<div class="obs-callout is-${esc(ctype)}"><div class="obs-callout-title">${esc(title)}</div><div class="obs-callout-body">${innerHtml}</div></div>`);
        }
        continue;
      }
      // 收集一般區塊（遇到 ## 標題時加上單段貼入按鈕）
      const hm = lines[i].match(/^##\s+(.+?)\s*$/);
      if (hm) {
        const heading = hm[1].trim();
        const secLines = [];
        i++;
        while (i < lines.length && !/^##\s+/.test(lines[i]) && !/^>\s*\[!/.test(lines[i])) {
          secLines.push(lines[i]);
          i++;
        }
        const secRaw = secLines.join('\n').trim();
        const secHtml = secRaw ? (b && b.renderMd ? b.renderMd(secRaw) : esc(secRaw)) : '';
        out.push(`<div class="kn-sec-head"><h2>${esc(heading)}</h2><button type="button" class="mini kn-sec-paste" data-kn-sec-title="${esc(heading)}" data-kn-sec-idx="${secIdx}" title="只把這一段貼入下方終端機">貼入</button></div>${secHtml}`);
        secIdx++;
        continue;
      }
      const chunk = [];
      while (i < lines.length && !/^>\s*\[!/.test(lines[i]) && !/^##\s+/.test(lines[i])) {
        chunk.push(lines[i]);
        i++;
      }
      const rawChunk = chunk.join('\n').trim();
      if (rawChunk) {
        out.push(b && b.renderMd ? b.renderMd(rawChunk) : esc(rawChunk));
      }
    }
    let html = out.join('\n');
    if (isCard) {
      // 把 [[名稱]] 轉成可點擊跳轉按鈕（.html 改開互動圖）
      html = html.replace(/\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => {
        const clean = target.trim();
        const label = (alias || clean).trim();
        if (/\.html$/i.test(clean)) {
          return `<button type="button" class="kn-wikilink is-html" data-kn-open-html="${esc(clean)}">${esc(label)}</button>`;
        }
        return `<button type="button" class="kn-wikilink" data-kn-jump-card="${esc(clean)}">${esc(label)}</button>`;
      });
    }
    return html;
  }

  async function openCardReader(name, { pushHistory = true } = {}) {
    try {
      const d = await apiGet(`/api/vault/concept?name=${encodeURIComponent(name)}`);
      const card = d.card;
      if (pushHistory && kn.readerCurrent) kn.readerHistory.push(kn.readerCurrent);
      kn.readerCurrent = { kind: 'card', data: card };
      renderReaderModal();
    } catch (err) {
      toast('讀取知識卡失敗：' + err.message, 4000);
    }
  }

  function noteUrl(id) {
    return `/api/project-links/note?cwd=${encodeURIComponent(currentCwd())}&wslDistro=${encodeURIComponent(currentWslDistro())}&id=${encodeURIComponent(id)}`;
  }

  async function openNoteReader(id, { pushHistory = true } = {}) {
    try {
      const d = await apiGet(noteUrl(id));
      if (pushHistory && kn.readerCurrent) kn.readerHistory.push(kn.readerCurrent);
      kn.readerCurrent = { kind: 'note', data: d.note };
      renderReaderModal();
    } catch (err) {
      toast('讀取專案筆記失敗：' + err.message, 4000);
    }
  }

  async function openAdrReader(relPath, { pushHistory = true } = {}) {
    try {
      const cwd = currentCwd();
      const wd = currentWslDistro();
      const d = await apiGet(`/api/adr/get?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(relPath)}&wslDistro=${encodeURIComponent(wd)}`);
      const item = d.adr;
      if (pushHistory && kn.readerCurrent) kn.readerHistory.push(kn.readerCurrent);
      kn.readerCurrent = { kind: 'adr', data: item };
      renderReaderModal();
    } catch (err) {
      toast('讀取 ADR 失敗：' + err.message, 4000);
    }
  }

  function renderReaderModal() {
    const dlg = $('knReaderDialog');
    if (!dlg || !kn.readerCurrent) return;
    const { kind, data } = kn.readerCurrent;
    $('knReaderBack').classList.toggle('hidden', kn.readerHistory.length === 0);
    $('knReaderTitle').textContent = data.title || data.name || '檢視';
    const badge = $('knReaderBadge');
    const statusSel = $('knReaderStatusSelect');
    if (kind === 'card') {
      badge.classList.add('hidden');
      if (statusSel) {
        statusSel.classList.remove('hidden');
        statusSel.value = ['seedling', 'growing', 'evergreen'].includes(data.status) ? data.status : 'seedling';
      }
    } else if (kind === 'note') {
      if (statusSel) statusSel.classList.add('hidden');
      badge.classList.remove('hidden');
      badge.textContent = '專案筆記';
      badge.className = 'kn-status-badge is-general';
    } else {
      if (statusSel) statusSel.classList.add('hidden');
      badge.classList.remove('hidden');
      badge.textContent = data.status ? adrStatusLabel(data.status) : 'ADR';
      badge.className = `kn-status-badge is-${data.status || 'general'}`;
    }
    const langBox = $('knReaderLang');
    if (langBox) langBox.classList.toggle('hidden', kind !== 'adr');

    const renameBtn = $('knReaderRename');
    const renameBar = $('knReaderRenameBar');
    if (renameBar) renameBar.classList.add('hidden');
    const interBtn = $('knReaderInteractive');
    const revBtn = $('knReaderReview');
    const obsLink = $('knReaderObsidian');
    if (kind === 'card') {
      if (renameBtn) renameBtn.classList.remove('hidden');
      interBtn.classList.toggle('hidden', !data.interactive);
      revBtn.classList.remove('hidden');
      obsLink.classList.remove('hidden');
      obsLink.href = data.obsidianUri || '#';
      const metaParts = [data.relPath];
      if (data.aliases && data.aliases.length) metaParts.push(`自訂名稱：${data.aliases.join('、')}`);
      if (data.lastReview) metaParts.push(`上次複習：${data.lastReview}`);
      if (data.tags && data.tags.length) metaParts.push(data.tags.map(t => `#${t}`).join(' '));
      $('knReaderMeta').textContent = metaParts.join(' · ');
      $('knReaderBody').innerHTML = renderObsidianMarkdown(data.body || '', { isCard: true });
    } else if (kind === 'note') {
      if (renameBtn) renameBtn.classList.add('hidden');
      interBtn.classList.add('hidden');
      revBtn.classList.add('hidden');
      obsLink.classList.add('hidden');
      $('knReaderMeta').textContent = data.filePath || '';
      $('knReaderBody').innerHTML = renderObsidianMarkdown(data.body || '', { isCard: true });
    } else {
      if (renameBtn) renameBtn.classList.add('hidden');
      interBtn.classList.add('hidden');
      revBtn.classList.add('hidden');
      obsLink.classList.add('hidden');
      renderAdrReaderBody();
    }
    if (!dlg.open) dlg.showModal();
  }

  // ---- ADR 閱讀器：中／英切換與全文翻譯（貼入／拖曳一律沿用英文原文） ----
  function adrZhMarkdown(data) {
    return (data && data.zh && data.zh.markdown) ? data.zh.markdown : '';
  }

  function renderAdrReaderBody() {
    const cur = kn.readerCurrent;
    if (!cur || cur.kind !== 'adr') return;
    const data = cur.data;
    const zhMd = adrZhMarkdown(data);
    const showZh = getReaderLangPref() === 'zh' && !!zhMd;
    cur.lang = showZh ? 'zh' : 'en';
    const box = $('knReaderLang');
    if (box) {
      box.querySelectorAll('[data-kn-lang]').forEach((btn) => {
        const on = btn.dataset.knLang === cur.lang;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      });
    }
    const zhTitle = (data.zh && data.zh.title) || '';
    $('knReaderTitle').textContent = (showZh && zhTitle) ? zhTitle : (data.title || '檢視');
    const metaParts = [];
    if (showZh && zhTitle) metaParts.push(`原文：${data.title}`);
    else if (!showZh && zhTitle) metaParts.push(`中文：${zhTitle}`);
    metaParts.push(data.repoRelPath || data.filePath || '');
    $('knReaderMeta').textContent = metaParts.filter(Boolean).join(' · ');
    let banner = '';
    if (showZh) {
      banner = '<div class="kn-zh-banner is-note"><span>中文為 AI 翻譯，內容以英文原文為準；貼入終端機與拖曳仍使用英文原文。</span></div>';
    } else if (kn.zhTranslating.has(data.relPath)) {
      banner = '<div class="kn-zh-banner" role="status" aria-live="polite"><span class="kn-zh-spin" aria-hidden="true"></span><span>正在翻譯成中文…（依長度約需數十秒，可先閱讀英文原文）</span></div>';
    } else if (!zhMd) {
      banner = '<div class="kn-zh-banner"><span>此 ADR 尚無中文翻譯</span><button type="button" class="mini primary" data-kn-translate>翻譯成中文</button></div>';
    }
    $('knReaderBody').innerHTML = banner + renderObsidianMarkdown(showZh ? zhMd : (data.body || ''), { isCard: false });
  }

  async function translateCurrentAdr() {
    const cur = kn.readerCurrent;
    if (!cur || cur.kind !== 'adr') return;
    const data = cur.data;
    const rel = data.relPath;
    if (kn.zhTranslating.has(rel)) return;
    kn.zhTranslating.add(rel);
    setReaderLangPref('zh');
    renderAdrReaderBody();
    const stillShowing = () => kn.readerCurrent && kn.readerCurrent.kind === 'adr' && kn.readerCurrent.data === data;
    try {
      const r = await apiPost('/api/adr/zh/full', {
        cwd: currentCwd(),
        wslDistro: currentWslDistro() || kn.adrWslDistro,
        rel,
      });
      const prev = data.zh || {};
      data.zh = {
        title: (r.zh && r.zh.title) || prev.title || '',
        tldr: (r.zh && r.zh.tldr) || prev.tldr || '',
        markdown: (r.zh && r.zh.markdown) || '',
      };
      const listItem = kn.adrs.find(a => a.relPath === rel);
      if (listItem && (data.zh.title || data.zh.tldr)) {
        listItem.zh = { ...(listItem.zh || {}), title: data.zh.title, tldr: data.zh.tldr, hasFull: true };
        if (kn.activeTab === 'adr') renderKnowledgeList();
      }
      if (!stillShowing()) toast(`「${data.zh.title || data.title}」中文翻譯完成`, 2600);
    } catch (err) {
      toast('翻譯成中文失敗：' + err.message, 5000);
    } finally {
      kn.zhTranslating.delete(rel);
      if (stillShowing()) renderAdrReaderBody();
    }
  }

  async function pasteTextToActiveTerminal(text, label = '') {
    const clean = String(text || '').trim();
    if (!clean) return;
    const b = bridge();
    const final = (b && b.confirmLongPaste) ? await b.confirmLongPaste(clean, label) : clean;
    if (!final) return;
    if (window.TermPanel && typeof window.TermPanel.pasteText === 'function') {
      const r = window.TermPanel.pasteText(final);
      if (r && r.ok) {
        toast(`已貼入終端機${label ? `（${label}）` : ''}，未自動送出`, 2600);
        return;
      }
    }
    try {
      await navigator.clipboard.writeText(final);
      toast('目前沒有開啟中的終端機，已複製到剪貼簿', 3000);
    } catch {
      toast('目前沒有開啟中的終端機，請先點「接續」或開新對話', 3000);
    }
  }

  async function fetchPasteTextFor(kind, id) {
    if (kind === 'note') {
      const d = await apiGet(noteUrl(id));
      return kn.pasteMode === 'path' ? d.note.pathText : d.note.compactText;
    }
    if (kind === 'card') {
      const d = await apiGet(`/api/vault/concept?name=${encodeURIComponent(id)}`);
      return kn.pasteMode === 'path' ? d.card.pathText : d.card.compactText;
    }
    const cwd = currentCwd();
    const d = await apiGet(`/api/adr/get?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(id)}`);
    return kn.pasteMode === 'path' ? d.adr.pathText : d.adr.compactText;
  }

  // ---- 拖曳 1：從卡片連結埠拉 Path 到畫布對話節點 ----
  let portDrag = null;
  function startPortDrag(e, kind, id) {
    e.preventDefault();
    e.stopPropagation();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.className = 'kn-drag-svg';
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('class', 'kn-drag-path');
    svg.appendChild(pathEl);
    document.body.appendChild(svg);
    const rect = e.currentTarget.getBoundingClientRect();
    portDrag = {
      kind,
      id,
      x0: rect.left + rect.width / 2,
      y0: rect.top + rect.height / 2,
      svg,
      pathEl,
      hoverNode: null,
    };
    window.addEventListener('pointermove', onPortMove);
    window.addEventListener('pointerup', onPortUp, { once: true });
  }

  function onPortMove(e) {
    if (!portDrag) return;
    const { x0, y0, pathEl } = portDrag;
    const x1 = e.clientX;
    const y1 = e.clientY;
    const midY = (y0 + y1) / 2;
    pathEl.setAttribute('d', `M${x0},${y0} C${x0},${midY} ${x1},${midY} ${x1},${y1}`);
    const under = document.elementFromPoint(x1, y1);
    const nodeEl = under && under.closest ? under.closest('.node[data-id]') : null;
    if (portDrag.hoverNode && portDrag.hoverNode !== nodeEl) {
      portDrag.hoverNode.classList.remove('kn-drop-target');
    }
    const b = bridge();
    const valid = nodeEl && b && b.isConvTurn && b.isConvTurn(b.findTurn(nodeEl.dataset.id));
    if (valid) {
      nodeEl.classList.add('kn-drop-target');
      portDrag.hoverNode = nodeEl;
    } else {
      portDrag.hoverNode = null;
    }
  }

  async function onPortUp(e) {
    window.removeEventListener('pointermove', onPortMove);
    if (!portDrag) return;
    const { kind, id, svg, hoverNode } = portDrag;
    if (hoverNode) hoverNode.classList.remove('kn-drop-target');
    svg.remove();
    portDrag = null;

    // 若放開位置在終端機面板內，直接貼入終端機
    const under = document.elementFromPoint(e.clientX, e.clientY);
    if (under && under.closest && under.closest('#termPane')) {
      try {
        const text = await fetchPasteTextFor(kind, id);
        await pasteTextToActiveTerminal(text, id);
      } catch (err) {
        toast('貼入失敗：' + err.message, 3500);
      }
      return;
    }

    if (!hoverNode) return;
    if (kind === 'note') {
      toast('專案筆記目前只支援拖到下方終端機貼入', 3000);
      return;
    }
    const turnId = hoverNode.dataset.id;
    const b = bridge();
    if (!b || !b.getState().current) return;
    try {
      const ep = kind === 'card' ? b.groupUrl('card-link') : b.groupUrl('adr-link');
      const payload = kind === 'card' ? { turnId, card: id } : { turnId, adr: id };
      await apiPost(ep, payload);
      toast(`已將${kind === 'card' ? '知識卡' : 'ADR'}「${id}」載入此節點（接續／開分支時自動帶入）`, 3200);
    } catch (err) {
      toast('載入失敗：' + err.message, 4000);
    }
  }

  // ---- 供 app.js buildLoadedPrompt 呼叫：取出節點上已載入的知識卡與 ADR 文字 ----
  async function buildExtraLoadedBlocks(turnId) {
    const b = bridge();
    const t = b ? b.findTurn(turnId) : null;
    if (!t || !t.ann) return [];
    const blocks = [];
    for (const cardName of (t.ann.cards || [])) {
      try { blocks.push(await fetchPasteTextFor('card', cardName)); } catch { /* ignore */ }
    }
    for (const adrRel of (t.ann.adrs || [])) {
      try { blocks.push(await fetchPasteTextFor('adr', adrRel)); } catch { /* ignore */ }
    }
    return blocks;
  }

  // ---- 記到 Obsidian 彈窗（單一彈窗，上方「要記成什麼」radiogroup 切換）----
  const CAP_INTENTS = ['inbox', 'extend', 'glossary', 'todo'];

  function clipTitle(s, n = 40) {
    const v = String(s || '').replace(/\s+/g, ' ').trim();
    return v.length > n ? v.slice(0, n).trim() : v;
  }

  // 預設標題：節點自訂標題 → 該節點 AI 摘要標題 → 對話第一個非空行（約 40 字）
  function defaultCaptureTitle(turn) {
    if (!turn) return '';
    if (turn.ann && turn.ann.title && String(turn.ann.title).trim()) return clipTitle(turn.ann.title, 80);
    const b = bridge();
    const st = b ? b.getState() : null;
    const turns = (st && st.tree && Array.isArray(st.tree.turns)) ? st.tree.turns : [];
    const sum = turns.find(t => t.kind === 'summary' && t.parent === turn.id
      && t.summaryStatus !== 'generating' && t.summaryStatus !== 'error' && t.text);
    if (sum) return clipTitle(sum.text);
    const texts = [turn.text, ...((turn.items || []).filter(it => it && (it.t === 'user' || it.t === 'text')).map(it => it.text))];
    for (const raw of texts) {
      const line = String(raw || '').split(/\r?\n/).map(l => l.trim()).find(Boolean);
      if (line) return clipTitle(line);
    }
    return '';
  }

  function captureTurn() {
    const b = bridge();
    return (b && kn.captureTurnId) ? b.findTurn(kn.captureTurnId) : null;
  }
  function captureHasGroup() {
    const b = bridge();
    const st = b ? b.getState() : null;
    return !!(st && st.current);
  }
  function captureScope() {
    const el = document.querySelector('input[name="knCapScope"]:checked');
    return el ? el.value : 'branch';
  }
  // AI 起草需要節點與對話群組（vault-draft 走 group API）
  function captureCanUseAi() {
    return !!(captureHasGroup() && captureTurn());
  }

  function resetCaptureDraft() {
    kn.captureDraft = null;
    $('knCapPreviewWrap').classList.add('hidden');
    $('knCapArchifyWrap').classList.add('hidden');
    $('knCapMarkdown').value = '';
  }

  function setCaptureIntent(intent, { focus = false } = {}) {
    if (!CAP_INTENTS.includes(intent)) intent = 'inbox';
    if (kn.captureIntent !== intent) {
      kn.captureIntent = intent;
      kn.captureAiMode = false;
      resetCaptureDraft();
      $('knCapStatus').textContent = '';
    }
    document.querySelectorAll('.kn-cap-intent').forEach(btn => {
      const on = btn.dataset.capIntent === intent;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-checked', String(on));
      btn.tabIndex = on ? 0 : -1;
      if (on && focus) btn.focus();
    });
    syncCaptureUi();
  }

  function syncCaptureUi() {
    const intent = kn.captureIntent;
    const isConcept = intent === 'inbox' || intent === 'extend';
    const aiPath = intent === 'extend' || (intent === 'inbox' && kn.captureAiMode);
    const turn = captureTurn();
    const hasGroup = captureHasGroup();
    const titleEl = $('knCapCardTitle');
    const saveBtn = $('knCapSaveConcept');
    const statusEl = $('knCapStatus');

    $('knCapConcept').classList.toggle('hidden', !isConcept);
    $('knCapGlossary').classList.toggle('hidden', intent !== 'glossary');
    $('knCapTodo').classList.toggle('hidden', intent !== 'todo');
    $('knCapSaveConcept').classList.toggle('hidden', !isConcept);
    $('knCapSaveGlossary').classList.toggle('hidden', intent !== 'glossary');
    $('knCapSaveTodo').classList.toggle('hidden', intent !== 'todo');

    // 對話脈絡：只有卡片類（收件匣／補充）會附上對話
    $('knCapCtx').classList.toggle('hidden', !isConcept);
    const ctxNode = $('knCapCtxNode');
    const scopeBox = $('knCapScopeBox');
    const noneWrap = $('knCapScopeNoneWrap');
    if (turn && hasGroup) {
      const label = clipTitle((bridge() && bridge().turnDisplayTitle(turn.id, '')) || defaultCaptureTitle(turn), 40) || '（未命名節點）';
      ctxNode.innerHTML = `${ico('git-branch', 'ico-xs')}<span>附上節點「${esc(label)}」的對話</span>`;
      scopeBox.classList.remove('hidden');
    } else {
      ctxNode.innerHTML = `${ico('alert-circle', 'ico-xs')}<span>${turn ? '目前沒有開啟對話，只存標題' : '未選取節點：只存標題，不附對話'}</span>`;
      scopeBox.classList.add('hidden');
    }
    // AI 起草一定要讀對話，不能選「不附」
    noneWrap.classList.toggle('hidden', aiPath);
    if (aiPath && captureScope() === 'none') {
      const br = document.querySelector('input[name="knCapScope"][value="branch"]');
      if (br) br.checked = true;
    }

    $('knCapExistingRow').classList.toggle('hidden', intent !== 'extend');
    $('knCapTitleRow').classList.toggle('hidden', intent === 'extend');
    $('knCapAiRow').classList.toggle('hidden', !aiPath);
    $('knCapAiCancel').classList.toggle('hidden', intent !== 'inbox');
    $('knCapAiBtn').classList.toggle('hidden', intent !== 'inbox' || kn.captureAiMode);
    $('knCapAiBtn').disabled = !captureCanUseAi();
    $('knCapAiNote').textContent = intent === 'extend'
      ? '補充既有卡一定要先讓 AI 起草補充內容（會呼叫 Claude、花一點 token），你確認後才寫入，卡片升為 growing。'
      : 'AI 會依 Notes/CLAUDE.md 規範把這段對話整理成 Concepts/ 正式卡（seedling）；會呼叫 Claude、花一點 token。你確認草稿後才寫入。';
    const canDraft = captureCanUseAi() && (intent !== 'extend' || !!$('knCapExisting').value);
    $('knCapDraftBtn').disabled = !canDraft;
    $('knCapDraftBtn').textContent = kn.captureDraft ? '重新產生草稿' : (intent === 'extend' ? '產生補充草稿（必要）' : '產生草稿');

    const hasTitle = !!titleEl.value.trim();
    if (intent === 'extend') {
      saveBtn.textContent = '寫入既有卡';
      saveBtn.disabled = !kn.captureDraft;
    } else if (kn.captureAiMode) {
      saveBtn.textContent = '寫入 Concepts/';
      saveBtn.disabled = !kn.captureDraft || !hasTitle;
    } else {
      saveBtn.textContent = '存到收件匣';
      saveBtn.disabled = !hasTitle;
    }
    if (statusEl && !statusEl.textContent && aiPath && !kn.captureDraft) {
      if (!captureCanUseAi()) statusEl.textContent = 'AI 起草需要先在畫布選取一個對話節點';
      else if (intent === 'extend' && !$('knCapExisting').value) statusEl.textContent = '先選要補充哪一張卡，再產生補充草稿';
    }
  }

  async function openCaptureDialog(turnId, { intent = 'inbox', title = '' } = {}) {
    const b = bridge();
    const st = b ? b.getState() : null;
    kn.captureTurnId = turnId || (st && st.selected) || '';
    kn.captureIntent = '';
    kn.captureAiMode = false;
    resetCaptureDraft();
    const turn = captureTurn();
    const titleEl = $('knCapCardTitle');
    titleEl.value = title || defaultCaptureTitle(turn);
    $('knCapDirection').value = '';
    $('knGlosTerm').value = (turn && turn.exploreTerm) || '';
    $('knGlosDef').value = '';
    $('knTodoText').value = '';
    $('knTodoCtx').value = '';
    const br = document.querySelector('input[name="knCapScope"][value="branch"]');
    if (br) br.checked = true;
    const sel = $('knCapExisting');
    sel.innerHTML = '<option value="">選一張卡…</option>';
    setCaptureIntent(intent);
    $('knCaptureDialog').showModal();
    if (intent === 'glossary') $('knGlosTerm').focus();
    else if (intent === 'todo') $('knTodoText').focus();
    else if (intent === 'extend') sel.focus();
    else {
      titleEl.focus();
      titleEl.select();
    }
    // 既有卡清單（補充用）非同步載入，不擋快速記錄
    await loadConcepts();
    const keep = sel.value;
    sel.innerHTML = '<option value="">選一張卡…</option>'
      + kn.cards.filter(c => c.folder !== 'inbox')
        .map(c => `<option value="${esc(c.name)}">${esc(c.title)}（${esc(c.status || 'seedling')}）</option>`).join('');
    if (keep) sel.value = keep;
    if ($('knCaptureDialog').open) syncCaptureUi();
  }

  // ---- 多名詞探索彈窗 ----
  function openExploreDialog(turnId) {
    const b = bridge();
    const st = b ? b.getState() : null;
    kn.exploreTurnId = turnId || (st && st.selected) || '';
    $('knExploreTerms').value = '';
    $('knExplorePlanBox').classList.add('hidden');
    $('knExploreStatus').textContent = '';
    $('knExploreAdvice').textContent = '';
    $('knExplorePlain').textContent = '';
    $('knExploreAdv').open = false;
    kn.exploreRecommended = '';
    const seed = document.querySelector('input[name="knExploreStrategy"][value="seed"]');
    if (seed) seed.checked = true;
    $('knExploreDialog').showModal();
    $('knExploreTerms').focus();
  }

  // 「進階」收合時也要讓人知道按「開始探索」會發生什麼（依目前選取的策略）
  function syncExplorePlain() {
    const el = document.querySelector('input[name="knExploreStrategy"]:checked');
    const strat = el ? el.value : 'seed';
    const recommended = kn.exploreRecommended === strat ? '（建議）' : '';
    $('knExplorePlain').textContent = strat === 'fork'
      ? `按「開始探索」會直接從目前節點為每個名詞開一條分支${recommended}，共用主線快取。`
      : `按「開始探索」會在畫布為每個名詞長出一張解釋卡${recommended}，只帶約 1k 的精煉背景，不動主線。`;
  }

  function renderExploreDetail(container, d) {
    if (!container || !d) return;
    const b = bridge();
    if (d.exploreStatus === 'pending') {
      container.innerHTML = `<div class="sum-detail-loading"><span class="sum-spin">${ico('loader-circle', 'ico')}</span><div>正在濃縮前因後果並解析「${esc(d.exploreTerm || d.text)}」…</div></div>`;
      return;
    }
    if (d.exploreStatus === 'error') {
      container.innerHTML = `<div class="detail-diag-missing">${ico('alert-triangle', 'ico')}<div>${esc(d.exploreError || '探索失敗')}</div></div>`;
      return;
    }
    const mdHtml = b && b.renderMd ? b.renderMd(d.exploreExplanation || '') : esc(d.exploreExplanation || '');
    const followUps = Array.isArray(d.exploreFollowUps) ? d.exploreFollowUps : [];
    container.innerHTML = `<div class="exp-detail">
      <div class="exp-detail-summary">${esc(d.exploreSummary || '')}</div>
      <div class="exp-detail-acts">
        <button type="button" class="mini primary" data-exp-act="deepdive" data-exp-id="${esc(d.id)}">接續深挖（開乾淨對話）</button>
        <button type="button" class="mini" data-exp-act="savecard" data-exp-id="${esc(d.id)}" title="標題預填這個名詞，按 Enter 先存到收件匣（之後可再用 AI 整理成正式卡）">存成卡片</button>
        <button type="button" class="mini" data-exp-act="delete" data-exp-id="${esc(d.id)}">移除</button>
      </div>
      <div class="md exp-detail-md">${mdHtml}</div>
      ${followUps.length ? `<div class="exp-followups">
        <div class="exp-fu-title muted">建議追問方向（點一下直接開乾淨對話追問）：</div>
        ${followUps.map(q => `<button type="button" class="mini exp-fu-btn" data-exp-fu="${esc(q)}" data-exp-id="${esc(d.id)}">${esc(q)}</button>`).join('')}
      </div>` : ''}
      ${d.exploreSeedContext ? `<details class="obs-callout is-info"><summary>本次探索所帶的精煉前導背景（~1k）</summary><div class="obs-callout-body"><pre class="exp-seed-pre">${esc(d.exploreSeedContext)}</pre></div></details>` : ''}
    </div>`;
  }

  function buildDeepDiveText(turn, question = '') {
    if (!turn) return '';
    return [
      `【接續深入探索名詞：${turn.exploreTerm || turn.text}】`,
      turn.exploreSeedContext ? `背景脈絡：\n${turn.exploreSeedContext}` : '',
      turn.exploreSummary ? `前次重點定位：${turn.exploreSummary}` : '',
      turn.exploreExplanation ? `前次解釋摘要：\n${turn.exploreExplanation.slice(0, 2000)}` : '',
      question ? `\n我想繼續追問：${question}` : `\n我想針對「${turn.exploreTerm || turn.text}」繼續深入追問：`,
    ].filter(Boolean).join('\n\n');
  }

  async function deleteExploreNode(expId) {
    const b = bridge();
    if (!b || !b.getState().current) return;
    try {
      await apiPost(b.groupUrl('explore-delete'), { id: expId });
      toast('已移除探索子節點', 2000);
    } catch (err) {
      toast('移除失敗：' + err.message, 3500);
    }
  }

  // ---- 專案關聯資料夾（AI 偵測技能／專案筆記／ADR 資料夾，依 repo 記住） ----
  async function refreshProjectLinks() {
    const cwd = currentCwd();
    if (!cwd) {
      kn.links = { repoRoot: '', status: 'none', entry: null, error: '', cwd: '' };
      return kn.links;
    }
    try {
      const d = await apiGet(`/api/project-links?cwd=${encodeURIComponent(cwd)}&wslDistro=${encodeURIComponent(currentWslDistro())}`);
      kn.links = { repoRoot: d.repoRoot || '', status: d.status || 'none', entry: d.entry || null, error: d.error || '', cwd };
    } catch {
      kn.links = { repoRoot: '', status: 'none', entry: null, error: '', cwd };
    }
    return kn.links;
  }

  function afterLinksChanged() {
    renderLinksSettings();
    Promise.all([loadConcepts({ force: true }), loadAdrs({ force: true })]).then(() => {
      if (kn.activeTab) renderKnowledgeList();
    });
    document.dispatchEvent(new CustomEvent('sm:project-links-change'));
  }

  async function detectProjectLinks({ force = false } = {}) {
    const cwd = currentCwd();
    if (!cwd) { toast('請先選擇一個有工作目錄的對話', 2600); return; }
    if (kn.links.status === 'running' && kn.links.cwd === cwd) return;
    kn.links = { ...kn.links, status: 'running', error: '', cwd };
    if (kn.activeTab) renderKnowledgeList();
    renderLinksSettings();
    try {
      await apiPost('/api/project-links/detect', { cwd, wslDistro: currentWslDistro(), force });
      if (currentCwd() !== cwd) return; // 偵測期間已切換對話
      await refreshProjectLinks();
      toast(force ? '已重新偵測並記住此專案的關聯資料夾' : '已偵測並記住此專案的關聯資料夾', 2600);
      afterLinksChanged();
    } catch (err) {
      if (currentCwd() !== cwd) return;
      kn.links = { ...kn.links, status: 'error', error: err.message };
      if (kn.activeTab) renderKnowledgeList();
      renderLinksSettings();
    }
  }

  // 打開知識卡／ADR 頁籤時呼叫：只讀取此 repo 的偵測狀態（不會自動呼叫 AI；偵測由使用者按鈕觸發）
  async function ensureProjectLinks() {
    const cwd = currentCwd();
    if (!cwd) return;
    const L = (kn.links.cwd === cwd && kn.links.status !== 'running') ? kn.links : await refreshProjectLinks();
    if (currentCwd() !== cwd || !L.repoRoot) return;
    if (L.status === 'running') {
      // 偵測仍在進行（例如另一個分頁觸發的）：稍後再查一次結果
      if (kn.activeTab) renderKnowledgeList();
      setTimeout(async () => {
        if (currentCwd() !== cwd) return;
        const L2 = await refreshProjectLinks();
        if (L2.status === 'running') ensureProjectLinks();
        else afterLinksChanged();
      }, 4000);
      return;
    }
    if (kn.activeTab) renderKnowledgeList(); // 顯示「尚未偵測」按鈕或錯誤狀態
  }

  function renderLinksSettings() {
    const box = $('knLinksBox');
    if (!box) return;
    const L = kn.links;
    if (!L.repoRoot) {
      box.innerHTML = '<div class="muted kn-hint">目前未選取含工作目錄的對話</div>';
      return;
    }
    const e = L.entry;
    const root = L.repoRoot.replace(/[\\/]+$/, '');
    const rel = (p) => (p && p.toLowerCase().startsWith(root.toLowerCase()) ? (p.slice(root.length).replace(/^[\\/]/, '') || '.') : p);
    const row = (label, dirs) => `<div class="kn-links-row"><span class="kn-links-k">${esc(label)}</span><span class="kn-links-v">${
      dirs.length ? dirs.map(d => `<code title="${esc(d)}">${esc(rel(d))}</code>`).join(' ') : '<span class="muted">（無）</span>'}</span></div>`;
    let body;
    if (L.status === 'running') body = '<div class="muted kn-hint">偵測中…</div>';
    else if (L.status === 'unsupported') {
      box.innerHTML = '<div class="muted kn-hint">目前對話開在家目錄或磁碟根目錄，不做專案資料夾偵測</div>';
      return;
    } else if (!e) body = `<div class="muted kn-hint">${L.status === 'error' ? `上次偵測失敗：${esc(L.error)}` : '此專案尚未偵測（按下方按鈕，或在知識卡／ADR 頁籤按「以 AI 偵測」）'}</div>`;
    else {
      body = row('技能', e.skillsDirs || []) + row('專案筆記', e.cardDirs || []) + row('ADR', e.adrDir ? [e.adrDir] : [])
        + `<div class="muted kn-hint">${e.by === 'ai' ? 'AI 判斷' : '掃描結果'}${e.reason ? `：${esc(e.reason)}` : ''}（${esc(String(e.at || '').slice(0, 10))}）</div>`;
    }
    box.innerHTML = `<div class="muted kn-hint">專案根目錄：${esc(L.repoRoot)}</div>${body}
      <button type="button" class="mini" data-kn-links-detect="1"${L.status === 'running' ? ' disabled' : ''} title="請 AI 判斷此專案的技能／專案筆記／ADR 資料夾並記住（使用 Claude Haiku，消耗少量 token）">${e ? '重新偵測' : '以 AI 偵測'}</button>`;
  }

  function openSettingsDialog() {
    $('knVaultInput').value = kn.vaultDir || '';
    $('knAdrInput').value = kn.adrOverrideDir || '';
    $('knAdrRepoHint').textContent = kn.adrRepoRoot
      ? `目前專案根目錄：${kn.adrRepoRoot}${kn.adrRelDir ? `（目前偵測：${kn.adrRelDir}）` : '（尚未偵測到預設 ADR 目錄）'}`
      : '目前未選取含工作目錄的對話';
    renderLinksSettings();
    $('knPasteModeSelect').value = kn.pasteMode;
    const zhAuto = $('knAdrZhAutoInput');
    if (zhAuto) zhAuto.checked = !!kn.adrZhAuto;
    $('knSettingsDialog').showModal();
  }

  function bindEvents() {
    // 抽屜頁籤切換：知識卡 / ADR
    $('cardToggle').addEventListener('click', async () => {
      const b = bridge();
      if (kn.activeTab === 'cards') {
        kn.activeTab = null;
        updateTabButtons();
        return;
      }
      if (b) b.closeConclTabs();
      kn.activeTab = 'cards';
      kn.statusFilter = 'all';
      kn.search = '';
      $('knSearch').value = '';
      updateTabButtons();
      ensureProjectLinks();
      await loadConcepts({ force: true });
      renderKnowledgeList();
    });

    $('adrToggle').addEventListener('click', async () => {
      const b = bridge();
      if (kn.activeTab === 'adr') {
        kn.activeTab = null;
        updateTabButtons();
        return;
      }
      if (b) b.closeConclTabs();
      kn.activeTab = 'adr';
      kn.statusFilter = 'all';
      kn.search = '';
      $('knSearch').value = '';
      updateTabButtons();
      ensureProjectLinks();
      await loadAdrs({ force: true });
      renderKnowledgeList();
    });

    $('knSearch').addEventListener('input', (e) => {
      kn.search = e.target.value || '';
      renderKnowledgeList();
    });

    $('knFilters').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-kn-flt]');
      if (!btn) return;
      kn.statusFilter = btn.dataset.knFlt;
      renderKnowledgeList();
    });

    $('knPasteModeBtn').addEventListener('click', async () => {
      const next = kn.pasteMode === 'path' ? 'compact' : 'path';
      try {
        await apiPost('/api/settings', { cardPasteMode: next });
        kn.pasteMode = next;
        syncPasteModeBtn();
        toast(next === 'path' ? '已切換為「檔案路徑引用模式」' : '已切換為「精簡脈絡模式」（省 Token）', 2400);
      } catch (err) {
        toast('切換失敗：' + err.message, 3500);
      }
    });

    $('knAddCardBtn').addEventListener('click', () => openCaptureDialog());
    const zhBtn = $('knAdrZhBtn');
    if (zhBtn) zhBtn.addEventListener('click', () => generateZhSummaries(adrsMissingZh()));
    const langBox = $('knReaderLang');
    if (langBox) {
      langBox.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-kn-lang]');
        if (!btn || !kn.readerCurrent || kn.readerCurrent.kind !== 'adr') return;
        if (btn.dataset.knLang === 'en') {
          setReaderLangPref('en');
          renderAdrReaderBody();
          return;
        }
        if (adrZhMarkdown(kn.readerCurrent.data)) {
          setReaderLangPref('zh');
          renderAdrReaderBody();
          return;
        }
        translateCurrentAdr();
      });
    }
    $('knSettingsBtn').addEventListener('click', openSettingsDialog);
    $('knProjMapsBtn').addEventListener('click', () => {
      if (!kn.projectMaps.length) return;
      const best = kn.projectMaps[0];
      const b = bridge();
      if (b && b.openHtmlModal) {
        b.openHtmlModal(
          `專案地圖 · ${best.name}`,
          `ProjectMaps/${best.relPath}`,
          `/api/vault/project-map?file=${encodeURIComponent(best.relPath)}&mode=embed`,
          `/api/vault/project-map?file=${encodeURIComponent(best.relPath)}&mode=open`
        );
      }
    });

    // 知識卡清單點擊與連結埠拖曳
    $('knList').addEventListener('click', (e) => {
      if (e.target.closest('[data-kn-open-settings]')) { openSettingsDialog(); return; }
      if (e.target.closest('[data-kn-links-detect]')) { detectProjectLinks({ force: kn.links.status !== 'none' }); return; }
      const nBtn = e.target.closest('[data-kn-open-note]');
      if (nBtn) { kn.readerHistory = []; openNoteReader(nBtn.dataset.knOpenNote, { pushHistory: false }); return; }
      const cBtn = e.target.closest('[data-kn-open-card]');
      if (cBtn) { kn.readerHistory = []; openCardReader(cBtn.dataset.knOpenCard, { pushHistory: false }); return; }
      const aBtn = e.target.closest('[data-kn-open-adr]');
      if (aBtn) { kn.readerHistory = []; openAdrReader(aBtn.dataset.knOpenAdr, { pushHistory: false }); return; }
    });

    $('knList').addEventListener('pointerdown', (e) => {
      const port = e.target.closest('[data-kn-port-kind]');
      if (!port) return;
      startPortDrag(e, port.dataset.knPortKind, port.dataset.knPortId);
    });

    // HTML5 直接拖曳卡片到下方終端機貼入
    $('knList').addEventListener('dragstart', (e) => {
      const card = e.target.closest('.kn-card[data-kn-kind]');
      if (!card) return;
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('application/x-sm-knowledge', JSON.stringify({
        kind: card.dataset.knKind,
        id: card.dataset.knId,
      }));
    });

    const termPane = $('termPane');
    if (termPane) {
      termPane.addEventListener('dragover', (e) => {
        if (e.dataTransfer && e.dataTransfer.types.includes('application/x-sm-knowledge')) {
          e.preventDefault();
          termPane.classList.add('kn-term-drop');
        }
      });
      termPane.addEventListener('dragleave', () => termPane.classList.remove('kn-term-drop'));
      termPane.addEventListener('drop', async (e) => {
        termPane.classList.remove('kn-term-drop');
        const raw = e.dataTransfer && e.dataTransfer.getData('application/x-sm-knowledge');
        if (!raw) return;
        e.preventDefault();
        try {
          const { kind, id } = JSON.parse(raw);
          const text = await fetchPasteTextFor(kind, id);
          await pasteTextToActiveTerminal(text, id);
        } catch (err) {
          toast('拖曳貼入失敗：' + err.message, 3500);
        }
      });
    }

    // 閱讀器彈窗互動
    $('knReaderClose').addEventListener('click', () => $('knReaderDialog').close());
    $('knReaderBack').addEventListener('click', () => {
      const prev = kn.readerHistory.pop();
      if (!prev) return;
      kn.readerCurrent = prev;
      renderReaderModal();
    });
    $('knReaderInteractive').addEventListener('click', () => {
      if (!kn.readerCurrent || kn.readerCurrent.kind !== 'card' || !kn.readerCurrent.data.interactive) return;
      const file = kn.readerCurrent.data.interactive;
      const b = bridge();
      if (b && b.openHtmlModal) {
        b.openHtmlModal(
          `${kn.readerCurrent.data.title} · 互動圖`,
          `Interactive/${file}`,
          `/api/vault/interactive?file=${encodeURIComponent(file)}&mode=embed`,
          `/api/vault/interactive?file=${encodeURIComponent(file)}&mode=open`
        );
      }
    });
    $('knReaderReview').addEventListener('click', async () => {
      if (!kn.readerCurrent || kn.readerCurrent.kind !== 'card') return;
      try {
        const r = await apiPost('/api/vault/review', { name: kn.readerCurrent.data.name, folder: kn.readerCurrent.data.folder });
        kn.readerCurrent.data.lastReview = r.lastReview;
        renderReaderModal();
        loadConcepts({ force: true });
        toast(`已更新複習日期為 ${r.lastReview}（同步至 Obsidian 複習.base）`, 2800);
      } catch (err) {
        toast('更新複習日期失敗：' + err.message, 3500);
      }
    });
    const renameBtn = $('knReaderRename');
    const renameBar = $('knReaderRenameBar');
    const renameInput = $('knReaderRenameInput');
    const doRenameCard = async () => {
      if (!kn.readerCurrent || kn.readerCurrent.kind !== 'card' || !renameInput) return;
      const newName = renameInput.value.trim();
      if (!newName) { toast('請輸入新的知識卡名稱', 2400); return; }
      const saveBtn = $('knReaderRenameSave');
      if (saveBtn) saveBtn.disabled = true;
      try {
        const cur = kn.readerCurrent.data;
        const r = await apiPost('/api/vault/rename', { name: cur.name, folder: cur.folder, newName });
        const fresh = await apiGet(`/api/vault/concept?name=${encodeURIComponent(r.cardId || r.name)}`);
        kn.readerCurrent = { kind: 'card', data: fresh.card };
        renderReaderModal();
        await loadConcepts({ force: true });
        if (kn.activeTab === 'cards') renderKnowledgeList();
        toast(`已重新命名為「${r.name}」（${r.relPath}）`, 3000);
      } catch (err) {
        toast('重新命名失敗：' + err.message, 4000);
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    };
    if (renameBtn && renameBar && renameInput) {
      renameBtn.addEventListener('click', () => {
        if (!kn.readerCurrent || kn.readerCurrent.kind !== 'card') return;
        const isHidden = renameBar.classList.toggle('hidden');
        if (!isHidden) {
          renameInput.value = kn.readerCurrent.data.title || kn.readerCurrent.data.name || '';
          renameInput.focus();
          renameInput.select();
        }
      });
      $('knReaderRenameCancel').addEventListener('click', () => renameBar.classList.add('hidden'));
      $('knReaderRenameSave').addEventListener('click', doRenameCard);
      renameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); doRenameCard(); }
        else if (e.key === 'Escape') { e.preventDefault(); renameBar.classList.add('hidden'); }
      });
    }
    const statusSel = $('knReaderStatusSelect');
    if (statusSel) {
      statusSel.addEventListener('change', async () => {
        if (!kn.readerCurrent || kn.readerCurrent.kind !== 'card') return;
        const nextStatus = statusSel.value;
        try {
          const r = await apiPost('/api/vault/status', { name: kn.readerCurrent.data.name, folder: kn.readerCurrent.data.folder, status: nextStatus });
          kn.readerCurrent.data.status = r.status;
          await loadConcepts({ force: true });
          if (kn.activeTab === 'cards') renderKnowledgeList();
          toast(`已將「${kn.readerCurrent.data.title}」狀態切換為 ${r.status}`, 2600);
        } catch (err) {
          toast('切換狀態失敗：' + err.message, 3500);
          statusSel.value = kn.readerCurrent.data.status || 'seedling';
        }
      });
    }
    $('knReaderPaste').addEventListener('click', async () => {
      if (!kn.readerCurrent) return;
      const { kind, data } = kn.readerCurrent;
      const text = kn.pasteMode === 'path' ? data.pathText : data.compactText;
      await pasteTextToActiveTerminal(text, data.title || data.name);
    });
    $('knReaderBody').addEventListener('click', async (e) => {
      const jump = e.target.closest('[data-kn-jump-card]');
      if (jump) { openCardReader(jump.dataset.knJumpCard, { pushHistory: true }); return; }
      const htmlBtn = e.target.closest('[data-kn-open-html]');
      if (htmlBtn) {
        const file = htmlBtn.dataset.knOpenHtml;
        const b = bridge();
        if (b && b.openHtmlModal) {
          b.openHtmlModal(file, `Interactive/${file}`, `/api/vault/interactive?file=${encodeURIComponent(file)}&mode=embed`, `/api/vault/interactive?file=${encodeURIComponent(file)}&mode=open`);
        }
        return;
      }
      if (e.target.closest('[data-kn-translate]')) { translateCurrentAdr(); return; }
      const secBtn = e.target.closest('[data-kn-sec-title]');
      if (secBtn && kn.readerCurrent) {
        const title = secBtn.dataset.knSecTitle;
        const secs = kn.readerCurrent.data.sections || [];
        let sec = secs.find(s => s.heading === title);
        // 中文翻譯模式：依章節序號對回英文原文（章節數一致才對應），貼入的仍是英文原文
        if (!sec && kn.readerCurrent.lang === 'zh') {
          const idx = Number(secBtn.dataset.knSecIdx);
          const zhCount = $('knReaderBody').querySelectorAll('[data-kn-sec-idx]').length;
          if (zhCount === secs.length && Number.isInteger(idx)) sec = secs[idx];
          if (!sec) { toast('中文翻譯的章節無法對應回英文原文，請切換到「英」再貼入', 3500); return; }
        }
        if (sec) {
          await pasteTextToActiveTerminal(`【${kn.readerCurrent.data.title} · ${sec.heading}】\n${sec.content}`, sec.heading);
        }
      }
    });

    // 設定彈窗
    const linksBox = $('knLinksBox');
    if (linksBox) {
      linksBox.addEventListener('click', (e) => {
        if (e.target.closest('[data-kn-links-detect]')) detectProjectLinks({ force: true });
      });
    }
    $('knSettingsClose').addEventListener('click', () => $('knSettingsDialog').close());
    $('knSettingsCancel').addEventListener('click', () => $('knSettingsDialog').close());
    $('knSettingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const patch = {
          obsidianVault: $('knVaultInput').value.trim(),
          cardPasteMode: $('knPasteModeSelect').value,
        };
        const zhAuto = $('knAdrZhAutoInput');
        if (zhAuto) patch.adrZhAutoSummary = !!zhAuto.checked;
        if (kn.adrRepoRoot) {
          patch.adrPath = { repoRoot: kn.adrRepoRoot, dir: $('knAdrInput').value.trim() };
        }
        await apiPost('/api/settings', patch);
        $('knSettingsDialog').close();
        await Promise.all([loadConcepts({ force: true }), loadAdrs({ force: true })]);
        renderKnowledgeList();
        toast('設定已儲存並重新載入', 2400);
      } catch (err) {
        toast('儲存設定失敗：' + err.message, 4500);
      }
    });

    // 節點 ⋯ 選單入口：記到 Obsidian（收件匣）＆ 多名詞探索
    $('detailVaultBtn').addEventListener('click', () => {
      const menu = $('detailMoreMenu');
      if (menu) menu.classList.add('hidden');
      openCaptureDialog();
    });
    $('detailExploreBtn').addEventListener('click', () => {
      const menu = $('detailMoreMenu');
      if (menu) menu.classList.add('hidden');
      openExploreDialog();
    });

    // 記到 Obsidian 彈窗事件
    $('knCaptureClose').addEventListener('click', () => $('knCaptureDialog').close());
    const intentBtns = () => Array.from(document.querySelectorAll('.kn-cap-intent'));
    intentBtns().forEach(btn => {
      btn.addEventListener('click', () => setCaptureIntent(btn.dataset.capIntent));
      btn.addEventListener('keydown', (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const list = intentBtns();
        const next = list[(list.indexOf(btn) + step + list.length) % list.length];
        setCaptureIntent(next.dataset.capIntent, { focus: true });
      });
    });

    $('knCapExisting').addEventListener('change', () => {
      resetCaptureDraft();
      $('knCapStatus').textContent = '';
      syncCaptureUi();
    });
    $('knCapCardTitle').addEventListener('input', () => syncCaptureUi());
    document.querySelectorAll('input[name="knCapScope"]').forEach(r => r.addEventListener('change', () => {
      // 換了附帶範圍，舊草稿就不準了
      if (kn.captureDraft) {
        resetCaptureDraft();
        $('knCapStatus').textContent = '附帶範圍已變更，請重新產生草稿';
      }
      syncCaptureUi();
    }));

    // 「用 AI 整理成正式卡…」：切到 AI 起草路徑（存 Concepts/）；「改回只存收件匣」退回直接存
    $('knCapAiBtn').addEventListener('click', () => {
      kn.captureAiMode = true;
      resetCaptureDraft();
      $('knCapStatus').textContent = '';
      syncCaptureUi();
      $('knCapDirection').focus();
    });
    $('knCapAiCancel').addEventListener('click', () => {
      kn.captureAiMode = false;
      resetCaptureDraft();
      $('knCapStatus').textContent = '';
      syncCaptureUi();
      $('knCapCardTitle').focus();
    });

    // Enter 送出：標題（收件匣直接存；AI 路徑已有草稿才寫入）、術語說明、待查情境
    const enterSubmit = (el, btnId) => el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.shiftKey) return;
      e.preventDefault();
      const btn = $(btnId);
      if (!btn.disabled && !btn.classList.contains('hidden')) btn.click();
    });
    enterSubmit($('knCapCardTitle'), 'knCapSaveConcept');
    enterSubmit($('knGlosTerm'), 'knCapSaveGlossary');
    enterSubmit($('knGlosDef'), 'knCapSaveGlossary');
    enterSubmit($('knTodoText'), 'knCapSaveTodo');
    enterSubmit($('knTodoCtx'), 'knCapSaveTodo');
    $('knCapDirection').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      if (!$('knCapDraftBtn').disabled) $('knCapDraftBtn').click();
    });

    $('knCapDraftBtn').addEventListener('click', async () => {
      const b = bridge();
      if (!b || !captureCanUseAi()) { toast('請先在畫布選取一個對話節點', 2600); return; }
      const isExtend = kn.captureIntent === 'extend';
      const existingName = isExtend ? $('knCapExisting').value : '';
      if (isExtend && !existingName) { $('knCapExisting').focus(); return; }
      const title = isExtend ? '' : $('knCapCardTitle').value.trim();
      $('knCapDraftBtn').disabled = true;
      $('knCapStatus').textContent = 'AI 起草中（依 Notes/CLAUDE.md 規範）…';
      try {
        const r = await apiPost(b.groupUrl('vault-draft'), {
          turnId: kn.captureTurnId,
          scope: captureScope(),
          existingName,
          folder: 'concepts',
          title,
          direction: $('knCapDirection').value.trim(),
        });
        kn.captureDraft = r;
        if (!isExtend && !title && r.draft && r.draft.title) $('knCapCardTitle').value = r.draft.title;
        $('knCapMarkdown').value = r.previewMarkdown || JSON.stringify(r.draft, null, 2);
        const archSel = $('knCapArchifySelect');
        const diags = Array.isArray(r.archifyDiagrams) ? r.archifyDiagrams : [];
        archSel.innerHTML = '<option value="">不附帶互動圖</option>'
          + diags.map(dg => `<option value="${esc(dg.id)}">${esc(dg.title)}</option>`).join('');
        $('knCapArchifyWrap').classList.toggle('hidden', !diags.length);
        $('knCapPreviewWrap').classList.remove('hidden');
        $('knCapStatus').textContent = r.updateExisting
          ? '已起草補充內容，確認後寫入既有卡（升 growing）'
          : '已起草預覽（將存至 Concepts/，可直接修改標題或內容後寫入）';
      } catch (err) {
        $('knCapStatus').textContent = '起草失敗：' + err.message;
      } finally {
        syncCaptureUi();
      }
    });

    $('knCapSaveConcept').addEventListener('click', async () => {
      const b = bridge();
      if (!b) return;
      const saveBtn = $('knCapSaveConcept');
      const isExtend = kn.captureIntent === 'extend';
      const newTitle = $('knCapCardTitle').value.trim();
      if (!isExtend && !newTitle) {
        toast('請先輸入卡片標題', 2400);
        $('knCapCardTitle').focus();
        return;
      }
      if ((isExtend || kn.captureAiMode) && !kn.captureDraft) {
        $('knCapStatus').textContent = '請先產生草稿';
        return;
      }
      saveBtn.disabled = true;
      try {
        let r;
        if (!kn.captureDraft) {
          // 直接存到 Inbox/（不觸發 AI、不改動使用者輸入的標題）
          const scope = captureScope();
          const hasGroup = captureHasGroup();
          const attach = hasGroup && scope !== 'none';
          const ep = hasGroup ? b.groupUrl('vault-save') : '/api/vault/save';
          r = await apiPost(ep, {
            directCapture: true,
            turnId: attach ? kn.captureTurnId : '',
            scope: attach ? scope : 'branch',
            folder: 'inbox',
            draft: { title: newTitle },
          });
        } else {
          const base = kn.captureDraft.draft || {};
          const draft = { ...base, title: kn.captureDraft.updateExisting ? (base.title || newTitle) : newTitle };
          if (!kn.captureDraft.updateExisting) {
            let md = $('knCapMarkdown').value;
            if (newTitle && /^#\s+.+$/m.test(md)) md = md.replace(/^#\s+.+$/m, `# ${newTitle}`);
            draft.markdown = md;
          }
          const archifyDiagramId = $('knCapArchifyWrap').classList.contains('hidden') ? '' : $('knCapArchifySelect').value;
          r = await apiPost(b.groupUrl('vault-save'), {
            draft,
            updateExisting: !!kn.captureDraft.updateExisting,
            folder: kn.captureDraft.folder || 'concepts',
            archifyDiagramId,
          });
        }
        $('knCaptureDialog').close();
        const dir = r.folder === 'inbox' ? 'Inbox' : 'Concepts';
        const where = r.relPath || `${dir}/${r.name}.md`;
        const verb = kn.captureDraft && kn.captureDraft.updateExisting ? '已補充' : '已存到';
        toast(`${verb} Obsidian：${where}${r.interactiveFile ? '（含互動圖）' : ''}`, 3600);
        await loadConcepts({ force: true });
        if (kn.activeTab === 'cards') renderKnowledgeList();
      } catch (err) {
        $('knCapStatus').textContent = '寫入失敗：' + err.message;
      } finally {
        syncCaptureUi();
      }
    });

    $('knCapSaveGlossary').addEventListener('click', async () => {
      const term = $('knGlosTerm').value.trim();
      const definition = $('knGlosDef').value.trim();
      if (!term) { $('knGlosTerm').focus(); return; }
      if (!definition) { $('knGlosDef').focus(); return; }
      try {
        await apiPost('/api/vault/glossary', { term, definition });
        $('knCaptureDialog').close();
        toast('已存到 Obsidian：Maps/術語表.md', 2600);
      } catch (err) {
        $('knCapStatus').textContent = '寫入術語表失敗：' + err.message;
      }
    });

    $('knCapSaveTodo').addEventListener('click', async () => {
      const kindEl = document.querySelector('input[name="knTodoKind"]:checked');
      const text = $('knTodoText').value.trim();
      if (!text) { $('knTodoText').focus(); return; }
      try {
        await apiPost('/api/vault/todo', {
          kind: kindEl ? kindEl.value : 'lookup',
          text,
          context: $('knTodoCtx').value.trim(),
        });
        $('knCaptureDialog').close();
        toast(kindEl && kindEl.value === 'question' ? '已存到 Obsidian：Maps/待問問題.md' : '已存到 Obsidian：Maps/待查.md', 2600);
      } catch (err) {
        $('knCapStatus').textContent = '寫入清單失敗：' + err.message;
      }
    });

    // Alt+K：選取節點時開「記到 Obsidian」（收件匣）；輸入框／終端機有焦點或已有彈窗時不攔截
    document.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
      if (e.code !== 'KeyK' && String(e.key).toLowerCase() !== 'k') return;
      const el = document.activeElement;
      if (el && (el.closest('.xterm') || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
      if (document.querySelector('dialog[open]')) return;
      const b = bridge();
      const st = b ? b.getState() : null;
      const turn = (st && st.selected) ? b.findTurn(st.selected) : null;
      if (!turn || turn.kind === 'root' || turn.kind === 'ghost') return;
      e.preventDefault();
      openCaptureDialog(turn.id, { intent: 'inbox' });
    });

    // 多名詞探索彈窗事件
    $('knExploreClose').addEventListener('click', () => $('knExploreDialog').close());
    $('knExploreCancel').addEventListener('click', () => $('knExploreDialog').close());
    $('knExplorePlanBtn').addEventListener('click', async () => {
      const b = bridge();
      if (!b || !b.getState().current || !kn.exploreTurnId) { toast('請先選取一個對話節點', 2600); return; }
      const terms = $('knExploreTerms').value.trim();
      if (!terms) { toast('請先輸入至少一個名詞', 2400); return; }
      $('knExploreStatus').textContent = '檢查既有知識卡與快取狀態…';
      try {
        const r = await apiPost(b.groupUrl('explore-plan'), { turnId: kn.exploreTurnId, terms });
        const plan = r.plan;
        $('knExploreHits').innerHTML = (plan.hits || []).map(h => {
          if (h.conceptCard) {
            return `<div class="kn-hit-row is-hit"><strong>${esc(h.term)}</strong>：已有知識卡 <button type="button" class="kn-wikilink" data-kn-hit-card="${esc(h.conceptCard.name)}">${esc(h.conceptCard.title)}</button>（${esc(h.conceptCard.status)}）— 可直接複習免花 Token</div>`;
          }
          if (h.glossaryEntry) {
            return `<div class="kn-hit-row is-hit"><strong>${esc(h.term)}</strong>：術語表已有紀錄 — ${esc(h.glossaryEntry.definition)}</div>`;
          }
          return `<div class="kn-hit-row"><strong>${esc(h.term)}</strong>：尚未建卡，適合展開探索</div>`;
        }).join('');
        $('knExploreAdvice').textContent = `💡 建議策略：${plan.reason}`;
        const radio = document.querySelector(`input[name="knExploreStrategy"][value="${plan.recommendedStrategy}"]`);
        if (radio) radio.checked = true;
        kn.exploreRecommended = plan.recommendedStrategy;
        syncExplorePlain();
        $('knExplorePlanBox').classList.remove('hidden');
        $('knExploreStatus').textContent = '';
      } catch (err) {
        $('knExploreStatus').textContent = '評估失敗：' + err.message;
      }
    });

    document.querySelectorAll('input[name="knExploreStrategy"]').forEach(r => r.addEventListener('change', syncExplorePlain));

    $('knExploreHits').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-kn-hit-card]');
      if (!btn) return;
      $('knExploreDialog').close();
      kn.readerHistory = [];
      openCardReader(btn.dataset.knHitCard, { pushHistory: false });
    });

    $('knExploreRunBtn').addEventListener('click', async () => {
      const b = bridge();
      if (!b || !b.getState().current || !kn.exploreTurnId) return;
      const terms = $('knExploreTerms').value.trim();
      if (!terms) { toast('請先輸入至少一個名詞', 2400); return; }
      const stratEl = document.querySelector('input[name="knExploreStrategy"]:checked');
      const strategy = stratEl ? stratEl.value : 'seed';
      $('knExploreRunBtn').disabled = true;
      try {
        const r = await apiPost(b.groupUrl('explore'), {
          turnId: kn.exploreTurnId,
          terms,
          strategy,
        });
        $('knExploreDialog').close();
        if (r.strategy === 'fork') {
          toast(`已平行 Fork 出 ${(r.forked || []).length} 條分支（吃主線快取），可從畫布各分支點擊接續`, 4500);
        } else {
          toast(`已建立 ${(r.items || []).length} 個精煉 Seed 探索子節點，背景平行解析中…`, 3800);
        }
      } catch (err) {
        $('knExploreStatus').textContent = '啟動探索失敗：' + err.message;
      } finally {
        $('knExploreRunBtn').disabled = false;
      }
    });

    // 知識卡／ADR 下滑窗開啟時，直接點擊畫布空白處或一般節點自動收合
    const canvasEl = $('canvas');
    if (canvasEl) {
      canvasEl.addEventListener('pointerdown', (e) => {
        if (portDrag || !kn.activeTab) return;
        if (e.target.closest('.concl-drawer, .canvas-hud, .minimap, [data-act="concl"]')) return;
        kn.activeTab = null;
        updateTabButtons();
      });
    }

    // 畫布節點右鍵快選單：都是「記到 Obsidian」彈窗的捷徑（預選 intent）＋多名詞探索
    const ctxMenu = $('knNodeCtxMenu');
    let ctxTurnId = null;
    const hideCtxMenu = () => { if (ctxMenu) ctxMenu.classList.add('hidden'); ctxTurnId = null; };
    const nodesEl = $('nodes');
    if (nodesEl && ctxMenu) {
      nodesEl.addEventListener('contextmenu', (e) => {
        const nodeEl = e.target.closest('.node[data-id]');
        if (!nodeEl) return;
        const b = bridge();
        const turn = b ? b.findTurn(nodeEl.dataset.id) : null;
        if (!turn || turn.kind === 'root' || turn.kind === 'ghost') return;
        e.preventDefault();
        ctxTurnId = turn.id;
        ctxMenu.classList.remove('hidden');
        const mw = ctxMenu.offsetWidth || 210;
        const mh = ctxMenu.offsetHeight || 190;
        const left = Math.min(e.clientX, window.innerWidth - mw - 8);
        const top = Math.min(e.clientY, window.innerHeight - mh - 8);
        ctxMenu.style.left = `${Math.max(8, left)}px`;
        ctxMenu.style.top = `${Math.max(8, top)}px`;
      });
      ctxMenu.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-kn-ctx]');
        if (!btn || !ctxTurnId) return;
        const id = ctxTurnId;
        const act = btn.dataset.knCtx;
        hideCtxMenu();
        if (act === 'explore') openExploreDialog(id);
        else openCaptureDialog(id, { intent: act === 'quick' ? 'inbox' : act });
      });
      document.addEventListener('pointerdown', (e) => {
        if (!ctxMenu.classList.contains('hidden') && !e.target.closest('#knNodeCtxMenu')) hideCtxMenu();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') hideCtxMenu();
      });
    }

    // 畫布探索子節點按鈕 + 右側詳情按鈕委派
    document.addEventListener('click', (e) => {
      const b = bridge();
      if (!b) return;
      const nodeAct = e.target.closest('.node[data-id] [data-act^="explore-"]');
      if (nodeAct) {
        e.stopPropagation();
        const id = nodeAct.closest('.node[data-id]').dataset.id;
        const turn = b.findTurn(id);
        const act = nodeAct.dataset.act;
        if (act === 'explore-deepdive' && turn) b.openNewDeepDive(buildDeepDiveText(turn));
        else if (act === 'explore-savecard') openCaptureDialog(id, { intent: 'inbox', title: turn ? (turn.exploreTerm || turn.text || '') : '' });
        else if (act === 'explore-delete') deleteExploreNode(id);
        return;
      }
      const detAct = e.target.closest('[data-exp-act]');
      if (detAct) {
        const id = detAct.dataset.expId;
        const turn = b.findTurn(id);
        if (detAct.dataset.expAct === 'deepdive' && turn) b.openNewDeepDive(buildDeepDiveText(turn));
        else if (detAct.dataset.expAct === 'savecard') openCaptureDialog(id, { intent: 'inbox', title: turn ? (turn.exploreTerm || turn.text || '') : '' });
        else if (detAct.dataset.expAct === 'delete') deleteExploreNode(id);
        return;
      }
      const fuBtn = e.target.closest('[data-exp-fu]');
      if (fuBtn) {
        const turn = b.findTurn(fuBtn.dataset.expId);
        if (turn) b.openNewDeepDive(buildDeepDiveText(turn, fuBtn.dataset.expFu));
      }
    });
  }

  function init() {
    bindEvents();
    updateTabButtons();
    loadConcepts();
    // 切換對話時（app.js openGroup 發出 sm:group-change）更新 ADR 與本專案知識卡排序
    const syncGroup = (gk) => {
      if (gk && gk !== kn.lastGroupKey) {
        kn.lastGroupKey = gk;
        kn.links = { repoRoot: '', status: 'none', entry: null, error: '', cwd: '' };
        refreshProjectLinks().then(() => {
          // 抽屜開著（知識卡／ADR）時切到新專案：更新偵測狀態列
          if (kn.activeTab) ensureProjectLinks();
        });
        loadAdrs({ force: true });
        loadConcepts({ force: true });
      }
    };
    document.addEventListener('sm:group-change', (e) => syncGroup((e.detail && e.detail.key) || ''));
    // 初始化前若已開啟群組，立即同步一次
    const b = bridge();
    const st = b ? b.getState() : null;
    syncGroup((st && st.current && st.current.key) || '');
  }

  window.SMKnowledge = {
    init,
    deactivate: () => {
      kn.activeTab = null;
      updateTabButtons();
    },
    buildExtraLoadedBlocks,
    renderExploreDetail,
    ensureProjectLinks,
  };

  if (window.SMBridge) init();
})();
