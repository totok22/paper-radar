/**
 * REST client & safe DOM/formatting helpers for Paper Radar local console.
 * Zero external dependencies.
 */

export class ApiError extends Error {
  constructor(message, status = 0, data = null) {
    super(message || '请求失败');
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

async function requestJson(url, options = {}) {
  const init = {
    headers: {
      'Accept': 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  };
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new ApiError(`无法连接本机服务（${err && err.message ? err.message : '网络错误'}）`, 0, null);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const msg = (data && typeof data.error === 'string' && data.error)
      || (data && typeof data.detail === 'string' && data.detail)
      || text
      || `HTTP ${res.status}`;
    throw new ApiError(msg, res.status, data);
  }
  if (url === '/api/feedback' || url.startsWith('/api/feedback/') ||
      (init.method === 'PUT' && ['/api/config', '/api/secrets'].includes(url)) ||
      (init.method === 'POST' && (url === '/api/watchlist' || url.endsWith('/save-topic')))) {
    window.dispatchEvent(new CustomEvent('radar:settings-saved', { detail: url }));
  }
  return data ?? {};
}

function parseFilename(disposition, fallback) {
  if (!disposition) return fallback;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\n]+)/i.exec(disposition);
  if (star && star[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return star[1].trim().replace(/^"|"$/g, '');
    }
  }
  const plain = /filename\s*=\s*"?([^";\n]+)"?/i.exec(disposition);
  if (plain && plain[1]) return plain[1].trim();
  return fallback;
}

const sendJson = (url, method, body) => requestJson(url, { method, body: JSON.stringify(body) });
const deleteJson = (url) => requestJson(url, { method: 'DELETE' });
const adhocUrl = (id) => `/api/search/adhoc/${encodeURIComponent(id)}`;

export const api = {
  getOverview: () => requestJson('/api/overview'),
  checkUpdate: (channel) => requestJson(`/api/update?${new URLSearchParams({ channel })}`),
  getChangelog: () => requestJson('/api/changelog'),
  applyUpdate: (channel, { tag, revision }) => sendJson('/api/update', 'POST', { channel, tag, revision }),
  retryUpdateDependencies: (revision) => sendJson('/api/update/dependencies', 'POST', { revision }),
  restartConsole: () => sendJson('/api/restart', 'POST', {}),
  getConsoleHealth: () => requestJson('/api/health', { signal: AbortSignal.timeout(2000) }),
  getPapers(params = {}) {
    const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value != null));
    return requestJson(query.size ? `/api/papers?${query}` : '/api/papers');
  },
  postPaperState: (keys, { inbox_state, expected, workspace_id } = {}) => sendJson(
    '/api/papers/state', 'POST', { keys, inbox_state, expected, workspace_id },
  ),
  deletePaper: (key, pushedAt, workspaceId) => sendJson(
    `/api/papers/${encodeURIComponent(key)}`, 'DELETE', { pushed_at: pushedAt, workspace_id: workspaceId },
  ),
  postFeedback: (key, label, { reason, actor, scope } = {}) => sendJson(
    '/api/feedback', 'POST', { key, label, reason, actor, scope },
  ),
  deleteFeedback: (key) => deleteJson(`/api/feedback/${encodeURIComponent(key)}`),
  async postExport(keys, format) {
    let res;
    try {
      res = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys, format }),
      });
    } catch (err) {
      throw new ApiError(`导出请求失败（${err && err.message ? err.message : '网络错误'}）`, 0, null);
    }
    if (!res.ok) {
      const errText = await res.text();
      let msg = errText || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(errText);
        if (parsed && parsed.error) msg = parsed.error;
      } catch {
        // Keep raw error text
      }
      throw new ApiError(msg, res.status);
    }
    const blob = await res.blob();
    const ext = format === 'ris' ? 'ris' : format === 'bibtex' ? 'bib' : 'txt';
    const fallback = `paper-radar-export.${ext}`;
    const filename = parseFilename(res.headers.get('Content-Disposition'), fallback);
    let text = '';
    try {
      text = await blob.text();
    } catch {
      text = '';
    }
    return { blob, filename, text };
  },
  paperPdfUrl: (key) => `/api/papers/${encodeURIComponent(key)}/pdf`,
  postOpenPaper: (key) => requestJson(`/api/papers/${encodeURIComponent(key)}/open`, {
    method: 'POST',
    body: JSON.stringify({}),
  }),
  getJobs: () => requestJson('/api/jobs'),
  getJob: (id) => requestJson(`/api/jobs/${encodeURIComponent(id)}`),
  postFetch: (payload) => requestJson('/api/fetch', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  postOpenDownloads: () => requestJson('/api/downloads/open', {
    method: 'POST',
    body: JSON.stringify({}),
  }),
  getDownloadStats: () => requestJson('/api/downloads/stats'),
  deleteDownload: (key) => deleteJson(`/api/downloads/${encodeURIComponent(key)}`),
  getDownloadProviders: () => requestJson('/api/downloads/providers'),
  getMaintenanceStats: () => requestJson('/api/maintenance/stats'),
  postMaintenanceClean: (target, olderThanDays) => sendJson(
    '/api/maintenance/clean', 'POST', { target, older_than_days: olderThanDays },
  ),
  getInterestsProfile: () => requestJson('/api/interests/profile'),
  getAdhocSearches: () => requestJson('/api/search/adhoc'),
  getAdhocSearch: (id) => requestJson(adhocUrl(id)),
  postAdhocSearch: (params) => sendJson('/api/search/adhoc', 'POST', params),
  deleteAdhocSearch: (id) => deleteJson(adhocUrl(id)),
  postAdhocToInbox: (id, keys) => sendJson(`${adhocUrl(id)}/to-inbox`, 'POST', { keys }),
  postAdhocSaveTopic: (id, overrides = {}) => sendJson(`${adhocUrl(id)}/save-topic`, 'POST', overrides),
  getZoteroTree: () => requestJson('/api/zotero/tree'),
  postZoteroSync: (payload) => requestJson('/api/zotero/sync', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  }),
  getWatchlist: () => requestJson('/api/watchlist'),
  postWatchlist: (payload) => requestJson('/api/watchlist', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  postWatchlistRefresh: (key = null) => requestJson('/api/watchlist/refresh', {
    method: 'POST',
    body: JSON.stringify(key ? { key } : {}),
  }),
  getResearchPreset: () => requestJson('/api/config/preset'),
  getConfig: () => requestJson('/api/config'),
  putConfig: (config, revision) => requestJson('/api/config', {
    method: 'PUT',
    body: JSON.stringify(revision !== undefined ? { config, revision } : { config }),
  }),
  validateConfig: (config, revision) => requestJson('/api/config/validate', {
    method: 'POST',
    body: JSON.stringify(revision !== undefined ? { config, revision } : { config }),
  }),
  getRuns: () => requestJson('/api/runs'),
  postRun: (dryRun, days, notify = 'auto') => {
    const body = { dry_run: Boolean(dryRun), notify };
    if (days !== undefined && days !== null && String(days).trim() !== '') {
      body.days = Number(days);
    }
    return requestJson('/api/run', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  postEval: () => requestJson('/api/eval', {
    method: 'POST',
    body: JSON.stringify({}),
  }),
  postGitPull: (code = false) => requestJson('/api/git/pull', {
    method: 'POST',
    body: JSON.stringify({ code: Boolean(code) }),
  }),
  postGitSync: () => requestJson('/api/git/sync', {
    method: 'POST',
    body: JSON.stringify({}),
  }),
  getGitHubCI: () => requestJson('/api/github/ci'),
  getGitHubProxy: () => requestJson('/api/github/proxy'),
  getGitHubAccounts: () => requestJson('/api/github/accounts'),
  postGitHubAccount: (user) => sendJson('/api/github/account', 'POST', { user }),
  postGitHubCI: (body) => requestJson('/api/github/ci', { method: 'POST', body: JSON.stringify(body) }),
  postGitHubProxy: (body) => requestJson('/api/github/proxy', { method: 'POST', body: JSON.stringify(body) }),
  postSchedule: (enabled) => requestJson('/api/schedule', {
    method: 'POST',
    body: JSON.stringify({ enabled: Boolean(enabled) }),
  }),
  postSyncMode: (autoPull) => requestJson('/api/sync-mode', {
    method: 'POST',
    body: JSON.stringify({ auto_pull: Boolean(autoPull) }),
  }),
  getSecrets: (cloud = true, refresh = false) => requestJson(
    `/api/secrets?cloud=${cloud ? '1' : '0'}${refresh ? '&refresh=1' : ''}`,
  ),
  saveSecrets: (values, clear = [], zoteroWeb) => requestJson('/api/secrets', {
    method: 'PUT',
    body: JSON.stringify({ values, clear, zotero_web: zoteroWeb }),
  }),
  probeSource: (source) => requestJson('/api/secrets/probe', {
    method: 'POST', body: JSON.stringify({ source }),
  }),
  testFeishu: (webhook = '', secret = '') => requestJson('/api/secrets/test-feishu', {
    method: 'POST',
    body: JSON.stringify({ webhook, secret }),
  }),
  syncSecretsGitHub: (keys, repository) => requestJson('/api/secrets/sync-github', {
    method: 'POST',
    body: JSON.stringify({ keys, repository, saved_only: true }),
  }),
  getEvalCases: () => requestJson('/api/eval-cases'),
  saveEvalCases: (cases) => requestJson('/api/eval-cases', {
    method: 'PUT',
    body: JSON.stringify({ cases }),
  }),
  getWorkspaces: () => requestJson('/api/workspaces'),
  postWorkspace: (payload) => sendJson('/api/workspaces', 'POST', payload),
  postSwitchWorkspace: (id) => sendJson('/api/workspaces/switch', 'POST', { id }),
  deleteWorkspace: (id) => deleteJson(`/api/workspaces/${encodeURIComponent(id)}`),
  getPreferences: () => requestJson('/api/preferences'),
  putPreferences: (prefs) => sendJson('/api/preferences', 'PUT', prefs),
  getAutostart: () => requestJson('/api/autostart'),
  postAutostart: (enabled) => sendJson('/api/autostart', 'POST', { enabled: Boolean(enabled) }),
  dismissAutostartPrompt: () => sendJson('/api/autostart/dismiss', 'POST', {}),
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'circle', 'ellipse', 'line', 'path', 'rect', 'polyline', 'polygon', 'g']);

/** Safe DOM builder — uses textContent for strings, never raw innerHTML for user/API data. */
export function el(tag, attrs = null, ...children) {
  const isSvg = SVG_TAGS.has(tag);
  const node = isSvg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'className' || k === 'class') {
        if (isSvg) node.setAttribute('class', String(v));
        else node.className = String(v);
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(node.style, v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'readOnly' || k === 'multiple') {
        node[k] = Boolean(v);
      } else if (k === 'value') {
        if (tag !== 'select') node.value = String(v);
      } else {
        node.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      child.forEach(append);
    } else if (child instanceof Node) {
      node.appendChild(child);
    } else {
      node.appendChild(document.createTextNode(String(child)));
    }
  };
  children.forEach(append);
  if (tag === 'select' && attrs && attrs.value !== undefined && attrs.value !== null) {
    node.value = String(attrs.value);
  }
  return node;
}

/**
 * Safely replace all children of a DOM parent, filtering out null/undefined/false
 * and flattening nested arrays so native replaceChildren never stringifies null.
 */
export function setChildren(parent, ...children) {
  if (!parent) return;
  const nodes = [];
  const collect = (item) => {
    if (item === null || item === undefined || item === false) return;
    if (Array.isArray(item)) {
      item.forEach(collect);
    } else if (item instanceof Node) {
      nodes.push(item);
    } else {
      nodes.push(document.createTextNode(String(item)));
    }
  };
  children.forEach(collect);
  parent.replaceChildren(...nodes);
}

const ICON_PATHS = {
  inbox: 'M4 4h16l2 9v7H2v-7l2-9z M2 13h6l2 3h4l2-3h6',
  search: 'M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-1.76 4.24L21 21',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  folder: 'M3 4h6l2 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  archive: 'M3 4h18v4H3z M5 8v12h14V8 M10 12h4',
  trash: 'M3 6h18 M5 6l1 15h12l1-15 M9 6V3h6v3 M10 10v7 M14 10v7',
  user: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M4 21v-2a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v2',
  sliders: 'M4 3v4m0 4v10 M12 3v10m0 4v4 M20 3v2m0 4v12 M1 7h6 M9 13h6 M17 5h6',
  refresh: 'M20 4v5h-5 M4 20v-5h5 M4.5 9a8 8 0 0 1 13-3L20 9 M4 15l2.5 3a8 8 0 0 0 13-3',
  plus: 'M12 5v14 M5 12h14',
  check: 'm5 12 4 4L19 6',
  x: 'm6 6 12 12 M18 6 6 18',
  external: 'M13 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-7 M14 4h6v6 M10 14 20 4',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  eye: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  thumbsUp: 'M7 10l5-7a2 2 0 0 1 2 2l-1 5h5a2 2 0 0 1 2 2.4l-1.4 6a2 2 0 0 1-2 1.6H7 M3 10h4v10H3z',
  thumbsDown: 'M7 14l5 7a2 2 0 0 0 2-2l-1-5h5a2 2 0 0 0 2-2.4l-1.4-6a2 2 0 0 0-2-1.6H7 M3 4h4v10H3z',
  workspace: 'M3 4h18v16H3z M3 9h18 M9 9v11',
  wrench: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3-3a5.5 5.5 0 0 1-7.1 7.1l-6.8 6.8a2 2 0 0 1-2.8-2.8l6.8-6.8a5.5 5.5 0 0 1 7.1-7.1z',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 18 6-6-6-6',
  code: 'm16 18 6-6-6-6 M8 6l-6 6 6 6',
  undo: 'M3 7v6h6 M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  fileText: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8 M10 9H8',
};

export function icon(name, size = 15, cls = 'ui-icon') {
  const path = ICON_PATHS[name];
  const shapes = typeof path === 'string' ? { [name]: [el('path', { d: path })] } : {
    sun: [
      el('circle', { cx: '12', cy: '12', r: '4' }),
      el('path', { d: 'M12 2v2 M12 20v2 M4.93 4.93l1.41 1.41 M17.66 17.66l1.41 1.41 M2 12h2 M20 12h2 M4.93 19.07l1.41-1.41 M17.66 6.34l1.41-1.41' }),
    ],
    monitor: [
      el('rect', { x: '2', y: '3', width: '20', height: '14', rx: '2' }),
      el('path', { d: 'M8 21h8 M12 17v4' }),
    ],
    compass: [el('circle', { cx: '12', cy: '12', r: '10' }), el('polygon', { points: '16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76' })],
    settings: [el('circle', { cx: '12', cy: '12', r: '3' }), el('path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' })],
    key: [el('path', { d: 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4' })],
    bell: [el('path', { d: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9' }), el('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' })],
    sparkles: [el('path', { d: 'M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z' })],
    clock: [el('circle', { cx: '12', cy: '12', r: '10' }), el('polyline', { points: '12 6 12 12 16 14' })],
    cloud: [el('path', { d: 'M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z' })],
    git: [el('circle', { cx: '18', cy: '18', r: '3' }), el('circle', { cx: '6', cy: '6', r: '3' }), el('path', { d: 'M6 21V9a9 9 0 0 0 9 9' })],
    play: [el('polygon', { points: '5 3 19 12 5 21 5 3' })],
    shield: [el('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }), el('polyline', { points: '9 12 11 14 15 10' })],
    filter: [el('polygon', { points: '22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3' })],
    book: [el('path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }), el('path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' })],
    chart: [el('line', { x1: '18', y1: '20', x2: '18', y2: '10' }), el('line', { x1: '12', y1: '20', x2: '12', y2: '4' }), el('line', { x1: '6', y1: '20', x2: '6', y2: '14' })],
    layers: [el('polygon', { points: '12 2 2 7 12 12 22 7 12 2' }), el('polyline', { points: '2 17 12 22 22 17' }), el('polyline', { points: '2 12 12 17 22 12' })],
    database: [el('ellipse', { cx: '12', cy: '5', rx: '9', ry: '3' }), el('path', { d: 'M21 12c0 1.66-4 3-9 3s-9-1.34-9-3' }), el('path', { d: 'M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5' })],
    panelRight: [el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }), el('line', { x1: '15', y1: '4', x2: '15', y2: '20' })],
    panelLeft: [el('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }), el('line', { x1: '9', y1: '4', x2: '9', y2: '20' })],
    copy: [el('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }), el('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' })],
    more: [el('circle', { cx: '5', cy: '12', r: '1.5' }), el('circle', { cx: '12', cy: '12', r: '1.5' }), el('circle', { cx: '19', cy: '12', r: '1.5' })],
    fileText: [el('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }), el('polyline', { points: '14 2 14 8 20 8' }), el('line', { x1: '16', y1: '13', x2: '8', y2: '13' }), el('line', { x1: '16', y1: '17', x2: '8', y2: '17' })],
  };
  return el('svg', {
    class: cls,
    width: String(size),
    height: String(size),
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }, ...(shapes[name] || shapes.settings));
}

export function safeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/api/')) return trimmed;
  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

export function chunkArray(items, size = 500) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const step = Math.max(1, Number(size) || 500);
  const out = [];
  for (let i = 0; i < items.length; i += step) {
    out.push(items.slice(i, i + step));
  }
  return out;
}

export function doiUrl(doi) {
  const s = String(doi || '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:/i, '');
  return s ? `https://doi.org/${encodeURIComponent(s)}` : null;
}

export function arxivAbsUrl(arxivId) {
  const s = String(arxivId || '').trim().replace(/^arxiv:/i, '');
  return s ? `https://arxiv.org/abs/${encodeURIComponent(s)}` : null;
}

export function openalexUrl(openalexId) {
  const s = String(openalexId || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return safeUrl(s);
  const id = s.replace(/^openalex:/i, '');
  return /^[WAICSVP]\d+$/i.test(id) ? `https://openalex.org/${encodeURIComponent(id.toUpperCase())}` : null;
}

export function parseAuthorLink(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return safeUrl(text);
  const oaMatch = /^(?:openalex:)?(A\d+)$/i.exec(text);
  if (oaMatch) return `https://openalex.org/authors/${encodeURIComponent(oaMatch[1].toUpperCase())}`;
  const orcidMatch = /^(?:orcid:)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i.exec(text);
  if (orcidMatch) return `https://orcid.org/${encodeURIComponent(orcidMatch[1].toUpperCase())}`;
  const s2Match = /^s2:(\d+)$/i.exec(text);
  if (s2Match) return `https://www.semanticscholar.org/author/${encodeURIComponent(s2Match[1])}`;
  return null;
}

export function parseGitRepoLink(raw, { assumeGitHub = false } = {}) {
  if (!raw || typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  let href = null;
  const scpMatch = /^git@([A-Za-z0-9.-]+):([^/\s][^\s]*?)(?:\.git)?\/?$/i.exec(text);
  const sshMatch = /^ssh:\/\/(?:[^@\s]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([^\s]+?)(?:\.git)?\/?$/i.exec(text);
  if (scpMatch) {
    href = `https://${scpMatch[1]}/${scpMatch[2]}`;
  } else if (sshMatch) {
    href = `https://${sshMatch[1]}/${sshMatch[2]}`;
  } else if (/^https?:\/\//i.test(text)) {
    href = text.replace(/\.git\/?$/i, '').replace(/\/+$/, '');
  } else if (assumeGitHub && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) {
    href = `https://github.com/${text}`;
  }

  const url = safeUrl(href);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    if (!cleanPath) return null;
    const host = parsed.hostname.toLowerCase();
    const isGitHub = host === 'github.com' || host === 'www.github.com';
    const label = isGitHub ? cleanPath : `${parsed.host}/${cleanPath}`;
    return { url, label, isGitHub };
  } catch {
    return null;
  }
}

export function deepClone(obj) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(obj);
    } catch {
      // fall through
    }
  }
  return JSON.parse(JSON.stringify(obj));
}

const radarDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function dateKey(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  if (!m) return '';
  const d = new Date(iso);
  return iso.includes('T') && !Number.isNaN(d.getTime()) ? radarDate.format(d) : m[1];
}

export function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'export.txt';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall back
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export const TERMINAL_JOB_STATUSES = new Set([
  'succeeded', 'success', 'completed', 'done', 'failed', 'error', 'cancelled', 'canceled',
]);

export function isJobActive(job) {
  if (!job || !job.status) return false;
  return !TERMINAL_JOB_STATUSES.has(String(job.status).toLowerCase());
}

export function jobKindLabel(kind) {
  const map = {
    fetch: 'PDF 获取',
    pdf_fetch: 'PDF 获取',
    adhoc_search: '主动检索',
    zotero_sync: 'Zotero 同步',
    watchlist_refresh: '追踪刷新',
    run: '雷达运行',
    eval: '规则自检',
    git_pull: '拉取云端数据',
    git_sync: '推送配置与记录',
    git_update: '更新控制台代码',
    git_update_deps: '安装更新依赖',
    schedule: '本机定时设置',
    github_ci: '云端推送控制',
    github_secrets: '同步 GitHub Secrets',
  };
  return map[kind] || kind || '后台任务';
}

export function jobStatusInfo(status) {
  const s = String(status || 'unknown').toLowerCase();
  if (['succeeded', 'success', 'completed', 'done', 'downloaded', 'open_access_downloaded'].includes(s)) {
    return { label: s === 'open_access_downloaded' ? '开放获取 · 已下载' : s === 'downloaded' ? '已下载' : '已完成', cls: 'badge-ok' };
  }
  if (['running', 'in_progress', 'processing'].includes(s)) {
    return { label: '进行中', cls: 'badge-accent' };
  }
  if (['queued', 'pending'].includes(s)) {
    return { label: '排队中', cls: 'badge-warn' };
  }
  if (['carsi_waiting_user'].includes(s)) {
    return { label: '待校园网认证', cls: 'badge-warn' };
  }
  if (['failed', 'error', 'no_authorized_pdf_found'].includes(s)) {
    return { label: s === 'no_authorized_pdf_found' ? '未找到授权全文' : '失败', cls: 'badge-err' };
  }
  if (['cancelled', 'canceled'].includes(s)) {
    return { label: '已取消', cls: '' };
  }
  return { label: status || '未知', cls: '' };
}

/* ---------- Shared Paper Presentation & Export Helpers ---------- */

export function displayScore(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (n > 0 && n <= 1.0) return n * 10;
  return n;
}

export function scoreClass(scoreVal) {
  if (scoreVal === null) return 'score-low';
  if (scoreVal >= 7) return 'score-high';
  if (scoreVal >= 5) return 'score-mid';
  return 'score-low';
}

export function paperPdfUrl(p) {
  const direct = safeUrl(p?.payload?.pdf_url);
  if (direct) return direct;
  if (p?.arxiv_id) return `https://arxiv.org/pdf/${encodeURIComponent(p.arxiv_id)}`;
  return null;
}

export function isPaperOA(p) {
  return Boolean(paperPdfUrl(p));
}

export function paperPrimaryLink(p) {
  return safeUrl(p?.link)
    || safeUrl(p?.payload?.publisher_url)
    || (p?.arxiv_id ? `https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}` : null)
    || (p?.doi ? `https://doi.org/${encodeURIComponent(p.doi)}` : null);
}

export function parseAuthors(authors) {
  if (Array.isArray(authors)) return authors.filter(Boolean).map(String);
  if (typeof authors === 'string' && authors.trim()) {
    return authors.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function formatAuthorsShort(authors, max = 3) {
  const list = parseAuthors(authors);
  if (!list.length) return '';
  if (list.length <= max) return list.join(', ');
  return `${list.slice(0, max).join(', ')} 等 ${list.length} 人`;
}

export function getAccessButtons(p) {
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

export function isInWatchlist(p, watchlist) {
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

export function extractSubScores(llm) {
  if (!llm || llm.heuristic) return [];
  return [
    ['相关', llm.relevance],
    ['新颖', llm.novelty],
    ['实验', llm.rigor],
  ]
    .filter(([, v]) => v != null && Number.isFinite(Number(v)))
    .map(([label, v]) => ({ label, value: Math.round(Number(v)) }));
}

export function renderCitationContext(raw, { maxPreview = 4 } = {}) {
  if (!raw) return null;
  const items = Array.isArray(raw) ? raw : [raw];
  const lines = [];
  for (const item of items) {
    if (!item) continue;
    if (typeof item === 'string') {
      lines.push(el('div', { style: { marginTop: lines.length ? '5px' : '0' } }, item));
      continue;
    }
    if (typeof item === 'object') {
      const title = item.citing_title || item.seed_title || item.seed || item.title || item.source || '';
      const url = safeUrl(item.url || item.link) || doiUrl(item.doi) || arxivAbsUrl(item.arxiv_id) || openalexUrl(item.openalex_id);
      const dateStr = item.published ? String(item.published).slice(0, 10) : (item.year ? String(item.year) : '');
      const intent = Array.isArray(item.intents) ? item.intents.join(' / ') : (item.intent || '');
      const contexts = Array.isArray(item.contexts)
        ? item.contexts.filter(Boolean)
        : [item.context || item.snippet || item.text || ''].filter(Boolean);
      const influential = item.isInfluential || item.is_influential || item.influential;
      const parts = [];
      if (influential) parts.push(el('span', { class: 'badge badge-warn', style: { marginRight: '6px' } }, '关键引用'));
      if (title) {
        parts.push(url
          ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', style: { fontWeight: '550' } }, title)
          : el('strong', null, title));
      }
      if (dateStr) parts.push(el('span', { class: 'meta-muted num', style: { marginLeft: '6px' } }, dateStr));
      if (item.venue) parts.push(el('span', { class: 'meta-muted', style: { marginLeft: '6px' } }, item.venue));
      if (intent) parts.push(el('span', { class: 'meta-muted', style: { marginLeft: '6px' } }, `(${intent})`));
      const row = el('div', { style: { marginTop: lines.length ? '5px' : '0', paddingTop: lines.length ? '5px' : '0', borderTop: lines.length ? '1px solid var(--border)' : 'none' } },
        parts.length ? el('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '2px' } }, parts) : null,
        contexts.map((ctx) => el('div', { style: { marginTop: '2px', color: 'var(--ink-2)' } }, ctx)),
      );
      if (parts.length || contexts.length) lines.push(row);
    }
  }
  if (!lines.length) return null;
  const limit = Math.max(1, Number(maxPreview) || 4);
  if (lines.length <= limit) {
    return el('div', { class: 'paper-citation-box' },
      el('div', { class: 'citation-box-title' }, `引用关联 (${lines.length})`),
      lines,
    );
  }
  return el('div', { class: 'paper-citation-box' },
    el('div', { class: 'citation-box-title' }, `引用关联 (${lines.length})`),
    lines.slice(0, limit),
    el('details', { class: 'citation-more' },
      el('summary', null, `展开其余 ${lines.length - limit} 条引用关联（共 ${lines.length} 条）`),
      el('div', null, lines.slice(limit)),
    ),
  );
}

function singleLine(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

export function formatRisLocal(papers) {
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
      ['UR', paperPrimaryLink(row) || row.link],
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

export function formatBibtexLocal(papers) {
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
      url: paperPrimaryLink(row) || row.link,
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

export function formatGbt7714Local(papers) {
  return papers.map((row, idx) => {
    const authors = parseAuthors(row.authors);
    const authorPart = authors.length > 3
      ? `${authors.slice(0, 3).join(', ')}, et al.`
      : (authors.join(', ') || 'Anon.');
    const year = String(row.published || '').slice(0, 4) || 's.d.';
    const venue = singleLine(row.venue) || (row.arxiv_id ? `arXiv:${row.arxiv_id}` : 'Preprint');
    const doiPart = row.doi ? ` DOI:${row.doi}.` : '';
    return `[${idx + 1}] ${authorPart}. ${singleLine(row.title)}[${row.venue ? 'J' : 'EB/OL'}]. ${venue}, ${year}.${doiPart}`;
  }).join('\n');
}
