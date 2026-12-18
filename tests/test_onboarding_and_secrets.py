"""Tests for .env loading, visual secrets API, init workspace, eval editing, and Ubuntu service."""
from __future__ import annotations

import json
import os
import stat
import sys
import urllib.request
from pathlib import Path

import pytest

from local.linux import install as linux_install
from local.secrets_store import SecretsStore, mask_value
from local.server import create_server
from paper_radar.config import load_config, parse_dotenv
from scripts.init_workspace import init_workspace


def _http_json(url: str, *, method: str = "GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def test_parse_dotenv_and_load_config_auto_reads_dotenv(tmp_path, monkeypatch):
    monkeypatch.delenv("FEISHU_WEBHOOK", raising=False)
    monkeypatch.delenv("FEISHU_SECRET", raising=False)
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)

    (tmp_path / ".env").write_text(
        '# comment\n'
        'export FEISHU_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/abc12345\n'
        'FEISHU_SECRET="sec-xyz-9999"\n'
        "LLM_API_KEY='sk-test-deepseek-0001'\n"
        'LLM_MODEL=deepseek-chat\n',
        encoding="utf-8",
    )
    (tmp_path / "config.yaml").write_text(
        "topics:\n"
        "  - id: t1\n"
        "    direction: NLP\n"
        "    name: Reasoning\n"
        "    description: llm reasoning\n"
        "domain:\n"
        "  enabled: false\n",
        encoding="utf-8",
    )

    parsed = parse_dotenv(tmp_path / ".env")
    assert parsed["FEISHU_WEBHOOK"].endswith("/abc12345")
    assert parsed["FEISHU_SECRET"] == "sec-xyz-9999"
    assert parsed["LLM_API_KEY"] == "sk-test-deepseek-0001"

    cfg = load_config(tmp_path / "config.yaml")
    assert cfg["feishu"]["webhook"].endswith("/abc12345")
    assert cfg["feishu"]["secret"] == "sec-xyz-9999"
    assert cfg["llm"]["api_key"] == "sk-test-deepseek-0001"
    assert cfg["llm"]["model"] == "deepseek-chat"

    # Real environment variable takes precedence over .env (CI behavior)
    monkeypatch.setenv("LLM_MODEL", "deepseek-flash")
    cfg2 = load_config(tmp_path / "config.yaml")
    assert cfg2["llm"]["model"] == "deepseek-flash"


def test_secrets_store_save_mask_clear_and_feishu_test(tmp_path, monkeypatch):
    for key in ("FEISHU_WEBHOOK", "FEISHU_SECRET", "LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL"):
        monkeypatch.delenv(key, raising=False)

    store = SecretsStore(tmp_path)
    st = store.save({
        "FEISHU_WEBHOOK": "https://open.feishu.cn/open-apis/bot/v2/hook/token-1234",
        "FEISHU_SECRET": "my-signing-secret-5678",
        "LLM_API_KEY": "sk-1234567890abcd",
        "LLM_BASE_URL": "https://api.deepseek.com",
        "LLM_MODEL": "deepseek-flash",
    })
    assert st["dotenv_exists"] is True
    assert st["values"]["FEISHU_WEBHOOK"]["configured"] is True
    assert "token-1234" not in st["values"]["FEISHU_WEBHOOK"]["preview"]
    assert st["values"]["FEISHU_WEBHOOK"]["preview"].endswith("1234")
    assert "value" not in st["values"]["FEISHU_WEBHOOK"]
    assert st["values"]["LLM_MODEL"]["value"] == "deepseek-flash"

    if os.name != "nt":
        mode = stat.S_IMODE((tmp_path / ".env").stat().st_mode)
        assert mode == 0o600

    # Blank secret does not wipe existing value
    st2 = store.save({"FEISHU_SECRET": ""})
    assert st2["values"]["FEISHU_SECRET"]["configured"] is True

    # Test Feishu send uses saved webhook & secret
    captured = {}

    def fake_send(cards, webhook, secret="", **_kwargs):
        captured["cards"] = cards
        captured["webhook"] = webhook
        captured["secret"] = secret
        return 1

    monkeypatch.setattr("local.secrets_store.feishu_push.send", fake_send)
    res = store.test_feishu()
    assert res == {"sent": True, "signed": True}
    assert captured["webhook"].endswith("token-1234")
    assert captured["secret"] == "my-signing-secret-5678"
    assert len(captured["cards"]) == 1

    # Clear removes secret cleanly
    st3 = store.save({}, clear=["FEISHU_SECRET"])
    assert st3["values"]["FEISHU_SECRET"]["configured"] is False
    assert mask_value("sk-1234567890") == "sk••••7890"


def test_secrets_and_eval_and_sync_mode_http_endpoints(tmp_path, monkeypatch):
    for key in ("FEISHU_WEBHOOK", "FEISHU_SECRET", "LLM_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr("local.secrets_store.shutil.which", lambda name: None)

    (tmp_path / "config.yaml").write_text(
        "topics:\n"
        "  - id: t1\n"
        "    direction: CV\n"
        "    name: Vision\n"
        "    description: computer vision\n"
        "domain:\n"
        "  enabled: false\n",
        encoding="utf-8",
    )
    server = create_server(tmp_path / "config.yaml", port=0)
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}"
    import threading
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        code, initial = _http_json(f"{base}/api/secrets")
        assert code == 200
        assert initial["values"]["FEISHU_WEBHOOK"]["configured"] is False
        assert initial["readiness"]["gh_authed"] is False

        code, saved = _http_json(f"{base}/api/secrets", method="PUT", body={
            "values": {
                "FEISHU_WEBHOOK": "https://open.feishu.cn/open-apis/bot/v2/hook/demo9999",
                "LLM_API_KEY": "sk-demo-key-4321",
            }
        })
        assert code == 200
        assert saved["values"]["FEISHU_WEBHOOK"]["configured"] is True
        assert saved["values"]["LLM_API_KEY"]["configured"] is True

        # Eval cases GET/PUT
        code, ev = _http_json(f"{base}/api/eval-cases")
        assert code == 200
        assert ev["cases"] == []
        assert ev["domain_enabled"] is False

        code, ev2 = _http_json(f"{base}/api/eval-cases", method="PUT", body={
            "cases": [{"id": "c1", "title": "My Paper", "in_domain": True}]
        })
        assert code == 200
        assert len(ev2["cases"]) == 1

        # Pure-local sync mode toggle
        code, mode = _http_json(f"{base}/api/sync-mode", method="POST", body={"auto_pull": False})
        assert code == 200
        assert mode == {"auto_pull": False}
        _, ov = _http_json(f"{base}/api/overview")
        assert ov["auto_pull"] is False
    finally:
        server.shutdown()
        server.server_close()


def test_zotero_web_settings_round_trip_and_failed_secret_write(tmp_path, monkeypatch):
    from urllib.error import HTTPError
    from threading import Thread

    monkeypatch.setattr("local.secrets_store.shutil.which", lambda name: None)
    for key in ("ZOTERO_ID", "ZOTERO_KEY"):
        monkeypatch.delenv(key, raising=False)
    config_path = tmp_path / "config.yaml"
    config_path.write_text(
        "zotero:\n  enabled: true\n  library_type: groups\n"
        "  library_id: 123\n  api_key: legacy-key-xyz\n  manifest_path: data/local.json\n",
        encoding="utf-8",
    )
    server = create_server(config_path, port=0)
    url = f"http://127.0.0.1:{server.server_address[1]}/api/secrets?cloud=0"
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        _, initial = _http_json(url)
        assert initial["zotero_web"] == {"library_type": "group", "enabled": True}
        assert initial["values"]["ZOTERO_ID"]["value"] == "123"
        assert initial["values"]["ZOTERO_KEY"]["configured"] is True
        assert "legacy-key-xyz" not in json.dumps(initial)

        _, saved = _http_json(url, method="PUT", body={
            "zotero_web": {"library_type": "user", "enabled": False},
            "values": {"ZOTERO_ID": "456", "ZOTERO_KEY": "test-zotero-key"},
        })
        assert saved["zotero_web"] == {"library_type": "user", "enabled": False}
        assert saved["values"]["ZOTERO_ID"]["value"] == "456"
        assert "test-zotero-key" not in json.dumps(saved)
        assert "test-zotero-key" not in config_path.read_text(encoding="utf-8")
        assert "ZOTERO_ID" not in os.environ and "ZOTERO_KEY" not in os.environ
        cfg = load_config(config_path, check=False)["zotero"]
        assert (cfg["library_type"], cfg["library_id"], cfg["api_key"]) == ("user", "456", "test-zotero-key")
        assert cfg["manifest_path"] == "data/local.json"

        before_config = config_path.read_bytes()
        before_env = (tmp_path / ".env").read_bytes()
        with pytest.raises(HTTPError) as failure:
            _http_json(url, method="PUT", body={
                "zotero_web": {"library_type": "group"},
                "values": {"ZOTERO_ID": "789", "ZOTERO_KEY": "invalid\nkey"},
            })
        assert failure.value.code == 400
        assert config_path.read_bytes() == before_config
        assert (tmp_path / ".env").read_bytes() == before_env
    finally:
        server.shutdown()
        server.server_close()
        server.app.close()


def test_init_workspace_and_config_example_validates(tmp_path):
    repo_root = Path(__file__).resolve().parents[1]
    # Validate shipped config.example.yaml directly
    cfg = load_config(repo_root / "config.example.yaml")
    assert cfg["domain"]["enabled"] is True
    assert cfg["institution"]["enabled"] is False
    assert len(cfg["topics"]) == 10
    assert all(src["enabled"] for src in cfg["sources"].values())
    assert len(cfg["sources"]["journals"]["issns"]) == 23
    assert cfg["sources"]["arxiv"]["full_categories"] == ["cs.RO", "eess.SY", "cs.SY"]
    assert cfg["sources"]["semantic_scholar"]["limit"] == 80

    # Simulate a forked repo with old history & reports
    (tmp_path / "config.example.yaml").write_text((repo_root / "config.example.yaml").read_text(encoding="utf-8"), encoding="utf-8")
    (tmp_path / ".env.example").write_text((repo_root / ".env.example").read_text(encoding="utf-8"), encoding="utf-8")
    (tmp_path / "config.yaml").write_text("old: true\n", encoding="utf-8")
    (tmp_path / "data").mkdir()
    (tmp_path / "data/pushed.jsonl").write_text('{"key":"old"}\n', encoding="utf-8")
    (tmp_path / "data/state.sqlite").write_bytes(b"legacy")
    (tmp_path / "reports").mkdir()
    (tmp_path / "reports/2026-11-03.md").write_text("# old", encoding="utf-8")

    res = init_workspace(tmp_path, force=True, clean_reports=True, local_only=True)
    assert "config.yaml" in res["actions"]
    assert "auto_pull=false" in res["actions"]
    assert (tmp_path / ".env").is_file()
    assert (tmp_path / "data/pushed.jsonl").read_text(encoding="utf-8") == ""
    assert not (tmp_path / "data/state.sqlite").exists()
    assert not (tmp_path / "reports/2026-11-03.md").exists()
    from local.eval_runner import evaluate
    report = evaluate(cfg, tmp_path / "data/eval_set.json")
    assert report["total"] == report["passed"] == 6
    assert json.loads((tmp_path / ".cache/console.json").read_text(encoding="utf-8"))["auto_pull"] is False


def test_ubuntu_systemd_prepare(tmp_path):
    linux_install.main(["--prepare", str(tmp_path)])
    unit = tmp_path / linux_install.SERVICE_NAME
    assert unit.is_file()
    text = unit.read_text(encoding="utf-8")
    assert "-m paper_radar ui" in text
    assert "REPOSITORY" not in text
    assert "PYTHON" not in text
    assert str(Path(sys.executable)) in text


def test_045_starter_upgrades_once_and_keeps_custom_settings(tmp_path, monkeypatch):
    from contextlib import closing
    import yaml
    from local.server import Console

    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "registry.json"))
    root = tmp_path / "data-repo"
    init_workspace(root, with_workflow=True)
    path = root / "config.yaml"
    old = yaml.safe_load((Path(__file__).parents[1] / "local/starter_045.yaml").read_text(encoding="utf-8"))
    old["schedule"] = {"cron": "45 1 * * 2"}
    old["sources"]["openalex"]["per_query"] = 37
    path.write_text(yaml.safe_dump(old, allow_unicode=True), encoding="utf-8")
    examples = root / "data/eval_set.json"
    examples.write_text('{"cases": []}', encoding="utf-8")
    (root / ".env").write_text("LLM_MODEL=custom\n", encoding="utf-8")
    with closing(Console(path)) as app:
        cfg = app.editor.get()["config"]
        assert len(cfg["topics"]) == 10 and cfg["domain"]["enabled"]
        assert len(cfg["sources"]["journals"]["issns"]) == 23
        assert cfg["sources"]["openalex"]["per_query"] == 37
        assert cfg["schedule"]["cron"] == "45 1 * * 2"
        assert len(app.eval_cases()["cases"]) == 6
        assert set(app.options()["pending_sync"]) == {"config"}
        app.save_config({"config": {"sources": {"journals": {"enabled": False}}}})
    before = path.read_bytes()
    with closing(Console(path)) as app:
        assert not app.config()["sources"]["journals"]["enabled"]
    assert path.read_bytes() == before
    assert (root / ".env").read_text() == "LLM_MODEL=custom\n"

    old["topics"][0]["name"] = "My research"
    path.write_text(yaml.safe_dump(old), encoding="utf-8")
    before = path.read_bytes()
    with closing(Console(path)):
        assert path.read_bytes() == before
