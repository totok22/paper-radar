from __future__ import annotations

import json
import re
import shutil
import subprocess
import threading
from pathlib import Path

import requests

from local.server import STATIC, create_server

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "local" / "web"


def _write_minimal_config(tmp_path: Path) -> Path:
    cfg = tmp_path / "config.yaml"
    cfg.write_text(
        "llm:\n"
        "  provider: openai\n"
        "  model: gpt-4o-mini\n"
        "topics:\n"
        "  - id: t1\n"
        "    direction: CV\n"
        "    name: Vision\n"
        "    description: computer vision\n"
        "domain:\n"
        "  enabled: false\n",
        encoding="utf-8",
    )
    return cfg


def test_theme_static_asset_and_csp_head_order(tmp_path, monkeypatch):
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))
    assert "theme.js" in STATIC
    server = create_server(_write_minimal_config(tmp_path), port=0)
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        html_res = requests.get(f"{base}/", timeout=5)
        assert html_res.status_code == 200
        csp = html_res.headers.get("Content-Security-Policy", "")
        assert "default-src 'self'" in csp
        html = html_res.text

        # Avoid inline scripts (blocked by default-src 'self') and ensure theme.js precedes styles.css
        assert not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", html, flags=re.IGNORECASE)
        assert '<meta name="color-scheme" content="light dark">' in html
        theme_idx = html.find('<script src="./theme.js"></script>')
        css_idx = html.find('<link rel="stylesheet" href="./styles.css">')
        assert theme_idx != -1 and css_idx != -1 and theme_idx < css_idx

        js_res = requests.get(f"{base}/theme.js", timeout=5)
        assert js_res.status_code == 200
        assert "javascript" in js_res.headers.get("Content-Type", "")
        assert "pr_theme" in js_res.text
    finally:
        server.shutdown()
        server.server_close()


def test_theme_css_tokens_and_admin_controls():
    css = (WEB / "styles.css").read_text(encoding="utf-8")
    assert "color-scheme: light;" in css
    assert ':root[data-theme="dark"]' in css
    assert "color-scheme: dark;" in css
    assert "@media (prefers-color-scheme: dark)" in css

    admin_js = (WEB / "pages_admin.js").read_text(encoding="utf-8")
    fn_match = re.search(
        r"function renderStorageAndPreferencesTab\(ctx\)\s*\{(?P<body>.*?)^\}",
        admin_js,
        flags=re.DOTALL | re.MULTILINE,
    )
    assert fn_match is not None
    body = fn_match.group("body")
    assert "pref-theme-group" in body
    assert "浅色" in body
    assert "深色" in body
    assert "跟随系统" in body


def test_theme_js_runtime_behavior_with_node():
    node = shutil.which("node")
    if not node:
        return
    script = f"""
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const code = fs.readFileSync({json.dumps(str(WEB / "theme.js"))}, 'utf8');

function createHarness(initialStored, initialDark) {{
  const store = new Map();
  if (initialStored !== null) store.set('pr_theme', initialStored);
  let matchesDark = initialDark;
  const listeners = new Set();
  const root = {{ dataset: {{}}, style: {{}} }};

  const sandbox = {{
    document: {{ documentElement: root }},
    localStorage: {{
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    }},
    window: null,
  }};
  sandbox.window = {{
    matchMedia: (q) => ({{
      get matches() {{ return q === '(prefers-color-scheme: dark)' ? matchesDark : false; }},
      addEventListener: (ev, fn) => {{ if (ev === 'change') listeners.add(fn); }},
      removeEventListener: (ev, fn) => {{ if (ev === 'change') listeners.delete(fn); }},
    }}),
  }};
  vm.runInNewContext(code, sandbox);
  return {{
    api: sandbox.window.__prTheme,
    root,
    store,
    setSystemDark(nextDark) {{
      matchesDark = nextDark;
      for (const fn of listeners) fn({{ matches: nextDark }});
    }},
  }};
}}

// 1. Default system (OS dark -> dark immediately before paint)
const h1 = createHarness(null, true);
assert.equal(h1.root.dataset.themePref, 'system');
assert.equal(h1.root.dataset.theme, 'dark');
assert.equal(h1.root.style.colorScheme, 'dark');

// 2. System change callback reacts immediately while in system mode
let lastEvent = null;
const unsub = h1.api.subscribeSystemChange((v) => {{ lastEvent = v; }});
h1.setSystemDark(false);
assert.equal(lastEvent.pref, 'system');
assert.equal(lastEvent.resolved, 'light');
assert.equal(h1.root.dataset.theme, 'light');
assert.equal(h1.root.style.colorScheme, 'light');

// 3. Explicit dark persists and stays dark across OS light/dark changes
h1.api.setMode('dark');
assert.equal(h1.store.get('pr_theme'), 'dark');
assert.equal(h1.root.dataset.theme, 'dark');
assert.equal(h1.root.style.colorScheme, 'dark');
h1.setSystemDark(false);
assert.equal(h1.root.dataset.theme, 'dark');

// 4. Explicit light persists
h1.api.setMode('light');
assert.equal(h1.store.get('pr_theme'), 'light');
assert.equal(h1.root.dataset.theme, 'light');
assert.equal(h1.root.style.colorScheme, 'light');
h1.setSystemDark(true);
assert.equal(h1.root.dataset.theme, 'light');

// 5. Invalid persisted value falls back to system
const h2 = createHarness('invalid-mode', true);
assert.equal(h2.root.dataset.themePref, 'system');
assert.equal(h2.root.dataset.theme, 'dark');
unsub();
"""
    res = subprocess.run([node, "-e", script], capture_output=True, text=True, check=False)
    assert res.returncode == 0, res.stderr or res.stdout


def test_watchlist_citations_expand_and_collapse_with_node():
    node = shutil.which("node")
    if not node:
        return
    workspace_js_url = (WEB / "pages_workspace.js").resolve().as_uri()
    script = f"""
import assert from 'node:assert/strict';

class FakeNode {{
  constructor(tag) {{
    this.tagName = tag;
    this.children = [];
    this.attrs = {{}};
    this.listeners = {{}};
    this.style = {{}};
    this.dataset = {{}};
    this.textContent = '';
    this.focused = false;
  }}
  set id(v) {{ this.attrs.id = String(v); }}
  get id() {{ return this.attrs.id || ''; }}
  set className(v) {{ this.attrs.class = String(v); }}
  get className() {{ return this.attrs.class || ''; }}
  setAttribute(k, v) {{ this.attrs[k] = String(v); }}
  getAttribute(k) {{ return this.attrs[k] ?? null; }}
  addEventListener(ev, fn) {{ (this.listeners[ev] ||= []).push(fn); }}
  appendChild(child) {{ this.children.push(child); return child; }}
  replaceChildren(...nodes) {{ this.children = nodes; }}
  focus() {{ this.focused = true; }}
  click() {{ for (const fn of (this.listeners.click || [])) fn({{ target: this }}); }}
}}

function walk(node, out = []) {{
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of (node.children || [])) walk(child, out);
  return out;
}}

function textOf(node) {{
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (node.tagName === '#text') return node.textContent;
  return (node.children || []).map(textOf).join('');
}}

const root = new FakeNode('DIV');
globalThis.HTMLElement = FakeNode;
globalThis.Node = FakeNode;
globalThis.window = {{ location: {{ origin: 'http://127.0.0.1:8000' }} }};
globalThis.document = {{
  createElement: (tag) => new FakeNode(tag.toUpperCase()),
  createTextNode: (t) => {{
    const n = new FakeNode('#text');
    n.textContent = String(t);
    return n;
  }},
  getElementById: (id) => walk(root).find((n) => n.attrs && n.attrs.id === id) || null,
}};

const {{ renderWatchlistView }} = await import({json.dumps(workspace_js_url)});

const citations = Array.from({{ length: 21 }}, (_, i) => ({{
  key: `cite-${{i + 1}}`,
  title: `Citing Paper ${{i + 1}}`,
  url: `https://example.org/paper-${{i + 1}}`,
  published: `2026-08-${{String(21 - i).padStart(2, '0')}}`,
  contexts: i === 0 ? ['First context snippet'] : [],
}}));

const state = {{
  loading: {{}},
  errors: {{}},
  watchlist: {{
    papers: [{{ key: 'arxiv:2408.04821', arxiv_id: '2408.04821', title: 'VLM-MPC' }}],
    authors: [],
    versions: {{}},
    citations: {{ 'arxiv:2408.04821': citations }},
  }},
  watchExpandedCitations: new Set(),
}};

const ctx = {{
  state,
  actions: {{
    rerender: () => renderWatchlistView(root, ctx),
    loadWatchlist: async () => {{}},
    trackJobs: () => {{}},
    toast: () => {{}},
  }},
}};

renderWatchlistView(root, ctx);

let list = globalThis.document.getElementById('watch-cites-list-0');
assert.ok(list);
assert.equal(list.children.length, 6);
assert.match(textOf(list), /2026-08-21/);

let toggleBtn = globalThis.document.getElementById('watch-cites-toggle-0');
assert.ok(toggleBtn);
assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
assert.equal(toggleBtn.getAttribute('aria-controls'), 'watch-cites-list-0');
assert.match(textOf(toggleBtn), /展开其余 15 条引用记录/);

// Expand all 21 citations
toggleBtn.click();
list = globalThis.document.getElementById('watch-cites-list-0');
assert.equal(list.children.length, 21);
assert.match(textOf(list), /Citing Paper 21/);
toggleBtn = globalThis.document.getElementById('watch-cites-toggle-0');
assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
assert.match(textOf(toggleBtn), /收起引用记录/);

// Collapse via top button and restore focus to bottom toggle
const topCollapseBtn = walk(root).find(
  (n) => n.tagName === 'BUTTON' && n.getAttribute('aria-expanded') === 'true' && textOf(n).includes('收起 ▴'),
);
assert.ok(topCollapseBtn);
topCollapseBtn.click();
list = globalThis.document.getElementById('watch-cites-list-0');
assert.equal(list.children.length, 6);
toggleBtn = globalThis.document.getElementById('watch-cites-toggle-0');
assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
assert.equal(toggleBtn.focused, true);
"""
    res = subprocess.run(
        [node, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr or res.stdout


def test_updates_panel_repo_links_and_admin_expand_with_node():
    node = shutil.which("node")
    if not node:
        return
    api_js_url = (WEB / "api.js").resolve().as_uri()
    admin_js_url = (WEB / "pages_admin.js").resolve().as_uri()
    script = f"""
import assert from 'node:assert/strict';

class FakeNode {{
  constructor(tag) {{
    this.tagName = tag;
    this.children = [];
    this.attrs = {{}};
    this.listeners = {{}};
    this.style = {{}};
    this.dataset = {{}};
    this.textContent = '';
  }}
  set id(v) {{ this.attrs.id = String(v); }}
  get id() {{ return this.attrs.id || ''; }}
  set className(v) {{ this.attrs.class = String(v); }}
  get className() {{ return this.attrs.class || ''; }}
  set value(v) {{ this.attrs.value = String(v); }}
  get value() {{ return this.attrs.value || ''; }}
  setAttribute(k, v) {{ this.attrs[k] = String(v); }}
  getAttribute(k) {{ return this.attrs[k] ?? null; }}
  addEventListener(ev, fn) {{ (this.listeners[ev] ||= []).push(fn); }}
  appendChild(child) {{ this.children.push(child); return child; }}
  replaceChildren(...nodes) {{ this.children = nodes; }}
  click() {{ for (const fn of (this.listeners.click || [])) fn({{ target: this }}); }}
}}

function walk(node, out = []) {{
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of (node.children || [])) walk(child, out);
  return out;
}}

function textOf(node) {{
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (node.tagName === '#text') return node.textContent;
  return (node.children || []).map(textOf).join('');
}}

const root = new FakeNode('DIV');
globalThis.HTMLElement = FakeNode;
globalThis.Node = FakeNode;
globalThis.window = {{ location: {{ origin: 'http://127.0.0.1:8000' }} }};
globalThis.document = {{
  createElement: (tag) => new FakeNode(tag.toUpperCase()),
  createElementNS: (_ns, tag) => new FakeNode(tag.toUpperCase()),
  createTextNode: (t) => {{
    const n = new FakeNode('#text');
    n.textContent = String(t);
    return n;
  }},
  getElementById: (id) => walk(root).find((n) => n.attrs && n.attrs.id === id) || null,
}};

const {{ parseGitRepoLink }} = await import({json.dumps(api_js_url)});
const {{ renderSettingsView, renderOpsView, renderConfigView }} = await import({json.dumps(admin_js_url)});

// 1. parseGitRepoLink normalizes HTTPS, SSH, slugs and rejects local/unsafe paths
assert.deepEqual(
  parseGitRepoLink('https://github.com/totok22/paper-radar.git'),
  {{ url: 'https://github.com/totok22/paper-radar', label: 'totok22/paper-radar', isGitHub: true }},
);
assert.deepEqual(
  parseGitRepoLink('git@github.com:totok22/paper-radar.git'),
  {{ url: 'https://github.com/totok22/paper-radar', label: 'totok22/paper-radar', isGitHub: true }},
);
assert.deepEqual(
  parseGitRepoLink('totok22/paper-radar', {{ assumeGitHub: true }}),
  {{ url: 'https://github.com/totok22/paper-radar', label: 'totok22/paper-radar', isGitHub: true }},
);
assert.equal(parseGitRepoLink('/tmp/origin.git'), null);
assert.equal(parseGitRepoLink('javascript:alert(1)'), null);

// 2. Updates tab hides raw commit hash in visible text, renders clickable repo + release links, friendly status
const state = {{
  settingsSubtab: 'updates',
  configSubtab: 'profile',
  overview: {{ version: '0.4.0', commit: '1b8ba85', local_schedule: {{ enabled: false }} }},
  updateChannel: 'stable',
  updateCheckedAt: Date.now(),
  updateCheckError: '',
  updateApplyError: '',
  updateCheck: {{
    channel: 'stable',
    available: false,
    latest: null,
    can_apply: true,
    remote: 'origin',
    remote_url: 'https://github.com/totok22/paper-radar.git',
    reason: '没有找到高于当前版本的发布标签',
  }},
  changelog: [
    {{ version: 'v0.4.0', date: '2026-12-09', is_unreleased: false, items: [{{ title: '双仓分离', text: '支持独立数据仓库' }}] }},
    {{ version: 'v0.3.0', date: '2026-12-08', is_unreleased: false, items: [{{ title: '界面主题', text: '支持深浅色切换' }}] }},
    {{ version: 'v0.2.0', date: '2026-12-01', is_unreleased: false, items: [{{ title: '基础功能', text: '初始版本' }}] }},
    {{ version: 'v0.1.0', date: '2026-11-20', is_unreleased: false, items: [{{ title: '原型', text: '内部试用' }}] }},
  ],
  changelogExpanded: false,
  jobs: [],
  loading: {{}},
  errors: {{}},
  preferences: {{ default_notify: 'auto' }},
  githubAccounts: {{ accounts: [], bound: '' }},
  githubLoadedOnce: true,
  runsExpanded: false,
  runs: Array.from({{ length: 35 }}, (_, i) => ({{
    at: `2026-12-${{String(35 - i).padStart(2, '0')}}T08:00:00Z`,
    mode: 'daily',
    stats: {{ candidates: 100 + i, prefiltered: 20, selected: 5, scorer: 'llm', per_source: {{ arxiv: 50 }} }},
  }})),
  expandedProfileTopics: new Set(['t1']),
  expandedZoteroSeeds: new Set(),
  expandedJobLogs: new Set(),
  configDraft: {{
    topics: [{{ id: 't1', name: 'Vision', direction: 'CV', description: 'desc' }}],
    ranking: {{}},
    sources: {{}},
  }},
  interestsProfile: {{
    topics: [{{
      id: 't1',
      name: 'Vision',
      direction: 'CV',
      description: 'desc',
      manual_positive: [],
      manual_negative: [],
      zotero_positive_ids: Array.from({{ length: 16 }}, (_, i) => `ZPOS-${{i + 1}}`),
      zotero_negative_ids: [],
      feedbacks: [],
    }}],
  }},
}};

const ctx = {{
  state,
  actions: {{
    rerender: () => {{}},
    pendingCodeUpdate: () => null,
    checkForUpdate: () => {{}},
    setUpdateChannel: () => {{}},
    applyUpdate: () => {{}},
    loadRuns: () => {{}},
    loadOverview: () => {{}},
    loadGitHub: () => {{}},
    loadJobs: () => {{}},
    loadConfig: () => {{}},
    navigate: () => {{}},
    toast: () => {{}},
  }},
}};

ctx.actions.rerender = () => renderSettingsView(root, ctx);
renderSettingsView(root, ctx);
const updatesText = textOf(root);
assert.ok(!updatesText.includes('1b8ba85'), 'raw commit hash should not appear in visible text');
assert.ok(!updatesText.includes('.git'), 'raw .git suffix should not appear in visible text');
assert.ok(!updatesText.includes('发布标签'), 'developer tag jargon should be replaced with friendly copy');
assert.match(updatesText, /当前已是最新稳定版/);
assert.match(updatesText, /更新日志/);
assert.match(updatesText, /双仓分离/);
assert.ok(!updatesText.includes('v0.1.0'), '4th changelog entry should be collapsed initially');
const links = walk(root).filter((n) => n.tagName === 'A');
assert.ok(links.some((a) => a.attrs.href === 'https://github.com/totok22/paper-radar' && textOf(a).includes('totok22/paper-radar')));
assert.ok(links.some((a) => a.attrs.href === 'https://github.com/totok22/paper-radar/releases'));

const changelogToggle = globalThis.document.getElementById('update-changelog-toggle');
assert.ok(changelogToggle);
changelogToggle.click();
assert.ok(textOf(root).includes('v0.1.0'), 'clicking toggle should reveal older changelog versions');

// 2b. Remote release notes preview renders when an update is available
state.updateCheck = {{
  ...state.updateCheck,
  available: true,
  latest: {{ version: '0.5.0', tag: 'v0.5.0', revision: 'abc1234' }},
  latest_notes: {{
    tag: 'v0.5.0',
    name: 'v0.5.0',
    published_at: '2026-12-15',
    items: [{{ title: '新功能', text: '支持自动摘要对比' }}],
    summary: '',
  }},
}};
renderSettingsView(root, ctx);
assert.match(textOf(root), /v0\\.5\\.0 更新内容/);
assert.match(textOf(root), /支持自动摘要对比/);

// 3. Run history expands from 30 to 35 rows
ctx.actions.rerender = () => renderOpsView(root, ctx);
renderOpsView(root, ctx);
let tbody = globalThis.document.getElementById('ops-runs-tbody');
assert.equal(tbody.children.length, 30);
let runsToggle = globalThis.document.getElementById('ops-runs-toggle');
assert.ok(runsToggle);
assert.match(textOf(runsToggle), /展开其余 5 条运行记录/);
runsToggle.click();
tbody = globalThis.document.getElementById('ops-runs-tbody');
assert.equal(tbody.children.length, 35);
runsToggle = globalThis.document.getElementById('ops-runs-toggle');
assert.equal(runsToggle.getAttribute('aria-expanded'), 'true');
runsToggle.click();
assert.equal(globalThis.document.getElementById('ops-runs-tbody').children.length, 30);

// 4. Zotero seeds (>12) expand to show all 16 items
ctx.actions.rerender = () => renderConfigView(root, ctx);
renderConfigView(root, ctx);
assert.ok(!textOf(root).includes('ZPOS-16'));
const seedToggle = globalThis.document.getElementById('zotero-seeds-toggle-t1-pos');
assert.ok(seedToggle);
assert.match(textOf(seedToggle), /展开全部 16 条/);
seedToggle.click();
assert.ok(textOf(root).includes('ZPOS-16'));
assert.equal(globalThis.document.getElementById('zotero-seeds-toggle-t1-pos').getAttribute('aria-expanded'), 'true');

state.configSubtab = 'sources';
state.configDraft.sources.journals = {{ issns: {{ '期刊别名': '0968090x' }} }};
renderConfigView(root, ctx);
const presetButtons = walk(root).filter((n) => n.tagName === 'BUTTON').map(textOf);
assert.ok(presetButtons.some((text) => text.includes('Journal of Field Robotics')));
assert.ok(!presetButtons.some((text) => text.includes('Transportation Research Part C')));
"""
    res = subprocess.run(
        [node, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr or res.stdout


def test_scale_pagination_links_and_expanded_details_with_node():
    node = shutil.which("node")
    if not node:
        return
    api_js_url = (WEB / "api.js").resolve().as_uri()
    workspace_js_url = (WEB / "pages_workspace.js").resolve().as_uri()
    admin_js_url = (WEB / "pages_admin.js").resolve().as_uri()
    adhoc_js_url = (WEB / "pages_adhoc.js").resolve().as_uri()
    script = rf"""
import assert from 'node:assert/strict';

class FakeNode {{
  constructor(tag) {{
    this.tagName = tag;
    this.children = [];
    this.attrs = {{}};
    this.listeners = {{}};
    this.style = {{}};
    this.dataset = {{}};
    this.textContent = '';
  }}
  set id(v) {{ this.attrs.id = String(v); }}
  get id() {{ return this.attrs.id || ''; }}
  set className(v) {{ this.attrs.class = String(v); }}
  get className() {{ return this.attrs.class || ''; }}
  set value(v) {{ this.attrs.value = String(v); }}
  get value() {{ return this.attrs.value || ''; }}
  setAttribute(k, v) {{ this.attrs[k] = String(v); }}
  getAttribute(k) {{ return this.attrs[k] ?? null; }}
  addEventListener(ev, fn) {{ (this.listeners[ev] ||= []).push(fn); }}
  appendChild(child) {{ this.children.push(child); return child; }}
  replaceChildren(...nodes) {{ this.children = nodes; }}
  click() {{ for (const fn of (this.listeners.click || [])) fn({{ target: this, stopPropagation: () => {{}} }}); }}
}}

function walk(node, out = []) {{
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of (node.children || [])) walk(child, out);
  return out;
}}

function textOf(node) {{
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (node.tagName === '#text') return node.textContent;
  return (node.children || []).map(textOf).join('');
}}

const root = new FakeNode('DIV');
globalThis.HTMLElement = FakeNode;
globalThis.Node = FakeNode;
globalThis.window = {{ location: {{ origin: 'http://127.0.0.1:8000' }} }};
globalThis.document = {{
  createElement: (tag) => new FakeNode(tag.toUpperCase()),
  createElementNS: (_ns, tag) => new FakeNode(tag.toUpperCase()),
  createTextNode: (t) => {{
    const n = new FakeNode('#text');
    n.textContent = String(t);
    return n;
  }},
  getElementById: (id) => walk(root).find((n) => n.attrs && n.attrs.id === id) || null,
}};

const {{ renderCitationContext, parseAuthorLink, openalexUrl, chunkArray }} = await import({json.dumps(api_js_url)});
const {{ renderWatchlistView, renderDownloadsView, renderZoteroView }} = await import({json.dumps(workspace_js_url)});
const {{ renderSettingsView, renderOpsView, renderConfigView }} = await import({json.dumps(admin_js_url)});
const {{ renderAdhocView }} = await import({json.dumps(adhoc_js_url)});

// 1. Shared URL & chunk helpers + enhanced renderCitationContext
assert.equal(parseAuthorLink('A5023888391'), 'https://openalex.org/authors/A5023888391');
assert.equal(parseAuthorLink('0000-0002-1234-567X'), 'https://orcid.org/0000-0002-1234-567X');
assert.equal(parseAuthorLink('S2:12345'), 'https://www.semanticscholar.org/author/12345');
assert.equal(openalexUrl('W440123'), 'https://openalex.org/W440123');
assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);

const citeBox = renderCitationContext(Array.from({{ length: 6 }}, (_, i) => ({{
  citing_title: `Cite ${{i + 1}}`,
  doi: `10.1000/test-${{i + 1}}`,
  published: `2026-10-0${{i + 1}}`,
  venue: 'T-RO',
  contexts: [`First snippet ${{i + 1}}`, `Second snippet ${{i + 1}}`],
}})));
const citeText = textOf(citeBox);
assert.match(citeText, /2026-10-01/);
assert.match(citeText, /Second snippet 1/);
assert.match(citeText, /展开其余 2 条引用关联（共 6 条）/);
assert.ok(walk(citeBox).some((n) => n.tagName === 'A' && n.attrs.href === 'https://doi.org/10.1000%2Ftest-1'));

// 2. Watchlist pagination (>20 papers, >24 authors), OpenAlex link & multi-context
const wlState = {{
  loading: {{}},
  errors: {{}},
  watchExpandedCitations: new Set(),
  watchCitationLimits: {{}},
  watchPapersLimit: 20,
  watchAuthorsExpanded: false,
  watchFilter: '',
  watchlist: {{
    papers: Array.from({{ length: 25 }}, (_, i) => ({{
      key: `oa:W${{100 + i}}`,
      openalex_id: `W${{100 + i}}`,
      title: `Watched Paper ${{i + 1}}`,
    }})),
    authors: Array.from({{ length: 28 }}, (_, i) => `A${{5000 + i}}`),
    versions: {{}},
    citations: {{
      'oa:W100': [{{ title: 'Citing 1', contexts: ['Ctx A', 'Ctx B'] }}],
    }},
  }},
}};
const wlCtx = {{
  state: wlState,
  actions: {{ rerender: () => renderWatchlistView(root, wlCtx), loadWatchlist: async () => {{}}, trackJobs: () => {{}}, toast: () => {{}} }},
}};
renderWatchlistView(root, wlCtx);
assert.ok(!textOf(root).includes('Watched Paper 25'));
assert.ok(!textOf(root).includes('A5027'));
assert.match(textOf(root), /Ctx B/);
assert.ok(walk(root).some((n) => n.tagName === 'A' && n.attrs.href === 'https://openalex.org/W100'));
assert.ok(walk(root).some((n) => n.tagName === 'A' && n.attrs.href === 'https://openalex.org/authors/A5000'));
const wlMorePapers = walk(root).find((n) => n.tagName === 'BUTTON' && textOf(n).includes('显示更多（还有 5 篇）'));
assert.ok(wlMorePapers);
wlMorePapers.click();
assert.ok(textOf(root).includes('Watched Paper 25'));
const wlMoreAuthors = walk(root).find((n) => n.tagName === 'BUTTON' && textOf(n).includes('展开其余 4 位学者'));
assert.ok(wlMoreAuthors);
wlMoreAuthors.click();
assert.ok(textOf(root).includes('A5027'));

// 3. Downloads job queue (>20) + hide raw hex IDs + expandable git_pull files + downloaded files (>30)
const dlState = {{
  loading: {{}},
  errors: {{}},
  downloadSubtab: 'queue',
  jobsLimit: 20,
  downloadedFilesLimit: 30,
  expandedJobLogs: new Set(),
  downloadStats: {{
    total_bytes: 2048,
    providers: [],
    files: Array.from({{ length: 35 }}, (_, i) => ({{
      key: `k-${{i + 1}}`,
      title: `Downloaded PDF ${{i + 1}}`,
      size_bytes: 1024,
      paper: {{ doi: `10.1000/dl-${{i + 1}}` }},
    }})),
  }},
  jobs: [
    {{ id: 'deadbeef1234', kind: 'adhoc_search', status: 'succeeded', created_at: '2026-12-09T00:00:00Z', result: {{ search_id: 'cafebabe9999' }} }},
    {{ id: 'feedface0001', kind: 'git_pull', status: 'succeeded', created_at: '2026-12-08T00:00:00Z', result: {{ updated: ['a.jsonl', 'b.jsonl', 'c.jsonl', 'd.jsonl'] }} }},
    ...Array.from({{ length: 23 }}, (_, i) => ({{
      id: `job-${{i + 3}}`,
      kind: i === 0 ? 'pdf_fetch' : 'fetch',
      status: i === 0 ? 'running' : 'succeeded',
      created_at: `2026-11-${{String(25 - i).padStart(2, '0')}}T00:00:00Z`,
      result: null,
    }})),
  ],
}};
const dlCtx = {{
  state: dlState,
  actions: {{ rerender: () => renderDownloadsView(root, dlCtx), loadJobs: async () => {{}}, loadDownloadStats: async () => {{}}, trackJobs: () => {{}}, navigate: () => {{}}, loadAdhocDetail: () => {{}}, toast: () => {{}} }},
}};
renderDownloadsView(root, dlCtx);
const dlQueueText = textOf(root);
assert.ok(!dlQueueText.includes('#deadbeef1234'));
assert.ok(!dlQueueText.includes('#cafebabe9999'));
assert.match(dlQueueText, /查看检索结果/);
assert.match(dlQueueText, /查看全部 4 个已更新文件/);
assert.match(dlQueueText, /已显示 20 \/ 25 条任务/);
const pickTaskType = (id) => walk(root).find((n) => n.attrs.id === `task-type-${{id}}`).click();
pickTaskType('other');
assert.match(textOf(root), /拉取云端数据/);
assert.doesNotMatch(textOf(root), /PDF 获取/);
dlState.taskStatus = 'active';
renderDownloadsView(root, dlCtx);
assert.match(textOf(root), /没有符合筛选条件的任务/);
pickTaskType('pdf');
assert.match(textOf(root), /PDF 获取/);
assert.doesNotMatch(textOf(root), /拉取云端数据/);
assert.match(textOf(root), /1 条/);

dlState.downloadSubtab = 'files';
renderDownloadsView(root, dlCtx);
assert.ok(!textOf(root).includes('Downloaded PDF 35'));
assert.ok(walk(root).some((n) => n.tagName === 'A' && n.attrs.href === 'https://doi.org/10.1000%2Fdl-1'));
const dlMoreFiles = walk(root).find((n) => n.tagName === 'BUTTON' && textOf(n).includes('显示更多（还有 5 个）'));
assert.ok(dlMoreFiles);
dlMoreFiles.click();
assert.ok(textOf(root).includes('Downloaded PDF 35'));

// 4. Zotero collections (>80) paginate
const zotState = {{
  loading: {{}},
  errors: {{}},
  zoteroCollapsed: new Set(),
  zoteroRowsLimit: 80,
  config: {{ topics: [] }},
  zotero: {{
    collections: Array.from({{ length: 95 }}, (_, i) => ({{ key: `C${{i}}`, name: `Folder ${{i}}`, path: `Folder ${{i}}`, count: 1 }})),
    options: {{}},
  }},
}};
const zotCtx = {{ state: zotState, actions: {{ rerender: () => renderZoteroView(root, zotCtx), updateNavBadges: () => {{}}, navigate: () => {{}}, toast: () => {{}} }} }};
renderZoteroView(root, zotCtx);
assert.ok(!textOf(root).includes('Folder 90'));
assert.match(textOf(root), /已显示 80 \/ 95 个集合/);

// 5. Profile manual seeds & feedbacks expand + Ops >80 runs stepped expand + GitHub/Workspaces links
const adminState = {{
  settingsSubtab: 'github',
  configSubtab: 'profile',
  overview: {{ version: '0.4.1', branch: 'main', sync_branch: 'origin/main', remote_url: 'https://github.com/totok22/paper-radar.git', local_schedule: {{ enabled: false }} }},
  githubAccounts: {{ accounts: [], bound: '' }},
  githubLoadedOnce: true,
  workspaces: {{
    workspaces: [
      {{ id: 'w1', name: 'Main', mode: 'hybrid', config_path: '/tmp/a/config.yaml', has_git: true, remote_url: 'git@github.com:totok22/paper-radar-data.git', is_active: true, exists: true }},
    ],
  }},
  jobs: Array.from({{ length: 8 }}, (_, i) => ({{ id: `j-${{i}}`, kind: 'run', status: 'succeeded', created_at: `2026-12-0${{8 - i}}T00:00:00Z` }})),
  runsExpanded: false,
  runsLimit: 30,
  runs: Array.from({{ length: 95 }}, (_, i) => ({{ at: `2026-12-01T00:00:${{String(i).padStart(2, '0')}}Z`, mode: 'daily', stats: {{ candidates: 10, prefiltered: 5, selected: 2, scorer: 'llm' }} }})),
  expandedProfileTopics: new Set(['t1']),
  expandedZoteroSeeds: new Set(),
  expandedProfileLists: new Set(),
  profileFeedbackLimits: {{}},
  expandedJobLogs: new Set(),
  loading: {{}},
  errors: {{}},
  preferences: {{ default_notify: 'auto' }},
  configDraft: {{ topics: [{{ id: 't1', name: 'Vision', direction: 'CV' }}], ranking: {{}}, sources: {{}} }},
  interestsProfile: {{
    topics: [{{
      id: 't1',
      name: 'Vision',
      direction: 'CV',
      query: 'q0',
      extra_queries: ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7'],
      manual_positive: Array.from({{ length: 11 }}, (_, i) => `MPOS-${{i + 1}}`),
      manual_negative: Array.from({{ length: 10 }}, (_, i) => `MNEG-${{i + 1}}`),
      zotero_positive_ids: [],
      zotero_negative_ids: [],
      feedback_positive: Array.from({{ length: 11 }}, (_, i) => ({{ key: `fb-${{i + 1}}`, label: 1, title: `FB Paper ${{i + 1}}`, created_at: '2026-12-09' }})),
      feedback_negative: [],
    }}],
  }},
}};
const adminCtx = {{
  state: adminState,
  actions: {{ rerender: () => {{}}, loadGitHub: () => {{}}, loadGitHubAccounts: () => {{}}, loadWorkspaces: () => {{}}, loadRuns: () => {{}}, loadOverview: () => {{}}, loadJobs: () => {{}}, loadConfig: () => {{}}, loadPreferences: () => {{}}, navigate: () => {{}}, toast: () => {{}} }},
}};
renderSettingsView(root, adminCtx);
assert.ok(walk(root).some((n) => n.tagName === 'A' && n.attrs.href === 'https://github.com/totok22/paper-radar' && textOf(n).includes('totok22/paper-radar')));
adminState.settingsSubtab = 'workspaces';
renderSettingsView(root, adminCtx);
assert.ok(walk(root).some((n) => n.tagName === 'A' && n.attrs.href === 'https://github.com/totok22/paper-radar-data' && textOf(n).includes('totok22/paper-radar-data')));

adminCtx.actions.rerender = () => renderOpsView(root, adminCtx);
renderOpsView(root, adminCtx);
assert.equal(globalThis.document.getElementById('ops-runs-tbody').children.length, 30);
globalThis.document.getElementById('ops-runs-toggle').click();
assert.equal(globalThis.document.getElementById('ops-runs-tbody').children.length, 80);
assert.match(textOf(root), /继续加载（还有 15 条）/);

adminCtx.actions.rerender = () => renderConfigView(root, adminCtx);
renderConfigView(root, adminCtx);
const profBefore = textOf(root);
assert.ok(!profBefore.includes('MPOS-11'));
assert.ok(!profBefore.includes('MNEG-10'));
assert.ok(!profBefore.includes('FB Paper 11'));
assert.match(profBefore, /展开全部 11 条/);
assert.match(profBefore, /展开其余 3 条/);

// 6. Ad-hoc history rail (>12) and expanded full authors + rigor_hits
const adhocState = {{
  loading: {{}},
  errors: {{}},
  adhocForm: {{ goal: '', preset: 'survey', days: '365', sources: ['arxiv'], top_n: 20 }},
  adhocList: Array.from({{ length: 16 }}, (_, i) => ({{ id: `s-${{i + 1}}`, title: `Search ${{i + 1}}`, created_at: '2026-12-09T00:00:00Z', paper_count: 1 }})),
  adhocActiveId: 's-1',
  adhocActive: {{
    id: 's-1',
    title: 'Search 1',
    stats: {{ candidates: 1, selected: 1 }},
    papers: [{{
      key: 'arxiv:2408.04821',
      title: 'Many Authors Paper',
      authors: ['Author 1', 'Author 2', 'Author 3', 'Author 4', 'Author 5', 'Author 6'],
      arxiv_id: '2408.04821',
      openalex_id: 'W4400001',
      payload: {{ signals: {{ rigor_hits: ['carla', 'nuplan', 'nuscenes', 'waymo'] }} }},
    }}],
  }},
  adhocSelectedKeys: new Set(),
  adhocExpandedAbstracts: new Set(['arxiv:2408.04821']),
}};
const adhocCtx = {{ state: adhocState, actions: {{ rerender: () => renderAdhocView(root, adhocCtx), loadAdhocDetail: () => {{}}, loadAdhocList: () => {{}}, toast: () => {{}} }} }};
renderAdhocView(root, adhocCtx);
const adhocText = textOf(root);
assert.ok(!adhocText.includes('Search 16'));
assert.match(adhocText, /展开其余 4 条（共 16 条）/);
assert.match(adhocText, /基准 carla\/nuplan\/nuscenes \+1/);
assert.match(adhocText, /Author 6/);
assert.match(adhocText, /基准命中：carla \/ nuplan \/ nuscenes \/ waymo/);
assert.ok(walk(root).some((n) => n.tagName === 'A' && n.attrs.href === 'https://openalex.org/W4400001'));
"""
    res = subprocess.run(
        [node, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr or res.stdout




def test_sync_reminders_follow_success_and_do_not_store_credentials(tmp_path, monkeypatch):
    from contextlib import closing
    from types import SimpleNamespace

    import pytest

    from local.server import Console
    from paper_radar.git_state import GitState

    monkeypatch.delenv("OPENALEX_API_KEY", raising=False)
    monkeypatch.setenv("OPENALEX_API_KEY", "mock-env")
    with closing(Console(_write_minimal_config(tmp_path))) as app:
        monkeypatch.setattr(app.jobs, "submit", lambda kind, fn, **kw: fn(lambda _: None))
        monkeypatch.setattr(app, "secrets_status", lambda **kw: {})
        app.save_config({"config": {"lookback_days": 8}})
        app.save_secrets({"values": {"OPENALEX_API_KEY": "mock-private-value"}})
        assert "mock-private-value" not in app.settings.read_text()
        pending = app.options()["pending_sync"]
        assert set(pending) == {"config", "OPENALEX_API_KEY"}

        def fail(*args, **kwargs):
            raise RuntimeError("offline")

        monkeypatch.setattr(GitState, "push", fail)
        with pytest.raises(RuntimeError, match="offline"):
            app.git_job({}, push=True)
        assert app.options()["pending_sync"] == pending

        def push_during_edit(*args, **kwargs):
            app.save_config({"config": {"lookback_days": 15}})
            return {"skipped": []}

        monkeypatch.setattr(GitState, "push", push_during_edit)
        app.git_job({}, push=True)
        assert app.options()["pending_sync"]["config"] != pending["config"]
        monkeypatch.setattr(GitState, "push", lambda *a, **kw: {"skipped": []})
        app.git_job({}, push=True)
        assert set(app.options()["pending_sync"]) == {"OPENALEX_API_KEY"}
        ci = SimpleNamespace(repo="example/test", set_secrets=lambda pairs: {"synced": list(pairs)})
        monkeypatch.setattr(app, "github_ci", lambda: ci)
        app.sync_secrets_github({"keys": ["OPENALEX_API_KEY"]})
        assert not app.options()["pending_sync"]


def test_config_save_notice_and_concurrent_edit_with_node():
    node = shutil.which("node")
    if not node:
        return
    script = f"""
import assert from 'node:assert/strict';
import {{ api }} from {json.dumps((WEB / "api.js").as_uri())};
import {{ handleSaveConfig }} from {json.dumps((WEB / "pages_admin.js").as_uri())};
for (const legacy of [true, false]) {{
  const state = {{
    overview: legacy ? {{}} : {{config_pending: false}},
    configDraft: {{topics: [{{name: 'first'}}]}}, configRevision: 'r1', configDirty: true,
  }};
  const actions = {{rerender() {{}}, updateNavBadges() {{}}, toast() {{}}}};
  api.putConfig = async config => ({{config, revision: 'r2'}});
  await handleSaveConfig({{state, actions}});
  assert.equal(state.configDirty, false);
  assert.equal(legacy ? state.legacyConfigPending : state.overview.config_pending, true);
  state.configDraft.topics[0].name = 'second';
  state.configDirty = true;
  api.putConfig = async config => ({{config, revision: 'r3'}});
  const saving = handleSaveConfig({{state, actions}});
  state.configDraft.topics[0].name = 'third';
  await saving;
  assert.equal(state.configDirty, true);
  assert.equal(state.configBase.topics[0].name, 'second');
  assert.equal(state.configDraft.topics[0].name, 'third');
  assert.equal(state.configRevision, 'r3');
}}
"""
    subprocess.run([node, "--input-type=module", "-e", script], check=True)


def test_reverted_config_clears_only_its_own_reminder(tmp_path):
    from contextlib import closing
    from local.server import Console
    from scripts.init_workspace import init_workspace

    init_workspace(tmp_path, local_only=True)
    with closing(Console(tmp_path / "config.yaml")) as app:
        app._record_changes(changed=["feedback", "LLM_MODEL"])
        draft = app.editor.get()["config"]
        draft["sources"]["journals"]["enabled"] = False
        assert app.save_config({"config": draft})["config_pending"]
        draft["sources"]["journals"]["enabled"] = True
        assert not app.save_config({"config": draft})["config_pending"]
        assert set(app.options()["pending_sync"]) == {"feedback", "LLM_MODEL"}
        assert not app.save_config({"config": draft})["config_pending"]


def test_legacy_sources_are_editable_and_used_by_search(tmp_path):
    from local.config_edit import ConfigEditor
    from paper_radar.config import load_config
    from paper_radar.sources.arxiv import ArxivSource

    path = _write_minimal_config(tmp_path)
    with path.open("a") as f:
        f.write("sources:\n  arxiv:\n    full_categories: [cs.RO]\n    keyword_categories: [cs.AI]\n"
                "    keywords: [driving]\n  semantic_scholar:\n    limit: 80\n")
    editor = ConfigEditor(path, tmp_path / "lock")
    sources = editor.get()["config"]["sources"]
    assert sources["arxiv"]["categories"] == ["cs.RO"]
    assert sources["semantic_scholar"]["per_seed_limit"] == 80
    sources["arxiv"].update(categories=["cs.SY"], category_keywords=["planning"])
    sources["semantic_scholar"]["per_seed_limit"] = 30
    editor.save({"sources": sources})
    cfg = load_config(path)
    assert cfg["sources"]["semantic_scholar"]["limit"] == 30
    queries = ArxivSource(cfg["sources"]["arxiv"], cfg).build_queries()
    assert queries[0] == "cat:cs.SY"
    assert "planning" in queries[1]


def test_edit_back_during_push_keeps_pending_until_synced(tmp_path, monkeypatch):
    from contextlib import closing
    from local.server import Console
    from scripts.init_workspace import init_workspace

    init_workspace(tmp_path, local_only=True)
    with closing(Console(tmp_path / "config.yaml")) as app:
        monkeypatch.setattr(app.jobs, "submit", lambda kind, fn, **kw: fn(lambda _: None))
        app.save_config({"config": {"lookback_days": 8}})

        def push(*args, **kwargs):
            app.save_config({"config": {"lookback_days": 3}})
            return {"skipped": []}

        monkeypatch.setattr(type(app.git), "push", push)
        app.git_job({}, push=True)
        assert "config" in app.options()["pending_sync"]
        assert not app.save_config({"config": {"lookback_days": 8}})["config_pending"]


def test_cloud_push_only_sends_selected_saved_values(tmp_path, monkeypatch):
    from contextlib import closing
    from types import SimpleNamespace
    from local.server import Console

    sent = {}
    monkeypatch.setenv("OPENALEX_API_KEY", "environment-only")
    with closing(Console(_write_minimal_config(tmp_path))) as app:
        monkeypatch.setattr(app.jobs, "submit", lambda kind, fn, **kw: fn(lambda _: None))
        ci = SimpleNamespace(repo="example/demo", set_secrets=lambda pairs: sent.update(pairs) or {"synced": list(pairs)})
        monkeypatch.setattr(app, "github_ci", lambda: ci)
        app.secrets.save({"LLM_MODEL": "demo", "LLM_API_KEY": "other"}, [])
        app.sync_secrets_github({"keys": ["LLM_MODEL", "OPENALEX_API_KEY"], "saved_only": True,
                                 "repository": "example/demo"})
        assert sent == {"LLM_MODEL": "demo"}


def test_weekly_respects_console_options():
    from paper_radar.weekly import build_card, maybe_weekly

    assert maybe_weekly({"weekly": {"enabled": False}}, None, {}, True) is None
    rows = [{"title": str(i), "link": "https://example.org", "score": 1} for i in range(3)]
    card = build_card({"group": rows}, "2026-12-18", 7, top_n=1)
    assert "另有 2 篇" in json.dumps(card, ensure_ascii=False)
