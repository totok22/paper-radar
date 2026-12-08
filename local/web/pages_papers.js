import {
  api, el, setChildren, icon, safeUrl, dateKey, formatTime, triggerBlobDownload, copyText,
  displayScore, scoreClass, paperPdfUrl, isPaperOA, paperPrimaryLink,
  parseAuthors, formatAuthorsShort, getAccessButtons, isInWatchlist,
  extractSubScores, renderCitationContext, chunkArray, doiUrl, arxivAbsUrl, openalexUrl,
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

// Module-scoped cache of currently rendered paper objects in visual order for keyboard navigation
let visiblePapersCache = [];

function normalizeFeedback(val) {
  if (val === 1 || val === '1' || val === 'like' || val === true) return 1;
  if (val === -1 || val === '-1' || val === 'dislike' || val === false) return -1;
  return 0;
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
    node.scrollIntoView({ block: 'nearest' });
  }
}

function primaryCopyIdentifier(p) {
  if (p.arxiv_id) return `arXiv:${p.arxiv_id}`;
  if (p.doi) return p.doi;
  return paperPrimaryLink(p) || p.title || p.key;
}

function buildPaperContextMenuItems(p, ctx) {
  const { state, actions } = ctx;
  const st = paperInboxState(p);
  const isArchived = st === 'archived';
  const fb = normalizeFeedback(p.feedback);
  const watched = isInWatchlist(p, state.watchlist);
  const primaryLink = paperPrimaryLink(p);
  const pdfUrl = paperPdfUrl(p);
  const isExpanded = state.expandedPapers.has(p.key);
  const inDrawer = state.inboxDetailMode === 'drawer' && state.activePaperKey === p.key;

  return [
    {
      label: isExpanded ? '收起就地详情' : '就地展开详情与外链',
      icon: isExpanded ? 'chevronDown' : 'chevronRight',
      hint: 'Enter',
      onClick: () => {
        if (isExpanded) state.expandedPapers.delete(p.key);
        else state.expandedPapers.add(p.key);
        actions.rerender();
      },
    },
    {
      label: inDrawer ? '关闭右侧详情栏' : '在右侧栏打开详情',
      icon: 'panelRight',
      hint: ']',
      onClick: () => {
        if (inDrawer) {
          state.activePaperKey = null;
          actions.rerender();
        } else {
          state.activePaperKey = p.key;
          if (state.inboxDetailMode !== 'drawer') {
            actions.setInboxDetailMode('drawer');
          } else {
            actions.rerender();
          }
        }
      },
    },
    { separator: true },
    primaryLink ? {
      label: '打开原文页面',
      icon: 'external',
      hint: 'O',
      onClick: () => window.open(primaryLink, '_blank', 'noopener,noreferrer'),
    } : null,
    {
      label: p.downloaded ? '打开本地 PDF' : '下载 PDF 到本地',
      icon: 'download',
      hint: 'P',
      onClick: () => {
        if (p.downloaded) window.open(api.paperPdfUrl(p.key), '_blank', 'noopener,noreferrer');
        else handleBatchFetch([p.key], ctx);
      },
    },
    (!p.downloaded && pdfUrl) ? {
      label: '打开 OA PDF 直链',
      icon: 'external',
      onClick: () => window.open(pdfUrl, '_blank', 'noopener,noreferrer'),
    } : null,
    p.downloaded ? {
      label: '在本地文件夹定位',
      icon: 'folder',
      onClick: () => handleLocatePaper(p.key, ctx),
    } : null,
    { separator: true },
    {
      label: p.read ? '标为未读' : '标为已读',
      icon: 'eye',
      hint: 'M',
      onClick: () => handleToggleRead(p, ctx),
    },
    {
      label: fb === 1 ? '撤销喜欢' : '标记喜欢',
      icon: 'thumbsUp',
      hint: 'L',
      onClick: () => handleFeedback(p, fb === 1 ? 0 : 1, '', ctx),
    },
    {
      label: fb === -1 ? '撤销不感兴趣' : '标记不感兴趣',
      icon: 'thumbsDown',
      hint: 'D',
      onClick: () => handleFeedback(p, fb === -1 ? 0 : -1, '', ctx),
    },
    {
      label: watched ? '已在追踪清单' : '加入追踪清单',
      icon: 'bookmark',
      hint: 'W',
      disabled: watched,
      onClick: () => handleAddWatchlist(p, ctx),
    },
    {
      label: isArchived ? '移回收件箱' : '归档',
      icon: 'archive',
      hint: 'E',
      onClick: () => handleSingleInboxState(p, isArchived ? 'active' : 'archived', ctx),
    },
    st !== 'hidden' ? {
      label: '移出收件箱',
      icon: 'trash',
      danger: true,
      onClick: () => handleSingleInboxState(p, 'hidden', ctx),
    } : null,
    { separator: true },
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
    {
      label: '导出单篇 BibTeX',
      icon: 'fileText',
      onClick: () => handleExport([p.key], 'bibtex', ctx),
    },
    {
      label: '导出单篇 RIS (Zotero)',
      icon: 'fileText',
      onClick: () => handleExport([p.key], 'ris', ctx),
    },
    !p.dedup_cleared ? {
      label: '清除去重（允许再次推荐）',
      icon: 'undo',
      onClick: () => {
        if (window.confirm('清除去重记录后，后续雷达运行可能会再次推荐该论文。是否继续？')) {
          handleClearDedup(p, true, ctx);
        }
      },
    } : null,
  ].filter(Boolean);
}

export function handlePapersKeydown(e, ctx) {
  const { state, actions } = ctx;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === '/') {
    const search = document.getElementById('paper-search-input');
    if (search) {
      e.preventDefault();
      search.focus();
    }
    return;
  }

  if (e.key === ']') {
    e.preventDefault();
    actions.setInboxDetailMode(state.inboxDetailMode === 'drawer' ? 'inline' : 'drawer');
    return;
  }

  if (e.key === 'Escape') {
    if (state.activePaperKey) {
      e.preventDefault();
      state.activePaperKey = null;
      state.confirmDedupKey = null;
      actions.rerender();
      return;
    }
    if (state.focusedPaperKey && state.expandedPapers.has(state.focusedPaperKey)) {
      e.preventDefault();
      state.expandedPapers.delete(state.focusedPaperKey);
      actions.rerender();
      focusRowByKey(state.focusedPaperKey);
      return;
    }
    if (state.selectedKeys.size > 0) {
      e.preventDefault();
      state.selectedKeys.clear();
      actions.rerender();
      return;
    }
  }

  if (!visiblePapersCache.length) return;

  const activeEl = document.activeElement;
  const focusedRowEl = activeEl?.closest('.paper-row');
  const currentKey = (focusedRowEl && focusedRowEl.dataset.key) || state.focusedPaperKey;
  let idx = visiblePapersCache.findIndex((p) => p.key === currentKey);

  // Up / Down / j / k row navigation
  if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'J') {
    e.preventDefault();
    const nextIdx = idx < 0 ? 0 : Math.min(visiblePapersCache.length - 1, idx + 1);
    const nextPaper = visiblePapersCache[nextIdx];
    state.focusedPaperKey = nextPaper.key;
    if (e.shiftKey) {
      state.selectedKeys.add(nextPaper.key);
      state.lastCheckedPaperKey = nextPaper.key;
    }
    if (state.inboxDetailMode === 'drawer' && state.activePaperKey) {
      state.activePaperKey = nextPaper.key;
      actions.rerender();
    } else if (e.shiftKey) {
      actions.rerender();
    }
    focusRowByKey(nextPaper.key);
    return;
  }

  if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'K') {
    e.preventDefault();
    const prevIdx = idx < 0 ? 0 : Math.max(0, idx - 1);
    const prevPaper = visiblePapersCache[prevIdx];
    state.focusedPaperKey = prevPaper.key;
    if (e.shiftKey) {
      state.selectedKeys.add(prevPaper.key);
      state.lastCheckedPaperKey = prevPaper.key;
    }
    if (state.inboxDetailMode === 'drawer' && state.activePaperKey) {
      state.activePaperKey = prevPaper.key;
      actions.rerender();
    } else if (e.shiftKey) {
      actions.rerender();
    }
    focusRowByKey(prevPaper.key);
    return;
  }

  // Single-paper shortcuts only fire when a paper is focused/targeted
  if (idx < 0) return;
  const p = visiblePapersCache[idx];
  const onInnerInteractive = activeEl && activeEl !== focusedRowEl && ['BUTTON', 'A', 'INPUT'].includes(activeEl.tagName);

  if (e.key === 'Enter' && !onInnerInteractive) {
    e.preventDefault();
    if (state.inboxDetailMode === 'drawer') {
      state.activePaperKey = state.activePaperKey === p.key ? null : p.key;
    } else if (state.expandedPapers.has(p.key)) {
      state.expandedPapers.delete(p.key);
    } else {
      state.expandedPapers.add(p.key);
    }
    actions.rerender();
    focusRowByKey(p.key);
    return;
  }

  if ((e.key === ' ' && !onInnerInteractive) || e.key === 'x' || e.key === 'X') {
    e.preventDefault();
    if (state.selectedKeys.has(p.key)) state.selectedKeys.delete(p.key);
    else state.selectedKeys.add(p.key);
    state.lastCheckedPaperKey = p.key;
    actions.rerender();
    focusRowByKey(p.key);
    return;
  }

  const keyLower = e.key.toLowerCase();
  if (keyLower === 'o') {
    const url = paperPrimaryLink(p);
    if (url) {
      e.preventDefault();
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  } else if (keyLower === 'p') {
    e.preventDefault();
    if (p.downloaded) window.open(api.paperPdfUrl(p.key), '_blank', 'noopener,noreferrer');
    else handleBatchFetch([p.key], ctx);
  } else if (keyLower === 'l') {
    e.preventDefault();
    const fb = normalizeFeedback(p.feedback);
    handleFeedback(p, fb === 1 ? 0 : 1, '', ctx);
  } else if (keyLower === 'd') {
    e.preventDefault();
    const fb = normalizeFeedback(p.feedback);
    handleFeedback(p, fb === -1 ? 0 : -1, '', ctx);
  } else if (keyLower === 'm' || keyLower === 'u') {
    e.preventDefault();
    handleToggleRead(p, ctx);
  } else if (keyLower === 'e' || keyLower === 'a') {
    e.preventDefault();
    const st = paperInboxState(p);
    const nextPaper = visiblePapersCache[idx + 1] || visiblePapersCache[idx - 1] || null;
    if (nextPaper) state.focusedPaperKey = nextPaper.key;
    handleSingleInboxState(p, st === 'archived' ? 'active' : 'archived', ctx).then(() => {
      if (state.focusedPaperKey) focusRowByKey(state.focusedPaperKey);
    });
  } else if (keyLower === 'w') {
    e.preventDefault();
    if (!isInWatchlist(p, state.watchlist)) handleAddWatchlist(p, ctx);
  } else if (keyLower === 'c') {
    e.preventDefault();
    const val = primaryCopyIdentifier(p);
    copyText(val).then((ok) => {
      actions.toast(ok ? `已复制：${val}` : '复制失败', ok ? 'ok' : 'warn');
    });
  }
}

export function renderPapersView(root, ctx) {
  const { state, actions } = ctx;
  const f = ensureFilterDefaults(state);
  const papers = Array.isArray(state.papers) ? state.papers : [];
  const prefs = state.preferences || {};
  const density = prefs.inbox_density === 'compact' ? 'compact' : 'comfortable';
  const drawerMode = state.inboxDetailMode === 'drawer';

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

  let activeCount = 0;
  let archivedCount = 0;
  let visibleTotalCount = 0;

  for (const p of papers) {
    const st = paperInboxState(p);
    if (st === 'active') {
      activeCount += 1;
      visibleTotalCount += 1;
    } else if (st === 'archived') {
      archivedCount += 1;
      visibleTotalCount += 1;
    }
  }

  const q = (f.query || '').trim().toLowerCase();
  const viewPool = papers.filter((p) => matchesInboxView(p, f.inboxView, Boolean(q)));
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

  const unreadFilteredKeys = filtered.filter((p) => !p.read).map((p) => p.key);

  // Slim unified toolbar (no duplicate H1 — H1 + unread count live in topbar)
  const toolbar = el('div', { class: 'view-toolbar' },
    el('div', { class: 'view-toolbar-left' },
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
    ),
    el('div', { class: 'view-actions' },
      unreadFilteredKeys.length > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        title: '将当前筛选出的未读论文全部标为已读',
        onclick: () => handleBatchMarkRead(unreadFilteredKeys, ctx),
      }, `全部标为已读 (${unreadFilteredKeys.length})`) : null,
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
        class: `btn btn-secondary btn-sm${drawerMode ? ' is-active' : ''}`,
        'aria-pressed': drawerMode ? 'true' : 'false',
        title: '开启后点击条目在右侧分栏查看；默认关闭采用就地展开 (快捷键 ])',
        onclick: () => actions.setInboxDetailMode(drawerMode ? 'inline' : 'drawer'),
      },
        icon('panelRight', 13),
        '侧栏',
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
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => state.selectedKeys.has(k));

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
      }, '清除') : null,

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
        }, allFilteredSelected ? '取消全选' : '全选') : null,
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

  // List body
  const limit = state.paperLimit || 50;
  let listPane;
  if (papers.length === 0) {
    visiblePapersCache = [];
    listPane = el('div', { class: 'panel empty-state' },
      el('h3', null, '收件箱为空'),
      el('p', null, '可从 GitHub 拉取云端日报，或前往「运行与计划」执行一次雷达检索。'),
      el('div', { style: { display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => actions.gitPull(false) }, '拉取云端日报'),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.navigate('ops') }, '运行与计划'),
      ),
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
    const visibleSlice = filtered.slice(0, limit);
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
        const grpUnread = grp.items.filter((x) => !x.read).map((x) => x.key);
        const allGrpSelected = grpKeys.every((k) => state.selectedKeys.has(k));
        const wk = formatWeekdayShort(grp.date);
        children.push(
          el('div', { class: 'paper-date-group' },
            el('span', { class: 'num' },
              `${grp.date}${wk ? ` ${wk}` : ''} · ${grp.items.length} 篇${grpUnread.length ? `（${grpUnread.length} 未读）` : ''}`,
            ),
            el('div', { class: 'paper-date-group-actions' },
              grpUnread.length > 0 ? el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-xs',
                onclick: () => handleBatchMarkRead(grpUnread, ctx),
              }, '本批已读') : null,
              el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-xs',
                onclick: () => {
                  if (allGrpSelected) grpKeys.forEach((k) => state.selectedKeys.delete(k));
                  else grpKeys.forEach((k) => state.selectedKeys.add(k));
                  actions.rerender();
                },
              }, allGrpSelected ? '取消本批' : '勾选本批'),
            ),
          ),
        );
        for (const p of grp.items) {
          children.push(renderPaperRow(p, filteredKeys, density, true, ctx));
        }
      }
    } else {
      for (const p of visibleSlice) {
        children.push(renderPaperRow(p, filteredKeys, density, false, ctx));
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

  // Optional Right Detail Pane (only shown when drawerMode is active AND a paper is selected)
  const activePaper = (drawerMode && state.activePaperKey)
    ? (papers.find((p) => p.key === state.activePaperKey) || null)
    : null;
  const detailPane = activePaper ? renderDetailPane(activePaper, ctx) : null;

  // Floating bottom batch action bar (placed AFTER layout so sticky bottom works!)
  const selectedList = Array.from(state.selectedKeys);
  const outsideCount = selectedList.filter((k) => !filteredKeySet.has(k)).length;
  const batchBar = selectedList.length > 0 ? el('div', { class: 'batch-bar' },
    el('div', { class: 'paper-actions-group' },
      el('strong', { class: 'num' },
        outsideCount > 0
          ? `已选 ${selectedList.length} 篇（筛选外 ${outsideCount} 篇）`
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
      }, '仅留当前筛选') : null,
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
      }, '移出'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleBatchMarkRead(selectedList, ctx),
      }, '标为已读'),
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

  setChildren(root,
    toolbar,
    filterBar,
    el('div', { class: `inbox-layout${detailPane ? ' has-detail' : ''}` },
      listPane,
      detailPane,
    ),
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

function renderInlineExpandedBlock(p, density, ctx) {
  const { state, actions } = ctx;
  const llm = p.payload?.llm || {};
  const pdfUrl = paperPdfUrl(p);
  const oa = Boolean(pdfUrl);
  const pubUrl = safeUrl(p.payload?.publisher_url) || (p.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
  const codeUrl = safeUrl(p.payload?.code_url);
  const accessBtns = getAccessButtons(p);
  const authors = parseAuthors(p.authors);
  const citationNode = renderCitationContext(p.payload?.citation_context);
  const ver = p.version;
  const rigorList = Array.isArray(p.payload?.signals?.rigor_hits) ? p.payload.signals.rigor_hits : [];

  return el('div', { class: 'paper-inline-expand' },
    // In compact mode, digest wasn't shown in the single line, so show it first on expand!
    (density === 'compact' && (llm.tldr || llm.reason)) ? el('div', { class: 'paper-digest-inline' },
      llm.tldr ? el('p', { class: 'digest-line' },
        el('span', { class: 'digest-tag' }, '摘要'),
        llm.tldr,
      ) : null,
      llm.reason ? el('p', { class: 'digest-line is-reason' },
        el('span', { class: 'digest-tag is-reason-tag' }, '评价'),
        llm.reason,
      ) : null,
    ) : null,

    authors.length > 0 ? el('div', { class: 'meta-muted', style: { fontSize: '12px' } },
      `作者：${authors.join(', ')}`,
    ) : null,

    rigorList.length > 0 ? el('div', { class: 'meta-muted', style: { fontSize: '12px' } },
      `基准命中：${rigorList.join(' / ')}`,
    ) : null,

    ver ? el('div', { class: 'meta-muted', style: { fontSize: '12px', color: 'var(--ok)' } },
      `正式发表：${[ver.venue, ver.year, ver.volume ? `Vol.${ver.volume}` : null, ver.pages ? `pp.${ver.pages}` : null, ver.doi].filter(Boolean).join(' · ')}`,
    ) : null,

    citationNode,

    p.abstract ? el('div', null,
      el('div', { class: 'field-label', style: { fontSize: '11.5px', marginBottom: '3px' } }, '原文摘要'),
      el('p', { class: 'paper-abstract' }, p.abstract),
    ) : null,

    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' } },
      el('div', { class: 'paper-actions-group' },
        p.downloaded ? [
          el('a', {
            class: 'btn btn-primary btn-xs',
            href: api.paperPdfUrl(p.key),
            target: '_blank',
            rel: 'noopener noreferrer',
          }, '打开本地 PDF'),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-xs',
            onclick: () => handleLocatePaper(p.key, ctx),
          }, '定位文件'),
        ] : [
          el('button', {
            type: 'button',
            class: 'btn btn-primary btn-xs',
            onclick: () => handleBatchFetch([p.key], ctx),
          }, oa ? '下载 PDF 到本地' : '校园网下载'),
          oa && pdfUrl ? el('a', {
            class: 'btn btn-secondary btn-xs',
            href: pdfUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, 'OA 直链 ↗') : null,
        ],
        pubUrl ? el('a', {
          class: 'btn btn-secondary btn-xs',
          href: pubUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, '出版商 / DOI ↗') : null,
        ...accessBtns.map((b) => el('a', {
          class: 'btn btn-secondary btn-xs',
          href: b.url,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, `${b.label} ↗`)),
        p.arxiv_id ? el('a', {
          class: 'btn btn-ghost btn-xs',
          href: `https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, `arXiv:${p.arxiv_id} ↗`) : null,
        codeUrl ? el('a', {
          class: 'btn btn-ghost btn-xs',
          href: codeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, '代码 ↗') : null,
      ),
      el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleExport([p.key], 'bibtex', ctx),
        }, 'BibTeX'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleExport([p.key], 'ris', ctx),
        }, 'RIS'),
        !p.dedup_cleared ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          title: '清除去重记录，后续雷达运行可能会再次推荐',
          onclick: () => {
            if (window.confirm('清除去重记录后，后续雷达运行可能会再次推荐该论文。是否确认？')) {
              handleClearDedup(p, true, ctx);
            }
          },
        }, '允许重推') : el('span', { class: 'badge badge-warn' }, '已允许重推'),
      ),
    ),
  );
}

function renderPaperRow(p, filteredKeys, density, groupedByDate, ctx) {
  const { state, actions } = ctx;
  const isSelected = state.selectedKeys.has(p.key);
  const drawerMode = state.inboxDetailMode === 'drawer';
  const isActive = drawerMode && state.activePaperKey === p.key;
  const isExpanded = state.expandedPapers.has(p.key);
  const llm = p.payload?.llm || {};
  const signals = p.payload?.signals || {};
  const scoreVal = displayScore(p.score);
  const pdfUrl = paperPdfUrl(p);
  const oa = Boolean(pdfUrl);
  const primaryLink = paperPrimaryLink(p);
  const fb = normalizeFeedback(p.feedback);
  const watched = isInWatchlist(p, state.watchlist);
  const st = paperInboxState(p);
  const isArchived = st === 'archived';

  const topicName = actions.topicLabel(p.topic);
  const topicDisplay = p.direction ? `${p.direction} · ${topicName}` : topicName;

  const rowCls = [
    'paper-row',
    density === 'compact' ? 'is-compact' : 'is-comfortable',
    p.read ? 'is-read' : '',
    isSelected ? 'is-selected' : '',
    isActive ? 'is-active' : '',
  ].filter(Boolean).join(' ');

  const checkbox = el('input', {
    type: 'checkbox',
    class: 'paper-check',
    checked: isSelected,
    tabindex: '-1',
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
      state.focusedPaperKey = p.key;
      actions.rerender();
    },
  });

  const scoreNode = scoreVal !== null
    ? el('span', { class: `score-pill ${scoreClass(scoreVal)}`, title: '综合评分' }, scoreVal.toFixed(1))
    : el('span', { class: 'score-pill score-low' }, '—');

  const unreadBtn = el('button', {
    type: 'button',
    class: 'unread-dot-btn',
    tabindex: '-1',
    title: p.read ? '已读（点击标为未读，快捷键 M）' : '未读（点击标为已读，快捷键 M）',
    'aria-label': p.read ? '标为未读' : '标为已读',
    onclick: (e) => {
      e.stopPropagation();
      handleToggleRead(p, ctx);
    },
  }, el('span', { class: `dot ${p.read ? 'dot-muted' : 'dot-ok'}` }));

  const leftRail = el('div', { class: 'paper-rail-left' }, checkbox, unreadBtn, scoreNode);

  const venueName = signals.venue_name || p.venue || '';
  const venueBadge = venueName
    ? el('span', {
        class: `sig-tag sig-accent${density === 'comfortable' ? ' paper-title-inline-badge' : ''}`,
        title: venueName,
      }, venueName)
    : null;

  const statusBadge = st === 'hidden'
    ? el('span', { class: `badge badge-warn${density === 'comfortable' ? ' paper-title-inline-badge' : ''}` }, '已移出')
    : p.downloaded
      ? el('span', { class: `sig-tag sig-ok${density === 'comfortable' ? ' paper-title-inline-badge' : ''}` }, '本地 PDF')
      : oa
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
      }, '下载');

  const oaLinkBtn = (!p.downloaded && oa && pdfUrl)
    ? el('a', {
        class: 'btn btn-ghost btn-xs',
        href: pdfUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: '在浏览器直接打开远程 OA PDF',
      }, 'OA ↗')
    : null;

  const likeBtn = el('button', {
    type: 'button',
    class: `btn btn-ghost btn-xs btn-icon-xs${fb === 1 ? ' btn-active-like' : ''}`,
    'aria-pressed': fb === 1 ? 'true' : 'false',
    'aria-label': '喜欢',
    title: '喜欢 (L)',
    onclick: () => handleFeedback(p, fb === 1 ? 0 : 1, '', ctx),
  }, icon('thumbsUp', 13));

  const dislikeBtn = el('button', {
    type: 'button',
    class: `btn btn-ghost btn-xs btn-icon-xs${fb === -1 ? ' btn-active-dislike' : ''}`,
    'aria-pressed': fb === -1 ? 'true' : 'false',
    'aria-label': '不感兴趣',
    title: '不感兴趣 (D)',
    onclick: () => handleFeedback(p, fb === -1 ? 0 : -1, '', ctx),
  }, icon('thumbsDown', 13));

  const watchBtn = el('button', {
    type: 'button',
    class: `btn btn-ghost btn-xs btn-icon-xs${watched ? ' is-active' : ''}`,
    'aria-label': watched ? '已在追踪清单' : '加入追踪清单',
    title: watched ? '已在追踪清单' : '加入追踪清单 (W)',
    disabled: watched,
    onclick: () => handleAddWatchlist(p, ctx),
  }, icon('bookmark', 13));

  const archiveBtn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-xs',
    title: isArchived ? '移回收件箱 (E)' : '归档 (E)',
    onclick: () => handleSingleInboxState(p, isArchived ? 'active' : 'archived', ctx),
  }, isArchived ? '还原' : '归档');

  const moreBtn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-xs btn-icon-xs',
    'aria-label': '更多操作菜单',
    title: '更多操作（或直接右键点击条目）',
    onclick: (e) => {
      state.focusedPaperKey = p.key;
      actions.openContextMenu(e, buildPaperContextMenuItems(p, ctx), e.currentTarget);
    },
  }, icon('more', 13));

  const onRowClick = (e) => {
    if (e.target.closest('input, button, a, select, textarea, label')) return;
    if (window.getSelection()?.toString()) return;
    state.focusedPaperKey = p.key;
    if (drawerMode) {
      state.activePaperKey = p.key;
      state.confirmDedupKey = null;
    } else if (state.expandedPapers.has(p.key)) {
      state.expandedPapers.delete(p.key);
    } else {
      state.expandedPapers.add(p.key);
    }
    actions.rerender();
  };

  const onRowContextMenu = (e) => {
    if (window.getSelection()?.toString()) return;
    state.focusedPaperKey = p.key;
    const rowEl = e.currentTarget;
    actions.openContextMenu(e, buildPaperContextMenuItems(p, ctx), rowEl);
  };

  const dislikePopover = fb === -1 ? el('div', { class: 'feedback-popover' },
    el('span', { class: 'meta-muted', style: { fontSize: '11.5px', marginRight: '4px' } }, '不感兴趣原因：'),
    DISLIKE_REASONS.map((chip) => {
      const active = p.feedback_reason === chip.id;
      return el('button', {
        type: 'button',
        class: `dislike-chip${active ? ' is-active' : ''}`,
        'aria-pressed': active ? 'true' : 'false',
        onclick: () => handleFeedback(p, -1, active ? '' : chip.id, ctx),
      }, chip.label);
    }),
  ) : null;

  // 1. Compact mode: true single-line dense row + optional inline expand
  if (density === 'compact') {
    const titleEl = el('h3', { class: 'paper-row-title' },
      primaryLink
        ? el('a', {
            class: 'paper-title-link',
            href: primaryLink,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, p.title || p.key)
        : (p.title || p.key),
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
      el('div', { class: 'paper-compact-grid' },
        leftRail,
        el('div', { class: 'paper-compact-main' },
          titleEl,
          venueBadge,
          statusBadge,
        ),
        el('div', { class: 'paper-compact-right' },
          el('span', { class: 'paper-compact-topic', title: topicDisplay }, topicName),
          renderSubScorePills(llm),
          !groupedByDate && p.pushed_date ? el('span', { class: 'meta-muted num', style: { fontSize: '11.5px' } }, p.pushed_date.slice(5)) : null,
          el('div', { class: 'paper-quick-cluster' },
            pdfBtn,
            likeBtn,
            dislikeBtn,
            archiveBtn,
            moreBtn,
          ),
        ),
      ),
      dislikePopover,
      isExpanded ? renderInlineExpandedBlock(p, density, ctx) : null,
    );
  }

  // 2. Comfortable ("适中") mode: 3-Zone Workbench Row — inline badges flow seamlessly at end of title!
  const titleNode = el('div', { class: 'paper-title-row' },
    el('h3', { class: 'paper-row-title' },
      primaryLink
        ? el('a', {
            class: 'paper-title-link',
            href: primaryLink,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, p.title || p.key)
        : (p.title || p.key),
      venueBadge,
      versionBadge,
      statusBadge,
    ),
  );

  const tldrText = llm.tldr || (!llm.reason && p.abstract ? (p.abstract.length > 160 ? `${p.abstract.slice(0, 160)}…` : p.abstract) : '');
  const reasonText = llm.reason || '';

  const digestNode = (tldrText || reasonText) ? el('div', { class: 'paper-digest-inline' },
    tldrText ? el('p', { class: 'digest-line' },
      el('span', { class: 'digest-tag' }, '摘要'),
      tldrText,
    ) : null,
    reasonText ? el('p', { class: 'digest-line is-reason' },
      el('span', { class: 'digest-tag is-reason-tag' }, '评价'),
      reasonText,
    ) : null,
  ) : null;

  const authorsShort = formatAuthorsShort(p.authors, 3);
  const rigorList = Array.isArray(signals.rigor_hits) ? signals.rigor_hits : [];
  const rigorHits = rigorList.length
    ? `基准 ${rigorList.slice(0, 3).join('/')}${rigorList.length > 3 ? ` +${rigorList.length - 3}` : ''}`
    : '';
  const cites = signals.citation_count ?? signals.citations;
  const idLabel = p.arxiv_id ? `arXiv:${p.arxiv_id}` : (p.doi ? `DOI:${p.doi}` : '');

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
  if (!groupedByDate && p.pushed_date) metaItems.push(el('span', null, `推送 ${p.pushed_date}`));
  if (rigorHits) {
    metaItems.push(el('span', {
      class: 'sig-tag',
      title: rigorList.length > 3 ? rigorList.join(' / ') : undefined,
    }, rigorHits));
  }
  if (signals.max_hindex) metaItems.push(el('span', { class: 'sig-tag num' }, `h-index ${signals.max_hindex}`));
  if (cites) metaItems.push(el('span', { class: 'sig-tag num' }, `引用 ${cites}`));
  if (signals.institution) metaItems.push(el('span', { class: 'sig-tag' }, signals.institution));
  if (signals.explore) metaItems.push(el('span', { class: 'sig-tag sig-warn' }, '探索'));
  if (idLabel) {
    metaItems.push(
      el('button', {
        type: 'button',
        class: 'id-chip',
        title: '点击复制标识符 (快捷键 C)',
        onclick: async (e) => {
          e.stopPropagation();
          const val = p.arxiv_id ? `arXiv:${p.arxiv_id}` : p.doi;
          const ok = await copyText(val);
          actions.toast(ok ? `已复制：${val}` : '复制失败', ok ? 'ok' : 'warn');
        },
      }, idLabel),
    );
  }

  metaItems.push(
    el('button', {
      type: 'button',
      class: 'id-chip',
      style: { fontFamily: 'var(--font-sans)' },
      title: '展开完整外链、原文摘要与引用导出 (Enter)',
      onclick: (e) => {
        e.stopPropagation();
        if (isExpanded) state.expandedPapers.delete(p.key);
        else state.expandedPapers.add(p.key);
        actions.rerender();
      },
    }, isExpanded ? '收起详情 ▴' : (p.abstract ? '原文摘要与外链 ▾' : '外链与导出 ▾')),
  );

  const rightCol = el('div', { class: 'paper-col-right' },
    renderSubScorePills(llm) || el('span', null),
    el('div', { class: 'paper-quick-cluster' },
      pdfBtn,
      oaLinkBtn,
      likeBtn,
      dislikeBtn,
      watchBtn,
      archiveBtn,
      moreBtn,
    ),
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
        digestNode,
        el('div', { class: 'paper-meta-line' }, metaItems),
      ),
      rightCol,
    ),
    dislikePopover,
    isExpanded ? renderInlineExpandedBlock(p, density, ctx) : null,
  );
}

function renderDetailPane(p, ctx) {
  const { state, actions } = ctx;
  const llm = p.payload?.llm || {};
  const signals = p.payload?.signals || {};
  const scoreVal = displayScore(p.score);
  const pdfUrl = paperPdfUrl(p);
  const oa = Boolean(pdfUrl);
  const pubUrl = safeUrl(p.payload?.publisher_url) || (p.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
  const codeUrl = safeUrl(p.payload?.code_url);
  const primaryLink = paperPrimaryLink(p);
  const accessBtns = getAccessButtons(p);
  const fb = normalizeFeedback(p.feedback);
  const watched = isInWatchlist(p, state.watchlist);
  const authors = parseAuthors(p.authors);
  const st = paperInboxState(p);
  const deliveryLabel = DELIVERY_LABELS[p.delivery] || p.delivery || '飞书';
  const citationNode = renderCitationContext(p.payload?.citation_context);
  const topicDisplay = p.direction
    ? `${p.direction} · ${actions.topicLabel(p.topic)}`
    : actions.topicLabel(p.topic);

  return el('aside', { class: 'detail-pane', 'aria-label': '论文详情' },
    el('div', { class: 'detail-pane-header' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        el('span', { class: 'badge' }, deliveryLabel),
        st === 'archived' ? el('span', { class: 'badge badge-accent' }, '已归档') : null,
        st === 'hidden' ? el('span', { class: 'badge badge-warn' }, '已移出') : null,
        p.dedup_cleared ? el('span', { class: 'badge badge-warn' }, '允许重推') : null,
      ),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleToggleRead(p, ctx),
        },
          el('span', { class: `dot ${p.read ? 'dot-muted' : 'dot-ok'}` }),
          p.read ? '已读' : '标为已读',
        ),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs btn-icon-xs',
          'aria-label': '关闭详情面板',
          title: '关闭侧栏 (Esc)',
          onclick: () => {
            state.activePaperKey = null;
            state.confirmDedupKey = null;
            actions.rerender();
          },
        }, icon('x', 14)),
      ),
    ),

    el('div', { class: 'detail-pane-body' },
      el('h2', { style: { margin: '0', fontSize: '15.5px', lineHeight: '1.42', fontWeight: '650' } },
        primaryLink
          ? el('a', {
              class: 'paper-title-link',
              href: primaryLink,
              target: '_blank',
              rel: 'noopener noreferrer',
            }, p.title || p.key)
          : (p.title || p.key),
      ),

      authors.length ? el('p', { class: 'meta-muted', style: { margin: '0', lineHeight: '1.5' } }, authors.join(', ')) : null,

      el('div', { class: 'meta-muted num', style: { fontSize: '12px', lineHeight: '1.55' } },
        [
          topicDisplay,
          p.venue || signals.venue_name,
          p.published ? `发表 ${p.published}` : '',
          p.pushed_at ? `推送 ${formatTime(p.pushed_at)}` : (p.pushed_date ? `推送 ${p.pushed_date}` : ''),
        ].filter(Boolean).join(' · '),
      ),

      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        scoreVal !== null ? el('span', { class: `score-pill ${scoreClass(scoreVal)}` }, scoreVal.toFixed(1)) : null,
        renderSubScorePills(llm),
      ),

      (llm.tldr || llm.reason) ? el('div', { class: 'paper-digest-inline' },
        llm.tldr ? el('p', { class: 'digest-line' }, el('span', { class: 'digest-tag' }, '摘要'), llm.tldr) : null,
        llm.reason ? el('p', { class: 'digest-line is-reason' }, el('span', { class: 'digest-tag is-reason-tag' }, '评价'), llm.reason) : null,
      ) : null,

      p.abstract ? el('div', null,
        el('div', { class: 'field-label', style: { marginBottom: '4px' } }, '原文摘要'),
        el('p', { class: 'paper-abstract' }, p.abstract),
      ) : null,

      citationNode,

      Array.isArray(signals.rigor_hits) && signals.rigor_hits.length ? el('div', { class: 'meta-muted', style: { fontSize: '12px' } },
        `基准命中：${signals.rigor_hits.join(' / ')}`,
      ) : null,

      (p.arxiv_id || p.doi || p.openalex_id) ? el('div', { class: 'paper-ids' },
        p.arxiv_id ? el('a', { href: arxivAbsUrl(p.arxiv_id), target: '_blank', rel: 'noopener noreferrer' }, `arXiv:${p.arxiv_id}`) : null,
        p.doi ? el('a', { href: doiUrl(p.doi), target: '_blank', rel: 'noopener noreferrer' }, `DOI:${p.doi}`) : null,
        p.openalex_id ? (openalexUrl(p.openalex_id)
          ? el('a', { href: openalexUrl(p.openalex_id), target: '_blank', rel: 'noopener noreferrer' }, `OpenAlex:${p.openalex_id}`)
          : el('span', null, `OpenAlex:${p.openalex_id}`)) : null,
      ) : null,

      el('div', { class: 'paper-actions-group', style: { paddingTop: '8px', borderTop: '1px solid var(--border)' } },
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
    ),

    el('div', { class: 'detail-pane-footer' },
      el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: `btn btn-secondary btn-xs${fb === 1 ? ' btn-active-like' : ''}`,
          onclick: () => handleFeedback(p, fb === 1 ? 0 : 1, '', ctx),
        }, icon('thumbsUp', 12), '喜欢'),
        el('button', {
          type: 'button',
          class: `btn btn-secondary btn-xs${fb === -1 ? ' btn-active-dislike' : ''}`,
          onclick: () => handleFeedback(p, fb === -1 ? 0 : -1, '', ctx),
        }, icon('thumbsDown', 12), '不感兴趣'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          disabled: watched,
          onclick: () => handleAddWatchlist(p, ctx),
        }, icon('bookmark', 12), watched ? '已追踪' : '追踪'),
      ),
      el('div', { class: 'paper-actions-group' },
        st === 'active' ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleSingleInboxState(p, 'archived', ctx),
        }, '归档') : el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleSingleInboxState(p, 'active', ctx),
        }, '还原'),
      ),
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
    ctx.actions.toast('所选论文均已为已读状态', 'info');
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
      if (label === 1) ctx.actions.toast('已标记喜欢', 'ok');
      else ctx.actions.toast(reason ? '已记录不感兴趣原因' : '已标记不感兴趣', 'ok');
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
    for (const batch of chunkArray(keys, 2000)) {
      await api.postPaperState(batch, payload);
    }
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
    ctx.actions.toast('已在文件管理器定位', 'ok');
  } catch (err) {
    ctx.actions.toast(`定位文件失败：${err.message}`, 'err');
  }
}

async function handleBatchFetch(keys, ctx) {
  const unique = Array.from(new Set(keys)).filter(Boolean);
  if (!unique.length) return;
  const targets = unique.slice(0, 100);
  if (unique.length > 100) {
    ctx.actions.toast(`单次最多提交 100 篇下载任务，已先提交前 100 篇（共选 ${unique.length} 篇）`, 'warn');
  }
  try {
    const res = await api.postFetch({ keys: targets });
    const jobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
    ctx.actions.trackJobs(jobs);
    ctx.actions.toast(
      `已提交 ${targets.length} 篇下载任务`,
      'ok',
      { label: '查看队列', onClick: () => ctx.actions.navigate('downloads') },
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
