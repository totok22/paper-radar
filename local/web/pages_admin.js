import {
  api, el, setChildren, icon, deepClone, formatTime, isJobActive, jobKindLabel, jobStatusInfo, safeUrl, parseGitRepoLink,
} from './api.js';

const topicUidMap = new WeakMap();
let nextTopicUid = 1;
function getTopicUid(topicObj) {
  if (!topicObj || typeof topicObj !== 'object') return 'topic-0';
  let uid = topicUidMap.get(topicObj);
  if (!uid) {
    uid = `tuid-${nextTopicUid++}`;
    topicUidMap.set(topicObj, uid);
  }
  return uid;
}

function setNumberValue(obj, key, rawVal, minVal = 0, maxVal = Infinity, isFloat = false) {
  const trimmed = String(rawVal ?? '').trim();
  if (!trimmed) return;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return;
  const clamped = Math.min(maxVal, Math.max(minVal, isFloat ? n : Math.round(n)));
  obj[key] = clamped;
}

const PRESET_JOURNALS = [
  { name: 'T-RO', label: 'IEEE T-RO', issn: '1552-3098' },
  { name: 'IJRR', label: 'IJRR', issn: '0278-3649' },
  { name: 'RA-L', label: 'IEEE RA-L', issn: '2377-3766' },
  { name: 'JFR', label: 'Journal of Field Robotics', issn: '1556-4959' },
  { name: 'T-FR', label: 'IEEE Trans. Field Robotics', issn: '2997-1101' },
  { name: 'T-ITS', label: 'IEEE T-ITS', issn: '1524-9050' },
  { name: 'T-IV', label: 'IEEE T-IV', issn: '2379-8858' },
  { name: 'TVT', label: 'IEEE TVT', issn: '0018-9545' },
  { name: 'TRC', label: 'Transportation Research Part C', issn: '0968-090X' },
  { name: 'COMMTR', label: 'COMMTR', issn: '2772-4247' },
  { name: 'Automatica', label: 'Automatica', issn: '0005-1098' },
  { name: 'TCST', label: 'IEEE T-CST', issn: '1063-6536' },
  { name: 'T-MECH', label: 'IEEE/ASME T-MECH', issn: '1083-4435' },
  { name: 'OJCSYS', label: 'IEEE OJCSYS', issn: '2694-085X' },
  { name: 'ARC', label: 'Annual Reviews in Control', issn: '1367-5788' },
  { name: '机械工程学报', label: '机械工程学报', issn: '0577-6686' },
  { name: '汽车工程', label: '汽车工程', issn: '1000-680X' },
  { name: '中国公路学报', label: '中国公路学报', issn: '1001-7372' },
  { name: '兵工学报', label: '兵工学报', issn: '1000-1093' },
  { name: '自动化学报', label: '自动化学报', issn: '0254-4156' },
  { name: '北京理工大学学报', label: '北京理工大学学报', issn: '1001-0645' },
];

const ISSN_RE = /^\d{4}-?\d{3}[\dXx]$/;

const DOWNLOAD_PROVIDER_OPTIONS = [
  ['open_access', '开放获取 (arXiv / Unpaywall / OpenAlex / CORE)'],
  ['direct_http', '校园网直连 HTTP'],
  ['nature_downloader', 'Nature Downloader (可选)'],
];

const WORKSPACE_MODES = [
  ['local', 'Local（纯本机）'],
  ['hybrid', 'Hybrid（本地 + 云端协同）'],
  ['cloud', 'Cloud（云端同步）'],
];

const MODE_LABELS = {
  local: 'Local',
  hybrid: 'Hybrid',
  cloud: 'Cloud',
};

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function ensureConfigSlices(cfg) {
  if (!cfg.domain || typeof cfg.domain !== 'object') cfg.domain = {};
  if (!Array.isArray(cfg.topics)) cfg.topics = [];
  if (!cfg.sources || typeof cfg.sources !== 'object') cfg.sources = {};
  for (const k of ['arxiv', 'openalex', 'semantic_scholar', 'deepseek_search', 'journals', 'rss']) {
    if (!cfg.sources[k] || typeof cfg.sources[k] !== 'object') cfg.sources[k] = {};
  }
  if (!cfg.sources.journals.issns || typeof cfg.sources.journals.issns !== 'object') cfg.sources.journals.issns = {};
  if (!cfg.sources.rss.feeds || typeof cfg.sources.rss.feeds !== 'object') cfg.sources.rss.feeds = {};
  if (!cfg.schedule || typeof cfg.schedule !== 'object') cfg.schedule = {};
  if (!cfg.ranking || typeof cfg.ranking !== 'object') cfg.ranking = {};
  if (!cfg.interests || typeof cfg.interests !== 'object') cfg.interests = {};
  if (!cfg.feishu || typeof cfg.feishu !== 'object') cfg.feishu = {};
  if (!cfg.weekly || typeof cfg.weekly !== 'object') cfg.weekly = {};
  cfg.weekly.enabled ??= (cfg.weekly.weekday ?? 0) >= 0;
  if (!cfg.zotero || typeof cfg.zotero !== 'object') cfg.zotero = {};
  if (!cfg.exclusions || typeof cfg.exclusions !== 'object') cfg.exclusions = {};
  if (!Array.isArray(cfg.exclusions.files)) cfg.exclusions.files = [];
  if (!Array.isArray(cfg.exclusions.dirs)) cfg.exclusions.dirs = [];
  if (!cfg.local_downloads || typeof cfg.local_downloads !== 'object') cfg.local_downloads = {};
  return cfg;
}

function linesToArray(str) {
  return String(str || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tokensToArray(str) {
  return String(str || '')
    .split(/[\r\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function titleWithIcon(iconName, text, tag = 'h2', cls = 'panel-title') {
  return el(tag, { class: `${cls} title-with-icon` }, icon(iconName, tag === 'h1' ? 19 : 16, 'title-icon'), el('span', null, text));
}

// =========================================================================
// Safe lazy loaders (compatible whether app.js provides them or not)
// =========================================================================

async function ensureSlice(ctx, stateKey, actionName, fetcher, force = false) {
  const { state, actions } = ctx;
  if (typeof actions[actionName] === 'function') {
    if (force || (!state[stateKey] && !state.loading[stateKey] && !state.errors[stateKey])) {
      return actions[actionName](force);
    }
    return undefined;
  }
  if (!force && (state[stateKey] || state.loading[stateKey] || state.errors[stateKey])) {
    return undefined;
  }
  state.loading[stateKey] = true;
  try {
    state[stateKey] = await fetcher();
    state.errors[stateKey] = null;
  } catch (err) {
    state.errors[stateKey] = err.message;
  } finally {
    state.loading[stateKey] = false;
    actions.rerender(true);
  }
  return undefined;
}

const ensureInterestsProfile = (ctx, force = false) =>
  ensureSlice(ctx, 'interestsProfile', 'loadInterestsProfile', () => api.getInterestsProfile(), force);

const ensureEvalCases = (ctx, force = false) =>
  ensureSlice(ctx, 'evalCases', 'loadEvalCases', () => api.getEvalCases(), force);

const ensureMaintenanceStats = (ctx, force = false) =>
  ensureSlice(ctx, 'maintenanceStats', 'loadMaintenanceStats', () => api.getMaintenanceStats(), force);

const ensureGitHubAccounts = (ctx, force = false) =>
  ensureSlice(ctx, 'githubAccounts', 'loadGitHubAccounts', () => api.getGitHubAccounts(), force);

const ensureWorkspaces = (ctx, force = false) =>
  ensureSlice(ctx, 'workspaces', 'loadWorkspaces', () => api.getWorkspaces(), force);

const ensurePreferences = (ctx, force = false) =>
  ensureSlice(ctx, 'preferences', 'loadPreferences', () => api.getPreferences(), force);

// =========================================================================
// Shared Config Validation & Save Helpers
// =========================================================================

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
  return null;
}

export function hasConfigChanges(state) {
  if (!state.configBase || !state.configDraft) return false;
  const base = ensureConfigSlices(deepClone(state.configBase));
  const stable = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value;
  return JSON.stringify(base, stable) !== JSON.stringify(state.configDraft, stable);
}

function markConfigChanged({ state, actions }) {
  state.configDirty = hasConfigChanges(state);
  state.configValidation = null;
  actions.updateNavBadges();
  document.querySelectorAll('[data-config-dirty]').forEach(node => {
    node.classList.toggle('hidden', !state.configDirty);
  });
}

function renderConfigSaveActions(ctx, saveLabel = '保存配置') {
  const { state, actions } = ctx;
  return el('div', { class: 'view-actions' },
    el('span', { class: 'badge badge-warn' + (state.configDirty ? '' : ' hidden'), 'data-config-dirty': true }, '未保存'),
    el('button', {
      type: 'button', 'data-config-dirty': true,
      class: 'btn btn-ghost btn-sm' + (state.configDirty ? '' : ' hidden'),
      disabled: state.configBusy,
      onclick: () => {
        state.configDraft = deepClone(state.configBase);
        state.configDirty = false;
        state.configValidation = null;
        actions.updateNavBadges();
        actions.rerender();
        actions.toast('已还原为上次加载的配置', 'ok');
      },
    }, '撤销更改'),
    el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      disabled: state.configBusy,
      onclick: () => handleValidateConfig(ctx),
    }, '校验配置'),
    el('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      disabled: state.configBusy,
      onclick: () => handleSaveConfig(ctx),
    }, state.configBusy ? '保存中…' : saveLabel),
  );
}

async function handleValidateConfig(ctx) {
  const { state, actions } = ctx;
  state.configBusy = true;
  actions.rerender();
  try {
    const res = await api.validateConfig(state.configDraft, state.configRevision);
    state.configValidation = res;
    if (res.warnings?.length) actions.toast('配置校验通过，有提示', 'warn');
    else actions.toast('配置校验通过');
  } catch (err) {
    state.configValidation = { errors: [err.message] };
    actions.toast(`配置校验失败：${err.message}`, 'err');
  } finally {
    state.configBusy = false;
    actions.rerender();
  }
}

export async function handleSaveConfig(ctx) {
  const { state, actions } = ctx;
  if (state.configBusy || !state.configDraft) return;
  const draft = state.configDraft;
  const revision = state.configRevision;
  state.configBusy = true;
  actions.rerender();
  try {
    const snapshot = deepClone(draft);
    const changes = { ...snapshot };
    delete changes.zotero;
    const res = await api.putConfig(changes, revision);
    if (state.configDraft !== draft) return;
    if (typeof res.config_pending === 'boolean' && state.overview) {
      state.overview.config_pending = res.config_pending;
    } else if (res.revision && res.revision !== revision) {
      // Older workers serve updated JS immediately but lack persistent sync flags.
      if (state.overview && Object.hasOwn(state.overview, 'config_pending')) state.overview.config_pending = true;
      else state.legacyConfigPending = true;
    }
    state.config = res.config || snapshot;
    state.configBase = deepClone(state.config);
    state.configRevision = res.revision ?? revision;
    state.configDirty = JSON.stringify(snapshot) !== JSON.stringify(draft);
    if (!state.configDirty) state.configDraft = deepClone(state.config);
    state.configValidation = res.warnings ? { warnings: res.warnings } : null;
    actions.updateNavBadges();
    actions.toast(state.configDirty ? '已保存先前的改动，仍有新改动未保存' : '配置已保存到本机', 'ok');
    if (state.interestsProfile) ensureInterestsProfile(ctx, true);
    if (state.downloadStats) ensureSlice(ctx, 'downloadStats', 'loadDownloadStats', () => api.getDownloadStats(), true);
  } catch (err) {
    if (state.configDraft === draft) actions.toast(`保存配置失败：${err.message}`, 'err');
  } finally {
    state.configBusy = false;
    actions.rerender();
  }
}

// =========================================================================
// Page 5: 研究方向与兴趣画像
// =========================================================================

export function renderConfigView(root, ctx) {
  const { state, actions } = ctx;

  if (state.errors.config && !state.configDraft) {
    setChildren(root,
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载配置失败：${state.errors.config}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadConfig(true) }, '重试'),
      ),
    );
    return;
  }

  if (!state.configDraft) {
    setChildren(root,
      el('div', { class: 'panel' }, el('p', { class: 'meta-muted', style: { margin: '0' } }, '正在加载研究方向配置…')),
    );
    return;
  }

  const draft = ensureConfigSlices(state.configDraft);
  const validConfigTabs = new Set(['profile', 'topics', 'domain', 'sources']);
  const subtab = validConfigTabs.has(state.configSubtab) ? state.configSubtab : 'profile';

  const markDirty = () => {
    markConfigChanged(ctx);
  };

  const subtabs = [
    ['profile', 'user', '兴趣画像总览'],
    ['topics', 'layers', `子方向编辑 (${draft.topics.length})`],
    ['domain', 'filter', '领域过滤与自检'],
    ['sources', 'book', '检索源与排序'],
  ];

  const toolbar = el('div', { class: 'view-toolbar' },
    el('div', { class: 'config-subtabs', role: 'tablist', 'aria-label': '研究方向子页面' },
      subtabs.map(([id, ico, label]) => el('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': subtab === id ? 'true' : 'false',
        class: `subtab-btn${subtab === id ? ' is-active' : ''}`,
        onclick: () => {
          state.configSubtab = id;
          if (id === 'profile') ensureInterestsProfile(ctx);
          if (id === 'domain') ensureEvalCases(ctx);
          actions.rerender();
        },
      }, icon(ico, 14, 'subtab-icon'), el('span', null, label))),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button', class: 'btn btn-secondary btn-sm', disabled: state.configBusy,
        onclick: async () => {
          try {
            const { config } = await api.getResearchPreset();
            if (state.configDraft !== draft || state.configBusy) return;
            if (!window.confirm(`将草稿中的子方向、领域过滤、检索源（含期刊订阅）和排序替换为课题组默认设置？\n\n包含 ${config.topics.length} 个子方向和 ${Object.keys(config.sources.journals.issns).length} 本期刊。已启用 DeepSeek 网页检索，配置密钥后可能产生费用。保存前可撤销。运行计划、密钥和历史记录保持不变。`)) return;
            for (const key of ['topics', 'domain', 'sources', 'ranking']) draft[key] = config[key];
            state.configValidation = null;
            state.configSubtab = 'topics';
            markDirty();
            actions.rerender();
            actions.toast('已载入课题组默认设置，确认后请保存配置', 'ok');
          } catch (err) {
            actions.toast(`无法载入课题组默认设置：${err.message}`, 'err');
          }
        },
      }, '载入课题组默认设置'),
      renderConfigSaveActions(ctx),
    ),
  );

  let body;
  if (subtab === 'profile') {
    body = renderProfileOverview(draft, markDirty, ctx);
  } else if (subtab === 'topics') {
    body = renderTopicsEditor(draft, markDirty, ctx);
  } else if (subtab === 'domain') {
    body = el('div', null,
      renderDomainEditor(draft, markDirty, ctx),
      renderEvalCard(ctx),
    );
  } else {
    body = renderSourcesAndRankingEditor(draft, markDirty, ctx);
  }

  const validationBanner = renderConfigValidationBanner(ctx);
  setChildren(root, toolbar, validationBanner, body);
}

function renderProfileOverview(draft, markDirty, ctx) {
  const { state, actions } = ctx;
  ensureInterestsProfile(ctx);
  if (!state.expandedProfileTopics) state.expandedProfileTopics = new Set();

  const ints = draft.interests;
  const profile = state.interestsProfile;
  const topics = Array.isArray(profile?.topics) ? profile.topics : [];

  const directions = Array.from(new Set(topics.map((t) => t.direction).filter(Boolean)));
  const pDir = state.profileDirFilter || '';
  const pq = (state.profileQueryFilter || '').trim().toLowerCase();
  const visibleTopics = topics.filter((t) => {
    if (pDir && t.direction !== pDir) return false;
    if (pq) {
      const hay = [t.name, t.id, t.direction, t.description, t.query].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(pq)) return false;
    }
    return true;
  });

  const filterRow = (topics.length > 4 || directions.length > 1) ? el('div', {
    style: {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      gap: '8px', flexWrap: 'wrap', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--border)',
    },
  },
    el('div', { class: 'paper-actions-group' },
      directions.length > 1 ? el('select', {
        class: 'select select-sm',
        style: { width: 'auto' },
        'aria-label': '按方向筛选兴趣画像',
        value: pDir,
        onchange: (e) => { state.profileDirFilter = e.target.value; actions.rerender(); },
      },
        el('option', { value: '' }, `全部方向 (${topics.length})`),
        ...directions.map((d) => el('option', { value: d, selected: pDir === d }, d)),
      ) : null,
      topics.length > 4 ? el('input', {
        type: 'search',
        class: 'input input-sm',
        style: { width: '210px' },
        placeholder: '筛选子方向名称或关键词…',
        value: state.profileQueryFilter || '',
        oninput: (e) => {
          if (e.isComposing) return;
          state.profileQueryFilter = e.target.value;
          actions.rerender();
        },
        oncompositionend: (e) => {
          state.profileQueryFilter = e.target.value;
          actions.rerender();
        },
      }) : null,
    ),
    el('span', { class: 'meta-muted num' },
      (pDir || pq) ? `匹配 ${visibleTopics.length} / ${topics.length} 个子方向` : `共 ${topics.length} 个子方向`),
  ) : null;

  const sourceTogglePanel = el('section', { class: 'panel', style: { padding: '11px 15px' } },
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
      el('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px 18px' } },
        el('span', { class: 'field-label' }, '兴趣信号来源'),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' } },
          el('input', {
            type: 'checkbox',
            checked: ints.use_manual_seeds !== false,
            onchange: (e) => { ints.use_manual_seeds = e.target.checked; markDirty(); },
          }),
          el('span', null, '手动正负种子'),
        ),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' } },
          el('input', {
            type: 'checkbox',
            checked: ints.use_zotero !== false,
            onchange: (e) => { ints.use_zotero = e.target.checked; markDirty(); },
          }),
          el('span', null, 'Zotero 集合种子'),
        ),
        el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' } },
          el('input', {
            type: 'checkbox',
            checked: ints.use_feedback !== false,
            onchange: (e) => { ints.use_feedback = e.target.checked; markDirty(); },
          }),
          el('span', null, '收件箱点赞 / 踩反馈'),
        ),
      ),
      el('div', { class: 'view-actions' },
        profile?.zotero_web_configured
          ? el('span', { class: 'badge badge-ok' }, 'Zotero Web API 已配')
          : null,
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          onclick: () => actions.navigate('zotero'),
        }, 'Zotero 映射'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          disabled: state.loading.interestsProfile,
          onclick: () => ensureInterestsProfile(ctx, true),
        }, state.loading.interestsProfile ? '刷新中…' : '刷新画像'),
      ),
    ),
    filterRow,
  );

  let cardsBody;
  if (state.errors.interestsProfile && !profile) {
    cardsBody = el('div', { class: 'banner banner-err', style: { marginTop: '12px' } },
      el('span', null, `加载兴趣画像失败：${state.errors.interestsProfile}`),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ensureInterestsProfile(ctx, true) }, '重试'),
    );
  } else if (state.loading.interestsProfile && !profile) {
    cardsBody = el('section', { class: 'panel', style: { marginTop: '12px' } }, el('p', { class: 'meta-muted', style: { margin: '0' } }, '正在汇总各子方向兴趣画像…'));
  } else if (topics.length === 0) {
    cardsBody = el('section', { class: 'panel', style: { marginTop: '12px' } },
      el('div', { class: 'empty-state' },
        el('h3', null, '暂无子方向画像'),
        el('p', null, '可在「子方向编辑」中添加研究子方向。'),
      ),
    );
  } else if (visibleTopics.length === 0) {
    cardsBody = el('section', { class: 'panel', style: { marginTop: '12px' } },
      el('div', { class: 'empty-state' },
        el('h3', null, '没有匹配的子方向'),
        el('p', null, '尝试清空筛选条件或更换关键词。'),
      ),
    );
  } else {
    cardsBody = el('div', { class: 'profile-grid', style: { marginTop: '12px' } },
      visibleTopics.map((t) => renderProfileCard(t, draft, ctx)),
    );
  }

  return el('div', null, sourceTogglePanel, cardsBody);
}

function renderProfileCard(t, draft, ctx) {
  const { state, actions } = ctx;
  const isOpen = state.expandedProfileTopics.has(t.id);
  const manualPos = Array.isArray(t.manual_positive) ? t.manual_positive : [];
  const manualNeg = Array.isArray(t.manual_negative) ? t.manual_negative : [];
  const zPos = Array.isArray(t.zotero_positive_ids) ? t.zotero_positive_ids : [];
  const zNeg = Array.isArray(t.zotero_negative_ids) ? t.zotero_negative_ids : [];
  const fbPos = Array.isArray(t.feedback_positive) ? t.feedback_positive : [];
  const fbNeg = Array.isArray(t.feedback_negative) ? t.feedback_negative : [];

  const queries = [t.query, ...(Array.isArray(t.extra_queries) ? t.extra_queries : [])].filter(Boolean);
  const negCount = manualNeg.length + zNeg.length;
  const feedbacks = [...fbPos, ...fbNeg];
  const listSet = state.expandedProfileLists instanceof Set
    ? state.expandedProfileLists
    : (state.expandedProfileLists = new Set());
  const fbLimits = state.profileFeedbackLimits && typeof state.profileFeedbackLimits === 'object'
    ? state.profileFeedbackLimits
    : (state.profileFeedbackLimits = {});

  const QUERY_PREVIEW_LIMIT = 6;
  const hasMoreQueries = queries.length > QUERY_PREVIEW_LIMIT;
  const queriesExpanded = hasMoreQueries && listSet.has(`${t.id}:queries`);
  const visibleQueries = queriesExpanded ? queries : queries.slice(0, QUERY_PREVIEW_LIMIT);

  const MANUAL_PREVIEW_LIMIT = 8;
  const hasMoreManualPos = manualPos.length > MANUAL_PREVIEW_LIMIT;
  const manualPosExpanded = hasMoreManualPos && listSet.has(`${t.id}:mpos`);
  const visibleManualPos = manualPosExpanded ? manualPos : manualPos.slice(0, MANUAL_PREVIEW_LIMIT);

  const hasMoreManualNeg = manualNeg.length > MANUAL_PREVIEW_LIMIT;
  const manualNegExpanded = hasMoreManualNeg && listSet.has(`${t.id}:mneg`);
  const visibleManualNeg = manualNegExpanded ? manualNeg : manualNeg.slice(0, MANUAL_PREVIEW_LIMIT);

  const FB_PREVIEW_LIMIT = 8;
  const FB_STEP = 24;
  const fbLimit = Math.max(FB_PREVIEW_LIMIT, Number(fbLimits[t.id]) || FB_PREVIEW_LIMIT);
  const shownFeedbacks = feedbacks.slice(0, fbLimit);
  const hasMoreFeedbacks = feedbacks.length > fbLimit;

  return el('section', { class: 'profile-card' },
    el('div', { class: 'job-head', style: { gap: '6px' } },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap', minWidth: '0' } },
        el('span', { class: 'badge badge-accent' }, t.direction || '未分类'),
        el('strong', { style: { fontSize: '14.5px', lineHeight: '1.35', overflowWrap: 'anywhere' } }, t.name || t.id),
      ),
      el('span', { class: 'mono meta-muted', style: { fontSize: '11.5px', flexShrink: '0' } }, t.id),
    ),

    t.description
      ? el('p', { class: 'meta-muted', style: { margin: '0', lineHeight: '1.52', overflowWrap: 'anywhere' } }, t.description)
      : el('p', { class: 'meta-muted', style: { margin: '0', fontStyle: 'italic' } }, '未填写语义描述'),

    queries.length > 0 ? el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px', minWidth: '0', alignItems: 'center' } },
      visibleQueries.map((q) => el('code', { class: 'query-tag' }, q)),
      hasMoreQueries ? el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        style: { padding: '0 6px' },
        onclick: () => {
          const k = `${t.id}:queries`;
          if (listSet.has(k)) listSet.delete(k);
          else listSet.add(k);
          actions.rerender();
        },
      }, queriesExpanded ? '收起检索词 ▴' : `+${queries.length - QUERY_PREVIEW_LIMIT} 条检索词 ▾`) : null,
    ) : null,

    // Clean borderless 4-column metric bar (no nested card boxes, no orphan character wrap)
    el('div', { class: 'profile-metrics' },
      el('div', { class: 'profile-metric' },
        el('span', { class: 'profile-metric-label' }, '正种子'),
        el('span', { class: 'profile-metric-val' }, String(manualPos.length)),
      ),
      el('div', { class: 'profile-metric' },
        el('span', { class: 'profile-metric-label' }, 'Zotero'),
        el('span', { class: 'profile-metric-val' }, String(zPos.length)),
      ),
      el('div', { class: 'profile-metric' },
        el('span', { class: 'profile-metric-label' }, '负样本'),
        el('span', { class: 'profile-metric-val' }, String(negCount)),
      ),
      el('div', { class: 'profile-metric' },
        el('span', { class: 'profile-metric-label' }, '反馈'),
        el('span', { class: 'profile-metric-val' }, `+${fbPos.length} / -${fbNeg.length}`),
      ),
    ),

    el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          if (isOpen) state.expandedProfileTopics.delete(t.id);
          else state.expandedProfileTopics.add(t.id);
          actions.rerender();
        },
      }, isOpen ? '收起明细 ▴' : '种子与反馈明细 ▾'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          state.configSubtab = 'topics';
          const matchObj = (draft?.topics || []).find((item) => item.id === t.id);
          if (matchObj) state.expandedTopicKeys.add(getTopicUid(matchObj));
          actions.rerender();
        },
      }, '编辑'),
    ),

    isOpen ? el('div', { style: { paddingTop: '8px', borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12px' } },
      manualPos.length > 0 ? el('div', null,
        el('div', { class: 'field-label', style: { marginBottom: '3px', fontSize: '11.5px' } }, `手动正种子 (${manualPos.length})`),
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          visibleManualPos.map((s) => {
            const label = s && typeof s === 'object' ? [s.id, s.title].filter(Boolean).join(' · ') : String(s);
            return el('div', { class: 'mono meta-muted', style: { overflowWrap: 'anywhere' } }, label);
          }),
        ),
        hasMoreManualPos ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          style: { marginTop: '3px', padding: '0 6px' },
          'aria-expanded': String(manualPosExpanded),
          onclick: () => {
            const k = `${t.id}:mpos`;
            if (listSet.has(k)) listSet.delete(k);
            else listSet.add(k);
            actions.rerender();
          },
        }, manualPosExpanded ? '收起正种子 ▴' : `展开全部 ${manualPos.length} 条 ▾`) : null,
      ) : null,

      (zPos.length > 0 || zNeg.length > 0) ? el('div', null,
        el('div', { class: 'field-label', style: { marginBottom: '3px', fontSize: '11.5px' } }, `Zotero 种子 (+${zPos.length} / -${zNeg.length})`),
        ...[
          ['pos', '正', zPos],
          ['neg', '负', zNeg],
        ].map(([kind, label, items]) => {
          if (!items.length) return null;
          const seedSet = state.expandedZoteroSeeds instanceof Set
            ? state.expandedZoteroSeeds
            : (state.expandedZoteroSeeds = new Set());
          const seedKey = `${t.id}:${kind}`;
          const hasMore = items.length > 12;
          const expanded = hasMore && seedSet.has(seedKey);
          const shown = expanded ? items : items.slice(0, 12);
          const btnId = `zotero-seeds-toggle-${String(t.id).replace(/[^a-zA-Z0-9_-]/g, '_')}-${kind}`;
          return el('div', { style: { marginTop: kind === 'neg' && zPos.length > 0 ? '4px' : '0' } },
            el('div', { class: 'mono meta-muted', style: { overflowWrap: 'anywhere' } },
              `${label}：${shown.join(', ')}${!expanded && hasMore ? ' …' : ''}`),
            hasMore ? el('button', {
              type: 'button',
              id: btnId,
              class: 'btn btn-ghost btn-xs',
              style: { marginTop: '3px', padding: '0 6px' },
              'aria-expanded': String(expanded),
              onclick: () => {
                if (seedSet.has(seedKey)) seedSet.delete(seedKey);
                else seedSet.add(seedKey);
                actions.rerender();
              },
            }, expanded ? '收起种子 ▴' : `展开全部 ${items.length} 条 ▾`) : null,
          );
        }),
      ) : null,

      manualNeg.length > 0 ? el('div', null,
        el('div', { class: 'field-label', style: { marginBottom: '3px', fontSize: '11.5px' } }, `手动负样本 (${manualNeg.length})`),
        el('div', { class: 'meta-muted', style: { overflowWrap: 'anywhere' } },
          `${visibleManualNeg.map((s) => (s && typeof s === 'object' ? [s.id, s.title].filter(Boolean).join(' · ') : String(s))).join('；')}${!manualNegExpanded && hasMoreManualNeg ? ' …' : ''}`,
        ),
        hasMoreManualNeg ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          style: { marginTop: '3px', padding: '0 6px' },
          'aria-expanded': String(manualNegExpanded),
          onclick: () => {
            const k = `${t.id}:mneg`;
            if (listSet.has(k)) listSet.delete(k);
            else listSet.add(k);
            actions.rerender();
          },
        }, manualNegExpanded ? '收起负样本 ▴' : `展开全部 ${manualNeg.length} 条 ▾`) : null,
      ) : null,

      el('div', null,
        el('div', { class: 'field-label', style: { marginBottom: '3px', fontSize: '11.5px' } }, `反馈记录 (${feedbacks.length})`),
        feedbacks.length === 0
          ? el('p', { class: 'meta-muted', style: { margin: '0' } }, '暂无收件箱反馈。')
          : el('div', null,
              el('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
                shownFeedbacks.map((fb) => {
                  const isPos = Number(fb.label) > 0;
                  const fbDate = fb.created_at || fb.at ? String(fb.created_at || fb.at).slice(0, 10) : '';
                  return el('div', {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      padding: '5px 8px',
                      background: 'var(--surface-subtle)',
                      borderRadius: 'var(--radius-sm)',
                    },
                  },
                    el('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', minWidth: '0' } },
                      el('span', { class: `badge ${isPos ? 'badge-ok' : 'badge-err'}` }, isPos ? '+' : '-'),
                      fb.reason ? el('span', { class: 'badge' }, fb.reason) : null,
                      fb.scope === 'personal' ? el('span', { class: 'badge' }, '仅本机') : null,
                      fb.actor ? el('span', { class: 'meta-muted' }, fb.actor) : null,
                      fbDate ? el('span', { class: 'meta-muted num' }, fbDate) : null,
                      el('span', { style: { overflowWrap: 'anywhere' } }, fb.title || fb.s2_ref || fb.key),
                    ),
                    el('button', {
                      type: 'button',
                      class: 'btn btn-ghost btn-xs',
                      onclick: async () => {
                        try {
                          await api.deleteFeedback(fb.key);
                          actions.toast('已撤销该条反馈', 'ok');
                          await ensureInterestsProfile(ctx, true);
                          actions.loadPapers?.(true, true);
                        } catch (err) {
                          actions.toast(`撤销失败：${err.message}`, 'err');
                        }
                      },
                    }, '撤销'),
                  );
                }),
              ),
              (hasMoreFeedbacks || fbLimit > FB_PREVIEW_LIMIT) ? el('div', { class: 'citation-toggle-row' },
                el('span', { class: 'meta-muted num' }, `已显示 ${shownFeedbacks.length} / ${feedbacks.length} 条`),
                el('div', { class: 'paper-actions-group' },
                  hasMoreFeedbacks ? el('button', {
                    type: 'button',
                    class: 'btn btn-ghost btn-xs',
                    onclick: () => {
                      fbLimits[t.id] = feedbacks.length <= FB_PREVIEW_LIMIT + FB_STEP ? feedbacks.length : fbLimit + FB_STEP;
                      actions.rerender();
                    },
                  }, feedbacks.length <= FB_PREVIEW_LIMIT + FB_STEP
                    ? `展开其余 ${feedbacks.length - shownFeedbacks.length} 条 ▾`
                    : `继续加载（还有 ${feedbacks.length - shownFeedbacks.length} 条）`) : null,
                  hasMoreFeedbacks && feedbacks.length - shownFeedbacks.length > FB_STEP && feedbacks.length <= 200 ? el('button', {
                    type: 'button',
                    class: 'btn btn-ghost btn-xs',
                    onclick: () => { fbLimits[t.id] = feedbacks.length; actions.rerender(); },
                  }, '全部展开') : null,
                  fbLimit > FB_PREVIEW_LIMIT ? el('button', {
                    type: 'button',
                    class: 'btn btn-ghost btn-xs',
                    onclick: () => { fbLimits[t.id] = FB_PREVIEW_LIMIT; actions.rerender(); },
                  }, '收起 ▴') : null,
                ),
              ) : null,
            ),
      ),
    ) : null,
  );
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
        el('h2', { class: 'panel-title' }, '子方向列表'),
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
          const newTopic = {
            id: newId,
            direction: filterDir || directions[0] || '新研究方向',
            name: '新建子方向',
            query: '',
            description: '',
            positive: [],
            negative: [],
          };
          topics.push(newTopic);
          state.expandedTopicKeys.add(getTopicUid(newTopic));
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
          const expandKey = getTopicUid(t);
          const isOpen = state.expandedTopicKeys.has(expandKey) || state.expandedTopicKeys.has(t.id);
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
                        return el('div', { class: 'seed-kv-row' },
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

function renderEvalCard(ctx) {
  const { state } = ctx;
  ensureEvalCases(ctx);

  const jobs = Array.isArray(state.jobs) ? [...state.jobs] : [];
  jobs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const latestEvalJob = jobs.find((j) => j.kind === 'eval');
  const caseCount = state.evalCases?.cases?.length;

  return el('section', { class: 'panel', style: { marginTop: '16px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('shield', '规则自检 (eval_set.json)'),
        el('p', { class: 'panel-desc' },
          caseCount === 0
            ? '可使用课题组样例离线检查领域过滤、方向门和去重规则。'
            : `使用 ${caseCount ?? '内置'} 条样例离线验证领域过滤、方向门与去重规则（不联网、不耗费 LLM 额度）。`),
      ),
      el('div', { class: 'view-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => openEvalCasesModal(ctx),
        }, '编辑样例'),
        caseCount === 0 ? el('button', {
          type: 'button', class: 'btn btn-secondary btn-sm',
          onclick: async () => {
            const previous = state.evalCases;
            try {
              const { cases } = await api.getResearchPreset();
              if (state.evalCases !== previous) return;
              const result = await api.saveEvalCases(cases);
              if (state.evalCases !== previous) return;
              state.evalCases = result;
              ctx.actions.rerender();
            } catch (err) {
              ctx.actions.toast(`载入样例失败：${err.message}`, 'err');
            }
          },
        }, '载入课题组样例') : null,
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          disabled: Boolean(state.evalCases && state.evalCases.cases.length === 0) || Boolean(latestEvalJob && isJobActive(latestEvalJob)),
          onclick: () => handleTriggerEval(ctx),
        }, (latestEvalJob && isJobActive(latestEvalJob)) ? '自检运行中…' : '运行规则自检'),
      ),
    ),
    latestEvalJob
      ? el('div', { style: { fontSize: '13px' } },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            el('span', null, '最近一次：'),
            (() => {
              const st = jobStatusInfo(latestEvalJob.status);
              return el('span', { class: `badge ${st.cls}` }, st.label);
            })(),
            latestEvalJob.result ? el('span', { class: 'num', style: { fontWeight: '600' } },
              `通过 ${latestEvalJob.result.passed} / ${latestEvalJob.result.total}`,
              latestEvalJob.result.failed ? `（失败 ${latestEvalJob.result.failed} 项）` : '',
            ) : null,
            el('span', { class: 'meta-muted num' }, formatTime(latestEvalJob.created_at)),
          ),
          (() => {
            const failedCases = latestEvalJob.result?.failed
              ? (latestEvalJob.result.cases || []).filter((item) => !item.passed)
              : [];
            if (!failedCases.length) return null;
            const EVAL_FAILED_LIMIT = 8;
            const hasMoreFailed = failedCases.length > EVAL_FAILED_LIMIT;
            const expandedFailed = hasMoreFailed && Boolean(state.evalFailedExpanded);
            const shownFailed = expandedFailed ? failedCases : failedCases.slice(0, EVAL_FAILED_LIMIT);
            return el('div', null,
              el('ul', { style: { margin: '6px 0 0 18px', padding: 0, color: 'var(--err)' } },
                shownFailed.map((item) => el('li', null, `${item.id || ''}: ${item.title}`)),
              ),
              hasMoreFailed ? el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-xs',
                style: { marginTop: '4px' },
                onclick: () => {
                  state.evalFailedExpanded = !state.evalFailedExpanded;
                  actions.rerender();
                },
              }, expandedFailed
                ? `收起失败项（保留前 ${EVAL_FAILED_LIMIT} 项） ▴`
                : `展开全部 ${failedCases.length} 项失败用例 ▾`) : null,
            );
          })(),
          latestEvalJob.error ? el('div', { style: { color: 'var(--err)', marginTop: '4px' } }, latestEvalJob.error) : null,
        )
      : el('p', { class: 'meta-muted', style: { margin: '0' } }, '尚无自检记录。'),
  );
}

function setOptionalInt(obj, key, rawVal, minVal = 1) {
  const trimmed = String(rawVal ?? '').trim();
  if (!trimmed) {
    delete obj[key];
    return;
  }
  const n = Number(trimmed);
  if (Number.isFinite(n) && n >= minVal) {
    obj[key] = Math.round(n);
  }
}

function renderReviewWritingSettings(draft, markDirty) {
  const writing = draft.llm || {};
  const set = (key, value) => {
    (draft.llm ??= {})[key] = value;
    markDirty();
  };
  const focusField = (key, label, example) => el('div', { class: 'field' },
    el('label', { class: 'field-label', for: `review-writing-${key}` }, label),
    el('textarea', {
      id: `review-writing-${key}`,
      class: 'textarea',
      rows: '2',
      maxlength: '240',
      placeholder: example,
      value: writing[key] || '',
      oninput: (e) => set(key, e.target.value),
    }),
  );

  return el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', null,
        el('h2', { class: 'panel-title' }, '摘要与评价'),
        el('p', { class: 'panel-desc' }, '用于本工作空间后续的大模型精审。关注点和偏好可留空。'),
      ),
    ),
    el('div', { class: 'grid-3 panel-form-grid' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'review-writing-length' }, '摘要长度'),
        el('select', {
          id: 'review-writing-length',
          class: 'select',
          value: writing.summary_length || 'standard',
          onchange: (e) => set('summary_length', e.target.value),
        },
          el('option', { value: 'brief' }, '简洁 · 90～150 字'),
          el('option', { value: 'standard' }, '标准 · 160～240 字'),
          el('option', { value: 'detailed' }, '详细 · 240～360 字'),
        ),
      ),
      focusField('summary_focus', '摘要关注点', '例如优先交代数据集、对比基线和量化结果'),
      focusField('evaluation_focus', '评价偏好', '例如关注真实场景验证和方法的适用范围'),
    ),
  );
}

function renderSourcesAndRankingEditor(draft, markDirty, ctx) {
  const { state, actions } = ctx;
  const arxiv = draft.sources.arxiv;
  const openalex = draft.sources.openalex;
  const s2 = draft.sources.semantic_scholar;
  const ds = draft.sources.deepseek_search;
  const journals = draft.sources.journals;
  const issns = journals.issns;
  const rss = draft.sources.rss;
  const feeds = rss.feeds;
  const ranking = draft.ranking;

  const normalizeIssn = (value) => String(value ?? '').trim().replace('-', '').toUpperCase();
  const validIssn = (value) => ISSN_RE.test(value) && [...normalizeIssn(value)].reduce(
    (sum, digit, i) => sum + (digit === 'X' ? 10 : Number(digit)) * (8 - i), 0,
  ) % 11 === 0;
  const hasIssn = (code) => Object.values(issns).some(value => normalizeIssn(value) === code);
  const missingPresets = PRESET_JOURNALS.filter((p) => !hasIssn(normalizeIssn(p.issn)));

  const journalSetting = (title, hint, control) => el('label', { class: 'journal-setting' },
    el('span', null, el('span', { class: 'field-label' }, title), el('span', { class: 'panel-desc' }, hint)),
    control,
  );
  const journalNumber = (key, title, hint, unit, min, fallback) => journalSetting(title, hint,
    el('span', { class: 'journal-number' },
      el('input', {
        type: 'number', class: 'input input-sm num', min, 'aria-label': title + '（' + unit + '）',
        value: String(Math.max(min, journals[key] || fallback)),
        oninput: (e) => { setNumberValue(journals, key, e.target.value, min); markDirty(); },
        onblur: (e) => { e.target.value = String(Math.max(min, journals[key] || fallback)); },
      }), unit,
    ),
  );
  const journalOption = (title, hint, checked, change) => journalSetting(title, hint,
    el('input', {
      type: 'checkbox', role: 'switch', checked, 'aria-label': title,
      onchange: (e) => { change(e.target.checked); markDirty(); },
    }),
  );

  return el('div', { class: 'panel-stack' },
    renderReviewWritingSettings(draft, markDirty),
    // 1. General search sources grid
    el('div', { class: 'grid-2 panel-grid' },
      // arXiv
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
          el('h2', { class: 'panel-title' }, 'arXiv (sources.arxiv)'),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: arxiv.enabled !== false,
              onchange: (e) => { arxiv.enabled = e.target.checked; markDirty(); },
            }),
            '启用',
          ),
        ),
        el('div', { class: 'field' },
          el('label', { class: 'field-label' }, '全量检索分类（逗号分隔）'),
          el('input', {
            type: 'text',
            class: 'input input-sm mono',
            placeholder: 'cs.RO, cs.AI, cs.LG',
            value: Array.isArray(arxiv.categories) ? arxiv.categories.join(', ') : '',
            oninput: (e) => { arxiv.categories = tokensToArray(e.target.value); markDirty(); },
          }),
        ),
        el('div', { class: 'field' },
          el('label', { class: 'field-label' }, '按关键词检索的分类（可选）'),
          el('input', {
            type: 'text',
            class: 'input input-sm mono',
            placeholder: 'eess.SY, math.OC',
            value: Array.isArray(arxiv.filtered_categories) ? arxiv.filtered_categories.join(', ') : '',
            oninput: (e) => { arxiv.filtered_categories = tokensToArray(e.target.value); markDirty(); },
          }),
        ),
        el('label', { class: 'field' },
          el('span', { class: 'field-label' }, '分类检索关键词（逗号或换行分隔）'),
          el('textarea', {
            class: 'input input-sm', rows: 3,
            value: (arxiv.category_keywords || []).join(', '),
            oninput: e => { arxiv.category_keywords = tokensToArray(e.target.value); markDirty(); },
          }),
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label' }, '单次上限 max_results'),
            el('input', {
              type: 'number',
              min: '10',
              class: 'input input-sm num',
              value: String(arxiv.max_results ?? 300),
              oninput: (e) => { setOptionalInt(arxiv, 'max_results', e.target.value, 1); markDirty(); },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label' }, '回溯下限 lookback_days'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              placeholder: '跟随全局',
              value: arxiv.lookback_days != null ? String(arxiv.lookback_days) : '',
              oninput: (e) => { setOptionalInt(arxiv, 'lookback_days', e.target.value, 1); markDirty(); },
            }),
          ),
        ),
      ),

      // OpenAlex
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
          el('h2', { class: 'panel-title' }, 'OpenAlex (sources.openalex)'),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: openalex.enabled !== false,
              onchange: (e) => { openalex.enabled = e.target.checked; markDirty(); },
            }),
            '启用',
          ),
        ),
        el('div', { class: 'grid-2' },
          el('div', { class: 'field' },
            el('label', { class: 'field-label' }, '每检索词数量 per_query'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              value: String(openalex.per_query ?? 25),
              oninput: (e) => { setOptionalInt(openalex, 'per_query', e.target.value, 1); markDirty(); },
            }),
          ),
          el('div', { class: 'field' },
            el('label', { class: 'field-label' }, '回溯下限 lookback_days'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              placeholder: '跟随全局',
              value: openalex.lookback_days != null ? String(openalex.lookback_days) : '',
              oninput: (e) => { setOptionalInt(openalex, 'lookback_days', e.target.value, 1); markDirty(); },
            }),
          ),
        ),
        el('p', { class: 'ops-hint', style: { margin: '4px 0 0' } }, '按各子方向 query / extra_queries 检索近年新增论文。'),
      ),

      // Semantic Scholar
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
          el('h2', { class: 'panel-title' }, 'Semantic Scholar (sources.semantic_scholar)'),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: s2.enabled !== false,
              onchange: (e) => { s2.enabled = e.target.checked; markDirty(); },
            }),
            '启用',
          ),
        ),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label' }, '每次推荐上限'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              value: String(s2.per_seed_limit ?? 20),
              oninput: (e) => { setOptionalInt(s2, 'per_seed_limit', e.target.value, 1); markDirty(); },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label' }, '回溯天数 lookback_days'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              placeholder: '14',
              value: s2.lookback_days != null ? String(s2.lookback_days) : '',
              oninput: (e) => { setOptionalInt(s2, 'lookback_days', e.target.value, 1); markDirty(); },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label' }, '请求上限 max_requests'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              placeholder: '300',
              value: s2.max_requests != null ? String(s2.max_requests) : '',
              oninput: (e) => { setOptionalInt(s2, 'max_requests', e.target.value, 1); markDirty(); },
            }),
          ),
        ),
      ),

      // DeepSeek Web Search
      el('section', { class: 'panel' },
        el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
          el('h2', { class: 'panel-title' }, 'DeepSeek 网页检索（需密钥，按量计费）'),
          el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: Boolean(ds.enabled),
              onchange: (e) => { ds.enabled = e.target.checked; markDirty(); },
            }),
            '启用',
          ),
        ),
        el('div', { class: 'grid-3' },
          el('div', { class: 'field' },
            el('label', { class: 'field-label' }, '每方向词数 queries_per_topic'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              value: String(ds.queries_per_topic ?? 3),
              oninput: (e) => { setOptionalInt(ds, 'queries_per_topic', e.target.value, 1); markDirty(); },
            }),
          ),
          el('div', { class: 'field' },
            el('label', { class: 'field-label' }, '回溯天数 lookback_days'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              placeholder: '7',
              value: ds.lookback_days != null ? String(ds.lookback_days) : '',
              oninput: (e) => { setOptionalInt(ds, 'lookback_days', e.target.value, 1); markDirty(); },
            }),
          ),
          el('div', { class: 'field' },
            el('label', { class: 'field-label' }, '请求上限 max_requests'),
            el('input', {
              type: 'number',
              min: '1',
              class: 'input input-sm num',
              placeholder: '40',
              value: ds.max_requests != null ? String(ds.max_requests) : '',
              oninput: (e) => { setOptionalInt(ds, 'max_requests', e.target.value, 1); markDirty(); },
            }),
          ),
        ),
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label' }, '检索限定词 query_suffix（可选）'),
          el('input', {
            type: 'text',
            class: 'input input-sm',
            placeholder: '如 site:arxiv.org OR IEEE',
            value: ds.query_suffix || '',
            oninput: (e) => { ds.query_suffix = e.target.value; markDirty(); },
          }),
        ),
      ),
    ),

    // 2. Journals (ISSN)
    el('section', { class: 'panel journal-panel' },
      el('div', { class: 'panel-head' },
        el('h2', { class: 'panel-title' }, '期刊订阅'),
        el('label', { class: 'journal-enable' },
          el('input', { type: 'checkbox', role: 'switch', checked: Boolean(journals.enabled),
            onchange: (e) => { journals.enabled = e.target.checked; markDirty(); } }),
          '启用 OpenAlex 期刊检索',
        ),
      ),
      el('div', { class: 'journal-options' },
        journalNumber('lookback_days', '回溯下限', '基础范围更长时自动跟随，最少 7 天。', '天', 7, 7),
        journalNumber('max_pages', '翻页上限', '每页 100 篇，读完即停。', '页', 1, 10),
        journalOption('每周补查', '每隔 7 天回看至少 28 天，补查延迟收录的论文。',
          journals.weekly_backfill ?? (draft.schedule.lookback_mode === 'adaptive'),
          (checked) => { journals.weekly_backfill = checked; }),
        journalOption('Crossref 补充检索', '按主题检索，默认限订阅期刊。未选期刊时查全库。',
          Boolean(draft.sources.crossref?.enabled), (checked) => {
            const cr = draft.sources.crossref ??= {};
            cr.enabled = checked;
            cr.use_configured_journals ??= true;
          }),
      ),
      el('div', { class: 'journal-heading' },
        el('h3', { class: 'field-label' }, '订阅列表'),
        el('span', { class: 'meta-muted' }, `${Object.keys(issns).length} 本`),
        el('button', {
          type: 'button', class: 'btn btn-secondary btn-xs',
          onclick: async () => {
            try {
              const { config } = await api.getResearchPreset();
              if (state.configDraft !== draft) return;
              let count = 0;
              for (const [name, code] of Object.entries(config.sources.journals.issns)) {
                if (Object.hasOwn(issns, name) || hasIssn(normalizeIssn(code))) continue;
                issns[name] = code;
                count++;
              }
              journals.enabled = true;
              markDirty();
              actions.rerender();
              actions.toast(count ? `已添加 ${count} 本期刊，保留原有订阅` : '已启用期刊检索，无需补充订阅', 'ok');
            } catch (err) {
              actions.toast(`无法读取期刊列表：${err.message}`, 'err');
            }
          },
        }, '补齐课题组期刊并启用检索'),
      ),
      el('div', { class: 'journal-entry journal-add' },
        el('input', {
          type: 'text',
          class: 'input input-sm',
          placeholder: '期刊名称或简称', 'aria-label': '新期刊名称',
          value: state.newJournalName || '',
          oninput: (e) => { state.newJournalName = e.target.value; },
        }),
        el('input', {
          type: 'text',
          class: 'input input-sm mono',
          placeholder: 'ISSN', 'aria-label': '新期刊 ISSN',
          value: state.newJournalIssn || '',
          oninput: (e) => { state.newJournalIssn = e.target.value; },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-sm',
          onclick: () => {
            const n = (state.newJournalName || '').trim();
            const v = (state.newJournalIssn || '').trim();
            if (!n || !v) {
              actions.toast('请填写期刊名称与 ISSN', 'warn');
              return;
            }
            if (!validIssn(v)) return actions.toast('请检查 ISSN 格式和末位校验码', 'warn');
            const code = normalizeIssn(v);
            if (Object.hasOwn(issns, n) || hasIssn(code)) return actions.toast('期刊名或 ISSN 已存在', 'warn');
            issns[n] = code.slice(0, 4) + '-' + code.slice(4);
            state.newJournalName = '';
            state.newJournalIssn = '';
            markDirty();
            actions.rerender();
          },
        }, '添加期刊'),
      ),
      missingPresets.length > 0 ? el('details', { class: 'journal-presets', open: state.showJournalPresets,
        ontoggle: (e) => { state.showJournalPresets = e.target.open; } },
        el('summary', null, `从常用期刊添加（${missingPresets.length}）`),
        el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
          missingPresets.map((p) => el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-xs',
            onclick: () => {
              const name = Object.hasOwn(issns, p.name) ? `${p.name} (${p.issn})` : p.name;
              if (Object.hasOwn(issns, name)) {
                actions.toast('期刊名称已存在，请在下方使用其他名称添加', 'warn');
                return;
              }
              issns[name] = p.issn;
              markDirty();
              actions.rerender();
            },
          }, `+ ${p.label} (${p.issn})`)),
        ),
      ) : null,

      Object.entries(issns).map(([jName, jIssn]) => {
        let currentName = jName;
        const valid = validIssn(String(jIssn).trim());
        const hintEl = el('div', {
          class: 'field-hint',
          style: { color: 'var(--err)', display: valid ? 'none' : 'block' },
        }, '请检查 ISSN 格式和末位校验码');
        const issnInput = el('input', {
          type: 'text',
          class: 'input input-sm mono',
          style: valid ? null : { borderColor: 'var(--err)' },
          value: String(jIssn || ''), 'aria-label': jName + ' ISSN',
          placeholder: '1524-9050',
          oninput: (e) => {
            const val = e.target.value.trim();
            issns[currentName] = val;
            const ok = validIssn(val);
            issnInput.style.borderColor = ok ? '' : 'var(--err)';
            hintEl.style.display = ok ? 'none' : 'block';
            markDirty();
          },
        });
        return el('div', { class: 'journal-entry' },
          el('input', {
            type: 'text',
            class: 'input input-sm',
            value: jName, 'aria-label': '期刊名称',
            onchange: (e) => {
              const next = e.target.value.trim();
              if (next === currentName) return;
              if (!next || Object.hasOwn(issns, next)) {
                e.target.value = currentName;
                return actions.toast('请填写不重复的期刊名称', 'warn');
              }
              const val = issns[currentName];
              delete issns[currentName];
              issns[next] = val;
              currentName = next;
              markDirty();
            },
          }),
          el('div', null, issnInput, hintEl),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-xs journal-remove', 'aria-label': '删除 ' + jName,
            onclick: () => { delete issns[currentName]; markDirty(); actions.rerender(); },
          }, '删除'),
        );
      }),

    ),

    // 3. Official RSS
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

      Object.entries(feeds).map(([fName, fUrl]) => {
        let currentFeedName = fName;
        return el('div', { class: 'kv-row' },
          el('input', {
            type: 'text',
            class: 'input input-sm',
            value: fName,
            onchange: (e) => {
              const next = e.target.value.trim();
              if (!next || next === currentFeedName) return;
              const val = feeds[currentFeedName];
              delete feeds[currentFeedName];
              feeds[next] = val;
              currentFeedName = next;
              markDirty();
            },
          }),
          el('input', {
            type: 'url',
            class: 'input input-sm mono',
            value: String(fUrl || ''),
            placeholder: 'https://...',
            oninput: (e) => { feeds[currentFeedName] = e.target.value.trim(); markDirty(); },
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-danger btn-xs',
            onclick: () => { delete feeds[currentFeedName]; markDirty(); actions.rerender(); },
          }, '删除'),
        );
      }),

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

    // 4. Ranking parameters
    el('section', { class: 'panel' },
      el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
        el('div', null,
          el('h2', { class: 'panel-title' }, '排序与筛选 (ranking)'),
          el('p', { class: 'panel-desc' }, '控制进入 LLM 精审的候选规模、最终推送篇数与多样性平衡。'),
        ),
      ),
      journalOption('排除预印本', '每日推荐仅保留已发表、在线优先或有录用记录的论文。核验可能增加用时。',
        ranking.exclude_preprints === true, value => { ranking.exclude_preprints = value; }),
      el('div', { class: 'grid-3' },
        el('div', { class: 'field' },
          el('label', { class: 'field-label', for: 'rk-topk' }, '预筛上限 (top_k)'),
          el('input', {
            id: 'rk-topk',
            type: 'number',
            min: '1',
            class: 'input input-sm num',
            value: String(ranking.top_k ?? 40),
            oninput: (e) => { setNumberValue(ranking, 'top_k', e.target.value, 1); markDirty(); },
          }),
        ),
        el('div', { class: 'field' },
          el('label', { class: 'field-label', for: 'rk-topn' }, '最终入选数 (top_n)'),
          el('input', {
            id: 'rk-topn',
            type: 'number',
            min: '1',
            class: 'input input-sm num',
            value: String(ranking.top_n ?? 12),
            oninput: (e) => { setNumberValue(ranking, 'top_n', e.target.value, 1); markDirty(); },
          }),
        ),
        el('div', { class: 'field' },
          el('label', { class: 'field-label', for: 'rk-minrel' }, '最低相关性阈值 (min_relevance)'),
          el('input', {
            id: 'rk-minrel',
            type: 'number',
            min: '0',
            max: '10',
            step: '0.5',
            class: 'input input-sm num',
            value: String(ranking.min_relevance ?? 5),
            oninput: (e) => { setNumberValue(ranking, 'min_relevance', e.target.value, 0, 10, true); markDirty(); },
          }),
        ),
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label', for: 'rk-explore' }, '探索名额 (exploration_slots)'),
          el('input', {
            id: 'rk-explore',
            type: 'number',
            min: '0',
            class: 'input input-sm num',
            value: String(ranking.exploration_slots ?? 1),
            oninput: (e) => { setNumberValue(ranking, 'exploration_slots', e.target.value, 0); markDirty(); },
          }),
        ),
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label', for: 'rk-dirmin' }, '每方向保底 (per_direction_min)'),
          el('input', {
            id: 'rk-dirmin',
            type: 'number',
            min: '0',
            class: 'input input-sm num',
            value: String(ranking.per_direction_min ?? 1),
            oninput: (e) => { setNumberValue(ranking, 'per_direction_min', e.target.value, 0); markDirty(); },
          }),
        ),
        el('div', { class: 'field', style: { marginBottom: '0' } },
          el('label', { class: 'field-label', for: 'rk-mmr' }, 'MMR 多样性系数 (mmr_lambda)'),
          el('input', {
            id: 'rk-mmr',
            type: 'number',
            min: '0',
            max: '1',
            step: '0.05',
            class: 'input input-sm num',
            value: String(ranking.mmr_lambda ?? 0.72),
            oninput: (e) => { setNumberValue(ranking, 'mmr_lambda', e.target.value, 0, 1, true); markDirty(); },
          }),
        ),
      ),
    ),
  );
}

// =========================================================================
// Schedule helpers (shared by Ops subscription plan)
// =========================================================================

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
  if (parsed.freq === 'custom') return expr ? `自定义周期 (UTC: ${expr})` : '未设置';
  const label = SCHEDULE_FREQ_OPTIONS.find(([k]) => k === parsed.freq)?.[1] || '';
  return `${label} ${parsed.time}`;
}

function scheduleLookbackMode(schedule) {
  return schedule.lookback_mode || (schedule.auto_lookback ? 'custom' : 'fixed');
}

function formatLookbackDuration(days) {
  return days % 7 === 0 && days > 0 ? `${days / 7} 周` : `${days} 天`;
}

function formatSchedulePolicySummary(draft) {
  const sch = draft.schedule || {};
  const freqText = formatCronBeijing(sch.cron);
  const mode = scheduleLookbackMode(sch);
  if (mode === 'adaptive') {
    return `${freqText} · 首次查近 ${formatLookbackDuration(sch.first_lookback_days ?? 14)}，之后自动补查`;
  }
  if (mode === 'custom') return `${freqText} · 按自定义规则补查`;
  return `${freqText} · 每次查近 ${formatLookbackDuration(draft.lookback_days ?? 3)}`;
}

function renderFirstLookback(schedule, fallbackDays, markDirty) {
  const days = schedule.first_lookback_days ?? fallbackDays;
  const presets = [3, 7, 14, 28];
  const preset = presets.includes(days) ? String(days) : 'custom';
  const unit = days % 7 === 0 && days > 0 ? 7 : 1;
  const updateCustom = () => {
    const count = Number(amount.value);
    amount.max = String(Math.floor(365 / Number(units.value)));
    schedule.first_lookback_days = Number.isInteger(count) ? count * Number(units.value) : 0;
    markDirty();
  };
  const amount = el('input', {
    id: 'ops-first-amount', type: 'number', min: '1', max: Math.floor(365 / unit), step: '1',
    class: 'input input-sm num', value: days / unit, oninput: updateCustom,
  });
  const units = el('select', {
    class: 'select select-sm', 'aria-label': '首次检索时间单位', value: unit, onchange: updateCustom,
  }, el('option', { value: '1' }, '天'), el('option', { value: '7' }, '周'));
  const custom = el('div', { class: 'field', hidden: preset !== 'custom' },
    el('label', { class: 'field-label', for: 'ops-first-amount' }, '自定义首次检索范围'),
    el('div', { class: 'ops-cron-fields' }, amount, units),
  );
  return el('div', { class: 'field' },
    el('label', { class: 'field-label', for: 'ops-first-range' }, '首次检索范围'),
    el('select', {
      id: 'ops-first-range', class: 'select', value: preset,
      onchange: (e) => {
        custom.hidden = e.target.value !== 'custom';
        if (custom.hidden) {
          schedule.first_lookback_days = Number(e.target.value);
          markDirty();
        } else {
          const previous = schedule.first_lookback_days ?? fallbackDays;
          units.value = previous % 7 === 0 && previous > 0 ? '7' : '1';
          amount.value = previous / Number(units.value);
          amount.max = String(Math.floor(365 / Number(units.value)));
          amount.focus();
        }
      },
    },
      presets.map((n) => el('option', { value: String(n) }, `最近 ${formatLookbackDuration(n)}${n === 14 ? '（推荐）' : ''}`)),
      el('option', { value: 'custom' }, '自定义范围'),
    ),
    custom,
  );
}

function renderLookbackSettings(draft, markDirty) {
  const sch = draft.schedule;
  const mode = scheduleLookbackMode(sch);
  const first = el('div', null, renderFirstLookback(sch, mode === 'adaptive' ? 14 : draft.lookback_days ?? 3, markDirty));
  const description = el('p', { class: 'ops-hint', id: 'ops-lookback-description' });
  const customFields = el('div', { class: 'ops-lookback-fields' },
    [
      ['overlap_days', '额外补查天数', 1, 0],
      ['min_lookback_days', '最少查几天', 3, 1],
      ['max_lookback_days', '最多查几天', 14, 1],
    ].map(([key, label, fallback, min]) => el('div', { class: 'field' },
      el('label', { class: 'field-label', for: `ops-${key}` }, label),
      el('input', {
        id: `ops-${key}`, type: 'number', min, step: '1', class: 'input input-sm num',
        value: sch[key] ?? fallback,
        oninput: (e) => { sch[key] = Number(e.target.value); markDirty(); },
      }),
    )),
  );
  const custom = el('div', null, customFields);
  const fixed = el('div', { class: 'field' },
    el('label', { class: 'field-label', for: 'ops-fixed-days' }, '每次查最近几天'),
    el('input', {
      id: 'ops-fixed-days', type: 'number', min: '1', step: '1', class: 'input input-sm num',
      value: draft.lookback_days ?? 3,
      oninput: (e) => { draft.lookback_days = Number(e.target.value); markDirty(); },
    }),
  );
  const showMode = (next) => {
    first.hidden = next === 'fixed';
    custom.hidden = next !== 'custom';
    fixed.hidden = next !== 'fixed';
    description.textContent = {
      adaptive: '从上次成功检索接着查，再往前多查 2 天，每次至少查 3 天。漏跑通常可自动补查最近 30 天，较长的推送周期会自动扩大上限。',
      custom: '从上次成功检索接着查，按下面的额外天数和上下限补查。',
      fixed: '每次都查同样多的天数，包括首次检索。',
    }[next];
  };
  showMode(mode);
  return el('div', { class: 'field' },
    first,
    el('details', { class: 'ops-advanced' },
      el('summary', null, '后续检索规则'),
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'ops-lookback-mode' }, '检索范围'),
        el('select', {
          id: 'ops-lookback-mode', class: 'select', value: mode, 'aria-describedby': 'ops-lookback-description',
          onchange: (e) => {
            const next = e.target.value;
            sch.lookback_mode = next;
            sch.auto_lookback = next !== 'fixed';
            first.replaceChildren(renderFirstLookback(sch, next === 'adaptive' ? 14 : draft.lookback_days ?? 3, markDirty));
            showMode(next);
            markDirty();
          },
        },
          el('option', { value: 'adaptive' }, '自动补查（推荐）'),
          el('option', { value: 'custom' }, '自定义补查规则'),
          el('option', { value: 'fixed' }, '固定范围'),
        ),
      ),
      description,
      custom,
      fixed,
    ),
  );
}

// =========================================================================
// Page 6: 运行与计划
// =========================================================================

function renderSubscriptionPlan(ctx) {
  const { state, actions } = ctx;
  if (!state.configDraft) {
    return el('div', { class: 'ops-plan-body' },
      el('div', { class: 'panel-head' }, titleWithIcon('clock', '订阅计划')),
      state.errors.config
        ? el('div', { class: 'banner banner-err' },
            el('span', null, `加载订阅计划失败：${state.errors.config}`),
            el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadConfig(true) }, '重试'),
          )
        : el('p', { class: 'panel-desc' }, '正在加载订阅计划配置…'),
    );
  }

  const draft = ensureConfigSlices(state.configDraft);
  const sch = draft.schedule;
  const parsed = parseUtcCronToBeijing(sch.cron);
  const summaryEl = el('p', { class: 'panel-desc' }, formatSchedulePolicySummary(draft));
  const markDirty = () => {
    markConfigChanged(ctx);
    summaryEl.textContent = formatSchedulePolicySummary(draft);
    presetButtons.forEach((button, index) => {
      const selected = sch.cron === cronPresets[index][1];
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
  };

  const cronPresets = [
    ['每天 08:30', '30 0 * * *'],
    ['每 2 天 08:30', '30 0 */2 * *'],
    ['每周一/三/五 08:30', '30 0 * * 1,3,5'],
    ['每周一 08:30', '30 0 * * 1'],
  ];
  const presetButtons = cronPresets.map(([label, expr]) => el('button', {
    type: 'button',
    class: `subtab-btn${sch.cron === expr ? ' is-active' : ''}`,
    'aria-pressed': String(sch.cron === expr),
    onclick: () => { sch.cron = expr; markDirty(); actions.rerender(); },
  }, label));

  return el('div', { class: 'ops-plan-body' },
    el('div', { class: 'panel-head' },
      el('div', null,
        titleWithIcon('clock', '订阅计划'),
        summaryEl,
      ),
      renderConfigSaveActions(ctx, '保存计划'),
    ),

    renderConfigValidationBanner(ctx),

    el('div', { class: 'grid-2 ops-plan-fields' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'ops-sch-freq' }, '运行频率与时间（北京时间）'),
        el('div', { class: 'ops-cron-fields' },
          el('select', {
            id: 'ops-sch-freq',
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
            id: 'ops-sch-time',
            type: 'time',
            class: 'input',
            'aria-label': '运行时间（北京时间）',
            value: parsed.time,
            onchange: (e) => {
              sch.cron = buildUtcCronFromBeijing(parsed.freq, e.target.value);
              markDirty();
              const cronEl = document.getElementById('ops-sch-cron');
              if (cronEl) cronEl.value = sch.cron;
            },
          }) : null,
        ),
        el('div', { class: 'ops-actions ops-presets', role: 'group', 'aria-label': '常用周期' }, presetButtons),
        el('details', { class: 'ops-advanced', open: parsed.freq === 'custom' },
          el('summary', null, '查看或编辑 UTC cron'),
          el('input', {
            id: 'ops-sch-cron',
            type: 'text',
            class: 'input mono',
            style: { marginTop: '6px' },
            'aria-label': 'UTC cron',
            value: sch.cron || '',
            placeholder: '30 0 * * 1',
            oninput: (e) => { sch.cron = e.target.value; markDirty(); },
          }),
        ),
      ),

      renderLookbackSettings(draft, markDirty),
    ),

    el('div', { class: 'ops-plan-options' },
      el('label', { class: 'ops-check' },
        el('input', {
          type: 'checkbox',
          checked: draft.feishu.skip_if_empty !== false,
          onchange: (e) => { draft.feishu.skip_if_empty = e.target.checked; markDirty(); },
        }),
        '无新论文时跳过飞书通知',
      ),
      el('label', { class: 'ops-check' },
        el('input', {
          type: 'checkbox',
          checked: Boolean(draft.weekly.enabled),
          onchange: (e) => {
            draft.weekly.enabled = e.target.checked;
            if (draft.weekly.enabled && draft.weekly.weekday < 0) draft.weekly.weekday = 0;
            markDirty();
            actions.rerender();
          },
        }),
        '启用周报汇总',
      ),
      draft.weekly.enabled ? el('div', { class: 'ops-actions' },
        el('span', { class: 'meta-muted' }, '周报窗口'),
        el('input', {
          type: 'number',
          min: '1',
          max: '30',
          class: 'input input-sm num',
          style: { width: '70px' },
          'aria-label': '周报窗口天数',
          value: String(draft.weekly.days ?? 7),
          oninput: (e) => { draft.weekly.days = Number(e.target.value || 7); markDirty(); },
        }),
        el('span', { class: 'meta-muted' }, '天 · 飞书每方向最多'),
        el('input', {
          type: 'number',
          min: '1',
          max: '50',
          class: 'input input-sm num',
          style: { width: '70px' },
          'aria-label': '飞书周报每方向篇数',
          value: String(draft.weekly.top_n ?? 10),
          oninput: (e) => { draft.weekly.top_n = Number(e.target.value || 10); markDirty(); },
        }),
      ) : null,
    ),
  );
}

function renderRunLookback(state, key, id) {
  const days = state[key] || '';
  const options = [['', '按订阅计划'], ['7', '最近 1 周'], ['14', '最近 2 周'], ['28', '最近 4 周']];
  const selection = options.some(([value]) => value === days) ? days : 'custom';
  const input = el('input', {
    id: `${id}-custom`, type: 'number', min: '1', max: '365', step: '1',
    class: 'input input-sm num', 'aria-label': '自定义检索天数', placeholder: '输入天数',
    value: selection === 'custom' ? days : '', hidden: selection !== 'custom',
    required: true,
    oninput: (e) => { state[key] = e.target.value; },
  });
  const select = el('select', {
    id, class: 'select select-sm', value: selection,
    onchange: (e) => {
      input.hidden = e.target.value !== 'custom';
      state[key] = input.hidden ? e.target.value : input.value;
      if (!input.hidden) input.focus();
    },
  }, options.map(([value, label]) => el('option', { value }, label)),
  el('option', { value: 'custom' }, '自定义天数'));
  return el('div', { class: 'field ops-run-range' },
    el('label', { class: 'field-label', for: id }, '本次检索范围'),
    select, input,
  );
}

function renderCloudSchedule(ctx) {
  const { state, actions } = ctx;
  const ci = state.githubCI;
  const error = state.errors.github;
  const busy = state.loading.github || state.githubSubmitting ||
    state.jobs.some((job) => job.kind === 'github_ci' && isJobActive(job));
  const usable = ci && !busy && !error;
  const enabled = ci?.state === 'active';
  const labels = {
    active: '已启用',
    disabled_manually: '已暂停',
    disabled_inactivity: '因无活动停用',
    disabled_fork: '派生仓库停用',
  };
  const ghNotAuthed = Boolean(error && /gh auth login|GitHub CLI/i.test(error));
  const boundAccount = state.githubAccounts?.bound;
  const url = safeUrl(ci?.url);

  const runCloud = async (payload) => {
    state.githubSubmitting = true;
    actions.rerender();
    try {
      const job = await api.postGitHubCI(payload);
      if (payload.action === 'dispatch') state.opsCloudDays = '';
      actions.trackJobs([job]);
      if (!isJobActive(job)) actions.loadGitHub();
    } catch (err) {
      actions.toast(err.message, 'err');
    } finally {
      state.githubSubmitting = false;
      actions.rerender();
    }
  };

  return el('section', { class: 'ops-cloud' },
    el('div', { class: 'ops-cloud-main' },
      el('div', null,
        el('div', { class: 'ops-actions' },
          titleWithIcon('cloud', '云端定时', 'h3'),
          el('span', { class: `badge ${enabled && !error ? 'badge-ok' : ''}` },
            ghNotAuthed ? '未登录 gh' : error ? '状态异常' : ci ? (labels[ci.state] || ci.state) : '读取中…'),
        ),
        ci ? el('div', { class: 'ops-cloud-meta meta-muted' },
          ci.cron?.[0] ? el('span', null, `云端当前周期 ${formatCronBeijing(ci.cron[0])}`) : null,
          (() => {
            const repoLink = parseGitRepoLink(ci.repository, { assumeGitHub: true });
            return el('span', null,
              repoLink
                ? el('a', { href: repoLink.url, target: '_blank', rel: 'noopener noreferrer' }, repoLink.label)
                : ci.repository,
              ` · ${ci.branch}${boundAccount ? ` · 账号 ${boundAccount}` : ''}`,
            );
          })(),
        ) : null,
      ),
      ci ? el('div', { class: 'ops-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          disabled: !usable,
          onclick: () => runCloud({ action: enabled ? 'pause' : 'resume' }),
        }, enabled ? '暂停云端定时' : '恢复云端定时'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          disabled: !usable || !enabled || !ci.can_dispatch,
          onclick: () => {
            const field = document.getElementById('ops-cloud-days-custom');
            if (field && !field.hidden && !field.reportValidity()) return;
            const days = ci.can_dispatch_days && state.opsCloudDays ? Number(state.opsCloudDays) : undefined;
            const range = days ? `查最近 ${formatLookbackDuration(days)}` : '按已同步的订阅计划检索';
            if (window.confirm(`立即触发云端运行，${range}？`)) runCloud({ action: 'dispatch', days });
          },
        }, '立即触发云端运行'),
        url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'btn btn-ghost btn-sm' }, '查看 GitHub Actions') : null,
      ) : null,
    ),
    ci?.can_dispatch_days ? el('details', { class: 'ops-advanced', open: Boolean(state.opsCloudDays) },
      el('summary', null, '调整本次云端检索范围'),
      renderRunLookback(state, 'opsCloudDays', 'ops-cloud-days'),
    ) : null,
    ghNotAuthed
      ? el('p', { class: 'ops-cloud-hint ops-hint' }, '如需管理云端定时，请在「系统设置 → GitHub 连接」绑定账号。')
      : error
        ? el('p', { class: 'ops-cloud-hint cloud-error' }, error)
        : ci ? el('p', { class: 'ops-cloud-hint ops-hint' }, '计划保存到本机后，点击「推送到云端」→「推送所选内容」。') : null,
    ci?.legacy_history ? el('p', { class: 'cloud-note' },
      `GitHub 的 ${ci.branch} 分支仍使用旧版 SQLite（data/state.sqlite），请同步新版代码切换为纯文本历史。`) : null,
  );
}

function renderLocalRunCard(ctx) {
  const { state, actions } = ctx;
  const localSchedule = state.overview?.local_schedule;
  const schedEnabled = typeof localSchedule === 'boolean' ? localSchedule : Boolean(localSchedule?.enabled);
  const notifyMode = state.opsNotifyMode || state.preferences?.default_notify || 'auto';

  return el('section', { class: 'panel ops-local' },
    el('div', { class: 'panel-head' },
      titleWithIcon('play', '本地运行'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        disabled: state.loading.github || state.loading.runs,
        onclick: () => {
          actions.loadOverview(true);
          actions.loadRuns(true);
          actions.loadGitHub(true);
          actions.loadJobs(true);
          if (!state.configDirty) actions.loadConfig(true);
        },
      }, '刷新状态'),
    ),
    el('div', { class: 'ops-local-grid' },
      el('div', { class: 'ops-manual' },
        el('div', { class: 'ops-manual-fields' },
          renderRunLookback(state, 'opsRunDays', 'ops-run-days'),
          el('div', { class: 'field' },
            el('label', { class: 'field-label', for: 'ops-notify-mode' }, '投递方式'),
            el('select', {
              id: 'ops-notify-mode',
              class: 'select select-sm',
              value: notifyMode,
              onchange: (e) => { state.opsNotifyMode = e.target.value; },
            },
              el('option', { value: 'none' }, '仅写入收件箱（不发飞书）'),
              el('option', { value: 'feishu' }, '写入收件箱并推送飞书'),
              el('option', { value: 'auto' }, '自动（已配飞书则推送）'),
            ),
          ),
        ),
        el('div', { class: 'ops-actions' },
          el('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            onclick: () => {
              const activeNotify = state.opsNotifyMode || state.preferences?.default_notify || 'auto';
              if (activeNotify === 'feishu' && !window.confirm('立即运行并推送到飞书？')) return;
              handleTriggerRun(false, activeNotify, ctx);
            },
          }, '立即运行'),
          el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            title: '只抓取和评分，不写历史也不发飞书',
            onclick: () => handleTriggerRun(true, state.opsNotifyMode || state.preferences?.default_notify || 'auto', ctx),
          }, '试运行'),
        ),
      ),
      el('section', { class: 'ops-local-schedule' },
        el('div', { class: 'ops-actions' },
          el('h3', { class: 'panel-title' }, '本机定时'),
          el('span', { class: `badge ${schedEnabled ? 'badge-ok' : ''}` }, schedEnabled ? '已开启' : '未开启'),
        ),
        el('p', { class: 'panel-desc' }, '按已保存的订阅计划运行。'),
        el('button', {
          type: 'button',
          class: schedEnabled ? 'btn btn-danger btn-sm' : 'btn btn-secondary btn-sm',
          onclick: () => handleToggleSchedule(!schedEnabled, ctx),
        }, schedEnabled ? '关闭本机定时' : '开启本机定时'),
      ),
    ),
  );
}

export function renderOpsView(root, ctx) {
  const { state, actions } = ctx;
  ensurePreferences(ctx);
  ensureGitHubAccounts(ctx);

  const runs = Array.isArray(state.runs) ? [...state.runs] : [];
  runs.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  const jobs = Array.isArray(state.jobs) ? [...state.jobs] : [];
  jobs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const allOpsJobs = jobs.filter((j) => ['run', 'schedule', 'github_ci'].includes(j.kind));
  const OPS_JOBS_PREVIEW = 6;
  const hasMoreOpsJobs = allOpsJobs.length > OPS_JOBS_PREVIEW;
  const opsJobsExpanded = hasMoreOpsJobs && Boolean(state.opsJobsExpanded);
  const recentOpsJobs = opsJobsExpanded ? allOpsJobs.slice(0, 30) : allOpsJobs.slice(0, OPS_JOBS_PREVIEW);

  const planPanel = el('section', { class: 'panel ops-plan' },
    renderSubscriptionPlan(ctx),
    renderCloudSchedule(ctx),
  );

  // Section 3: Recent jobs + Run history merged with per_source recall
  const jobsPanel = recentOpsJobs.length > 0 ? el('section', { class: 'panel', style: { marginTop: '16px' } },
    el('div', { class: 'panel-head' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('h2', { class: 'panel-title' }, '最近运行任务'),
        allOpsJobs.length > 0 ? el('span', { class: 'meta-muted num' }, `共 ${allOpsJobs.length} 条`) : null,
      ),
      el('div', { class: 'paper-actions-group' },
        hasMoreOpsJobs ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => {
            state.opsJobsExpanded = !state.opsJobsExpanded;
            actions.rerender();
          },
        }, opsJobsExpanded ? `收起（保留前 ${OPS_JOBS_PREVIEW} 条） ▴` : `展开更多（共 ${allOpsJobs.length} 条） ▾`) : null,
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => actions.showTaskHistory() }, '查看全部任务'),
      ),
    ),
    recentOpsJobs.map((j) => {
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

  const RUNS_PREVIEW_LIMIT = 30;
  const RUNS_STEP = 50;
  const RUNS_DIRECT_EXPAND_MAX = 80;
  const hasMoreRuns = runs.length > RUNS_PREVIEW_LIMIT;
  const directExpandMode = runs.length <= RUNS_DIRECT_EXPAND_MAX;
  const runsLimit = directExpandMode
    ? (state.runsExpanded ? runs.length : RUNS_PREVIEW_LIMIT)
    : (state.runsExpanded
        ? Math.max(RUNS_PREVIEW_LIMIT, Number(state.runsLimit) || (RUNS_PREVIEW_LIMIT + RUNS_STEP))
        : RUNS_PREVIEW_LIMIT);
  const runsExpanded = hasMoreRuns && Boolean(state.runsExpanded);
  const visibleRuns = runs.slice(0, runsLimit);
  const remainingRuns = runs.length - visibleRuns.length;

  const sourceLabels = {
    arxiv: 'arXiv', openalex: 'OpenAlex', journals: '期刊订阅', crossref: 'Crossref',
    semantic_scholar: 'Semantic Scholar', deepseek_search: 'DeepSeek', citations: '引文追踪', rss: 'RSS',
  };
  const runLine = (run, index) => {
    const st = run.stats || {};
    const sources = Object.entries(st.per_source || {});
    const journals = sources.filter(([name]) => name.startsWith('期刊:'));
    const warnings = st.journal_warnings || [];
    const range = st.lookback_from && st.lookback_through
      ? `${st.lookback_from} 至 ${st.lookback_through}`
      : st.lookback_days != null ? `最近 ${st.lookback_days} 天` : '';
    const key = run.id || run.at;
    const expanded = state.runDetails ??= {};
    return el('details', {
      class: 'run-line', open: expanded[key] ?? (index === 0),
      ontoggle: (e) => { if (e.target.isConnected) expanded[key] = e.target.open; },
    },
      el('summary', null,
        el('span', { class: 'run-overview num' },
          el('span', null, formatTime(run.at)),
          el('span', { class: 'badge' }, ({ ci: '云端', local: '本机' })[run.mode] || run.mode || '—'),
          warnings.length || st.lookback_omitted_days > 0 ? el('span', { class: 'run-warning' }, '需补查') : null,
          el('span', { class: 'run-counts' }, `候选 ${st.candidates ?? '—'}　预筛 ${st.prefiltered ?? '—'}　`,
            el('strong', null, `入选 ${st.selected ?? '—'}`)),
        ),
      ),
      el('div', { class: 'run-meta' },
        range ? el('span', null, range) : null,
        st.journal_days ? el('span', null, `期刊回溯 ${st.journal_days} 天，读取 ${st.journal_pages} 页`) : null,
        st.scorer ? el('span', null, st.scorer) : null,
        st.delivery === 'missing_webhook'
          ? el('span', { class: 'run-warning' }, '云端未收到 FEISHU_WEBHOOK，仅生成预览。请检查仓库密钥和工作流的密钥映射。')
          : st.delivery === 'feishu' || st.pushed_cards > 0
            ? el('span', { class: st.delivery_failed ? 'run-warning' : '' },
              `飞书已发送 ${st.pushed_cards ?? 0} 张卡片${st.delivery_failed ? '，有投递失败' : ''}`)
            : null,
      ),
      warnings.map((w) => el('div', { class: 'run-warning' }, w)),
      st.lookback_omitted_days > 0 ? el('div', null,
        el('span', { class: 'meta-muted' }, `还有 ${st.lookback_omitted_days} 天超出自动补查范围`),
        el('button', {
          type: 'button', class: 'btn btn-ghost btn-xs',
          onclick: () => {
            const since = Date.parse(`${st.lookback_from}T00:00:00Z`);
            const today = new Date();
            const utcToday = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
            const elapsed = Number.isFinite(since) ? Math.max(0, (utcToday - since) / 86400000) : st.lookback_days;
            state.opsRunDays = String(Math.min(365, elapsed + st.lookback_omitted_days));
            actions.rerender();
            document.getElementById('ops-run-days')?.focus();
          },
        }, '设置本地补查'),
      ) : null,
      sources.length ? el('div', { class: 'table-wrap' },
        el('table', { class: 'data-table run-sources' },
          el('thead', null, el('tr', null, ['数据源', '请求', '召回', '入选'].map(t => el('th', null, t)))),
          el('tbody', null, sources.filter(([key]) => !key.startsWith('期刊:')).map(([key, count]) =>
            el('tr', null,
              el('td', null, sourceLabels[key] || key),
              [st.source_requests?.[key], count, st.source_selected?.[key]].map(value =>
                el('td', { class: 'num' }, String(value ?? '—'))),
            ))),
        ),
      ) : null,
      journals.length ? el('details', { class: 'journal-presets' },
        el('summary', null, `分刊召回（${journals.length} 本）`),
        el('div', { class: 'run-meta' }, journals.map(([key, count]) => el('span', null, key.slice(3) + '　' + count))),
      ) : null,
      el('div', { class: 'run-meta' },
        st.abstract_filtered != null ? el('span', null, `摘要补全 ${st.abstract_restored} 篇，过滤 ${st.abstract_filtered} 篇`) : null,
        st.core_requests != null ? el('span', null, `CORE 请求 ${st.core_requests} 次，找到 ${st.core_pdfs} 份 PDF`) : null,
      ),
    );
  };

  const runsPanel = el('section', { class: 'panel run-history', style: { marginTop: '16px' } },
    el('div', { class: 'panel-head' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('h2', { class: 'panel-title' }, '运行历史与来源统计'),
        runs.length > 0 ? el('span', { class: 'meta-muted num' }, `共 ${runs.length} 条`) : null,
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
          el('p', null, '点击「立即运行」或「试运行」，或从 GitHub 拉取运行记录。'),
        )
      : el('div', null,
          el('p', { class: 'panel-desc' }, '同一篇论文可计入多个来源。“—”表示没有记录。'),
          el('div', { id: 'ops-runs-tbody' }, visibleRuns.map(runLine)),
          hasMoreRuns ? el('div', { class: 'citation-toggle-row' },
            el('div', { class: 'paper-actions-group' },
              !directExpandMode && runsExpanded && remainingRuns > 0 ? el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-xs citation-toggle-btn',
                onclick: () => {
                  state.runsLimit = runsLimit + RUNS_STEP;
                  actions.rerender();
                },
              }, `继续加载（还有 ${remainingRuns} 条）`) : null,
              !directExpandMode && runsExpanded && remainingRuns > RUNS_STEP && runs.length <= 500 ? el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-xs citation-toggle-btn',
                onclick: () => {
                  state.runsLimit = runs.length;
                  actions.rerender();
                },
              }, '显示全部') : null,
              el('button', {
                type: 'button',
                id: 'ops-runs-toggle',
                class: 'btn btn-secondary btn-xs citation-toggle-btn',
                'aria-expanded': String(runsExpanded),
                'aria-controls': 'ops-runs-tbody',
                onclick: () => {
                  if (runsExpanded) {
                    state.runsExpanded = false;
                    state.runsLimit = RUNS_PREVIEW_LIMIT;
                  } else {
                    state.runsExpanded = true;
                    state.runsLimit = directExpandMode ? runs.length : (RUNS_PREVIEW_LIMIT + RUNS_STEP);
                  }
                  actions.rerender();
                },
              }, runsExpanded
                ? `收起运行记录（保留最近 ${RUNS_PREVIEW_LIMIT} 条） ▴`
                : `展开其余 ${runs.length - RUNS_PREVIEW_LIMIT} 条运行记录（共 ${runs.length} 条） ▾`),
            ),
          ) : null,
        ),
  );

  setChildren(root, planPanel, renderLocalRunCard(ctx), jobsPanel, runsPanel);
}

async function handleTriggerRun(dryRun, notifyMode, ctx) {
  const { state, actions } = ctx;
  const field = document.getElementById('ops-run-days-custom');
  if (field && !field.hidden && !field.reportValidity()) return;
  try {
    const job = await api.postRun(dryRun, state.opsRunDays, notifyMode);
    if (!dryRun) state.opsRunDays = '';
    actions.trackJobs([job]);
    actions.toast(dryRun ? '已启动本地试运行' : '已启动本地运行', 'ok');
  } catch (err) {
    actions.toast(`启动运行失败：${err.message}`, 'err');
  }
}

async function handleToggleSchedule(enabled, ctx) {
  const { actions } = ctx;
  try {
    const job = await api.postSchedule(enabled);
    actions.trackJobs([job]);
    actions.toast(enabled ? '已开启本机定时' : '已关闭本机定时', 'ok');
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
    await ensureEvalCases(ctx, true);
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
      '编辑 data/eval_set.json 中的离线自检样例（JSON 数组）。每条可含 id、title、abstract、in_domain（true/false）等字段。'),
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
  actions.openModal('编辑自检样例（data/eval_set.json）', body, [clearBtn, saveBtn]);
}

// =========================================================================
// Page 7: 系统设置（密钥、存储维护、GitHub 多账号与同步、工作空间）
// =========================================================================

export function renderSettingsView(root, ctx) {
  const { state, actions } = ctx;
  const validSettingsTabs = new Set(['secrets', 'storage', 'github', 'workspaces', 'updates']);
  const subtab = validSettingsTabs.has(state.settingsSubtab) ? state.settingsSubtab : 'secrets';

  let headerAction = null;
  if (subtab === 'secrets') {
    headerAction = el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.secrets || state.loading.secretsCloud,
        onclick: () => actions.loadSecrets(false, true),
      }, state.loading.secretsCloud ? '刷新云端状态中…' : '刷新密钥状态'),
    );
  } else if (subtab === 'storage') {
    headerAction = el('div', { class: 'view-actions' },
      state.configDraft && state.configDirty ? renderConfigSaveActions(ctx, '保存配置') : null,
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.maintenanceStats,
        onclick: () => ensureMaintenanceStats(ctx, true),
      }, '刷新磁盘统计'),
    );
  } else if (subtab === 'github') {
    headerAction = el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.github || state.loading.githubAccounts,
        onclick: () => {
          actions.loadOverview(true);
          actions.loadGitHub();
          ensureGitHubAccounts(ctx, true);
        },
      }, '刷新 GitHub 状态'),
    );
  } else if (subtab === 'workspaces') {
    headerAction = el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.workspaces,
        onclick: () => ensureWorkspaces(ctx, true),
      }, '刷新列表'),
    );
  }

  const subtabs = [
    ['secrets', 'key', '密钥与通知'],
    ['storage', 'sliders', '存储与偏好'],
    ['github', 'git', 'GitHub 连接与多账号'],
    ['workspaces', 'workspace', '工作空间'],
    ['updates', 'download', '版本与更新'],
  ];

  const toolbar = el('div', { class: 'view-toolbar' },
    el('div', { class: 'config-subtabs', role: 'tablist', 'aria-label': '系统设置子页面' },
      subtabs.map(([id, ico, label]) => el('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': subtab === id ? 'true' : 'false',
        class: `subtab-btn${subtab === id ? ' is-active' : ''}`,
        onclick: () => {
          state.settingsSubtab = id;
          if (id === 'secrets' && !state.secrets) actions.loadSecrets();
          if (id === 'storage') {
            if (!state.configDraft) actions.loadConfig();
            ensurePreferences(ctx);
            ensureMaintenanceStats(ctx);
          }
          if (id === 'github') {
            ensureGitHubAccounts(ctx);
            if (!state.githubLoadedOnce && !state.loading.github) actions.loadGitHub();
          }
          if (id === 'workspaces') {
            ensureWorkspaces(ctx);
          }
          if (id === 'updates') {
            actions.checkForUpdate();
            actions.loadChangelog?.();
          }
          actions.rerender();
        },
      }, icon(ico, 14, 'subtab-icon'), el('span', null, label))),
    ),
    headerAction,
  );

  let body;
  if (subtab === 'secrets') body = renderSecretsEditor(ctx);
  else if (subtab === 'storage') body = renderStorageAndPreferencesTab(ctx);
  else if (subtab === 'github') body = renderGitHubSettingsTab(ctx);
  else if (subtab === 'updates') body = renderUpdatesTab(ctx);
  else body = renderWorkspacesTab(ctx);

  setChildren(root, toolbar, body);
}

function renderChangelogItems(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return el('ul', { class: 'changelog-list' },
    items.map((item) => el('li', null,
      item.title ? el('strong', null, item.title) : null,
      item.title && item.text ? '：' : null,
      item.text ? el('span', null, item.text) : null,
    )),
  );
}

function renderUpdatesTab(ctx) {
  const { state, actions } = ctx;
  const { version, commit } = state.overview || {};
  const result = state.updateCheck;
  const checking = state.loading.updateCheck;
  const activeUpdate = state.jobs.find((job) => ['git_update', 'git_update_deps'].includes(job.kind) && isJobActive(job));
  const applying = state.loading.applyUpdate || Boolean(activeUpdate);
  const restarting = state.loading.restartConsole;
  const nextSteps = actions.pendingCodeUpdate();
  const readyToRestart = nextSteps?.restart_required
    && (!nextSteps.requirements_changed || nextSteps.dependencies_installed === true);
  const restartSupported = state.overview?.restart_supported;
  const latest = result?.latest;
  const latestNotes = result?.latest_notes;
  const channelLabel = state.updateChannel === 'beta' ? 'Beta 版' : '稳定版';
  const repoLink = parseGitRepoLink(result?.remote_url);
  const releaseUrl = repoLink?.isGitHub
    ? (latest?.tag ? `${repoLink.url}/releases/tag/${encodeURIComponent(latest.tag)}` : `${repoLink.url}/releases`)
    : null;

  let badgeText = '待检查';
  let badgeCls = 'badge';
  let status = '点击右上角「检查更新」查看可用版本。';

  if (restarting) {
    badgeText = '重启中';
    badgeCls = 'badge badge-accent';
    status = '正在等待控制台重新连接…';
  } else if (applying) {
    badgeText = '更新中';
    badgeCls = 'badge badge-accent';
    status = activeUpdate?.log?.at(-1) || '正在更新本机程序…';
  } else if (nextSteps?.requirements_changed && !nextSteps.dependencies_installed) {
    badgeText = '依赖待安装';
    badgeCls = 'badge badge-warn';
    status = '新版代码已写入本机，安装依赖后即可重启。';
  } else if (nextSteps?.restart_required) {
    badgeText = '待重启生效';
    badgeCls = 'badge badge-warn';
    status = '新版代码已写入本机，重启本机控制台后即可生效。';
  } else if (checking || !state.updateCheckedAt) {
    badgeText = '检查中';
    badgeCls = 'badge';
    status = '正在检查可用版本…';
  } else if (state.updateCheckError) {
    badgeText = '检查失败';
    badgeCls = 'badge badge-err';
    status = `检查更新失败：${state.updateCheckError}`;
  } else if (result?.available && latest) {
    badgeText = `新版本 ${latest.tag}`;
    badgeCls = 'badge badge-accent';
    status = `发现可用更新 ${latest.tag}，点击右上角「一键更新」即可升级。`;
  } else if (result?.can_apply === false && result?.reason) {
    badgeText = '需手动更新';
    badgeCls = 'badge badge-warn';
    status = result.reason;
  } else if (result) {
    badgeText = '已是最新';
    badgeCls = 'badge badge-ok';
    status = `当前已是最新${channelLabel}。`;
  }

  const hasRemoteNotes = Boolean(
    result?.available && latest && latestNotes && ((latestNotes.items && latestNotes.items.length > 0) || latestNotes.summary),
  );

  const updatesPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', null,
        titleWithIcon('download', '版本与更新'),
        el('p', { class: 'panel-desc' }, '检查并升级本机控制台程序，不会覆盖独立工作空间中的个人配置与历史数据。'),
      ),
      el('div', { class: 'view-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          disabled: checking || applying || restarting,
          onclick: () => actions.checkForUpdate(true),
        }, checking ? '检查中…' : '检查更新'),
        result?.available && latest && result.can_apply !== false && !nextSteps?.restart_required
          ? el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              disabled: checking || applying,
              onclick: () => actions.applyUpdate(),
            }, applying ? '更新中…' : '一键更新')
          : null,
      ),
    ),

    el('div', { class: 'update-summary-card' },
      el('div', { class: 'update-summary-head' },
        el('div', { class: 'update-version-group' },
          el('span', {
            class: 'update-version-num num',
            title: commit ? `内部构建标识：${commit}` : undefined,
          }, version ? `v${version}` : state.overview ? '未知版本' : '读取中…'),
          el('span', { class: badgeCls }, badgeText),
        ),
        releaseUrl ? el('a', {
          href: releaseUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          class: 'btn btn-ghost btn-xs',
        }, latest?.tag ? `查看 ${latest.tag} 说明 ↗` : '发布记录 ↗') : null,
      ),
      el('p', { class: `update-status ${state.updateCheckError ? 'cloud-error' : 'meta-muted'}`, role: 'status' }, status),
      hasRemoteNotes ? el('div', { class: 'update-release-notes' },
        el('div', { class: 'changelog-entry-head' },
          el('strong', null, `${latestNotes.name || latest.tag} 更新内容`),
          latestNotes.published_at ? el('span', { class: 'meta-muted num' }, latestNotes.published_at) : null,
        ),
        latestNotes.items?.length
          ? renderChangelogItems(latestNotes.items)
          : el('p', { class: 'meta-muted', style: { margin: '4px 0 0', whiteSpace: 'pre-line' } }, latestNotes.summary),
      ) : null,
      (repoLink || result?.remote_url) ? el('div', { class: 'update-meta-row meta-muted' },
        el('span', null, '更新源：'),
        repoLink
          ? el('a', {
              href: repoLink.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              class: 'update-repo-link',
            }, `${repoLink.label} ↗`)
          : el('span', { class: 'mono', style: { overflowWrap: 'anywhere' } }, String(result.remote_url).replace(/\.git\/?$/i, '')),
        result?.remote === 'upstream' ? el('span', { class: 'badge' }, '上游仓库') : null,
      ) : null,
    ),

    state.updateApplyError ? el('p', { class: 'update-status cloud-error', style: { marginTop: '10px' }, role: 'alert' }, state.updateApplyError) : null,
    state.updateRestartError ? el('p', { class: 'update-status cloud-error', style: { marginTop: '10px' }, role: 'alert' }, state.updateRestartError) : null,

    nextSteps?.requirements_changed || nextSteps?.restart_required ? el('div', { class: 'banner banner-warn', style: { marginTop: '12px' } },
      el('div', null,
        nextSteps.dependencies_installed === false
          ? el('div', null, `依赖安装失败：${nextSteps.dependency_error}`)
          : nextSteps.dependencies_installed
            ? el('div', null, '新版依赖已安装。')
            : null,
        nextSteps.requirements_changed && nextSteps.dependencies_installed === undefined
          ? el('div', null, '依赖已变更，请在当前 Python 环境运行 ',
              el('code', { class: 'mono' }, 'python -m pip install -r requirements-local.txt --index-url https://pypi.org/simple'), '。')
          : null,
        readyToRestart ? el('div', null, restartSupported
          ? '页面会在控制台恢复后自动刷新。' : '请按原启动方式重启控制台。') : null,
      ),
      nextSteps.dependencies_installed === false && nextSteps.revision ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: applying,
        onclick: () => actions.retryUpdateDependencies(),
      }, '重试安装依赖') : null,
      readyToRestart && restartSupported ? el('button', {
        id: 'restart-console',
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: applying || restarting,
        onclick: () => actions.restartConsole(),
      }, '重启控制台') : null,
    ) : null,

    el('div', { class: 'update-setting-row' },
      el('div', { class: 'update-setting-info' },
        el('label', { class: 'field-label', for: 'update-channel' }, '更新频道'),
        el('p', { class: 'field-hint', id: 'update-channel-hint' },
          '稳定版仅接收正式发布；Beta 版会同时检测测试版本。若配置了上游仓库，将优先从上游检查更新。'),
      ),
      el('div', { class: 'update-setting-control' },
        el('select', {
          id: 'update-channel',
          class: 'select select-sm',
          disabled: applying || restarting,
          'aria-describedby': 'update-channel-hint',
          value: state.updateChannel,
          onchange: (e) => actions.setUpdateChannel(e.target.value),
        },
          el('option', { value: 'stable' }, '稳定版'),
          el('option', { value: 'beta' }, 'Beta 版'),
        ),
      ),
    ),
  );

  // Local changelog panel
  const changelogEntries = Array.isArray(state.changelog)
    ? state.changelog
    : (Array.isArray(result?.changelog) ? result.changelog : null);
  const CHANGELOG_PREVIEW_LIMIT = 3;
  const hasMoreChangelog = Array.isArray(changelogEntries) && changelogEntries.length > CHANGELOG_PREVIEW_LIMIT;
  const changelogExpanded = hasMoreChangelog && Boolean(state.changelogExpanded);
  const visibleEntries = Array.isArray(changelogEntries)
    ? (changelogExpanded ? changelogEntries : changelogEntries.slice(0, CHANGELOG_PREVIEW_LIMIT))
    : [];
  const currentNorm = version ? String(version).replace(/^v/i, '') : '';

  const changelogPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('fileText', '更新日志'),
        el('p', { class: 'panel-desc' }, '展示本机已安装版本及历史发布的主要功能与变更说明。'),
      ),
      repoLink?.isGitHub ? el('a', {
        href: `${repoLink.url}/releases`,
        target: '_blank',
        rel: 'noopener noreferrer',
        class: 'btn btn-ghost btn-xs',
      }, 'GitHub 全部发布 ↗') : null,
    ),
    changelogEntries === null
      ? el('p', { class: 'meta-muted', style: { margin: '0' } }, state.loading.changelog ? '正在读取更新日志…' : '暂无更新日志。')
      : changelogEntries.length === 0
        ? el('p', { class: 'meta-muted', style: { margin: '0' } }, '暂未读取到本地更新日志（重启本机控制台后将自动加载）。')
        : el('div', { id: 'update-changelog-list', class: 'changelog-entries' },
            visibleEntries.map((entry) => {
              const entryNorm = String(entry.version || '').replace(/^v/i, '');
              const isCurrent = Boolean(currentNorm && !entry.is_unreleased && entryNorm === currentNorm);
              return el('article', { class: 'changelog-entry' },
                el('div', { class: 'changelog-entry-head' },
                  el('div', { class: 'update-version-group' },
                    el('strong', { class: 'changelog-entry-ver num' }, entry.version),
                    isCurrent ? el('span', { class: 'badge badge-ok' }, '当前版本') : null,
                    entry.is_unreleased ? el('span', { class: 'badge' }, '未发布') : null,
                  ),
                  entry.date ? el('span', { class: 'meta-muted num' }, entry.date) : null,
                ),
                renderChangelogItems(entry.items),
              );
            }),
          ),
    hasMoreChangelog ? el('div', { class: 'citation-toggle-row' },
      el('button', {
        type: 'button',
        id: 'update-changelog-toggle',
        class: 'btn btn-secondary btn-xs citation-toggle-btn',
        'aria-expanded': String(changelogExpanded),
        'aria-controls': 'update-changelog-list',
        onclick: () => {
          state.changelogExpanded = !state.changelogExpanded;
          actions.rerender();
        },
      }, changelogExpanded
        ? `收起更早版本（保留最近 ${CHANGELOG_PREVIEW_LIMIT} 个） ▴`
        : `展开更早版本（共 ${changelogEntries.length} 个版本） ▾`),
    ) : null,
  );

  return el('div', null, updatesPanel, changelogPanel);
}

// ---------- Settings Subtab 1: 密钥与通知 ----------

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

export function hasSecretChanges(state) {
  const values = state.secrets?.values || {};
  return Object.entries(state.secretsDraft || {}).some(([key, value]) => {
    if (key === 'zoteroWeb') {
      return Object.entries(value).some(([k, v]) => state.secrets?.zotero_web?.[k] !== v);
    }
    const saved = values[key];
    if (!saved) return false;
    const next = String(value ?? '').trim();
    return saved.secret ? Boolean(next) : next !== (saved.value ?? saved.default ?? '');
  });
}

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
  const zoteroDraft = draft.zoteroWeb || (draft.zoteroWeb = {});
  const zoteroWeb = { ...data.zotero_web, ...zoteroDraft };
  const zoteroKeys = ['ZOTERO_ID', 'ZOTERO_KEY'];
  const ghSecrets = Array.isArray(data.github_secrets) ? new Set(data.github_secrets) : null;
  const syncingGh = state.jobs.some((j) => j.kind === 'github_secrets' && isJobActive(j));

  const saveGroup = async (keys, successMsg = '已保存到本机 .env（不提交到 Git）') => {
    const payload = {};
    for (const k of keys) {
      if (draft[k] !== undefined) payload[k] = draft[k];
    }
    const savesZotero = keys.includes('ZOTERO_ID');
    state.secretsSaving = true;
    actions.rerender();
    try {
      const updated = await api.saveSecrets(payload, [], savesZotero ? zoteroDraft : undefined);
      if (state.secretsDraft !== draft) return;
      actions.applyLocalSecrets(updated);
      for (const k of keys) {
        if (draft[k] === payload[k]) delete draft[k];
      }
      if (savesZotero && Object.keys(zoteroDraft).length) {
        delete draft.zoteroWeb;
        actions.loadConfig();
      }
      if (savesZotero) actions.invalidateZotero();
      actions.toast(successMsg, 'ok');
    } catch (err) {
      if (state.secretsDraft === draft) actions.toast(`保存失败：${err.message}`, 'err');
    } finally {
      if (state.secretsDraft === draft) {
        state.secretsSaving = false;
        actions.rerender();
      }
    }
  };

  const clearKey = async (key, label) => {
    if (!window.confirm(`确定清除本地已保存的 ${label}（${key}）？`)) return;
    state.secretsSaving = true;
    actions.rerender();
    try {
      const updated = await api.saveSecrets({}, [key]);
      if (state.secretsDraft !== draft) return;
      actions.applyLocalSecrets(updated);
      delete draft[key];
      if (zoteroKeys.includes(key)) actions.invalidateZotero();
      actions.toast(`已清除 ${key}`, 'ok');
    } catch (err) {
      if (state.secretsDraft === draft) actions.toast(`清除失败：${err.message}`, 'err');
    } finally {
      if (state.secretsDraft === draft) {
        state.secretsSaving = false;
        actions.rerender();
      }
    }
  };

  const renderField = ({
    key, label, placeholder, hint, type, options, selectValue, onSelect, inputmode, disabled,
    clearable = true, statusBelow = false, hideLabel = false,
  }) => {
    const info = vals[key] || {};
    const isSecret = Boolean(info.secret);
    const inGh = ghSecrets ? ghSecrets.has(key) : null;
    const cloudOnly = hideLabel && inGh && !info.configured;
    const statusBadge = isSecret && !cloudOnly
      ? (info.configured
          ? el('span', { class: 'badge badge-ok' }, `本机已配置 ${info.preview || ''}`)
          : el('span', { class: 'badge' }, inGh ? '本机未填' : '未配置'))
      : null;
    const ghBadge = inGh === true
      ? el('span', { class: 'badge badge-accent', title: '已在 GitHub Actions Secrets 中配置' }, cloudOnly ? '仅云端配置' : '云端已配置')
      : null;
    const clearButton = isSecret && info.configured && clearable ? el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-xs',
      disabled: state.secretsSaving,
      onclick: () => clearKey(key, label),
    }, '清除') : null;
    const status = statusBadge || ghBadge || clearButton
      ? el('div', { class: 'secret-badges' }, statusBadge, ghBadge, clearButton)
      : null;

    let control;
    if (options) {
      control = el('select', {
        id: `sec-${key}`,
        class: 'select',
        value: selectValue ?? draft[key] ?? info.value ?? info.default ?? '',
        disabled,
        onchange: (e) => {
          if (onSelect) onSelect(e.target.value);
          else draft[key] = e.target.value;
          actions.updateNavBadges();
        },
      }, options.map(([v, txt]) => el('option', { value: v }, txt)));
    } else {
      control = el('input', {
        id: `sec-${key}`,
        type: type || (isSecret ? 'password' : 'text'),
        class: 'input mono',
        autocomplete: 'off',
        inputmode,
        disabled,
        'aria-describedby': hint ? `sec-${key}-hint` : null,
        value: isSecret ? (draft[key] || '') : (draft[key] ?? info.value ?? ''),
        placeholder: isSecret && info.configured ? (hideLabel ? '已保存，输入新密钥可替换' : '已保存（留空保持不变，输入则覆盖）') : (placeholder || ''),
        oninput: (e) => {
          draft[key] = e.target.value;
          actions.updateNavBadges();
          const row = e.target.closest('.source-credential');
          if (row) {
            row.querySelector('[role="status"]').textContent = '';
            row.querySelector('button[aria-label]').disabled = !info.configured || Boolean(e.target.value.trim());
          }
        },
      });
    }

    return el('div', { class: 'field' },
      hideLabel ? null : el('div', { class: 'secret-label-row' },
        el('label', { class: 'field-label', for: `sec-${key}`, style: { margin: 0 } }, label),
        statusBelow ? null : status,
      ),
      control,
      hint ? el('span', { id: `sec-${key}-hint`, class: 'field-hint' }, hint) : null,
      statusBelow ? status : null,
    );
  };

  const extLink = (href, text) => el('a', {
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    class: 'secret-ext-link',
  }, `${text} ↗`);

  const allKeys = Object.keys(vals);
  const ghHasFeishu = Boolean(ghSecrets && ghSecrets.has('FEISHU_WEBHOOK'));
  const ghHasLlm = Boolean(ghSecrets && ghSecrets.has('LLM_API_KEY'));
  const checkingCloud = Boolean(state.loading.secretsCloud && !data.github_checked);

  // 1. De-boxed single-row Environment Readiness Strip
  const readinessPanel = el('section', { class: 'panel', style: { padding: '10px 15px' } },
    el('div', { class: 'status-strip' },
      el('span', { class: 'status-strip-item' },
        el('span', { class: `dot ${ready.python_ok !== false ? 'dot-ok' : 'dot-warn'}` }),
        el('span', { class: 'status-strip-label' }, `Python ${ready.python || '3.12+'}`),
        el('span', { class: 'meta-muted' }, ready.os || ''),
      ),
      el('span', { class: 'status-strip-item' },
        el('span', { class: `dot ${(ready.feishu_webhook || ghHasFeishu) ? 'dot-ok' : 'dot-muted'}` }),
        el('span', { class: 'status-strip-label' }, '飞书'),
        el('span', { class: 'meta-muted' },
          ready.feishu_webhook
            ? (ready.feishu_secret ? '本机已配（含签名）' : '本机已配')
            : ghHasFeishu ? '云端已配' : (checkingCloud ? '检查中…' : '未配置')),
      ),
      el('span', { class: 'status-strip-item' },
        el('span', { class: `dot ${(ready.llm_api_key || ghHasLlm) ? 'dot-ok' : 'dot-muted'}` }),
        el('span', { class: 'status-strip-label' }, 'LLM 精审'),
        el('span', { class: 'meta-muted' },
          ready.llm_api_key ? '本机已配' : ghHasLlm ? '云端已配' : (checkingCloud ? '检查中…' : '未配置')),
      ),
      el('span', { class: 'status-strip-item' },
        el('span', { class: `dot ${ready.gh_authed ? 'dot-ok' : 'dot-muted'}` }),
        el('span', { class: 'status-strip-label' }, 'GitHub CLI'),
        el('span', { class: 'meta-muted' },
          checkingCloud ? '检查中…' : (ready.gh_authed ? '已登录' : (ready.gh_installed ? '未登录' : '未安装'))),
      ),
    ),
  );

  // 2. 飞书自定义机器人 + 高级自建应用折叠
  const feishuPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('bell', '飞书自定义机器人'),
        el('p', { class: 'panel-desc' }, '用于将推荐卡片推送到飞书群；纯本地阅读模式可留空。'),
      ),
      extLink(FEISHU_DOC_URL, '飞书官方文档'),
    ),
    el('div', { class: 'grid-2' },
      renderField({
        key: 'FEISHU_WEBHOOK',
        label: 'Webhook 地址（FEISHU_WEBHOOK）',
        placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
      }),
      renderField({
        key: 'FEISHU_SECRET',
        label: '签名校验密钥（FEISHU_SECRET）',
        placeholder: '开启签名校验后复制的密钥',
      }),
    ),
    el('div', { class: 'view-actions', style: { marginTop: '10px' } },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: state.secretsSaving,
        onclick: () => saveGroup(
          ['FEISHU_WEBHOOK', 'FEISHU_SECRET', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_RECEIVE_ID', 'FEISHU_RECEIVE_ID_TYPE'],
          '已保存飞书配置到本机 .env',
        ),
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
      }, state.feishuTesting ? '发送测试中…' : '发送测试消息'),
    ),
    el('details', { class: 'tutorial-box', open: false },
      el('summary', null, '获取步骤：FEISHU_WEBHOOK 与 FEISHU_SECRET'),
      el('ol', { class: 'tutorial-steps' },
        el('li', null, '在飞书群右上角进入「群设置」→「群机器人」→「添加机器人」→「自定义机器人」。'),
        el('li', null, '复制 Webhook 地址填入 ', el('code', null, 'FEISHU_WEBHOOK'), '。'),
        el('li', null, '在安全设置开启「签名校验」，复制密钥填入 ', el('code', null, 'FEISHU_SECRET'), '。'),
      ),
      el('div', { class: 'tutorial-images' },
        FEISHU_GUIDE_IMAGES.map((img) => el('figure', { class: 'tutorial-fig' },
          el('a', { href: img.src, target: '_blank', rel: 'noopener noreferrer' },
            el('img', { src: img.src, alt: img.alt, loading: 'lazy', referrerpolicy: 'no-referrer' }),
          ),
          el('figcaption', null, img.caption),
        )),
      ),
    ),
    el('details', { class: 'ops-proxy', style: { marginTop: '12px' } },
      el('summary', null, '高级：飞书自建应用（上传 PDF 文件到飞书会话）'),
      el('p', { class: 'ops-hint', style: { margin: '8px 0 10px' } },
        '日常阅读推荐在本机下载 PDF；仅需自动将 PDF 文件发进飞书群/私聊时，才在 ',
        extLink('https://open.feishu.cn/app', '飞书开放平台'),
        ' 创建自建应用（开通 im:message / im:message:send_as_bot / im:resource 权限）并填写以下 4 项。'),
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

  // 3. LLM 大模型
  const llmPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('sparkles', 'LLM 大模型（精审打分与中文摘要）'),
        el('p', { class: 'panel-desc' }, '支持 DeepSeek 或任意 OpenAI 兼容接口；未配置时回退启发式打分。'),
      ),
      el('div', { class: 'view-actions' },
        extLink('https://platform.deepseek.com/api_keys', '申请 DeepSeek Key'),
        extLink('https://api-docs.deepseek.com/', 'API 文档'),
      ),
    ),
    el('div', { class: 'view-actions', style: { marginBottom: '10px' } },
      el('span', { class: 'meta-muted', style: { fontSize: '12.5px' } }, '快捷预设：'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          draft.LLM_BASE_URL = 'https://api.deepseek.com';
          draft.LLM_MODEL = 'deepseek-flash';
          actions.rerender();
        },
      }, 'DeepSeek (deepseek-flash)'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs',
        onclick: () => {
          draft.LLM_BASE_URL = 'https://api.deepseek.com';
          draft.LLM_MODEL = 'deepseek-chat';
          actions.rerender();
        },
      }, 'DeepSeek (deepseek-chat)'),
    ),
    el('div', { class: 'grid-2' },
      renderField({
        key: 'LLM_API_KEY',
        label: 'API Key（LLM_API_KEY）',
        placeholder: 'sk-...',
      }),
      renderField({
        key: 'LLM_BASE_URL',
        label: '接口地址（LLM_BASE_URL）',
        placeholder: 'https://api.deepseek.com',
      }),
      renderField({
        key: 'LLM_MODEL',
        label: '模型名称（LLM_MODEL）',
        placeholder: 'deepseek-flash',
      }),
      renderField({
        key: 'LLM_REASONING_EFFORT',
        label: '思考深度（LLM_REASONING_EFFORT，可选）',
        options: [
          ['', '默认（不传参数，推荐常规评审）'],
          ['low', 'low（轻度思考）'],
          ['medium', 'medium（中等思考）'],
          ['high', 'high（深度思考）'],
          ['none', 'none（显式关闭）'],
        ],
        hint: '仅支持推理深度的接口生效；接口不支持时会自动回退。',
      }),
    ),
  );

  // 4. Zotero 云端 Web API
  const groupLibrary = zoteroWeb.library_type === 'group';
  const zoteroWebPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('folder', 'Zotero 云端 Web API（可选）'),
        el('p', { class: 'panel-desc' }, '读取 Zotero 网页文献库，用于去重和提供兴趣种子。仅扫描本机 Zotero 时可跳过此项。'),
      ),
      extLink('https://www.zotero.org/settings/keys/new', '获取 Zotero API Key'),
    ),
    el('div', { class: 'grid-3 panel-form-grid' },
      renderField({
        key: 'ZOTERO_LIBRARY_TYPE',
        label: '文献库类型',
        options: [['user', '个人库'], ['group', '群组库']],
        selectValue: groupLibrary ? 'group' : 'user',
        disabled: state.secretsSaving,
        onSelect: (value) => {
          zoteroDraft.library_type = value;
          actions.rerender();
        },
      }),
      renderField({
        key: 'ZOTERO_ID',
        label: groupLibrary ? '群组 ID' : '用户 ID',
        inputmode: 'numeric',
        disabled: state.secretsSaving,
        hint: groupLibrary
          ? ['在 ', extLink('https://www.zotero.org/groups', 'Zotero 群组'), ' 打开群组，复制地址中 /groups/ 后的数字。']
          : ['在 ', extLink('https://www.zotero.org/settings/keys', 'Zotero API Keys'), ' 页面查看数字用户 ID。'],
      }),
      renderField({
        key: 'ZOTERO_KEY',
        label: 'Zotero API Key',
        hint: groupLibrary ? 'API Key 须有目标群组库的读取权限。' : 'API Key 须有个人库的读取权限。',
        disabled: state.secretsSaving,
        clearable: vals.ZOTERO_KEY?.source === 'dotenv',
        statusBelow: true,
      }),
    ),
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', marginTop: '12px' } },
      el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', cursor: 'pointer' } },
        el('input', {
          type: 'checkbox',
          checked: Boolean(zoteroWeb.enabled),
          disabled: state.secretsSaving,
          onchange: (e) => { zoteroDraft.enabled = e.target.checked; actions.updateNavBadges(); },
        }),
        el('span', null, '启用云端 Zotero Web API'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-xs',
        disabled: state.secretsSaving,
        onclick: () => saveGroup(zoteroKeys, 'Zotero 设置已保存到本机'),
      }, '保存 Zotero 设置'),
    ),
  );

  const sourceField = (source, key, label, url) => {
    const saved = Boolean(vals[key]?.configured);
    const status = el('span', { class: 'field-hint', role: 'status' });
    const action = source === 'openalex' ? '查额度' : '测试连接';
    const check = el('button', {
      type: 'button', class: 'btn btn-secondary btn-sm', disabled: !saved || Boolean(draft[key]?.trim()),
      'aria-label': label + ' 本机' + action,
      onclick: async () => {
        check.disabled = true;
        status.textContent = '正在检查本机密钥…';
        try {
          status.textContent = (await api.probeSource(source)).message;
        } catch {
          status.textContent = '控制台请求失败，请稍后重试';
        } finally {
          check.disabled = Boolean(draft[key]?.trim());
        }
      },
    }, action);
    return el('div', { class: 'source-credential' },
      el('div', { class: 'source-name' }, el('label', { class: 'field-label', for: 'sec-' + key }, label),
        extLink(url, '申请密钥')),
      renderField({ key, label: 'API 密钥', placeholder: '输入本机密钥', statusBelow: true, hideLabel: true }),
      check, status,
    );
  };

  const optionalPanel = el('section', { class: 'panel source-panel' },
    el('div', { class: 'source-heading' }, titleWithIcon('database', '学术数据源'),
      el('span', { class: 'panel-desc' }, '仅检查本机已保存的密钥')),
    el('div', { class: 'source-credentials' },
      sourceField('openalex', 'OPENALEX_API_KEY', 'OpenAlex', 'https://openalex.org/settings/api'),
      sourceField('semantic_scholar', 'S2_API_KEY', 'Semantic Scholar', 'https://www.semanticscholar.org/product/api#api-key-form'),
      sourceField('core', 'CORE_API_KEY', 'CORE · PDF', 'https://core.ac.uk/services/api'),
    ),
    el('div', { class: 'grid-2' },
      renderField({ key: 'OPENALEX_EMAIL', label: 'OpenAlex 联系邮箱', type: 'email', placeholder: 'you@university.edu', statusBelow: true }),
      renderField({ key: 'UNPAYWALL_EMAIL', label: 'Unpaywall 邮箱', type: 'email', placeholder: '留空沿用 OpenAlex 邮箱', statusBelow: true }),
    ),
    el('div', { class: 'journal-heading' },
      el('h3', { class: 'panel-title' }, '嵌入模型'), extLink('https://cloud.siliconflow.cn/', '硅基流动'),
      el('span', { class: 'panel-desc' }, '留空使用本地模型或 TF-IDF')),
    el('div', { class: 'grid-3' },
      renderField({ key: 'EMBED_API_KEY', label: '模型密钥', placeholder: '可选', statusBelow: true }),
      renderField({ key: 'EMBED_BASE_URL', label: '接口地址', placeholder: 'https://api.siliconflow.cn/v1', statusBelow: true }),
      renderField({ key: 'EMBED_MODEL', label: '模型名称', placeholder: 'Qwen/Qwen3-Embedding-8B', statusBelow: true }),
    ),
  );

  // 6. 保存与同步
  const actionPanel = el('section', { class: 'panel' },
    el('div', { class: 'cloud-head' },
      el('div', null,
        titleWithIcon('cloud', '保存与同步'),
        el('p', { class: 'panel-desc' }, '仅在本机运行时，保存到本机即可。云端运行时，密钥、接口地址和模型名等同步到 GitHub Secrets。Zotero 启用状态和文献库类型随「配置与记录」推送。'),
        el('p', { class: 'panel-desc' },
          data.github_repository
            ? (() => {
                const repoLink = parseGitRepoLink(data.github_repository, { assumeGitHub: true });
                return [
                  '已关联仓库 ',
                  repoLink
                    ? el('a', { href: repoLink.url, target: '_blank', rel: 'noopener noreferrer' }, repoLink.label)
                    : data.github_repository,
                  `（云端已有 ${data.github_secrets ? data.github_secrets.length : 0} 项 Secrets）`,
                ];
              })()
            : '请先确认 GitHub 连接状态。'),
      ),
      el('div', { class: 'view-actions' },
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          disabled: state.secretsSaving,
          id: 'save-local-secrets',
          onclick: () => saveGroup(allKeys, '设置已保存到本机'),
        }, state.secretsSaving ? '保存中…' : '保存全部到本机'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary',
          id: 'sync-github-secrets',
          disabled: syncingGh || state.secretsSaving,
          onclick: actions.showCloudPush,
        }, syncingGh ? '推送中…' : '推送到云端'),
      ),
    ),
  );

  return el('div', { class: 'panel-stack' }, readinessPanel, feishuPanel, llmPanel, zoteroWebPanel, optionalPanel, actionPanel);
}

// ---------- Settings Subtab 2: 存储、偏好与维护 ----------

function renderAutostartPanel(ctx) {
  const { state, actions } = ctx;
  const info = state.autostart;
  const loading = Boolean(state.loading.autostart);
  const busy = Boolean(state.autostartBusy);
  const err = state.errors.autostart;

  let badge = null;
  if (info) {
    if (!info.supported) badge = el('span', { class: 'badge' }, '需命令行配置');
    else if (info.error) badge = el('span', { class: 'badge badge-err' }, '读取失败');
    else if (info.enabled && info.matches_current) badge = el('span', { class: 'badge badge-ok' }, '已启用');
    else if (info.enabled) badge = el('span', { class: 'badge badge-warn' }, '需更新路径');
    else badge = el('span', { class: 'badge' }, '未启用');
  }

  let body;
  if (!info && err) {
    body = el('div', { class: 'banner banner-err' },
      el('span', null, `读取开机自启状态失败：${err}`),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadAutostart(true) }, '重试'),
    );
  } else if (!info) {
    body = el('p', { class: 'meta-muted' }, '正在检查系统登录自启状态…');
  } else if (!info.supported) {
    body = el('p', { class: 'meta-muted', style: { margin: '0' } },
      info.message || '当前仅在控制台内支持 Windows 登录自启；macOS 和 Linux 请参考使用手册运行安装命令。');
  } else {
    const details = [];
    if (info.configured_config_path) details.push(['当前自启配置', info.configured_config_path]);
    if (info.executable) details.push(['启动程序', info.executable]);
    if (info.log_path) details.push(['后台日志', info.log_path]);

    body = el('div', { class: 'panel-stack' },
      info.error
        ? el('div', { class: 'banner banner-err' }, el('span', null, info.error))
        : el('p', { class: info.enabled && !info.matches_current ? 'meta-muted' : 'panel-desc', style: { margin: '0' } }, info.message),
      details.length
        ? el('div', { style: { display: 'grid', gap: '4px', fontSize: '12px' } },
            details.map(([label, value]) => el('div', { class: 'meta-muted' },
              el('span', { style: { fontWeight: '550', marginRight: '6px' } }, `${label}：`),
              el('span', { class: 'mono', style: { wordBreak: 'break-all' } }, value),
            )),
          )
        : null,
      el('div', { class: 'view-actions', style: { flexWrap: 'wrap' } },
        (!info.enabled || !info.matches_current)
          ? el('button', {
              id: 'btn-autostart-enable',
              type: 'button',
              class: 'btn btn-primary btn-sm',
              disabled: busy,
              onclick: () => actions.setAutostart(true),
            }, busy ? '处理中…' : (info.enabled ? '更新到当前工作区' : '开启开机自启'))
          : null,
        info.enabled
          ? el('button', {
              id: 'btn-autostart-disable',
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              disabled: busy,
              onclick: () => actions.setAutostart(false),
            }, busy ? '处理中…' : '关闭开机自启')
          : null,
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          disabled: loading || busy,
          onclick: () => actions.loadAutostart(true),
        }, loading ? '刷新中…' : '刷新状态'),
      ),
    );
  }

  return el('section', { class: 'panel', id: 'autostart-panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('monitor', '登录后自动启动控制台'),
        el('p', { class: 'panel-desc' }, '登录 Windows 后静默在后台启动本机控制台（无黑框窗口），随时可直接打开浏览器访问 http://127.0.0.1:8765。'),
      ),
      badge,
    ),
    body,
  );
}

function renderStorageAndPreferencesTab(ctx) {
  const { state, actions } = ctx;
  ensurePreferences(ctx);
  ensureMaintenanceStats(ctx);

  const draft = state.configDraft ? ensureConfigSlices(state.configDraft) : null;
  const ld = draft?.local_downloads;
  const activeProviders = Array.isArray(ld?.providers) && ld.providers.length
    ? ld.providers
    : ['open_access', 'direct_http', 'nature_downloader'];

  const prefs = state.preferences;
  const prefsDraft = state.prefsDraft || (prefs ? (state.prefsDraft = { ...prefs }) : null);
  const mStats = state.maintenanceStats;

  const markDirty = () => {
    markConfigChanged(ctx);
  };

  // 1. PDF 下载目录与通道
  const downloadDirPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('folder', 'PDF 下载文件夹与通道'),
        el('p', { class: 'panel-desc' }, '配置本机保存 PDF 的目录路径与启用通道顺序。'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: async () => {
          try {
            await api.postOpenDownloads();
            actions.toast('已在系统文件管理器中打开下载目录', 'ok');
          } catch (err) {
            actions.toast(`打开目录失败：${err.message}`, 'err');
          }
        },
      }, '打开当前目录'),
    ),
    !draft
      ? el('p', { class: 'meta-muted' }, '正在加载 config.yaml 配置…')
      : el('div', null,
          el('div', { class: 'field' },
            el('label', { class: 'field-label', for: 'cfg-download-dir' }, '下载文件夹路径 (local_downloads.dir)'),
            el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              el('input', {
                id: 'cfg-download-dir',
                type: 'text',
                class: 'input mono',
                style: { flex: '1 1 320px' },
                placeholder: '留空默认 .cache/downloads（支持 ~/Documents/Papers 等相对或绝对路径）',
                value: ld.dir || '',
                oninput: (e) => { ld.dir = e.target.value; markDirty(); },
              }),
              el('button', {
                type: 'button',
                class: 'btn btn-primary btn-sm',
                disabled: state.configBusy,
                onclick: () => handleSaveConfig(ctx),
              }, state.configBusy ? '保存中…' : '保存路径与通道'),
            ),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label' }, '启用的下载通道'),
            el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '16px', marginTop: '4px' } },
              DOWNLOAD_PROVIDER_OPTIONS.map(([pid, label]) => {
                const checked = activeProviders.includes(pid);
                return el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
                  el('input', {
                    type: 'checkbox',
                    checked,
                    onchange: (e) => {
                      const next = e.target.checked
                        ? [...activeProviders.filter((x) => x !== pid), pid]
                        : activeProviders.filter((x) => x !== pid);
                      ld.providers = next;
                      markDirty();
                      actions.rerender();
                    },
                  }),
                  el('span', null, label),
                );
              }),
            ),
          ),
        ),
  );

  // 2. 本机界面与个人偏好
  const themeMode = state.theme;
  const themeOptions = [
    ['light', 'sun', '浅色'],
    ['dark', 'moon', '深色'],
    ['system', 'monitor', '跟随系统'],
  ];
  const appearance = el('div', { class: 'field' },
    el('span', { class: 'field-label', id: 'theme-label' }, '界面主题'),
    el('div', { class: 'theme-pref-row' },
      el('div', { class: 'segmented', id: 'pref-theme-group', role: 'group', 'aria-labelledby': 'theme-label' },
        themeOptions.map(([mode, ico, label]) => el('button', {
          id: `pref-theme-${mode}`,
          type: 'button',
          class: `segmented-btn${themeMode === mode ? ' is-active' : ''}`,
          'aria-pressed': String(themeMode === mode),
          onclick: () => actions.setTheme(mode),
        }, icon(ico, 13), el('span', null, label))),
      ),
      el('span', { class: 'field-hint' }, '保存在当前浏览器。'),
    ),
  );

  const prefsPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('sliders', '本机界面与个人偏好'),
      ),
    ),
    appearance,
    !prefsDraft
      ? (state.errors.preferences
          ? el('div', { class: 'banner banner-err' },
              el('span', null, `加载本机偏好失败：${state.errors.preferences}`),
              el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ensurePreferences(ctx, true) }, '重试'),
            )
          : el('p', { class: 'meta-muted' }, '正在读取本机偏好…'))
      : el('div', null,
          el('div', { class: 'grid-2' },
            el('div', { class: 'field' },
              el('label', { class: 'field-label', for: 'pref-density' }, '收件箱默认密度'),
              el('select', {
                id: 'pref-density',
                class: 'select',
                value: prefsDraft.inbox_density || 'comfortable',
                onchange: (e) => { prefsDraft.inbox_density = e.target.value; },
              },
                el('option', { value: 'comfortable' }, '适中（三栏完整摘要与评价）'),
                el('option', { value: 'compact' }, '紧凑（单行高密度列表）'),
              ),
            ),
            el('div', { class: 'field' },
              el('label', { class: 'field-label', for: 'pref-actor' }, '本机操作者名称'),
              el('input', {
                id: 'pref-actor',
                type: 'text',
                class: 'input',
                placeholder: '多人共享仓库时用于区分反馈来源',
                value: prefsDraft.actor_name || '',
                oninput: (e) => { prefsDraft.actor_name = e.target.value; },
              }),
            ),
            el('div', { class: 'field' },
              el('label', { class: 'field-label', for: 'pref-fb-scope' }, '默认反馈作用域'),
              el('select', {
                id: 'pref-fb-scope',
                class: 'select',
                value: prefsDraft.feedback_scope || 'shared',
                onchange: (e) => { prefsDraft.feedback_scope = e.target.value; },
              },
                el('option', { value: 'shared' }, '同步给共享仓库'),
                el('option', { value: 'personal' }, '仅本机生效'),
              ),
            ),
            el('div', { class: 'field' },
              el('label', { class: 'field-label', for: 'pref-notify' }, '本地运行默认投递方式'),
              el('select', {
                id: 'pref-notify',
                class: 'select',
                value: prefsDraft.default_notify || 'auto',
                onchange: (e) => { prefsDraft.default_notify = e.target.value; },
              },
                el('option', { value: 'auto' }, '自动（已配飞书则推送）'),
                el('option', { value: 'none' }, '仅写入收件箱（不发飞书）'),
                el('option', { value: 'feishu' }, '写入收件箱并推送飞书'),
              ),
            ),
          ),
          el('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            disabled: state.prefsSaving,
            onclick: async () => {
              state.prefsSaving = true;
              actions.rerender();
              try {
                const saved = await api.putPreferences(prefsDraft);
                state.preferences = saved;
                state.prefsDraft = { ...saved };
                state.opsNotifyMode = saved.default_notify;
                if (typeof actions.loadPreferences === 'function') await actions.loadPreferences(true);
                actions.toast('已保存本机偏好', 'ok');
              } catch (err) {
                actions.toast(`保存本机偏好失败：${err.message}`, 'err');
              } finally {
                state.prefsSaving = false;
                actions.rerender();
              }
            },
          }, state.prefsSaving ? '保存中…' : '保存本机偏好'),
        ),
  );

  // 3. 数据清理维护
  const runClean = async (target, olderThanDays, desc) => {
    if (!window.confirm(`确定清理${desc}？删除后无法恢复。`)) return;
    try {
      const res = await api.postMaintenanceClean(target, olderThanDays);
      actions.toast(`已清理 ${res.deleted_count || 0} 个文件，释放 ${formatBytes(res.freed_bytes || 0)}`, 'ok');
      await ensureMaintenanceStats(ctx, true);
      if (target === 'downloads' && state.downloadStats) {
        ensureSlice(ctx, 'downloadStats', 'loadDownloadStats', () => api.getDownloadStats(), true);
      }
    } catch (err) {
      actions.toast(`清理失败：${err.message}`, 'err');
    }
  };

  const maintenancePanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('trash', '数据清理与维护'),
        el('p', { class: 'panel-desc' }, '释放本地旧报告与已下载 PDF 缓存占用的磁盘空间。'),
      ),
    ),
    !mStats
      ? (state.errors.maintenanceStats
          ? el('div', { class: 'banner banner-err' },
              el('span', null, `读取统计失败：${state.errors.maintenanceStats}`),
              el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ensureMaintenanceStats(ctx, true) }, '重试'),
            )
          : el('p', { class: 'meta-muted' }, '正在扫描缓存目录…'))
      : el('div', { class: 'grid-2' },
          el('div', { class: 'topic-editor-item', style: { marginBottom: '0' } },
            el('div', { class: 'job-head', style: { marginBottom: '6px' } },
              el('strong', null, '历史报告 (reports/)'),
              el('span', { class: 'badge num' }, `${mStats.reports?.count ?? 0} 个 · ${formatBytes(mStats.reports?.total_bytes ?? 0)}`),
            ),
            el('div', { class: 'mono meta-muted', style: { fontSize: '12px', marginBottom: '10px', wordBreak: 'break-all' } },
              mStats.reports?.dir || 'reports/'),
            el('div', { class: 'paper-actions-group' },
              el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-xs',
                disabled: !(mStats.reports?.count > 0),
                onclick: () => runClean('reports', 30, '30 天前的历史报告'),
              }, '清理 30 天前报告'),
              el('button', {
                type: 'button',
                class: 'btn btn-danger btn-xs',
                disabled: !(mStats.reports?.count > 0),
                onclick: () => runClean('reports', null, '全部历史报告'),
              }, '清空全部报告'),
            ),
          ),
          el('div', { class: 'topic-editor-item', style: { marginBottom: '0' } },
            el('div', { class: 'job-head', style: { marginBottom: '6px' } },
              el('strong', null, 'PDF 缓存'),
              el('span', { class: 'badge num' }, `${mStats.downloads?.count ?? 0} 个 · ${formatBytes(mStats.downloads?.total_bytes ?? 0)}`),
            ),
            el('div', { class: 'mono meta-muted', style: { fontSize: '12px', marginBottom: '10px', wordBreak: 'break-all' } },
              mStats.downloads?.dir || '.cache/downloads'),
            el('div', { class: 'paper-actions-group' },
              el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-xs',
                disabled: !(mStats.downloads?.count > 0),
                onclick: () => runClean('downloads', 30, '30 天前的 PDF 缓存'),
              }, '清理 30 天前 PDF'),
              el('button', {
                type: 'button',
                class: 'btn btn-danger btn-xs',
                disabled: !(mStats.downloads?.count > 0),
                onclick: () => runClean('downloads', null, '全部 PDF 缓存'),
              }, '清空 PDF 缓存'),
            ),
          ),
        ),
  );

  const exc = draft?.exclusions;
  const exclusionPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('filter', '本地排除清单（Zotero 之外的已有文献）'),
        el('p', { class: 'panel-desc' }, '配置本地 Markdown / TXT / JSON 文献清单或 PDF 文件夹，日常运行与主动检索会自动排除其中已收录论文；缺失路径会自动跳过。'),
      ),
      draft ? el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: state.configBusy,
        onclick: () => handleSaveConfig(ctx),
      }, state.configBusy ? '保存中…' : '保存排除路径') : null,
    ),
    !draft
      ? el('p', { class: 'meta-muted' }, '正在加载 config.yaml 配置…')
      : el('div', { class: 'grid-2' },
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label', for: 'cfg-exc-files' }, '排除清单文件（exclusions.files，每行一个路径）'),
            el('textarea', {
              id: 'cfg-exc-files',
              class: 'textarea mono',
              rows: '3',
              placeholder: '例：~/Documents/papers/PDF清单.md',
              value: (exc.files || []).join('\n'),
              oninput: (e) => { exc.files = linesToArray(e.target.value); markDirty(); },
            }),
          ),
          el('div', { class: 'field', style: { marginBottom: '0' } },
            el('label', { class: 'field-label', for: 'cfg-exc-dirs' }, '本地 PDF 排除目录（exclusions.dirs，每行一个路径）'),
            el('textarea', {
              id: 'cfg-exc-dirs',
              class: 'textarea mono',
              rows: '3',
              placeholder: '例：~/Documents/papers/archive',
              value: (exc.dirs || []).join('\n'),
              oninput: (e) => { exc.dirs = linesToArray(e.target.value); markDirty(); },
            }),
          ),
        ),
  );

  return el('div', null, downloadDirPanel, exclusionPanel, prefsPanel, renderAutostartPanel(ctx), maintenancePanel);
}

// ---------- Settings Subtab 3: GitHub 连接与多账号 ----------

function renderGitHubProxy(ctx) {
  const { state, actions } = ctx;
  const proxy = state.githubProxy;
  if (!proxy) return null;
  const draft = state.proxyDraft || (state.proxyDraft = { ...proxy });
  return el('details', {
    class: 'ops-proxy',
    open: state.proxyOpen,
    ontoggle: (e) => { if (e.target.isConnected) state.proxyOpen = e.target.open; },
  },
    el('summary', { onclick: (e) => { state.proxyOpen = !e.currentTarget.parentElement.open; } }, 'GitHub 网络代理'),
    el('form', {
      class: 'ops-form',
      onsubmit: async (event) => {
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
      },
    },
      el('label', { class: 'field-label', for: 'github-proxy-mode' }, '连接方式'),
      el('select', {
        id: 'github-proxy-mode',
        class: 'select',
        value: draft.mode,
        onchange: (e) => { draft.mode = e.target.value; state.proxyOpen = true; actions.rerender(); },
      },
        el('option', { value: 'inherit' }, '使用系统环境变量'),
        el('option', { value: 'direct' }, '直接连接'),
        el('option', { value: 'manual' }, '指定代理'),
      ),
      draft.mode === 'manual' ? el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'github-proxy-address' }, '代理地址或本机端口'),
        el('input', {
          id: 'github-proxy-address',
          type: 'text',
          class: 'input mono',
          required: true,
          value: draft.address || '',
          placeholder: '7890 或 http://127.0.0.1:7890',
          oninput: (e) => { draft.address = e.target.value; },
        }),
      ) : null,
      el('button', { class: 'btn btn-secondary btn-sm', type: 'submit', disabled: state.proxySaving || state.loading.github },
        state.proxySaving ? '保存中…' : '保存并检查连接'),
    ),
  );
}

function renderGitHubSettingsTab(ctx) {
  const { state, actions } = ctx;
  ensureGitHubAccounts(ctx);
  if (!state.githubLoadedOnce && !state.loading.github) {
    actions.loadGitHub();
  }

  const ov = state.overview || {};
  const accData = state.githubAccounts;
  const accounts = Array.isArray(accData?.accounts) ? accData.accounts : [];
  const bound = accData?.bound || '';
  if (state.ghAccountDraft === undefined && accData) {
    state.ghAccountDraft = bound;
  }

  const ahead = Number(ov.ahead || 0);
  const behind = Number(ov.behind || 0);
  let branchSyncSummary = '尚未关联远端分支';
  if (ov.ahead != null) {
    if (ahead > 0 && behind > 0) {
      branchSyncSummary = `本地多出 ${ahead} 个提交，远端多出 ${behind} 个提交（分支已分叉）`;
    } else if (behind > 0) {
      branchSyncSummary = `远端多出 ${behind} 个提交（通常包含云端日报或配置提交）`;
    } else if (ahead > 0) {
      branchSyncSummary = `本地多出 ${ahead} 个尚未推送的提交`;
    } else {
      branchSyncSummary = '本地分支与远端提交一致';
    }
  }

  // 1. GitHub 多账号绑定
  const accountPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('user', 'GitHub 账号绑定'),
        el('p', { class: 'panel-desc' }, '仅对当前工作空间仓库生效，不会修改终端全局 gh 登录态。'),
      ),
      bound
        ? el('span', { class: 'badge badge-accent mono' }, `当前绑定：${bound}`)
        : el('span', { class: 'badge' }, '跟随系统默认账号'),
    ),
    !accData
      ? (state.errors.githubAccounts
          ? el('div', { class: 'banner banner-err' },
              el('span', null, `读取 gh 账号失败：${state.errors.githubAccounts}`),
              el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ensureGitHubAccounts(ctx, true) }, '重试'),
            )
          : el('p', { class: 'meta-muted' }, '正在检查本机 gh auth status 登录账号…'))
      : accData.error && accounts.length === 0
        ? el('p', { class: 'ops-hint', style: { margin: '0' } }, accData.error)
        : el('div', null,
            accounts.length > 0 ? el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' } },
              accounts.map((a) => el('span', { class: `badge ${a.active ? 'badge-ok' : ''}` },
                el('span', { class: 'mono' }, a.user),
                a.active ? '（gh 当前默认）' : null,
                a.protocol ? ` · ${a.protocol}` : null,
              )),
            ) : el('p', { class: 'ops-hint' }, '未检测到已登录的 GitHub 账号，请先在终端执行 gh auth login。'),
            el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
              el('select', {
                id: 'gh-account-select',
                'aria-label': '选择仓库绑定的 GitHub 账号',
                class: 'select select-sm',
                style: { width: '260px' },
                value: state.ghAccountDraft ?? bound,
                onchange: (e) => { state.ghAccountDraft = e.target.value; },
              },
                el('option', { value: '' }, '跟随本机默认账号'),
                ...accounts.map((a) => el('option', { value: a.user }, `${a.user}${a.active ? ' (默认)' : ''}`)),
                bound && !accounts.some((a) => a.user === bound)
                  ? el('option', { value: bound }, `${bound} (当前绑定)`)
                  : null,
              ),
              el('button', {
                type: 'button',
                class: 'btn btn-primary btn-sm',
                disabled: state.ghAccountSaving,
                onclick: async () => {
                  state.ghAccountSaving = true;
                  actions.rerender();
                  try {
                    const user = state.ghAccountDraft ?? '';
                    const res = await api.postGitHubAccount(user);
                    state.githubAccounts = { ...accData, bound: res.bound || '' };
                    state.ghAccountDraft = res.bound || '';
                    actions.toast(res.bound ? `已绑定当前仓库到账号 ${res.bound}` : '已恢复跟随默认 gh 账号', 'ok');
                    actions.loadGitHub();
                    if (state.secrets) actions.loadSecrets(true, true);
                  } catch (err) {
                    actions.toast(`绑定失败：${err.message}`, 'err');
                  } finally {
                    state.ghAccountSaving = false;
                    actions.rerender();
                  }
                },
              }, state.ghAccountSaving ? '保存中…' : '保存绑定'),
            ),
          ),
  );

  const repoPanelLink = parseGitRepoLink(ov.remote_url);
  // 2. 本地仓库同步与代理
  const repoPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('git', '本地仓库与 GitHub 同步'),
        el('p', { class: 'panel-desc' }, branchSyncSummary),
      ),
      el('span', { class: `badge ${ov.dirty ? 'badge-warn' : 'badge-ok'}` },
        ov.dirty ? '工作区有未提交改动' : '工作区干净'),
    ),
    el('div', { class: 'ops-repo-meta', style: { marginBottom: '12px', display: 'flex', flexWrap: 'wrap', gap: '8px 14px', alignItems: 'center' } },
      el('span', { class: 'mono' }, `${ov.branch || '未连接 Git'}${ov.sync_branch ? ` → ${ov.sync_branch}` : ''}`),
      repoPanelLink ? el('a', {
        href: repoPanelLink.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        class: 'update-repo-link',
      }, `${repoPanelLink.label} ↗`) : null,
    ),
    el('div', { class: 'paper-actions-group', style: { marginBottom: '12px' } },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => actions.gitPull(false),
      }, '拉取云端数据'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => actions.showCloudPush(),
      }, '推送到云端'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => {
          if (ov.dirty && !window.confirm('当前工作区有未提交的代码改动，同步远端代码可能因冲突失败（不会丢失本地改动）。确定继续？')) {
            return;
          }
          actions.gitPull(true);
        },
      }, '同步远端代码到本地'),
    ),
    el('label', { class: 'ops-toggle-row', style: { marginTop: '0' } },
      el('input', {
        type: 'checkbox',
        checked: ov.auto_pull !== false,
        onchange: async (e) => {
          try {
            await api.postSyncMode(e.target.checked);
            actions.toast(e.target.checked ? '已开启后台自动拉取 GitHub 日报' : '已关闭后台自动拉取（纯本地模式）', 'ok');
            await actions.loadOverview(true);
          } catch (err) {
            actions.toast(`更新同步模式失败：${err.message}`, 'err');
          }
        },
      }),
      el('span', null, '后台自动拉取 GitHub 日报（纯本地模式可取消勾选）'),
    ),
    renderGitHubProxy(ctx),
  );

  // 3. Fork / 私有库自动更新模板说明
  const templatePanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('details', { class: 'tutorial-box', style: { marginTop: '0', border: 'none', padding: '0', background: 'transparent' } },
      el('summary', null, 'Fork / 私有库自动更新模板说明（radar-reusable.yml）'),
      el('p', { class: 'ops-hint', style: { margin: '8px 0' } },
        '如需将配置与数据放在独立私有库，并直接复用上游最新代码逻辑，请将下方模板保存为私有库的 .github/workflows/daily.yml。跨账号调用时请保留逐项密钥映射。'),
      el('a', { href: '/daily.template.yml',
        target: '_blank', rel: 'noopener noreferrer' }, '查看完整工作流模板'),
    ),
  );

  return el('div', null, accountPanel, repoPanel, templatePanel);
}

// ---------- Settings Subtab 4: 工作空间管理 ----------

async function reloadAllAfterWorkspaceSwitch(ctx) {
  const { state, actions } = ctx;
  state.overview = null;
  state.papers = [];
  state.jobs = [];
  state.zotero = null;
  state.zoteroDraft = null;
  state.zoteroDirty = false;
  state.watchlist = null;
  state.watchExpandedCitations = new Set();
  state.expandedZoteroSeeds = new Set();
  state.expandedProfileLists = new Set();
  state.profileFeedbackLimits = {};
  state.profileDirFilter = '';
  state.profileQueryFilter = '';
  state.opsJobsExpanded = false;
  state.runsExpanded = false;
  state.runsLimit = 30;
  state.evalFailedExpanded = false;
  state.wsFilter = '';
  state.config = null;
  state.configBase = null;
  state.configDraft = null;
  state.configLoad = null;
  state.jobsLoad = null;
  state.trackedActiveJobIds = new Set();
  state.legacyConfigPending = false;
  state.configRevision = undefined;
  state.configDirty = false;
  state.configValidation = null;
  state.runs = null;
  state.githubCI = null;
  state.githubProxy = null;
  state.proxyDraft = null;
  state.githubAccounts = null;
  state.ghAccountDraft = undefined;
  state.secrets = null;
  state.secretsDraft = {};
  state.secretsSaving = false;
  state.evalCases = null;
  state.interestsProfile = null;
  state.downloadStats = null;
  state.maintenanceStats = null;
  state.preferences = null;
  state.prefsDraft = null;
  state.opsNotifyMode = undefined;
  state.errors = {};

  actions.updateNavBadges();
  actions.rerender();

  await Promise.allSettled([
    actions.loadOverview?.(true),
    actions.loadConfig?.(true),
    actions.loadJobs?.(true),
    actions.loadPapers?.(true),
    actions.loadWatchlist?.(true),
    ensureWorkspaces(ctx, true),
    ensurePreferences(ctx, true),
    ensureMaintenanceStats(ctx, true),
  ]);
  actions.rerender();
}

function renderWorkspacesTab(ctx) {
  const { state, actions } = ctx;
  ensureWorkspaces(ctx);

  const wsData = state.workspaces;
  const list = Array.isArray(wsData?.workspaces) ? wsData.workspaces : [];
  const form = state.newWorkspaceForm || (state.newWorkspaceForm = {
    name: '',
    config_path: '',
    mode: 'local',
    description: '',
    initialize: true,
  });

  const wsQuery = (state.wsFilter || '').trim().toLowerCase();
  const visibleWorkspaces = wsQuery
    ? list.filter((w) => [w.name, w.id, w.config_path, w.description, w.remote_url].filter(Boolean).join(' ').toLowerCase().includes(wsQuery))
    : list;

  const listPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('workspace', '已注册工作空间'),
        el('p', { class: 'panel-desc' }, '每个工作空间对应一套独立的 config.yaml 与数据目录；「移出列表」不会删除硬盘上的文件。'),
      ),
      el('div', { class: 'paper-actions-group' },
        list.length > 6 ? el('input', {
          type: 'search',
          class: 'input input-sm',
          style: { width: '210px' },
          placeholder: '筛选工作空间或仓库…',
          value: state.wsFilter || '',
          oninput: (e) => {
            if (e.isComposing) return;
            state.wsFilter = e.target.value;
            actions.rerender();
          },
          oncompositionend: (e) => {
            state.wsFilter = e.target.value;
            actions.rerender();
          },
        }) : null,
        el('span', { class: 'meta-muted num' }, wsQuery ? `${visibleWorkspaces.length} / ${list.length} 个` : `${list.length} 个`),
      ),
    ),
    !wsData
      ? (state.errors.workspaces
          ? el('div', { class: 'banner banner-err' },
              el('span', null, `读取工作空间列表失败：${state.errors.workspaces}`),
              el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ensureWorkspaces(ctx, true) }, '重试'),
            )
          : el('p', { class: 'meta-muted' }, '正在读取工作空间列表…'))
      : visibleWorkspaces.length === 0
        ? el('p', { class: 'meta-muted' }, list.length ? '没有匹配的工作空间。' : '暂无已注册工作空间。')
        : el('div', null, visibleWorkspaces.map((w) => {
            const wsRepoLink = parseGitRepoLink(w.remote_url);
            return el('div', { class: 'job-row' },
            el('div', { class: 'job-head' },
              el('div', { style: { minWidth: '0', flex: '1 1 380px' } },
                el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  el('strong', null, w.name || w.id),
                  el('span', { class: 'badge badge-accent' }, MODE_LABELS[w.mode] || w.mode || 'Local'),
                  w.is_active ? el('span', { class: 'badge badge-ok' }, '当前使用') : null,
                  wsRepoLink ? el('a', {
                    href: wsRepoLink.url,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    class: 'badge',
                  }, `${wsRepoLink.label} ↗`) : (w.has_git ? el('span', { class: 'badge' }, 'Git 仓库') : null),
                  w.exists === false ? el('span', { class: 'badge badge-err' }, '配置文件缺失') : null,
                ),
                el('div', { class: 'mono meta-muted', style: { fontSize: '12px', marginTop: '4px', wordBreak: 'break-all' } },
                  w.config_path),
                w.description ? el('div', { class: 'meta-muted', style: { fontSize: '12.5px', marginTop: '2px' } }, w.description) : null,
              ),
              el('div', { class: 'paper-actions-group' },
                !w.is_active ? el('button', {
                  type: 'button',
                  class: 'btn btn-primary btn-xs',
                  disabled: state.wsSwitching || w.exists === false,
                  onclick: async () => {
                    if (typeof actions.switchWorkspace === 'function') {
                      state.wsSwitching = true;
                      actions.rerender();
                      try {
                        await actions.switchWorkspace(w.id);
                      } finally {
                        state.wsSwitching = false;
                        actions.rerender();
                      }
                      return;
                    }
                    if ((state.configDirty || state.zoteroDirty || hasSecretChanges(state)) && !window.confirm('当前工作空间有未保存的配置修改，切换将丢弃未保存修改。确定切换？')) {
                      return;
                    }
                    state.wsSwitching = true;
                    actions.rerender();
                    try {
                      await api.postSwitchWorkspace(w.id);
                      actions.toast(`已切换到工作空间「${w.name}」`, 'ok');
                      await reloadAllAfterWorkspaceSwitch(ctx);
                    } catch (err) {
                      actions.toast(`切换失败：${err.message}`, 'err');
                    } finally {
                      state.wsSwitching = false;
                      actions.rerender();
                    }
                  },
                }, state.wsSwitching ? '切换中…' : '切换') : null,
                el('button', {
                  type: 'button',
                  class: 'btn btn-danger btn-xs',
                  disabled: Boolean(w.is_active),
                  title: w.is_active ? '不能移出当前正在使用的工作空间' : '仅从列表移出，不删除硬盘文件',
                  onclick: async () => {
                    if (!window.confirm(`确定将「${w.name}」移出工作空间列表？（不会删除硬盘上的任何文件）`)) return;
                    try {
                      state.workspaces = { ...wsData, workspaces: (await api.deleteWorkspace(w.id)).workspaces };
                      if (typeof actions.loadWorkspaces === 'function') await actions.loadWorkspaces(true);
                      actions.toast(`已移出「${w.name}」`, 'ok');
                      actions.rerender();
                    } catch (err) {
                      actions.toast(`移出失败：${err.message}`, 'err');
                    }
                  },
                }, '移出列表'),
              ),
            ),
          );
          })),
  );

  const addPanel = el('section', { class: 'panel', style: { marginTop: '14px' } },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        titleWithIcon('plus', '添加或初始化工作空间'),
        el('p', { class: 'panel-desc' }, '绑定已有 config.yaml，或指定新目录初始化模板；选择 Hybrid / Cloud 模式时会一并生成引用官方引擎的云端定时工作流，实现程序与个人数据分离。'),
      ),
    ),
    el('div', { class: 'grid-3' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'ws-name' }, '工作空间名称'),
        el('input', {
          id: 'ws-name',
          type: 'text',
          class: 'input input-sm',
          placeholder: '如：课题组雷达 / 机器人方向',
          value: form.name,
          oninput: (e) => { form.name = e.target.value; },
        }),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'ws-mode' }, '运行模式'),
        el('select', {
          id: 'ws-mode',
          class: 'select select-sm',
          value: form.mode,
          onchange: (e) => { form.mode = e.target.value; },
        }, WORKSPACE_MODES.map(([val, label]) => el('option', { value: val }, label))),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label', for: 'ws-desc' }, '说明（选填）'),
        el('input', {
          id: 'ws-desc',
          type: 'text',
          class: 'input input-sm',
          placeholder: '用途备注',
          value: form.description,
          oninput: (e) => { form.description = e.target.value; },
        }),
      ),
    ),
    el('div', { class: 'field' },
      el('label', { class: 'field-label', for: 'ws-path' }, '配置文件路径'),
      el('input', {
        id: 'ws-path',
        type: 'text',
        class: 'input mono',
        placeholder: '~/papers-workspace/config.yaml',
        value: form.config_path,
        oninput: (e) => { form.config_path = e.target.value; },
      }),
    ),
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
      el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', cursor: 'pointer' } },
        el('input', {
          type: 'checkbox',
          checked: Boolean(form.initialize),
          onchange: (e) => { form.initialize = e.target.checked; },
        }),
        el('span', null, '目录或配置文件不存在时使用课题组默认设置（Hybrid / Cloud 含云端工作流）'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: state.wsAdding,
        onclick: async () => {
          if (!form.name.trim() || !form.config_path.trim()) {
            actions.toast('请填写工作空间名称与配置文件路径', 'warn');
            return;
          }
          state.wsAdding = true;
          actions.rerender();
          try {
            const res = await api.postWorkspace({
              name: form.name.trim(),
              config_path: form.config_path.trim(),
              mode: form.mode,
              description: form.description.trim(),
              initialize: Boolean(form.initialize),
            });
            state.workspaces = { ...wsData, workspaces: res.workspaces };
            form.name = '';
            form.config_path = '';
            form.description = '';
            form.initialize = true;
            if (typeof actions.loadWorkspaces === 'function') await actions.loadWorkspaces(true);
            actions.toast('已添加工作空间', 'ok');
          } catch (err) {
            actions.toast(`添加工作空间失败：${err.message}`, 'err');
          } finally {
            state.wsAdding = false;
            actions.rerender();
          }
        },
      }, state.wsAdding ? '添加中…' : '添加工作空间'),
    ),
  );

  return el('div', null, listPanel, addPanel);
}
