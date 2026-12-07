import {
  api, el, deepClone, formatTime, isJobActive, jobKindLabel,
} from './api.js';
import { renderPapersView } from './pages_papers.js';
import { renderDownloadsView, renderZoteroView, renderWatchlistView } from './pages_workspace.js';
import { renderConfigView, renderSettingsView, renderOpsView } from './pages_admin.js';

const VALID_TABS = new Set(['papers', 'downloads', 'zotero', 'watchlist', 'config', 'settings', 'ops']);

const state = {
  tab: 'papers',
  overview: null,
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
  configSubtab: 'topics',
  settingsSubtab: 'secrets',
  configTopicDir: '',
  expandedTopicKeys: new Set(),
  runs: null,
  githubCI: null,
  githubProxy: null,
  githubCron: null,
  secrets: null,
  secretsDraft: {},
  secretsSaving: false,
  feishuTesting: false,
  evalCases: null,
  moreFiltersOpen: false,

  // Page 1 state
  paperFilters: {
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
  paperLimit: 36,
  filtersOpen: !window.matchMedia('(max-width: 960px)').matches,
  expandedPapers: new Set(),
  expandAllAbstracts: false,

  // Page 2 / 6 state
  downloadFilter: 'all',
  downloadTargetsDraft: '',
  expandedJobLogs: new Set(),
  opsRunDays: '',

  // Async flags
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

function topicLabel(tid) {
  if (!tid) return '未分类';
  const topics = state.config?.topics;
  if (Array.isArray(topics)) {
    const found = topics.find((t) => t.id === tid);
    if (found && found.name) return found.name;
  }
  return tid;
}

function renderOverview() {
  const ov = state.overview;
  if (state.errors.overview && !ov) {
    overviewStrip.replaceChildren(
      el('span', { class: 'ov-item', style: { color: 'var(--err)' } },
        el('span', { class: 'dot dot-err' }),
        `服务离线：${state.errors.overview}`,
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
    el('span', { class: 'ov-item mono', title: ov.sync_branch ? `本地 Git 分支（远端 ${ov.sync_branch}）；详情见「运行与同步」` : '当前本地 Git 分支' },
      el('span', { class: `dot ${ov.dirty ? 'dot-warn' : 'dot-ok'}` }),
      ov.branch || 'Git 未连接',
    ),
  ];

  const lastAt = typeof ov.last_run === 'object' && ov.last_run !== null ? ov.last_run.at : ov.last_run;
  if (lastAt) {
    items.push(el('span', { class: 'ov-item num', title: '最近一次雷达运行时间' }, `最近运行 ${formatTime(lastAt)}`));
  }

  if (ov.manifest_at) {
    items.push(el('span', { class: 'ov-item num', title: '本地 Zotero 脱敏清单导出时间' }, `Zotero ${formatTime(ov.manifest_at)}`));
  }

  overviewStrip.replaceChildren(...items);

  if (activeCount > 0) {
    btnGlobalJobs.classList.remove('hidden');
    btnGlobalJobsText.textContent = `${activeCount} 个任务运行中`;
  } else {
    btnGlobalJobs.classList.add('hidden');
  }
}

function updateNavBadges() {
  const papersBadge = document.getElementById('nav-badge-papers');
  const dlBadge = document.getElementById('nav-badge-downloads');
  const wlBadge = document.getElementById('nav-badge-watchlist');
  const cfgDot = document.getElementById('nav-badge-config');

  const unread = (state.papers || []).filter((p) => !p.read).length;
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
  });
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
    renderGlobalBanner();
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
        collection_topics: opts.collection_topics && typeof opts.collection_topics === 'object'
          ? { ...opts.collection_topics }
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
    // Phase 1: instant local .env + Python/Git status (<10ms)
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
    // Phase 2: non-blocking GitHub Actions secrets check (cached 60s server-side)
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
      toast('需要校园网认证，登录后可在下载队列重试', 'warn');
    } else if (item?.status === 'no_authorized_pdf_found') {
      toast('未找到可下载的全文', 'warn');
    } else if (job.kind === 'github_ci' && ok && job.result?.submitted) {
      toast('GitHub 已接收运行请求', 'ok');
    } else {
      toast(ok ? `${jobKindLabel(job.kind)}已完成` : (job.error || `${jobKindLabel(job.kind)}失败`), ok ? 'ok' : 'warn');
    }

    if (['fetch', 'pdf_fetch'].includes(job.kind)) completedFetch = true;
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

  if (completedFetch) loadPapers(true);
  if (completedZotero) { loadOverview(true); if (state.tab === 'zotero') loadZotero(); }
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
  if (updateHash && window.location.hash !== `#${next}`) {
    window.location.hash = `#${next}`;
  }
  rerender();

  if (next === 'papers' && !state.papers.length) loadPapers();
  if (next === 'downloads') loadJobs(true);
  if (next === 'zotero') {
    if (!state.zotero) loadZotero();
    if (!state.config) loadConfig();
  }
  if (next === 'watchlist' && !state.watchlist) loadWatchlist();
  if (next === 'config') {
    if (!state.configDraft) loadConfig();
    if (state.configSubtab === 'recall' && !state.runs) loadRuns();
  }
  if (next === 'settings') {
    if (!state.secrets) loadSecrets();
    if (!state.configDraft) loadConfig();
  }
  if (next === 'ops') {
    loadGitHub();
    loadOverview(true);
    loadRuns(true);
    loadJobs(true);
    if (!state.evalCases) loadEvalCases();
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
  trackJobs,
  refreshSingleJob,
  loadOverview,
  loadPapers,
  loadJobs,
  loadZotero,
  loadWatchlist,
  loadConfig,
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
  new ResizeObserver(() => document.documentElement.style.setProperty('--header-h',
    `${Math.ceil(header.getBoundingClientRect().height)}px`)).observe(header);
  const initialHash = window.location.hash.replace(/^#/, '');
  const initialTab = VALID_TABS.has(initialHash) ? initialHash : 'papers';

  navigate(initialTab, false);
  // Preload lightweight shared state so topic names, watchlist badges, and job status work immediately
  loadOverview();
  loadJobs();
  loadConfig();
  loadWatchlist();
}

init();
