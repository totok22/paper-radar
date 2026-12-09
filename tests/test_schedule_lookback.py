import base64
from datetime import datetime, timezone

import pytest

from local.config_edit import ConfigEditor
from local.github_ci import GitHubCI
from paper_radar.config import load_config
from paper_radar.pipeline import Lookback, _lookback, effective_lookback
from paper_radar.validate import ConfigError, validate_domain_schedule
from scripts.init_workspace import init_workspace


TODAY = datetime(2026, 1, 26, 0, 30, tzinfo=timezone.utc)
ADAPTIVE = {"lookback_mode": "adaptive", "cron": "30 0 * * 1"}


def test_first_run_of_separate_data_workspace(tmp_path):
    init_workspace(tmp_path, with_workflow=True)
    path = tmp_path / "config.yaml"
    cfg = load_config(path)
    assert (tmp_path / ".github/workflows/daily.yml").is_file()
    assert (tmp_path / "data/runs.jsonl").read_text() == ""
    assert effective_lookback(cfg, [], today=TODAY) == 14

    editor = ConfigEditor(path, tmp_path / "config.lock")
    current = editor.get()
    editor.save({"schedule": {"first_lookback_days": 28}}, current["revision"])
    assert editor.get()["config"]["schedule"]["first_lookback_days"] == 28
    assert effective_lookback(load_config(path), [], today=TODAY) == 28


@pytest.mark.parametrize(("last_day", "expected"), [(25, 3), (19, 9), (12, 16)])
def test_adaptive_follows_successful_runs_even_after_a_schedule_change(last_day, expected):
    runs = [{"at": f"2026-01-{last_day}T00:35:00+00:00"}]
    for cron in ("30 0 * * 1", "30 0 * * *"):
        assert effective_lookback({"schedule": ADAPTIVE | {"cron": cron}}, runs, today=TODAY) == expected


def test_catchup_limit_and_a_short_manual_run():
    cfg = {"schedule": ADAPTIVE}
    runs = [
        {"at": TODAY.isoformat(), "dry_run": True},
        {"at": TODAY.isoformat(), "success": False},
        {"at": TODAY.isoformat(), "stats": {"no_mark": True}},
        {"at": TODAY.isoformat(), "stats": {"lookback_partial_override": True}},
        {"at": "2025-12-22T00:30:00+00:00"},
    ]
    assert _lookback(cfg, runs, TODAY) == Lookback(30, omitted_days=7)
    assert _lookback(cfg | {"_days_override": 7}, runs, TODAY) == Lookback(7, partial_override=True)
    assert _lookback(cfg | {"_days_override": 42}, runs, TODAY) == Lookback(42)
    monthly = {"schedule": ADAPTIVE | {"cron": "30 0 26 * *"}}
    assert _lookback(monthly, runs, TODAY) == Lookback(37)


@pytest.mark.parametrize("value", [0, 366, 7.5, True])
def test_first_range_requires_a_supported_integer(value):
    with pytest.raises(ConfigError, match="首次检索范围"):
        validate_domain_schedule({"schedule": ADAPTIVE | {"first_lookback_days": value}})


def test_explicit_fixed_and_legacy_configs_keep_their_ranges():
    cfg = {"lookback_days": 5}
    assert effective_lookback(cfg | {"schedule": {"auto_lookback": True}}, [], today=TODAY) == 5
    fixed = {"schedule": ADAPTIVE | {"lookback_mode": "fixed", "first_lookback_days": 28}}
    assert effective_lookback(cfg | fixed, [], today=TODAY) == 5


def test_cloud_dispatch_uses_the_range_supported_by_a_generated_workflow(tmp_path, monkeypatch):
    init_workspace(tmp_path, with_workflow=True)
    workflow = (tmp_path / ".github/workflows/daily.yml").read_bytes()
    ci = object.__new__(GitHubCI)
    ci.repo = "test-owner/test-repo"
    ci.workflow = f"repos/{ci.repo}/actions/workflows/daily.yml"
    ci.gh_user = None
    requests = []

    def api(path, method="GET", body=None):
        if method == "POST":
            requests.append(body)
        elif "/contents/" in path:
            return {"content": base64.b64encode(workflow).decode()}
        elif path == ci.workflow:
            return {"state": "active"}
        else:
            return {"default_branch": "main"}

    monkeypatch.setattr(ci, "api", api)
    assert ci.status()["can_dispatch_days"]
    assert ci.dispatch(28)["submitted"]
    assert requests == [{"ref": "main", "inputs": {"days": "28", "dry_run": "false"}}]
