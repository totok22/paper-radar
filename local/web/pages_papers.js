import {
  api, el, icon, safeUrl, dateKey, formatTime, triggerBlobDownload, copyText,
} from './api.js';

const DISLIKE_REASONS = [
  { id: 'off_topic', label: '方向不符' },
  { id: 'low_quality', label: '质量一般' },
  { id: 'already_read', label: '已读过' },
  { id: 'wrong_topic', label: '归类有误' },
];

const DELIVERY_LABELS = {
  local: '本地',
  feishu: '飞书',
  adhoc: '主动检索',
};

let escapeListenerBound = false;

function displayScore(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (n > 0 && n <= 1.0) return n * 10;
  return n;
}

function scoreClass(scoreVal) {
  if (scoreVal === null) return 'score-low';
  if (scoreVal >= 7) return 'score-high';
  if (scoreVal >= 5) return 'score-mid';
  return 'score-low';
}

function paperPdfUrl(p) {
  const direct = safeUrl(p?.payload?.pdf_url);
  if (direct) return direct;
  if (p?.arxiv_id) return `https://arxiv.org/pdf/${encodeURIComponent(p.arxiv_id)}`;
  return null;
}

function isPaperOA(p) {
  return Boolean(paperPdfUrl(p));
}

function paperPrimaryLink(p) {
  return safeUrl(p?.link)
    || safeUrl(p?.payload?.publisher_url)
    || (p?.arxiv_id ? `https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}` : null)
    || (p?.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
}

function normalizeFeedback(val) {
  if (val === 1 || val === '1' || val === 'like' || val === true) return 1;
  if (val === -1 || val === '-1' || val === 'dislike' || val === false) return -1;
  return 0;
}

function parseAuthors(authors) {
  if (Array.isArray(authors)) return authors.filter(Boolean).map(String);
  if (typeof authors === 'string' && authors.trim()) {
    return authors.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function formatAuthorsShort(authors, max = 3) {
  const list = parseAuthors(authors);
  if (!list.length) return '';
  if (list.length <= max) return list.join(', ');
  return `${list.slice(0, max).join(', ')} 等 ${list.length} 人`;
}

function getAccessButtons(p) {
  const raw = p?.payload?.access_buttons ?? p?.payload?.signals?.access ?? [];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((btn) => {
      if (!btn || typeof btn !== 'object') return null;
      const url = safeUrl(btn.url || btn.href);
      const label = btn.label || btn.text || btn.name;
      if (!url || !label) return null;
      return { label: String(label), url };
    })
    .filter(Boolean);
}

function isInWatchlist(p, watchlist) {
  const list = watchlist?.papers;
  if (!Array.isArray(list) || !list.length) return false;
  const pDoi = (p.doi || '').toLowerCase();
  const pArxiv = (p.arxiv_id || '').toLowerCase();
  const pOa = (p.openalex_id || '').toLowerCase();
  const pTitle = (p.title || '').trim().toLowerCase();
  return list.some((w) => {
    if (typeof w === 'string') {
      const s = w.toLowerCase();
      return (pDoi && s.includes(pDoi)) || (pArxiv && s.includes(pArxiv)) || (pOa && s.includes(pOa)) || s === pTitle;
    }
    if (!w || typeof w !== 'object') return false;
    if (w.key && p.key && w.key === p.key) return true;
    if (pDoi && w.doi && String(w.doi).toLowerCase() === pDoi) return true;
    if (pArxiv && w.arxiv_id && String(w.arxiv_id).toLowerCase() === pArxiv) return true;
    if (pOa && w.openalex_id && String(w.openalex_id).toLowerCase() === pOa) return true;
    if (pTitle && w.title && String(w.title).trim().toLowerCase() === pTitle) return true;
    return false;
  });
}

function renderScoreBreakdown(scoreVal, llm) {
  const items = [];
  if (scoreVal !== null) {
    items.push(
      el('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
        el('span', { class: 'meta-muted' }, '综合分'),
        el('span', { class: `score-pill ${scoreClass(scoreVal)}` }, scoreVal.toFixed(1)),
      ),
    );
  }
  if (llm && !llm.heuristic && (llm.relevance != null || llm.novelty != null || llm.rigor != null)) {
    const subs = [
      ['相关', llm.relevance],
      ['新颖', llm.novelty],
      ['实验', llm.rigor],
    ].filter(([, v]) => v != null && Number.isFinite(Number(v)));
    for (const [label, val] of subs) {
      items.push(
        el('span', { class: 'badge num' }, `${label} ${Math.round(Number(val))}`),
      );
    }
  }
  if (!items.length) return null;
  return el('div', {
    style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', margin: '10px 0' },
  }, items);
}

function renderSignalBadges(signals) {
  if (!signals || typeof signals !== 'object') return [];
  const chips = [];
  if (signals.venue_name) chips.push(el('span', { class: 'badge badge-accent' }, signals.venue_name));
  if (Array.isArray(signals.rigor_hits) && signals.rigor_hits.length) {
    chips.push(el('span', { class: 'badge' }, `基准 ${signals.rigor_hits.slice(0, 3).join(' / ')}`));
  }
  if (signals.hf_upvotes) chips.push(el('span', { class: 'badge num' }, `HF ${signals.hf_upvotes}`));
  if (signals.openreview_rating) chips.push(el('span', { class: 'badge num' }, `OpenReview ${signals.openreview_rating}`));
  if (signals.max_hindex) chips.push(el('span', { class: 'badge num' }, `h-index ${signals.max_hindex}`));
  if (signals.citation_count) chips.push(el('span', { class: 'badge num' }, `引用 ${signals.citation_count}`));
  if (signals.institution) chips.push(el('span', { class: 'badge' }, signals.institution));
  if (signals.explore) chips.push(el('span', { class: 'badge badge-warn' }, '探索名额'));
  return chips;
}

function renderCitationContext(raw) {
  if (!raw) return null;
  const items = Array.isArray(raw) ? raw : [raw];
  const lines = [];
  for (const item of items) {
    if (!item) continue;
    if (typeof item === 'string') {
      lines.push(el('div', null, item));
      continue;
    }
    if (typeof item === 'object') {
      const title = item.citing_title || item.seed_title || item.title || item.source || '';
      const intent = Array.isArray(item.intents) ? item.intents.join(' / ') : (item.intent || '');
      const ctx = Array.isArray(item.contexts) ? item.contexts[0] : (item.context || item.snippet || item.text || '');
      const influential = item.isInfluential || item.is_influential;
      const parts = [];
      if (influential) parts.push(el('span', { class: 'badge badge-warn', style: { marginRight: '6px' } }, '关键引用'));
      if (title) parts.push(el('strong', null, title));
      if (intent) parts.push(el('span', { class: 'meta-muted', style: { marginLeft: '6px' } }, `(${intent})`));
      const row = el('div', { style: { marginTop: lines.length ? '6px' : '0' } },
        parts.length ? el('div', null, parts) : null,
        ctx ? el('div', { style: { marginTop: '2px' } }, ctx) : null,
      );
      if (parts.length || ctx) lines.push(row);
    }
  }
  if (!lines.length) return null;
  return el('div', { class: 'paper-citation-box' },
    el('div', { style: { fontWeight: '600', marginBottom: '3px' } }, '引用关联'),
    lines,
  );
}

function bindEscapeHandler(ctx) {
  if (escapeListenerBound) return;
  escapeListenerBound = true;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    if (document.querySelector('dialog[open]')) return;
    if (ctx.state.tab === 'papers' && ctx.state.activePaperKey) {
      ctx.state.activePaperKey = null;
      ctx.state.confirmDedupKey = null;
      ctx.actions.rerender();
    }
  });
}

function ensureFilterDefaults(state) {
  if (!state.paperFilters || typeof state.paperFilters !== 'object') {
    state.paperFilters = {};
  }
  const f = state.paperFilters;
  if (f.query === undefined) f.query = '';
  if (f.date === undefined) f.date = '';
  if (!f.period) f.period = 'all';
  if (f.direction === undefined) f.direction = '';
  if (f.topic === undefined) f.topic = '';
  if (!f.download) f.download = 'all';
  if (!f.access) f.access = 'all';
  if (!f.status) f.status = 'all';
  if (!f.sort) f.sort = 'pushed';
  if (!f.inboxView) f.inboxView = 'active';
  return f;
}

function paperInboxState(p) {
  return p?.inbox_state || 'active';
}

function matchesInboxView(p, inboxView, hasQuery) {
  const st = paperInboxState(p);
  if (inboxView === 'active') return st === 'active';
  if (inboxView === 'archived') return st === 'archived';
  if (hasQuery) return true;
  return st !== 'hidden';
}

function refocusSearch(selectionStart, selectionEnd) {
  const nextInput = document.getElementById('paper-search-input');
  if (!nextInput) return;
  nextInput.focus();
  if (selectionStart != null) {
    try {
      nextInput.setSelectionRange(selectionStart, selectionEnd ?? selectionStart);
    } catch {
      // ignore selection error
    }
  }
}

export function renderPapersView(root, ctx) {
  const { state, actions } = ctx;
  bindEscapeHandler(ctx);
  const f = ensureFilterDefaults(state);
  const papers = Array.isArray(state.papers) ? state.papers : [];
  const prefs = state.preferences || {};
  const density = prefs.inbox_density === 'compact' ? 'compact' : 'comfortable';

  if (state.loading?.papers && !papers.length) {
    root.replaceChildren(
      el('div', { class: 'panel' },
        el('p', { class: 'meta-muted' }, '正在加载论文收件箱…'),
      ),
    );
    return;
  }

  if (state.errors?.papers && !papers.length) {
    root.replaceChildren(
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载论文列表失败：${state.errors.papers}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadPapers(true) }, '重试'),
      ),
    );
    return;
  }

  // Pool counts across inbox states
  let activeCount = 0;
  let archivedCount = 0;
  let unreadActiveCount = 0;
  let visibleTotalCount = 0;

  for (const p of papers) {
    const st = paperInboxState(p);
    if (st === 'active') {
      activeCount += 1;
      visibleTotalCount += 1;
      if (!p.read) unreadActiveCount += 1;
    } else if (st === 'archived') {
      archivedCount += 1;
      visibleTotalCount += 1;
    }
  }

  const q = (f.query || '').trim().toLowerCase();
  const viewPool = papers.filter((p) => matchesInboxView(p, f.inboxView, Boolean(q)));
  const latest = viewPool.map((p) => (p.pushed_date || dateKey(p.pushed_at))).filter(Boolean).sort().at(-1)
    || papers.map((p) => (p.pushed_date || dateKey(p.pushed_at))).filter(Boolean).sort().at(-1);
  const weeklyStart = latest ? new Date(Date.parse(latest) - 6 * 86400000).toISOString().slice(0, 10) : '';

  // Facets within current view pool
  const dateCounts = new Map();
  const dirCounts = new Map();
  const topicCounts = new Map();

  for (const p of viewPool) {
    const dk = (p.pushed_date || dateKey(p.pushed_at)) || dateKey(p.published) || '未知日期';
    dateCounts.set(dk, (dateCounts.get(dk) || 0) + 1);
    const dir = p.direction || '未分组';
    dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1);
    if (!f.direction || f.direction === dir) {
      const tp = p.topic || '未分类';
      topicCounts.set(tp, (topicCounts.get(tp) || 0) + 1);
    }
  }

  const datesSorted = Array.from(dateCounts.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  const dirsSorted = Array.from(dirCounts.entries());
  const topicsSorted = Array.from(topicCounts.entries());

  // Apply filters
  const filtered = viewPool.filter((p) => {
    const dk = (p.pushed_date || dateKey(p.pushed_at)) || dateKey(p.published) || '未知日期';
    if (f.date && dk !== f.date) return false;
    if (f.period === 'daily' && dk !== latest) return false;
    if (f.period === 'weekly' && (dk < weeklyStart || dk > latest)) return false;
    if (f.direction && (p.direction || '未分组') !== f.direction) return false;
    if (f.topic && (p.topic || '未分类') !== f.topic) return false;
    if (f.download === 'downloaded' && !p.downloaded) return false;
    if (f.download === 'missing' && p.downloaded) return false;
    if (f.access === 'oa' && !isPaperOA(p)) return false;
    if (f.access === 'closed' && isPaperOA(p)) return false;
    const fb = normalizeFeedback(p.feedback);
    if (f.status === 'unread' && p.read) return false;
    if (f.status === 'read' && !p.read) return false;
    if (f.status === 'liked' && fb !== 1) return false;
    if (f.status === 'disliked' && fb !== -1) return false;

    if (q) {
      const hay = [
        p.title,
        p.abstract,
        p.venue,
        p.key,
        p.doi,
        p.arxiv_id,
        p.topic,
        actions.topicLabel(p.topic),
        p.direction,
        ...parseAuthors(p.authors),
        p.payload?.llm?.tldr,
        p.payload?.llm?.reason,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Sort
  filtered.sort((a, b) => {
    if (f.sort === 'score') {
      const sa = displayScore(a.score) ?? -1;
      const sb = displayScore(b.score) ?? -1;
      if (sb !== sa) return sb - sa;
    } else if (f.sort === 'published') {
      const pa = String(a.published || '');
      const pb = String(b.published || '');
      if (pb !== pa) return pb.localeCompare(pa);
    }
    const ta = String(a.pushed_at || a.published || '');
    const tb = String(b.pushed_at || b.published || '');
    if (tb !== ta) return tb.localeCompare(ta);
    return (displayScore(b.score) ?? -1) - (displayScore(a.score) ?? -1);
  });

  const hasMoreFiltersActive = Boolean(
    f.topic || f.download !== 'all' || f.access !== 'all' || f.status !== 'all',
  );
  const hasActiveFilters = Boolean(
    f.query || f.date || f.period !== 'all' || f.direction || hasMoreFiltersActive,
  );

  const resetFilters = () => {
    Object.assign(f, {
      query: '',
      date: '',
      period: 'all',
      direction: '',
      topic: '',
      download: 'all',
      access: 'all',
      status: 'all',
    });
    actions.rerender();
  };

  // Header + Inbox View Switcher + Density Switcher
  const headerBar = el('div', { class: 'inbox-header-bar' },
    el('div', null,
      el('h1', { class: 'view-title' }, '论文收件箱'),
      el('p', { class: 'view-subtitle num' },
        `${unreadActiveCount} 篇未读 · 共 ${visibleTotalCount} 篇${latest ? ` · 最新 ${latest}` : ''}`),
    ),
    el('div', { class: 'view-actions' },
      el('div', { class: 'segmented', role: 'group', 'aria-label': '收件箱视图' },
        [
          ['active', `收件箱 (${activeCount})`],
          ['archived', `已归档 (${archivedCount})`],
          ['all', `全部 (${visibleTotalCount})`],
        ].map(([viewKey, label]) => el('button', {
          type: 'button',
          class: `segmented-btn${f.inboxView === viewKey ? ' is-active' : ''}`,
          'aria-pressed': f.inboxView === viewKey ? 'true' : 'false',
          onclick: () => {
            f.inboxView = viewKey;
            actions.rerender();
          },
        }, label)),
      ),
      el('div', { class: 'segmented', role: 'group', 'aria-label': '列表密度' },
        [
          ['compact', '紧凑'],
          ['comfortable', '适中'],
        ].map(([mode, label]) => el('button', {
          type: 'button',
          class: `segmented-btn${density === mode ? ' is-active' : ''}`,
          'aria-pressed': density === mode ? 'true' : 'false',
          onclick: () => {
            if (density === mode) return;
            if (!state.preferences) state.preferences = {};
            state.preferences.inbox_density = mode;
            if (typeof actions.updatePreferences === 'function') {
              Promise.resolve(actions.updatePreferences({ inbox_density: mode })).catch(() => {});
            }
            actions.rerender();
          },
        }, label)),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: Boolean(state.loading?.papers),
        onclick: () => actions.loadPapers(true),
      },
        icon('refresh', 14),
        state.loading?.papers ? '刷新中…' : '刷新',
      ),
    ),
  );

  // Search input preserving cursor across rerender
  const searchInput = el('input', {
    id: 'paper-search-input',
    type: 'text',
    inputmode: 'search',
    'aria-label': '搜索论文',
    class: 'input input-sm',
    placeholder: '搜索标题、作者、摘要或 DOI（按 / 聚焦）',
    value: f.query,
    oninput: (e) => {
      if (e.isComposing) return;
      f.query = e.target.value;
      const start = e.target.selectionStart;
      const end = e.target.selectionEnd;
      actions.rerender();
      refocusSearch(start, end);
    },
    oncompositionend: (e) => {
      f.query = e.target.value;
      const start = e.target.selectionStart;
      const end = e.target.selectionEnd;
      actions.rerender();
      refocusSearch(start, end);
    },
  });

  const dateValue = f.date || (f.period === 'all' ? '' : f.period);
  const dateOptions = [
    ['', '全部日期'],
    ['daily', '最新一期'],
    ['weekly', '近 7 天'],
    ...datesSorted.map(([date, count]) => [date, `${date} (${count})`]),
  ];

  const filteredKeys = filtered.map((p) => p.key);
  const filteredKeySet = new Set(filteredKeys);
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => state.selectedKeys.has(k));

  const filterBar = el('div', { class: 'filter-bar' },
    el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '8px',
        width: '100%',
      },
    },
      el('div', { class: 'search-box', style: { minWidth: '200px', flex: '1 1 220px' } },
        icon('search', 14),
        searchInput,
      ),
      el('select', {
        id: 'filter-date',
        class: 'select select-sm',
        style: { width: 'auto', minWidth: '112px' },
        'aria-label': '日期筛选',
        value: dateValue,
        onchange: (e) => {
          const val = e.target.value;
          f.period = ['daily', 'weekly'].includes(val) ? val : 'all';
          f.date = f.period === 'all' ? val : '';
          actions.rerender();
        },
      }, dateOptions.map(([k, label]) => el('option', { value: k }, label))),

      el('select', {
        id: 'filter-direction',
        class: 'select select-sm',
        style: { width: 'auto', minWidth: '112px' },
        'aria-label': '研究方向',
        value: f.direction,
        onchange: (e) => {
          f.direction = e.target.value;
          f.topic = '';
          actions.rerender();
        },
      },
        el('option', { value: '' }, '全部方向'),
        dirsSorted.map(([id, count]) => el('option', { value: id }, `${id} (${count})`)),
      ),

      el('select', {
        id: 'filter-sort',
        class: 'select select-sm',
        style: { width: 'auto', minWidth: '108px' },
        'aria-label': '排序方式',
        value: f.sort,
        onchange: (e) => {
          f.sort = e.target.value;
          actions.rerender();
        },
      },
        el('option', { value: 'pushed' }, '推送时间'),
        el('option', { value: 'score' }, '评分从高到低'),
        el('option', { value: 'published' }, '发表日期'),
      ),

      el('button', {
        type: 'button',
        class: `btn btn-secondary btn-sm${(state.moreFiltersOpen || hasMoreFiltersActive) ? ' is-active' : ''}`,
        'aria-expanded': state.moreFiltersOpen ? 'true' : 'false',
        onclick: () => {
          state.moreFiltersOpen = !state.moreFiltersOpen;
          actions.rerender();
        },
      },
        icon('filter', 13),
        hasMoreFiltersActive ? '更多筛选 · 已启用' : '更多筛选',
      ),

      hasActiveFilters ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: resetFilters,
      }, '清除筛选') : null,

      el('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px' } },
        el('span', { class: 'meta-muted num' }, `${filtered.length} / ${viewPool.length} 篇`),
        filtered.length > 0 ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => {
            if (allFilteredSelected) {
              filteredKeys.forEach((k) => state.selectedKeys.delete(k));
            } else {
              filteredKeys.forEach((k) => state.selectedKeys.add(k));
            }
            state.lastCheckedPaperKey = null;
            actions.rerender();
          },
        }, allFilteredSelected ? '取消全选' : `全选当前 (${filtered.length})`) : null,
      ),
    ),

    (state.moreFiltersOpen || hasMoreFiltersActive) ? el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '8px',
        width: '100%',
        paddingTop: '8px',
        marginTop: '8px',
        borderTop: '1px solid var(--border)',
      },
    },
      el('select', {
        id: 'filter-topic',
        class: 'select select-sm',
        style: { width: 'auto', minWidth: '130px' },
        'aria-label': '子方向',
        value: f.topic,
        onchange: (e) => { f.topic = e.target.value; actions.rerender(); },
      },
        el('option', { value: '' }, '全部子方向'),
        topicsSorted.map(([id, count]) => el('option', { value: id }, `${actions.topicLabel(id)} (${count})`)),
      ),
      el('select', {
        id: 'filter-download',
        class: 'select select-sm',
        style: { width: 'auto' },
        'aria-label': '本地 PDF 状态',
        value: f.download,
        onchange: (e) => { f.download = e.target.value; actions.rerender(); },
      },
        el('option', { value: 'all' }, 'PDF：全部'),
        el('option', { value: 'downloaded' }, 'PDF：已下载'),
        el('option', { value: 'missing' }, 'PDF：未下载'),
      ),
      el('select', {
        id: 'filter-access',
        class: 'select select-sm',
        style: { width: 'auto' },
        'aria-label': '获取途径',
        value: f.access,
        onchange: (e) => { f.access = e.target.value; actions.rerender(); },
      },
        el('option', { value: 'all' }, '途径：全部'),
        el('option', { value: 'oa' }, '途径：开放获取'),
        el('option', { value: 'closed' }, '途径：需授权'),
      ),
      el('select', {
        id: 'filter-status',
        class: 'select select-sm',
        style: { width: 'auto' },
        'aria-label': '阅读与反馈',
        value: f.status,
        onchange: (e) => { f.status = e.target.value; actions.rerender(); },
      },
        el('option', { value: 'all' }, '状态：全部'),
        el('option', { value: 'unread' }, '状态：未读'),
        el('option', { value: 'read' }, '状态：已读'),
        el('option', { value: 'liked' }, '状态：喜欢'),
        el('option', { value: 'disliked' }, '状态：不感兴趣'),
      ),
    ) : null,
  );

  // Batch action bar
  const selectedList = Array.from(state.selectedKeys);
  const outsideCount = selectedList.filter((k) => !filteredKeySet.has(k)).length;
  const batchBar = selectedList.length > 0 ? el('div', { class: 'batch-bar' },
    el('div', { class: 'paper-actions-group' },
      el('strong', { class: 'num' },
        outsideCount > 0
          ? `已选 ${selectedList.length} 篇（当前筛选外 ${outsideCount} 篇）`
          : `已选 ${selectedList.length} 篇`,
      ),
      outsideCount > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          for (const k of selectedList) {
            if (!filteredKeySet.has(k)) state.selectedKeys.delete(k);
          }
          actions.rerender();
        },
      }, '仅保留当前筛选') : null,
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          state.selectedKeys.clear();
          state.lastCheckedPaperKey = null;
          actions.rerender();
        },
      }, '清空'),
    ),
    el('div', { class: 'paper-actions-group' },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        onclick: () => handleBatchFetch(selectedList, ctx),
      }, '批量下载 PDF'),
      f.inboxView === 'archived' ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleBatchInboxState(selectedList, { inbox_state: 'active' }, ctx, '已移回收件箱'),
      }, '移回收件箱') : el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleBatchInboxState(selectedList, { inbox_state: 'archived' }, ctx, '已归档'),
      }, '归档'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleBatchInboxState(selectedList, { inbox_state: 'hidden' }, ctx, '已移出收件箱'),
      }, '移出收件箱'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleBatchMarkRead(selectedList, ctx),
      }, '标记已读'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleExport(selectedList, 'ris', ctx),
      }, 'RIS'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleExport(selectedList, 'bibtex', ctx),
      }, 'BibTeX'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleExport(selectedList, 'gbt7714', ctx),
      }, 'GB/T 7714'),
    ),
  ) : null;

  // List body
  const limit = state.paperLimit || 36;
  let listPane;
  if (papers.length === 0) {
    listPane = el('div', { class: 'panel empty-state' },
      el('h3', null, '收件箱为空'),
      el('p', null, '可从 GitHub 拉取云端日报，或前往「运行与同步」执行一次雷达检索。'),
      el('div', { style: { display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => actions.gitPull(false) }, '拉取云端日报'),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.navigate('ops') }, '运行与同步'),
      ),
    );
  } else if (filtered.length === 0) {
    listPane = el('div', { class: 'panel empty-state' },
      el('h3', null, f.inboxView === 'archived' && !hasActiveFilters ? '暂无已归档论文' : '没有匹配的论文'),
      el('p', null, f.inboxView === 'archived' && !hasActiveFilters ? '归档后的论文会保留在这里，便于随时查阅。' : '尝试调整日期、方向或搜索词。'),
      hasActiveFilters ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: resetFilters,
      }, '重置筛选') : null,
    );
  } else {
    const visibleSlice = filtered.slice(0, limit);
    listPane = el('div', { class: `paper-list ${density === 'compact' ? 'is-compact' : 'is-comfortable'}` },
      visibleSlice.map((p) => renderPaperRow(p, filteredKeys, density, ctx)),
      filtered.length > limit ? el('div', { style: { padding: '14px 16px', textAlign: 'center' } },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => {
            state.paperLimit = limit + 36;
            actions.rerender();
          },
        }, `显示更多（还有 ${filtered.length - limit} 篇）`),
      ) : null,
    );
  }

  // Active paper for Detail Pane
  const activePaper = state.activePaperKey
    ? (papers.find((p) => p.key === state.activePaperKey) || null)
    : null;
  const detailPane = activePaper ? renderDetailPane(activePaper, ctx) : null;

  root.replaceChildren(
    headerBar,
    filterBar,
    batchBar,
    el('div', { class: `inbox-layout${detailPane ? ' has-detail' : ''}` },
      listPane,
      detailPane,
    ),
  );
}

function renderPaperRow(p, filteredKeys, density, ctx) {
  const { state, actions } = ctx;
  const isSelected = state.selectedKeys.has(p.key);
  const isActive = state.activePaperKey === p.key;
  const llm = p.payload?.llm || {};
  const scoreVal = displayScore(p.score);
  const oa = isPaperOA(p);
  const fb = normalizeFeedback(p.feedback);
  const st = paperInboxState(p);
  const isArchived = st === 'archived';

  const topicDisplay = p.direction
    ? `${p.direction} · ${actions.topicLabel(p.topic)}`
    : actions.topicLabel(p.topic);

  const metaParts = [
    topicDisplay,
    p.venue,
    p.published,
    density === 'comfortable' && p.pushed_date ? `推送 ${p.pushed_date}` : '',
  ].filter(Boolean);

  const rowCls = [
    'paper-row',
    p.read ? 'is-read' : '',
    isSelected ? 'is-selected' : '',
    isActive ? 'is-active' : '',
  ].filter(Boolean).join(' ');

  const checkbox = el('input', {
    type: 'checkbox',
    class: 'paper-check',
    checked: isSelected,
    'aria-label': `选择 ${p.title || p.key}`,
    onclick: (e) => {
      e.stopPropagation();
      const targetChecked = e.target.checked;
      if (e.shiftKey && state.lastCheckedPaperKey && filteredKeys.includes(state.lastCheckedPaperKey)) {
        const a = filteredKeys.indexOf(state.lastCheckedPaperKey);
        const b = filteredKeys.indexOf(p.key);
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        for (const k of filteredKeys.slice(lo, hi + 1)) {
          if (targetChecked) state.selectedKeys.add(k);
          else state.selectedKeys.delete(k);
        }
      } else if (targetChecked) {
        state.selectedKeys.add(p.key);
      } else {
        state.selectedKeys.delete(p.key);
      }
      state.lastCheckedPaperKey = p.key;
      actions.rerender();
    },
  });

  const statusBadge = st === 'hidden'
    ? el('span', { class: 'badge badge-warn' }, '已移出')
    : p.downloaded
      ? el('span', { class: 'badge badge-ok' }, 'PDF')
      : oa
        ? el('span', { class: 'badge badge-accent' }, 'OA')
        : null;

  const unreadDot = !p.read
    ? el('span', { class: 'dot dot-ok', title: '未读', 'aria-label': '未读' })
    : null;

  const fbBadge = fb === 1
    ? el('span', { class: 'badge badge-ok', title: '已点赞' }, icon('thumbsUp', 12))
    : fb === -1
      ? el('span', { class: 'badge badge-err', title: '已点踩' }, icon('thumbsDown', 12))
      : null;

  const line1 = el('div', {
    class: 'paper-row-head',
    style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' },
  },
    checkbox,
    scoreVal !== null
      ? el('span', { class: `score-pill ${scoreClass(scoreVal)}`, title: '综合分' }, scoreVal.toFixed(1))
      : null,
    el('div', {
      class: 'paper-row-title',
      style: {
        fontWeight: p.read ? '500' : '650',
        flex: '1 1 auto',
        minWidth: '0',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: density === 'compact' ? 'nowrap' : 'normal',
      },
    }, p.title || p.key),
    statusBadge,
    unreadDot,
  );

  const pdfQuickAction = p.downloaded
    ? el('a', {
        class: 'btn btn-ghost btn-xs',
        href: api.paperPdfUrl(p.key),
        target: '_blank',
        rel: 'noopener noreferrer',
      }, density === 'compact' ? 'PDF' : '打开 PDF')
    : el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => handleBatchFetch([p.key], ctx),
      }, density === 'compact' ? '下载' : '下载 PDF');

  const archiveQuickBtn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-xs',
    onclick: () => handleSingleInboxState(p, isArchived ? 'active' : 'archived', ctx),
  }, isArchived ? '移回收件箱' : '归档');

  if (density === 'compact') {
    return el('article', {
      class: rowCls,
      dataset: { key: p.key },
      onclick: (e) => {
        if (e.target.closest('input, button, a, select, textarea, label')) return;
        state.activePaperKey = p.key;
        state.confirmDedupKey = null;
        actions.rerender();
      },
    },
      line1,
      el('div', {
        class: 'paper-row-sub',
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          marginTop: '3px',
          paddingLeft: '23px',
        },
      },
        el('div', {
          class: 'meta-muted num',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            minWidth: '0',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
          metaParts.join(' · '),
          fbBadge,
        ),
        el('div', { class: 'paper-row-actions', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: '0' } },
          pdfQuickAction,
          archiveQuickBtn,
        ),
      ),
    );
  }

  // Comfortable density
  const authorsText = formatAuthorsShort(p.authors, 3);
  const tldrText = llm.tldr || llm.reason || (p.abstract ? (p.abstract.length > 140 ? `${p.abstract.slice(0, 140)}…` : p.abstract) : '');

  return el('article', {
    class: rowCls,
    dataset: { key: p.key },
    onclick: (e) => {
      if (e.target.closest('input, button, a, select, textarea, label')) return;
      state.activePaperKey = p.key;
      state.confirmDedupKey = null;
      actions.rerender();
    },
  },
    line1,
    el('div', { style: { paddingLeft: '23px', marginTop: '4px' } },
      el('div', { class: 'meta-muted num' },
        [metaParts.join(' · '), authorsText].filter(Boolean).join(' · '),
      ),
      tldrText ? el('p', {
        style: {
          margin: '6px 0 0',
          fontSize: '13.5px',
          lineHeight: '1.55',
          color: 'var(--ink-2)',
          display: '-webkit-box',
          WebkitLineClamp: '2',
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
        },
      }, tldrText) : null,
      el('div', {
        class: 'paper-row-actions',
        style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '8px' },
      },
        pdfQuickAction,
        el('button', {
          type: 'button',
          class: `btn btn-ghost btn-xs${fb === 1 ? ' btn-active-like' : ''}`,
          'aria-pressed': fb === 1 ? 'true' : 'false',
          onclick: () => handleFeedback(p, fb === 1 ? 0 : 1, '', ctx),
        }, icon('thumbsUp', 12), '喜欢'),
        el('button', {
          type: 'button',
          class: `btn btn-ghost btn-xs${fb === -1 ? ' btn-active-dislike' : ''}`,
          'aria-pressed': fb === -1 ? 'true' : 'false',
          onclick: () => handleFeedback(p, fb === -1 ? 0 : -1, '', ctx),
        }, icon('thumbsDown', 12), '不感兴趣'),
        archiveQuickBtn,
      ),
    ),
  );
}

function renderDetailPane(p, ctx) {
  const { state, actions } = ctx;
  const llm = p.payload?.llm || {};
  const signals = p.payload?.signals || {};
  const scoreVal = displayScore(p.score);
  const oa = isPaperOA(p);
  const pdfUrl = paperPdfUrl(p);
  const pubUrl = safeUrl(p.payload?.publisher_url) || (p.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
  const codeUrl = safeUrl(p.payload?.code_url);
  const primaryLink = paperPrimaryLink(p);
  const accessBtns = getAccessButtons(p);
  const fb = normalizeFeedback(p.feedback);
  const watched = isInWatchlist(p, state.watchlist);
  const authors = parseAuthors(p.authors);
  const st = paperInboxState(p);
  const deliveryLabel = DELIVERY_LABELS[p.delivery] || p.delivery || '飞书';
  const signalBadges = renderSignalBadges(signals);
  const citationNode = renderCitationContext(p.payload?.citation_context);
  const topicDisplay = p.direction
    ? `${p.direction} · ${actions.topicLabel(p.topic)}`
    : actions.topicLabel(p.topic);

  return el('aside', { class: 'detail-pane', 'aria-label': '论文详情' },
    // Top bar
    el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        paddingBottom: '10px',
        borderBottom: '1px solid var(--border)',
        marginBottom: '12px',
      },
    },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        el('span', { class: 'badge' }, deliveryLabel),
        st === 'archived' ? el('span', { class: 'badge badge-accent' }, '已归档') : null,
        st === 'hidden' ? el('span', { class: 'badge badge-warn' }, '已移出') : null,
        p.dedup_cleared ? el('span', { class: 'badge badge-warn' }, '允许重推') : null,
      ),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
        el('button', {
          type: 'button',
          class: `btn btn-ghost btn-xs${p.read ? '' : ' is-unread'}`,
          onclick: () => handleToggleRead(p, ctx),
        },
          el('span', { class: `dot ${p.read ? 'dot-muted' : 'dot-ok'}` }),
          p.read ? '已读' : '标记已读',
        ),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          'aria-label': '关闭详情面板',
          title: '关闭 (Esc)',
          onclick: () => {
            state.activePaperKey = null;
            state.confirmDedupKey = null;
            actions.rerender();
          },
        }, icon('x', 15)),
      ),
    ),

    // Title
    el('h2', { style: { margin: '0 0 6px', fontSize: '16.5px', lineHeight: '1.4', fontWeight: '650' } },
      primaryLink
        ? el('a', {
            class: 'paper-title-link',
            href: primaryLink,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, p.title || p.key)
        : (p.title || p.key),
    ),

    // Full authors
    authors.length ? el('p', { class: 'meta-muted', style: { margin: '0 0 8px', lineHeight: '1.5' } }, authors.join(', ')) : null,

    // Venue / dates / topic
    el('div', { class: 'meta-muted num', style: { fontSize: '12.5px', lineHeight: '1.6' } },
      [
        topicDisplay,
        p.venue,
        p.published ? `发表 ${p.published}` : '',
        p.pushed_at ? `推送 ${formatTime(p.pushed_at)}` : (p.pushed_date ? `推送 ${p.pushed_date}` : ''),
      ].filter(Boolean).join(' · '),
    ),

    // Score breakdown
    renderScoreBreakdown(scoreVal, llm),

    // Signals
    signalBadges.length ? el('div', { class: 'paper-signals' }, signalBadges) : null,

    // Chinese TL;DR + reason
    (llm.tldr || llm.reason) ? el('div', { class: 'paper-digest' },
      llm.tldr ? el('p', { class: 'digest-tldr' },
        el('span', { class: 'digest-label' }, '摘要'),
        llm.tldr,
      ) : null,
      llm.reason ? el('p', { class: 'digest-reason' },
        el('span', { class: 'digest-label' }, '理由'),
        llm.reason,
      ) : null,
    ) : null,

    // Full abstract
    p.abstract ? el('div', { style: { marginTop: '12px' } },
      el('div', { class: 'field-label', style: { marginBottom: '4px' } }, '原文摘要'),
      el('p', { class: 'paper-abstract', style: { fontSize: '13.5px', margin: '0' } }, p.abstract),
    ) : null,

    citationNode,

    // Identifiers
    (p.arxiv_id || p.doi || p.openalex_id) ? el('div', { class: 'paper-ids', style: { marginTop: '10px' } },
      p.arxiv_id ? el('span', null, `arXiv:${p.arxiv_id}`) : null,
      p.doi ? el('span', null, `DOI:${p.doi}`) : null,
      p.openalex_id ? el('span', null, `OpenAlex:${p.openalex_id}`) : null,
    ) : null,

    // Primary PDF & external links
    el('div', {
      style: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: '6px',
        marginTop: '14px',
        paddingTop: '12px',
        borderTop: '1px solid var(--border)',
      },
    },
      p.downloaded ? [
        el('a', {
          class: 'btn btn-primary btn-sm',
          href: api.paperPdfUrl(p.key),
          target: '_blank',
          rel: 'noopener noreferrer',
        }, '打开本地 PDF'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => handleLocatePaper(p.key, ctx),
        }, '定位文件'),
      ] : [
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          onclick: () => handleBatchFetch([p.key], ctx),
        }, oa ? '下载 PDF' : '校园网下载'),
        oa && pdfUrl ? el('a', {
          class: 'btn btn-secondary btn-sm',
          href: pdfUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, 'OA 直链') : null,
      ],
      pubUrl ? el('a', {
        class: 'btn btn-secondary btn-sm',
        href: pubUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
      }, '出版商 / DOI') : null,
      ...accessBtns.map((b) => el('a', {
        class: 'btn btn-secondary btn-sm',
        href: b.url,
        target: '_blank',
        rel: 'noopener noreferrer',
      }, b.label)),
      p.arxiv_id ? el('a', {
        class: 'btn btn-ghost btn-sm',
        href: `https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}`,
        target: '_blank',
        rel: 'noopener noreferrer',
      }, 'arXiv') : null,
      codeUrl ? el('a', {
        class: 'btn btn-ghost btn-sm',
        href: codeUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
      }, '代码') : null,
    ),

    // Feedback section + optional dislike reason chips
    el('div', { style: { marginTop: '12px' } },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        el('button', {
          type: 'button',
          class: `btn btn-secondary btn-sm${fb === 1 ? ' btn-active-like' : ''}`,
          'aria-pressed': fb === 1 ? 'true' : 'false',
          onclick: () => handleFeedback(p, fb === 1 ? 0 : 1, '', ctx),
        }, icon('thumbsUp', 13), '喜欢'),
        el('button', {
          type: 'button',
          class: `btn btn-secondary btn-sm${fb === -1 ? ' btn-active-dislike' : ''}`,
          'aria-pressed': fb === -1 ? 'true' : 'false',
          onclick: () => handleFeedback(p, fb === -1 ? 0 : -1, '', ctx),
        }, icon('thumbsDown', 13), '不感兴趣'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          disabled: watched,
          onclick: () => handleAddWatchlist(p, ctx),
        }, icon('bookmark', 13), watched ? '已在追踪' : '加入追踪'),
      ),
      fb === -1 ? el('div', { class: 'feedback-popover', style: { marginTop: '8px' } },
        el('span', { class: 'meta-muted', style: { fontSize: '12px', marginRight: '6px' } }, '原因（可选）：'),
        DISLIKE_REASONS.map((chip) => {
          const active = p.feedback_reason === chip.id;
          return el('button', {
            type: 'button',
            class: `chip-btn${active ? ' is-active' : ''}`,
            'aria-pressed': active ? 'true' : 'false',
            onclick: () => handleFeedback(p, -1, active ? '' : chip.id, ctx),
          }, chip.label);
        }),
      ) : null,
    ),

    // Organization & history management
    el('div', {
      style: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px',
        marginTop: '12px',
        paddingTop: '10px',
        borderTop: '1px solid var(--border)',
      },
    },
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleToggleRead(p, ctx),
      }, p.read ? '标为未读' : '标为已读'),
      st === 'active' ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleSingleInboxState(p, 'archived', ctx),
      }, '归档') : el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleSingleInboxState(p, 'active', ctx),
      }, '移回收件箱'),
      st !== 'hidden' ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => handleSingleInboxState(p, 'hidden', ctx),
      }, '移出收件箱') : null,
      state.confirmDedupKey === p.key
        ? el('span', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' },
          },
            el('span', { class: 'meta-muted', style: { fontSize: '12px' } }, '清除去重后可能再次推荐：'),
            el('button', {
              type: 'button',
              class: 'btn btn-danger btn-xs',
              onclick: () => handleClearDedup(p, true, ctx),
            }, '确认'),
            el('button', {
              type: 'button',
              class: 'btn btn-ghost btn-xs',
              onclick: () => { state.confirmDedupKey = null; actions.rerender(); },
            }, '取消'),
          )
        : el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            disabled: Boolean(p.dedup_cleared),
            title: '清除去重记录，后续雷达运行可能会再次推荐该论文',
            onclick: () => {
              state.confirmDedupKey = p.key;
              actions.rerender();
            },
          }, p.dedup_cleared ? '已允许重推' : '允许重推'),
    ),
  );
}

async function handleToggleRead(p, ctx) {
  const prev = Boolean(p.read);
  p.read = !prev;
  ctx.actions.rerender();
  try {
    await api.postRead(p.key, p.read);
  } catch (err) {
    p.read = prev;
    ctx.actions.rerender();
    ctx.actions.toast(`更新阅读状态失败：${err.message}`, 'err');
  }
}

async function handleBatchMarkRead(keys, ctx) {
  const byKey = new Map((ctx.state.papers || []).map((p) => [p.key, p]));
  const targets = keys.filter((k) => {
    const row = byKey.get(k);
    return row && !row.read;
  });
  if (!targets.length) {
    ctx.actions.toast('所选论文均已标记为已读', 'info');
    return;
  }
  for (const k of targets) byKey.get(k).read = true;
  ctx.actions.rerender();
  const settled = await Promise.allSettled(targets.map((k) => api.postRead(k, true)));
  let failed = 0;
  settled.forEach((res, idx) => {
    if (res.status === 'rejected') {
      failed += 1;
      const row = byKey.get(targets[idx]);
      if (row) row.read = false;
    }
  });
  if (failed > 0) {
    ctx.actions.rerender();
    ctx.actions.toast(`有 ${failed} 篇标记已读失败`, 'warn');
  } else {
    ctx.actions.toast(`已标记 ${targets.length} 篇为已读`, 'ok');
  }
}

async function handleFeedback(p, label, reason, ctx) {
  const prevLabel = p.feedback;
  const prevReason = p.feedback_reason;
  const prefs = ctx.state.preferences || {};
  p.feedback = label;
  p.feedback_reason = label === -1 ? (reason || '') : '';
  ctx.actions.rerender();
  try {
    if (label === 0) {
      await api.deleteFeedback(p.key);
      ctx.actions.toast('已撤销反馈', 'ok');
    } else {
      await api.postFeedback(p.key, label, {
        reason: reason || '',
        actor: prefs.actor_name || '',
        scope: prefs.feedback_scope || 'shared',
      });
      if (label === 1) ctx.actions.toast('已标为喜欢', 'ok');
      else ctx.actions.toast(reason ? '已更新原因' : '已标为不感兴趣', 'ok');
    }
  } catch (err) {
    p.feedback = prevLabel;
    p.feedback_reason = prevReason;
    ctx.actions.rerender();
    ctx.actions.toast(`提交反馈失败：${err.message}`, 'err');
  }
}

async function handleSingleInboxState(p, nextState, ctx) {
  const prevState = p.inbox_state;
  const view = ctx.state.paperFilters?.inboxView || 'active';
  p.inbox_state = nextState;
  if (ctx.state.activePaperKey === p.key && !matchesInboxView(p, view, Boolean((ctx.state.paperFilters?.query || '').trim()))) {
    ctx.state.activePaperKey = null;
  }
  ctx.actions.rerender();
  try {
    await api.postPaperState([p.key], { inbox_state: nextState });
    const msgMap = { active: '已移回收件箱', archived: '已归档', hidden: '已移出收件箱' };
    ctx.actions.toast(msgMap[nextState] || '已更新状态', 'ok');
  } catch (err) {
    p.inbox_state = prevState;
    ctx.actions.rerender();
    ctx.actions.toast(`更新状态失败：${err.message}`, 'err');
  }
}

async function handleBatchInboxState(keys, payload, ctx, okMessage) {
  const byKey = new Map((ctx.state.papers || []).map((p) => [p.key, p]));
  const prevStates = keys.map((k) => [k, byKey.get(k)?.inbox_state]);
  const view = ctx.state.paperFilters?.inboxView || 'active';
  const hasQuery = Boolean((ctx.state.paperFilters?.query || '').trim());

  if (payload.inbox_state) {
    for (const k of keys) {
      const row = byKey.get(k);
      if (!row) continue;
      row.inbox_state = payload.inbox_state;
      if (ctx.state.activePaperKey === k && !matchesInboxView(row, view, hasQuery)) {
        ctx.state.activePaperKey = null;
      }
      if (!matchesInboxView(row, view, hasQuery)) {
        ctx.state.selectedKeys.delete(k);
      }
    }
  }
  ctx.actions.rerender();
  try {
    await api.postPaperState(keys, payload);
    ctx.actions.toast(`${okMessage}（${keys.length} 篇）`, 'ok');
  } catch (err) {
    for (const [k, st] of prevStates) {
      const row = byKey.get(k);
      if (row) row.inbox_state = st;
    }
    ctx.actions.rerender();
    ctx.actions.toast(`批量操作失败：${err.message}`, 'err');
  }
}

async function handleClearDedup(p, cleared, ctx) {
  const prev = Boolean(p.dedup_cleared);
  p.dedup_cleared = cleared;
  ctx.state.confirmDedupKey = null;
  ctx.actions.rerender();
  try {
    await api.postPaperState([p.key], { dedup_cleared: cleared });
    ctx.actions.toast('已允许重新推荐该论文', 'ok');
  } catch (err) {
    p.dedup_cleared = prev;
    ctx.actions.rerender();
    ctx.actions.toast(`操作失败：${err.message}`, 'err');
  }
}

async function handleLocatePaper(key, ctx) {
  try {
    await api.postOpenPaper(key);
    ctx.actions.toast('已在本地打开', 'ok');
  } catch (err) {
    ctx.actions.toast(`定位文件失败：${err.message}`, 'err');
  }
}

async function handleBatchFetch(keys, ctx) {
  try {
    const res = await api.postFetch({ keys });
    const jobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
    ctx.actions.trackJobs(jobs);
    ctx.actions.toast(
      `已提交 ${keys.length} 篇下载任务`,
      'ok',
      { label: '查看队列', onClick: () => ctx.actions.navigate('downloads') },
    );
  } catch (err) {
    ctx.actions.toast(`提交下载任务失败：${err.message}`, 'err');
  }
}

async function handleExport(keys, format, ctx) {
  try {
    const { blob, filename, text } = await api.postExport(keys, format);
    triggerBlobDownload(blob, filename);
    const labelMap = { ris: 'RIS', bibtex: 'BibTeX', gbt7714: 'GB/T 7714' };
    ctx.actions.toast(
      `已导出 ${keys.length} 篇 (${labelMap[format] || format})`,
      'ok',
      text ? {
        label: '查看并复制',
        onClick: () => ctx.actions.openModal(
          `导出预览 · ${filename}`,
          el('div', null,
            el('textarea', { class: 'textarea mono', readOnly: true, style: { minHeight: '260px' }, value: text }),
          ),
          [
            el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              onclick: async () => {
                const ok = await copyText(text);
                ctx.actions.toast(ok ? '已复制' : '复制失败，请手动全选', ok ? 'ok' : 'warn');
              },
            }, '复制全部'),
          ],
        ),
      } : null,
    );
  } catch (err) {
    ctx.actions.toast(`导出失败：${err.message}`, 'err');
  }
}

async function handleAddWatchlist(p, ctx) {
  const entry = {};
  if (p.title) entry.title = p.title;
  if (p.doi) entry.doi = p.doi;
  if (p.arxiv_id) entry.arxiv_id = p.arxiv_id;
  if (p.openalex_id) entry.openalex_id = p.openalex_id;
  if (!entry.doi && !entry.arxiv_id && !entry.openalex_id && !entry.title) {
    ctx.actions.toast('缺少可用标识符，无法加入追踪', 'warn');
    return;
  }
  try {
    const data = await api.postWatchlist({ add: [entry] });
    if (data && (data.papers || data.authors)) {
      ctx.state.watchlist = data;
    } else {
      await ctx.actions.loadWatchlist(true);
    }
    ctx.actions.rerender();
    ctx.actions.toast('已加入追踪', 'ok');
  } catch (err) {
    ctx.actions.toast(`加入追踪失败：${err.message}`, 'err');
  }
}
