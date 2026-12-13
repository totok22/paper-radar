import {
  api, el, setChildren, icon, safeUrl, formatTime, triggerBlobDownload, copyText,
  isJobActive, jobStatusInfo,
  displayScore, scoreClass, paperPrimaryLink, paperPdfUrl,
  parseAuthors, formatAuthorsShort, getAccessButtons, isInWatchlist, extractSubScores, renderCitationContext,
  formatRisLocal, formatBibtexLocal, formatGbt7714Local, doiUrl, arxivAbsUrl, openalexUrl, chunkArray,
} from './api.js';

const PRESETS = [
  { id: 'survey', label: '专题调研', days: '365', hint: '近 1 年综合调研' },
  { id: 'latest', label: '最新进展', days: '14', hint: '近 14 天最新动态' },
  { id: 'seeds', label: '种子扩展', days: '365', hint: '从种子论文引用扩展' },
  { id: 'classic', label: '经典综述', days: '1825', hint: '近 5 年高引经典' },
];

const TIME_CHIPS = [
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '365', label: '近 1 年' },
  { value: '1825', label: '近 5 年' },
  { value: '', label: '不限' },
];

const SOURCES = [
  { id: 'arxiv', label: 'arXiv' },
  { id: 'openalex', label: 'OpenAlex' },
  { id: 'crossref', label: 'Crossref 顶刊' },
  { id: 'semantic_scholar', label: 'Semantic Scholar' },
  { id: 'deepseek_search', label: 'DeepSeek 网页检索' },
];

let visibleAdhocPapers = [];

function ensureAdhocForm(state) {
  if (!state.adhocForm || typeof state.adhocForm !== 'object') {
    state.adhocForm = {};
  }
  const form = state.adhocForm;
  if (!form.preset) form.preset = 'survey';
  if (form.goal === undefined) form.goal = '';
  if (form.days === undefined) form.days = '365';
  if (!Array.isArray(form.sources)) {
    form.sources = form.sources instanceof Set ? Array.from(form.sources) : ['arxiv', 'openalex'];
  }
  if (form.queriesText === undefined) {
    form.queriesText = Array.isArray(form.queries) ? form.queries.join('\n') : (form.queries || '');
  }
  if (form.customPrompt === undefined) {
    form.customPrompt = form.custom_prompt || '';
  }
  if (form.seedIdsText === undefined) {
    form.seedIdsText = Array.isArray(form.seed_ids) ? form.seed_ids.join('\n') : (form.seed_ids || '');
  }
  if (form.topN === undefined) form.topN = form.top_n ?? 20;
  if (form.skipDedup === undefined) form.skipDedup = form.skip_dedup ?? true;
  if (form.useLlm === undefined) form.useLlm = form.use_llm ?? true;
  if (form.useConfiguredJournals === undefined) {
    form.useConfiguredJournals = form.use_configured_journals ?? false;
  }
  if (form.journalIssnsText === undefined) {
    form.journalIssnsText = Array.isArray(form.journal_issns) ? form.journal_issns.join(', ') : '';
  }
  if (form.verifyStatus === undefined) form.verifyStatus = form.verify_status ?? false;
  if (form.advancedOpen === undefined) form.advancedOpen = false;
  return form;
}

function focusAdhocRow(key) {
  if (!key) return;
  const node = document.querySelector(`#view-root .paper-row[data-key="${CSS.escape(key)}"]`);
  if (node instanceof HTMLElement) {
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'nearest' });
  }
}

function buildAdhocPaperMenuItems(p, searchId, inboxPaper, ctx) {
  const { state, actions } = ctx;
  const primaryLink = paperPrimaryLink(p);
  const pdfUrl = paperPdfUrl(p);
  const downloaded = Boolean(inboxPaper?.downloaded || p.downloaded);
  const watched = isInWatchlist(p, state.watchlist);
  const isExpanded = state.adhocExpandedAbstracts.has(p.key);
  const idVal = p.arxiv_id ? `arXiv:${p.arxiv_id}` : (p.doi || primaryLink || p.title || p.key);

  return [
    p.abstract ? {
      label: isExpanded ? '收起原文摘要' : '展开原文摘要',
      icon: isExpanded ? 'chevronDown' : 'chevronRight',
      hint: 'Enter',
      onClick: () => {
        if (isExpanded) state.adhocExpandedAbstracts.delete(p.key);
        else state.adhocExpandedAbstracts.add(p.key);
        actions.rerender();
      },
    } : null,
    primaryLink ? {
      label: '打开原文页面',
      icon: 'external',
      hint: 'O',
      onClick: () => window.open(primaryLink, '_blank', 'noopener,noreferrer'),
    } : null,
    {
      label: downloaded ? '打开本地 PDF' : '下载 PDF 到本地',
      icon: 'download',
      hint: 'P',
      onClick: () => {
        if (downloaded) window.open(api.paperPdfUrl(p.key), '_blank', 'noopener,noreferrer');
        else handleAdhocSingleFetch(p, ctx);
      },
    },
    (!downloaded && pdfUrl) ? {
      label: '打开 OA PDF 直链',
      icon: 'external',
      onClick: () => window.open(pdfUrl, '_blank', 'noopener,noreferrer'),
    } : null,
    { separator: true },
    {
      label: '加入收件箱',
      icon: 'inbox',
      onClick: () => handleAdhocToInbox(searchId, [p.key], ctx),
    },
    {
      label: watched ? '已在追踪清单' : '加入追踪清单',
      icon: 'bookmark',
      hint: 'W',
      disabled: watched,
      onClick: () => handleAddWatchlist(p, ctx),
    },
    { separator: true },
    {
      label: `复制标识 (${p.arxiv_id ? `arXiv:${p.arxiv_id}` : (p.doi ? 'DOI' : '链接')})`,
      icon: 'copy',
      hint: 'C',
      onClick: async () => {
        const ok = await copyText(idVal);
        actions.toast(ok ? `已复制：${idVal}` : '复制失败', ok ? 'ok' : 'warn');
      },
    },
    {
      label: '导出单篇 BibTeX',
      icon: 'fileText',
      onClick: () => handleAdhocExport([p], [p.key], 'bibtex', ctx),
    },
    {
      label: '导出单篇 RIS',
      icon: 'fileText',
      onClick: () => handleAdhocExport([p], [p.key], 'ris', ctx),
    },
    {
      label: '导出单篇 GB/T 7714',
      icon: 'fileText',
      onClick: () => handleAdhocExport([p], [p.key], 'gbt7714', ctx),
    },
  ].filter(Boolean);
}

export function handleAdhocKeydown(e, ctx) {
  const { state, actions } = ctx;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (!visibleAdhocPapers.length) return;

  const activeEl = document.activeElement;
  const focusedRowEl = activeEl?.closest('.paper-row');
  const currentKey = (focusedRowEl && focusedRowEl.dataset.key) || state.adhocFocusedKey;
  const idx = visibleAdhocPapers.findIndex((p) => p.key === currentKey);

  if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'J') {
    e.preventDefault();
    const nextIdx = idx < 0 ? 0 : Math.min(visibleAdhocPapers.length - 1, idx + 1);
    const nextPaper = visibleAdhocPapers[nextIdx];
    state.adhocFocusedKey = nextPaper.key;
    focusAdhocRow(nextPaper.key);
    return;
  }

  if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'K') {
    e.preventDefault();
    const prevIdx = idx < 0 ? 0 : Math.max(0, idx - 1);
    const prevPaper = visibleAdhocPapers[prevIdx];
    state.adhocFocusedKey = prevPaper.key;
    focusAdhocRow(prevPaper.key);
    return;
  }

  if (idx < 0) return;
  const p = visibleAdhocPapers[idx];
  const onInner = activeEl && activeEl !== focusedRowEl && ['BUTTON', 'A', 'INPUT'].includes(activeEl.tagName);

  if (e.key === 'Enter' && !onInner && p.abstract) {
    e.preventDefault();
    if (state.adhocExpandedAbstracts.has(p.key)) state.adhocExpandedAbstracts.delete(p.key);
    else state.adhocExpandedAbstracts.add(p.key);
    actions.rerender();
    focusAdhocRow(p.key);
  } else if ((e.key === ' ' && !onInner) || e.key === 'x' || e.key === 'X') {
    e.preventDefault();
    if (state.adhocSelectedKeys.has(p.key)) state.adhocSelectedKeys.delete(p.key);
    else state.adhocSelectedKeys.add(p.key);
    actions.rerender();
    focusAdhocRow(p.key);
  } else if (e.key.toLowerCase() === 'o') {
    const url = paperPrimaryLink(p);
    if (url) {
      e.preventDefault();
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  } else if (e.key.toLowerCase() === 'p') {
    e.preventDefault();
    handleAdhocSingleFetch(p, ctx);
  } else if (e.key.toLowerCase() === 'w') {
    e.preventDefault();
    if (!isInWatchlist(p, state.watchlist)) handleAddWatchlist(p, ctx);
  } else if (e.key.toLowerCase() === 'c') {
    e.preventDefault();
    const val = p.arxiv_id ? `arXiv:${p.arxiv_id}` : (p.doi || paperPrimaryLink(p) || p.title || p.key);
    copyText(val).then((ok) => actions.toast(ok ? `已复制：${val}` : '复制失败', ok ? 'ok' : 'warn'));
  }
}

export function renderAdhocView(root, ctx) {
  const { state, actions } = ctx;
  const form = ensureAdhocForm(state);
  if (!(state.adhocSelectedKeys instanceof Set)) state.adhocSelectedKeys = new Set();
  if (!(state.adhocExpandedAbstracts instanceof Set)) state.adhocExpandedAbstracts = new Set();

  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const activeAdhocJob = jobs.find((j) => j.kind === 'adhoc_search' && isJobActive(j)) || null;
  const latestAdhocJob = activeAdhocJob || jobs.find((j) => j.kind === 'adhoc_search') || null;
  const adhocList = Array.isArray(state.adhocList) ? state.adhocList : [];
  const adhocActive = state.adhocActive || null;

  const daysStr = form.days === null || form.days === undefined ? '' : String(form.days);
  const customDaysNotice = daysStr && !TIME_CHIPS.some((c) => c.value === daysStr)
    ? el('span', { class: 'badge badge-accent num', style: { marginLeft: '6px' } }, `${daysStr} 天`)
    : null;

  const activeJobBox = activeAdhocJob ? (() => {
    const st = jobStatusInfo(activeAdhocJob.status);
    const logText = Array.isArray(activeAdhocJob.log)
      ? activeAdhocJob.log.join('\n')
      : (activeAdhocJob.log || '');
    return el('div', {
      style: {
        marginTop: '10px',
        padding: '9px 12px',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-md)',
        background: 'var(--surface-subtle)',
      },
    },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('span', { class: 'job-spinner', 'aria-hidden': 'true' }),
        el('strong', null, '检索进行中'),
        el('span', { class: `badge ${st.cls}` }, st.label),
        el('span', { class: 'mono meta-muted' }, `#${activeAdhocJob.id}`),
      ),
      logText ? el('pre', { class: 'job-log', style: { maxHeight: '140px', marginTop: '8px' } }, logText) : null,
    );
  })() : (latestAdhocJob && String(latestAdhocJob.status || '').toLowerCase() === 'failed' && latestAdhocJob.error ? el('div', {
    class: 'banner banner-err',
    style: { marginTop: '10px', marginBottom: '0' },
  }, el('span', null, `上次检索失败：${latestAdhocJob.error}`)) : null);

  const builderPanel = el('section', { class: 'panel', 'aria-label': '检索条件' },
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' } },
      el('div', { class: 'preset-chips', role: 'group', 'aria-label': '检索模式' },
        PRESETS.map((p) => {
          const active = form.preset === p.id;
          return el('button', {
            type: 'button',
            class: `chip-btn${active ? ' is-active' : ''}`,
            title: p.hint,
            'aria-pressed': active ? 'true' : 'false',
            onclick: () => {
              form.preset = p.id;
              form.days = p.days;
              if (p.id === 'seeds') {
                if (!form.sources.includes('semantic_scholar')) {
                  form.sources = [...form.sources, 'semantic_scholar'];
                }
                form.advancedOpen = true;
              }
              actions.rerender();
            },
          }, p.label);
        }),
      ),
      el('div', { class: 'view-actions' },
        el('span', { class: 'meta-muted' }, PRESETS.find((p) => p.id === form.preset)?.hint || ''),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          disabled: Boolean(state.loading?.adhocList),
          onclick: () => typeof actions.loadAdhocList === 'function' && actions.loadAdhocList(true),
        }, icon('refresh', 12), state.loading?.adhocList ? '刷新中…' : '刷新历史'),
      ),
    ),

    el('div', { class: 'field', style: { marginBottom: '10px' } },
      el('label', { class: 'field-label', for: 'adhoc-goal-input' }, '研究目标'),
      el('textarea', {
        id: 'adhoc-goal-input',
        class: 'textarea',
        rows: '2',
        placeholder: '例：近五年强化学习与 MPC 结合的四轮独立驱动车辆稳定性控制，优先含实车验证',
        value: form.goal,
        oninput: (e) => { form.goal = e.target.value; },
      }),
    ),

    el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '10px 16px',
      },
    },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('span', { class: 'field-label' }, '时间', customDaysNotice),
        el('div', { class: 'preset-chips' },
          TIME_CHIPS.map((c) => {
            const active = daysStr === c.value;
            return el('button', {
              type: 'button',
              class: `chip-btn${active ? ' is-active' : ''}`,
              'aria-pressed': active ? 'true' : 'false',
              onclick: () => {
                form.days = c.value;
                actions.rerender();
              },
            }, c.label);
          }),
        ),
      ),

      el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        el('span', { class: 'field-label' }, '来源'),
        SOURCES.map((src) => {
          const checked = form.sources.includes(src.id);
          return el('label', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer', fontSize: '12.5px' },
          },
            el('input', {
              type: 'checkbox',
              checked,
              onchange: (e) => {
                const set = new Set(form.sources);
                if (e.target.checked) set.add(src.id);
                else set.delete(src.id);
                form.sources = Array.from(set);
              },
            }),
            src.label,
          );
        }),
      ),
    ),

    el('div', {
      style: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
        marginTop: '10px',
        paddingTop: '10px',
        borderTop: '1px solid var(--border)',
      },
    },
      el('details', {
        open: Boolean(form.advancedOpen),
        style: { flex: '1 1 360px', minWidth: '0' },
        ontoggle: (e) => {
          if (e.target.isConnected) form.advancedOpen = e.target.open;
        },
      },
        el('summary', { style: { cursor: 'pointer', fontSize: '12.5px', fontWeight: '600', color: 'var(--ink-2)', userSelect: 'none', lineHeight: '28px' } }, '高级选项（显式检索词、种子论文与模型参数）'),
        el('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '10px',
            marginTop: '10px',
          },
        },
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label', for: 'adhoc-queries-input' }, '显式检索词'),
            el('textarea', {
              id: 'adhoc-queries-input',
              class: 'textarea mono',
              rows: '2',
              placeholder: '每行一条，留空自动从研究目标提取',
              value: form.queriesText,
              oninput: (e) => { form.queriesText = e.target.value; },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label', for: 'adhoc-seeds-input' }, '种子论文 ID'),
            el('textarea', {
              id: 'adhoc-seeds-input',
              class: 'textarea mono',
              rows: '2',
              placeholder: '每行一个 ARXIV:2408.04821 或 10.1016/...',
              value: form.seedIdsText,
              oninput: (e) => { form.seedIdsText = e.target.value; },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label', for: 'adhoc-prompt-input' }, '临时筛选提示词'),
            el('textarea', {
              id: 'adhoc-prompt-input',
              class: 'textarea',
              rows: '2',
              placeholder: '可选：补充偏好或排除条件',
              value: form.customPrompt,
              oninput: (e) => { form.customPrompt = e.target.value; },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label', for: 'adhoc-issns-input' }, '限定期刊 ISSN（可选）'),
            el('textarea', {
              id: 'adhoc-issns-input',
              class: 'textarea mono',
              rows: '2',
              placeholder: '逗号或换行分隔，如 1552-3098, 0005-1098',
              value: form.journalIssnsText,
              oninput: (e) => { form.journalIssnsText = e.target.value; },
            }),
          ),
        ),
        el('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '12px 18px', marginTop: '10px' } },
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' } },
            el('span', { class: 'field-label' }, '返回数量'),
            el('input', {
              type: 'number',
              class: 'input input-sm num',
              min: '1',
              max: '50',
              style: { width: '70px' },
              value: String(form.topN ?? 20),
              oninput: (e) => {
                const n = Number(e.target.value);
                if (Number.isFinite(n) && n >= 1) form.topN = Math.min(50, Math.round(n));
              },
            }),
          ),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12.5px' } },
            el('input', {
              type: 'checkbox',
              checked: Boolean(form.useConfiguredJournals),
              onchange: (e) => { form.useConfiguredJournals = e.target.checked; },
            }),
            '仅限已订阅顶刊池',
          ),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12.5px' } },
            el('input', {
              type: 'checkbox',
              checked: Boolean(form.verifyStatus),
              onchange: (e) => { form.verifyStatus = e.target.checked; },
            }),
            '核验预印本转正状态',
          ),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12.5px' } },
            el('input', {
              type: 'checkbox',
              checked: Boolean(form.skipDedup),
              onchange: (e) => { form.skipDedup = e.target.checked; },
            }),
            '跳过已有去重',
          ),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12.5px' } },
            el('input', {
              type: 'checkbox',
              checked: Boolean(form.useLlm),
              onchange: (e) => { form.useLlm = e.target.checked; },
            }),
            '启用 LLM 精审与中文摘要',
          ),
        ),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        style: { flexShrink: '0' },
        disabled: Boolean(activeAdhocJob),
        onclick: () => handleStartAdhocSearch(form, ctx),
      },
        icon('search', 13),
        activeAdhocJob ? '检索中…' : '开始检索',
      ),
    ),

    activeJobBox,
  );

  // History Rail (LEFT narrow column 248px)
  const ADHOC_HISTORY_PREVIEW_LIMIT = 12;
  const hq = (state.adhocHistoryFilter || '').trim().toLowerCase();
  const filteredHistory = hq
    ? adhocList.filter((item) => [item.title, item.id].filter(Boolean).join(' ').toLowerCase().includes(hq))
    : adhocList;
  const hasMoreHistory = filteredHistory.length > ADHOC_HISTORY_PREVIEW_LIMIT;
  const historyExpanded = hasMoreHistory && Boolean(state.adhocHistoryExpanded);
  const shownHistory = historyExpanded ? filteredHistory : filteredHistory.slice(0, ADHOC_HISTORY_PREVIEW_LIMIT);

  const historyRail = el('section', { class: 'panel', style: { padding: '12px 14px', marginTop: '0' }, 'aria-label': '历史检索' },
    el('div', { class: 'panel-head', style: { marginBottom: '8px' } },
      el('h2', { class: 'panel-title', style: { fontSize: '13.5px' } }, '历史记录'),
      el('span', { class: 'meta-muted num' }, hq ? `${filteredHistory.length} / ${adhocList.length}` : `${adhocList.length}`),
    ),
    adhocList.length > 6 ? el('input', {
      type: 'search',
      class: 'input input-sm',
      style: { marginBottom: '8px' },
      placeholder: '筛选历史检索…',
      value: state.adhocHistoryFilter || '',
      oninput: (e) => {
        if (e.isComposing) return;
        state.adhocHistoryFilter = e.target.value;
        actions.rerender();
      },
      oncompositionend: (e) => {
        state.adhocHistoryFilter = e.target.value;
        actions.rerender();
      },
    }) : null,
    state.errors?.adhocList ? el('div', { class: 'banner banner-err', style: { marginBottom: '8px', padding: '7px 9px' } },
      el('span', null, `加载失败：${state.errors.adhocList}`),
      el('button', { type: 'button', class: 'btn btn-secondary btn-xs', onclick: () => actions.loadAdhocList(true) }, '重试'),
    ) : null,
    state.loading?.adhocList && !adhocList.length
      ? el('p', { class: 'meta-muted', style: { margin: '0' } }, '加载历史记录…')
      : filteredHistory.length === 0 && !state.errors?.adhocList
        ? el('p', { class: 'meta-muted', style: { margin: '8px 0' } }, adhocList.length ? '没有匹配的历史记录' : '暂无历史记录')
        : el('div', null,
            el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              shownHistory.map((item) => {
                const active = state.adhocActiveId === item.id;
                const count = item.paper_count ?? item.stats?.selected ?? 0;
                return el('div', {
                  class: `adhoc-history-item${active ? ' is-active' : ''}`,
                  role: 'button',
                  tabindex: '0',
                  onclick: (e) => {
                    if (e.target.closest('button')) return;
                    state.adhocActiveId = item.id;
                    state.adhocSelectedKeys.clear();
                    actions.loadAdhocDetail?.(item.id);
                  },
                  onkeydown: (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      state.adhocActiveId = item.id;
                      state.adhocSelectedKeys.clear();
                      actions.loadAdhocDetail?.(item.id);
                    }
                  },
                },
                  el('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '6px' } },
                    el('div', { style: { fontWeight: active ? '600' : '500', fontSize: '13px', lineHeight: '1.38', overflowWrap: 'anywhere' } },
                      item.title || item.id,
                    ),
                    el('button', {
                      type: 'button',
                      class: 'btn btn-ghost btn-xs btn-icon-xs',
                      'aria-label': `删除 ${item.title || item.id}`,
                      title: '删除记录',
                      onclick: (e) => {
                        e.stopPropagation();
                        handleDeleteAdhoc(item.id, ctx);
                      },
                    }, icon('x', 12)),
                  ),
                  el('div', { class: 'meta-muted num', style: { fontSize: '11.5px' } },
                    `${count} 篇 · ${formatTime(item.created_at)}`,
                  ),
                );
              }),
            ),
            hasMoreHistory ? el('div', { class: 'citation-toggle-row' },
              el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-xs citation-toggle-btn',
                'aria-expanded': String(historyExpanded),
                onclick: () => {
                  state.adhocHistoryExpanded = !state.adhocHistoryExpanded;
                  actions.rerender();
                },
              }, historyExpanded
                ? `收起历史（保留最近 ${ADHOC_HISTORY_PREVIEW_LIMIT} 条） ▴`
                : `展开其余 ${filteredHistory.length - ADHOC_HISTORY_PREVIEW_LIMIT} 条（共 ${filteredHistory.length} 条） ▾`),
            ) : null,
          ),
  );

  // Result Viewer (RIGHT wide minmax(0, 1fr) column)
  const resultPane = renderAdhocResultPane(adhocActive, ctx);

  setChildren(root,
    builderPanel,
    el('div', { class: 'adhoc-grid', style: { marginTop: '12px' } },
      historyRail,
      resultPane,
    ),
  );
}

function renderAdhocResultPane(record, ctx) {
  const { state, actions } = ctx;
  if (state.loading?.adhocActive && (!record || record.id !== state.adhocActiveId)) {
    visibleAdhocPapers = [];
    return el('section', { class: 'panel', style: { marginTop: '0' } },
      el('p', { class: 'meta-muted', style: { margin: '0' } }, '正在读取检索结果…'),
    );
  }

  if (state.errors?.adhocActive && (!record || record.id !== state.adhocActiveId)) {
    visibleAdhocPapers = [];
    return el('section', { class: 'panel', style: { marginTop: '0' } },
      el('div', { class: 'banner banner-err', style: { marginBottom: '0' } },
        el('span', null, `读取检索结果失败：${state.errors.adhocActive}`),
        state.adhocActiveId ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => actions.loadAdhocDetail?.(state.adhocActiveId),
        }, '重试') : null,
      ),
    );
  }

  if (!record) {
    visibleAdhocPapers = [];
    return el('section', { class: 'panel empty-state', style: { marginTop: '0' } },
      el('h3', null, '尚未打开检索结果'),
      el('p', null, '输入研究目标并开始检索，或从左侧选择一条历史记录。'),
    );
  }

  const papers = Array.isArray(record.papers) ? record.papers : [];
  visibleAdhocPapers = papers;
  const stats = record.stats || {};
  const failedSources = Array.isArray(stats.failed_sources) ? stats.failed_sources : [];
  const selectedKeys = Array.from(state.adhocSelectedKeys).filter((k) => papers.some((p) => p.key === k));
  const allKeys = papers.map((p) => p.key);
  const allSelected = allKeys.length > 0 && allKeys.every((k) => state.adhocSelectedKeys.has(k));

  const statsParts = [
    `候选 ${stats.candidates ?? papers.length} → 入选 ${stats.selected ?? papers.length}`,
    stats.raw != null ? `原始 ${stats.raw}` : '',
    stats.journal_issns ? `顶刊 ISSN 过滤 ${stats.journal_issns} 本` : '',
    stats.verified_published ? `核出正式发表 ${stats.verified_published} 篇` : '',
    stats.llm_reviewed ? `LLM 精审 ${stats.llm_reviewed} 篇` : '启发式评分',
    stats.with_pdf ? `可用 PDF ${stats.with_pdf}` : '',
  ].filter(Boolean);

  const inboxPaperMap = new Map((state.papers || []).map((x) => [x.key, x]));

  return el('section', { class: 'panel', style: { marginTop: '0', padding: '14px 16px' }, 'aria-label': '检索结果' },
    el('div', {
      style: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
        paddingBottom: '10px',
        borderBottom: '1px solid var(--border)',
      },
    },
      el('div', { style: { minWidth: '0', flex: '1 1 260px' } },
        el('h2', { class: 'panel-title', style: { fontSize: '15px' } }, record.title || '检索结果'),
        el('p', { class: 'panel-desc num' }, statsParts.join(' · ')),
        failedSources.length ? el('div', { style: { marginTop: '5px' } },
          el('span', { class: 'badge badge-warn' }, `部分来源失败：${failedSources.join(', ')}`),
        ) : null,
      ),
      el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => openSaveTopicModal(record, ctx),
        }, '转为长期方向'),
        papers.length > 0 ? el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          onclick: () => handleAdhocToInbox(record.id, selectedKeys.length ? selectedKeys : allKeys, ctx),
        }, selectedKeys.length ? `选中加入收件箱 (${selectedKeys.length})` : '全部加入收件箱') : null,
      ),
    ),

    papers.length > 0 ? el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        flexWrap: 'wrap',
        padding: '8px 0',
      },
    },
      el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          onclick: () => {
            if (allSelected) allKeys.forEach((k) => state.adhocSelectedKeys.delete(k));
            else allKeys.forEach((k) => state.adhocSelectedKeys.add(k));
            actions.rerender();
          },
        }, allSelected ? '取消全选' : `全选 (${papers.length})`),
        selectedKeys.length > 0 ? el('span', { class: 'meta-muted num' }, `已选 ${selectedKeys.length} 篇`) : null,
      ),
      selectedKeys.length > 0 ? el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          onclick: () => handleAdhocBatchFetch(papers, selectedKeys, ctx),
        }, '批量下载 PDF'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleAdhocExport(papers, selectedKeys, 'ris', ctx),
        }, 'RIS'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleAdhocExport(papers, selectedKeys, 'bibtex', ctx),
        }, 'BibTeX'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => handleAdhocExport(papers, selectedKeys, 'gbt7714', ctx),
        }, 'GB/T 7714'),
      ) : null,
    ) : null,

    papers.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '没有检索到匹配论文'),
          el('p', null, '可以放宽时间范围、增加来源或勾选「跳过已有去重」。'),
        )
      : el('div', { class: 'paper-list is-comfortable', role: 'list' },
          papers.map((p) => renderAdhocPaperRow(p, allKeys, record.id, inboxPaperMap.get(p.key), ctx)),
        ),
  );
}

function renderAdhocPaperRow(p, allKeys, searchId, inboxPaper, ctx) {
  const { state, actions } = ctx;
  const isSelected = state.adhocSelectedKeys.has(p.key);
  const isExpanded = state.adhocExpandedAbstracts.has(p.key);
  const scoreVal = displayScore(p.score);
  const llm = p.payload?.llm || {};
  const signals = p.payload?.signals || {};
  const primaryLink = paperPrimaryLink(p);
  const pdfUrl = paperPdfUrl(p);
  const downloaded = Boolean(inboxPaper?.downloaded || p.downloaded);
  const watched = isInWatchlist(p, state.watchlist);
  const authors = parseAuthors(p.authors);
  const authorsText = formatAuthorsShort(p.authors, 4);
  const rigorList = Array.isArray(signals.rigor_hits) ? signals.rigor_hits : [];
  const subs = extractSubScores(llm);
  const cites = signals.citation_count ?? signals.citations;
  const citationNode = renderCitationContext(p.payload?.citation_context);
  const pubUrl = safeUrl(p.payload?.publisher_url) || doiUrl(p.doi);
  const codeUrl = safeUrl(p.payload?.code_url);
  const oaWorkUrl = openalexUrl(p.openalex_id);
  const accessBtns = getAccessButtons(p);
  const idLabel = p.arxiv_id ? `arXiv:${p.arxiv_id}` : (p.doi ? `DOI:${p.doi}` : '');
  const canExpand = Boolean(
    p.abstract || citationNode || authors.length > 4 || rigorList.length > 3 || pubUrl || p.arxiv_id || oaWorkUrl || codeUrl || accessBtns.length,
  );

  return el('article', {
    class: `paper-row is-comfortable${isSelected ? ' is-selected' : ''}`,
    role: 'listitem',
    tabindex: '0',
    dataset: { key: p.key },
    onfocus: () => { state.adhocFocusedKey = p.key; },
    onclick: (e) => {
      if (e.target.closest('input, button, a, select, textarea, label')) return;
      if (window.getSelection()?.toString()) return;
      if (canExpand) {
        if (isExpanded) state.adhocExpandedAbstracts.delete(p.key);
        else state.adhocExpandedAbstracts.add(p.key);
        actions.rerender();
      }
    },
    oncontextmenu: (e) => {
      if (window.getSelection()?.toString()) return;
      state.adhocFocusedKey = p.key;
      actions.openContextMenu(e, buildAdhocPaperMenuItems(p, searchId, inboxPaper, ctx), e.currentTarget);
    },
  },
    el('div', { class: 'paper-workbench-grid' },
      el('div', { class: 'paper-rail-left' },
        el('input', {
          type: 'checkbox',
          class: 'paper-check',
          tabindex: '-1',
          checked: isSelected,
          'aria-label': `选择 ${p.title || p.key}`,
          onclick: (e) => {
            e.stopPropagation();
            const checked = e.target.checked;
            if (e.shiftKey && state.lastCheckedAdhocKey && allKeys.includes(state.lastCheckedAdhocKey)) {
              const a = allKeys.indexOf(state.lastCheckedAdhocKey);
              const b = allKeys.indexOf(p.key);
              const [lo, hi] = a <= b ? [a, b] : [b, a];
              for (const k of allKeys.slice(lo, hi + 1)) {
                if (checked) state.adhocSelectedKeys.add(k);
                else state.adhocSelectedKeys.delete(k);
              }
            } else if (checked) {
              state.adhocSelectedKeys.add(p.key);
            } else {
              state.adhocSelectedKeys.delete(p.key);
            }
            state.lastCheckedAdhocKey = p.key;
            actions.rerender();
          },
        }),
        scoreVal !== null
          ? el('span', { class: `score-pill ${scoreClass(scoreVal)}` }, scoreVal.toFixed(1))
          : el('span', { class: 'score-pill score-low' }, '—'),
      ),

      el('div', { class: 'paper-col-main' },
        el('div', { class: 'paper-title-row' },
          el('h3', { class: 'paper-row-title' },
            primaryLink
              ? el('a', {
                  class: 'paper-title-link',
                  href: primaryLink,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                }, p.title || p.key)
              : (p.title || p.key),
          ),
          (signals.venue_name || p.venue) ? el('span', { class: 'sig-tag sig-accent' }, signals.venue_name || p.venue) : null,
          signals.pub_status_label ? el('span', {
            class: `sig-tag${signals.pub_status === 'published' ? ' sig-ok' : (signals.pub_status === 'early_access' || signals.pub_status === 'accepted' ? ' sig-accent' : '')}`,
          }, signals.pub_status_label) : null,
          downloaded
            ? el('span', { class: 'sig-tag sig-ok' }, '本地 PDF')
            : (pdfUrl ? el('span', { class: 'sig-tag sig-accent' }, 'OA') : null),
          inboxPaper ? el('span', { class: 'sig-tag' }, '已在收件箱') : null,
        ),

        (llm.tldr || llm.reason) ? el('div', { class: 'paper-digest-inline' },
          llm.tldr ? el('p', { class: 'digest-line' }, el('span', { class: 'digest-tag' }, '摘要'), llm.tldr) : null,
          llm.reason ? el('p', { class: 'digest-line is-reason' }, el('span', { class: 'digest-tag is-reason-tag' }, '评价'), llm.reason) : null,
        ) : null,

        el('div', { class: 'paper-meta-line' },
          authorsText ? el('span', null, authorsText) : null,
          p.published ? el('span', null, p.published) : null,
          cites != null ? el('span', { class: 'sig-tag num' }, `引用 ${cites}`) : null,
          rigorList.length
            ? el('span', {
                class: 'sig-tag',
                title: rigorList.length > 3 ? rigorList.join(' / ') : undefined,
              }, `基准 ${rigorList.slice(0, 3).join('/')}${rigorList.length > 3 ? ` +${rigorList.length - 3}` : ''}`)
            : null,
          idLabel ? el('button', {
            type: 'button',
            class: 'id-chip',
            title: '点击复制标识符',
            onclick: async (e) => {
              e.stopPropagation();
              const val = p.arxiv_id ? `arXiv:${p.arxiv_id}` : p.doi;
              const ok = await copyText(val);
              actions.toast(ok ? `已复制：${val}` : '复制失败', ok ? 'ok' : 'warn');
            },
          }, idLabel) : null,
          canExpand ? el('button', {
            type: 'button',
            class: 'id-chip',
            style: { fontFamily: 'var(--font-sans)' },
            onclick: (e) => {
              e.stopPropagation();
              if (isExpanded) state.adhocExpandedAbstracts.delete(p.key);
              else state.adhocExpandedAbstracts.add(p.key);
              actions.rerender();
            },
          }, isExpanded ? '收起详情 ▴' : (p.abstract ? '原文摘要与详情 ▾' : '作者与外链 ▾')) : null,
        ),
      ),

      el('div', { class: 'paper-col-right' },
        subs.length > 0 ? el('div', { class: 'subscore-strip' },
          subs.map((s) => el('span', { class: `subscore-pill${s.value >= 8 ? ' is-high' : ''}` },
            s.label,
            el('strong', null, String(s.value)),
          )),
        ) : el('span', null),
        el('div', { class: 'paper-quick-cluster' },
          downloaded
            ? el('a', {
                class: 'btn btn-secondary btn-xs',
                href: api.paperPdfUrl(p.key),
                target: '_blank',
                rel: 'noopener noreferrer',
              }, '打开 PDF')
            : el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-xs',
                onclick: () => handleAdhocSingleFetch(p, ctx),
              }, '下载'),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs',
            onclick: () => handleAdhocToInbox(searchId, [p.key], ctx),
          }, '入箱'),
          el('button', {
            type: 'button',
            class: `btn btn-ghost btn-xs btn-icon-xs${watched ? ' is-active' : ''}`,
            disabled: watched,
            title: watched ? '已在追踪清单' : '加入追踪 (W)',
            'aria-label': watched ? '已在追踪清单' : '加入追踪清单',
            onclick: () => handleAddWatchlist(p, ctx),
          }, icon('bookmark', 13)),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs btn-icon-xs',
            'aria-label': '更多操作菜单',
            title: '更多操作（或右键点击条目）',
            onclick: (e) => {
              state.adhocFocusedKey = p.key;
              actions.openContextMenu(e, buildAdhocPaperMenuItems(p, searchId, inboxPaper, ctx), e.currentTarget);
            },
          }, icon('more', 13)),
        ),
      ),
    ),

    (isExpanded && canExpand) ? el('div', { class: 'paper-inline-expand' },
      authors.length > 0 ? el('div', { class: 'meta-muted', style: { fontSize: '12px' } },
        `作者：${authors.join(', ')}`,
      ) : null,
      rigorList.length > 0 ? el('div', { class: 'meta-muted', style: { fontSize: '12px' } },
        `基准命中：${rigorList.join(' / ')}`,
      ) : null,
      p.abstract ? el('p', { class: 'paper-abstract' }, p.abstract) : null,
      citationNode,
      (pubUrl || p.arxiv_id || oaWorkUrl || codeUrl || pdfUrl || accessBtns.length) ? el('div', { class: 'paper-actions-group' },
        pdfUrl ? el('a', {
          class: 'btn btn-secondary btn-xs',
          href: pdfUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, 'OA 直链 ↗') : null,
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
          href: arxivAbsUrl(p.arxiv_id),
          target: '_blank',
          rel: 'noopener noreferrer',
        }, `arXiv:${p.arxiv_id} ↗`) : null,
        oaWorkUrl ? el('a', {
          class: 'btn btn-ghost btn-xs',
          href: oaWorkUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, `OpenAlex:${p.openalex_id} ↗`) : null,
        codeUrl ? el('a', {
          class: 'btn btn-ghost btn-xs',
          href: codeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, '代码 ↗') : null,
      ) : null,
    ) : null,
  );
}

async function handleStartAdhocSearch(form, ctx) {
  const goal = (form.goal || '').trim();
  if (!goal) {
    ctx.actions.toast('请先填写研究目标', 'warn');
    document.getElementById('adhoc-goal-input')?.focus();
    return;
  }
  const sources = Array.isArray(form.sources) ? form.sources.filter(Boolean) : [];
  if (!sources.length) {
    ctx.actions.toast('请至少选择一个检索来源', 'warn');
    return;
  }
  const topN = Math.max(1, Math.min(50, Math.round(Number(form.topN) || 20)));
  const queries = String(form.queriesText || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const seedIds = String(form.seedIdsText || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const journalIssns = String(form.journalIssnsText || '')
    .split(/[\n,;，；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const daysRaw = form.days === '' || form.days === null || form.days === undefined
    ? null
    : Number(form.days);

  const payload = {
    goal,
    preset: form.preset || 'survey',
    days: Number.isFinite(daysRaw) ? daysRaw : null,
    sources,
    queries,
    custom_prompt: String(form.customPrompt || '').trim(),
    seed_ids: seedIds,
    journal_issns: journalIssns,
    use_configured_journals: Boolean(form.useConfiguredJournals),
    verify_status: Boolean(form.verifyStatus),
    top_n: topN,
    skip_dedup: Boolean(form.skipDedup),
    use_llm: Boolean(form.useLlm),
  };

  try {
    const job = await api.postAdhocSearch(payload);
    ctx.actions.trackJobs([job]);
    ctx.actions.toast('已启动主动检索', 'ok');
  } catch (err) {
    ctx.actions.toast(`启动检索失败：${err.message}`, 'err');
  }
}

async function handleDeleteAdhoc(id, ctx) {
  try {
    await api.deleteAdhocSearch(id);
    if (Array.isArray(ctx.state.adhocList)) {
      ctx.state.adhocList = ctx.state.adhocList.filter((item) => item.id !== id);
    }
    if (ctx.state.adhocActiveId === id) {
      ctx.state.adhocActiveId = null;
      ctx.state.adhocActive = null;
      ctx.state.adhocSelectedKeys?.clear();
    }
    ctx.actions.rerender();
    ctx.actions.toast('已删除检索记录', 'ok');
  } catch (err) {
    ctx.actions.toast(`删除失败：${err.message}`, 'err');
  }
}

async function handleAdhocToInbox(searchId, keys, ctx) {
  if (!keys || !keys.length) return;
  try {
    let added = 0;
    for (const batch of chunkArray(keys, 200)) {
      const res = await api.postAdhocToInbox(searchId, batch);
      added += res.added ?? batch.length;
    }
    await ctx.actions.loadPapers(true, true);
    ctx.actions.toast(`已加入收件箱（${added} 篇）`, 'ok');
  } catch (err) {
    ctx.actions.toast(`加入收件箱失败：${err.message}`, 'err');
  }
}

function openSaveTopicModal(record, ctx) {
  const existingTopics = Array.isArray(ctx.state.config?.topics) ? ctx.state.config.topics : [];
  const existingDirs = Array.from(new Set(existingTopics.map((t) => t.direction).filter(Boolean)));
  const draft = {
    direction: existingDirs[0] || '主动检索',
    name: record.title || '新研究方向',
    id: `adhoc-${record.id}`,
  };
  let saving = false;

  const dirListId = 'adhoc-save-dir-list';
  const body = el('div', null,
    el('div', { class: 'field' },
      el('label', { class: 'field-label', for: 'adhoc-topic-dir' }, '所属研究方向'),
      el('input', {
        id: 'adhoc-topic-dir',
        class: 'input input-sm',
        list: dirListId,
        value: draft.direction,
        oninput: (e) => { draft.direction = e.target.value; },
      }),
      el('datalist', { id: dirListId },
        existingDirs.map((d) => el('option', { value: d })),
      ),
    ),
    el('div', { class: 'field' },
      el('label', { class: 'field-label', for: 'adhoc-topic-name' }, '子方向名称'),
      el('input', {
        id: 'adhoc-topic-name',
        class: 'input input-sm',
        value: draft.name,
        oninput: (e) => { draft.name = e.target.value; },
      }),
    ),
    el('div', { class: 'field', style: { marginBottom: '0' } },
      el('label', { class: 'field-label', for: 'adhoc-topic-id' }, '子方向 ID（英文或数字）'),
      el('input', {
        id: 'adhoc-topic-id',
        class: 'input input-sm mono',
        value: draft.id,
        oninput: (e) => { draft.id = e.target.value; },
      }),
    ),
  );

  const saveBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    onclick: async () => {
      if (saving) return;
      if (ctx.state.configDirty || ctx.state.configBusy) {
        ctx.actions.toast('请先保存研究方向中的改动，再添加长期方向', 'warn');
        return;
      }
      const direction = draft.direction.trim();
      const name = draft.name.trim();
      const id = draft.id.trim();
      if (!direction || !name || !id) {
        ctx.actions.toast('请填写研究方向、名称和 ID', 'warn');
        return;
      }
      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        await api.postAdhocSaveTopic(record.id, { direction, name, id });
        ctx.actions.closeModal();
        await ctx.actions.loadConfig(true, true);
        ctx.actions.toast(`已保存为长期方向「${name}」`, 'ok');
      } catch (err) {
        ctx.actions.toast(`保存失败：${err.message}`, 'err');
        saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存方向';
      }
    },
  }, '保存方向');

  ctx.actions.openModal('转为长期方向', body, [saveBtn]);
}

async function handleAdhocSingleFetch(p, ctx) {
  try {
    const res = await api.postFetch({ paper: p });
    const jobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
    ctx.actions.trackJobs(jobs);
    ctx.actions.toast(
      '已提交下载任务',
      'ok',
      { label: '查看下载任务', onClick: () => ctx.actions.showTaskHistory('pdf') },
    );
  } catch (err) {
    ctx.actions.toast(`提交下载任务失败：${err.message}`, 'err');
  }
}

async function handleAdhocBatchFetch(papers, keys, ctx) {
  const targets = Array.from(new Set(keys)).filter(Boolean).slice(0, 100);
  if (keys.length > 100) {
    ctx.actions.toast(`单次最多提交 100 篇下载任务，已先提交前 100 篇（共选 ${keys.length} 篇）`, 'warn');
  }
  try {
    const payload = targets.length === 1
      ? { paper: papers.find((p) => p.key === targets[0]) || { key: targets[0] } }
      : { keys: targets };
    const res = await api.postFetch(payload);
    const jobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
    ctx.actions.trackJobs(jobs);
    ctx.actions.toast(
      `已提交 ${targets.length} 篇下载任务`,
      'ok',
      { label: '查看下载任务', onClick: () => ctx.actions.showTaskHistory('pdf') },
    );
  } catch (err) {
    ctx.actions.toast(`批量下载失败：${err.message}`, 'err');
  }
}

async function handleAdhocExport(papers, keys, format, ctx) {
  const selectedPapers = papers.filter((p) => keys.includes(p.key));
  if (!selectedPapers.length) return;
  try {
    const { blob, filename } = await api.postExport(keys, format);
    triggerBlobDownload(blob, filename);
    ctx.actions.toast(`已导出 ${selectedPapers.length} 篇 (${format.toUpperCase()})`, 'ok');
  } catch (err) {
    if (err.status === 404 || ['ris', 'bibtex', 'gbt7714'].includes(format)) {
      const text = format === 'ris'
        ? formatRisLocal(selectedPapers)
        : format === 'bibtex'
          ? formatBibtexLocal(selectedPapers)
          : formatGbt7714Local(selectedPapers);
      const ext = format === 'ris' ? 'ris' : format === 'bibtex' ? 'bib' : 'txt';
      const filename = `adhoc-export.${ext}`;
      triggerBlobDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
      ctx.actions.toast(`已导出 ${selectedPapers.length} 篇 (${format.toUpperCase()})`, 'ok', {
        label: '预览与复制',
        onClick: () => ctx.actions.openModal(
          `导出预览 · ${filename}`,
          el('textarea', { class: 'textarea mono', readOnly: true, style: { minHeight: '240px' }, value: text }),
          [
            el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              onclick: async () => {
                const ok = await copyText(text);
                ctx.actions.toast(ok ? '已复制' : '复制失败', ok ? 'ok' : 'warn');
              },
            }, '复制全部'),
          ],
        ),
      });
    } else {
      ctx.actions.toast(`导出失败：${err.message}`, 'err');
    }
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
