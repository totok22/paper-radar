import {
  api, el, icon, safeUrl, formatTime, triggerBlobDownload, copyText,
  isJobActive, jobStatusInfo,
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
  { id: 'semantic_scholar', label: 'Semantic Scholar' },
  { id: 'deepseek_search', label: 'DeepSeek 网页检索' },
];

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
  if (form.advancedOpen === undefined) form.advancedOpen = false;
  return form;
}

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

function paperPrimaryLink(p) {
  return safeUrl(p?.link)
    || safeUrl(p?.payload?.publisher_url)
    || (p?.arxiv_id ? `https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}` : null)
    || (p?.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
}

function paperPdfUrl(p) {
  const direct = safeUrl(p?.payload?.pdf_url);
  if (direct) return direct;
  if (p?.arxiv_id) return `https://arxiv.org/pdf/${encodeURIComponent(p.arxiv_id)}`;
  return null;
}

function parseAuthors(authors) {
  if (Array.isArray(authors)) return authors.filter(Boolean).map(String);
  if (typeof authors === 'string' && authors.trim()) {
    return authors.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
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

function singleLine(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function formatRisLocal(papers) {
  return papers.map((row) => {
    const lines = [
      `TY  - ${row.venue ? 'JOUR' : 'UNPB'}`,
      `TI  - ${singleLine(row.title)}`,
      ...parseAuthors(row.authors).map((au) => `AU  - ${singleLine(au)}`),
    ];
    const pairs = [
      ['PY', String(row.published || '').slice(0, 4)],
      ['JO', row.venue],
      ['DO', row.doi],
      ['UR', row.link],
      ['AB', row.abstract],
    ];
    for (const [tag, val] of pairs) {
      if (val) lines.push(`${tag}  - ${singleLine(val)}`);
    }
    lines.push('ER  - ');
    return lines.join('\r\n');
  }).join('\r\n');
}

function texEscape(val) {
  const map = {
    '\\': '\\textbackslash{}',
    '{': '\\{',
    '}': '\\}',
    '&': '\\&',
    '%': '\\%',
    _: '\\_',
    '#': '\\#',
    $: '\\$',
    '^': '\\textasciicircum{}',
    '~': '\\textasciitilde{}',
  };
  return singleLine(val).replace(/[\\{}&%_#$^~]/g, (ch) => map[ch] || ch);
}

function formatBibtexLocal(papers) {
  return papers.map((row, idx) => {
    const authors = parseAuthors(row.authors);
    const year = String(row.published || '').slice(0, 4);
    const kind = row.venue ? 'article' : 'misc';
    const rawKey = row.arxiv_id || authors[0] || 'radar';
    const citeKey = `${rawKey.replace(/[^a-zA-Z0-9]/g, '') || 'radar'}${year}${idx + 1}`;
    const fields = {
      title: row.title,
      author: authors.join(' and '),
      year,
      journal: row.venue,
      doi: row.doi,
      url: row.link,
      eprint: row.arxiv_id,
      archivePrefix: row.arxiv_id ? 'arXiv' : '',
    };
    const body = Object.entries(fields)
      .filter(([, v]) => Boolean(v))
      .map(([k, v]) => `  ${k} = {${texEscape(v)}},`)
      .join('\n');
    return `@${kind}{${citeKey},\n${body}\n}\n`;
  }).join('\n');
}

export function renderAdhocView(root, ctx) {
  const { state, actions } = ctx;
  const form = ensureAdhocForm(state);
  if (!(state.adhocSelectedKeys instanceof Set)) {
    state.adhocSelectedKeys = new Set();
  }
  if (!(state.adhocExpandedAbstracts instanceof Set)) {
    state.adhocExpandedAbstracts = new Set();
  }

  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const activeAdhocJob = jobs.find((j) => j.kind === 'adhoc_search' && isJobActive(j)) || null;
  const latestAdhocJob = activeAdhocJob || jobs.find((j) => j.kind === 'adhoc_search') || null;
  const adhocList = Array.isArray(state.adhocList) ? state.adhocList : [];
  const adhocActive = state.adhocActive || null;

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title' }, '主动检索'),
      el('p', { class: 'view-subtitle' }, '独立专题调研，不改动长期订阅方向'),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: Boolean(state.loading?.adhocList),
        onclick: () => typeof actions.loadAdhocList === 'function' && actions.loadAdhocList(true),
      },
        icon('refresh', 14),
        state.loading?.adhocList ? '刷新中…' : '刷新记录',
      ),
    ),
  );

  // Builder Panel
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
        marginTop: '12px',
        padding: '10px 12px',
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
      logText ? el('pre', { class: 'job-log', style: { maxHeight: '150px', marginTop: '8px' } }, logText) : null,
    );
  })() : (latestAdhocJob && String(latestAdhocJob.status || '').toLowerCase() === 'failed' && latestAdhocJob.error ? el('div', {
    class: 'banner banner-err',
    style: { marginTop: '12px', marginBottom: '0' },
  }, el('span', null, `上次检索失败：${latestAdhocJob.error}`)) : null);

  const builderPanel = el('section', { class: 'panel', 'aria-label': '检索构建器' },
    // Presets
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' } },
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
      el('span', { class: 'meta-muted' },
        PRESETS.find((p) => p.id === form.preset)?.hint || '',
      ),
    ),

    // Goal textarea
    el('div', { class: 'field' },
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

    // Time window + Sources row
    el('div', {
      style: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
        gap: '14px',
        alignItems: 'start',
      },
    },
      el('div', { class: 'field', style: { marginBottom: '8px' } },
        el('div', { class: 'field-label' }, '时间范围', customDaysNotice),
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

      el('div', { class: 'field', style: { marginBottom: '8px' } },
        el('div', { class: 'field-label' }, '检索来源'),
        el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '10px 14px', paddingTop: '4px' } },
          SOURCES.map((src) => {
            const checked = form.sources.includes(src.id);
            return el('label', {
              style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' },
            },
              el('input', {
                type: 'checkbox',
                checked,
                onchange: (e) => {
                  const set = new Set(form.sources);
                  if (e.target.checked) set.add(src.id);
                  else set.delete(src.id);
                  form.sources = Array.from(set);
                  actions.rerender();
                },
              }),
              src.label,
            );
          }),
        ),
      ),
    ),

    // Collapsible advanced options
    el('details', {
      open: Boolean(form.advancedOpen),
      style: { marginTop: '6px', paddingTop: '10px', borderTop: '1px solid var(--border)' },
      ontoggle: (e) => {
        if (e.target.isConnected) form.advancedOpen = e.target.open;
      },
    },
      el('summary', {
        style: { cursor: 'pointer', fontSize: '13px', fontWeight: '600', color: 'var(--ink-2)' },
      }, '高级选项'),
      el('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
          gap: '12px',
          marginTop: '12px',
        },
      },
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label', for: 'adhoc-queries-input' }, '显式检索词'),
          el('textarea', {
            id: 'adhoc-queries-input',
            class: 'textarea mono',
            rows: '3',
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
            rows: '3',
            placeholder: '每行一个 ARXIV:2408.04821 或 10.1016/...',
            value: form.seedIdsText,
            oninput: (e) => { form.seedIdsText = e.target.value; },
          }),
        ),
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label', for: 'adhoc-prompt-input' }, '临时 LLM 筛选提示词'),
          el('textarea', {
            id: 'adhoc-prompt-input',
            class: 'textarea',
            rows: '3',
            placeholder: '可选：补充偏好或排除条件',
            value: form.customPrompt,
            oninput: (e) => { form.customPrompt = e.target.value; },
          }),
        ),
      ),
      el('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '14px 20px',
          marginTop: '12px',
        },
      },
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px' } },
          el('span', { class: 'field-label' }, '返回数量'),
          el('input', {
            type: 'number',
            class: 'input input-sm num',
            min: '1',
            max: '50',
            style: { width: '76px' },
            value: String(form.topN ?? 20),
            oninput: (e) => { form.topN = Number(e.target.value) || 20; },
          }),
        ),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' } },
          el('input', {
            type: 'checkbox',
            checked: Boolean(form.skipDedup),
            onchange: (e) => { form.skipDedup = e.target.checked; },
          }),
          '跳过已有去重（显示已推送/已收藏论文）',
        ),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' } },
          el('input', {
            type: 'checkbox',
            checked: Boolean(form.useLlm),
            onchange: (e) => { form.useLlm = e.target.checked; },
          }),
          '启用 LLM 精审与中文摘要',
        ),
      ),
    ),

    // Submit bar
    el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
        marginTop: '14px',
        paddingTop: '12px',
        borderTop: '1px solid var(--border)',
      },
    },
      el('span', { class: 'meta-muted' }, '结果会保存在本地历史记录中，可按需导入收件箱或转为长期方向。'),
      el('button', {
        type: 'button',
        class: 'btn btn-primary',
        disabled: Boolean(activeAdhocJob),
        onclick: () => handleStartAdhocSearch(form, ctx),
      },
        icon('search', 14),
        activeAdhocJob ? '检索中…' : '开始检索',
      ),
    ),

    activeJobBox,
  );

  // History Rail
  const historyRail = el('section', { class: 'panel', 'aria-label': '历史检索' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('h2', { class: 'panel-title' }, '历史记录'),
      el('span', { class: 'meta-muted num' }, `${adhocList.length} 条`),
    ),
    state.loading?.adhocList && !adhocList.length
      ? el('p', { class: 'meta-muted' }, '加载历史记录…')
      : adhocList.length === 0
        ? el('div', { class: 'empty-state', style: { padding: '24px 10px' } },
            el('p', { style: { margin: '0' } }, '暂无历史记录'),
          )
        : el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            adhocList.map((item) => {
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
                  if (typeof actions.loadAdhocDetail === 'function') {
                    actions.loadAdhocDetail(item.id);
                  }
                  actions.rerender();
                },
                onkeydown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    state.adhocActiveId = item.id;
                    state.adhocSelectedKeys.clear();
                    if (typeof actions.loadAdhocDetail === 'function') {
                      actions.loadAdhocDetail(item.id);
                    }
                    actions.rerender();
                  }
                },
              },
                el('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '6px' } },
                  el('div', { style: { fontWeight: active ? '600' : '500', fontSize: '13.5px', lineHeight: '1.4' } },
                    item.title || item.id,
                  ),
                  el('button', {
                    type: 'button',
                    class: 'btn btn-ghost btn-xs',
                    'aria-label': `删除 ${item.title || item.id}`,
                    title: '删除记录',
                    onclick: (e) => {
                      e.stopPropagation();
                      handleDeleteAdhoc(item.id, ctx);
                    },
                  }, icon('x', 13)),
                ),
                el('div', { class: 'meta-muted num', style: { fontSize: '12px', marginTop: '4px' } },
                  `${count} 篇 · ${formatTime(item.created_at)}`,
                ),
              );
            }),
          ),
  );

  // Result Viewer
  const resultPane = renderAdhocResultPane(adhocActive, ctx);

  root.replaceChildren(
    header,
    builderPanel,
    el('div', { class: 'adhoc-grid', style: { marginTop: '16px' } },
      historyRail,
      resultPane,
    ),
  );
}

function renderAdhocResultPane(record, ctx) {
  const { state, actions } = ctx;
  if (state.loading?.adhocDetail && (!record || record.id !== state.adhocActiveId)) {
    return el('section', { class: 'panel' },
      el('p', { class: 'meta-muted' }, '正在读取检索结果…'),
    );
  }

  if (!record) {
    return el('section', { class: 'panel empty-state' },
      el('h3', null, '尚未打开检索结果'),
      el('p', null, '输入研究目标并点击「开始检索」，或从左侧选择一条历史记录查看结果。'),
    );
  }

  const papers = Array.isArray(record.papers) ? record.papers : [];
  const stats = record.stats || {};
  const failedSources = Array.isArray(stats.failed_sources) ? stats.failed_sources : [];
  const selectedKeys = Array.from(state.adhocSelectedKeys).filter((k) => papers.some((p) => p.key === k));
  const allKeys = papers.map((p) => p.key);
  const allSelected = allKeys.length > 0 && allKeys.every((k) => state.adhocSelectedKeys.has(k));

  const statsParts = [
    `候选 ${stats.candidates ?? papers.length} → 入选 ${stats.selected ?? papers.length}`,
    stats.raw != null ? `原始 ${stats.raw}` : '',
    stats.llm_reviewed ? `LLM 精审 ${stats.llm_reviewed} 篇` : '启发式评分',
    stats.with_pdf ? `可用 PDF ${stats.with_pdf}` : '',
  ].filter(Boolean);

  const inboxPaperMap = new Map((state.papers || []).map((x) => [x.key, x]));

  return el('section', { class: 'panel', 'aria-label': '检索结果' },
    // Summary bar
    el('div', {
      style: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
        paddingBottom: '12px',
        borderBottom: '1px solid var(--border)',
      },
    },
      el('div', { style: { minWidth: '0', flex: '1 1 260px' } },
        el('h2', { class: 'panel-title', style: { fontSize: '16px' } }, record.title || '检索结果'),
        el('p', { class: 'panel-desc num' }, statsParts.join(' · ')),
        failedSources.length ? el('div', { style: { marginTop: '6px' } },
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

    // Selection & batch toolbar
    papers.length > 0 ? el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        flexWrap: 'wrap',
        padding: '10px 0',
        borderBottom: '1px solid var(--border)',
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
      ) : null,
    ) : null,

    // Paper rows
    papers.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '没有检索到匹配论文'),
          el('p', null, '可以放宽时间范围、补充检索来源或勾选「跳过已有去重」。'),
        )
      : el('div', { class: 'paper-list is-comfortable' },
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
  const authorsText = authors.length > 4
    ? `${authors.slice(0, 4).join(', ')} 等 ${authors.length} 人`
    : authors.join(', ');

  return el('article', {
    class: `paper-row${isSelected ? ' is-selected' : ''}`,
    dataset: { key: p.key },
  },
    el('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '8px' } },
      el('input', {
        type: 'checkbox',
        class: 'paper-check',
        style: { marginTop: '4px' },
        checked: isSelected,
        'aria-label': `选择 ${p.title || p.key}`,
        onclick: (e) => {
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
      el('div', { style: { flex: '1 1 auto', minWidth: '0' } },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          scoreVal !== null
            ? el('span', { class: `score-pill ${scoreClass(scoreVal)}` }, scoreVal.toFixed(1))
            : null,
          el('div', { style: { fontWeight: '600', fontSize: '15px', lineHeight: '1.4', flex: '1 1 240px' } },
            primaryLink
              ? el('a', {
                  class: 'paper-title-link',
                  href: primaryLink,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                }, p.title || p.key)
              : (p.title || p.key),
          ),
          downloaded
            ? el('span', { class: 'badge badge-ok' }, 'PDF 已下载')
            : (pdfUrl ? el('span', { class: 'badge badge-accent' }, 'OA') : null),
          inboxPaper ? el('span', { class: 'badge' }, '已在收件箱') : null,
        ),

        el('div', { class: 'meta-muted num', style: { marginTop: '4px', fontSize: '12.5px' } },
          [
            p.venue,
            p.published,
            signals.citation_count != null ? `引用 ${signals.citation_count}` : '',
            authorsText,
          ].filter(Boolean).join(' · '),
        ),

        (llm.tldr || llm.reason) ? el('div', { class: 'paper-digest', style: { margin: '8px 0' } },
          llm.tldr ? el('p', { class: 'digest-tldr' },
            el('span', { class: 'digest-label' }, '摘要'),
            llm.tldr,
          ) : null,
          llm.reason ? el('p', { class: 'digest-reason' },
            el('span', { class: 'digest-label' }, '理由'),
            llm.reason,
          ) : null,
        ) : null,

        p.abstract && isExpanded ? el('p', { class: 'paper-abstract', style: { fontSize: '13.5px', margin: '6px 0' } }, p.abstract) : null,

        el('div', { class: 'paper-actions-group', style: { marginTop: '8px' } },
          downloaded
            ? el('a', {
                class: 'btn btn-primary btn-xs',
                href: api.paperPdfUrl(p.key),
                target: '_blank',
                rel: 'noopener noreferrer',
              }, '打开 PDF')
            : el('button', {
                type: 'button',
                class: 'btn btn-primary btn-xs',
                onclick: () => handleAdhocSingleFetch(p, ctx),
              }, '下载 PDF'),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-xs',
            onclick: () => handleAdhocToInbox(searchId, [p.key], ctx),
          }, '加入收件箱'),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs',
            disabled: watched,
            onclick: () => handleAddWatchlist(p, ctx),
          }, watched ? '已在追踪' : '加入追踪'),
          p.abstract ? el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs',
            onclick: () => {
              if (isExpanded) state.adhocExpandedAbstracts.delete(p.key);
              else state.adhocExpandedAbstracts.add(p.key);
              actions.rerender();
            },
          }, isExpanded ? '收起摘要' : '展开摘要') : null,
        ),
      ),
    ),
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
    const res = await api.postAdhocToInbox(searchId, keys);
    await ctx.actions.loadPapers(true);
    ctx.actions.toast(`已加入收件箱（${res.added ?? keys.length} 篇）`, 'ok');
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
    el('p', { class: 'meta-muted', style: { marginTop: '0' } }, '将该次检索的目标、检索词和种子论文保存为长期订阅方向。'),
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
        await ctx.actions.loadConfig(true);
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
      { label: '查看队列', onClick: () => ctx.actions.navigate('downloads') },
    );
  } catch (err) {
    ctx.actions.toast(`提交下载任务失败：${err.message}`, 'err');
  }
}

async function handleAdhocBatchFetch(papers, keys, ctx) {
  try {
    const payload = keys.length === 1
      ? { paper: papers.find((p) => p.key === keys[0]) || { key: keys[0] } }
      : { keys };
    const res = await api.postFetch(payload);
    const jobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
    ctx.actions.trackJobs(jobs);
    ctx.actions.toast(
      `已提交 ${keys.length} 篇下载任务`,
      'ok',
      { label: '查看队列', onClick: () => ctx.actions.navigate('downloads') },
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
    // Papers not yet added to inbox or download index are not in /api/export store lookup; format locally.
    if (err.status === 404 || format === 'ris' || format === 'bibtex') {
      const text = format === 'ris' ? formatRisLocal(selectedPapers) : formatBibtexLocal(selectedPapers);
      const ext = format === 'ris' ? 'ris' : 'bib';
      const filename = `adhoc-export.${ext}`;
      triggerBlobDownload(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
      ctx.actions.toast(`已导出 ${selectedPapers.length} 篇 (${format.toUpperCase()})`, 'ok', {
        label: '查看并复制',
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
    ctx.actions.toast('已加入追踪', 'ok');
  } catch (err) {
    ctx.actions.toast(`加入追踪失败：${err.message}`, 'err');
  }
}
