import {
  api, el, safeUrl, dateKey, formatTime, triggerBlobDownload, copyText,
} from './api.js';

function displayScore(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (n > 0 && n <= 1.0) return n * 10;
  return n;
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

function renderSignals(signals, llm) {
  const chips = [];
  if (llm && !llm.heuristic && (llm.relevance || llm.novelty || llm.rigor)) {
    const parts = [];
    if (llm.relevance != null) parts.push(`相关 ${Math.round(llm.relevance)}`);
    if (llm.novelty != null) parts.push(`新颖 ${Math.round(llm.novelty)}`);
    if (llm.rigor != null) parts.push(`实验 ${Math.round(llm.rigor)}`);
    if (parts.length) {
      chips.push(el('span', { class: 'badge num' }, parts.join(' / ')));
    }
  }
  if (!signals || typeof signals !== 'object') return chips;
  if (signals.venue_name) chips.push(el('span', { class: 'badge badge-accent' }, signals.venue_name));
  if (Array.isArray(signals.rigor_hits) && signals.rigor_hits.length) {
    chips.push(el('span', { class: 'badge' }, `基准：${signals.rigor_hits.slice(0, 3).join(' / ')}`));
  }
  if (signals.hf_upvotes) chips.push(el('span', { class: 'badge num' }, `HF ${signals.hf_upvotes}`));
  if (signals.openreview_rating) chips.push(el('span', { class: 'badge num' }, `OpenReview ${signals.openreview_rating}`));
  if (signals.max_hindex) chips.push(el('span', { class: 'badge num' }, `h-index ${signals.max_hindex}`));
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

export function renderPapersView(root, ctx) {
  const { state, actions } = ctx;
  const papers = Array.isArray(state.papers) ? state.papers : [];
  const f = state.paperFilters;
  const latest = papers.map((p) => (p.pushed_date || dateKey(p.pushed_at))).filter(Boolean).sort().at(-1);
  const weeklyStart = latest ? new Date(Date.parse(latest) - 6 * 86400000).toISOString().slice(0, 10) : '';

  if (state.loading.papers && !papers.length) {
    root.replaceChildren(
      el('div', { class: 'panel' },
        el('p', { class: 'meta-muted' }, '正在加载推送论文列表…'),
      ),
    );
    return;
  }

  if (state.errors.papers && !papers.length) {
    root.replaceChildren(
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载论文列表失败：${state.errors.papers}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadPapers(true) }, '重试'),
      ),
    );
    return;
  }

  // Facet counts
  const dateCounts = new Map();
  const dirCounts = new Map();
  const topicCounts = new Map();
  let unreadCount = 0;

  for (const p of papers) {
    const dk = (p.pushed_date || dateKey(p.pushed_at)) || dateKey(p.published) || '未知日期';
    dateCounts.set(dk, (dateCounts.get(dk) || 0) + 1);
    const dir = p.direction || '未分组';
    dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1);
    if (!f.direction || f.direction === dir) {
      const tp = p.topic || '未分类';
      topicCounts.set(tp, (topicCounts.get(tp) || 0) + 1);
    }
    if (!p.read) unreadCount += 1;
  }

  const datesSorted = Array.from(dateCounts.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  const dirsSorted = Array.from(dirCounts.entries());
  const topicsSorted = Array.from(topicCounts.entries());

  // Apply client-side filters
  const q = (f.query || '').trim().toLowerCase();
  const filtered = papers.filter((p) => {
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
        Array.isArray(p.authors) ? p.authors.join(' ') : p.authors,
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

  const hasActiveFilters = Boolean(
    f.query || f.date || f.period !== 'all' || f.direction || f.topic || f.download !== 'all' || f.access !== 'all' || f.status !== 'all',
  );

  // Header
  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title' }, '日报与周报阅读'),
      el('p', { class: 'view-subtitle num' },
        `${papers.length} 篇 · ${unreadCount} 篇未读${latest ? ` · 最新 ${latest}` : ''}`),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => {
          state.expandAllAbstracts = !state.expandAllAbstracts;
          actions.rerender();
        },
      }, state.expandAllAbstracts ? '收起全部摘要' : '展开全部摘要'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.papers,
        onclick: () => actions.loadPapers(true),
      }, state.loading.papers ? '刷新中…' : '刷新列表'),
    ),
  );

  const resetFilters = () => {
    Object.assign(f, { query: '', date: '', period: 'all', direction: '', topic: '',
      download: 'all', access: 'all', status: 'all' });
    actions.rerender();
  };
  const selectFacet = (id, label, value, options, update) => el('div', { class: 'facet-group' },
    el('label', { class: 'facet-label', for: id }, label),
    el('select', {
      id, class: 'select select-sm', value,
      onchange: (e) => {
        update(e.target.value);
        actions.rerender();
        document.getElementById(id)?.focus({ preventScroll: true });
      },
    }, options.map(([key, title]) => el('option', { value: key }, title))),
  );
  const dateOptions = [['', '全部日期'], ['daily', '最新一期'], ['weekly', '最近七天'],
    ...datesSorted.map(([date, count]) => [date, `${date}（${count} 篇）`])];
  const facetRail = el('details', { class: 'facet-rail', open: state.filtersOpen,
    'aria-label': '论文筛选条件',
    ontoggle: (e) => { if (e.target.isConnected) state.filtersOpen = e.target.open; } },
    el('summary', { class: 'facet-summary',
      onclick: (e) => { state.filtersOpen = !e.currentTarget.parentElement.open; } },
      '筛选',
      hasActiveFilters ? el('span', { class: 'facet-matches num' }, `${filtered.length} 篇`) : null,
    ),
    el('div', { class: 'facet-fields' },
      selectFacet('filter-date', '推送日期（北京时间）', f.date || (f.period === 'all' ? '' : f.period),
        dateOptions, (value) => {
          f.period = ['daily', 'weekly'].includes(value) ? value : 'all';
          f.date = f.period === 'all' ? value : '';
        }),
      selectFacet('filter-direction', '研究方向', f.direction,
        [['', '全部方向'], ...dirsSorted.map(([id, count]) => [id, `${id}（${count}）`])],
        (value) => { f.direction = value; f.topic = ''; }),
      selectFacet('filter-topic', '子方向', f.topic,
        [['', '全部子方向'], ...topicsSorted.map(([id, count]) => [id, `${actions.topicLabel(id)}（${count}）`])],
        (value) => { f.topic = value; }),
      el('details', { class: 'facet-more', open: state.moreFiltersOpen ||
        f.download !== 'all' || f.access !== 'all' || f.status !== 'all',
        ontoggle: (e) => { if (e.target.isConnected) state.moreFiltersOpen = e.target.open; } },
        el('summary', { onclick: (e) => { state.moreFiltersOpen = !e.currentTarget.parentElement.open; } },
          '获取与阅读状态'),
        selectFacet('filter-download', '本地 PDF', f.download,
          [['all', '全部'], ['downloaded', '已下载'], ['missing', '未下载']],
          (value) => { f.download = value; }),
        selectFacet('filter-access', '获取途径', f.access,
          [['all', '全部'], ['oa', '开放获取'], ['closed', '需授权']],
          (value) => { f.access = value; }),
        selectFacet('filter-status', '阅读与反馈', f.status,
          [['all', '全部'], ['unread', '未读'], ['read', '已读'], ['liked', '喜欢'], ['disliked', '不感兴趣']],
          (value) => { f.status = value; }),
      ),
      hasActiveFilters ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm facet-reset',
        onclick: resetFilters }, '清除筛选') : null,
    ),
  );

  // Stream toolbar
  const searchInput = el('input', {
    id: 'paper-search-input',
    type: 'text',
    inputmode: 'search',
    'aria-label': '搜索论文',
    class: 'input input-sm',
    placeholder: '标题、作者或 DOI',
    value: f.query,
    oninput: (e) => {
      if (e.isComposing) return;
      f.query = e.target.value;
      // Preserve input focus across lightweight rerender
      const pos = e.target.selectionStart;
      actions.rerender();
      const nextInput = document.getElementById('paper-search-input');
      if (nextInput) {
        nextInput.focus();
        try { nextInput.setSelectionRange(pos, pos); } catch { /* ignore */ }
      }
    },
  });

  const filteredKeys = filtered.map((p) => p.key);
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => state.selectedKeys.has(k));

  const toolbar = el('div', { class: 'stream-toolbar' },
    el('div', { class: 'stream-search-row' },
      el('div', { class: 'search-box' },
        el('svg', { width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'aria-hidden': 'true' },
          el('circle', { cx: '11', cy: '11', r: '7' }),
          el('line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }),
        ),
        searchInput,
      ),
      el('span', { class: 'meta-muted num' }, `显示 ${filtered.length} / ${papers.length} 篇`),
    ),
    el('div', { class: 'stream-controls' },
      el('select', {
        class: 'select select-sm',
        'aria-label': '排序方式',
        style: { width: 'auto' },
        value: f.sort,
        onchange: (e) => { f.sort = e.target.value; actions.rerender(); },
      },
        el('option', { value: 'pushed', selected: f.sort === 'pushed' }, '按推送时间'),
        el('option', { value: 'score', selected: f.sort === 'score' }, '按评分从高到低'),
        el('option', { value: 'published', selected: f.sort === 'published' }, '按发表日期'),
      ),
      filtered.length > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => {
          if (allFilteredSelected) {
            filteredKeys.forEach((k) => state.selectedKeys.delete(k));
          } else {
            filteredKeys.forEach((k) => state.selectedKeys.add(k));
          }
          actions.rerender();
        },
      }, allFilteredSelected ? '取消全选' : `全选当前 (${filtered.length})`) : null,
    ),
  );

  // Selected batch action bar
  const selectedList = Array.from(state.selectedKeys);
  const batchBar = selectedList.length > 0 ? el('div', { class: 'batch-bar' },
    el('div', { class: 'paper-actions-group' },
      el('strong', { class: 'num' }, `已选中 ${selectedList.length} 篇`),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => { state.selectedKeys.clear(); actions.rerender(); },
      }, '清空勾选'),
    ),
    el('div', { class: 'paper-actions-group' },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        onclick: () => handleBatchFetch(selectedList, ctx),
      }, '批量下载 PDF'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleExport(selectedList, 'ris', ctx),
      }, '导出 RIS'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleExport(selectedList, 'bibtex', ctx),
      }, '导出 BibTeX'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleExport(selectedList, 'gbt7714', ctx),
      }, '导出 GB/T 7714'),
    ),
  ) : null;

  // Paper list
  let streamBody;
  if (papers.length === 0) {
    streamBody = el('div', { class: 'empty-state' },
      el('h3', null, '还没有推送论文'),
      el('p', null, '可从 GitHub 拉取云端 CI 最新日报，或前往「运行与同步」执行一次雷达检索。'),
      el('div', { style: { display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => actions.gitPull(false) }, '拉取云端日报'),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.navigate('ops') }, '前往运行控制'),
      ),
    );
  } else if (filtered.length === 0) {
    streamBody = el('div', { class: 'empty-state' },
      el('h3', null, '没有符合当前筛选条件的论文'),
      el('p', null, '试试放宽日期、方向或搜索关键词。'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => {
          resetFilters();
        },
      }, '重置筛选条件'),
    );
  } else {
    streamBody = el('div', { class: 'paper-stream' },
      filtered.slice(0, state.paperLimit).map((p) => renderPaperEntry(p, ctx)),
      filtered.length > state.paperLimit ? el('button', {
        type: 'button', class: 'btn btn-secondary', style: { margin: '16px 0' },
        onclick: () => { state.paperLimit += 36; actions.rerender(); },
      }, `显示更多（还有 ${filtered.length - state.paperLimit} 篇）`) : null,
    );
  }

  root.replaceChildren(
    header,
    el('div', { class: 'papers-shell' },
      facetRail,
      el('section', { class: 'reading-sheet', 'aria-label': '论文阅读流' },
        toolbar,
        batchBar,
        streamBody,
      ),
    ),
  );
}

function renderPaperEntry(p, ctx) {
  const { state, actions } = ctx;
  const isSelected = state.selectedKeys.has(p.key);
  const isExpanded = state.expandAllAbstracts || state.expandedPapers.has(p.key);
  const llm = p.payload?.llm || {};
  const signals = p.payload?.signals || {};
  const scoreVal = displayScore(p.score);
  const scoreCls = scoreVal === null ? 'score-low' : scoreVal >= 7 ? 'score-high' : scoreVal >= 5 ? 'score-mid' : 'score-low';
  const oa = isPaperOA(p);
  const pdfUrl = paperPdfUrl(p);
  const pubUrl = safeUrl(p.payload?.publisher_url) || (p.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
  const codeUrl = safeUrl(p.payload?.code_url);
  const primaryLink = paperPrimaryLink(p);
  const accessBtns = getAccessButtons(p);
  const fb = normalizeFeedback(p.feedback);
  const watched = isInWatchlist(p, state.watchlist);

  const authorsArr = Array.isArray(p.authors)
    ? p.authors
    : (typeof p.authors === 'string' && p.authors ? p.authors.split(/[,;]/).map((s) => s.trim()).filter(Boolean) : []);
  const authorsText = authorsArr.length > 5 && !isExpanded
    ? `${authorsArr.slice(0, 5).join(', ')} 等 ${authorsArr.length} 人`
    : authorsArr.join(', ');

  const topicDisplay = p.direction
    ? `${p.direction} · ${actions.topicLabel(p.topic)}`
    : actions.topicLabel(p.topic);

  const signalChips = renderSignals(signals, llm);
  const citationNode = renderCitationContext(p.payload?.citation_context);

  const entryCls = `paper-entry${p.read ? ' is-read' : ''}${isSelected ? ' is-selected' : ''}`;

  return el('article', { class: entryCls, dataset: { key: p.key } },
    el('div', { class: 'paper-meta-top' },
      el('div', { class: 'paper-meta-left' },
        el('input', {
          type: 'checkbox',
          class: 'paper-check',
          checked: isSelected,
          'aria-label': `勾选 ${p.title || p.key}`,
          onchange: (e) => {
            if (e.target.checked) state.selectedKeys.add(p.key);
            else state.selectedKeys.delete(p.key);
            actions.rerender();
          },
        }),
        scoreVal !== null ? el('span', { class: `score-pill ${scoreCls}`, title: '综合推荐分' }, scoreVal.toFixed(1)) : null,
        topicDisplay ? el('span', { class: 'paper-topic' }, topicDisplay) : null,
        p.venue ? el('span', { class: 'paper-venue' }, `· ${p.venue}`) : null,
        p.published ? el('span', { class: 'paper-venue num' }, `· ${p.published}`) : null,
        p.pushed_at ? el('span', { class: 'paper-venue num', title: `推送时间 ${formatTime(p.pushed_at)}` }, `· 推送 ${(p.pushed_date || dateKey(p.pushed_at)) || p.pushed_at}`) : null,
      ),
      el('div', { class: 'paper-meta-right' },
        p.downloaded
          ? el('span', { class: 'badge badge-ok' }, 'PDF 已下载')
          : el('span', { class: oa ? 'badge badge-accent' : 'badge' }, oa ? 'OA' : '闭源'),
        el('button', {
          type: 'button',
          class: `read-toggle${p.read ? '' : ' is-unread'}`,
          title: p.read ? '标记为未读' : '标记为已读',
          onclick: () => handleToggleRead(p, ctx),
        },
          el('span', { class: `dot ${p.read ? 'dot-muted' : 'dot-ok'}` }),
          p.read ? '已读' : '未读',
        ),
      ),
    ),

    el('h2', { class: 'paper-title' },
      primaryLink
        ? el('a', { class: 'paper-title-link', href: primaryLink, target: '_blank', rel: 'noopener noreferrer' }, p.title || p.key)
        : (p.title || p.key),
    ),

    authorsText ? el('p', { class: 'paper-authors' }, authorsText) : null,

    (llm.tldr || llm.reason) ? el('div', { class: 'paper-digest' },
      llm.tldr ? el('p', { class: 'digest-tldr' },
        el('span', { class: 'digest-label' }, '一句话概括'),
        llm.tldr,
      ) : null,
      llm.reason ? el('p', { class: 'digest-reason' },
        el('span', { class: 'digest-label' }, '推荐理由'),
        llm.reason,
      ) : null,
    ) : null,

    signalChips.length ? el('div', { class: 'paper-signals' }, signalChips) : null,

    citationNode,

    p.abstract ? el('div', { class: 'paper-abstract-wrap' },
      isExpanded
        ? el('p', { class: 'paper-abstract' }, p.abstract)
        : el('p', { class: 'paper-abstract', style: { color: 'var(--muted)' } },
            p.abstract.length > 210 ? `${p.abstract.slice(0, 210)}…` : p.abstract),
    ) : null,

    isExpanded ? el('div', { class: 'paper-ids' },
      p.arxiv_id ? el('span', null, `arXiv:${p.arxiv_id}`) : null,
      p.doi ? el('span', null, `DOI:${p.doi}`) : null,
      p.openalex_id ? el('span', null, `OpenAlex:${p.openalex_id}`) : null,
    ) : null,

    el('div', { class: 'paper-actions' },
      el('div', { class: 'paper-actions-group' },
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
          }, '在 Finder 中定位'),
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
          !oa && pubUrl ? el('a', {
            class: 'btn btn-secondary btn-sm',
            href: pubUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, '原文页 / DOI') : null,
        ],

        ...accessBtns.map((b) => el('a', {
          class: 'btn btn-secondary btn-sm',
          href: b.url,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, b.label)),

        p.arxiv_id && oa ? el('a', {
          class: 'btn btn-ghost btn-sm',
          href: `https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, 'arXiv') : null,

        p.doi && oa ? el('a', {
          class: 'btn btn-ghost btn-sm',
          href: `https://doi.org/${encodeURIComponent(p.doi)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, 'DOI') : null,

        codeUrl ? el('a', {
          class: 'btn btn-ghost btn-sm',
          href: codeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, '代码') : null,

        p.abstract && p.abstract.length > 210 && !state.expandAllAbstracts ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          onclick: () => {
            if (state.expandedPapers.has(p.key)) state.expandedPapers.delete(p.key);
            else state.expandedPapers.add(p.key);
            actions.rerender();
          },
        }, isExpanded ? '收起摘要' : '展开全文摘要') : null,
      ),

      el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: `btn btn-secondary btn-sm${fb === 1 ? ' btn-active-like' : ''}`,
          'aria-pressed': fb === 1 ? 'true' : 'false',
          title: '喜欢：纳入正样本偏好',
          onclick: () => handleFeedback(p, fb === 1 ? 0 : 1, ctx),
        }, fb === 1 ? '已点赞' : '喜欢'),
        el('button', {
          type: 'button',
          class: `btn btn-secondary btn-sm${fb === -1 ? ' btn-active-dislike' : ''}`,
          'aria-pressed': fb === -1 ? 'true' : 'false',
          title: '不喜欢：降低同类推荐',
          onclick: () => handleFeedback(p, fb === -1 ? 0 : -1, ctx),
        }, fb === -1 ? '已点踩' : '不感兴趣'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          disabled: watched,
          onclick: () => handleAddWatchlist(p, ctx),
        }, watched ? '已在追踪' : '加入追踪'),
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

async function handleFeedback(p, label, ctx) {
  const prev = p.feedback;
  p.feedback = label;
  ctx.actions.rerender();
  try {
    await api.postFeedback(p.key, label);
    const msg = label === 1 ? '已记录「喜欢」' : label === -1 ? '已记录「不感兴趣」' : '已取消反馈';
    ctx.actions.toast(msg, 'ok');
  } catch (err) {
    p.feedback = prev;
    ctx.actions.rerender();
    ctx.actions.toast(`提交反馈失败：${err.message}`, 'err');
  }
}

async function handleLocatePaper(key, ctx) {
  try {
    await api.postOpenPaper(key);
    ctx.actions.toast('已尝试在本地打开文件', 'ok');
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
        label: '查看并复制文本',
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
                ctx.actions.toast(ok ? '已复制到剪贴板' : '复制失败，请手动全选复制', ok ? 'ok' : 'warn');
              },
            }, '复制全部内容'),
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
    ctx.actions.toast('该论文缺少可用标识符，无法加入追踪', 'warn');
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
