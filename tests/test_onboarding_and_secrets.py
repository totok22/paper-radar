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


def test_init_workspace_and_config_example_validates(tmp_path):
    repo_root = Path(__file__).resolve().parents[1]
    # Validate shipped config.example.yaml directly
    cfg = load_config(repo_root / "config.example.yaml")
    assert cfg["domain"]["enabled"] is False
    assert cfg["institution"]["enabled"] is False
    assert len(cfg["topics"]) >= 1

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
    assert json.loads((tmp_path / "data/eval_set.json").read_text(encoding="utf-8")) == {"cases": []}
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
