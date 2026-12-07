import {
  api, el, icon, deepClone, formatTime, isJobActive, jobKindLabel, jobStatusInfo, safeUrl,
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
// Page 5: 研究方向与检索源（子方向、领域范围、期刊 RSS、召回统计）
// =========================================================================

function titleWithIcon(iconName, text, tag = 'h2', cls = 'panel-title') {
  return el(tag, { class: `${cls} title-with-icon` }, icon(iconName, tag === 'h1' ? 19 : 16, 'title-icon'), el('span', null, text));
}

function renderConfigValidationBanner(ctx) {
  const { state, actions } = ctx;
  if (!state.configValidation) return null;
  const v = state.configValidation;
  const errs = Array.isArray(v.errors) ? v.errors : (v.error ? [v.error] : []);
  const warns = Array.isArray(v.warnings) ? v.warnings : [];
  if (errs.length > 0) {
    return el('div', { class: 'banner banner-err' },
      el('div', null,
        el('strong', null, '配置校验未通过：'),
        el('div', { style: { marginTop: '4px' } }, errs.join('；')),
      ),
      el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { state.configValidation = null; actions.rerender(); } }, '关闭'),
    );
  }
  if (warns.length > 0) {
    return el('div', { class: 'banner banner-warn' },
      el('div', null,
        el('strong', null, `校验通过，但有 ${warns.length} 条提示：`),
        el('ul', { style: { margin: '4px 0 0 18px', padding: 0 } }, warns.map((w) => el('li', null, w))),
      ),
      el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { state.configValidation = null; actions.rerender(); } }, '关闭'),
    );
  }
  return el('div', { class: 'banner banner-ok' },
    el('span', null, '校验通过：未发现格式或逻辑问题。'),
    el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => { state.configValidation = null; actions.rerender(); } }, '关闭'),
  );
}

function renderConfigSaveActions(ctx) {
  const { state, actions } = ctx;
  return el('div', { class: 'view-actions' },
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
  );
}

export function renderConfigView(root, ctx) {
  const { state, actions } = ctx;

  if (state.errors.config && !state.configDraft) {
    root.replaceChildren(
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载配置失败：${state.errors.config}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadConfig(true) }, '重试'),
      ),
    );
    return;
  }

  if (!state.configDraft) {
    root.replaceChildren(
      el('div', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在加载研究方向与 config.yaml 配置…')),
    );
    return;
  }

  const draft = ensureConfigSlices(state.configDraft);
  const validConfigTabs = new Set(['topics', 'domain', 'sources', 'recall']);
  const subtab = validConfigTabs.has(state.configSubtab) ? state.configSubtab : 'topics';

  const markDirty = () => {
    state.configDirty = true;
    actions.updateNavBadges();
  };

  const header = el('div', { class: 'view-header' },
    el('div', null, titleWithIcon('compass', '研究方向与检索源', 'h1', 'view-title')),
    renderConfigSaveActions(ctx),
  );

  const subtabs = [
    ['topics', 'layers', `研究子方向 (${draft.topics.length})`],
    ['domain', 'filter', '领域范围'],
    ['sources', 'book', `期刊与 RSS (${Object.keys(draft.sources.journals.issns).length})`],
    ['recall', 'chart', '各源召回统计'],
  ];

  const subtabBar = el('div', { class: 'config-subtabs', role: 'tablist' },
    subtabs.map(([id, ico, label]) => el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': subtab === id ? 'true' : 'false',
      class: `subtab-btn${subtab === id ? ' is-active' : ''}`,
      onclick: () => {
        state.configSubtab = id;
        if (id === 'recall' && !state.runs) actions.loadRuns();
        actions.rerender();
      },
    }, icon(ico, 14, 'subtab-icon'), el('span', null, label))),
  );

  let body;
  if (subtab === 'topics') body = renderTopicsEditor(draft, markDirty, ctx);
  else if (subtab === 'domain') body = renderDomainEditor(draft, markDirty, ctx);
  else if (subtab === 'sources') body = renderSourcesEditor(draft, markDirty, ctx);
  else body = renderRecallStatsPanel(ctx);

  const validationBanner = renderConfigValidationBanner(ctx);
  root.replaceChildren(...[header, validationBanner, subtabBar, body].filter(Boolean));
}

// =========================================================================
// Page 5B: 系统设置（飞书与密钥、推送频率）
// =========================================================================

export function renderSettingsView(root, ctx) {
  const { state, actions } = ctx;
  const subtab = state.settingsSubtab === 'schedule' ? 'schedule' : 'secrets';

  const markDirty = () => {
    state.configDirty = true;
    actions.updateNavBadges();
  };

  const header = el('div', { class: 'view-header' },
    el('div', null, titleWithIcon('settings', '系统设置', 'h1', 'view-title')),
    subtab === 'secrets'
      ? el('div', { class: 'view-actions' },
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            disabled: state.loading.secrets || state.loading.secretsCloud,
            onclick: () => actions.loadSecrets(false, true),
          }, state.loading.secretsCloud ? '刷新云端状态中…' : '刷新密钥状态'),
        )
      : (state.configDraft ? renderConfigSaveActions(ctx) : null),
  );

  const subtabs = [
    ['secrets', 'key', '飞书与密钥'],
    ['schedule', 'clock', '推送频率'],
  ];

  const subtabBar = el('div', { class: 'config-subtabs', role: 'tablist' },
    subtabs.map(([id, ico, label]) => el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': subtab === id ? 'true' : 'false',
      class: `subtab-btn${subtab === id ? ' is-active' : ''}`,
      onclick: () => {
        state.settingsSubtab = id;
        if (id === 'secrets' && !state.secrets) actions.loadSecrets();
        if (id === 'schedule' && !state.configDraft) actions.loadConfig();
        actions.rerender();
      },
    }, icon(ico, 14, 'subtab-icon'), el('span', null, label))),
  );

  let body;
  if (subtab === 'secrets') {
    body = renderSecretsEditor(ctx);
  } else if (!state.configDraft) {
    body = el('section', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在加载推送周期配置…'));
  } else {
    body = renderScheduleEditor(ensureConfigSlices(state.configDraft), markDirty, ctx);
  }

  const validationBanner = subtab === 'schedule' ? renderConfigValidationBanner(ctx) : null;
  root.replaceChildren(...[header, validationBanner, subtabBar, body].filter(Boolean));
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

const FEISHU_DOC_URL = 'https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN';
const FEISHU_GUIDE_IMAGES = [
  {
    src: './feishu-guide-1.png',
    alt: '飞书群设置 → 群机器人 → 添加自定义机器人示意图',
    caption: '步骤 2：在飞书群设置中添加「自定义机器人」',
  },
  {
    src: './feishu-guide-2.png',
    alt: '复制 Webhook 地址并开启签名校验复制签名密钥示意图',
    caption: '步骤 3–4：复制 Webhook 地址，并开启「签名校验」复制签名密钥',
  },
];

function renderSecretsEditor(ctx) {
  const { state, actions } = ctx;
  if (state.loading.secrets && !state.secrets) {
    return el('section', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在读取本地密钥与环境状态…'));
  }
  if (state.errors.secrets && !state.secrets) {
    return el('div', { class: 'banner banner-err' },
      el('span', null, `读取密钥状态失败：${state.errors.secrets}`),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadSecrets() }, '重试'),
    );
  }

  const data = state.secrets || { values: {}, readiness: {} };
  const vals = data.values || {};
  const ready = data.readiness || {};
  const draft = state.secretsDraft || (state.secretsDraft = {});
  const ghSecrets = Array.isArray(data.github_secrets) ? new Set(data.github_secrets) : null;
  const syncingGh = state.jobs.some((j) => j.kind === 'github_secrets' && isJobActive(j));

  const saveGroup = async (keys, successMsg = '已保存到本机 .env（已自动加入 .gitignore，不会上传到 Git）') => {
    const payload = {};
    for (const k of keys) {
      if (draft[k] !== undefined) payload[k] = draft[k];
    }
    state.secretsSaving = true;
    actions.rerender();
    try {
      const updated = await api.saveSecrets(payload, []);
      state.secrets = { ...state.secrets, ...updated, github_secrets: data.github_secrets, github_repository: data.github_repository };
      for (const k of keys) {
        if (vals[k]?.secret) delete draft[k];
      }
      actions.toast(successMsg, 'ok');
    } catch (err) {
      actions.toast(`保存失败：${err.message}`, 'err');
    } finally {
      state.secretsSaving = false;
      actions.rerender();
    }
  };

  const clearKey = async (key, label) => {
    if (!window.confirm(`确定清除本地已保存的 ${label}（${key}）？`)) return;
    state.secretsSaving = true;
    actions.rerender();
    try {
      const updated = await api.saveSecrets({}, [key]);
      state.secrets = { ...state.secrets, ...updated, github_secrets: data.github_secrets, github_repository: data.github_repository };
      draft[key] = '';
      actions.toast(`已清除 ${key}`, 'ok');
    } catch (err) {
      actions.toast(`清除失败：${err.message}`, 'err');
    } finally {
      state.secretsSaving = false;
      actions.rerender();
    }
  };

  const renderField = ({ key, label, placeholder, hint, type, options }) => {
    const info = vals[key] || {};
    const isSecret = Boolean(info.secret);
    const inGh = ghSecrets ? ghSecrets.has(key) : null;
    const statusBadge = isSecret
      ? (info.configured
          ? el('span', { class: 'badge badge-ok' }, `本机已配置 ${info.preview || ''}`)
          : el('span', { class: 'badge' }, inGh ? '本机未填' : '未配置'))
      : null;
    const ghBadge = inGh === true
      ? el('span', { class: 'badge badge-accent', title: '已在 GitHub Actions Secrets 中配置（GitHub 安全策略不允许反读明文）' }, '云端已配置')
      : null;

    let control;
    if (options) {
      control = el('select', {
        id: `sec-${key}`,
        class: 'select',
        value: draft[key] ?? info.value ?? info.default ?? '',
        onchange: (e) => { draft[key] = e.target.value; },
      }, options.map(([v, txt]) => el('option', { value: v }, txt)));
    } else {
      control = el('input', {
        id: `sec-${key}`,
        type: type || (isSecret ? 'password' : 'text'),
        class: 'input mono',
        autocomplete: 'off',
        value: isSecret ? (draft[key] || '') : (draft[key] ?? info.value ?? ''),
        placeholder: isSecret && info.configured ? '已保存（如需更换请直接粘贴新值，留空保持不变）' : (placeholder || ''),
        oninput: (e) => { draft[key] = e.target.value; },
      });
    }

    return el('div', { class: 'field' },
      el('div', { class: 'secret-label-row' },
        el('label', { class: 'field-label', for: `sec-${key}`, style: { margin: 0 } }, label),
        el('div', { class: 'secret-badges' },
          statusBadge,
          ghBadge,
          isSecret && info.configured ? el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs',
            disabled: state.secretsSaving,
            onclick: () => clearKey(key, label),
          }, '清除') : null,
        ),
      ),
      control,
      hint ? el('span', { class: 'field-hint' }, hint) : null,
    );
  };

  const extLink = (href, text) => el('a', {
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    class: 'secret-ext-link',
  }, `${text} ↗`);

  const allKeys = Object.keys(vals);
  const readyBadge = (ok, yesText, noText, warn = false) => el('span', {
    class: `badge ${ok ? 'badge-ok' : (warn ? 'badge-warn' : '')}`,
  }, ok ? yesText : noText);

  const ghHasFeishu = Boolean(ghSecrets && ghSecrets.has('FEISHU_WEBHOOK'));
  const ghHasFeishuSecret = Boolean(ghSecrets && ghSecrets.has('FEISHU_SECRET'));
  const ghHasLlm = Boolean(ghSecrets && ghSecrets.has('LLM_API_KEY'));
  const checkingCloud = Boolean(state.loading.secretsCloud && !data.github_checked);

  const feishuStatusBadge = () => {
    if (ready.feishu_webhook && ghHasFeishu) return el('span', { class: 'badge badge-ok' }, '本机 + 云端均已配置');
    if (ready.feishu_webhook) {
      return el('span', { class: 'badge badge-ok' }, ready.feishu_secret ? '本机已配（含签名）' : '本机已配（建议加签名）');
    }
    if (ghHasFeishu) {
      return el('span', { class: 'badge badge-ok' }, ghHasFeishuSecret ? '云端已配置（含签名，本机未填）' : '云端已配置（本机未填）');
    }
    if (checkingCloud) return el('span', { class: 'badge' }, '正在检查云端状态…');
    return el('span', { class: 'badge badge-warn' }, '未配置（下方填写）');
  };

  const llmStatusBadge = () => {
    if (ready.llm_api_key && ghHasLlm) return el('span', { class: 'badge badge-ok' }, '本机 + 云端均已配置');
    if (ready.llm_api_key) return el('span', { class: 'badge badge-ok' }, '本机已配置');
    if (ghHasLlm) return el('span', { class: 'badge badge-ok' }, '云端已配置（本机未填）');
    if (checkingCloud) return el('span', { class: 'badge' }, '正在检查云端状态…');
    return el('span', { class: 'badge' }, '未配置（将用启发式打分）');
  };

  // 1. 环境与上手检查
  const readinessPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('shield', '环境与前置检查'),
        el('p', { class: 'panel-desc' },
          `当前系统：${ready.os || '未知'} · Python ${ready.python || '未知'} · 本机密钥仅存于 .env（已忽略，绝不提交到 Git）`),
      ),
    ),
    el('div', { class: 'readiness-grid' },
      el('div', { class: 'readiness-item' },
        el('strong', null, 'Python 运行环境'),
        readyBadge(ready.python_ok !== false, `Python ${ready.python || '3.12+'}`, '建议 Python 3.12+', true),
      ),
      el('div', { class: 'readiness-item' },
        el('strong', null, '飞书推送机器人'),
        feishuStatusBadge(),
      ),
      el('div', { class: 'readiness-item' },
        el('strong', null, 'LLM 精审与中文摘要'),
        llmStatusBadge(),
      ),
      el('div', { class: 'readiness-item' },
        el('strong', null, 'GitHub CLI (gh)'),
        checkingCloud
          ? el('span', { class: 'badge' }, '检查登录状态中…')
          : readyBadge(ready.gh_authed, '已登录（可同步云端）', ready.gh_installed ? '未登录（纯本地可忽略）' : '未安装（纯本地可忽略）'),
      ),
    ),
    el('p', { class: 'ops-hint', style: { margin: '10px 0 0' } },
      ghHasFeishu || ghHasLlm
        ? '说明：你的飞书与 LLM 密钥已在 GitHub Actions 云端配置好（GitHub 出于安全限制不允许反读明文，所以本机输入框留空）。如果平时只靠云端定时推送，无需在本机重复填写；仅当你需要在本机点击「本地运行」或「测试飞书」时才需要填入本机 .env。'
        : '支持三种用法：① 纯本地运行（填完下方飞书和 LLM 密钥即可直接在「运行与同步」本地推送或开启本机定时）；② 纯云端运行（Fork 后只需在 GitHub 网页配 Secrets 和 config.yaml）；③ 本地 + 云端协同（下方可一键同步密钥到 GitHub Actions）。'),
  );

  // 2. 飞书推送配置 + 图文教程
  const feishuPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('bell', '飞书自定义机器人（推送论文卡片）'),
        el('p', { class: 'panel-desc' }, '配置后即可在本地正式推送、开启本机定时，或一键同步到 GitHub 云端定时推送。'),
      ),
      extLink(FEISHU_DOC_URL, '飞书官方文档'),
    ),
    el('div', { class: 'grid-2' },
      renderField({
        key: 'FEISHU_WEBHOOK',
        label: 'Webhook 地址（FEISHU_WEBHOOK）',
        placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
        hint: '在飞书群自定义机器人页面复制的完整 Webhook 地址',
      }),
      renderField({
        key: 'FEISHU_SECRET',
        label: '签名校验密钥（FEISHU_SECRET，推荐）',
        placeholder: '开启「签名校验」后复制的密钥',
        hint: '在机器人「安全设置」勾选「签名校验」获取，防止 Webhook 被他人滥用',
      }),
    ),
    el('div', { class: 'view-actions', style: { marginTop: '10px' } },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: state.secretsSaving,
        onclick: () => saveGroup(['FEISHU_WEBHOOK', 'FEISHU_SECRET'], '已保存飞书配置到本机 .env'),
      }, state.secretsSaving ? '保存中…' : '保存飞书配置'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.feishuTesting,
        onclick: async () => {
          state.feishuTesting = true;
          actions.rerender();
          try {
            const res = await api.testFeishu(draft.FEISHU_WEBHOOK || '', draft.FEISHU_SECRET || '');
            actions.toast(res.signed ? '飞书测试消息已发送（签名校验通过）' : '飞书测试消息已发送（未启用签名校验）', 'ok');
          } catch (err) {
            actions.toast(err.message, 'err');
          } finally {
            state.feishuTesting = false;
            actions.rerender();
          }
        },
      }, state.feishuTesting ? '发送测试中…' : '发送测试消息到飞书'),
    ),
    el('details', { class: 'tutorial-box', open: !ready.feishu_webhook && !ghHasFeishu },
      el('summary', null, '图文教程：如何获取飞书 FEISHU_WEBHOOK 和 FEISHU_SECRET'),
      el('ol', { class: 'tutorial-steps' },
        el('li', null, '创建一个飞书群聊（也可以拉一个仅自己或课题组的群）。'),
        el('li', null, '进入群聊右上角「群设置」 → 「群机器人」 → 「添加机器人」 → 选择「自定义机器人」。'),
        el('li', null, '复制生成的 Webhook 地址，粘贴到上方的 ', el('code', null, 'FEISHU_WEBHOOK'), '。'),
        el('li', null, '在安全设置中开启「签名校验」，复制签名密钥粘贴到上方的 ', el('code', null, 'FEISHU_SECRET'), '，保存后点「发送测试消息到飞书」验证。'),
      ),
      el('p', { class: 'ops-hint', style: { margin: '6px 0 10px' } },
        '完整官方指南：', extLink(FEISHU_DOC_URL, '飞书开放平台 · 自定义机器人使用指南')),
      el('div', { class: 'tutorial-images' },
        FEISHU_GUIDE_IMAGES.map((img) => el('figure', { class: 'tutorial-fig' },
          el('a', { href: img.src, target: '_blank', rel: 'noopener noreferrer', title: '点击新标签查看原图' },
            el('img', { src: img.src, alt: img.alt, loading: 'lazy', referrerpolicy: 'no-referrer' }),
          ),
          el('figcaption', null, img.caption),
        )),
      ),
    ),
  );

  // 3. LLM 大模型配置（推荐 DeepSeek）
  const llmPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('sparkles', 'LLM 大模型（精审打分与中文摘要，推荐 DeepSeek）'),
        el('p', { class: 'panel-desc' }, '配置后可生成高质量中文 TL;DR 与推荐理由；不配置也能运行（自动退回启发式打分）。'),
      ),
      el('div', { class: 'view-actions' },
        extLink('https://platform.deepseek.com/api_keys', '申请 DeepSeek API Key'),
        extLink('https://api-docs.deepseek.com/', 'DeepSeek 文档'),
      ),
    ),
    el('div', { class: 'view-actions', style: { marginBottom: '10px' } },
      el('span', { class: 'meta-muted', style: { fontSize: '12.5px' } }, '快捷填入接口：'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          draft.LLM_BASE_URL = 'https://api.deepseek.com';
          draft.LLM_MODEL = 'deepseek-flash';
          actions.rerender();
        },
      }, 'DeepSeek（deepseek-flash，推荐）'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          draft.LLM_BASE_URL = 'https://api.deepseek.com';
          draft.LLM_MODEL = 'deepseek-chat';
          actions.rerender();
        },
      }, 'DeepSeek（deepseek-chat）'),
    ),
    el('div', { class: 'grid-3' },
      renderField({
        key: 'LLM_API_KEY',
        label: 'API Key（LLM_API_KEY）',
        placeholder: 'sk-...',
        hint: '支持 DeepSeek 或任意 OpenAI 兼容接口',
      }),
      renderField({
        key: 'LLM_BASE_URL',
        label: '接口地址（LLM_BASE_URL）',
        placeholder: 'https://api.deepseek.com',
        hint: '留空默认 https://api.deepseek.com',
      }),
      renderField({
        key: 'LLM_MODEL',
        label: '模型名称（LLM_MODEL）',
        placeholder: 'deepseek-flash',
        hint: '留空默认 deepseek-flash',
      }),
    ),
  );

  // 4. 嵌入模型 & 学术数据源 API（可选）
  const optionalPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('database', '嵌入模型与学术数据源 API（均可选）'),
        el('p', { class: 'panel-desc' }, '不填也能正常运行；填写后可提升语义预筛精度、提高限速配额与开放获取 PDF 命中率。'),
      ),
    ),
    el('div', { class: 'secret-links-bar' },
      el('span', { class: 'meta-muted' }, '常用免费/低价申请入口：'),
      extLink('https://cloud.siliconflow.cn/', '硅基流动（嵌入模型）'),
      extLink('https://www.semanticscholar.org/product/api#api-key-form', 'Semantic Scholar Key'),
      extLink('https://openalex.org/settings/api', 'OpenAlex API'),
      extLink('https://core.ac.uk/services/api', 'CORE API'),
    ),
    el('div', { class: 'grid-3' },
      renderField({
        key: 'EMBED_API_KEY',
        label: '嵌入模型 Key（EMBED_API_KEY）',
        placeholder: '可选，不填用本地 TF-IDF',
      }),
      renderField({
        key: 'EMBED_BASE_URL',
        label: '嵌入接口地址（EMBED_BASE_URL）',
        placeholder: 'https://api.siliconflow.cn/v1',
      }),
      renderField({
        key: 'EMBED_MODEL',
        label: '嵌入模型名（EMBED_MODEL）',
        placeholder: 'Qwen/Qwen3-Embedding-8B',
      }),
      renderField({
        key: 'S2_API_KEY',
        label: 'Semantic Scholar（S2_API_KEY）',
        placeholder: '推荐，避免匿名限速',
      }),
      renderField({
        key: 'OPENALEX_EMAIL',
        label: '礼貌池邮箱（OPENALEX_EMAIL）',
        type: 'email',
        placeholder: 'you@university.edu',
        hint: '同时用于 OpenAlex 和 Unpaywall',
      }),
      renderField({
        key: 'OPENALEX_API_KEY',
        label: 'OpenAlex Key（OPENALEX_API_KEY）',
        placeholder: '可选',
      }),
      renderField({
        key: 'UNPAYWALL_EMAIL',
        label: 'Unpaywall 邮箱（UNPAYWALL_EMAIL）',
        type: 'email',
        placeholder: '留空自动复用 OPENALEX_EMAIL',
      }),
      renderField({
        key: 'CORE_API_KEY',
        label: 'CORE v3 Key（CORE_API_KEY）',
        placeholder: '可选，开放获取仓库检索',
      }),
    ),
    el('details', { class: 'ops-proxy', style: { marginTop: '14px' } },
      el('summary', null, '高级可选：飞书自建应用（把 PDF 文件直接发进飞书会话）'),
      el('p', { class: 'ops-hint', style: { margin: '8px 0 10px' } },
        '自定义机器人只能发卡片链接；如需自动上传 PDF 文件到飞书群/私聊，请在 ',
        extLink('https://open.feishu.cn/app', '飞书开放平台'),
        ' 创建自建应用并开通 im:message / im:message:send_as_bot / im:resource 权限后填写以下 4 项。'),
      el('div', { class: 'grid-2' },
        renderField({ key: 'FEISHU_APP_ID', label: 'App ID（FEISHU_APP_ID）', placeholder: 'cli_...' }),
        renderField({ key: 'FEISHU_APP_SECRET', label: 'App Secret（FEISHU_APP_SECRET）', placeholder: '应用密钥' }),
        renderField({ key: 'FEISHU_RECEIVE_ID', label: '接收方 ID（FEISHU_RECEIVE_ID）', placeholder: '群 chat_id（oc_...）或用户 open_id' }),
        renderField({
          key: 'FEISHU_RECEIVE_ID_TYPE',
          label: '接收方类型（FEISHU_RECEIVE_ID_TYPE）',
          options: [['chat_id', '群聊（chat_id）'], ['open_id', '个人（open_id）']],
        }),
      ),
    ),
  );

  // 5. 统一保存 + 同步到 GitHub Secrets
  const actionPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'cloud-head' },
      el('div', null,
        titleWithIcon('cloud', '保存与云端同步'),
        el('p', { class: 'panel-desc' },
          data.github_repository
            ? `已连接 GitHub 仓库 ${data.github_repository}（云端已有 ${data.github_secrets ? data.github_secrets.length : 0} 项 Secrets）`
            : '先保存到本机 .env；如需 GitHub Actions 云端定时推送，可一键同步到 GitHub Secrets（纯本地模式无需同步）。'),
      ),
      el('div', { class: 'view-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          disabled: state.secretsSaving,
          onclick: () => saveGroup(allKeys),
        }, state.secretsSaving ? '保存中…' : '保存全部到本地 .env'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          disabled: syncingGh || !ready.gh_authed,
          title: ready.gh_authed ? '将本机已保存的非空密钥同步到 GitHub Actions Secrets' : '需要先安装并登录 GitHub CLI（gh auth login）；纯本地模式无需使用',
          onclick: async () => {
            if (!window.confirm('将本机 .env 中已填写的飞书与 API 密钥同步到 GitHub Actions Secrets？')) return;
            try {
              const job = await api.syncSecretsGitHub();
              actions.trackJobs([job]);
              actions.toast('已启动同步密钥到 GitHub Actions Secrets', 'ok');
            } catch (err) {
              actions.toast(`同步失败：${err.message}`, 'err');
            }
          },
        }, syncingGh ? '同步云端中…' : '一键同步到 GitHub 云端 Secrets'),
      ),
    ),
    !ready.gh_authed ? el('p', { class: 'ops-hint', style: { margin: '8px 0 0' } },
      '提示：未登录 GitHub CLI（gh）。如果你只在本地运行，点左侧「保存全部到本地 .env」即可使用；如需启用 GitHub 云端定时推送，可在终端运行 gh auth login 后点右侧一键同步，或手动在 GitHub 仓库 Settings → Secrets and variables → Actions 中添加。') : null,
  );

  return el('div', null, readinessPanel, feishuPanel, llmPanel, optionalPanel, actionPanel);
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
        el('h2', { id: 'cloud-title', class: 'panel-title title-with-icon' }, icon('cloud', 16, 'title-icon'), el('span', null, '云端推送')),
        el('span', { class: `badge ${enabled && !error ? 'badge-ok' : ''}` },
          error ? '状态未知' : ci ? labels[ci.state] || ci.state : '读取中…'),
      ),
      el('div', { class: 'view-actions' },
        url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'btn btn-ghost btn-sm' },
          'GitHub 运行记录') : null,
      ),
    ),
    error ? el('p', {
      class: /gh auth login|GitHub CLI/i.test(error) ? 'ops-hint' : 'cloud-error',
      style: /gh auth login|GitHub CLI/i.test(error) ? { margin: '8px 0 0' } : undefined,
      role: 'status',
    }, /gh auth login|GitHub CLI/i.test(error)
      ? '未启用云端控制（未登录 GitHub CLI）。如果你只在本地运行，完全不需要配置这项，直接使用下方「本地运行」和「本机定时推送」即可；如需从网页管理 GitHub Actions，请安装 gh 并执行 gh auth login。'
      : error) : null,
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
  const latestRunOrGitJobs = jobs.filter((j) => ['run', 'eval', 'git_pull', 'git_sync', 'schedule', 'github_ci', 'github_secrets'].includes(j.kind)).slice(0, 5);

  const header = el('div', { class: 'view-header' },
    el('div', null, titleWithIcon('play', '运行与同步', 'h1', 'view-title')),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => {
          state.settingsSubtab = 'secrets';
          actions.navigate('settings');
        },
      }, icon('key', 14, 'subtab-icon'), el('span', null, '飞书与密钥设置')),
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
          titleWithIcon('git', '本地仓库与连接'),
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
        el('label', { class: 'ops-toggle-row' },
          el('input', {
            type: 'checkbox',
            checked: ov.auto_pull !== false,
            onchange: async (e) => {
              try {
                await api.postSyncMode(e.target.checked);
                actions.toast(e.target.checked ? '已开启后台自动拉取 GitHub 日报' : '已切换为纯本地模式（不再后台拉取 GitHub）', 'ok');
                await actions.loadOverview(true);
              } catch (err) {
                actions.toast(`更新同步模式失败：${err.message}`, 'err');
              }
            },
          }),
          el('span', null, '后台自动拉取 GitHub 日报（纯本地使用可取消勾选）'),
        ),
      ),
      renderGitHubProxy(ctx),
    ),

    // Card 2: 本地运行与定时推送
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          titleWithIcon('play', '本地运行'),
          el('p', { class: 'panel-desc' }, `本机定时推送：${schedEnabled ? '已开启' : '未开启'}`),
        ),
      ),
      el('p', { class: 'ops-hint' }, '在当前电脑上直接执行抓取与打分（不依赖 GitHub 云端，可纯本地使用）。'),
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
        }, schedEnabled ? '关闭本机定时推送' : '开启本机定时推送'),
        el('p', { class: 'ops-hint', style: { margin: '2px 0 0' } },
          '纯本地模式下会按「推送频率」自动推送；若同时启用了云端定时，仅在云端超 90 分钟未完成时自动补发（避免重复）。'),
      ),
    ),

    // Card 3: 配置自检
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          titleWithIcon('shield', '配置自检'),
        ),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => openEvalCasesModal(ctx),
        }, '编辑自检样例'),
      ),
      el('p', { class: 'ops-hint' },
        state.evalCases && state.evalCases.cases.length === 0
          ? '当前未配置自检样例。若你在「方向与配置」开启了领域过滤，可点右上角添加自己领域的正/反例用于离线验证。'
          : `用 ${state.evalCases ? state.evalCases.cases.length : '内置'} 篇样例离线验证过滤与去重规则（不联网、不耗费额度）；其他研究领域可点右上角替换为自己的样例。`),
      el('button', {
        type: 'button',
        class: 'btn btn-primary',
        style: { width: '100%', marginBottom: '10px' },
        disabled: Boolean(state.evalCases && state.evalCases.cases.length === 0),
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

  root.replaceChildren(...[header, renderCloudCI(ctx), controlsGrid, jobsPanel, runsPanel].filter(Boolean));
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
    actions.toast(enabled ? '已开启本机定时推送' : '已关闭本机定时推送', 'ok');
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
    actions.toast('已提交规则自检任务', 'ok');
  } catch (err) {
    actions.toast(`提交规则自检失败：${err.message}`, 'err');
  }
}

async function openEvalCasesModal(ctx) {
  const { state, actions } = ctx;
  if (!state.evalCases) {
    await actions.loadEvalCases();
  }
  const cases = deepClone(state.evalCases?.cases || []);
  let text = JSON.stringify(cases, null, 2);
  const textarea = el('textarea', {
    class: 'textarea mono',
    rows: '14',
    style: { width: '100%' },
    value: text,
    oninput: (e) => { text = e.target.value; },
  });
  const body = el('div', null,
    el('p', { class: 'ops-hint', style: { marginBottom: '8px' } },
      '编辑 data/eval_set.json 中的离线自检样例（JSON 数组）。每条可含 id、title、abstract、in_domain（true/false）等字段；若你切换到了其他研究领域，可直接清空（填 []）或替换为自己领域的正/反例。'),
    textarea,
  );
  const saveBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    onclick: async () => {
      let parsed;
      try {
        parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error('顶层须为 JSON 数组');
      } catch (err) {
        actions.toast(`JSON 格式错误：${err.message}`, 'err');
        return;
      }
      try {
        state.evalCases = await api.saveEvalCases(parsed);
        actions.toast(`已保存 ${parsed.length} 条自检样例`, 'ok');
        actions.closeModal();
        actions.rerender();
      } catch (err) {
        actions.toast(`保存自检样例失败：${err.message}`, 'err');
      }
    },
  }, '保存样例');
  const clearBtn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    onclick: () => {
      text = '[]';
      textarea.value = '[]';
    },
  }, '清空全部');
  actions.openModal('编辑配置自检样例（data/eval_set.json）', body, [clearBtn, saveBtn]);
}
