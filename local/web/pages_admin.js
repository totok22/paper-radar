import {
  api, el, deepClone, formatTime, isJobActive, jobKindLabel, jobStatusInfo, safeUrl,
} from './api.js';

const PRESET_JOURNALS = [
  { name: 'TRC', label: 'Transportation Research Part C', issn: '0968-090X' },
  { name: 'JFR', label: 'Journal of Field Robotics', issn: '1556-4959' },
  { name: 'T-FR', label: 'IEEE Trans. Field Robotics', issn: '2997-1101' },
  { name: 'ARC', label: 'Annual Reviews in Control', issn: '1367-5788' },
  { name: '机械工程学报', label: '机械工程学报', issn: '0577-6686' },
  { name: '汽车工程', label: '汽车工程', issn: '1000-680X' },
  { name: '中国公路学报', label: '中国公路学报', issn: '1001-7372' },
  { name: '兵工学报', label: '兵工学报', issn: '1000-1093' },
  { name: '自动化学报', label: '自动化学报', issn: '0254-4156' },
  { name: '北京理工大学学报', label: '北京理工大学学报', issn: '1001-0645' },
];

const ISSN_RE = /^\d{4}-?\d{3}[\dXx]$/;

function ensureConfigSlices(cfg) {
  if (!cfg.domain || typeof cfg.domain !== 'object') cfg.domain = {};
  if (!Array.isArray(cfg.topics)) cfg.topics = [];
  if (!cfg.sources || typeof cfg.sources !== 'object') cfg.sources = {};
  if (!cfg.sources.journals || typeof cfg.sources.journals !== 'object') cfg.sources.journals = {};
  if (!cfg.sources.journals.issns || typeof cfg.sources.journals.issns !== 'object') cfg.sources.journals.issns = {};
  if (!cfg.sources.rss || typeof cfg.sources.rss !== 'object') cfg.sources.rss = {};
  if (!cfg.sources.rss.feeds || typeof cfg.sources.rss.feeds !== 'object') cfg.sources.rss.feeds = {};
  if (!cfg.schedule || typeof cfg.schedule !== 'object') cfg.schedule = {};
  return cfg;
}

function linesToArray(str) {
  return String(str || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// =========================================================================
// Page 5: 方向、期刊与频率配置
// =========================================================================

export function renderConfigView(root, ctx) {
  const { state, actions } = ctx;

  if (state.loading.config && !state.configDraft) {
    root.replaceChildren(
      el('div', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在加载 config.yaml 配置…')),
    );
    return;
  }

  if (state.errors.config && !state.configDraft) {
    root.replaceChildren(
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载配置失败：${state.errors.config}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadConfig(true) }, '重试'),
      ),
    );
    return;
  }

  const draft = ensureConfigSlices(state.configDraft);
  const subtab = state.configSubtab || 'topics';

  const markDirty = () => {
    state.configDirty = true;
    actions.updateNavBadges();
  };

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title' }, '方向、期刊与频率配置'),

    ),
    el('div', { class: 'view-actions' },
      state.configDirty ? el('span', { class: 'badge badge-warn' }, '未保存') : null,
      state.configDirty ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => {
          state.configDraft = deepClone(state.configBase);
          state.configDirty = false;
          state.configValidation = null;
          actions.updateNavBadges();
          actions.rerender();
          actions.toast('已还原为上次加载的配置', 'ok');
        },
      }, '撤销更改') : null,
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.configBusy,
        onclick: () => handleValidateConfig(ctx),
      }, '校验配置'),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: state.configBusy,
        onclick: () => handleSaveConfig(ctx),
      }, state.configBusy ? '保存中…' : '保存配置'),
    ),
  );

  // Validation feedback banner
  let validationBanner = null;
  if (state.configValidation) {
    const v = state.configValidation;
    const errs = Array.isArray(v.errors) ? v.errors : (v.error ? [v.error] : []);
    const warns = Array.isArray(v.warnings) ? v.warnings : [];
    if (errs.length > 0) {
      validationBanner = el('div', { class: 'banner banner-err' },
        el('div', null,
          el('strong', null, '配置校验未通过：'),
          el('div', { style: { marginTop: '4px' } }, errs.join('；')),
        ),
        el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { state.configValidation = null; actions.rerender(); } }, '关闭'),
      );
    } else if (warns.length > 0) {
      validationBanner = el('div', { class: 'banner banner-warn' },
        el('div', null,
          el('strong', null, `校验通过，但有 ${warns.length} 条提示：`),
          el('ul', { style: { margin: '4px 0 0 18px', padding: 0 } }, warns.map((w) => el('li', null, w))),
        ),
        el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { state.configValidation = null; actions.rerender(); } }, '关闭'),
      );
    } else {
      validationBanner = el('div', { class: 'banner banner-ok' },
        el('span', null, '校验通过：未发现格式或逻辑问题。'),
        el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { state.configValidation = null; actions.rerender(); } }, '关闭'),
      );
    }
  }

  const subtabs = [
    ['topics', `研究子方向 (${draft.topics.length})`],
    ['domain', '领域范围 (domain)'],
    ['sources', `期刊与 RSS (${Object.keys(draft.sources.journals.issns).length})`],
    ['schedule', '推送频率 (schedule)'],
    ['recall', '各源召回统计'],
  ];

  const subtabBar = el('div', { class: 'config-subtabs', role: 'tablist' },
    subtabs.map(([id, label]) => el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': subtab === id ? 'true' : 'false',
      class: `subtab-btn${subtab === id ? ' is-active' : ''}`,
      onclick: () => {
        state.configSubtab = id;
        if (id === 'recall' && !state.runs) actions.loadRuns();
        actions.rerender();
      },
    }, label)),
  );

  let body;
  if (subtab === 'topics') body = renderTopicsEditor(draft, markDirty, ctx);
  else if (subtab === 'domain') body = renderDomainEditor(draft, markDirty, ctx);
  else if (subtab === 'sources') body = renderSourcesEditor(draft, markDirty, ctx);
  else if (subtab === 'schedule') body = renderScheduleEditor(draft, markDirty, ctx);
  else body = renderRecallStatsPanel(ctx);

  root.replaceChildren(header, validationBanner, subtabBar, body);
}

function renderTopicsEditor(draft, markDirty, ctx) {
  const { state, actions } = ctx;
  const topics = draft.topics;
  const directions = Array.from(new Set(topics.map((t) => t.direction).filter(Boolean)));
  const filterDir = state.configTopicDir || '';
  const visible = topics
    .map((t, idx) => ({ t, idx }))
    .filter(({ t }) => !filterDir || t.direction === filterDir);

  return el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('h2', { class: 'panel-title' }, '兴趣子方向列表'),
        el('select', {
          class: 'select select-sm',
          style: { width: 'auto' },
          'aria-label': '按方向筛选子方向',
          value: filterDir,
          onchange: (e) => { state.configTopicDir = e.target.value; actions.rerender(); },
        },
          el('option', { value: '' }, `全部方向 (${topics.length})`),
          ...directions.map((d) => el('option', { value: d, selected: filterDir === d }, d)),
        ),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        onclick: () => {
          const newId = `topic_${Date.now().toString(36)}`;
          topics.push({
            id: newId,
            direction: filterDir || directions[0] || '新研究方向',
            name: '新建子方向',
            query: '',
            description: '',
            positive: [],
            negative: [],
          });
          state.expandedTopicKeys.add(newId);
          markDirty();
          actions.rerender();
        },
      }, '新增子方向'),
    ),

    visible.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '暂无研究子方向'),
          el('p', null, '至少需要保留一个子方向以供检索和排序。'),
        )
      : el('div', null, visible.map(({ t, idx }) => {
          const expandKey = t.id || `idx-${idx}`;
          const isOpen = state.expandedTopicKeys.has(expandKey);
          const posList = Array.isArray(t.positive) ? t.positive : [];
          const negList = Array.isArray(t.negative) ? t.negative : [];

          return el('div', { class: 'topic-editor-item' },
            el('div', { class: 'job-head' },
              el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                el('span', { class: 'badge badge-accent' }, t.direction || '未填方向'),
                el('strong', null, t.name || t.id || `子方向 #${idx + 1}`),
                el('span', { class: 'mono meta-muted' }, t.id || ''),
                el('span', { class: 'meta-muted num' }, `+${posList.length} / -${negList.length} 种子`),
              ),
              el('div', { class: 'paper-actions-group' },
                el('button', {
                  type: 'button',
                  class: 'btn btn-secondary btn-xs',
                  onclick: () => {
                    if (isOpen) state.expandedTopicKeys.delete(expandKey);
                    else state.expandedTopicKeys.add(expandKey);
                    actions.rerender();
                  },
                }, isOpen ? '收起编辑' : '展开编辑'),
                el('button', {
                  type: 'button',
                  class: 'btn btn-danger btn-xs',
                  onclick: () => {
                    if (!window.confirm(`确定删除子方向「${t.name || t.id}」？`)) return;
                    topics.splice(idx, 1);
                    markDirty();
                    actions.rerender();
                  },
                }, '删除'),
              ),
            ),

            isOpen ? el('div', { style: { marginTop: '14px', paddingTop: '14px', borderTop: '1px solid var(--border)' } },
              el('div', { class: 'grid-3' },
                el('div', { class: 'field' },
                  el('label', { class: 'field-label' }, '唯一 ID'),
                  el('input', {
                    type: 'text',
                    class: 'input input-sm mono',
                    value: t.id || '',
                    oninput: (e) => { t.id = e.target.value.trim(); markDirty(); },
                  }),
                ),
                el('div', { class: 'field' },
                  el('label', { class: 'field-label' }, '所属大方向'),
                  el('input', {
                    type: 'text',
                    class: 'input input-sm',
                    value: t.direction || '',
                    oninput: (e) => { t.direction = e.target.value; markDirty(); },
                  }),
                ),
                el('div', { class: 'field' },
                  el('label', { class: 'field-label' }, '中文名称'),
                  el('input', {
                    type: 'text',
                    class: 'input input-sm',
                    value: t.name || '',
                    oninput: (e) => { t.name = e.target.value; markDirty(); },
                  }),
                ),
              ),

              el('div', { class: 'field' },
                el('label', { class: 'field-label' }, '主检索词 (query)'),
                el('input', {
                  type: 'text',
                  class: 'input input-sm',
                  value: t.query || '',
                  oninput: (e) => { t.query = e.target.value; markDirty(); },
                }),
              ),

              el('div', { class: 'field' },
                el('label', { class: 'field-label' }, '英文语义描述 (description)'),
                el('textarea', {
                  class: 'textarea',
                  value: t.description || '',
                  oninput: (e) => { t.description = e.target.value; markDirty(); },
                }),
              ),

              el('div', { class: 'field' },
                el('label', { class: 'field-label' }, '补充检索词 extra_queries（每行一条）'),
                el('textarea', {
                  class: 'textarea mono',
                  style: { minHeight: '56px' },
                  value: Array.isArray(t.extra_queries) ? t.extra_queries.join('\n') : '',
                  oninput: (e) => {
                    const arr = linesToArray(e.target.value);
                    if (arr.length) t.extra_queries = arr;
                    else delete t.extra_queries;
                    markDirty();
                  },
                }),
              ),

              el('div', { class: 'grid-2' },
                el('div', { class: 'field' },
                  el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' } },
                    el('label', { class: 'field-label' }, '正种子 positive（ARXIV:xxxx / DOI:xxx）'),
                    el('button', {
                      type: 'button',
                      class: 'btn btn-ghost btn-xs',
                      onclick: () => {
                        if (!Array.isArray(t.positive)) t.positive = [];
                        t.positive.push({ id: '', title: '' });
                        markDirty();
                        actions.rerender();
                      },
                    }, '+ 添加正种子'),
                  ),
                  posList.length === 0
                    ? el('p', { class: 'meta-muted' }, '暂无正种子')
                    : posList.map((seed, si) => {
                        const isObj = seed && typeof seed === 'object';
                        return el('div', { class: 'kv-row', style: { gridTemplateColumns: '140px 1fr auto' } },
                          el('input', {
                            type: 'text',
                            class: 'input input-sm mono',
                            placeholder: 'ARXIV:2408.04821',
                            value: isObj ? (seed.id || '') : String(seed || ''),
                            oninput: (e) => {
                              if (isObj) seed.id = e.target.value.trim();
                              else t.positive[si] = e.target.value.trim();
                              markDirty();
                            },
                          }),
                          el('input', {
                            type: 'text',
                            class: 'input input-sm',
                            placeholder: '论文标题（可选）',
                            value: isObj ? (seed.title || '') : '',
                            oninput: (e) => {
                              if (isObj) seed.title = e.target.value;
                              else t.positive[si] = { id: String(seed || ''), title: e.target.value };
                              markDirty();
                            },
                          }),
                          el('button', {
                            type: 'button',
                            class: 'btn btn-ghost btn-xs',
                            onclick: () => { t.positive.splice(si, 1); markDirty(); actions.rerender(); },
                          }, '删除'),
                        );
                      }),
                ),

                el('div', { class: 'field' },
                  el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' } },
                    el('label', { class: 'field-label' }, '负样本 negative（文本或种子 ID）'),
                    el('button', {
                      type: 'button',
                      class: 'btn btn-ghost btn-xs',
                      onclick: () => {
                        if (!Array.isArray(t.negative)) t.negative = [];
                        t.negative.push('');
                        markDirty();
                        actions.rerender();
                      },
                    }, '+ 添加负样本'),
                  ),
                  negList.length === 0
                    ? el('p', { class: 'meta-muted' }, '暂无负样本')
                    : negList.map((neg, ni) => {
                        const isObj = neg && typeof neg === 'object';
                        return el('div', { style: { display: 'flex', gap: '6px', marginBottom: '6px' } },
                          isObj
                            ? [
                                el('input', {
                                  type: 'text',
                                  class: 'input input-sm mono',
                                  style: { width: '140px' },
                                  value: neg.id || '',
                                  oninput: (e) => { neg.id = e.target.value.trim(); markDirty(); },
                                }),
                                el('input', {
                                  type: 'text',
                                  class: 'input input-sm',
                                  value: neg.title || '',
                                  oninput: (e) => { neg.title = e.target.value; markDirty(); },
                                }),
                              ]
                            : el('input', {
                                type: 'text',
                                class: 'input input-sm',
                                value: String(neg || ''),
                                placeholder: '负向主题短语',
                                oninput: (e) => { t.negative[ni] = e.target.value; markDirty(); },
                              }),
                          el('button', {
                            type: 'button',
                            class: 'btn btn-ghost btn-xs',
                            onclick: () => { t.negative.splice(ni, 1); markDirty(); actions.rerender(); },
                          }, '删除'),
                        );
                      }),
                ),
              ),
            ) : null,
          );
        })),
  );
}

function renderDomainEditor(draft, markDirty, ctx) {
  const { state, actions } = ctx;
  const dom = draft.domain;
  if (!dom.direction_gates || typeof dom.direction_gates !== 'object') {
    dom.direction_gates = {};
  }
  const gates = dom.direction_gates;

  return el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', null,
        el('h2', { class: 'panel-title' }, '领域边界规则 (domain)'),
      ),
      el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13.5px', cursor: 'pointer' } },
        el('input', {
          type: 'checkbox',
          checked: dom.enabled !== false,
          onchange: (e) => { dom.enabled = e.target.checked; markDirty(); },
        }),
        '启用领域过滤',
      ),
    ),

    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, 'LLM 领域范围提示词 (scope_prompt)'),
      el('textarea', {
        class: 'textarea',
        style: { minHeight: '90px' },
        value: dom.scope_prompt || '',
        oninput: (e) => { dom.scope_prompt = e.target.value; markDirty(); },
      }),
    ),

    el('div', { class: 'grid-3' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '强领域词 strong_in（每行一个）'),
        el('textarea', {
          class: 'textarea mono',
          style: { minHeight: '140px' },
          value: Array.isArray(dom.strong_in) ? dom.strong_in.join('\n') : '',
          oninput: (e) => { dom.strong_in = linesToArray(e.target.value); markDirty(); },
        }),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '弱领域词 weak_in（每行一个）'),
        el('textarea', {
          class: 'textarea mono',
          style: { minHeight: '140px' },
          value: Array.isArray(dom.weak_in) ? dom.weak_in.join('\n') : '',
          oninput: (e) => { dom.weak_in = linesToArray(e.target.value); markDirty(); },
        }),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '域外排除词 exclude（每行一个）'),
        el('textarea', {
          class: 'textarea mono',
          style: { minHeight: '140px' },
          value: Array.isArray(dom.exclude) ? dom.exclude.join('\n') : '',
          oninput: (e) => { dom.exclude = linesToArray(e.target.value); markDirty(); },
        }),
      ),
    ),

    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, '负向嵌入锚文本 (embedding_negative)'),
      el('input', {
        type: 'text',
        class: 'input mono',
        value: dom.embedding_negative || '',
        oninput: (e) => { dom.embedding_negative = e.target.value; markDirty(); },
      }),
    ),

    el('div', { style: { marginTop: '18px', paddingTop: '14px', borderTop: '1px solid var(--border)' } },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          el('h3', { class: 'panel-title', style: { fontSize: '14px' } }, '方向门槛规则 (direction_gates)'),
        ),
        el('div', { style: { display: 'flex', gap: '6px' } },
          el('input', {
            type: 'text',
            class: 'input input-sm',
            style: { width: '140px' },
            placeholder: '方向名，如 运动控制',
            value: state.newGateDir || '',
            oninput: (e) => { state.newGateDir = e.target.value; },
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onclick: () => {
              const name = (state.newGateDir || '').trim();
              if (!name) return;
              if (!gates[name]) gates[name] = { require_patterns: [], reject_title_patterns: [] };
              state.newGateDir = '';
              markDirty();
              actions.rerender();
            },
          }, '新增方向门'),
        ),
      ),
      Object.keys(gates).length === 0
        ? el('p', { class: 'meta-muted' }, '未配置 direction_gates。')
        : Object.entries(gates).map(([gName, gObj]) => {
            const gate = gObj && typeof gObj === 'object' ? gObj : {};
            return el('div', { class: 'topic-editor-item' },
              el('div', { class: 'job-head', style: { marginBottom: '10px' } },
                el('strong', null, gName),
                el('button', {
                  type: 'button',
                  class: 'btn btn-danger btn-xs',
                  onclick: () => { delete gates[gName]; markDirty(); actions.rerender(); },
                }, '移除'),
              ),
              el('div', { class: 'grid-2' },
                el('div', { class: 'field', style: { marginBottom: '0' } },
                  el('label', { class: 'field-label' }, '必须命中正则 require_patterns（每行一条）'),
                  el('textarea', {
                    class: 'textarea mono',
                    style: { minHeight: '72px' },
                    value: Array.isArray(gate.require_patterns) ? gate.require_patterns.join('\n') : '',
                    oninput: (e) => { gate.require_patterns = linesToArray(e.target.value); markDirty(); },
                  }),
                ),
                el('div', { class: 'field', style: { marginBottom: '0' } },
                  el('label', { class: 'field-label' }, '标题排除正则 reject_title_patterns（每行一条）'),
                  el('textarea', {
                    class: 'textarea mono',
                    style: { minHeight: '72px' },
                    value: Array.isArray(gate.reject_title_patterns) ? gate.reject_title_patterns.join('\n') : '',
                    oninput: (e) => { gate.reject_title_patterns = linesToArray(e.target.value); markDirty(); },
                  }),
                ),
              ),
            );
          }),
    ),
  );
}

function renderSourcesEditor(draft, markDirty, ctx) {
  const { state, actions } = ctx;
  const journals = draft.sources.journals;
  const issns = journals.issns;
  const rss = draft.sources.rss;
  const feeds = rss.feeds;

  const missingPresets = PRESET_JOURNALS.filter((p) => !Object.prototype.hasOwnProperty.call(issns, p.name));

  return el('div', null,
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', null,
          el('h2', { class: 'panel-title' }, '期刊订阅 (sources.journals · OpenAlex 按 ISSN)'),
        ),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
          el('input', {
            type: 'checkbox',
            checked: journals.enabled !== false,
            onchange: (e) => { journals.enabled = e.target.checked; markDirty(); },
          }),
          '启用期刊源',
        ),
      ),

      el('div', { class: 'grid-2', style: { marginBottom: '12px' } },
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label' }, '期刊回溯天数 (lookback_days)'),
          el('input', {
            type: 'number',
            min: '1',
            class: 'input input-sm num',
            value: String(journals.lookback_days ?? 10),
            oninput: (e) => { journals.lookback_days = Number(e.target.value || 10); markDirty(); },
          }),
        ),
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label' }, '最大翻页数 (max_pages)'),
          el('input', {
            type: 'number',
            min: '1',
            class: 'input input-sm num',
            value: String(journals.max_pages ?? 3),
            oninput: (e) => { journals.max_pages = Number(e.target.value || 3); markDirty(); },
          }),
        ),
      ),

      missingPresets.length > 0 ? el('div', { style: { marginBottom: '14px', padding: '10px 12px', background: 'var(--surface-subtle)', borderRadius: 'var(--radius-md)' } },
        el('div', { class: 'field-label', style: { marginBottom: '6px' } }, '添加常用期刊'),
        el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
          missingPresets.map((p) => el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-xs',
            onclick: () => {
              issns[p.name] = p.issn;
              markDirty();
              actions.rerender();
            },
          }, `+ ${p.label} (${p.issn})`)),
        ),
      ) : null,

      Object.entries(issns).map(([jName, jIssn]) => {
        const valid = !jIssn || ISSN_RE.test(String(jIssn).trim());
        return el('div', { class: 'kv-row' },
          el('input', {
            type: 'text',
            class: 'input input-sm',
            value: jName,
            onchange: (e) => {
              const next = e.target.value.trim();
              if (!next || next === jName) return;
              const val = issns[jName];
              delete issns[jName];
              issns[next] = val;
              markDirty();
              actions.rerender();
            },
          }),
          el('div', null,
            el('input', {
              type: 'text',
              class: 'input input-sm mono',
              style: valid ? null : { borderColor: 'var(--err)' },
              value: String(jIssn || ''),
              placeholder: '1524-9050',
              oninput: (e) => { issns[jName] = e.target.value.trim(); markDirty(); },
            }),
            !valid ? el('div', { class: 'field-hint', style: { color: 'var(--err)' } }, 'ISSN 格式应为 XXXX-XXXX') : null,
          ),
          el('button', {
            type: 'button',
            class: 'btn btn-danger btn-xs',
            onclick: () => { delete issns[jName]; markDirty(); actions.rerender(); },
          }, '删除'),
        );
      }),

      el('div', { class: 'kv-row', style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--border)' } },
        el('input', {
          type: 'text',
          class: 'input input-sm',
          placeholder: '期刊简称或中文刊名',
          value: state.newJournalName || '',
          oninput: (e) => { state.newJournalName = e.target.value; },
        }),
        el('input', {
          type: 'text',
          class: 'input input-sm mono',
          placeholder: 'ISSN（如 0577-6686）',
          value: state.newJournalIssn || '',
          oninput: (e) => { state.newJournalIssn = e.target.value; },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => {
            const n = (state.newJournalName || '').trim();
            const v = (state.newJournalIssn || '').trim();
            if (!n || !v) {
              actions.toast('请填写期刊名称与 ISSN', 'warn');
              return;
            }
            issns[n] = v;
            state.newJournalName = '';
            state.newJournalIssn = '';
            markDirty();
            actions.rerender();
          },
        }, '添加期刊'),
      ),
    ),

    el('section', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', null,
          el('h2', { class: 'panel-title' }, '官方 RSS 源 (sources.rss)'),
        ),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
          el('input', {
            type: 'checkbox',
            checked: Boolean(rss.enabled),
            onchange: (e) => { rss.enabled = e.target.checked; markDirty(); },
          }),
          '启用 RSS 源',
        ),
      ),

      Object.entries(feeds).map(([fName, fUrl]) => el('div', { class: 'kv-row' },
        el('input', {
          type: 'text',
          class: 'input input-sm',
          value: fName,
          onchange: (e) => {
            const next = e.target.value.trim();
            if (!next || next === fName) return;
            const val = feeds[fName];
            delete feeds[fName];
            feeds[next] = val;
            markDirty();
            actions.rerender();
          },
        }),
        el('input', {
          type: 'url',
          class: 'input input-sm mono',
          value: String(fUrl || ''),
          placeholder: 'https://...',
          oninput: (e) => { feeds[fName] = e.target.value.trim(); markDirty(); },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-danger btn-xs',
          onclick: () => { delete feeds[fName]; markDirty(); actions.rerender(); },
        }, '删除'),
      )),

      el('div', { class: 'kv-row', style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--border)' } },
        el('input', {
          type: 'text',
          class: 'input input-sm',
          placeholder: 'Feed 名称',
          value: state.newFeedName || '',
          oninput: (e) => { state.newFeedName = e.target.value; },
        }),
        el('input', {
          type: 'url',
          class: 'input input-sm mono',
          placeholder: 'https://.../rss.xml',
          value: state.newFeedUrl || '',
          oninput: (e) => { state.newFeedUrl = e.target.value; },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => {
            const n = (state.newFeedName || '').trim();
            const u = (state.newFeedUrl || '').trim();
            if (!n || !u) {
              actions.toast('请填写 Feed 名称与 URL', 'warn');
              return;
            }
            feeds[n] = u;
            state.newFeedName = '';
            state.newFeedUrl = '';
            markDirty();
            actions.rerender();
          },
        }, '添加 RSS'),
      ),
    ),
  );
}

const SCHEDULE_FREQ_OPTIONS = [
  ['daily', '每天'],
  ['weekdays', '工作日（周一至周五）'],
  ['every2', '每 2 天'],
  ['mwf', '每周一 / 三 / 五'],
  ['weekly:1', '每周一'],
  ['weekly:2', '每周二'],
  ['weekly:3', '每周三'],
  ['weekly:4', '每周四'],
  ['weekly:5', '每周五'],
  ['weekly:6', '每周六'],
  ['weekly:0', '每周日'],
];

function parseUtcCronToBeijing(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5 || parts[3] !== '*') return { freq: 'custom', time: '08:30' };
  if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return { freq: 'custom', time: '08:30' };
  const min = Number(parts[0]);
  const hour = Number(parts[1]);
  if (min < 0 || min > 59 || hour < 0 || hour > 23) return { freq: 'custom', time: '08:30' };
  const bjTotal = hour + 8;
  const bjHour = bjTotal % 24;
  const bjShift = bjTotal >= 24 ? 1 : 0;
  const time = `${String(bjHour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  const [, , dom, , dow] = parts;
  if (dom === '*' && dow === '*') return { freq: 'daily', time };
  if (dom === '*/2' && dow === '*') return { freq: 'every2', time };
  if (dom === '*') {
    if ((bjShift === 0 && dow === '1-5') || (bjShift === 1 && dow === '0-4')) return { freq: 'weekdays', time };
    if ((bjShift === 0 && dow === '1,3,5') || (bjShift === 1 && dow === '0,2,4')) return { freq: 'mwf', time };
    if (/^[0-7]$/.test(dow)) {
      const bjDow = (Number(dow) % 7 + bjShift) % 7;
      return { freq: `weekly:${bjDow}`, time };
    }
  }
  return { freq: 'custom', time };
}

function buildUtcCronFromBeijing(freq, timeStr) {
  const match = String(timeStr || '08:30').match(/^(\d{1,2}):(\d{2})$/);
  const bjHour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 8;
  const bjMin = match ? Math.min(59, Math.max(0, Number(match[2]))) : 30;
  const rawUtcHour = bjHour - 8;
  const utcHour = rawUtcHour >= 0 ? rawUtcHour : rawUtcHour + 24;
  const dayShift = rawUtcHour >= 0 ? 0 : -1;
  if (freq === 'daily') return `${bjMin} ${utcHour} * * *`;
  if (freq === 'every2') return `${bjMin} ${utcHour} */2 * *`;
  if (freq === 'weekdays') return `${bjMin} ${utcHour} * * ${dayShift === 0 ? '1-5' : '0-4'}`;
  if (freq === 'mwf') return `${bjMin} ${utcHour} * * ${dayShift === 0 ? '1,3,5' : '0,2,4'}`;
  if (freq.startsWith('weekly:')) {
    const bjDow = Number(freq.slice(7));
    const utcDow = (bjDow + dayShift + 7) % 7;
    return `${bjMin} ${utcHour} * * ${utcDow}`;
  }
  return `${bjMin} ${utcHour} * * 1`;
}

function formatCronBeijing(expr) {
  const parsed = parseUtcCronToBeijing(expr);
  if (parsed.freq === 'custom') return expr ? `自定义周期（UTC: ${expr}）` : '未设置';
  const label = SCHEDULE_FREQ_OPTIONS.find(([k]) => k === parsed.freq)?.[1] || '';
  return `${label} ${parsed.time}（北京时间）`;
}

function renderScheduleEditor(draft, markDirty, ctx) {
  const { actions } = ctx;
  const sch = draft.schedule;
  const parsed = parseUtcCronToBeijing(sch.cron);

  const cronPresets = [
    ['每天 08:30', '30 0 * * *'],
    ['每 2 天 08:30', '30 0 */2 * *'],
    ['每周一 / 三 / 五 08:30', '30 0 * * 1,3,5'],
    ['每周一 08:30（周报模式）', '30 0 * * 1'],
  ];

  return el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', null,
        el('h2', { class: 'panel-title' }, '推送频率与自动回溯窗口'),
        el('p', { class: 'panel-desc' }, `当前周期：${formatCronBeijing(sch.cron)}`),
      ),
    ),

    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, '常用频率预设（北京时间）'),
      el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
        cronPresets.map(([label, expr]) => el('button', {
          type: 'button',
          class: `subtab-btn${sch.cron === expr ? ' is-active' : ''}`,
          onclick: () => { sch.cron = expr; markDirty(); actions.rerender(); },
        }, label)),
      ),
    ),

    el('div', { class: 'grid-2' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'sch-freq' }, '推送周期与时间（北京时间）'),
        el('div', { class: 'cloud-cron-row' },
          el('select', {
            id: 'sch-freq',
            class: 'select',
            value: parsed.freq,
            onchange: (e) => {
              const next = e.target.value;
              if (next !== 'custom') {
                sch.cron = buildUtcCronFromBeijing(next, parsed.time);
                markDirty();
                actions.rerender();
              }
            },
          },
            ...SCHEDULE_FREQ_OPTIONS.map(([val, label]) => el('option', { value: val }, label)),
            parsed.freq === 'custom' ? el('option', { value: 'custom' }, '自定义周期') : null,
          ),
          parsed.freq !== 'custom' ? el('input', {
            id: 'sch-time',
            type: 'time',
            class: 'input',
            style: { width: '112px', flex: '0 0 auto' },
            value: parsed.time,
            onchange: (e) => {
              sch.cron = buildUtcCronFromBeijing(parsed.freq, e.target.value);
              markDirty();
              actions.rerender();
            },
          }) : null,
        ),
        el('details', { class: 'ops-advanced', open: parsed.freq === 'custom' },
          el('summary', null, '高级：查看或编辑 UTC cron'),
          el('input', {
            id: 'sch-cron',
            type: 'text',
            class: 'input mono',
            style: { marginTop: '6px' },
            value: sch.cron || '',
            placeholder: '30 0 * * 1',
            oninput: (e) => { sch.cron = e.target.value; markDirty(); },
          }),
          el('span', { class: 'field-hint' }, 'GitHub Actions 底层按 UTC 计时，以上北京时间会自动换算'),
        ),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '自动回溯窗口 (auto_lookback)'),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', height: '34px', cursor: 'pointer' } },
          el('input', {
            type: 'checkbox',
            checked: sch.auto_lookback !== false,
            onchange: (e) => { sch.auto_lookback = e.target.checked; markDirty(); },
          }),
          '根据上次成功运行时间自动扩大回溯天数',
        ),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'sch-min-days' }, '最小回溯天数 (min_lookback_days)'),
        el('input', {
          id: 'sch-min-days',
          type: 'number',
          min: '1',
          class: 'input num',
          value: String(sch.min_lookback_days ?? 3),
          oninput: (e) => { sch.min_lookback_days = Number(e.target.value || 3); markDirty(); },
        }),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'sch-max-days' }, '最大回溯天数 (max_lookback_days)'),
        el('input', {
          id: 'sch-max-days',
          type: 'number',
          min: '1',
          class: 'input num',
          value: String(sch.max_lookback_days ?? 14),
          oninput: (e) => { sch.max_lookback_days = Number(e.target.value || 14); markDirty(); },
        }),
      ),
    ),
  );
}

function renderRecallStatsPanel(ctx) {
  const { state, actions } = ctx;
  const runs = Array.isArray(state.runs) ? [...state.runs] : [];
  runs.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  if (state.loading.runs && !runs.length) {
    return el('section', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在加载运行召回统计…'));
  }

  // Collect all source keys across runs
  const sourceKeys = [];
  const seen = new Set();
  for (const r of runs.slice(0, 20)) {
    const ps = r?.stats?.per_source;
    if (ps && typeof ps === 'object') {
      for (const k of Object.keys(ps)) {
        if (!seen.has(k)) {
          seen.add(k);
          sourceKeys.push(k);
        }
      }
    }
  }

  return el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', null,
        el('h2', { class: 'panel-title' }, '各源召回统计表 (runs.jsonl per_source)'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => actions.loadRuns(true),
      }, '刷新统计'),
    ),
    runs.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '暂无运行统计记录'),
          el('p', null, '完成一次运行或从 GitHub 拉取 runs.jsonl 后将在此展示各源召回数量。'),
        )
      : sourceKeys.length === 0
        ? el('p', { class: 'meta-muted' }, '已有运行记录，但 stats.per_source 字段为空。')
        : el('div', { class: 'table-wrap' },
            el('table', { class: 'data-table' },
              el('thead', null,
                el('tr', null,
                  el('th', null, '运行时间'),
                  el('th', null, '模式'),
                  ...sourceKeys.map((sk) => el('th', null, sk)),
                  el('th', null, '最终入选'),
                ),
              ),
              el('tbody', null,
                runs.slice(0, 20).map((r) => {
                  const ps = r?.stats?.per_source || {};
                  return el('tr', null,
                    el('td', { class: 'num', style: { whiteSpace: 'nowrap' } }, formatTime(r.at)),
                    el('td', null, el('span', { class: 'badge' }, r.mode || '—')),
                    ...sourceKeys.map((sk) => {
                      const val = ps[sk];
                      return el('td', { class: 'num' }, val === undefined || val === null ? '—' : String(val));
                    }),
                    el('td', { class: 'num', style: { fontWeight: '600' } }, String(r?.stats?.selected ?? '—')),
                  );
                }),
              ),
            ),
          ),
  );
}

async function handleValidateConfig(ctx) {
  const { state, actions } = ctx;
  state.configBusy = true;
  actions.rerender();
  try {
    const res = await api.validateConfig(state.configDraft, state.configRevision);
    state.configValidation = res;
    actions.toast('配置校验完成', 'ok');
  } catch (err) {
    state.configValidation = { errors: [err.message] };
    actions.toast(`配置校验失败：${err.message}`, 'err');
  } finally {
    state.configBusy = false;
    actions.rerender();
  }
}

async function handleSaveConfig(ctx) {
  const { state, actions } = ctx;
  state.configBusy = true;
  actions.rerender();
  try {
    const res = await api.putConfig(state.configDraft, state.configRevision);
    if (res && res.config) {
      state.configBase = deepClone(res.config);
      state.configDraft = deepClone(res.config);
      state.config = res.config;
    } else {
      state.configBase = deepClone(state.configDraft);
      state.config = deepClone(state.configDraft);
    }
    if (res && res.revision !== undefined) {
      state.configRevision = res.revision;
    }
    state.configDirty = false;
    state.configValidation = res && res.warnings ? { warnings: res.warnings } : null;
    actions.updateNavBadges();
    actions.toast('配置已保存', 'ok');
  } catch (err) {
    actions.toast(`保存配置失败：${err.message}`, 'err');
  } finally {
    state.configBusy = false;
    actions.rerender();
  }
}

// =========================================================================
// Page 6: 运行控制、回归测试与 GitHub 双向同步
// =========================================================================

function renderGitHubProxy(ctx) {
  const { state, actions } = ctx;
  const proxy = state.githubProxy;
  if (!proxy) return null;
  const draft = state.proxyDraft || (state.proxyDraft = { ...proxy });
  return el('details', { class: 'ops-proxy', open: state.proxyOpen,
    ontoggle: (e) => { if (e.target.isConnected) state.proxyOpen = e.target.open; } },
    el('summary', { onclick: (e) => { state.proxyOpen = !e.currentTarget.parentElement.open; } }, 'GitHub 代理'),
    el('form', { class: 'ops-form', onsubmit: async (event) => {
      event.preventDefault();
      if (state.proxySaving) return;
      state.proxySaving = true;
      actions.rerender();
      try {
        state.githubProxy = await api.postGitHubProxy(draft);
        state.proxyDraft = { ...state.githubProxy };
        actions.toast('已保存 GitHub 代理', 'ok');
        actions.loadGitHub();
      } catch (error) {
        actions.toast(error.message, 'err');
      } finally {
        state.proxySaving = false;
        actions.rerender();
      }
    } },
    el('label', { class: 'field-label', for: 'github-proxy-mode' }, '连接方式'),
    el('select', { id: 'github-proxy-mode', class: 'select', value: draft.mode,
      onchange: (e) => { draft.mode = e.target.value; state.proxyOpen = true; actions.rerender(); } },
      el('option', { value: 'inherit' }, '使用现有设置'),
      el('option', { value: 'direct' }, '直接连接'),
      el('option', { value: 'manual' }, '指定代理'),
    ),
    draft.mode === 'manual' ? el('div', { class: 'field' },
      el('label', { class: 'field-label', for: 'github-proxy-address' }, '代理地址或本机端口'),
      el('input', { id: 'github-proxy-address', type: 'text', class: 'input mono', required: true,
        value: draft.address, placeholder: '7890 或 http://127.0.0.1:7890',
        oninput: (e) => { draft.address = e.target.value; } }),
    ) : null,
    el('button', { class: 'btn btn-secondary btn-sm', type: 'submit', disabled: state.proxySaving || state.loading.github },
      state.proxySaving ? '保存中…' : '保存并检查连接'),
    ),
  );
}

function renderCloudCI(ctx) {
  const { state, actions } = ctx;
  const ci = state.githubCI;
  const error = state.errors.github;
  const busy = state.loading.github || state.githubSubmitting ||
    state.jobs.some((job) => job.kind === 'github_ci' && isJobActive(job));
  const usable = ci && !busy && !error;
  const enabled = ci?.state === 'active';
  const labels = { active: '已启用', disabled_manually: '已暂停',
    disabled_inactivity: '因长时间无活动而停用', disabled_fork: '派生仓库停用' };
  const schedule = ci?.cron || [];
  const cron = state.githubCron ?? schedule[0] ?? '';
  const run = async (payload) => {
    state.githubSubmitting = true;
    actions.rerender();
    try {
      const job = await api.postGitHubCI(payload);
      actions.trackJobs([job]);
      if (!isJobActive(job)) actions.loadGitHub();
    } catch (err) {
      actions.toast(err.message, 'err');
    } finally {
      state.githubSubmitting = false;
      actions.rerender();
    }
  };
  const url = safeUrl(ci?.url);
  return el('section', { class: 'panel cloud-panel', 'aria-labelledby': 'cloud-title' },
    el('div', { class: 'cloud-head' },
      el('div', { class: 'cloud-title' },
        el('h2', { id: 'cloud-title', class: 'panel-title' }, '云端推送'),
        el('span', { class: `badge ${enabled && !error ? 'badge-ok' : ''}` },
          error ? '状态未知' : ci ? labels[ci.state] || ci.state : '读取中…'),
      ),
      el('div', { class: 'view-actions' },
        url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'btn btn-ghost btn-sm' },
          'GitHub 运行记录') : null,
      ),
    ),
    error ? el('p', { class: 'cloud-error', role: 'status' }, error) : null,
    ci?.legacy_history ? el('p', { class: 'cloud-note' },
      `提示：GitHub 的 ${ci.branch} 分支仍使用旧版 SQLite（data/state.sqlite）保存历史。文件超过 GitHub 100 MB 上限时，飞书可能已发出但历史无法写回仓库。请将本地新版代码合并推送到 ${ci.branch} 以切换为纯文本历史。`) : null,
    ci ? el('div', { class: 'cloud-fields' },
      el('div', { class: 'cloud-actions' },
        el('p', { class: 'meta-muted' }, `${ci.repository} · ${ci.branch}`),
        el('div', { class: 'view-actions' },
          el('button', { type: 'button', class: `btn ${enabled ? 'btn-secondary' : 'btn-primary'}`,
            disabled: !usable, onclick: () => run({ action: enabled ? 'pause' : 'resume' }) },
            enabled ? '暂停云端推送' : '恢复云端推送'),
          el('button', { type: 'button', class: 'btn btn-secondary', disabled: !usable || !enabled || !ci.can_dispatch,
            onclick: () => window.confirm('现在运行 GitHub 工作流并推送到飞书？') && run({ action: 'dispatch' }),
          }, '立即推送飞书'),
        ),
      ),
      schedule.length === 1 ? (() => {
        const parsed = parseUtcCronToBeijing(cron);
        const customMode = state.githubCronCustom || parsed.freq === 'custom';
        const dirtyCron = cron.trim() !== String(schedule[0] || '').trim();
        return el('form', { class: 'cloud-schedule', onsubmit: (event) => {
          event.preventDefault();
          if (usable) run({ action: 'schedule', previous: schedule[0], cron: state.githubCron ?? schedule[0] });
        } },
        el('label', { class: 'field-label', for: 'cloud-freq' }, '云端推送周期（北京时间）'),
        el('div', { class: 'cloud-cron-row' },
          el('select', {
            id: 'cloud-freq',
            class: 'select',
            value: customMode ? 'custom' : parsed.freq,
            onchange: (e) => {
              const next = e.target.value;
              if (next === 'custom') {
                state.githubCronCustom = true;
              } else {
                state.githubCronCustom = false;
                state.githubCron = buildUtcCronFromBeijing(next, parsed.time);
              }
              actions.rerender();
            },
          },
            ...SCHEDULE_FREQ_OPTIONS.map(([val, label]) => el('option', { value: val }, label)),
            el('option', { value: 'custom' }, '自定义（高级）'),
          ),
          !customMode ? el('input', {
            id: 'cloud-time',
            type: 'time',
            class: 'input',
            style: { width: '112px', flex: '0 0 auto' },
            value: parsed.time,
            onchange: (e) => {
              state.githubCron = buildUtcCronFromBeijing(parsed.freq, e.target.value);
              actions.rerender();
            },
          }) : el('input', {
            id: 'cloud-cron',
            class: 'input mono',
            value: cron,
            required: true,
            placeholder: '30 0 * * 1',
            oninput: (e) => { state.githubCron = e.target.value; },
          }),
          el('button', { type: 'submit', class: `btn ${dirtyCron ? 'btn-primary' : 'btn-secondary'}`, disabled: !usable }, '保存周期'),
        ),
        el('p', { class: 'ops-hint', style: { margin: '6px 0 0' } },
          `当前生效：${formatCronBeijing(schedule[0])}${dirtyCron ? ` → 修改为：${formatCronBeijing(cron)}` : ''}`),
        );
      })() : el('p', { class: 'meta-muted' }, '这个工作流的周期请在 GitHub 编辑。'),
    ) : null,
  );
}

export function renderOpsView(root, ctx) {
  const { state, actions } = ctx;
  const ov = state.overview || {};
  const runs = Array.isArray(state.runs) ? [...state.runs] : [];
  runs.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  const schedEnabled = typeof ov.local_schedule === 'boolean'
    ? ov.local_schedule
    : Boolean(ov.local_schedule?.enabled);

  // Latest eval job if present
  const jobs = Array.isArray(state.jobs) ? [...state.jobs] : [];
  jobs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const latestEvalJob = jobs.find((j) => j.kind === 'eval');
  const latestRunOrGitJobs = jobs.filter((j) => ['run', 'eval', 'git_pull', 'git_sync', 'schedule', 'github_ci'].includes(j.kind)).slice(0, 5);

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title' }, '运行与同步'),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.github,
        onclick: () => { actions.loadOverview(true); actions.loadRuns(true); actions.loadGitHub(); },
      }, '刷新页面状态'),
    ),
  );

  const ahead = Number(ov.ahead || 0);
  const behind = Number(ov.behind || 0);
  let branchSyncSummary = '尚未关联远端分支';
  if (ov.ahead != null) {
    if (ahead > 0 && behind > 0) {
      branchSyncSummary = `本地多出 ${ahead} 个提交，远端多出 ${behind} 个提交（分支已分叉）`;
    } else if (behind > 0) {
      branchSyncSummary = `远端多出 ${behind} 个提交（通常包含云端日报或配置提交）`;
    } else if (ahead > 0) {
      branchSyncSummary = `本地多出 ${ahead} 个尚未推送的代码提交`;
    } else {
      branchSyncSummary = '本地分支与远端提交一致';
    }
  }

  const controlsGrid = el('div', { class: 'grid-3 ops-controls' },
    // Card 1: 本地仓库与连接（日常数据同步统一放在页面右上角，避免重复）
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          el('h2', { class: 'panel-title' }, '本地仓库与连接'),
        ),
      ),
      el('p', { class: 'ops-hint' },
        '日常「拉取云端日报」和「推送配置到云端」请使用页面右上角按钮（仅同步数据与配置，不动本地代码）。'),
      el('div', { class: 'ops-repo-box' },
        el('div', { class: 'ops-repo-meta' },
          el('span', { class: 'mono' }, `${ov.branch || '未连接'}${ov.sync_branch ? ` → ${ov.sync_branch}` : ''}`),
          el('span', { class: `badge ${ov.dirty ? 'badge-warn' : 'badge-ok'}` },
            ov.dirty ? '有未提交代码改动' : '工作区干净'),
        ),
        el('p', { class: 'ops-hint', style: { margin: '6px 0 10px' } }, branchSyncSummary),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          style: { width: '100%' },
          onclick: () => {
            if (ov.dirty && !window.confirm('当前工作区有未提交的代码改动，直接同步远端代码可能会因冲突失败（不会丢失本地改动）。确定继续？')) {
              return;
            }
            actions.gitPull(true);
          },
        }, '同步远端代码到本地'),
        el('p', { class: 'ops-hint', style: { margin: '6px 0 0' } },
          ov.dirty
            ? '仅在需要更新本地程序代码时使用；若要把本地代码发到 GitHub，请在终端提交并推送。'
            : '仅在需要更新本地程序代码时使用（执行 git fast-forward）；看日报无需点击。'),
      ),
      renderGitHubProxy(ctx),
    ),

    // Card 2: 本地运行与定时备选
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          el('h2', { class: 'panel-title' }, '本地运行'),
          el('p', { class: 'panel-desc' }, `本机定时兜底：${schedEnabled ? '已开启' : '未开启'}`),
        ),
      ),
      el('p', { class: 'ops-hint' }, '在当前电脑上直接执行抓取与打分（不依赖 GitHub 云端）。'),
      el('div', { class: 'field', style: { marginBottom: '10px' } },
        el('label', { class: 'field-label', for: 'ops-run-days' }, '抓取最近几天（选填）'),
        el('input', {
          id: 'ops-run-days',
          type: 'number',
          min: '1',
          class: 'input input-sm num',
          placeholder: '留空用默认，例如填 3 表示近 3 天',
          value: state.opsRunDays || '',
          oninput: (e) => { state.opsRunDays = e.target.value; },
        }),
      ),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('div', { style: { display: 'flex', gap: '8px' } },
          el('button', {
            type: 'button',
            class: 'btn btn-secondary',
            style: { flex: 1 },
            title: '只抓取和评分，不推送到飞书也不写入历史',
            onclick: () => handleTriggerRun(true, ctx),
          }, '试运行（不发飞书）'),
          el('button', {
            type: 'button',
            class: 'btn btn-primary',
            style: { flex: 1 },
            title: '在本地运行雷达并推送到飞书',
            onclick: () => {
              if (!window.confirm('立即运行雷达并推送到飞书？')) return;
              handleTriggerRun(false, ctx);
            },
          }, '正式运行'),
        ),
        el('button', {
          type: 'button',
          class: schedEnabled ? 'btn btn-danger' : 'btn btn-secondary',
          onclick: () => handleToggleSchedule(!schedEnabled, ctx),
        }, schedEnabled ? '关闭本机定时兜底' : '开启本机定时兜底'),
        el('p', { class: 'ops-hint', style: { margin: '2px 0 0' } },
          '定时兜底：若云端到点超过 90 分钟仍未成功推送，由本机自动补发一次（仅电脑开机时生效）。'),
      ),
    ),

    // Card 3: 配置自检
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          el('h2', { class: 'panel-title' }, '配置自检'),
        ),
      ),
      el('p', { class: 'ops-hint' },
        '用内置的 6 篇样例离线验证过滤与去重规则，改完「方向与配置」后点一次可防误杀或漏放（不联网、不耗费额度）。'),
      el('button', {
        type: 'button',
        class: 'btn btn-primary',
        style: { width: '100%', marginBottom: '10px' },
        onclick: () => handleTriggerEval(ctx),
      }, '运行规则自检'),
      latestEvalJob
        ? el('div', { style: { fontSize: '12.5px' } },
            el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' } },
              el('span', null, '最近一次：'),
              (() => {
                const st = jobStatusInfo(latestEvalJob.status);
                return el('span', { class: `badge ${st.cls}` }, st.label);
              })(),
              el('span', { class: 'meta-muted num' }, formatTime(latestEvalJob.created_at)),
            ),
            latestEvalJob.result ? el('p', { class: 'num' },
              `通过 ${latestEvalJob.result.passed} / ${latestEvalJob.result.total}`,
              latestEvalJob.result.failed ? '，失败 ' + latestEvalJob.result.failed + ' 项' : null,
            ) : null,
            latestEvalJob.result?.failed ? el('ul', null,
              latestEvalJob.result.cases.filter((item) => !item.passed).map((item) => el('li', null, item.title)),
            ) : null,
            latestEvalJob.error ? el('div', { style: { color: 'var(--err)', marginTop: '4px' } }, latestEvalJob.error) : null,
          )
        : el('p', { class: 'meta-muted' }, '尚无自检记录。'),
    ),
  );

  // Recent control jobs & logs
  const jobsPanel = latestRunOrGitJobs.length > 0 ? el('section', { class: 'panel', style: { marginTop: '16px' } },
    el('div', { class: 'panel-head' },
      el('h2', { class: 'panel-title' }, '最近任务'),
      el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => actions.navigate('downloads') }, '查看全部后台任务'),
    ),
    latestRunOrGitJobs.map((j) => {
      const st = jobStatusInfo(j.status);
      const active = isJobActive(j);
      const logText = Array.isArray(j.log) ? j.log.join('\n') : (j.log || '');
      const expanded = state.expandedJobLogs.has(j.id);
      return el('div', { class: 'job-row' },
        el('div', { class: 'job-head' },
          el('div', { class: 'job-title' },
            active ? el('span', { class: 'job-spinner' }) : null,
            el('strong', null, jobKindLabel(j.kind)),
            el('span', { class: `badge ${st.cls}` }, st.label),
            el('span', { class: 'meta-muted num' }, formatTime(j.created_at)),
          ),
          logText ? el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs',
            onclick: () => {
              if (expanded) state.expandedJobLogs.delete(j.id);
              else state.expandedJobLogs.add(j.id);
              actions.rerender();
            },
          }, expanded ? '收起日志' : '展开日志') : null,
        ),
        j.error ? el('div', { style: { color: 'var(--err)', marginTop: '6px', fontSize: '13px' } }, j.error) : null,
        expanded && logText ? el('pre', { class: 'job-log' }, logText) : null,
      );
    }),
  ) : null;

  // Run history table
  const runsPanel = el('section', { class: 'panel', style: { marginTop: '16px' } },
    el('div', { class: 'panel-head' },
      el('div', null,
        el('h2', { class: 'panel-title' }, '历史运行记录'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.runs,
        onclick: () => actions.loadRuns(true),
      }, '刷新记录'),
    ),
    state.errors.runs ? el('div', { class: 'banner banner-err' }, el('span', null, state.errors.runs)) : null,
    runs.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '暂无运行历史'),
          el('p', null, '点击上方「试运行」或从 GitHub 拉取最新数据。'),
        )
      : el('div', { class: 'table-wrap' },
          el('table', { class: 'data-table' },
            el('thead', null,
              el('tr', null,
                el('th', null, '运行时间'),
                el('th', null, '模式'),
                el('th', null, '候选'),
                el('th', null, '预筛'),
                el('th', null, '推送'),
                el('th', null, '评分器'),
                el('th', null, '各源召回摘要'),
              ),
            ),
            el('tbody', null,
              runs.slice(0, 30).map((r) => {
                const st = r.stats || {};
                const ps = st.per_source && typeof st.per_source === 'object'
                  ? Object.entries(st.per_source).map(([k, v]) => `${k}:${v}`).join(' · ')
                  : '—';
                return el('tr', null,
                  el('td', { class: 'num', style: { whiteSpace: 'nowrap' } }, formatTime(r.at)),
                  el('td', null, el('span', { class: 'badge' }, r.mode || '—')),
                  el('td', { class: 'num' }, String(st.candidates ?? '—')),
                  el('td', { class: 'num' }, String(st.prefiltered ?? '—')),
                  el('td', { class: 'num', style: { fontWeight: '600' } }, String(st.selected ?? '—')),
                  el('td', { class: 'mono' }, String(st.scorer || '—')),
                  el('td', { class: 'meta-muted num' }, ps),
                );
              }),
            ),
          ),
        ),
  );

  root.replaceChildren(header, renderCloudCI(ctx), controlsGrid, jobsPanel, runsPanel);
}

async function handleTriggerRun(dryRun, ctx) {
  const { state, actions } = ctx;
  try {
    const job = await api.postRun(dryRun, state.opsRunDays);
    actions.trackJobs([job]);
    actions.toast(dryRun ? '已启动本地试运行' : '已启动正式运行', 'ok');
  } catch (err) {
    actions.toast(`启动运行失败：${err.message}`, 'err');
  }
}

async function handleToggleSchedule(enabled, ctx) {
  const { actions } = ctx;
  try {
    const job = await api.postSchedule(enabled);
    actions.trackJobs([job]);
    actions.toast(enabled ? '已请求开启本机定时备选' : '已请求关闭本机定时备选', 'ok');
    await actions.loadOverview(true);
  } catch (err) {
    actions.toast(`更新本机定时状态失败：${err.message}`, 'err');
  }
}

async function handleTriggerEval(ctx) {
  const { actions } = ctx;
  try {
    const job = await api.postEval();
    actions.trackJobs([job]);
    actions.toast('已提交回归测试任务', 'ok');
  } catch (err) {
    actions.toast(`提交回归测试失败：${err.message}`, 'err');
  }
}
