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

export const api = {
  getOverview: () => requestJson('/api/overview'),
  getPapers: () => requestJson('/api/papers'),
  postFeedback: (key, label) => requestJson('/api/feedback', {
    method: 'POST',
    body: JSON.stringify({ key, label }),
  }),
  postRead: (key, read) => requestJson('/api/read', {
    method: 'POST',
    body: JSON.stringify({ key, read: Boolean(read) }),
  }),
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
  postRun: (dryRun, days) => {
    const body = { dry_run: Boolean(dryRun) };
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
  getSecrets: () => requestJson('/api/secrets'),
  saveSecrets: (values, clear = []) => requestJson('/api/secrets', {
    method: 'PUT',
    body: JSON.stringify({ values, clear }),
  }),
  testFeishu: (webhook = '', secret = '') => requestJson('/api/secrets/test-feishu', {
    method: 'POST',
    body: JSON.stringify({ webhook, secret }),
  }),
  syncSecretsGitHub: (keys = null) => requestJson('/api/secrets/sync-github', {
    method: 'POST',
    body: JSON.stringify(keys ? { keys } : {}),
  }),
  getEvalCases: () => requestJson('/api/eval-cases'),
  saveEvalCases: (cases) => requestJson('/api/eval-cases', {
    method: 'PUT',
    body: JSON.stringify({ cases }),
  }),
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'circle', 'line', 'path', 'rect', 'polyline', 'polygon', 'g']);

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

const radarDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit' });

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
    zotero_sync: 'Zotero 同步',
    watchlist_refresh: '追踪刷新',
    run: '雷达运行',
    eval: '回归测试',
    git_pull: '拉取云端数据',
    git_sync: '推送配置到云端',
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
