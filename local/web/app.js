import {
  api, el, setChildren, icon, deepClone, dateKey, formatTime, isJobActive, jobKindLabel, parseGitRepoLink,
} from './api.js';
import { renderPapersView, handlePapersKeydown } from './pages_papers.js';
import { renderAdhocView, handleAdhocKeydown } from './pages_adhoc.js';
import { renderDownloadsView, renderZoteroView, renderWatchlistView } from './pages_workspace.js';
import { handleSaveConfig, hasSecretChanges, renderConfigView, renderSettingsView, renderOpsView } from './pages_admin.js';

const VALID_TABS = new Set(['papers', 'adhoc', 'downloads', 'watchlist', 'config', 'zotero', 'ops', 'settings']);
const UPDATE_CHANNELS = ['stable', 'beta'];
const UPDATE_CHECK_INTERVAL = 12 * 60 * 60 * 1000;

const TAB_LABELS = {
  papers: '论文收件箱',
  adhoc: '主动检索',
  downloads: '下载与任务',
  watchlist: '追踪清单',
  config: '研究方向',
  zotero: 'Zotero',
  ops: '运行与计划',
  settings: '系统设置',
};

function readStorage(key, validValues, fallback) {
  try {
    const val = localStorage.getItem(key);
    return validValues.includes(val) ? val : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, val) {
  try {
    localStorage.setItem(key, String(val));
  } catch {
    // ignore storage failures
  }
}

const THEME_MODES = ['light', 'dark', 'system'];

function readThemePref() {
  return window.__prTheme ? window.__prTheme.readMode() : readStorage('pr_theme', THEME_MODES, 'system');
}

function applyThemePref(mode, persist = false) {
  if (window.__prTheme) {
    return persist ? window.__prTheme.setMode(mode) : window.__prTheme.applyTheme(mode);
  }
  const pref = THEME_MODES.includes(mode) ? mode : 'system';
  if (persist) writeStorage('pr_theme', pref);
  const dark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const resolved = pref === 'system' ? (dark ? 'dark' : 'light') : pref;
  document.documentElement.dataset.themePref = pref;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  return { pref, resolved };
}

const initialThemeState = applyThemePref(readThemePref(), false);

const state = {
  tab: 'papers',
  overview: null,
  workspaces: null,
  preferences: {
    inbox_density: readStorage('pr_inbox_density', ['compact', 'comfortable'], 'comfortable'),
    actor_name: '',
    feedback_scope: 'shared',
    default_notify: 'auto',
  },
  autostart: null,
  autostartBusy: false,
  autostartPromptShown: false,
  sidebarCollapsed: readStorage('pr_sidebar_collapsed', ['0', '1'], '0') === '1',
  theme: initialThemeState.pref,

  papers: [],
  papersLoaded: false,
  paperLoad: null,
  paperWorkspaceId: null,
  jobs: [],
  zotero: null,
  zoteroLoad: null,
  zoteroDraft: null,
  zoteroDirty: false,
  zoteroSyncing: false,
  zoteroFilter: '',
  zoteroCollapsed: new Set(),
  zoteroExcludeOpen: false,
  zoteroRowsLimit: 80,
  watchlist: null,
  watchExpandedCitations: new Set(),
  watchCitationLimits: {},
  watchPapersLimit: 20,
  watchAuthorsExpanded: false,
  watchFilter: '',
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
  updateChannel: readStorage('pr_update_channel', UPDATE_CHANNELS, 'stable'),
  updateCheck: null,
  changelog: null,
  changelogExpanded: false,
  updateCheckedAt: 0,
  updateCheckError: '',
  updateApplyError: '',
  updateRestartError: '',
  updateRequest: 0,
  codeUpdateResult: null,
  configTopicDir: '',
  expandedTopicKeys: new Set(),
  expandedProfileTopics: new Set(),
  expandedZoteroSeeds: new Set(),
  expandedProfileLists: new Set(),
  profileFeedbackLimits: {},
  profileDirFilter: '',
  profileQueryFilter: '',
  opsJobsExpanded: false,
  runsExpanded: false,
  runsLimit: 30,
  evalFailedExpanded: false,
  wsFilter: '',
  runs: null,
  githubCI: null,
  githubProxy: null,
  githubLoadedOnce: false,
  githubAccounts: null,
  secrets: null,
  secretsLoad: null,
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
  focusedPaperKey: null,
  lastCheckedPaperKey: null,
  paperRangeSelection: null,
  paperSelectionScope: null,
  pendingPaperKeys: new Set(),
  pendingPaperFeedback: new Set(),
  paperLimit: 50,
  expandedPapers: new Set(),

  // Ad-hoc search state
  adhocList: null,
  adhocActiveId: null,
  adhocActive: null,
  adhocFocusedKey: null,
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
  adhocExpandedAbstracts: new Set(),
  adhocHistoryExpanded: false,
  adhocHistoryFilter: '',

  // Interest / Downloads / Maintenance / Ops state
  interestsProfile: null,
  interestsProfileLoad: null,
  taskType: 'all',
  taskStatus: 'all',
  downloadSubtab: 'queue',
  jobsLimit: 20,
  downloadedFilesLimit: 30,
  downloadTargetsDraft: '',
  downloadedFilesQuery: '',
  downloadStats: null,
  maintenanceStats: null,
  expandedJobLogs: new Set(),
  opsRunDays: '',
  opsNotifyMode: '',

  // UI & Async flags
  sidebarOpen: false,
  loading: {},
  errors: {},
  trackedActiveJobIds: new Set(),
  pollTimer: null,
};

const appShell = document.getElementById('app-shell');
const viewRoot = document.getElementById('view-root');
const overviewStrip = document.getElementById('overview-strip');
const globalBanner = document.getElementById('global-banner');
const toastRegion = document.getElementById('toast-region');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
const modalFooter = document.getElementById('modal-footer');
const modalCloseBtn = document.getElementById('modal-close');
const contextMenuRoot = document.getElementById('context-menu-root');
const btnGlobalJobs = document.getElementById('btn-global-jobs');
const btnGlobalJobsText = document.getElementById('btn-global-jobs-text');
const btnShortcutsHelp = document.getElementById('btn-shortcuts-help');
const btnThemeToggle = document.getElementById('btn-theme-toggle');
const btnGlobalPull = document.getElementById('btn-global-pull');
const btnGlobalSync = document.getElementById('btn-global-sync');
const sidebarEl = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebar-backdrop');
const btnSidebarToggle = document.getElementById('btn-sidebar-toggle');
const sidebarModeTag = document.getElementById('sidebar-mode-tag');
const workspaceSelect = document.getElementById('workspace-select');
const btnWorkspaceAdd = document.getElementById('btn-workspace-add');
const topbarTitle = document.getElementById('topbar-title');
const topbarMeta = document.getElementById('topbar-meta');

let contextMenuTriggerEl = null;

function isNarrowViewport() {
  return window.matchMedia('(max-width: 960px)').matches;
}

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
  setTimeout(dismiss, kind === 'err' ? 7500 : 4200);
}

function openModal(title, bodyNode, footerButtons = [], { cancelLabel = '关闭', focusCancel = false } = {}) {
  closeContextMenu();
  modalTitle.textContent = title;
  setChildren(modalBody, bodyNode);
  if (footerButtons.length) {
    modalFooter.classList.remove('hidden');
    setChildren(modalFooter, ...footerButtons, el('button', {
      type: 'button',
      class: 'btn btn-secondary btn-sm',
      autofocus: focusCancel,
      onclick: closeModal,
    }, cancelLabel));
  } else {
    modalFooter.classList.add('hidden');
    setChildren(modalFooter);
  }
  if (!modalBackdrop.open) modalBackdrop.showModal();
}

function closeModal() {
  if (modalBackdrop.open) modalBackdrop.close();
  setChildren(modalBody);
  setChildren(modalFooter);
}

/* ---------- Floating Right-Click Context Menu ---------- */

function closeContextMenu(restoreFocus = false) {
  if (!contextMenuRoot || contextMenuRoot.classList.contains('hidden')) return;
  contextMenuRoot.classList.add('hidden');
  setChildren(contextMenuRoot);
  const trigger = contextMenuTriggerEl;
  contextMenuTriggerEl = null;
  if (restoreFocus && trigger && trigger.isConnected && typeof trigger.focus === 'function') {
    trigger.focus({ preventScroll: true });
  }
}

function openContextMenu(posOrEvent, items, triggerEl = null) {
  if (!contextMenuRoot || !Array.isArray(items) || !items.length) return;
  let x = 0;
  let y = 0;
  if (posOrEvent && typeof posOrEvent.preventDefault === 'function') {
    posOrEvent.preventDefault();
    posOrEvent.stopPropagation();
    if (posOrEvent.clientX || posOrEvent.clientY) {
      x = posOrEvent.clientX;
      y = posOrEvent.clientY;
    } else if (posOrEvent.currentTarget instanceof Element) {
      const r = posOrEvent.currentTarget.getBoundingClientRect();
      x = r.right - 8;
      y = r.bottom + 4;
    }
  } else if (posOrEvent && typeof posOrEvent === 'object') {
    x = Number(posOrEvent.x) || 0;
    y = Number(posOrEvent.y) || 0;
  }

  contextMenuTriggerEl = triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);

  const nodes = [];
  for (const item of items) {
    if (!item) continue;
    if (item.separator) {
      if (nodes.length > 0 && !nodes[nodes.length - 1].classList.contains('ctx-menu-sep')) {
        nodes.push(el('div', { class: 'ctx-menu-sep', role: 'separator' }));
      }
      continue;
    }
    const btn = el('button', {
      type: 'button',
      role: 'menuitem',
      class: `ctx-menu-item${item.danger ? ' is-danger' : ''}`,
      disabled: Boolean(item.disabled),
      onclick: (e) => {
        e.stopPropagation();
        closeContextMenu(false);
        if (typeof item.onClick === 'function') item.onClick();
      },
    },
      el('span', { class: 'ctx-menu-label' },
        item.icon ? icon(item.icon, 13) : null,
        el('span', null, item.label),
      ),
      item.hint ? el('span', { class: 'ctx-menu-hint' }, item.hint) : null,
    );
    nodes.push(btn);
  }
  if (nodes.length && nodes[nodes.length - 1].classList.contains('ctx-menu-sep')) {
    nodes.pop();
  }
  if (!nodes.length) return;

  setChildren(contextMenuRoot, nodes);
  contextMenuRoot.style.left = '0px';
  contextMenuRoot.style.top = '0px';
  contextMenuRoot.classList.remove('hidden');

  const rect = contextMenuRoot.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  contextMenuRoot.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
  contextMenuRoot.style.top = `${Math.max(8, Math.min(y, maxY))}px`;

  const firstItem = contextMenuRoot.querySelector('.ctx-menu-item:not(:disabled)');
  if (firstItem) firstItem.focus({ preventScroll: true });
}

/* ---------- Sidebar State (Desktop Collapse + Mobile Drawer) ---------- */

function syncSidebarAttrs() {
  const narrow = isNarrowViewport();
  if (appShell) {
    appShell.classList.toggle('is-sidebar-collapsed', !narrow && state.sidebarCollapsed);
  }
  if (sidebarEl) {
    sidebarEl.classList.toggle('is-open', narrow && state.sidebarOpen);
  }
  if (sidebarBackdrop) {
    const showBackdrop = narrow && state.sidebarOpen;
    sidebarBackdrop.classList.toggle('hidden', !showBackdrop);
    sidebarBackdrop.classList.toggle('is-open', showBackdrop);
  }
  if (btnSidebarToggle) {
    const expanded = narrow ? state.sidebarOpen : !state.sidebarCollapsed;
    btnSidebarToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    const label = narrow
      ? (expanded ? '关闭导航菜单' : '打开导航菜单')
      : (expanded ? '收起侧边栏 (⌘B)' : '展开侧边栏 (⌘B)');
    btnSidebarToggle.setAttribute('aria-label', label);
    btnSidebarToggle.title = label;
  }
}

function setSidebarOpen(open) {
  state.sidebarOpen = Boolean(open);
  syncSidebarAttrs();
}

function toggleSidebar() {
  if (isNarrowViewport()) {
    state.sidebarOpen = !state.sidebarOpen;
  } else {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    writeStorage('pr_sidebar_collapsed', state.sidebarCollapsed ? '1' : '0');
  }
  syncSidebarAttrs();
}

function syncThemeToggle() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const label = dark ? '浅色' : '深色';
  setChildren(btnThemeToggle, icon(dark ? 'sun' : 'moon', 15), el('span', { class: 'hide-narrow' }, label));
  btnThemeToggle.title = `切换到${label}模式`;
  btnThemeToggle.setAttribute('aria-label', btnThemeToggle.title);
  btnThemeToggle.classList.remove('hidden');
}

function setTheme(mode) {
  if (mode === state.theme) return;
  const apply = () => {
    state.theme = applyThemePref(mode, true).pref;
    syncThemeToggle();
    if (state.tab === 'settings' && state.settingsSubtab === 'storage') rerender();
  };
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reducedMotion && document.startViewTransition) document.startViewTransition(apply);
  else apply();
}

function openShortcutsModal() {
  const groups = [
    ['列表浏览与选择（收件箱 / 主动检索）', [
      ['上下移动焦点条目', '↑ / ↓ 或 K / J'],
      ['打开或收起当前论文详情', 'Enter'],
      ['勾选 / 取消勾选当前条目', 'Space 或 X'],
      ['连续多选区间', 'Shift + 点击 / Shift + ↑↓'],
      ['聚焦搜索框 / 退出搜索框', '/ 与 Esc'],
      ['打开条目右键菜单', '右键 或 ⋯ 按钮'],
    ]],
    ['收件箱多选', [
      ['切换勾选单篇', '⌘ + 点击 / Ctrl + 点击'],
      ['选择当前显示的论文（焦点在列表中）', '⌘A / Ctrl+A'],
      ['取消选择', 'Esc'],
    ]],
    ['单篇快捷动作（焦点在论文条目上）', [
      ['打开论文原文页', 'O'],
      ['下载或打开本地 PDF', 'P'],
      ['标记喜欢 / 撤销', 'L'],
      ['标记不感兴趣 / 撤销', 'D'],
      ['归档（或移回收件箱）并移至下一篇', 'E 或 A'],
      ['加入追踪清单', 'W'],
      ['复制 arXiv ID / DOI / 标题', 'C'],
    ]],
    ['全局导航', [
      ['收起 / 展开左侧导航栏', '⌘B / Ctrl+B'],
      ['页签组内方向键切换', '← / →（聚焦页签时）'],
      ['查看本快捷键说明', '?'],
    ]],
  ];

  const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    groups.map(([title, rows]) => el('div', null,
      el('div', { class: 'field-label', style: { marginBottom: '6px' } }, title),
      el('div', { class: 'shortcut-grid' },
        rows.map(([desc, keys]) => el('div', { class: 'shortcut-row' },
          el('span', null, desc),
          el('kbd', { class: 'kbd' }, keys),
        )),
      ),
    )),
  );
  openModal('键盘快捷键与操作说明', body);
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
    setChildren(workspaceSelect, el('option', { value: fallbackId, selected: true }, fallbackName));
    return;
  }

  setChildren(workspaceSelect,
    list.map((w) => el('option', {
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
        ? '当前为纯本地模式，可手动选择推送内容'
        : '一次推送配置、记录和选中的 GitHub Secrets';
  }

  if (state.errors.overview && !ov) {
    setChildren(overviewStrip,
      el('span', { class: 'ov-item', style: { color: 'var(--err)' }, title: state.errors.overview },
        el('span', { class: 'dot dot-err' }),
        el('span', { class: 'ov-text' }, '服务离线'),
      ),
    );
    return;
  }
  if (!ov) {
    setChildren(overviewStrip, el('span', { class: 'meta-muted' }, '正在读取本机状态…'));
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

  if (ov.version) {
    const updateAvailable = state.updateCheck?.available;
    const update = pendingCodeUpdate();
    const label = state.loading.restartConsole ? '重启中' : update?.dependencies_installed === false ? '依赖待安装'
      : update?.restart_required ? '待重启' : updateAvailable ? '有更新' : '';
    items.push(el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-xs overview-version',
      title: '版本与更新',
      onclick: () => {
        state.settingsSubtab = 'updates';
        navigate('settings');
      },
    }, `v${ov.version}`, label ? el('span', { class: 'badge badge-warn' }, label) : null));
  }

  setChildren(overviewStrip, items);

  if (activeCount > 0) {
    btnGlobalJobs.classList.remove('hidden');
    btnGlobalJobsText.textContent = `${activeCount} 个任务`;
  } else {
    btnGlobalJobs.classList.add('hidden');
  }
}

function computeTopbarMeta() {
  if (state.tab === 'papers') {
    const papers = Array.isArray(state.papers) ? state.papers : [];
    if (!papers.length) return '';
    let pending = 0;
    let latest = '';
    for (const p of papers) {
      if ((p.inbox_state || 'active') === 'active') pending += 1;
      const dk = p.pushed_date || dateKey(p.pushed_at);
      if (dk && dk > latest) latest = dk;
    }
    return `待处理 ${pending} 篇 · 共 ${papers.length} 篇${latest ? ` · 最新 ${latest}` : ''}`;
  }
  if (state.tab === 'adhoc') {
    const list = Array.isArray(state.adhocList) ? state.adhocList : null;
    return list ? `历史检索 ${list.length} 条` : '';
  }
  if (state.tab === 'downloads') {
    const files = state.downloadStats?.files;
    const dir = state.downloadStats?.dir;
    const parts = [];
    if (Array.isArray(files)) parts.push(`本地 PDF ${files.length} 篇`);
    if (dir) parts.push(dir);
    return parts.join(' · ');
  }
  if (state.tab === 'watchlist') {
    if (!state.watchlist) return '';
    const pCount = Array.isArray(state.watchlist.papers) ? state.watchlist.papers.length : 0;
    const aCount = Array.isArray(state.watchlist.authors) ? state.watchlist.authors.length : 0;
    return `论文 ${pCount} 篇 · 学者 ${aCount} 位`;
  }
  if (state.tab === 'config') {
    const count = Array.isArray(state.configDraft?.topics) ? state.configDraft.topics.length : null;
    const parts = [];
    if (count !== null) parts.push(`${count} 个子方向`);
    if (state.configDirty) parts.push('有未保存更改');
    return parts.join(' · ');
  }
  if (state.tab === 'zotero') {
    const cols = Array.isArray(state.zotero?.collections) ? state.zotero.collections.length : null;
    const parts = [];
    if (cols !== null) parts.push(`${cols} 个集合`);
    if (state.zoteroDirty) parts.push('未同步更改');
    return parts.join(' · ');
  }
  if (state.tab === 'settings') {
    return state.overview?.workspace?.name || '';
  }
  return '';
}

function renderSaveNotice() {
  const bar = document.getElementById('save-notice');
  if (!bar) return;
  const overview = state.overview;
  const connected = Boolean(overview?.remote_url);
  const secretsPage = state.tab === 'settings' && state.settingsSubtab === 'secrets';
  const pushing = state.jobs.some(j => j.kind === 'git_sync' && isJobActive(j));
  const syncing = state.jobs.some(j => j.kind === 'github_secrets' && isJobActive(j));
  const oldServer = overview && !Object.hasOwn(overview, 'config_pending');
  const configPending = overview?.config_pending ?? state.legacyConfigPending;
  const pending = connected && (configPending || overview.feedback_pending);
  const secretChanges = hasSecretChanges(state);
  btnGlobalSync?.classList.toggle('needs-push', Boolean(pending || (connected && overview.secrets_pending)));
  const rows = [];
  const add = (text, label, onClick, disabled = false) => {
    rows.push({ text, label, onClick, disabled });
  };
  if (oldServer && !state.configDirty && !secretChanges && !state.zoteroDirty && !pending) {
    const blocked = state.loading.restartConsole || overview.active_jobs > 0 || !overview.restart_supported;
    add(state.updateRestartError || '后台版本较旧，重启控制台后可持续跟踪待推送的改动',
      state.loading.restartConsole ? '重启中…' : '重启控制台', restartConsole, blocked);
  }
  if (state.configDirty) {
    add(connected ? '配置有改动，保存后可推送到云端' : '配置尚未保存',
      '保存配置', () => handleSaveConfig({ state, actions }), state.configBusy);
  }
  if (secretsPage && secretChanges) {
    add('密钥与接口设置有改动，请先保存到本机', '保存到本机',
      () => document.getElementById('save-local-secrets')?.click(), state.secretsSaving);
  }
  const waiting = [];
  if (pending && !state.configDirty) waiting.push(overview.feedback_pending ? (configPending ? '配置和反馈' : '反馈') : '配置');
  if (connected && overview.secrets_pending && !secretChanges) waiting.push('密钥与接口设置');
  if (waiting.length) {
    add(waiting.join('、') + '已保存到本机，云端待更新' + (oldServer ? '，请重启控制台' : ''),
      pushing || syncing ? '推送中…' : '推送到云端', showCloudPush, pushing || syncing);
  }
  // Avoid replacing focused buttons during background polling and typing.
  const signature = JSON.stringify(rows);
  if (bar.dataset.signature === signature) return;
  bar.dataset.signature = signature;
  bar.classList.toggle('hidden', !rows.length);
  setChildren(bar, rows.map(({ text, label, onClick, disabled }) =>
    el('div', { class: 'save-notice-row' }, el('span', null, text),
      el('button', { class: 'btn btn-secondary btn-xs', type: 'button', disabled, onclick: onClick }, label))));
}

function updateNavBadges() {
  renderSaveNotice();
  const papersBadge = document.getElementById('nav-badge-papers');
  const dlBadge = document.getElementById('nav-badge-downloads');
  const wlBadge = document.getElementById('nav-badge-watchlist');
  const cfgDot = document.getElementById('nav-badge-config');
  const zotDot = document.getElementById('nav-badge-zotero');

  const pending = state.papersLoaded
    ? state.papers.filter((p) => (p.inbox_state || 'active') === 'active').length
    : Number(state.overview?.counts?.active || 0);
  if (pending > 0) {
    papersBadge.textContent = String(pending);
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

  if (cfgDot) cfgDot.classList.toggle('hidden', !state.configDirty);
  if (zotDot) zotDot.classList.toggle('hidden', !state.zoteroDirty);

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === state.tab;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.classList.toggle('is-active', active);
  });

  if (topbarTitle) {
    topbarTitle.textContent = TAB_LABELS[state.tab] || 'Paper Radar';
  }
  if (topbarMeta) {
    topbarMeta.textContent = computeTopbarMeta();
  }
}

function renderGlobalBanner() {
  if (state.errors.overview) {
    globalBanner.className = 'banner banner-err';
    setChildren(globalBanner,
      el('span', null, `无法获取本机服务概览：${state.errors.overview}`),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => loadOverview(true) }, '重新连接'),
    );
    globalBanner.classList.remove('hidden');
  } else {
    globalBanner.classList.add('hidden');
    setChildren(globalBanner);
  }
}

function isUserInteractingWithControl() {
  const active = document.activeElement;
  if (!active || !viewRoot.contains(active)) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
}

function captureFocusSnapshot() {
  const active = document.activeElement;
  if (!active || !viewRoot.contains(active) || !(active instanceof HTMLElement)) return null;
  const snap = {
    id: active.id || '',
    rowKey: '',
    isRowItself: active.classList.contains('paper-row'),
    selStart: null,
    selEnd: null,
  };
  const row = active.closest('.paper-row');
  if (row && row.dataset.key) {
    snap.rowKey = row.dataset.key;
  }
  if (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') {
    try {
      snap.selStart = active.selectionStart;
      snap.selEnd = active.selectionEnd;
    } catch {
      // ignore non-selectable input types
    }
  }
  return snap;
}

function restoreFocusSnapshot(snap) {
  if (!snap) return;
  let target = null;
  if (snap.id) {
    target = document.getElementById(snap.id);
  } else if (snap.isRowItself && snap.rowKey) {
    target = viewRoot.querySelector(`.paper-row[data-key="${CSS.escape(snap.rowKey)}"]`);
  }
  if (target && target instanceof HTMLElement && document.activeElement !== target) {
    target.focus({ preventScroll: true });
    if (snap.selStart !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      try {
        target.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart);
      } catch {
        // ignore
      }
    }
  }
}

function rerender(fromBackgroundPoll = false) {
  renderOverview();
  updateNavBadges();
  renderGlobalBanner();

  if (fromBackgroundPoll && (isUserInteractingWithControl() || (contextMenuRoot && !contextMenuRoot.classList.contains('hidden')))) {
    return;
  }

  const focusSnap = captureFocusSnapshot();

  const ctx = { state, actions };
  if (state.tab === 'papers') renderPapersView(viewRoot, ctx);
  else if (state.tab === 'adhoc') renderAdhocView(viewRoot, ctx);
  else if (state.tab === 'downloads') renderDownloadsView(viewRoot, ctx);
  else if (state.tab === 'zotero') renderZoteroView(viewRoot, ctx);
  else if (state.tab === 'watchlist') renderWatchlistView(viewRoot, ctx);
  else if (state.tab === 'config') renderConfigView(viewRoot, ctx);
  else if (state.tab === 'settings') renderSettingsView(viewRoot, ctx);
  else if (state.tab === 'ops') renderOpsView(viewRoot, ctx);

  updateNavBadges();

  restoreFocusSnapshot(focusSnap);
}

// ---------- Data Loaders ----------

async function loadOverview(force = false) {
  if (state.loading.overview && !force) return;
  state.loading.overview = true;
  const request = state.overviewRequest = Symbol();
  try {
    const overview = await api.getOverview();
    if (request !== state.overviewRequest) return;
    state.overview = overview;
    state.errors.overview = null;
  } catch (err) {
    if (request === state.overviewRequest) state.errors.overview = err.message;
  } finally {
    if (request !== state.overviewRequest) return;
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

function resetWorkspaceScopedState() {
  state.overview = null;
  state.papers = [];
  state.papersLoaded = false;
  state.paperLoad = null;
  state.paperWorkspaceId = null;
  state.loading.papers = false;
  state.zotero = null;
  state.zoteroLoad = null;
  state.loading.zotero = false;
  state.zoteroDraft = null;
  state.zoteroDirty = false;
  state.zoteroFilter = '';
  state.zoteroCollapsed = new Set();
  state.zoteroExcludeOpen = false;
  state.zoteroRowsLimit = 80;
  state.watchlist = null;
  state.watchExpandedCitations = new Set();
  state.watchCitationLimits = {};
  state.watchPapersLimit = 20;
  state.watchAuthorsExpanded = false;
  state.watchFilter = '';
  state.watchAddForm = { advanced: false, quick: '', title: '', doi: '', arxiv_id: '', openalex_id: '' };
  state.watchAuthorInput = '';
  state.config = null;
  state.configBase = null;
  state.configDraft = null;
  state.configLoad = null;
  state.jobsLoad = null;
  state.legacyConfigPending = false;
  state.configRevision = undefined;
  state.configDirty = false;
  state.configValidation = null;
  state.configTopicDir = '';
  state.expandedTopicKeys = new Set();
  state.expandedProfileTopics = new Set();
  state.expandedZoteroSeeds = new Set();
  state.expandedProfileLists = new Set();
  state.profileFeedbackLimits = {};
  state.profileDirFilter = '';
  state.profileQueryFilter = '';
  state.opsJobsExpanded = false;
  state.runsExpanded = false;
  state.runsLimit = 30;
  state.evalFailedExpanded = false;
  state.jobsLimit = 20;
  state.downloadedFilesLimit = 30;
  state.adhocHistoryExpanded = false;
  state.adhocHistoryFilter = '';
  state.runs = null;
  state.githubCI = null;
  state.githubProxy = null;
  state.githubLoadedOnce = false;
  state.proxyDraft = null;
  state.githubAccounts = null;
  state.ghAccountDraft = undefined;
  state.secrets = null;
  state.secretsLoad = null;
  state.secretsDraft = {};
  state.secretsSaving = false;
  state.loading.secrets = false;
  state.loading.secretsCloud = false;
  state.evalCases = null;
  state.interestsProfile = null;
  state.interestsProfileLoad = null;
  state.loading.interestsProfile = false;
  state.downloadStats = null;
  state.downloadTargetsDraft = '';
  state.downloadedFilesQuery = '';
  state.maintenanceStats = null;
  state.prefsDraft = null;
  state.opsNotifyMode = '';
  state.newWorkspaceForm = null;
  state.adhocList = null;
  state.adhocActiveId = null;
  state.adhocActive = null;
  state.adhocFocusedKey = null;
  state.adhocSelectedKeys = new Set();
  state.adhocExpandedAbstracts = new Set();
  state.focusedPaperKey = null;
  state.lastCheckedPaperKey = null;
  state.paperRangeSelection = null;
  state.paperSelectionScope = null;
  state.pendingPaperKeys = new Set();
  state.pendingPaperFeedback = new Set();
  state.selectedKeys = new Set();
  state.expandedPapers = new Set();
  state.expandedJobLogs = new Set();
  state.trackedActiveJobIds = new Set();
  state.errors = {};
}

async function switchWorkspace(id) {
  if (!id) return;
  const activeId = state.workspaces?.active_id;
  if (id === activeId) return;

  if ((state.configDirty || state.zoteroDirty || hasSecretChanges(state)) && !window.confirm('当前有未保存的配置、密钥或 Zotero 映射更改，切换工作区将丢弃未保存内容，是否继续？')) {
    renderWorkspaceSelector();
    return;
  }

  if (workspaceSelect) workspaceSelect.disabled = true;
  try {
    const res = await api.postSwitchWorkspace(id);
    resetWorkspaceScopedState();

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
      loadAutostart(true),
      loadJobs(true, true),
      loadConfig(true, true),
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

async function loadAutostart(force = false) {
  if (state.loading.autostart && !force) return;
  state.loading.autostart = true;
  try {
    const data = await api.getAutostart();
    state.autostart = data && typeof data === 'object' ? data : null;
    state.errors.autostart = null;
    if (!force) maybePromptAutostart();
  } catch (err) {
    state.errors.autostart = err.message;
  } finally {
    state.loading.autostart = false;
    rerender(true);
  }
}

async function setAutostart(enabled) {
  if (state.autostartBusy) return null;
  state.autostartBusy = true;
  rerender();
  try {
    const data = await api.postAutostart(Boolean(enabled));
    state.autostart = data && typeof data === 'object' ? data : state.autostart;
    state.errors.autostart = null;
    state.autostartPromptShown = true;
    toast(enabled ? '已开启登录后自动启动控制台' : '已关闭登录后自动启动控制台', 'ok');
    return data;
  } catch (err) {
    state.errors.autostart = err.message;
    toast(`${enabled ? '开启' : '关闭'}开机自启失败：${err.message}`, 'err');
    return null;
  } finally {
    state.autostartBusy = false;
    rerender(true);
  }
}

async function dismissAutostartPrompt() {
  state.autostartPromptShown = true;
  try {
    const data = await api.dismissAutostartPrompt();
    if (data && typeof data === 'object') state.autostart = data;
  } catch {
    // Keep dismissed for current session even if persistence fails.
  }
}

function maybePromptAutostart() {
  const info = state.autostart;
  if (!info || !info.supported || info.enabled || info.prompted || info.error) return;
  if (state.autostartPromptShown || modalBackdrop.open) return;
  state.autostartPromptShown = true;

  let shouldEnable = true;
  const checkbox = el('input', {
    id: 'autostart-prompt-checkbox',
    type: 'checkbox',
    checked: true,
    onchange: (e) => { shouldEnable = Boolean(e.target.checked); },
  });
  const body = el('div', { class: 'panel-stack' },
    el('p', { style: { margin: '0', lineHeight: '1.6' } },
      '是否要在登录 Windows 时，在后台自动启动 Paper Radar 本机控制台？'),
    el('label', {
      for: 'autostart-prompt-checkbox',
      style: { display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer', padding: '10px 12px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)', background: 'var(--surface-2)' },
    },
      checkbox,
      el('span', { style: { lineHeight: '1.5' } },
        el('strong', null, '登录 Windows 时自动启动控制台'),
        el('span', { class: 'field-hint', style: { display: 'block', marginTop: '2px' } },
          '使用当前 Python 环境和当前工作空间，不会弹出命令行窗口；之后可随时在「系统设置 → 存储与偏好」修改。'),
      ),
    ),
    info.config_path
      ? el('p', { class: 'meta-muted mono', style: { margin: '0', fontSize: '12px', wordBreak: 'break-all' } }, `工作空间配置：${info.config_path}`)
      : null,
  );
  const confirmBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    onclick: async () => {
      confirmBtn.disabled = true;
      if (shouldEnable) {
        await setAutostart(true);
      } else {
        await dismissAutostartPrompt();
      }
      closeModal();
    },
  }, '确认');
  const laterBtn = el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm',
    onclick: async () => {
      await dismissAutostartPrompt();
      closeModal();
    },
  }, '暂不设置');
  openModal('开机自动启动设置', body, [confirmBtn, laterBtn], { cancelLabel: '稍后再说' });
}

async function loadPreferences(force = false) {
  if (state.loading.preferences && !force) return;
  state.loading.preferences = true;
  try {
    const prefs = await api.getPreferences();
    if (prefs && typeof prefs === 'object') {
      state.preferences = { ...state.preferences, ...prefs };
      if (state.prefsDraft) state.prefsDraft = { ...state.preferences };
      writeStorage('pr_inbox_density', state.preferences.inbox_density);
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
  if (state.prefsDraft) state.prefsDraft = { ...state.prefsDraft, ...patch };
  if (patch.inbox_density) writeStorage('pr_inbox_density', patch.inbox_density);
  rerender();

  try {
    const saved = await api.putPreferences(patch);
    if (saved && typeof saved === 'object') {
      state.preferences = { ...state.preferences, ...saved };
      if (state.prefsDraft) state.prefsDraft = { ...state.prefsDraft, ...saved };
      writeStorage('pr_inbox_density', state.preferences.inbox_density);
    }
    rerender(true);
  } catch (err) {
    state.preferences = prev;
    if (state.prefsDraft) state.prefsDraft = { ...prev };
    writeStorage('pr_inbox_density', prev.inbox_density);
    toast(`保存偏好失败：${err.message}`, 'err');
    rerender();
  }
}

async function loadPapers(force = false, fromPoll = false) {
  if (state.loading.papers && !force) return;
  const request = {};
  state.paperLoad = request;
  state.loading.papers = true;
  if (!state.papers.length) rerender(fromPoll);
  try {
    const res = await api.getPapers();
    if (state.paperLoad !== request) return;
    state.papers = Array.isArray(res.papers) ? res.papers : [];
    state.papersLoaded = true;
    state.paperWorkspaceId = res.workspace_id;
    const validKeys = new Set(state.papers.map((p) => p.key));
    for (const k of Array.from(state.selectedKeys)) {
      if (!validKeys.has(k)) state.selectedKeys.delete(k);
    }
    state.errors.papers = null;
  } catch (err) {
    if (state.paperLoad === request) state.errors.papers = err.message;
  } finally {
    if (state.paperLoad === request) {
      state.loading.papers = false;
      rerender(fromPoll);
    }
  }
}

async function loadJobs(force = false, fromPoll = false) {
  if (state.loading.jobs && !force) return;
  const request = state.jobsLoad = Symbol();
  state.loading.jobs = true;
  try {
    const res = await api.getJobs();
    if (state.jobsLoad !== request) return;
    const list = Array.isArray(res.jobs) ? res.jobs : [];
    handleJobTransitions(list);
    state.jobs = list;
    state.errors.jobs = null;
  } catch (err) {
    if (state.jobsLoad === request) state.errors.jobs = err.message;
  } finally {
    if (state.jobsLoad !== request) return;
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

async function loadZotero(force = false, fromPoll = false) {
  if (state.loading.zotero && !force) return;
  const request = Symbol();
  state.zoteroLoad = request;
  state.loading.zotero = true;
  if (!state.zotero) rerender(fromPoll);
  try {
    const res = await api.getZoteroTree();
    if (state.zoteroLoad !== request) return;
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
    if (state.zoteroLoad === request) state.errors.zotero = err.message;
  } finally {
    if (state.zoteroLoad === request) {
      state.zoteroLoad = null;
      state.loading.zotero = false;
      rerender(fromPoll);
    }
  }
}

function invalidateZotero() {
  state.zotero = null;
  state.zoteroLoad = null;
  state.loading.zotero = false;
  if (state.tab === 'zotero') loadZotero();
  if (state.interestsProfile || state.loading.interestsProfile) loadInterestsProfile(true);
}

async function loadWatchlist(force = false, fromPoll = false) {
  if (state.loading.watchlist && !force) return;
  state.loading.watchlist = true;
  if (!state.watchlist) rerender(fromPoll);
  try {
    state.watchlist = await api.getWatchlist();
    state.errors.watchlist = null;
  } catch (err) {
    state.errors.watchlist = err.message;
  } finally {
    state.loading.watchlist = false;
    rerender(fromPoll);
  }
}

async function loadConfig(force = false, fromPoll = false) {
  if (state.loading.config && !force) return;
  const request = state.configLoad = Symbol();
  const revision = state.configRevision;
  state.loading.config = true;
  if (!state.configDraft) rerender(fromPoll);
  try {
    const res = await api.getConfig();
    if (state.configLoad !== request || revision !== state.configRevision || state.configBusy) return;
    const cfg = res.config || {};
    state.config = cfg;
    // A watchlist edit changes the file revision without changing editable fields.
    // Never advance a draft past conflicting changes to those fields.
    if (!state.configDirty || JSON.stringify(state.configBase) === JSON.stringify(cfg)) {
      state.configRevision = res.revision;
    }
    if (!state.configDirty) {
      state.configBase = deepClone(cfg);
      state.configDraft = deepClone(cfg);
      state.configDirty = false;
    }
    state.errors.config = null;
  } catch (err) {
    if (state.configLoad === request) state.errors.config = err.message;
  } finally {
    if (state.configLoad !== request) return;
    state.loading.config = false;
    rerender(fromPoll);
  }
}

async function loadInterestsProfile(force = false) {
  if (state.loading.interestsProfile && !force) return;
  const request = Symbol();
  state.interestsProfileLoad = request;
  state.loading.interestsProfile = true;
  if (!state.interestsProfile) rerender(true);
  try {
    const profile = await api.getInterestsProfile();
    if (state.interestsProfileLoad !== request) return;
    state.interestsProfile = profile;
    state.errors.interestsProfile = null;
  } catch (err) {
    if (state.interestsProfileLoad === request) state.errors.interestsProfile = err.message;
  } finally {
    if (state.interestsProfileLoad === request) {
      state.interestsProfileLoad = null;
      state.loading.interestsProfile = false;
      rerender(true);
    }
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

async function loadAdhocList(force = false, fromPoll = false) {
  if (state.loading.adhocList && !force) return;
  state.loading.adhocList = true;
  if (!state.adhocList) rerender(fromPoll);
  try {
    const res = await api.getAdhocSearches();
    const list = Array.isArray(res?.searches) ? res.searches : (Array.isArray(res) ? res : []);
    state.adhocList = list;
    state.errors.adhocList = null;
    if (!state.adhocActiveId && list.length && list[0]?.id) {
      loadAdhocDetail(list[0].id, fromPoll);
    }
  } catch (err) {
    state.errors.adhocList = err.message;
  } finally {
    state.loading.adhocList = false;
    rerender(fromPoll);
  }
}

async function loadAdhocDetail(id, fromPoll = false) {
  if (!id) return;
  state.adhocActiveId = id;
  state.loading.adhocActive = true;
  rerender(fromPoll);
  try {
    state.adhocActive = await api.getAdhocSearch(id);
    state.errors.adhocActive = null;
  } catch (err) {
    state.errors.adhocActive = err.message;
  } finally {
    state.loading.adhocActive = false;
    rerender(fromPoll);
  }
}

async function loadRuns(force = false, fromPoll = false) {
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
    rerender(fromPoll);
  }
}

async function loadGitHub(force = false) {
  if (state.loading.github && !force) return;
  state.loading.github = true;
  rerender(true);
  const [ci, proxy] = await Promise.allSettled([api.getGitHubCI(), api.getGitHubProxy()]);
  if (ci.status === 'fulfilled') {
    state.githubCI = ci.value;
    state.errors.github = null;
  } else {
    state.errors.github = ci.reason?.message || '读取失败';
  }
  if (proxy.status === 'fulfilled') {
    state.githubProxy = proxy.value;
    state.errors.githubProxy = null;
  } else {
    state.errors.githubProxy = proxy.reason?.message || '读取代理配置失败';
  }
  state.githubLoadedOnce = true;
  state.loading.github = false;
  rerender(true);
}

function combineSecretStatus(local, cloud) {
  return {
    ...local,
    github_checked: Boolean(cloud?.github_checked),
    github_repository: cloud?.github_repository ?? null,
    github_secrets: cloud?.github_secrets ?? null,
    github_secrets_error: cloud?.github_secrets_error ?? null,
    readiness: {
      ...local.readiness,
      gh_authed: Boolean(cloud?.readiness?.gh_authed && local.readiness?.gh_installed && local.readiness?.git_ok),
    },
  };
}

function applyLocalSecrets(data) {
  state.secrets = combineSecretStatus(data, state.secrets);
  state.errors.secrets = null;
}

async function loadSecrets(silent = false, refreshCloud = false) {
  const draft = state.secretsDraft;
  const previous = state.secrets;
  const request = Symbol();
  state.secretsLoad = request;
  const isCurrent = () => state.secretsLoad === request && state.secretsDraft === draft;
  if (!silent && !state.secrets) {
    state.loading.secrets = true;
    rerender(true);
  }
  try {
    const fast = await api.getSecrets(false, false);
    if (!isCurrent()) return;
    if (state.secrets === previous) {
      applyLocalSecrets(fast);
      for (const [key, info] of Object.entries(fast.values || {})) {
        if (key !== 'ZOTERO_ID' && !info.secret && draft[key] === undefined) {
          draft[key] = info.value || '';
        }
      }
    }
    state.loading.secrets = false;
    rerender(true);
    if (!state.secrets?.github_checked || refreshCloud) {
      state.loading.secretsCloud = true;
      rerender(true);
      const full = await api.getSecrets(true, refreshCloud);
      if (!isCurrent()) return;
      // A cloud lookup can finish after a newer local save.
      state.secrets = combineSecretStatus(state.secrets ?? full, full);
      state.errors.secrets = null;
    }
  } catch (err) {
    if (isCurrent() && !state.secrets) state.errors.secrets = err.message;
  } finally {
    if (isCurrent()) {
      state.secretsLoad = null;
      state.loading.secrets = false;
      state.loading.secretsCloud = false;
      rerender(true);
    }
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

function openWorkspaceModal(preservedDraft = null) {
  if (!state.workspaces) loadWorkspaces(true);

  const list = Array.isArray(state.workspaces?.workspaces) ? state.workspaces.workspaces : [];
  const draft = preservedDraft || {
    name: '',
    path: '',
    mode: 'local',
    desc: '',
    init: true,
  };

  const modeInfo = (mode) => {
    if (mode === 'hybrid') return { label: '本地 + 云端协同', cls: 'badge-accent' };
    if (mode === 'cloud') return { label: '云端同步', cls: 'badge-accent' };
    return { label: '纯本地', cls: '' };
  };
  const wsFilter = (state.wsModalFilter || '').trim().toLowerCase();
  const visibleList = wsFilter
    ? list.filter((w) => [w.name, w.id, w.config_path, w.description, w.remote_url].filter(Boolean).join(' ').toLowerCase().includes(wsFilter))
    : list;

  const listContainer = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '14px' } },
    list.length > 6 ? el('input', {
      type: 'search',
      class: 'input input-sm',
      placeholder: '搜索工作区名称、路径或仓库…',
      value: state.wsModalFilter || '',
      oninput: (e) => {
        if (e.isComposing) return;
        state.wsModalFilter = e.target.value;
        openWorkspaceModal(draft);
      },
      oncompositionend: (e) => {
        state.wsModalFilter = e.target.value;
        openWorkspaceModal(draft);
      },
    }) : null,
    ...(visibleList.length ? visibleList.map((w) => {
      const m = modeInfo(w.mode);
      const repoLink = parseGitRepoLink(w.remote_url);
      return el('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          padding: '9px 12px',
          border: `1px solid ${w.is_active ? 'var(--accent-border)' : 'var(--border)'}`,
          borderRadius: 'var(--radius-md)',
          background: w.is_active ? 'var(--accent-soft)' : 'var(--surface-hover)',
        },
      },
        el('div', { style: { minWidth: '0', flex: '1' } },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            el('strong', { style: { fontSize: '13px' } }, w.name || w.id),
            el('span', { class: `badge ${m.cls}` }, m.label),
            w.is_active ? el('span', { class: 'badge badge-ok' }, '当前') : null,
            repoLink ? el('a', {
              href: repoLink.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              class: 'meta-muted',
              style: { fontSize: '11.5px' },
            }, `${repoLink.label} ↗`) : null,
          ),
          el('div', { class: 'mono meta-muted', style: { fontSize: '11.5px', marginTop: '2px', overflowWrap: 'anywhere' } }, w.config_path),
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
                openWorkspaceModal(draft);
              } catch (err) {
                toast(`移除失败：${err.message}`, 'err');
              }
            },
          }, '移除') : null,
        ),
      );
    }) : [el('p', { class: 'meta-muted' }, list.length ? '没有匹配的工作区' : '暂无工作区记录')]),
  );

  const submitBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, '创建工作区');
  const form = el('div', { style: { borderTop: '1px solid var(--border)', paddingTop: '12px' } },
    el('h3', { style: { margin: '0 0 10px', fontSize: '13.5px', fontWeight: '600' } }, '新建工作区'),
    el('div', { class: 'grid-2' },
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '名称'),
        el('input', {
          type: 'text',
          class: 'input input-sm',
          placeholder: '例如：课题组 / 医疗方向',
          value: draft.name,
          oninput: (e) => { draft.name = e.target.value; },
        }),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field-label' }, '运行模式'),
        el('select', {
          class: 'select select-sm',
          value: draft.mode,
          onchange: (e) => { draft.mode = e.target.value; },
        },
          el('option', { value: 'local' }, '纯本地'),
          el('option', { value: 'hybrid' }, '本地 + 云端协同'),
          el('option', { value: 'cloud' }, '云端同步'),
        ),
      ),
    ),
    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, '配置文件路径'),
      el('input', {
        type: 'text',
        class: 'input input-sm mono',
        placeholder: '~/workspaces/lab/config.yaml',
        value: draft.path,
        oninput: (e) => { draft.path = e.target.value; },
      }),
    ),
    el('div', { class: 'field' },
      el('label', { class: 'field-label' }, '说明（选填）'),
      el('input', {
        type: 'text',
        class: 'input input-sm',
        placeholder: '工作区用途备注',
        value: draft.desc,
        oninput: (e) => { draft.desc = e.target.value; },
      }),
    ),
    el('label', { style: { display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', marginBottom: '12px', cursor: 'pointer' } },
      el('input', {
        type: 'checkbox',
        checked: draft.init,
        onchange: (e) => { draft.init = e.target.checked; },
      }),
      '路径不存在时自动初始化基础配置',
    ),
    submitBtn,
  );

  submitBtn.addEventListener('click', async () => {
    if (!draft.name.trim() || !draft.path.trim()) {
      toast('请填写名称和配置文件路径', 'warn');
      return;
    }
    submitBtn.disabled = true;
    try {
      const res = await api.postWorkspace({
        name: draft.name.trim(),
        config_path: draft.path.trim(),
        mode: draft.mode,
        description: draft.desc.trim(),
        initialize: draft.init,
      });
      await loadWorkspaces(true);
      toast(`已创建工作区：${res?.workspace?.name || draft.name.trim()}`, 'ok');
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
    state.trackedActiveJobIds.add(j.id);
  }
  if (jobs.some(j => j?.status && !isJobActive(j))) handleJobTransitions(jobs);
  rerender();
  ensurePolling();
}

function recordCodeUpdate(result) {
  if (!result) return;
  state.codeUpdateResult = result;
  state.updateRestartError = '';
  if (result.dependencies_installed === false) {
    toast('代码已更新，依赖安装失败，可在「版本与更新」重试', 'warn');
  } else if (result.restart_required) {
    toast(result.dependencies_installed ? '代码和依赖已更新，请重启控制台' : '代码已更新，请重启控制台', 'warn');
  } else if (result.requirements_changed) {
    toast('依赖更新完成', 'ok');
  }
}

function isCodeUpdateJob(job) {
  return job.kind === 'git_update' || job.kind === 'git_update_deps';
}

function pendingCodeUpdate() {
  const running = state.overview?.commit;
  const installed = state.updateCheck?.installed_commit;
  const result = state.codeUpdateResult || state.jobs.find((job) =>
    (isCodeUpdateJob(job) || job.kind === 'git_pull') && job.result?.restart_required)?.result;
  if (result?.revision && (!installed || installed === result.revision)) {
    if (result.dependencies_installed === false || (running && !result.revision.startsWith(running))) {
      return result;
    }
  }
  if (state.updateCheck?.restart_required && installed && running && !installed.startsWith(running)) {
    return {
      revision: installed,
      restart_required: true,
      requirements_changed: Boolean(state.updateCheck.requirements_changed),
    };
  }
  return null;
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
    if (isCodeUpdateJob(job)) {
      state.updateApplyError = ok ? '' : (job.error || '代码更新失败');
    }
    const item = job.kind === 'fetch' ? job.result?.items?.[0] : null;
    if (item?.status === 'carsi_waiting_user') {
      toast('需要校园网认证，登录后可在「下载与任务」重试', 'warn');
    } else if (item?.status === 'no_authorized_pdf_found') {
      toast('未找到可下载的全文', 'warn');
    } else if (job.kind === 'github_ci' && ok && job.result?.submitted) {
      toast('GitHub 已接收运行请求', 'ok');
    } else if (ok && (isCodeUpdateJob(job) || job.kind === 'git_pull') &&
        (job.result?.requirements_changed || job.result?.restart_required)) {
      recordCodeUpdate(job.result);
    } else {
      toast(ok ? `${jobKindLabel(job.kind)}已完成` : (job.error || `${jobKindLabel(job.kind)}失败`), ok ? 'ok' : 'warn');
    }

    if (['fetch', 'pdf_fetch'].includes(job.kind)) completedFetch = true;
    else if (job.kind === 'adhoc_search' && ok && job.result?.search_id) {
      completedAdhocId = job.result.search_id;
    } else if (job.kind === 'zotero_sync') completedZotero = true;
    else if (job.kind === 'watchlist_refresh') completedWatchlist = true;
    else if (job.kind === 'github_ci') {
      loadGitHub(true);
    } else if (job.kind === 'github_secrets') {
      loadOverview(true);
      loadSecrets(true, true);
    } else if (isCodeUpdateJob(job) || ['run', 'eval', 'git_pull', 'git_sync', 'schedule'].includes(job.kind)) {
      if (ok && job.kind === 'git_sync' && !job.result?.skipped?.length) state.legacyConfigPending = false;
      completedRunOrGit = true;
      if (ok && (job.kind === 'git_update' || job.result?.code)) checkForUpdate(true);
    }
  }

  if (completedFetch) {
    loadPapers(true, true);
    if (state.downloadStats !== null || state.tab === 'downloads') loadDownloadStats(true);
  }
  if (completedAdhocId) {
    loadAdhocList(true, true);
    loadAdhocDetail(completedAdhocId, true);
  }
  if (completedZotero) {
    loadOverview(true);
    if (state.zotero !== null || state.tab === 'zotero') loadZotero(false, true);
  }
  if (completedWatchlist && state.watchlist) loadWatchlist(true, true);
  if (completedRunOrGit) {
    loadOverview(true);
    loadPapers(true, true);
    if (state.runs !== null || state.tab === 'ops' || state.tab === 'config') loadRuns(true, true);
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

async function loadChangelog(force = false) {
  if (!force && (state.loading.changelog || state.changelog !== null)) return;
  state.loading.changelog = true;
  try {
    const res = await api.getChangelog();
    state.changelog = Array.isArray(res?.entries) ? res.entries : [];
  } catch {
    if (state.changelog === null) state.changelog = [];
  } finally {
    state.loading.changelog = false;
    if (state.tab === 'settings' && state.settingsSubtab === 'updates') rerender(true);
  }
}

async function checkForUpdate(force = false) {
  if (!force && (state.loading.updateCheck || Date.now() - state.updateCheckedAt < UPDATE_CHECK_INTERVAL)) return;
  const request = ++state.updateRequest;
  state.loading.updateCheck = true;
  state.updateCheckError = '';
  rerender(!force);
  try {
    const result = await api.checkUpdate(state.updateChannel);
    if (request === state.updateRequest) {
      state.updateCheck = result;
      if (Array.isArray(result?.changelog) && result.changelog.length > 0) {
        state.changelog = result.changelog;
      }
    }
  } catch (err) {
    if (request === state.updateRequest) {
      state.updateCheck = null;
      state.updateCheckError = err.status === 404 ? '请重启本机控制台以启用版本检查' : err.message;
    }
  } finally {
    if (request === state.updateRequest) {
      state.loading.updateCheck = false;
      state.updateCheckedAt = Date.now();
      rerender(!force);
    }
  }
}

function setUpdateChannel(channel) {
  if (!UPDATE_CHANNELS.includes(channel) || channel === state.updateChannel) return;
  state.updateChannel = channel;
  writeStorage('pr_update_channel', channel);
  state.updateCheck = null;
  state.updateApplyError = '';
  checkForUpdate(true);
}

function applyUpdate() {
  const { available, latest, can_apply: canApply } = state.updateCheck || {};
  if (!available || !latest || canApply === false || state.loading.updateCheck || pendingCodeUpdate()?.restart_required) return;
  if (!window.confirm(`更新到 ${latest.tag}？依赖有变更时将从官方 PyPI 安装。`)) return;
  submitCodeUpdate(() => api.applyUpdate(state.updateChannel, latest));
}

function retryUpdateDependencies() {
  const result = pendingCodeUpdate();
  if (result?.dependencies_installed !== false || !result.revision) return;
  submitCodeUpdate(() => api.retryUpdateDependencies(result.revision));
}

async function restartConsole() {
  if (state.loading.restartConsole) return;
  state.loading.restartConsole = true;
  state.updateRestartError = '';
  rerender();
  try {
    const previous = await api.restartConsole();
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const health = await api.getConsoleHealth().catch(() => null);
      if (health?.instance && health.instance !== previous.instance) {
        if (state.tab === 'settings' && state.settingsSubtab === 'updates') {
          history.replaceState({ reopenUpdates: true }, '');
        }
        window.location.reload();
        return;
      }
    }
    state.updateRestartError = '60 秒内未重新连上控制台。可稍后刷新页面，或查看启动日志。';
  } catch (err) {
    state.updateRestartError = err.message;
  } finally {
    state.loading.restartConsole = false;
    rerender();
  }
}

async function submitCodeUpdate(request) {
  if (state.loading.applyUpdate || state.jobs.some((job) => isCodeUpdateJob(job) && isJobActive(job))) return;
  state.loading.applyUpdate = true;
  state.updateApplyError = '';
  rerender();
  try {
    const job = await request();
    trackJobs([job]);
    if (!isJobActive(job)) {
      if (job.error) state.updateApplyError = job.error;
      else {
        recordCodeUpdate(job.result);
        checkForUpdate(true);
      }
    }
  } catch (err) {
    state.updateApplyError = err.message;
  } finally {
    state.loading.applyUpdate = false;
    rerender();
  }
}

async function gitPull(code = false) {
  btnGlobalPull.disabled = true;
  try {
    const job = await api.postGitPull(code);
    trackJobs([job]);
    if (code && !isJobActive(job) && (job.result?.requirements_changed || job.result?.restart_required)) {
      recordCodeUpdate(job.result);
    } else {
      toast(code ? '已启动同步远端仓库代码与最新日报' : '已启动拉取云端日报与运行记录', 'ok');
    }
  } catch (err) {
    toast(`拉取云端数据失败：${err.message}`, 'err');
  } finally {
    btnGlobalPull.disabled = false;
  }
}

async function showCloudPush() {
  const workspace = state.secretsDraft;
  let ov;
  try {
    ov = await api.getOverview();
  } catch (err) {
    return toast(`无法读取推送状态：${err.message}`, 'err');
  }
  if (state.secretsDraft !== workspace) return;
  const repo = parseGitRepoLink(ov.remote_url);
  const pending = new Set(ov.pending_secret_keys || []);
  const configPending = (ov.config_pending ?? state.legacyConfigPending) || ov.feedback_pending;
  const busy = state.jobs.some(j => ['git_sync', 'github_secrets'].includes(j.kind) && isJobActive(j));
  const dirty = hasSecretChanges(state);
  const config = el('input', {
    type: 'checkbox', checked: !state.configDirty && (configPending || !pending.size),
    disabled: state.configDirty, onchange: refresh,
  });
  const keys = (ov.saved_secret_keys || []).map(key => el('input', {
    type: 'checkbox', value: key, checked: pending.has(key) && !dirty && repo?.isGitHub,
    disabled: dirty || !repo?.isGitHub, onchange: refresh,
  }));
  const selected = () => keys.filter(k => !k.disabled && k.checked).map(k => k.value);
  const allSecrets = el('input', {
    type: 'checkbox', disabled: dirty || !repo?.isGitHub || !keys.length,
    onchange: () => {
      for (const key of keys) key.checked = allSecrets.checked;
      refresh();
    },
  });
  const summary = el('p', { class: 'panel-desc' });
  const submit = el('button', {
    type: 'button', class: 'btn btn-primary btn-sm',
    onclick: async () => {
      if (state.secretsDraft !== workspace) return closeModal();
      const names = selected();
      closeModal();
      const start = async (label, request) => {
        try {
          const job = await request;
          if (state.secretsDraft === workspace) trackJobs([job]);
        } catch (err) {
          toast(`${label}推送失败：${err.message}`, 'err');
        }
      };
      toast('已提交推送，完成后将更新提醒', 'ok');
      if (config.checked) start('配置与记录', api.postGitSync());
      if (names.length) start('密钥与接口设置', api.syncSecretsGitHub(names, repo.label));
    },
  }, busy ? '推送中…' : '推送所选内容');
  function refresh() {
    const names = selected();
    allSecrets.checked = names.length > 0 && names.length === keys.length;
    allSecrets.indeterminate = names.length > 0 && names.length < keys.length;
    submit.disabled = busy || !ov.remote_url || (!config.checked && !names.length);
    summary.textContent = dirty ? '请先保存密钥与接口设置。'
      : !repo?.isGitHub ? '关联 GitHub 仓库后可推送本机保存的密钥与接口设置。'
      : !ov.saved_secret_keys ? '重启控制台后可一并推送密钥。'
      : names.length ? `将更新 ${names.join('、')}。同名项会被覆盖，未选项保持不变。`
      : '未选择密钥。仅列出保存在本机工作空间的非空项。';
  }
  refresh();
  openModal('推送到云端', el('div', { class: 'panel-stack cloud-push' },
    el('p', null, ov.remote_url ? `目标仓库 ${repo?.label || ov.remote_url}` : '当前工作空间未关联仓库，仅在本机使用时保存即可。'),
    el('section', { class: 'panel' },
      el('label', null, config, el('strong', null, '配置与记录')),
      el('p', { class: 'panel-desc' }, state.configDirty ? '请先保存配置。' :
        '研究方向、期刊订阅、检索源、排序、摘要偏好和运行计划，以及 Zotero 清单、论文推送与删除记录、反馈和运行历史会写入仓库。')),
    el('section', { class: 'panel' },
      el('label', null, allSecrets, el('strong', null, '密钥与接口设置 · GitHub Secrets')), summary,
      keys.length ? el('details', null,
        el('summary', null, `逐项选择（本机已保存 ${keys.length} 项）`),
        keys.map(input => el('label', null, input, input.value))) : null),
  ), [submit], { cancelLabel: '取消' });
}

// ---------- Router & Init ----------

function showTaskHistory(type = 'all') {
  state.downloadSubtab = 'queue';
  state.taskType = type;
  state.taskStatus = 'all';
  state.jobsLimit = 20;
  navigate('downloads');
}

function navigate(tab, updateHash = true) {
  const next = VALID_TABS.has(tab) ? tab : 'papers';
  state.tab = next;
  closeContextMenu();
  setSidebarOpen(false);

  if (updateHash && window.location.hash !== `#${next}`) {
    window.location.hash = `#${next}`;
  }
  rerender();

  if (next === 'papers' && !state.papers.length) loadPapers();
  if (next === 'adhoc' && !state.adhocList) loadAdhocList();
  if (next === 'downloads') {
    loadJobs(true, true);
    loadDownloadStats(true);
  }
  if (next === 'watchlist' && !state.watchlist) loadWatchlist();
  if (next === 'config') {
    if (!state.configDraft) loadConfig();
    if (!state.interestsProfile) loadInterestsProfile();
    if (!state.evalCases) loadEvalCases();
  }
  if (next === 'zotero') {
    if (!state.zotero) loadZotero();
    if (!state.config) loadConfig(false, true);
  }
  if (next === 'ops') {
    loadGitHub();
    loadOverview(true);
    loadRuns(true, true);
    loadJobs(true, true);
    if (!state.configDraft) loadConfig();
    if (!state.evalCases) loadEvalCases();
  }
  if (next === 'settings') {
    if (!state.secrets) loadSecrets();
    if (!state.configDraft) loadConfig(false, true);
    if (!state.githubAccounts) loadGitHubAccounts();
    if (!state.maintenanceStats) loadMaintenanceStats();
    if (!state.workspaces) loadWorkspaces();
    if (state.settingsSubtab === 'updates') {
      checkForUpdate();
      loadChangelog();
    }
    loadPreferences();
    loadAutostart();
  }
}

const actions = {
  showTaskHistory,
  rerender,
  navigate,
  toast,
  openModal,
  closeModal,
  openContextMenu,
  closeContextMenu,
  openShortcutsModal,
  setTheme,
  toggleSidebar,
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
  loadAutostart,
  setAutostart,
  dismissAutostartPrompt,
  loadPapers,
  loadJobs,
  loadZotero,
  invalidateZotero,
  loadWatchlist,
  loadConfig,
  loadInterestsProfile,
  loadDownloadStats,
  loadGitHubAccounts,
  loadMaintenanceStats,
  loadAdhocList,
  loadAdhocDetail,
  loadRuns,
  loadGitHub,
  loadSecrets,
  applyLocalSecrets,
  loadEvalCases,
  checkForUpdate,
  loadChangelog,
  setUpdateChannel,
  applyUpdate,
  retryUpdateDependencies,
  restartConsole,
  pendingCodeUpdate,
  gitPull,
  showCloudPush,
};

function handleContextMenuKeydown(e) {
  if (!contextMenuRoot || contextMenuRoot.classList.contains('hidden')) return false;
  const items = Array.from(contextMenuRoot.querySelectorAll('.ctx-menu-item:not(:disabled)'));
  if (e.key === 'Escape') {
    e.preventDefault();
    closeContextMenu(true);
    return true;
  }
  if (e.key === 'Tab') {
    closeContextMenu(false);
    return false;
  }
  if (!items.length) return false;
  const curIdx = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    const next = items[(curIdx + 1) % items.length];
    next?.focus({ preventScroll: true });
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    const prev = items[(curIdx - 1 + items.length) % items.length];
    prev?.focus({ preventScroll: true });
    return true;
  }
  if (e.key === 'Home') {
    e.preventDefault();
    items[0]?.focus({ preventScroll: true });
    return true;
  }
  if (e.key === 'End') {
    e.preventDefault();
    items[items.length - 1]?.focus({ preventScroll: true });
    return true;
  }
  return false;
}

function handleTablistKeydown(e) {
  const tabEl = document.activeElement?.closest('[role="tab"]');
  if (!tabEl) return false;
  const tablist = tabEl.closest('[role="tablist"]');
  if (!tablist || tablist.classList.contains('sidebar-nav')) return false;
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return false;

  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]:not(:disabled)'));
  const idx = tabs.indexOf(tabEl);
  if (idx < 0 || tabs.length < 2) return false;
  e.preventDefault();
  const nextIdx = e.key === 'ArrowRight' ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
  const nextTab = tabs[nextIdx];
  nextTab.focus();
  nextTab.click();
  return true;
}

function bindGlobalEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      navigate(btn.dataset.tab);
      btn.blur();
    });
  });

  if (workspaceSelect) {
    workspaceSelect.addEventListener('change', (e) => {
      switchWorkspace(e.target.value);
    });
  }
  if (btnWorkspaceAdd) {
    btnWorkspaceAdd.addEventListener('click', () => openWorkspaceModal());
  }
  if (btnSidebarToggle) {
    btnSidebarToggle.addEventListener('click', toggleSidebar);
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
  }
  if (btnShortcutsHelp) {
    btnShortcutsHelp.addEventListener('click', openShortcutsModal);
  }
  btnThemeToggle.addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  btnGlobalJobs.addEventListener('click', () => showTaskHistory());
  btnGlobalPull.addEventListener('click', () => gitPull(false));
  btnGlobalSync.addEventListener('click', showCloudPush);

  modalCloseBtn.addEventListener('click', closeModal);
  modalBackdrop.addEventListener('close', closeModal);

  window.addEventListener('resize', () => {
    syncSidebarAttrs();
    closeContextMenu();
  });

  window.addEventListener('scroll', () => {
    closeContextMenu();
  }, { passive: true, capture: true });

  document.addEventListener('pointerdown', (e) => {
    if (contextMenuRoot && !contextMenuRoot.classList.contains('hidden')) {
      if (!contextMenuRoot.contains(e.target)) {
        closeContextMenu();
      }
    }
  });

  window.addEventListener('blur', () => closeContextMenu());

  window.addEventListener('hashchange', () => {
    const h = window.location.hash.replace(/^#/, '');
    if (VALID_TABS.has(h) && h !== state.tab) {
      navigate(h, false);
    }
  });

  if (window.__prTheme) {
    window.__prTheme.subscribeSystemChange(syncThemeToggle);
  } else if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemThemeChange = () => {
      applyThemePref(state.theme, false);
      syncThemeToggle();
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onSystemThemeChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onSystemThemeChange);
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'pr_theme' || e.key === null) {
      const { pref } = applyThemePref(readThemePref(), false);
      state.theme = pref;
      syncThemeToggle();
      rerender(true);
    }
  });

  window.addEventListener('radar:settings-saved', ({ detail }) => {
    loadOverview(true);
    if (detail === '/api/watchlist') loadConfig(true, true);
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.configDirty || state.zoteroDirty || hasSecretChanges(state)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;

    if (handleContextMenuKeydown(e)) return;

    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleSidebar();
      return;
    }

    if (e.key === 'Escape' && state.sidebarOpen) {
      setSidebarOpen(false);
      return;
    }

    if (modalBackdrop.open) return;

    if (handleTablistKeydown(e)) return;

    const active = document.activeElement;
    const inField = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);

    if (inField) {
      if (e.key === 'Escape' && active.id === 'paper-search-input') {
        e.preventDefault();
        active.blur();
        const firstRow = viewRoot.querySelector('.paper-row');
        if (firstRow instanceof HTMLElement) firstRow.focus({ preventScroll: true });
      }
      return;
    }

    if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      openShortcutsModal();
      return;
    }

    const ctx = { state, actions };
    if (state.tab === 'papers') {
      handlePapersKeydown(e, ctx);
    } else if (state.tab === 'adhoc') {
      handleAdhocKeydown(e, ctx);
    }
  });
}

function init() {
  syncSidebarAttrs();
  syncThemeToggle();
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
  if (history.state?.reopenUpdates) {
    state.settingsSubtab = 'updates';
    history.replaceState(null, '');
  }

  navigate(initialTab, false);
  // Preload lightweight shared state non-disruptively
  loadOverview();
  loadWorkspaces();
  loadPreferences();
  loadAutostart();
  loadJobs(false, true);
  loadConfig(false, true);
  loadWatchlist(false, true);
  checkForUpdate();
  window.setInterval(() => checkForUpdate(), UPDATE_CHECK_INTERVAL);
}

init();
