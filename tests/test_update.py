from __future__ import annotations

import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from threading import Event, Thread

import pytest
import requests

from paper_radar import __version__, update

ROOT = Path(__file__).resolve().parents[1]
FIXTURE_VERSION = "0.2.0"


def _git(path, *args, check=True):
    return subprocess.run(["git", "-C", str(path), *args], check=check,
                          capture_output=True, text=True).stdout.strip()


def _commit(path, message):
    _git(path, "add", "-A")
    _git(path, "commit", "-m", message)


def _version(path, value):
    (path / "paper_radar/__init__.py").write_text(f'__version__ = "{value}"\n', encoding="utf-8")


@pytest.fixture(autouse=True)
def _identity(monkeypatch):
    monkeypatch.setenv("GIT_AUTHOR_NAME", "Radar Test")
    monkeypatch.setenv("GIT_AUTHOR_EMAIL", "test@example.test")
    monkeypatch.setenv("GIT_COMMITTER_NAME", "Radar Test")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "test@example.test")


@pytest.fixture
def repositories(tmp_path, monkeypatch):
    monkeypatch.setattr(update, "__version__", FIXTURE_VERSION)
    origin, source, checkout = tmp_path / "origin.git", tmp_path / "source", tmp_path / "checkout"
    origin.mkdir()
    source.mkdir()
    _git(origin, "init", "--bare", "-b", "main")
    _git(source, "init", "-b", "main")
    _git(source, "remote", "add", "origin", str(origin))
    (source / "paper_radar").mkdir()
    (source / "local").mkdir()
    _version(source, FIXTURE_VERSION)
    (source / "requirements.txt").write_text("alpha\n", encoding="utf-8")
    (source / "local/console.py").write_text("VALUE = 1\n", encoding="utf-8")
    _commit(source, "seed")
    _git(source, "push", "-u", "origin", "main")
    _git(tmp_path, "clone", str(origin), str(checkout))
    return {"origin": origin, "source": source, "checkout": checkout}


def _release(repo, version, tag_args):
    _version(repo["source"], version)
    (repo["source"] / "requirements.txt").write_text(f"alpha\n{version}\n", encoding="utf-8")
    (repo["source"] / f"paper_radar/{version.replace('.', '_').replace('-', '_')}.py").write_text(
        "RELEASE = True\n", encoding="utf-8")
    _commit(repo["source"], f"release {version}")
    _git(repo["source"], "tag", *tag_args)
    _git(repo["source"], "push", "origin", "main", "--tags")


def test_configured_upstream_remote_is_used(repositories):
    repo = repositories
    _release(repo, "0.2.1", ("v0.2.1",))
    _git(repo["checkout"], "remote", "rename", "origin", "upstream")
    _git(repo["checkout"], "branch", "--set-upstream-to=upstream/main", "main")

    checked = update.check_update("stable", root=repo["checkout"])
    assert checked["remote"] == "upstream"
    assert checked["latest"]["tag"] == "v0.2.1"
    result = update.apply_update("stable", "v0.2.1", checked["latest"]["revision"], root=repo["checkout"])
    assert result["revision"] == _git(repo["source"], "rev-parse", "v0.2.1")


def test_stable_check_and_fast_forward_apply(repositories):
    repo = repositories
    source, checkout = repo["source"], repo["checkout"]
    before = _git(checkout, "rev-parse", "--short=7", "HEAD")
    assert update.running_commit(checkout) == before
    local_file = checkout / "data/local.json"
    local_file.parent.mkdir()
    local_file.write_text("keep me\n", encoding="utf-8")

    (source / "requirements.txt").write_text("alpha\nbeta\n", encoding="utf-8")
    (source / "paper_radar/newmod.py").write_text("NEW = True\n", encoding="utf-8")
    _version(source, "0.2.1")
    _commit(source, "release 0.2.1")
    _git(source, "tag", "-a", "v0.2.1", "-m", "v0.2.1")
    _git(source, "push", "origin", "main", "--tags")
    revision = _git(source, "rev-parse", "v0.2.1^{}")

    checked = update.check_update("stable", root=checkout)
    assert checked["available"] is True
    assert checked["latest"] == {"version": "0.2.1", "tag": "v0.2.1", "revision": revision}
    assert checked["current_version"] == FIXTURE_VERSION
    assert checked["can_apply"] is True

    branch = _git(checkout, "branch", "--show-current")
    result = update.apply_update("stable", "v0.2.1", checked["latest"]["revision"], root=checkout)

    assert result["requirements_changed"] is True
    assert result["restart_required"] is True
    assert "requirements.txt" in result["changed_files"]
    assert "paper_radar/newmod.py" in result["changed_files"]
    assert any("pip install" in line for line in result["instructions"])
    assert any("重启" in line for line in result["instructions"])
    assert _git(checkout, "rev-parse", "HEAD") == revision
    assert _git(checkout, "branch", "--show-current") == branch
    assert local_file.read_text(encoding="utf-8") == "keep me\n"
    assert (checkout / "paper_radar/__init__.py").read_text(encoding="utf-8").strip() == '__version__ = "0.2.1"'
    # The running process still reports the code it loaded until it restarts.
    assert update.running_commit(checkout) == before
    assert update.identity()["version"] == FIXTURE_VERSION
    assert _git(checkout, "rev-parse", "--short=7", "HEAD") != before
    assert update.check_update("stable", root=checkout)["available"] is False


def test_channels_and_prerelease_filtering(repositories):
    repo = repositories
    _release(repo, "0.2.1", ("-a", "v0.2.1", "-m", "stable"))
    _release(repo, "0.3.0-beta.1", ("v0.3.0-beta.1",))
    _release(repo, "0.3.0-alpha.1", ("v0.3.0-alpha.1",))

    stable = update.check_update("stable", root=repo["checkout"])
    assert stable["latest"]["tag"] == "v0.2.1"
    assert stable["latest"]["revision"] == _git(repo["source"], "rev-parse", "v0.2.1^{}")

    beta = update.check_update("beta", root=repo["checkout"])
    assert beta["latest"]["tag"] == "v0.3.0-beta.1"
    # Lightweight tags resolve directly to their commit.
    assert beta["latest"]["revision"] == _git(repo["source"], "rev-parse", "v0.3.0-beta.1")

    with pytest.raises(ValueError):
        update.check_update("nightly", root=repo["checkout"])


def test_no_downgrade_and_older_tags_are_ignored(repositories):
    repo = repositories
    _git(repo["source"], "tag", "v0.2.0")
    _git(repo["source"], "tag", "v0.1.0")
    _git(repo["source"], "push", "origin", "--tags")

    checked = update.check_update("stable", root=repo["checkout"])
    assert checked["available"] is False
    assert checked["latest"] is None
    with pytest.raises(update.UpdateError, match="降级"):
        update.apply_update("stable", "v0.1.0", _git(repo["source"], "rev-parse", "v0.1.0"),
                            root=repo["checkout"])


def test_moved_release_tag_is_rejected(repositories):
    repo = repositories
    _release(repo, "0.2.1", ("-a", "v0.2.1", "-m", "first"))
    checked = update.check_update("stable", root=repo["checkout"])
    old_revision = checked["latest"]["revision"]
    old_head = _git(repo["checkout"], "rev-parse", "HEAD")

    (repo["source"] / "paper_radar/extra.py").write_text("EXTRA = True\n", encoding="utf-8")
    _commit(repo["source"], "retag")
    _git(repo["source"], "tag", "-f", "-a", "v0.2.1", "-m", "moved")
    _git(repo["source"], "push", "--force", "origin", "v0.2.1")

    with pytest.raises(update.UpdateError, match="已变动"):
        update.apply_update("stable", "v0.2.1", old_revision, root=repo["checkout"])
    assert _git(repo["checkout"], "rev-parse", "HEAD") == old_head


def test_diverged_local_commits_are_rejected(repositories):
    repo = repositories
    _release(repo, "0.2.1", ("v0.2.1",))
    (repo["checkout"] / "notes.txt").write_text("local work\n", encoding="utf-8")
    _commit(repo["checkout"], "local work")
    local_head = _git(repo["checkout"], "rev-parse", "HEAD")
    checked = update.check_update("stable", root=repo["checkout"])

    with pytest.raises(update.UpdateError, match="分叉"):
        update.apply_update("stable", "v0.2.1", checked["latest"]["revision"], root=repo["checkout"])
    assert _git(repo["checkout"], "rev-parse", "HEAD") == local_head


def test_conflicting_local_changes_are_reported(repositories):
    repo = repositories
    _release(repo, "0.2.1", ("v0.2.1",))
    (repo["checkout"] / "requirements.txt").write_text("local edit\n", encoding="utf-8")
    checked = update.check_update("stable", root=repo["checkout"])

    with pytest.raises(update.UpdateError, match="本地未提交的修改"):
        update.apply_update("stable", "v0.2.1", checked["latest"]["revision"], root=repo["checkout"])
    assert (repo["checkout"] / "requirements.txt").read_text(encoding="utf-8") == "local edit\n"


def test_installed_package_without_git_cannot_update(tmp_path, monkeypatch):
    monkeypatch.setattr(update, "__version__", FIXTURE_VERSION)
    root = tmp_path / "installed"
    root.mkdir()
    (root / "paper_radar").mkdir()
    _version(root, FIXTURE_VERSION)

    checked = update.check_update("stable", root=root)
    assert checked["available"] is False and checked["latest"] is None
    assert checked["can_apply"] is False
    assert "Git" in checked["reason"]
    with pytest.raises(update.UpdateError, match="Git"):
        update.apply_update("stable", "v0.2.1", "a" * 40, root=root)


def test_identity_is_null_without_git(tmp_path, monkeypatch):
    root = tmp_path / "installed"
    root.mkdir()
    monkeypatch.setattr(update, "application_root", lambda: root)
    assert update.identity() == {"version": __version__, "commit": None}


def test_overview_reports_version_and_running_commit(tmp_path, monkeypatch):
    repo = tmp_path / "app"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    (repo / "paper_radar").mkdir()
    _version(repo, __version__)
    _commit(repo, "app")
    monkeypatch.setattr(update, "application_root", lambda: repo)
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))

    cfg = tmp_path / "config.yaml"
    cfg.write_text("topics: []\n", encoding="utf-8")
    from local.server import Console
    app = Console(cfg)
    try:
        overview = app.overview()
        assert overview["version"] == __version__
        assert overview["commit"] == _git(repo, "rev-parse", "--short=7", "HEAD")
    finally:
        app.close()


def test_server_update_installs_dependencies_and_allows_retry(tmp_path, monkeypatch, repositories):
    repo = repositories
    _release(repo, "0.2.1", ("-a", "v0.2.1", "-m", "release"))
    checkout = repo["checkout"]
    old_short = _git(checkout, "rev-parse", "--short=7", "HEAD")
    monkeypatch.setattr(update, "application_root", lambda: checkout)
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))
    cfg = tmp_path / "workspace/config.yaml"
    cfg.parent.mkdir()
    cfg.write_text("topics: []\n", encoding="utf-8")

    from local.server import Console
    from local import installer

    attempts = []

    def install(git, log):
        attempts.append(git.proxy)
        if len(attempts) == 1:
            raise update.GitError("临时 pip 错误")

    monkeypatch.setattr(installer, "_install", install)
    app = Console(cfg)
    try:
        app.github_proxy({"mode": "manual", "address": "7890"})
        checked = app.update_check({"channel": ["stable"]})
        assert checked["latest"]["tag"] == "v0.2.1"
        job = app.update_apply({"channel": "stable", **checked["latest"]})
        assert job["kind"] == "git_update"
        for _ in range(200):
            current = app.jobs.get(job["id"])
            if current["status"] not in {"queued", "running"}:
                break
            time.sleep(0.02)
        assert current["status"] == "succeeded", current["error"]
        assert current["result"]["requirements_changed"] is True
        assert current["result"]["restart_required"] is True
        assert current["result"]["dependencies_installed"] is False
        assert current["result"]["dependency_error"] == "临时 pip 错误"
        assert current["result"]["revision"] == _git(checkout, "rev-parse", "HEAD")

        retry = app.retry_update_dependencies({"revision": current["result"]["revision"]})
        for _ in range(200):
            current = app.jobs.get(retry["id"])
            if current["status"] not in {"queued", "running"}:
                break
            time.sleep(0.02)
        assert current["status"] == "succeeded", current["error"]
        assert current["result"]["dependencies_installed"] is True
        assert attempts == [{"mode": "manual", "address": "http://127.0.0.1:7890"}] * 2
        overview = app.overview()
        assert overview["version"] == FIXTURE_VERSION
        assert overview["commit"] == old_short
    finally:
        app.close()


def test_cli_version():
    result = subprocess.run([sys.executable, "-m", "paper_radar", "--version"],
                            cwd=ROOT, capture_output=True, text=True)
    assert result.returncode == 0
    assert result.stdout.strip() == f"paper_radar {__version__}"


def test_console_update_restarts_on_same_port_and_workspace(tmp_path, repositories, monkeypatch):
    repo = repositories
    source, checkout = repo["source"], repo["checkout"]
    for package in ("paper_radar", "local", "scripts"):
        shutil.copytree(ROOT / package, source / package, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
    _version(source, FIXTURE_VERSION)
    _commit(source, "console")
    _git(source, "push")
    _git(checkout, "pull", "--ff-only")
    _version(source, "0.2.10")
    _commit(source, "new release")
    _git(source, "tag", "v0.2.10")
    _git(source, "push", "--tags")

    first_config, next_config = (tmp_path / name / "config.yaml" for name in ("first", "second"))
    for config in (first_config, next_config):
        config.parent.mkdir()
        config.write_text("topics: []\n", encoding="utf-8")
    monkeypatch.setenv("PYTHONDONTWRITEBYTECODE", "1")
    monkeypatch.setenv("PYTHONIOENCODING", "utf-8")
    log = tmp_path / "console.log"
    with log.open("wb") as output, requests.Session() as session:
        session.trust_env = False
        launcher = subprocess.Popen(
            [sys.executable, "-m", "paper_radar", "-c", str(first_config), "ui", "--port", "0"],
            cwd=checkout, stdout=output, stderr=subprocess.STDOUT,
        )

        def eventually(check):
            deadline = time.monotonic() + 15
            while launcher.poll() is None and time.monotonic() < deadline:
                try:
                    if result := check():
                        return result
                except requests.ConnectionError:
                    pass
                time.sleep(0.05)
            pytest.fail(log.read_text(encoding="utf-8", errors="replace"))

        try:
            ready = eventually(lambda: re.search(r"http://127\.0\.0\.1:\d+", log.read_text(encoding="utf-8", errors="replace")))
            base = ready[0]

            def get(path):
                response = session.get(base + path, timeout=2)
                response.raise_for_status()
                return response.json()

            def post(path, body):
                response = session.post(base + path, json=body, timeout=2)
                response.raise_for_status()
                return response.json()

            workspace = post("/api/workspaces", {"name": "Second", "config_path": str(next_config)})["workspace"]
            post("/api/workspaces/switch", {"id": workspace["id"]})
            update_info = get("/api/update")
            job = post("/api/update", {"channel": "stable", **update_info["latest"]})
            def completed_update():
                row = get(f"/api/jobs/{job['id']}")
                return row if row["status"] not in {"queued", "running"} else None

            finished = eventually(completed_update)
            assert finished["status"] == "succeeded", finished["error"]
            assert finished["result"]["restart_required"] is True
            overview = get("/api/overview")
            assert overview["restart_supported"] is True
            assert overview["version"] == FIXTURE_VERSION
            before = get("/api/health")["instance"]
            assert post("/api/restart", {})["instance"] == before

            eventually(lambda: get("/api/health")["instance"] != before)
            overview = get("/api/overview")
            assert overview["version"] == "0.2.10"
            assert finished["result"]["revision"].startswith(overview["commit"])
            assert overview["workspace"]["id"] == workspace["id"]
            assert get(f"/api/jobs/{job['id']}")["status"] == "succeeded"
        finally:
            if launcher.poll() is None:
                if sys.platform == "win32":
                    subprocess.run(["taskkill", "/PID", str(launcher.pid), "/T", "/F"],
                                   check=False, capture_output=True, timeout=10)
                else:
                    launcher.terminate()
                launcher.wait(timeout=10)


def test_console_restart_keeps_active_jobs_running(tmp_path):
    from local.server import create_server

    config = tmp_path / "config.yaml"
    config.write_text("topics: []\n", encoding="utf-8")
    with create_server(config, port=0, restartable=True) as server:
        release = Event()
        server.app.jobs.submit("pipeline", lambda log: release.wait(5))
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/api/restart"
            response = requests.post(url, json={}, timeout=2)
            assert response.status_code == 409
            assert not server.restarting
            response = requests.post(url, json={}, headers={"Origin": "https://example.org"}, timeout=2)
            assert response.status_code == 403
            assert not server.restarting
        finally:
            release.set()
            server.shutdown()
            thread.join()
            server.app.close()


@pytest.mark.parametrize("mode", ["inherit", "direct", "manual"])
def test_installer_uses_official_index_and_git_proxy(mode, monkeypatch, tmp_path):
    import os

    from local.installer import pip_install_args
    from paper_radar.git_state import GitState, proxy_setting

    monkeypatch.setenv("PIP_INDEX_URL", "https://mirror.invalid/simple")
    monkeypatch.setenv("PIP_EXTRA_INDEX_URL", "https://another.invalid/simple")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:8123")
    git = GitState(tmp_path, proxy=proxy_setting(mode, "7890" if mode == "manual" else ""))
    command, env = pip_install_args(sys.executable, git, dry_run=True)
    assert "https://pypi.org/simple" in command and "--prefer-binary" in command and "--dry-run" in command
    assert env["PIP_CONFIG_FILE"] == os.devnull
    assert "PIP_INDEX_URL" not in env and "PIP_EXTRA_INDEX_URL" not in env
    assert env.get("HTTPS_PROXY") == {
        "inherit": "http://127.0.0.1:8123", "manual": "http://127.0.0.1:7890", "direct": None,
    }[mode]


def test_upstream_remote_preferred_over_fork_origin_and_override(repositories, tmp_path):
    repo = repositories
    fork = tmp_path / "fork.git"
    fork.mkdir()
    _git(fork, "init", "--bare", "-b", "main")
    _git(repo["checkout"], "remote", "rename", "origin", "upstream")
    _git(repo["checkout"], "remote", "add", "origin", str(fork))
    _git(repo["checkout"], "push", "-u", "origin", "main")

    # Release only exists on upstream, not on user's fork origin.
    _release(repo, "0.2.2", ("v0.2.2",))
    checked = update.check_update("stable", root=repo["checkout"])
    assert checked["remote"] == "upstream"
    assert checked["available"] is True
    assert checked["latest"]["tag"] == "v0.2.2"
    assert checked["remote_url"] == str(repo["origin"])

    # Explicit paper-radar.updateRemote overrides upstream preference.
    _git(repo["checkout"], "config", "paper-radar.updateRemote", "origin")
    checked_origin = update.check_update("stable", root=repo["checkout"])
    assert checked_origin["remote"] == "origin"
    assert checked_origin["available"] is False

    # Embedded credentials in HTTP remote URLs are redacted.
    assert update._sanitize_remote_url("https://user:secret_token@github.com/totok22/paper-radar.git") == (
        "https://github.com/totok22/paper-radar.git"
    )


def test_standalone_data_workspace_init_and_cli_data_dir(tmp_path, monkeypatch):
    from local.workspaces import WorkspaceRegistry
    from paper_radar import cli

    data_dir = tmp_path / "my-data-repo"
    cli.main(["init", "--data-dir", str(data_dir)])

    assert (data_dir / "config.yaml").is_file()
    assert (data_dir / ".gitignore").is_file()
    assert ".env" in (data_dir / ".gitignore").read_text(encoding="utf-8")
    assert (data_dir / ".github/workflows/daily.yml").is_file()
    assert "radar-reusable.yml" in (data_dir / ".github/workflows/daily.yml").read_text(encoding="utf-8")
    for name in ("pushed.jsonl", "runs.jsonl", "feedback.jsonl", "versions.json", "zotero_manifest.json", "eval_set.json"):
        assert (data_dir / "data" / name).is_file()

    # WorkspaceRegistry hybrid vs local initialization.
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))
    reg = WorkspaceRegistry(data_dir / "config.yaml")

    hybrid_cfg = tmp_path / "hybrid-ws/config.yaml"
    reg.add("Hybrid", hybrid_cfg, mode="hybrid", initialize=True)
    assert (hybrid_cfg.parent / ".github/workflows/daily.yml").is_file()
    assert (hybrid_cfg.parent / "data/pushed.jsonl").is_file()

    local_cfg = tmp_path / "local-ws/config.yaml"
    reg.add("Local", local_cfg, mode="local", initialize=True)
    assert not (local_cfg.parent / ".github/workflows/daily.yml").exists()
    assert (local_cfg.parent / ".cache/console.json").is_file()
    assert '"auto_pull": false' in (local_cfg.parent / ".cache/console.json").read_text(encoding="utf-8")


def test_read_changelog_and_api_endpoint(tmp_path, monkeypatch):
    entries = update.read_changelog(ROOT)
    assert len(entries) >= 2
    published = [e for e in entries if not e["is_unreleased"]]
    assert published[0]["version"].startswith("v0.")
    assert published[0]["date"]
    assert published[0]["items"] and published[0]["items"][0]["title"]

    # Custom changelog with empty Unreleased section skips empty sections cleanly
    sample = tmp_path / "CHANGELOG.md"
    sample.write_text(
        "# 更新日志\n\n## 未发布\n\n## v1.0.0（2026-12-10）\n\n"
        "- **核心更新**。支持查看 [更新日志](CHANGELOG.md)。\n"
        "- 普通变更项\n",
        encoding="utf-8",
    )
    parsed = update.read_changelog(tmp_path)
    assert len(parsed) == 1
    assert parsed[0] == {
        "version": "v1.0.0",
        "date": "2026-12-10",
        "is_unreleased": False,
        "items": [
            {"title": "核心更新", "text": "支持查看 更新日志。"},
            {"title": "", "text": "普通变更项"},
        ],
    }

    # Non-GitHub remotes do not hit the network
    assert update.fetch_release_notes("/tmp/origin.git", "v1.0.0") is None
    assert update._github_repo_slug("git@github.com:totok22/paper-radar.git") == "totok22/paper-radar"

    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))
    cfg = tmp_path / "config.yaml"
    cfg.write_text("topics: []\n", encoding="utf-8")
    from local.server import Console
    app = Console(cfg)
    try:
        res = app.changelog()
        assert isinstance(res.get("entries"), list) and len(res["entries"]) >= 2
    finally:
        app.close()

    # Many changelog entries (>12) are not silently truncated
    many = tmp_path / "many"
    many.mkdir()
    (many / "CHANGELOG.md").write_text(
        "# 更新日志\n\n" + "\n\n".join(
            f"## v0.{i}.0（2026-12-0{(i % 9) + 1}）\n\n- **更新 {i}**。说明"
            for i in range(15, 0, -1)
        ),
        encoding="utf-8",
    )
    assert len(update.read_changelog(many)) == 15

    # WorkspaceRegistry exposes sanitized remote_url when .git/config has credentials
    from local.workspaces import WorkspaceRegistry

    ws_dir = tmp_path / "ws-with-git"
    (ws_dir / ".git").mkdir(parents=True)
    (ws_dir / ".git/config").write_text(
        '[remote "origin"]\n\turl = https://user:secret_tok@github.com/totok22/paper-radar-data.git\n',
        encoding="utf-8",
    )
    ws_cfg = ws_dir / "config.yaml"
    ws_cfg.write_text("topics: []\n", encoding="utf-8")
    reg = WorkspaceRegistry(ws_cfg, tmp_path / "ws_reg.json")
    assert reg.list()[0]["remote_url"] == "https://github.com/totok22/paper-radar-data.git"


def test_check_update_detects_external_code_change_without_data_false_positive(repositories):
    checkout = repositories["checkout"]

    initial = update.check_update("stable", root=checkout)
    assert initial["restart_required"] is False
    assert initial["requirements_changed"] is False

    # Data/config-only commits on disk must not ask for a console restart.
    (checkout / "config.yaml").write_text("lookback_days: 5\n", encoding="utf-8")
    _commit(checkout, "update personal config")
    after_data = update.check_update("stable", root=checkout)
    assert after_data["restart_required"] is False
    assert after_data["requirements_changed"] is False

    # Code commits outside the console's own update job must flag restart_required.
    (checkout / "paper_radar/extra.py").write_text("FLAG = 1\n", encoding="utf-8")
    _commit(checkout, "external code update")
    after_code = update.check_update("stable", root=checkout)
    assert after_code["restart_required"] is True
    assert after_code["requirements_changed"] is False

    # Requirements changes also set requirements_changed.
    (checkout / "requirements.txt").write_text("pyyaml\nrequests\n", encoding="utf-8")
    _commit(checkout, "external dependency update")
    after_reqs = update.check_update("stable", root=checkout)
    assert after_reqs["restart_required"] is True
    assert after_reqs["requirements_changed"] is True

