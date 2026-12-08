import {
  api, el, deepClone, formatTime, isJobActive, jobKindLabel,
} from './api.js';
import { renderPapersView } from './pages_papers.js';
import { renderAdhocView } from './pages_adhoc.js';
import { renderDownloadsView, renderZoteroView, renderWatchlistView } from './pages_workspace.js';
import { renderConfigView, renderSettingsView, renderOpsView } from './pages_admin.js';

const VALID_TABS = new Set(['papers', 'adhoc', 'downloads', 'watchlist', 'config', 'zotero', 'ops', 'settings']);

const TAB_LABELS = {
  papers: '论文收件箱',
  adhoc: '主动检索',
  downloads: '下载管理',
  watchlist: '追踪清单',
  config: '研究方向',
  zotero: 'Zotero',
  ops: '运行与计划',
  settings: '系统设置',
};

function readStoredDensity() {
  try {
    const val = localStorage.getItem('pr_inbox_density');
    return val === 'compact' || val === 'comfortable' ? val : 'comfortable';
  } catch {
    return 'comfortable';
  }
}

function writeStoredDensity(val) {
  try {
    if (val === 'compact' || val === 'comfortable') {
      localStorage.setItem('pr_inbox_density', val);
    }
  } catch {
    // ignore storage failures
  }
}

const state = {
  tab: 'papers',
  overview: null,
  workspaces: null,
  preferences: {
    inbox_density: readStoredDensity(),
    actor_name: '',
    feedback_scope: 'shared',
    default_notify: 'auto',
  },
  papers: [],
  jobs: [],
  zotero: null,
  zoteroDraft: null,
  zoteroDirty: false,
  zoteroSyncing: false,
  zoteroFilter: '',
  zoteroCollapsed: new Set(),
  watchlist: null,
  watchAddForm: { advanced: false, quick: '', title: '', doi: '', arxiv_id: '', openalex_id: '' },
  watchAuthorInput: '',
  config: null,
  configBase: null,
  configDraft: null,
  configRevision: undefined,
  configDirty: false,
  configBusy: false,
  configValidation: null,
  configSubtab: 'profile',
  settingsSubtab: 'secrets',
  configTopicDir: '',
  expandedTopicKeys: new Set(),
  runs: null,
  githubCI: null,
  githubProxy: null,
  githubCron: null,
  githubAccounts: null,
  secrets: null,
  secretsDraft: {},
  secretsSaving: false,
  feishuTesting: false,
  evalCases: null,
  moreFiltersOpen: false,

  // Inbox / Papers state
  paperFilters: {
    inboxView: 'active',
    query: '',
    date: '',
    period: 'all',
    direction: '',
    topic: '',
    download: 'all',
    access: 'all',
    status: 'all',
    sort: 'pushed',
  },
  selectedKeys: new Set(),
  activePaperKey: null,
  lastCheckedPaperKey: null,
  paperLimit: 50,
  filtersOpen: !window.matchMedia('(max-width: 960px)').matches,
  expandedPapers: new Set(),
  expandAllAbstracts: false,

  // Ad-hoc search state
  adhocList: null,
  adhocActiveId: null,
  adhocActive: null,
  adhocForm: {
    goal: '',
    queries: '',
    custom_prompt: '',
    preset: 'survey',
    days: '365',
    sources: ['arxiv', 'openalex'],
    seed_ids: '',
    top_n: 20,
    skip_dedup: true,
    use_llm: true,
  },
  adhocSelectedKeys: new Set(),

  // Interest / Downloads / Maintenance / Ops state
  interestsProfile: null,
  downloadFilter: 'all',
  downloadTargetsDraft: '',
  downloadStats: null,
  downloadProviders: null,
  maintenanceStats: null,
  expandedJobLogs: new Set(),
  opsRunDays: '',
  opsNotifyMode: 'auto',

  // UI & Async flags
  sidebarOpen: false,
  loading: {},
  errors: {},
  trackedActiveJobIds: new Set(),
  pollTimer: null,
};

const viewRoot = document.getElementById('view-root');
const overviewStrip = document.getElementById('overview-strip');
const globalBanner = document.getElementById('global-banner');
const toastRegion = document.getElementById('toast-region');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
const modalFooter = document.getElementById('modal-footer');
const modalCloseBtn = document.getElementById('modal-close');
const btnGlobalJobs = document.getElementById('btn-global-jobs');
const btnGlobalJobsText = document.getElementById('btn-global-jobs-text');
const btnGlobalPull = document.getElementById('btn-global-pull');
const btnGlobalSync = document.getElementById('btn-global-sync');
const sidebarEl = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebar-backdrop');
const btnSidebarToggle = document.getElementById('btn-sidebar-toggle');
const sidebarModeTag = document.getElementById('sidebar-mode-tag');
const workspaceSelect = document.getElementById('workspace-select');
const btnWorkspaceAdd = document.getElementById('btn-workspace-add');
const topbarTitle = document.getElementById('topbar-title');

function toast(message, kind = 'info', action = null) {
  const cls = kind === 'ok' ? 'toast toast-ok' : kind === 'err' ? 'toast toast-err' : kind === 'warn' ? 'toast toast-warn' : 'toast';
  let node;
  const dismiss = () => { if (node && node.parentNode) node.remove(); };
  node = el('div', { class: cls, role: 'status' },
    el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      el('span', null, message),
      action ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-xs',
        style: { alignSelf: 'flex-start' },
        onclick: () => { dismiss(); action.onClick(); },
      }, action.label) : null,
    ),
    el('button', { type: 'button', class: 'toast-close', 'aria-label': '关闭提示', onclick: dismiss }, '×'),
  );
  toastRegion.appendChild(node);
  setTimeout(dismiss, kind === 'err' ? 7500 : 4500);
}

function openModal(title, bodyNode, footerButtons = []) {
  modalTitle.textContent = title;
  modalBody.replaceChildren(bodyNode);
  if (footerButtons.length) {
    modalFooter.classList.remove('hidden');
    modalFooter.replaceChildren(...footerButtons, el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      onclick: closeModal,
    }, '关闭'));
  } else {
    modalFooter.classList.add('hidden');
    modalFooter.replaceChildren();
  }
  if (!modalBackdrop.open) modalBackdrop.showModal();
}

function closeModal() {
  if (modalBackdrop.open) modalBackdrop.close();
  modalBody.replaceChildren();
  modalFooter.replaceChildren();
}

function setSidebarOpen(open) {
  const next = Boolean(open);
  state.sidebarOpen = next;
  if (sidebarEl) sidebarEl.classList.toggle('is-open', next);
  if (sidebarBackdrop) {
    sidebarBackdrop.classList.toggle('hidden', !next);
    sidebarBackdrop.classList.toggle('is-open', next);
  }
  if (btnSidebarToggle) {
    btnSidebarToggle.setAttribute('aria-expanded', next ? 'true' : 'false');
  }
}

function topicLabel(tid) {
  if (!tid) return '未分类';
  const topics = state.config?.topics;
  if (Array.isArray(topics)) {
    const found = topics.find((t) => t.id === tid);
    if (found && found.name) return found.name;
  }
  return tid;
}

function renderWorkspaceSelector() {
  if (!workspaceSelect) return;
  const list = Array.isArray(state.workspaces?.workspaces) ? state.workspaces.workspaces : [];
  const activeId = state.workspaces?.active_id || list.find((w) => w.is_active)?.id || '';

  if (!list.length) {
    const fallbackName = state.overview?.workspace?.name || '当前目录';
    const fallbackId = state.overview?.workspace?.id || '';
    workspaceSelect.replaceChildren(
      el('option', { value: fallbackId, selected: true }, fallbackName),
    );
    return;
  }

  workspaceSelect.replaceChildren(
    ...list.map((w) => el('option', {
      value: w.id,
      selected: w.is_active || w.id === activeId,
    }, w.name || w.id)),
  );
  if (activeId) workspaceSelect.value = activeId;
}

function renderOverview() {
  const ov = state.overview;

  if (sidebarModeTag) {
    const isHybrid = ov?.mode === 'hybrid';
    sidebarModeTag.textContent = isHybrid ? '云端协同' : '纯本地';
    sidebarModeTag.className = `sidebar-mode-tag ${isHybrid ? 'is-hybrid' : 'is-local'}`;
    sidebarModeTag.title = isHybrid ? '当前已开启自动拉取与云端同步' : '当前仅在本地目录运行';
  }

  renderWorkspaceSelector();

  if (btnGlobalPull && btnGlobalSync) {
    const isLocal = ov?.mode === 'local';
    const noRemote = Boolean(ov && isLocal && !ov.sync_branch && !ov.branch);
    btnGlobalPull.classList.toggle('is-dimmed', Boolean(isLocal));
    btnGlobalSync.classList.toggle('is-dimmed', Boolean(isLocal));
    btnGlobalPull.title = noRemote
      ? '纯本地模式（未连接 Git 仓库）'
      : isLocal
        ? '当前为纯本地模式，点击仍可手动拉取云端数据'
        : '从 GitHub 合并最新云端日报、运行记录与反馈（不动本地代码）';
    btnGlobalSync.title = noRemote
      ? '纯本地模式（未连接 Git 仓库）'
      : isLocal
        ? '当前为纯本地模式，点击仍可手动推送配置'
        : '将本地配置、Zotero 清单与论文反馈推送到 GitHub（不推送代码）';
  }

  if (state.errors.overview && !ov) {
    overviewStrip.replaceChildren(
      el('span', { class: 'ov-item', style: { color: 'var(--err)' }, title: state.errors.overview },
        el('span', { class: 'dot dot-err' }),
        el('span', { class: 'ov-text' }, '服务离线'),
      ),
    );
    return;
  }
  if (!ov) {
    overviewStrip.replaceChildren(el('span', { class: 'meta-muted' }, '正在读取本机状态…'));
    return;
  }

  const activeCount = Array.isArray(ov.active_jobs)
    ? ov.active_jobs.length
    : Number(ov.active_jobs || state.jobs.filter(isJobActive).length || 0);

  const items = [
    el('span', {
      class: 'ov-item mono',
      title: ov.sync_branch ? `本地 Git 分支（远端 ${ov.sync_branch}）` : '当前本地 Git 分支',
    },
      el('span', { class: `dot ${ov.branch ? (ov.dirty ? 'dot-warn' : 'dot-ok') : 'dot-muted'}` }),
      el('span', { class: 'ov-text' }, ov.branch || 'Git 未连接'),
    ),
  ];

  const lastAt = typeof ov.last_run === 'object' && ov.last_run !== null ? ov.last_run.at : ov.last_run;
  if (lastAt) {
    items.push(
      el('span', { class: 'ov-item num', title: `最近运行：${formatTime(lastAt)}` },
        el('span', { class: 'ov-text' }, `运行 ${formatTime(lastAt)}`),
      ),
    );
  }

  if (ov.manifest_at) {
    items.push(
      el('span', { class: 'ov-item num', title: `Zotero 清单导出：${formatTime(ov.manifest_at)}` },
        el('span', { class: 'ov-text' }, `Zotero ${formatTime(ov.manifest_at)}`),
      ),
    );
  }

  overviewStrip.replaceChildren(...items);

  if (activeCount > 0) {
    btnGlobalJobs.classList.remove('hidden');
    btnGlobalJobsText.textContent = `${activeCount} 个任务`;
  } else {
    btnGlobalJobs.classList.add('hidden');
  }
}

function updateNavBadges() {
  const papersBadge = document.getElementById('nav-badge-papers');
  const dlBadge = document.getElementById('nav-badge-downloads');
  const wlBadge = document.getElementById('nav-badge-watchlist');
  const cfgDot = document.getElementById('nav-badge-config');

  const unread = (state.papers && state.papers.length)
    ? state.papers.filter((p) => (p.inbox_state || 'active') === 'active' && !p.read).length
    : Number(state.overview?.counts?.unread || 0);
  if (unread > 0) {
    papersBadge.textContent = String(unread);
    papersBadge.classList.remove('hidden');
  } else {
    papersBadge.classList.add('hidden');
  }

  const activeJobs = (state.jobs || []).filter(isJobActive).length;
  if (activeJobs > 0) {
    dlBadge.textContent = String(activeJobs);
    dlBadge.classList.remove('hidden');
  } else {
    dlBadge.classList.add('hidden');
  }

  const wlCount = Array.isArray(state.watchlist?.papers) ? state.watchlist.papers.length : 0;
  if (wlCount > 0) {
    wlBadge.textContent = String(wlCount);
    wlBadge.classList.remove('hidden');
  } else {
    wlBadge.classList.add('hidden');
  }

  if (state.configDirty) cfgDot.classList.remove('hidden');
  else cfgDot.classList.add('hidden');

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === state.tab;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.classList.toggle('is-active', active);
  });

  if (topbarTitle) {
    topbarTitle.textContent = TAB_LABELS[state.tab] || 'Paper Radar';
  }
}

function renderGlobalBanner() {
  if (state.errors.overview) {
    globalBanner.className = 'banner banner-err';
    globalBanner.replaceChildren(
      el('span', null, `无法获取本机服务概览：${state.errors.overview}`),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => loadOverview(true) }, '重新连接'),
    );
    globalBanner.classList.remove('hidden');
  } else {
    globalBanner.classList.add('hidden');
    globalBanner.replaceChildren();
  }
}

function isUserTypingInView() {
  const active = document.activeElement;
  if (!active || !viewRoot.contains(active)) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
}

function rerender(fromBackgroundPoll = false) {
  renderOverview();
  updateNavBadges();
  renderGlobalBanner();

  if (fromBackgroundPoll && isUserTypingInView()) {
    return;
  }

  const ctx = { state, actions };
  if (state.tab === 'papers') renderPapersView(viewRoot, ctx);
  else if (state.tab === 'adhoc') renderAdhocView(viewRoot, ctx);
  else if (state.tab === 'downloads') renderDownloadsView(viewRoot, ctx);
  else if (state.tab === 'zotero') renderZoteroView(viewRoot, ctx);
  else if (state.tab === 'watchlist') renderWatchlistView(viewRoot, ctx);
  else if (state.tab === 'config') renderConfigView(viewRoot, ctx);
  else if (state.tab === 'settings') renderSettingsView(viewRoot, ctx);
  else if (state.tab === 'ops') renderOpsView(viewRoot, ctx);
}

// ---------- Data Loaders ----------

async function loadOverview(force = false) {
  if (state.loading.overview && !force) return;
  state.loading.overview = true;
  try {
    state.overview = await api.getOverview();
    state.errors.overview = null;
  } catch (err) {
    state.errors.overview = err.message;
  } finally {
    state.loading.overview = false;
    renderOverview();
    updateNavBadges();
    renderGlobalBanner();
  }
}

async function loadWorkspaces(force = false) {
  if (state.loading.workspaces && !force) return;
  state.loading.workspaces = true;
  try {
    state.workspaces = await api.getWorkspaces();
    state.errors.workspaces = null;
  } catch (err) {
    state.errors.workspaces = err.message;
  } finally {
    state.loading.workspaces = false;
    renderWorkspaceSelector();
    if (state.tab === 'settings') rerender(true);
  }
}

async function switchWorkspace(id) {
  if (!id) return;
  const activeId = state.workspaces?.active_id;
  if (id === activeId) return;

  if (state.configDirty && !window.confirm('当前研究方向有未保存修改，切换工作区将丢弃未保存内容，是否继续？')) {
    renderWorkspaceSelector();
    return;
  }

  if (workspaceSelect) workspaceSelect.disabled = true;
  try {
    const res = await api.postSwitchWorkspace(id);

    // Clear all workspace-scoped cached state
    state.papers = [];
    state.zotero = null;
    state.zoteroDraft = null;
    state.zoteroDirty = false;
    state.zoteroFilter = '';
    state.zoteroCollapsed = new Set();
    state.watchlist = null;
    state.config = null;
    state.configBase = null;
    state.configDraft = null;
    state.configRevision = undefined;
    state.configDirty = false;
    state.configValidation = null;
    state.configTopicDir = '';
    state.expandedTopicKeys = new Set();
    state.runs = null;
    state.githubCI = null;
    state.githubProxy = null;
    state.githubCron = null;
    state.githubAccounts = null;
    state.secrets = null;
    state.secretsDraft = {};
    state.evalCases = null;
    state.interestsProfile = null;
    state.downloadStats = null;
    state.downloadProviders = null;
    state.maintenanceStats = null;
    state.adhocList = null;
    state.adhocActiveId = null;
    state.adhocActive = null;
    state.adhocSelectedKeys = new Set();
    state.activePaperKey = null;
    state.lastCheckedPaperKey = null;
    state.selectedKeys = new Set();
    state.expandedPapers = new Set();
    state.expandedJobLogs = new Set();
    state.trackedActiveJobIds = new Set();
    state.errors = {};

    if (Array.isArray(res?.workspaces)) {
      state.workspaces = {
        active_id: res.active?.id || id,
        workspaces: res.workspaces,
      };
    }

    await Promise.allSettled([
      loadOverview(true),
      loadWorkspaces(true),
      loadPreferences(true),
      loadJobs(true),
      loadConfig(true),
    ]);

    navigate(state.tab, false);
    const label = res?.active?.name || id;
    toast(`已切换工作区：${label}`, 'ok');
  } catch (err) {
    toast(`切换工作区失败：${err.message}`, 'err');
    renderWorkspaceSelector();
  } finally {
    if (workspaceSelect) workspaceSelect.disabled = false;
  }
}

async function loadPreferences(force = false) {
  if (state.loading.preferences && !force) return;
  state.loading.preferences = true;
  try {
    const prefs = await api.getPreferences();
    if (prefs && typeof prefs === 'object') {
      state.preferences = { ...state.preferences, ...prefs };
      writeStoredDensity(state.preferences.inbox_density);
    }
    state.errors.preferences = null;
  } catch (err) {
    state.errors.preferences = err.message;
  } finally {
    state.loading.preferences = false;
    rerender(true);
  }
}

async function updatePreferences(patch) {
  if (!patch || typeof patch !== 'object') return;
  const prev = { ...state.preferences };
  state.preferences = { ...state.preferences, ...patch };
  if (patch.inbox_density) writeStoredDensity(patch.inbox_density);
  rerender();

  try {
    const saved = await api.putPreferences(patch);
    if (saved && typeof saved === 'object') {
      state.preferences = { ...state.preferences, ...saved };
      writeStoredDensity(state.preferences.inbox_density);
    }
    rerender(true);
  } catch (err) {
    state.preferences = prev;
    writeStoredDensity(prev.inbox_density);
    toast(`保存偏好失败：${err.message}`, 'err');
    rerender();
  }
}

async function loadPapers(force = false) {
  if (state.loading.papers && !force) return;
  state.loading.papers = true;
  if (!state.papers.length) rerender();
  try {
    const res = await api.getPapers();
    state.papers = Array.isArray(res.papers) ? res.papers : [];
    state.errors.papers = null;
  } catch (err) {
    state.errors.papers = err.message;
  } finally {
    state.loading.papers = false;
    rerender();
  }
}

async function loadJobs(force = false, fromPoll = false) {
  if (state.loading.jobs && !force) return;
  state.loading.jobs = true;
  try {
    const res = await api.getJobs();
    const list = Array.isArray(res.jobs) ? res.jobs : [];
    handleJobTransitions(list);
    state.jobs = list;
    state.errors.jobs = null;
  } catch (err) {
    state.errors.jobs = err.message;
  } finally {
    state.loading.jobs = false;
    rerender(fromPoll);
    ensurePolling();
  }
}

async function refreshSingleJob(id) {
  try {
    const job = await api.getJob(id);
    if (job && job.id) {
      const idx = state.jobs.findIndex((j) => j.id === job.id);
      if (idx >= 0) state.jobs[idx] = job;
      else state.jobs.unshift(job);
      handleJobTransitions(state.jobs);
      rerender();
    }
  } catch (err) {
    toast(`查询任务 ${id} 失败：${err.message}`, 'err');
  }
}

async function loadZotero(force = false) {
  if (state.loading.zotero && !force) return;
  state.loading.zotero = true;
  if (!state.zotero) rerender();
  try {
    const res = await api.getZoteroTree();
    state.zotero = res;
    if (!state.zoteroDirty || force) {
      const opts = res.options || {};
      state.zoteroDraft = {
        exclude: Array.isArray(opts.exclude) ? [...opts.exclude] : [],
        dedup_exclude: Array.isArray(opts.dedup_exclude) ? [...opts.dedup_exclude] : [],
        collection_topics: opts.collection_topics && typeof opts.collection_topics === 'object'
          ? deepClone(opts.collection_topics)
          : {},
        negative_collection_topics: opts.negative_collection_topics && typeof opts.negative_collection_topics === 'object'
          ? deepClone(opts.negative_collection_topics)
          : {},
        collection_roles: opts.collection_roles && typeof opts.collection_roles === 'object'
          ? deepClone(opts.collection_roles)
          : {},
        auto_sync_minutes: Number(opts.auto_sync_minutes ?? 0),
      };
      state.zoteroDirty = false;
    }
    state.errors.zotero = null;
  } catch (err) {
    state.errors.zotero = err.message;
  } finally {
    state.loading.zotero = false;
    rerender();
  }
}

async function loadWatchlist(force = false) {
  if (state.loading.watchlist && !force) return;
  state.loading.watchlist = true;
  if (!state.watchlist) rerender();
  try {
    state.watchlist = await api.getWatchlist();
    state.errors.watchlist = null;
  } catch (err) {
    state.errors.watchlist = err.message;
  } finally {
    state.loading.watchlist = false;
    rerender();
  }
}

async function loadConfig(force = false) {
  if (state.loading.config && !force) return;
  state.loading.config = true;
  if (!state.configDraft) rerender();
  try {
    const res = await api.getConfig();
    const cfg = res.config || {};
    state.config = cfg;
    state.configRevision = res.revision;
    if (!state.configDirty || force) {
      state.configBase = deepClone(cfg);
      state.configDraft = deepClone(cfg);
      state.configDirty = false;
    }
    state.errors.config = null;
  } catch (err) {
    state.errors.config = err.message;
  } finally {
    state.loading.config = false;
    rerender();
  }
}

async function loadInterestsProfile(force = false) {
  if (state.loading.interestsProfile && !force) return;
  state.loading.interestsProfile = true;
  if (!state.interestsProfile) rerender(true);
  try {
    state.interestsProfile = await api.getInterestsProfile();
    state.errors.interestsProfile = null;
  } catch (err) {
    state.errors.interestsProfile = err.message;
  } finally {
    state.loading.interestsProfile = false;
    rerender(true);
  }
}

async function loadDownloadStats(force = false) {
  if (state.loading.downloadStats && !force) return;
  state.loading.downloadStats = true;
  try {
    state.downloadStats = await api.getDownloadStats();
    state.errors.downloadStats = null;
  } catch (err) {
    state.errors.downloadStats = err.message;
  } finally {
    state.loading.downloadStats = false;
    rerender(true);
  }
}

async function loadDownloadProviders(force = false) {
  if (state.loading.downloadProviders && !force) return;
  state.loading.downloadProviders = true;
  try {
    state.downloadProviders = await api.getDownloadProviders();
    state.errors.downloadProviders = null;
  } catch (err) {
    state.errors.downloadProviders = err.message;
  } finally {
    state.loading.downloadProviders = false;
    rerender(true);
  }
}

async function loadGitHubAccounts(force = false) {
  if (state.loading.githubAccounts && !force) return;
  state.loading.githubAccounts = true;
  try {
    state.githubAccounts = await api.getGitHubAccounts();
    state.errors.githubAccounts = null;
  } catch (err) {
    state.errors.githubAccounts = err.message;
  } finally {
    state.loading.githubAccounts = false;
    rerender(true);
  }
}

async function loadMaintenanceStats(force = false) {
  if (state.loading.maintenanceStats && !force) return;
  state.loading.maintenanceStats = true;
  try {
    state.maintenanceStats = await api.getMaintenanceStats();
    state.errors.maintenanceStats = null;
  } catch (err) {
    state.errors.maintenanceStats = err.message;
  } finally {
    state.loading.maintenanceStats = false;
    rerender(true);
  }
}

async function loadAdhocList(force = false) {
  if (state.loading.adhocList && !force) return;
  state.loading.adhocList = true;
  if (!state.adhocList) rerender();
  try {
    const res = await api.getAdhocSearches();
    const list = Array.isArray(res?.searches) ? res.searches : (Array.isArray(res) ? res : []);
    state.adhocList = list;
    state.errors.adhocList = null;
    if (!state.adhocActiveId && list.length && list[0]?.id) {
      loadAdhocDetail(list[0].id);
    }
  } catch (err) {
    state.errors.adhocList = err.message;
  } finally {
    state.loading.adhocList = false;
    rerender();
  }
}

async function loadAdhocDetail(id) {
  if (!id) return;
  state.adhocActiveId = id;
  state.loading.adhocActive = true;
  rerender();
  try {
    state.adhocActive = await api.getAdhocSearch(id);
    state.errors.adhocActive = null;
  } catch (err) {
    state.errors.adhocActive = err.message;
  } finally {
    state.loading.adhocActive = false;
    rerender();
  }
}

async function loadRuns(force = false) {
  if (state.loading.runs && !force) return;
  state.loading.runs = true;
  try {
    const res = await api.getRuns();
    state.runs = Array.isArray(res.runs) ? res.runs : [];
    state.errors.runs = null;
  } catch (err) {
    state.errors.runs = err.message;
  } finally {
    state.loading.runs = false;
    rerender();
  }
}

async function loadGitHub() {
  if (state.loading.github) return;
  state.loading.github = true;
  rerender();
  const [ci, proxy] = await Promise.allSettled([api.getGitHubCI(), api.getGitHubProxy()]);
  if (ci.status === 'fulfilled') {
    state.githubCI = ci.value;
    state.errors.github = null;
  } else {
    state.errors.github = ci.reason.message;
  }
  if (proxy.status === 'fulfilled' && !state.githubProxy) state.githubProxy = proxy.value;
  state.loading.github = false;
  rerender(true);
}

async function loadSecrets(silent = false, refreshCloud = false) {
  if (!silent && !state.secrets) {
    state.loading.secrets = true;
    rerender();
  }
  const applyData = (data) => {
    state.secrets = data;
    state.errors.secrets = null;
    const vals = data.values || {};
    for (const [k, info] of Object.entries(vals)) {
      if (!info.secret && state.secretsDraft[k] === undefined) {
        state.secretsDraft[k] = info.value || '';
      }
    }
  };
  try {
    if (!state.secrets || !refreshCloud) {
      const fast = await api.getSecrets(false, false);
      applyData({
        ...fast,
        github_secrets: state.secrets?.github_secrets ?? null,
        github_repository: state.secrets?.github_repository ?? null,
        github_checked: Boolean(state.secrets?.github_checked && !refreshCloud),
      });
      state.loading.secrets = false;
      rerender(true);
    }
    if (!state.secrets?.github_checked || refreshCloud) {
      state.loading.secretsCloud = true;
      rerender(true);
      const full = await api.getSecrets(true, refreshCloud);
      applyData(full);
    }
  } catch (err) {
    if (!state.secrets) state.errors.secrets = err.message;
  } finally {
    state.loading.secrets = false;
    state.loading.secretsCloud = false;
    rerender(true);
  }
}

async function loadEvalCases() {
  try {
    state.evalCases = await api.getEvalCases();
    rerender(true);
  } catch (err) {
    toast(`加载自检样例失败：${err.message}`, 'err');
  }
}

// ---------- Workspace Management Modal ----------

function openWorkspaceModal() {
  if (!state.workspaces) loadWorkspaces(true);

  const list = Array.isArray(state.workspaces?.workspaces) ? state.workspaces.workspaces : [];
  let nameVal = '';
  let pathVal = '';
  let modeVal = 'local';
  let descVal = '';
  let initVal = true;

  const listContainer = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '16px' } },
    ...(list.length ? list.map((w) => el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '10px 12px',
        border: `1px solid ${w.is_active ? '#BFDBFE' : 'var(--border)'}`,
        borderRadius: 'var(--radius-md)',
        background: w.is_active ? 'var(--accent-soft)' : 'var(--surface-hover)',
      },
    },
      el('div', { style: { minWidth: '0', flex: '1' } },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          el('strong', { style: { fontSize: '13.5px' } }, w.name || w.id),
          el('span', { class: `badge ${w.mode === 'hybrid' ? 'badge-accent' : ''}` }, w.mode === 'hybrid' ? '云端协同' : '纯本地'),
          w.is_active ? el('span', { class: 'badge badge-ok' }, '当前') : null,
        ),
        el('div', { class: 'mono meta-muted', style: { fontSize: '11.5px', marginTop: '3px', overflowWrap: 'anywhere' } }, w.config_path),
      ),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: '0' } },
        !w.is_active ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          onclick: async () => {
            closeModal();
            await switchWorkspace(w.id);
          },
        }, '切换') : null,
        !w.is_active ? el('button', {
          type: 'button',
          class: 'btn btn-danger btn-xs',
          onclick: async () => {
            try {
              await api.deleteWorkspace(w.id);
              await loadWorkspaces(true);
              toast(`已移除工作区：${w.name}`, 'ok');
              openWorkspaceModal();
            } catch (err) {
              toast(`移除失败：${err.message}`, 'err');
            }
          },
        }, '移除') : null,
      ),
    )) : [el('p', { class: 'meta-muted' }, '暂无工作区记录')]),
  );

  const submitBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, '创建工作区');
  const form = el('div', { style: { borderTop: '1px solid var(--border)', paddingTop: '14px' } },
    el('h3', { style: { margin: '0 0 10px', fontSize: '13.5px', fontWeight: '600' } }, '新建工作区'),
    el('div', { class: 'grid-2' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '名称'),
        el('input', {
          type: 'text',
          class: 'input input-sm',
          placeholder: '例如：课题组 / 医疗方向',
          oninput: (e) => { nameVal = e.target.value; },
        }),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '运行模式'),
        el('select', {
          class: 'select select-sm',
          value: modeVal,
          onchange: (e) => { modeVal = e.target.value; },
        },
          el('option', { value: 'local' }, '纯本地'),
          el('option', { value: 'hybrid' }, '云端协同'),
        ),
      ),
    ),
    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, '配置文件路径'),
      el('input', {
        type: 'text',
        class: 'input input-sm mono',
        placeholder: '~/workspaces/lab/config.yaml',
        oninput: (e) => { pathVal = e.target.value; },
      }),
    ),
    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, '说明（可选）'),
      el('input', {
        type: 'text',
        class: 'input input-sm',
        placeholder: '工作区用途备注',
        oninput: (e) => { descVal = e.target.value; },
      }),
    ),
    el('label', { style: { display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', marginBottom: '12px', cursor: 'pointer' } },
      el('input', {
        type: 'checkbox',
        checked: initVal,
        onchange: (e) => { initVal = e.target.checked; },
      }),
      '路径不存在时自动初始化基础配置',
    ),
    submitBtn,
  );

  submitBtn.addEventListener('click', async () => {
    if (!nameVal.trim() || !pathVal.trim()) {
      toast('请填写名称和配置文件路径', 'warn');
      return;
    }
    submitBtn.disabled = true;
    try {
      const res = await api.postWorkspace({
        name: nameVal.trim(),
        config_path: pathVal.trim(),
        mode: modeVal,
        description: descVal.trim(),
        initialize: initVal,
      });
      await loadWorkspaces(true);
      toast(`已创建工作区：${res?.workspace?.name || nameVal.trim()}`, 'ok');
      if (res?.workspace?.id) {
        closeModal();
        await switchWorkspace(res.workspace.id);
      } else {
        openWorkspaceModal();
      }
    } catch (err) {
      toast(`创建失败：${err.message}`, 'err');
    } finally {
      submitBtn.disabled = false;
    }
  });

  const body = el('div', null, listContainer, form);
  const gotoSettingsBtn = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    onclick: () => {
      closeModal();
      state.settingsSubtab = 'workspaces';
      navigate('settings');
    },
  }, '在系统设置中管理');

  openModal('工作区管理', body, [gotoSettingsBtn]);
}

// ---------- Job Tracking & Completion Hooks ----------

function trackJobs(jobs) {
  for (const j of jobs) {
    if (!j || !j.id) continue;
    const idx = state.jobs.findIndex((x) => x.id === j.id);
    if (idx >= 0) state.jobs[idx] = j;
    else state.jobs.unshift(j);
    if (isJobActive(j)) state.trackedActiveJobIds.add(j.id);
  }
  rerender();
  ensurePolling();
}

function handleJobTransitions(latestJobs) {
  const byId = new Map(latestJobs.map((j) => [j.id, j]));
  let completedFetch = false;
  let completedZotero = false;
  let completedWatchlist = false;
  let completedRunOrGit = false;
  let completedAdhocId = null;

  for (const j of latestJobs) {
    if (isJobActive(j)) {
      state.trackedActiveJobIds.add(j.id);
    }
  }

  for (const id of Array.from(state.trackedActiveJobIds)) {
    const job = byId.get(id);
    if (!job || isJobActive(job)) continue;
    state.trackedActiveJobIds.delete(id);

    const st = String(job.status || '').toLowerCase();
    const ok = ['succeeded', 'success', 'completed', 'done', 'downloaded', 'open_access_downloaded'].includes(st);
    const item = job.kind === 'fetch' ? job.result?.items?.[0] : null;
    if (item?.status === 'carsi_waiting_user') {
      toast('需要校园网认证，登录后可在下载管理重试', 'warn');
    } else if (item?.status === 'no_authorized_pdf_found') {
      toast('未找到可下载的全文', 'warn');
    } else if (job.kind === 'github_ci' && ok && job.result?.submitted) {
      toast('GitHub 已接收运行请求', 'ok');
    } else {
      toast(ok ? `${jobKindLabel(job.kind)}已完成` : (job.error || `${jobKindLabel(job.kind)}失败`), ok ? 'ok' : 'warn');
    }

    if (['fetch', 'pdf_fetch'].includes(job.kind)) completedFetch = true;
    else if (job.kind === 'adhoc_search' && ok && job.result?.search_id) {
      completedAdhocId = job.result.search_id;
    }
    else if (job.kind === 'zotero_sync') completedZotero = true;
    else if (job.kind === 'watchlist_refresh') completedWatchlist = true;
    else if (job.kind === 'github_ci') {
      if (ok && job.result?.cron === state.githubCron) state.githubCron = null;
      loadGitHub();
    }
    else if (job.kind === 'github_secrets') {
      loadSecrets(true);
    }
    else if (['run', 'eval', 'git_pull', 'git_sync', 'schedule'].includes(job.kind)) completedRunOrGit = true;
  }

  if (completedFetch) {
    loadPapers(true);
    if (state.downloadStats !== null || state.tab === 'downloads') loadDownloadStats(true);
  }
  if (completedAdhocId) {
    loadAdhocList(true);
    loadAdhocDetail(completedAdhocId);
  }
  if (completedZotero) {
    loadOverview(true);
    if (state.tab === 'zotero') loadZotero();
  }
  if (completedWatchlist && state.watchlist) loadWatchlist(true);
  if (completedRunOrGit) {
    loadOverview(true);
    loadPapers(true);
    if (state.runs !== null || state.tab === 'ops' || state.tab === 'config') loadRuns(true);
  }
}

function ensurePolling() {
  const hasActive = state.jobs.some(isJobActive) || state.trackedActiveJobIds.size > 0;
  if (hasActive && !state.pollTimer) {
    state.pollTimer = setInterval(() => {
      loadJobs(true, true);
      loadOverview(true);
    }, 2000);
  } else if (!hasActive && state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

// ---------- Global Git Actions ----------

async function gitPull(code = false) {
  btnGlobalPull.disabled = true;
  try {
    const job = await api.postGitPull(code);
    trackJobs([job]);
    toast(code ? '已启动同步远端仓库代码与最新日报' : '已启动拉取云端日报与运行记录', 'ok');
  } catch (err) {
    toast(`拉取云端数据失败：${err.message}`, 'err');
  } finally {
    btnGlobalPull.disabled = false;
  }
}

async function gitSync() {
  btnGlobalSync.disabled = true;
  try {
    const job = await api.postGitSync();
    trackJobs([job]);
    toast('已启动推送配置与反馈到 GitHub', 'ok');
  } catch (err) {
    toast(`推送配置到云端失败：${err.message}`, 'err');
  } finally {
    btnGlobalSync.disabled = false;
  }
}

// ---------- Router & Init ----------

function navigate(tab, updateHash = true) {
  const next = VALID_TABS.has(tab) ? tab : 'papers';
  state.tab = next;
  setSidebarOpen(false);

  if (updateHash && window.location.hash !== `#${next}`) {
    window.location.hash = `#${next}`;
  }
  rerender();

  if (next === 'papers' && !state.papers.length) loadPapers();
  if (next === 'adhoc' && !state.adhocList) loadAdhocList();
  if (next === 'downloads') {
    loadJobs(true);
    loadDownloadStats(true);
    if (!state.downloadProviders) loadDownloadProviders();
  }
  if (next === 'watchlist' && !state.watchlist) loadWatchlist();
  if (next === 'config') {
    if (!state.configDraft) loadConfig();
    if (!state.interestsProfile) loadInterestsProfile();
    if (!state.evalCases) loadEvalCases();
    if (state.configSubtab === 'recall' && !state.runs) loadRuns();
  }
  if (next === 'zotero') {
    if (!state.zotero) loadZotero();
    if (!state.config) loadConfig();
  }
  if (next === 'ops') {
    loadGitHub();
    loadOverview(true);
    loadRuns(true);
    loadJobs(true);
    if (!state.configDraft) loadConfig();
    if (!state.evalCases) loadEvalCases();
  }
  if (next === 'settings') {
    if (!state.secrets) loadSecrets();
    if (!state.configDraft) loadConfig();
    if (!state.githubAccounts) loadGitHubAccounts();
    if (!state.maintenanceStats) loadMaintenanceStats();
    if (!state.workspaces) loadWorkspaces();
    loadPreferences();
  }
}

const actions = {
  rerender,
  navigate,
  toast,
  openModal,
  closeModal,
  topicLabel,
  updateNavBadges,
  setSidebarOpen,
  trackJobs,
  refreshSingleJob,
  loadOverview,
  loadWorkspaces,
  switchWorkspace,
  openWorkspaceModal,
  loadPreferences,
  updatePreferences,
  loadPapers,
  loadJobs,
  loadZotero,
  loadWatchlist,
  loadConfig,
  loadInterestsProfile,
  loadDownloadStats,
  loadDownloadProviders,
  loadGitHubAccounts,
  loadMaintenanceStats,
  loadAdhocList,
  loadAdhocDetail,
  loadRuns,
  loadGitHub,
  loadSecrets,
  loadEvalCases,
  gitPull,
  gitSync,
};

function bindGlobalEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.tab));
  });

  if (workspaceSelect) {
    workspaceSelect.addEventListener('change', (e) => {
      switchWorkspace(e.target.value);
    });
  }
  if (btnWorkspaceAdd) {
    btnWorkspaceAdd.addEventListener('click', openWorkspaceModal);
  }
  if (btnSidebarToggle) {
    btnSidebarToggle.addEventListener('click', () => setSidebarOpen(!state.sidebarOpen));
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
  }

  btnGlobalJobs.addEventListener('click', () => navigate('downloads'));
  btnGlobalPull.addEventListener('click', () => gitPull(false));
  btnGlobalSync.addEventListener('click', () => gitSync());

  modalCloseBtn.addEventListener('click', closeModal);
  modalBackdrop.addEventListener('close', closeModal);

  window.addEventListener('hashchange', () => {
    const h = window.location.hash.replace(/^#/, '');
    if (VALID_TABS.has(h) && h !== state.tab) {
      navigate(h, false);
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.configDirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.sidebarOpen) {
      setSidebarOpen(false);
      return;
    }
    if (modalBackdrop.open || e.isComposing) return;
    if (e.key === '/' && state.tab === 'papers') {
      const tag = document.activeElement?.tagName;
      if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) {
        const search = document.getElementById('paper-search-input');
        if (search) {
          e.preventDefault();
          search.focus();
        }
      }
    }
  });
}

function init() {
  bindGlobalEvents();
  const header = document.querySelector('.topbar');
  if (header) {
    new ResizeObserver(() => {
      const h = Math.ceil(header.getBoundingClientRect().height);
      document.documentElement.style.setProperty('--header-h', `${h}px`);
      document.documentElement.style.setProperty('--topbar-h', `${h}px`);
    }).observe(header);
  }
  const initialHash = window.location.hash.replace(/^#/, '');
  const initialTab = VALID_TABS.has(initialHash) ? initialHash : 'papers';

  navigate(initialTab, false);
  // Preload lightweight shared state so workspace, preferences, topic names, and job status work immediately
  loadOverview();
  loadWorkspaces();
  loadPreferences();
  loadJobs();
  loadConfig();
  loadWatchlist();
}

init();
