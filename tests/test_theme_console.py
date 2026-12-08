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
