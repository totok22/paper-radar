import {
  api, el, setChildren, icon, safeUrl, dateKey, formatTime, triggerBlobDownload, copyText,
  displayScore, scoreClass, paperPdfUrl, isPaperOA, paperPrimaryLink,
  parseAuthors, formatAuthorsShort, getAccessButtons, isInWatchlist,
  extractSubScores, renderCitationContext, chunkArray, doiUrl, arxivAbsUrl,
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
const DOWNLOAD_BATCH_LIMIT = 100;

// Module-scoped cache of currently rendered paper objects in visual order for keyboard navigation
let visiblePapersCache = [];

function normalizeFeedback(val) {
  if (val === 1 || val === '1' || val === 'like' || val === true) return 1;
  if (val === -1 || val === '-1' || val === 'dislike' || val === false) return -1;
  return 0;
}

function paperInboxState(p) {
  return p?.inbox_state === 'archived' || p?.inbox_state === 'hidden' ? 'archived' : 'active';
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
  if (f.inboxView !== 'archived') f.inboxView = 'active';
  if (f.status === 'unread' || f.status === 'read') f.status = 'all';
  return f;
}

function safeWeeklyStart(latestIsoDate) {
  if (!latestIsoDate || !/^\d{4}-\d{2}-\d{2}$/.test(latestIsoDate)) return '';
  const ts = Date.parse(`${latestIsoDate}T00:00:00Z`);
  if (Number.isNaN(ts)) return '';
  return new Date(ts - 6 * 86400000).toISOString().slice(0, 10);
}

function formatWeekdayShort(yyyyMmDd) {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return '';
  const ts = Date.parse(`${yyyyMmDd}T00:00:00Z`);
  if (Number.isNaN(ts)) return '';
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return names[new Date(ts).getUTCDay()] || '';
}

function focusRowByKey(key) {
  if (!key) return;
  const node = document.querySelector(`#view-root .paper-row[data-key="${CSS.escape(key)}"]`);
  if (node instanceof HTMLElement) {
    node.focus({ preventScroll: true });
    node.firstElementChild?.scrollIntoView({ block: 'nearest' });
  }
}

function primaryCopyIdentifier(p) {
  if (p.arxiv_id) return `arXiv:${p.arxiv_id}`;
  if (p.doi) return p.doi;
  return paperPrimaryLink(p) || p.title || p.key;
}

function clearPaperSelection(state) {
  state.selectedKeys.clear();
  state.lastCheckedPaperKey = null;
  state.paperRangeSelection = null;
}

function selectPaper(key, orderedKeys, state, extend, from = key) {
  if (!extend) {
    if (state.selectedKeys.has(key)) state.selectedKeys.delete(key);
    else state.selectedKeys.add(key);
    state.lastCheckedPaperKey = key;
    state.paperRangeSelection = null;
    return;
  }
  if (!state.paperRangeSelection) {
    const anchor = orderedKeys.includes(state.lastCheckedPaperKey) ? state.lastCheckedPaperKey : from;
    state.paperRangeSelection = { anchor, before: new Set(state.selectedKeys) };
  }
  const { anchor, before } = state.paperRangeSelection;
  const a = orderedKeys.indexOf(anchor);
  const b = orderedKeys.indexOf(key);
  state.selectedKeys = new Set([...before, ...orderedKeys.slice(Math.min(a, b), Math.max(a, b) + 1)]);
}

function togglePaperDetail(p, { state, actions }) {
  state.focusedPaperKey = p.key;
  if (state.expandedPapers.has(p.key)) {
    state.expandedPapers.delete(p.key);
  } else {
    state.expandedPapers.add(p.key);
  }
  actions.rerender();
  focusRowByKey(p.key);
}

function exportMenu(keys, ctx) {
  return [['RIS（Zotero）', 'ris'], ['BibTeX', 'bibtex'], ['GB/T 7714', 'gbt7714']].map(([label, format]) => ({
    label, icon: 'fileText', onClick: () => handleExport(keys, format, ctx),
  }));
}

function buildPaperContextMenuItems(p, ctx) {
  const { state, actions } = ctx;
  const showing = state.expandedPapers.has(p.key);

  return [
    {
      label: showing ? '收起详情' : '查看详情',
      icon: showing ? 'chevronDown' : 'chevronRight',
      hint: 'Enter',
      onClick: () => togglePaperDetail(p, ctx),
    },
    { separator: true },
    p.downloaded ? {
      label: '在本地文件夹定位',
      icon: 'folder',
      onClick: () => handleLocatePaper(p.key, ctx),
    } : null,
    {
      label: `复制标识 (${p.arxiv_id ? `arXiv:${p.arxiv_id}` : (p.doi ? 'DOI' : '链接')})`,
      icon: 'copy',
      hint: 'C',
      onClick: async () => {
        const val = primaryCopyIdentifier(p);
        const ok = await copyText(val);
        actions.toast(ok ? `已复制：${val}` : '复制失败', ok ? 'ok' : 'warn');
      },
    },
    {
      label: '复制论文标题',
      icon: 'copy',
      onClick: async () => {
        const ok = await copyText(p.title || p.key);
        actions.toast(ok ? '已复制论文标题' : '复制失败', ok ? 'ok' : 'warn');
      },
    },
    { separator: true },
    ...exportMenu([p.key], ctx),
    showing ? { separator: true } : null,
    showing ? {
      label: '永久删除论文…',
      icon: 'trash',
      danger: true,
      onClick: () => confirmDeletePaper(p, ctx),
    } : null,
  ].filter(Boolean);
}

export function handlePapersKeydown(e, ctx) {
  const { state, actions } = ctx;
  const active = document.activeElement;
  const focusedRow = active?.closest('.paper-row');
  const orderedKeys = visiblePapersCache.map((p) => p.key);

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a' && focusedRow) {
    if (!orderedKeys.length) return;
    e.preventDefault();
    orderedKeys.forEach((key) => state.selectedKeys.add(key));
    state.paperRangeSelection = null;
    state.lastCheckedPaperKey = null;
    actions.rerender();
    focusRowByKey(focusedRow.dataset.key);
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === '/') {
    const search = document.getElementById('paper-search-input');
    if (search) {
      e.preventDefault();
      search.focus();
    }
    return;
  }
  if (e.key === 'Escape') {
    if (state.selectedKeys.size) clearPaperSelection(state);
    else if (!state.expandedPapers.delete(state.focusedPaperKey)) return;
    e.preventDefault();
    actions.rerender();
    focusRowByKey(state.focusedPaperKey);
    return;
  }
  if (!orderedKeys.length) return;

  const key = e.key.toLowerCase();
  const idx = orderedKeys.indexOf(focusedRow?.dataset.key || state.focusedPaperKey);
  const step = key === 'arrowdown' || key === 'j' ? 1 : key === 'arrowup' || key === 'k' ? -1 : 0;
  if (step && (active === document.body || active === focusedRow)) {
    e.preventDefault();
    const next = orderedKeys[idx < 0 ? 0 : Math.max(0, Math.min(orderedKeys.length - 1, idx + step))];
    if (e.shiftKey) selectPaper(next, orderedKeys, state, true, orderedKeys[idx] || next);
    else state.paperRangeSelection = null;
    state.focusedPaperKey = next;
    if (e.shiftKey) actions.rerender();
    focusRowByKey(next);
    return;
  }

  if (idx < 0 || !focusedRow || active !== focusedRow) return;
  const paper = visiblePapersCache[idx];
  if (key === 'enter') {
    e.preventDefault();
    togglePaperDetail(paper, ctx);
  } else if (key === ' ' || key === 'x') {
    e.preventDefault();
    selectPaper(paper.key, orderedKeys, state, e.shiftKey);
    actions.rerender();
    focusRowByKey(paper.key);
  } else if (key === 'contextmenu' || (e.shiftKey && key === 'f10')) {
    e.preventDefault();
    const bounds = focusedRow.getBoundingClientRect();
    actions.openContextMenu({ x: bounds.left + 12, y: bounds.bottom }, buildPaperContextMenuItems(paper, ctx), focusedRow);
  } else if (!state.selectedKeys.size) {
    if (key === 'o') {
      const url = paperPrimaryLink(paper);
      if (url) {
        e.preventDefault();
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } else if (key === 'p') {
      e.preventDefault();
      if (paper.downloaded) window.open(api.paperPdfUrl(paper.key), '_blank', 'noopener,noreferrer');
      else handleBatchFetch([paper.key], ctx);
    } else if (key === 'l' || key === 'd') {
      e.preventDefault();
      const label = key === 'l' ? 1 : -1;
      handleFeedback(paper, normalizeFeedback(paper.feedback) === label ? 0 : label, '', ctx);
    } else if (key === 'e' || key === 'a') {
      e.preventDefault();
      handleInboxChange([paper], paperInboxState(paper) === 'active' ? 'archived' : 'active', ctx);
    } else if (key === 'w') {
      e.preventDefault();
      if (!isInWatchlist(paper, state.watchlist)) handleAddWatchlist(paper, ctx);
    } else if (key === 'c') {
      e.preventDefault();
      const val = primaryCopyIdentifier(paper);
      copyText(val).then((ok) => actions.toast(ok ? `已复制：${val}` : '复制失败', ok ? 'ok' : 'warn'));
    }
  }
}

export function renderPapersView(root, ctx) {
  const { state, actions } = ctx;
  const f = ensureFilterDefaults(state);
  const papers = Array.isArray(state.papers) ? state.papers : [];
  const prefs = state.preferences || {};
  const density = prefs.inbox_density === 'compact' ? 'compact' : 'comfortable';

  if (state.loading?.papers && !papers.length) {
    visiblePapersCache = [];
    setChildren(root,
      el('div', { class: 'panel' },
        el('p', { class: 'meta-muted', style: { margin: '0' } }, '正在加载论文收件箱…'),
      ),
    );
    return;
  }

  if (state.errors?.papers && !papers.length) {
    visiblePapersCache = [];
    setChildren(root,
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载论文列表失败：${state.errors.papers}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadPapers(true) }, '重试'),
      ),
    );
    return;
  }

  const activeCount = papers.filter((p) => paperInboxState(p) === 'active').length;
  const archivedCount = papers.length - activeCount;

  const q = (f.query || '').trim().toLowerCase();
  const viewPool = papers.filter((p) => paperInboxState(p) === f.inboxView);
  const latest = viewPool.map((p) => (p.pushed_date || dateKey(p.pushed_at))).filter(Boolean).sort().at(-1)
    || papers.map((p) => (p.pushed_date || dateKey(p.pushed_at))).filter(Boolean).sort().at(-1)
    || '';
  const weeklyStart = safeWeeklyStart(latest);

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

  const filtered = viewPool.filter((p) => {
    const dk = (p.pushed_date || dateKey(p.pushed_at)) || dateKey(p.published) || '未知日期';
    if (f.date && dk !== f.date) return false;
    if (f.period === 'daily' && dk !== latest) return false;
    if (f.period === 'weekly' && (!weeklyStart || dk < weeklyStart || dk > latest)) return false;
    if (f.direction && (p.direction || '未分组') !== f.direction) return false;
    if (f.topic && (p.topic || '未分类') !== f.topic) return false;
    if (f.download === 'downloaded' && !p.downloaded) return false;
    if (f.download === 'missing' && p.downloaded) return false;
    if (f.access === 'oa' && !isPaperOA(p)) return false;
    if (f.access === 'closed' && isPaperOA(p)) return false;
    const fb = normalizeFeedback(p.feedback);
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
        ...(p.payload?.signals?.rigor_hits || []),
        p.payload?.signals?.venue_name,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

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

  const toolbar = el('div', { class: 'view-toolbar' },
    el('div', { class: 'view-toolbar-left' },
      el('div', { class: 'segmented', role: 'group', 'aria-label': '收件箱视图' },
        [
          ['active', `收件箱 (${activeCount})`],
          ['archived', `已归档 (${archivedCount})`],
        ].map(([viewKey, label]) => el('button', {
          type: 'button',
          id: `paper-view-${viewKey}`,
          class: `segmented-btn${f.inboxView === viewKey ? ' is-active' : ''}`,
          'aria-pressed': f.inboxView === viewKey ? 'true' : 'false',
          onclick: () => {
            f.inboxView = viewKey;
            clearPaperSelection(state);
            state.expandedPapers.clear();
            state.focusedPaperKey = null;
            state.paperLimit = 50;
            actions.rerender();
            document.getElementById(`paper-view-${viewKey}`)?.focus();
          },
        }, label)),
      ),
    ),
    el('div', { class: 'view-actions' },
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
            if (typeof actions.updatePreferences === 'function') {
              actions.updatePreferences({ inbox_density: mode });
            }
          },
        }, label)),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: Boolean(state.loading?.papers),
        onclick: () => actions.loadPapers(true),
      },
        icon('refresh', 13),
        state.loading?.papers ? '刷新中…' : '刷新',
      ),
    ),
  );

  const searchInput = el('input', {
    id: 'paper-search-input',
    type: 'text',
    inputmode: 'search',
    'aria-label': '搜索论文',
    class: 'input input-sm',
    placeholder: '搜索标题、摘要、评价、基准或 arXiv / DOI（按 / 聚焦）',
    value: f.query,
    oninput: (e) => {
      if (e.isComposing) return;
      f.query = e.target.value;
      actions.rerender();
    },
    oncompositionend: (e) => {
      f.query = e.target.value;
      actions.rerender();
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
  const limit = state.paperLimit || 50;
  const visibleSlice = filtered.slice(0, limit);
  const visibleKeys = visibleSlice.map((p) => p.key);
  const selectionScope = JSON.stringify(f);
  if (state.paperSelectionScope !== selectionScope || state.lastCheckedPaperKey && !visibleKeys.includes(state.lastCheckedPaperKey)) {
    state.lastCheckedPaperKey = null;
    state.paperRangeSelection = null;
    state.paperSelectionScope = selectionScope;
  }
  for (const key of state.selectedKeys) {
    if (!filteredKeySet.has(key)) state.selectedKeys.delete(key);
  }
  const allVisibleSelected = visibleKeys.length > 0 && visibleKeys.every((k) => state.selectedKeys.has(k));
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => state.selectedKeys.has(k));
  const selectKeys = (keys, checked = true) => {
    keys.forEach((key) => checked ? state.selectedKeys.add(key) : state.selectedKeys.delete(key));
    state.lastCheckedPaperKey = null;
    state.paperRangeSelection = null;
    actions.rerender();
  };

  const filterBar = el('div', { class: 'filter-bar' },
    el('div', { class: 'filter-bar-row' },
      el('div', { class: 'search-box' },
        icon('search', 14),
        searchInput,
      ),
      el('select', {
        id: 'filter-date',
        class: 'select select-sm',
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
        'aria-label': '排序方式',
        value: f.sort,
        onchange: (e) => {
          f.sort = e.target.value;
          actions.rerender();
        },
      },
        el('option', { value: 'pushed' }, '按推送批次'),
        el('option', { value: 'score' }, '按综合分高低'),
        el('option', { value: 'published' }, '按发表日期'),
      ),

      el('button', {
        type: 'button',
        id: 'btn-more-filters',
        class: `btn btn-secondary btn-sm${(state.moreFiltersOpen || hasMoreFiltersActive) ? ' is-active' : ''}`,
        'aria-expanded': state.moreFiltersOpen ? 'true' : 'false',
        onclick: () => {
          state.moreFiltersOpen = !state.moreFiltersOpen;
          actions.rerender();
        },
      },
        icon('filter', 13),
        hasMoreFiltersActive ? '筛选 · 已启用' : '筛选',
      ),

      hasActiveFilters ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: resetFilters,
      }, '清除筛选') : null,

      el('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px' } },
        el('span', { class: 'meta-muted num' }, filtered.length === viewPool.length
          ? `${filtered.length} 篇` : `${filtered.length} / ${viewPool.length} 篇`),
        visibleKeys.length > 0 ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => selectKeys(visibleKeys, !allVisibleSelected),
        }, allVisibleSelected ? '取消选择已显示论文' : `选择已显示的 ${visibleKeys.length} 篇`) : null,
      ),
    ),

    (state.moreFiltersOpen || hasMoreFiltersActive) ? el('div', { class: 'filter-bar-more' },
      el('select', {
        id: 'filter-topic',
        class: 'select select-sm',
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
        'aria-label': '论文反馈',
        value: f.status,
        onchange: (e) => { f.status = e.target.value; actions.rerender(); },
      },
        el('option', { value: 'all' }, '全部反馈'),
        el('option', { value: 'liked' }, '喜欢'),
        el('option', { value: 'disliked' }, '不感兴趣'),
      ),
    ) : null,
  );

  // List body
  let listPane;
  if (papers.length === 0) {
    visiblePapersCache = [];
    listPane = el('div', { class: 'panel empty-state' },
      el('h3', null, f.inboxView === 'archived' ? '暂无已归档论文' : '收件箱为空'),
      f.inboxView === 'active' ? el('p', null, '可从 GitHub 拉取云端日报，或前往「运行与计划」执行一次雷达检索。') : null,
      f.inboxView === 'active' ? el('div', { style: { display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => actions.gitPull(false) }, '拉取云端日报'),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.navigate('ops') }, '运行与计划'),
      ) : null,
    );
  } else if (filtered.length === 0) {
    visiblePapersCache = [];
    const allArchivedCase = f.inboxView === 'active' && !hasActiveFilters && archivedCount > 0;
    listPane = el('div', { class: 'panel empty-state' },
      el('h3', null,
        allArchivedCase
          ? '收件箱已全部处理完'
          : (f.inboxView === 'archived' && !hasActiveFilters ? '暂无已归档论文' : '没有匹配的论文')),
      el('p', null,
        allArchivedCase
          ? `共有 ${archivedCount} 篇论文保存在归档库中。`
          : (f.inboxView === 'archived' && !hasActiveFilters ? '归档后的论文会保留在这里，便于随时检索导出。' : '尝试调整筛选条件或搜索关键词。')),
      el('div', { style: { display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' } },
        hasActiveFilters ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: resetFilters,
        }, '重置筛选') : null,
        allArchivedCase ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => { f.inboxView = 'archived'; actions.rerender(); },
        }, `查看已归档 (${archivedCount})`) : null,
      ),
    );
  } else {
    visiblePapersCache = visibleSlice;

    const groupByDate = f.sort === 'pushed' && !f.date && f.period !== 'daily';
    const children = [];
    if (groupByDate) {
      let currentGroupDate = null;
      let groupStartIdx = 0;
      const groups = [];
      for (let i = 0; i < visibleSlice.length; i += 1) {
        const p = visibleSlice[i];
        const dk = (p.pushed_date || dateKey(p.pushed_at)) || dateKey(p.published) || '未知日期';
        if (dk !== currentGroupDate) {
          if (currentGroupDate !== null) {
            groups.push({ date: currentGroupDate, items: visibleSlice.slice(groupStartIdx, i) });
          }
          currentGroupDate = dk;
          groupStartIdx = i;
        }
      }
      if (currentGroupDate !== null) {
        groups.push({ date: currentGroupDate, items: visibleSlice.slice(groupStartIdx) });
      }

      for (const grp of groups) {
        const grpKeys = grp.items.map((x) => x.key);
        const allGrpSelected = grpKeys.every((k) => state.selectedKeys.has(k));
        const wk = formatWeekdayShort(grp.date);
        children.push(
          el('div', { class: 'paper-date-group' },
            el('span', { class: 'num' }, `${grp.date}${wk ? ` ${wk}` : ''} · ${grp.items.length} 篇`),
            groups.length > 1 ? el('div', { class: 'paper-date-group-actions' },
              el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-xs',
                onclick: () => selectKeys(grpKeys, !allGrpSelected),
              }, allGrpSelected ? '取消本批' : `选择本批已显示的 ${grpKeys.length} 篇`),
            ) : null,
          ),
        );
        for (const p of grp.items) {
          children.push(renderPaperRow(p, visibleKeys, density, true, ctx));
        }
      }
    } else {
      for (const p of visibleSlice) {
        children.push(renderPaperRow(p, visibleKeys, density, false, ctx));
      }
    }

    if (filtered.length > limit || limit > 50) {
      children.push(
        el('div', { class: 'citation-toggle-row', style: { padding: '12px 16px', marginTop: '0' } },
          el('span', { class: 'meta-muted num' }, `已显示 ${visibleSlice.length} / ${filtered.length} 篇`),
          el('div', { class: 'paper-actions-group' },
            filtered.length > limit ? el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              onclick: () => {
                state.paperLimit = limit + 50;
                actions.rerender();
              },
            }, `显示更多（还有 ${filtered.length - limit} 篇）`) : null,
            filtered.length - limit > 50 && filtered.length <= 500 ? el('button', {
              type: 'button',
              class: 'btn btn-ghost btn-sm',
              onclick: () => {
                state.paperLimit = filtered.length;
                actions.rerender();
              },
            }, '显示全部') : null,
            limit > 50 ? el('button', {
              type: 'button',
              class: 'btn btn-ghost btn-sm',
              onclick: () => {
                state.paperLimit = 50;
                actions.rerender();
              },
            }, '收起至前 50 篇 ▴') : null,
          ),
        ),
      );
    }

    listPane = el('div', {
      class: `paper-list ${density === 'compact' ? 'is-compact' : 'is-comfortable'}`,
      role: 'list',
      'aria-label': '论文列表（支持上下键、回车展开、右键菜单）',
    }, children);
  }

  const selection = filtered.filter((p) => state.selectedKeys.has(p.key));
  const selectedKeys = selection.map((p) => p.key);
  const downloadKeys = selection.filter((p) => !p.downloaded).map((p) => p.key);
  const moveBack = f.inboxView === 'archived';
  const batchBar = selection.length > 0 ? el('div', { class: 'batch-bar' },
    el('div', { class: 'paper-actions-group' },
      el('strong', { class: 'num', role: 'status' }, `已选 ${selection.length} 篇`),
      allVisibleSelected && !allFilteredSelected ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => selectKeys(filteredKeys),
      }, `选择全部 ${filteredKeys.length} 篇筛选结果`) : null,
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          clearPaperSelection(state);
          actions.rerender();
          focusRowByKey(state.focusedPaperKey || visibleKeys[0]);
        },
      }, '取消选择'),
    ),
    el('div', { class: 'paper-actions-group' },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: selectedKeys.some((key) => state.pendingPaperKeys.has(key)),
        onclick: () => handleInboxChange(selection, moveBack ? 'active' : 'archived', ctx),
      }, moveBack ? '移回收件箱' : '归档'),
      downloadKeys.length > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleBatchFetch(downloadKeys, ctx),
      }, downloadKeys.length > DOWNLOAD_BATCH_LIMIT
        ? `下载 PDF（前 ${DOWNLOAD_BATCH_LIMIT} 篇）` : `下载 PDF（${downloadKeys.length} 篇）`) : null,
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        'aria-haspopup': 'menu',
        onclick: (e) => actions.openContextMenu(e, exportMenu(selectedKeys, ctx), e.currentTarget),
      }, '导出', icon('chevronDown', 12)),
    ),
  ) : null;

  setChildren(root,
    toolbar,
    filterBar,
    listPane,
    batchBar,
  );
}

function renderSubScorePills(llm) {
  const subs = extractSubScores(llm);
  if (!subs.length) return null;
  return el('div', { class: 'subscore-strip', title: 'LLM 精审子维度评分（满分 10）' },
    subs.map((s) => el('span', { class: `subscore-pill${s.value >= 8 ? ' is-high' : ''}` },
      s.label,
      el('strong', null, String(s.value)),
    )),
  );
}

function renderInboxButton(p, ctx) {
  const archive = paperInboxState(p) === 'active';
  const label = archive ? '归档' : '移回收件箱';
  return el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-xs',
    title: `${label} (E)`,
    disabled: ctx.state.pendingPaperKeys.has(p.key),
    onclick: () => handleInboxChange([p], archive ? 'archived' : 'active', ctx),
  }, label);
}

function renderRowFeedback(p, ctx) {
  const feedback = normalizeFeedback(p.feedback);
  const pending = ctx.state.pendingPaperFeedback.has(p.key);
  return el('div', { class: 'paper-row-feedback', role: 'group', 'aria-label': '推荐反馈' },
    [[1, '喜欢', 'thumbsUp', 'btn-active-like', 'L'], [-1, '不感兴趣', 'thumbsDown', 'btn-active-dislike', 'D']]
      .map(([label, text, symbol, activeClass, shortcut]) => el('button', {
        id: `paper-feedback-${label}-${encodeURIComponent(p.key)}`,
        type: 'button',
        class: `btn btn-ghost btn-xs btn-icon-xs${feedback === label ? ` ${activeClass}` : ''}`,
        'aria-label': text,
        'aria-pressed': String(feedback === label),
        'aria-disabled': String(pending),
        title: `${feedback === label ? '撤销' : ''}${text} (${shortcut})`,
        onclick: () => handleFeedback(p, feedback === label ? 0 : label, '', ctx),
      }, icon(symbol, 14))),
  );
}

function renderDislikeReasons(p, ctx) {
  if (normalizeFeedback(p.feedback) !== -1) return null;
  const headingId = `paper-reasons-${encodeURIComponent(p.key)}`;
  const pending = ctx.state.pendingPaperFeedback.has(p.key);
  return el('div', { class: 'paper-dislike-reasons', role: 'group', 'aria-labelledby': headingId },
    el('span', { id: headingId, class: 'meta-muted' }, '不感兴趣原因（可选）'),
    DISLIKE_REASONS.map((chip) => {
      const active = p.feedback_reason === chip.id;
      return el('button', {
        id: `${headingId}-${chip.id}`,
        type: 'button',
        class: `dislike-chip${active ? ' is-active' : ''}`,
        'aria-pressed': String(active),
        'aria-disabled': String(pending),
        onclick: () => handleFeedback(p, -1, active ? '' : chip.id, ctx),
      }, chip.label);
    }),
  );
}

function renderPaperDigest(p, expanded) {
  const llm = p.payload?.llm || {};
  const abstract = (p.abstract || '').trim();
  const modelSummary = (llm.tldr || '').trim();
  const summary = llm.heuristic && abstract ? '' : modelSummary;
  const preview = summary || abstract;
  const shown = expanded && abstract && preview === abstract ? '' : preview;
  const reason = (llm.reason || '').trim();
  if (!shown && !reason) return null;
  const label = summary ? '摘要' : p.abstract_source === 'search_summary' ? '检索摘录' : '原文摘录';
  return el('div', { class: `paper-digest-inline inbox-paper-digest${expanded ? '' : ' is-preview'}` },
    shown ? el('p', { class: 'digest-line' },
      el('span', { class: 'digest-tag' }, label), shown,
    ) : null,
    reason ? el('p', { class: 'digest-line is-reason' },
      el('span', { class: 'digest-tag is-reason-tag' }, '评价'), reason,
    ) : null,
  );
}

function paperSourceLink(link, attrs = {}) {
  return el('a', {
    href: link.url,
    target: '_blank',
    rel: 'noopener noreferrer',
    ...attrs,
  }, link.label, icon('external', 11));
}

function paperAccessLinks(p, primaryLink, pdfUrl) {
  // DOI slashes can be sent either literally or encoded. Keep campus proxy routes distinct.
  const identity = (url) => {
    const parsed = new URL(url, window.location.origin);
    if (['doi.org', 'dx.doi.org'].includes(parsed.hostname)) {
      return `doi:${parsed.pathname.replace(/%2f/ig, '/').slice(1).toLowerCase()}`;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
  };
  const seen = new Set(primaryLink ? [identity(primaryLink)] : []);
  const candidates = [
    { label: '在线阅读 PDF', url: pdfUrl },
    { label: '正式版', url: doiUrl(p.version?.doi) },
    { label: '出版商页面', url: safeUrl(p.payload?.publisher_url) || doiUrl(p.doi) },
    { label: 'arXiv 页面', url: arxivAbsUrl(p.arxiv_id) },
    ...getAccessButtons(p),
    { label: '项目代码', url: safeUrl(p.payload?.code_url) },
  ];
  return candidates.filter(({ url }) => {
    if (!url) return false;
    const key = identity(url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function renderInlineExpandedBlock(p, { compact, primaryLink, pdfUrl, benchmarks, ctx }) {
  const { actions } = ctx;
  const detailsId = `paper-details-${encodeURIComponent(p.key)}`;
  const authors = parseAuthors(p.authors);
  const abstract = (p.abstract || '').trim();
  const citations = renderCitationContext(p.payload?.citation_context);
  const links = paperAccessLinks(p, primaryLink, pdfUrl);
  const ids = [
    ['DOI', p.doi],
    ['arXiv', p.arxiv_id],
    ['OpenAlex', p.openalex_id],
  ].filter(([, value]) => value);
  const version = p.version;
  const facts = [
    ['作者', authors.join(', ')],
    ['发表日期', compact ? p.published : ''],
    ['正式发表', version && [
      version.venue, version.year, version.volume ? `Vol. ${version.volume}` : '',
      version.pages ? `pp. ${version.pages}` : '',
    ].filter(Boolean).join(' · ')],
    [compact ? '基准' : '其余基准', benchmarks.join('、')],
    ['推荐记录', [DELIVERY_LABELS[p.delivery] || p.delivery, p.pushed_at ? formatTime(p.pushed_at) : p.pushed_date]
      .filter(Boolean).join(' · ')],
  ].filter(([, value]) => value);

  const digest = compact ? renderPaperDigest(p, true) : null;
  const reading = abstract || digest || citations;
  const details = facts.length > 0 || ids.length > 0 || links.length > 0;
  const abstractNote = !abstract ? el('p', { class: 'inbox-abstract-note' }, '暂无原文摘要') : null;
  return el('section', { id: detailsId, class: 'inbox-paper-details', 'aria-label': '论文详情' },
    renderDislikeReasons(p, ctx),
    el('div', { class: `inbox-paper-detail-layout${reading && details ? ' has-reading' : ''}` },
      reading ? el('div', { class: 'inbox-paper-reading' },
        digest,
        abstract ? el('div', null,
          el('h4', { class: 'inbox-paper-detail-heading' }, p.abstract_source === 'search_summary' ? '检索摘要' : '原文摘要'),
          el('p', { class: 'paper-abstract' }, abstract),
        ) : abstractNote,
        citations,
      ) : abstractNote,
      details ? el('div', { class: 'inbox-paper-facts' },
        facts.length || ids.length ? el('dl', { class: 'inbox-paper-metadata' },
          facts.map(([term, text]) => [el('dt', null, term), el('dd', null, text)]),
          ids.map(([term, text]) => [
            el('dt', null, term),
            el('dd', null, el('button', {
              type: 'button',
              class: 'inbox-paper-identifier',
              title: `复制 ${term}`,
              'aria-label': `复制 ${term} ${text}`,
              onclick: async () => {
                const copied = await copyText(text);
                actions.toast(copied ? `已复制 ${term}` : '复制失败', copied ? 'ok' : 'warn');
              },
            }, text, icon('copy', 11))),
          ]),
        ) : null,
        links.length > 0 ? el('div', { class: 'inbox-paper-access' },
          links.map((link) => paperSourceLink(link)),
        ) : null,
      ) : null,
    ),
  );
}

function renderPaperRow(p, visibleKeys, density, groupedByDate, ctx) {
  const { state, actions } = ctx;
  const isSelected = state.selectedKeys.has(p.key);
  const isExpanded = state.expandedPapers.has(p.key);
  const compact = density === 'compact';
  const llm = p.payload?.llm || {};
  const signals = p.payload?.signals || {};
  const scoreVal = displayScore(p.score);
  const pdfUrl = paperPdfUrl(p);
  const oa = Boolean(pdfUrl);
  const watched = isInWatchlist(p, state.watchlist);
  const primaryLink = paperPrimaryLink(p);
  const benchmarks = [...new Set(Array.isArray(signals.rigor_hits) ? signals.rigor_hits.filter(Boolean) : [])];

  const topicName = actions.topicLabel(p.topic);
  const topicDisplay = p.direction ? `${p.direction} · ${topicName}` : topicName;

  const rowCls = [
    'paper-row',
    density === 'compact' ? 'is-compact' : 'is-comfortable',
    isSelected ? 'is-selected' : '',
    isExpanded ? 'is-expanded' : '',
  ].filter(Boolean).join(' ');

  const onSelectClick = (e) => {
    e.stopPropagation();
    selectPaper(p.key, visibleKeys, state, e.shiftKey);
    state.focusedPaperKey = p.key;
    actions.rerender();
    focusRowByKey(p.key);
  };

  const checkbox = el('input', {
    type: 'checkbox',
    class: 'paper-check',
    checked: isSelected,
    tabindex: '-1',
    'aria-label': `选择 ${p.title || p.key}`,
    onclick: onSelectClick,
  });

  const scoreNode = scoreVal !== null
    ? el('span', { class: `score-pill ${scoreClass(scoreVal)}`, title: '综合评分' }, scoreVal.toFixed(1))
    : el('span', { class: 'score-pill score-low' }, '—');

  const leftRail = el('div', { class: 'paper-rail-left' }, checkbox, scoreNode);

  const venueName = signals.venue_name || p.venue || '';
  const venueBadge = venueName
    ? el('span', {
        class: `sig-tag sig-accent${density === 'comfortable' ? ' paper-title-inline-badge' : ''}`,
        title: venueName,
      }, venueName)
    : null;

  const statusBadge = oa && !p.downloaded
    ? el('span', { class: `sig-tag sig-accent${density === 'comfortable' ? ' paper-title-inline-badge' : ''}`, title: '开放获取全文' }, 'OA')
    : null;

  const versionBadge = p.version
    ? el('span', {
        class: `sig-tag sig-ok${density === 'comfortable' ? ' paper-title-inline-badge' : ''}`,
        title: `已正式发表于 ${p.version.venue || '期刊'}`,
      }, '已转正')
    : null;

  const pdfBtn = p.downloaded
    ? el('a', {
        class: 'btn btn-secondary btn-xs',
        href: api.paperPdfUrl(p.key),
        target: '_blank',
        rel: 'noopener noreferrer',
        title: '打开已落盘本地 PDF (P)',
      }, '打开 PDF')
    : el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-xs',
        title: oa ? '下载开放获取 PDF 到本地 (P)' : '提交校园网 PDF 下载任务 (P)',
        onclick: () => handleBatchFetch([p.key], ctx),
      }, '下载 PDF');

  const watchBtn = el('button', {
    type: 'button',
    class: `btn btn-ghost btn-xs btn-icon-xs${watched ? ' is-active' : ''}`,
    'aria-label': watched ? '已在追踪清单' : '加入追踪清单',
    title: watched ? '已在追踪清单' : '加入追踪清单 (W)',
    disabled: watched,
    onclick: () => handleAddWatchlist(p, ctx),
  }, icon('bookmark', 13));

  const archiveBtn = renderInboxButton(p, ctx);

  const moreBtn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-xs btn-icon-xs',
    'aria-label': '更多操作菜单',
    'aria-haspopup': 'menu',
    title: '更多操作（或直接右键点击条目）',
    onclick: (e) => {
      state.focusedPaperKey = p.key;
      actions.openContextMenu(e, buildPaperContextMenuItems(p, ctx), e.currentTarget);
    },
  }, icon('more', 13));

  const onTitleClick = (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) onSelectClick(e);
    else togglePaperDetail(p, ctx);
  };
  const titleButton = el('button', {
    type: 'button',
    class: 'paper-title-link paper-title-button',
    'aria-expanded': String(isExpanded),
    'aria-controls': isExpanded ? `paper-details-${encodeURIComponent(p.key)}` : null,
    onclick: onTitleClick,
  }, icon(isExpanded ? 'chevronDown' : 'chevronRight', 13), el('span', null, p.title || p.key));

  const onRowClick = (e) => {
    if (e.target.closest('input, button, a, select, textarea, label, .inbox-paper-details')) return;
    if (window.getSelection()?.toString()) return;
    onTitleClick(e);
  };

  const onRowContextMenu = (e) => {
    if (e.target.closest('a, input, textarea') || window.getSelection()?.toString()) return;
    state.focusedPaperKey = p.key;
    const rowEl = e.currentTarget;
    actions.openContextMenu(e, buildPaperContextMenuItems(p, ctx), rowEl);
  };

  const sourceLink = primaryLink ? paperSourceLink({ label: '原文', url: primaryLink }, {
    class: 'paper-source-link',
    'aria-label': `在新标签页打开原文 ${p.title || p.key}`,
  }) : null;
  const quickActions = el('div', { class: 'paper-quick-cluster' },
    pdfBtn,
    renderRowFeedback(p, ctx),
    watchBtn,
    archiveBtn,
    moreBtn,
  );
  const details = isExpanded ? renderInlineExpandedBlock(p, {
    compact, primaryLink, pdfUrl, benchmarks: compact ? benchmarks : benchmarks.slice(3), ctx,
  }) : null;

  if (compact) {
    const titleEl = el('h3', { class: 'paper-row-title' }, titleButton);

    return el('article', {
      class: rowCls,
      role: 'listitem',
      tabindex: '0',
      dataset: { key: p.key },
      onfocus: () => { state.focusedPaperKey = p.key; },
      onclick: onRowClick,
      oncontextmenu: onRowContextMenu,
    },
      el('div', { class: 'paper-compact-grid' },
        leftRail,
        el('div', { class: 'paper-compact-main' },
          titleEl,
          venueBadge,
          statusBadge,
          sourceLink,
        ),
        el('div', { class: 'paper-compact-right' },
          el('span', { class: 'paper-compact-topic', title: topicDisplay }, topicName),
          renderSubScorePills(llm),
          !groupedByDate && p.pushed_date ? el('span', { class: 'meta-muted num', style: { fontSize: '11.5px' } }, p.pushed_date.slice(5)) : null,
          quickActions,
        ),
      ),
      details,
    );
  }

  // 2. Comfortable ("适中") mode: 3-Zone Workbench Row — inline badges flow seamlessly at end of title!
  const titleNode = el('div', { class: 'paper-title-row' },
    el('h3', { class: 'paper-row-title' },
      titleButton,
      venueBadge,
      versionBadge,
      statusBadge,
    ),
  );

  const authorsShort = isExpanded ? '' : formatAuthorsShort(p.authors, 3);
  const cites = signals.citation_count ?? signals.citations;

  const metaItems = [];
  metaItems.push(
    el('button', {
      type: 'button',
      class: 'id-chip meta-topic',
      style: { fontFamily: 'var(--font-sans)', fontSize: '11.5px', padding: '0 3px', color: 'var(--ink-2)' },
      title: '点击按该子方向筛选',
      onclick: (e) => {
        e.stopPropagation();
        const f = state.paperFilters;
        f.topic = f.topic === p.topic ? '' : (p.topic || '');
        actions.rerender();
      },
    }, topicDisplay),
  );
  if (authorsShort) metaItems.push(el('span', null, authorsShort));
  if (p.published) metaItems.push(el('span', null, `发表 ${p.published}`));
  if (!groupedByDate && !isExpanded && p.pushed_date) metaItems.push(el('span', null, `推送 ${p.pushed_date}`));
  if (benchmarks.length) {
    metaItems.push(el('span', {
      class: 'sig-tag',
      title: benchmarks.length > 3 ? benchmarks.join(' / ') : undefined,
    }, `基准 ${benchmarks.slice(0, 3).join('/')}${benchmarks.length > 3 && !isExpanded ? ` +${benchmarks.length - 3}` : ''}`));
  }
  if (signals.max_hindex) metaItems.push(el('span', { class: 'sig-tag num' }, `h-index ${signals.max_hindex}`));
  if (cites) metaItems.push(el('span', { class: 'sig-tag num' }, `引用 ${cites}`));
  if (signals.institution) metaItems.push(el('span', { class: 'sig-tag' }, signals.institution));
  if (signals.explore) metaItems.push(el('span', { class: 'sig-tag sig-warn' }, '探索'));
  metaItems.push(sourceLink);

  const rightCol = el('div', { class: 'paper-col-right' },
    renderSubScorePills(llm),
    quickActions,
  );

  return el('article', {
    class: rowCls,
    role: 'listitem',
    tabindex: '0',
    dataset: { key: p.key },
    onfocus: () => { state.focusedPaperKey = p.key; },
    onclick: onRowClick,
    oncontextmenu: onRowContextMenu,
  },
    el('div', { class: 'paper-workbench-grid' },
      leftRail,
      el('div', { class: 'paper-col-main' },
        titleNode,
        renderPaperDigest(p, isExpanded),
        el('div', { class: 'paper-meta-line' }, metaItems),
      ),
      rightCol,
    ),
    details,
  );
}

async function handleFeedback(p, label, reason, ctx) {
  const { state, actions } = ctx;
  const pending = state.pendingPaperFeedback;
  if (pending.has(p.key)) return;
  pending.add(p.key);
  const prevLabel = p.feedback;
  const prevReason = p.feedback_reason;
  const prefs = state.preferences || {};
  p.feedback = label;
  p.feedback_reason = label === -1 ? (reason || '') : '';
  actions.rerender();
  let error;
  try {
    if (label === 0) {
      await api.deleteFeedback(p.key);
    } else {
      await api.postFeedback(p.key, label, {
        reason: reason || '',
        actor: prefs.actor_name || '',
        scope: prefs.feedback_scope || 'shared',
      });
    }
  } catch (err) {
    error = err;
  } finally {
    pending.delete(p.key);
  }
  if (state.pendingPaperFeedback !== pending) return;
  const row = state.papers.find((item) => item.key === p.key && item.pushed_at === p.pushed_at);
  if (row) {
    row.feedback = error ? prevLabel : p.feedback;
    row.feedback_reason = error ? prevReason : p.feedback_reason;
  }
  actions.rerender();
  if (error) actions.toast(`提交反馈失败：${error.message}`, 'err');
}

function moveFocusAfterRemoval(removed, ctx) {
  const { state, actions } = ctx;
  const keys = visiblePapersCache.map((p) => p.key);
  if (removed.has(state.focusedPaperKey)) {
    const index = keys.indexOf(state.focusedPaperKey);
    state.focusedPaperKey = keys.slice(index + 1).find((key) => !removed.has(key))
      || keys.slice(0, Math.max(index, 0)).reverse().find((key) => !removed.has(key))
      || keys.find((key) => !removed.has(key))
      || null;
  }
  removed.forEach((key) => {
    state.selectedKeys.delete(key);
    state.expandedPapers.delete(key);
  });
  state.lastCheckedPaperKey = null;
  state.paperRangeSelection = null;
  actions.rerender();
  if (state.tab === 'papers') {
    if (state.focusedPaperKey) focusRowByKey(state.focusedPaperKey);
    else document.getElementById('paper-search-input')?.focus();
  }
}

async function handleInboxChange(rows, next, ctx, undo = false) {
  const { state, actions } = ctx;
  const pending = state.pendingPaperKeys;
  const workspaceId = state.paperWorkspaceId;
  const targets = rows.filter((p) => !pending.has(p.key));
  if (!targets.length) return;
  const version = (p) => p.state_updated_at || p.pushed_at;
  const expected = new Map(targets.map((p) => [p.key, version(p)]));
  expected.forEach((_, key) => pending.add(key));
  if (!undo && targets.length === 1) state.focusedPaperKey = targets[0].key;
  actions.rerender();

  const changed = [];
  let failure;
  try {
    for (const keys of chunkArray([...expected.keys()], 2000)) {
      const response = await api.postPaperState(keys, {
        inbox_state: next,
        expected: Object.fromEntries(keys.map((key) => [key, expected.get(key)])),
        workspace_id: workspaceId,
      });
      changed.push(...response.papers);
      if (state.pendingPaperKeys !== pending) return;
    }
  } catch (err) {
    failure = err;
  } finally {
    expected.forEach((_, key) => pending.delete(key));
  }
  if (state.pendingPaperKeys !== pending) return;
  const updated = new Map(changed.map((p) => [p.key, p]));
  for (const p of state.papers) {
    const result = updated.get(p.key);
    if (result && version(p) === expected.get(p.key)) {
      p.inbox_state = result.inbox_state;
      p.state_updated_at = result.state_updated_at;
    }
  }

  if (changed.length) {
    if (state.paperFilters.inboxView !== next) moveFocusAfterRemoval(new Set(updated.keys()), ctx);
    else actions.rerender();
    const label = next === 'archived' ? '已归档' : '已移回收件箱';
    actions.toast(undo ? `已撤销 ${changed.length} 篇的操作` : `${label} ${changed.length} 篇`, 'ok', undo ? null : {
      label: '撤销',
      onClick: () => {
        if (state.pendingPaperKeys === pending && state.paperWorkspaceId === workspaceId) {
          handleInboxChange(changed, next === 'archived' ? 'active' : 'archived', ctx, true);
        }
      },
    });
  }
  if (changed.length !== targets.length) {
    actions.toast(failure ? `其余论文更新失败：${failure.message}` : '部分论文状态已更新，请查看刷新后的列表', 'warn');
  }
  actions.loadPapers(true, true);
}

function confirmDeletePaper(p, ctx) {
  const { state, actions } = ctx;
  const pending = state.pendingPaperKeys;
  const workspaceId = state.paperWorkspaceId;
  const displayedVersions = new Map(state.papers.map((paper) => [paper.key, paper.pushed_at]));
  const error = el('p', { class: 'banner banner-err hidden', role: 'alert' });
  const confirm = el('button', {
    type: 'button',
    class: 'btn btn-danger btn-sm',
    onclick: async () => {
      if (state.pendingPaperKeys !== pending || pending.has(p.key)) return;
      pending.add(p.key);
      confirm.disabled = true;
      error.classList.add('hidden');
      try {
        const result = await api.deletePaper(p.key, p.pushed_at, workspaceId);
        if (state.pendingPaperKeys !== pending) return;
        const deleted = new Set(result.deleted);
        state.papers = state.papers.filter((paper) => !deleted.has(paper.key) || paper.pushed_at !== displayedVersions.get(paper.key));
        if (confirm.isConnected) actions.closeModal();
        state.focusedPaperKey = p.key;
        moveFocusAfterRemoval(deleted, ctx);
        actions.toast('已永久删除。后续运行仍可再次推荐这篇论文', 'ok');
        actions.loadPapers(true, true);
      } catch (err) {
        error.textContent = err.message;
        error.classList.remove('hidden');
        confirm.disabled = false;
      } finally {
        pending.delete(p.key);
      }
    },
  }, '永久删除');
  actions.openModal('永久删除论文', el('div', null,
    el('p', null, el('strong', null, p.title || p.key)),
    el('p', null, '将清除当前工作区的论文记录、反馈、阅读标记、推荐历史，以及雷达管理的 PDF 下载。此操作无法撤销。后续运行可能再次推荐这篇论文。'),
    el('p', { class: 'meta-muted' }, 'Zotero、已导出文件和已发布报告中的副本各自保存在原处。'),
    error,
  ), [confirm], { cancelLabel: '取消', focusCancel: true });
}

async function handleLocatePaper(key, ctx) {
  try {
    await api.postOpenPaper(key);
    ctx.actions.toast('已在文件管理器定位', 'ok');
  } catch (err) {
    ctx.actions.toast(`定位文件失败：${err.message}`, 'err');
  }
}

async function handleBatchFetch(keys, ctx) {
  const unique = Array.from(new Set(keys)).filter(Boolean);
  if (!unique.length) return;
  const targets = unique.slice(0, DOWNLOAD_BATCH_LIMIT);
  try {
    const res = await api.postFetch({ keys: targets });
    const jobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
    ctx.actions.trackJobs(jobs);
    ctx.actions.toast(
      targets.length < unique.length
        ? `已提交前 ${targets.length} 篇下载任务，共有 ${unique.length} 篇待下载`
        : `已提交 ${targets.length} 篇下载任务`,
      'ok',
      { label: '查看下载任务', onClick: () => ctx.actions.showTaskHistory('pdf') },
    );
  } catch (err) {
    ctx.actions.toast(`提交下载任务失败：${err.message}`, 'err');
  }
}

async function handleExport(keys, format, ctx) {
  if (keys.length > 2000) {
    ctx.actions.toast(`单次导出上限为 2000 篇，当前已选 ${keys.length} 篇，请分批或筛选后导出`, 'warn');
    return;
  }
  try {
    const { blob, filename, text } = await api.postExport(keys, format);
    triggerBlobDownload(blob, filename);
    const labelMap = { ris: 'RIS', bibtex: 'BibTeX', gbt7714: 'GB/T 7714' };
    ctx.actions.toast(
      `已导出 ${keys.length} 篇 (${labelMap[format] || format})`,
      'ok',
      text ? {
        label: '预览与复制',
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
                ctx.actions.toast(ok ? '已复制到剪贴板' : '复制失败，请手动全选', ok ? 'ok' : 'warn');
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
    ctx.actions.toast('已加入追踪清单', 'ok');
  } catch (err) {
    ctx.actions.toast(`加入追踪失败：${err.message}`, 'err');
  }
}
