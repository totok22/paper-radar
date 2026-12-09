"""Offline tests for the bundled paper-radar skill scripts."""
from __future__ import annotations

from contextlib import closing
import json
import sys
from pathlib import Path

import pytest
import requests
import yaml

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "skills" / "paper-radar" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import _workspace  # noqa: E402
import adhoc_search  # noqa: E402
from paper_radar import adhoc  # noqa: E402
from paper_radar.models import Paper  # noqa: E402
from paper_radar.sources.openalex import OpenAlexSource  # noqa: E402
from paper_radar.store import Store  # noqa: E402


@pytest.fixture(autouse=True)
def _block_network(monkeypatch):
    def fail(*_args, **_kwargs):
        pytest.fail("Unexpected external request")

    monkeypatch.setattr(requests.Session, "request", fail)


def _write_config(tmp_path: Path) -> Path:
    cfg_path = tmp_path / "config.yaml"
    cfg_path.write_text(
        yaml.safe_dump(
            {
                "topics": [
                    {
                        "id": "vla",
                        "name": "VLA",
                        "direction": "Driving",
                        "description": "Vision-language-action autonomous driving",
                        "query": "vision language action driving",
                    }
                ],
                "domain": {"enabled": False},
                "sources": {
                    "openalex": {"enabled": True},
                    "journals": {"issns": {"IEEE T-ITS": "1524-9050"}},
                },
                "quality": {"hf_upvotes": False, "author_hindex": False, "openreview": False},
                "report_dir": str(tmp_path / "reports"),
                "state_db": str(tmp_path / "data" / "state.sqlite"),
            }
        ),
        encoding="utf-8",
    )
    return cfg_path


def test_adhoc_search_script_dedups_by_default_and_writes_out(tmp_path, monkeypatch, capsys):
    cfg_path = _write_config(tmp_path)
    seen = Paper(
        title="Existing VLA Driving Paper",
        abstract="Already pushed earlier.",
        arxiv_id="2408.00001",
    )
    fresh = Paper(
        title="Fresh Vision Language Action Planner",
        abstract="Vision language action planning for autonomous driving.",
        arxiv_id="2408.00002",
        doi="10.1109/tits.2026.00002",
    )
    with closing(Store(tmp_path / "data" / "state.sqlite")) as store:
        store.mark_pushed([seen], delivery="local")

    monkeypatch.setattr(OpenAlexSource, "fetch", lambda _self, _topics: [seen, fresh])
    monkeypatch.setattr(adhoc, "resolve_pdfs", lambda *args: None)

    out_path = tmp_path / "search.json"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "adhoc_search.py",
            "-c",
            str(cfg_path),
            "vision language action driving",
            "--source",
            "openalex",
            "--no-llm",
            "--out",
            str(out_path),
        ],
    )
    adhoc_search.main()
    captured = capsys.readouterr()
    summary = json.loads(captured.out)
    assert summary["path"] == str(out_path)
    assert summary["stats"]["selected"] == 1
    assert "Source openalex: 2 papers" in captured.err

    saved = json.loads(out_path.read_text(encoding="utf-8"))
    assert [row["key"] for row in saved["papers"]] == [fresh.key]
    assert saved["params"]["skip_dedup"] is False
    # Output file can be fed directly into fetch_pdf.py / verify_bib.py via _workspace.rows.
    assert [row["key"] for row in _workspace.rows(out_path)] == [fresh.key]


def test_adhoc_search_script_merges_params_and_cli_flags(tmp_path, monkeypatch, capsys):
    cfg_path = _write_config(tmp_path)
    params_path = tmp_path / "params.json"
    params_path.write_text(
        json.dumps({"goal": "Initial goal", "top_n": 5, "sources": ["arxiv"]}),
        encoding="utf-8",
    )
    captured_call = {}

    def fake_run(_cfg, params, *, store=None, log=None):
        captured_call["params"] = params
        captured_call["has_store"] = store is not None
        return {"params": params, "stats": {"selected": 0}, "papers": []}

    monkeypatch.setattr(adhoc_search, "run_adhoc_search", fake_run)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "adhoc_search.py",
            "-c",
            str(cfg_path),
            "Embodied driving",
            "--params",
            str(params_path),
            "--query",
            "embodied driving",
            "--preset",
            "seeds",
            "--days",
            "90",
            "--source",
            "openalex",
            "crossref",
            "--seed",
            "2408.04821",
            "--issn",
            "1558-3783",
            "--journals",
            "--verify-status",
            "--tier",
            "published",
            "--top",
            "12",
            "--prompt",
            "Prefer closed-loop tests",
            "--no-llm",
            "--include-known",
        ],
    )
    adhoc_search.main()
    stdout = json.loads(capsys.readouterr().out)
    assert stdout["stats"]["selected"] == 0
    assert captured_call["has_store"] is True
    assert captured_call["params"] == {
        "goal": "Embodied driving",
        "queries": ["embodied driving"],
        "preset": "seeds",
        "days": 90,
        "sources": ["openalex", "crossref"],
        "seed_ids": ["2408.04821"],
        "journal_issns": ["1558-3783"],
        "use_configured_journals": True,
        "verify_status": True,
        "publication_tiers": ["published"],
        "top_n": 12,
        "custom_prompt": "Prefer closed-loop tests",
        "use_llm": False,
        "skip_dedup": True,
    }


def test_workspace_rows_accepts_list_and_rejects_invalid(tmp_path):
    arr = tmp_path / "list.json"
    arr.write_text(json.dumps(["2408.04821", {"doi": "10.1000/test"}]), encoding="utf-8")
    assert _workspace.rows(arr) == ["2408.04821", {"doi": "10.1000/test"}]

    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"unexpected": 1}), encoding="utf-8")
    with pytest.raises(SystemExit):
        _workspace.rows(bad)
