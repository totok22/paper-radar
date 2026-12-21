from __future__ import annotations

import json
import subprocess
import sys
import threading
from pathlib import Path

import requests

from local import autostart
from local.server import create_server

ROOT = Path(__file__).resolve().parents[1]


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


def test_build_and_extract_config_path_with_spaces_and_chinese(tmp_path):
    cfg = tmp_path / "论文 雷达 数据" / "config.yaml"
    cfg.parent.mkdir(parents=True)
    cfg.write_text("topics: []\n", encoding="utf-8")

    args = autostart.build_arguments(cfg)
    assert "-m paper_radar" in args
    assert "ui" in args
    parsed = autostart.extract_config_path(args, str(tmp_path))
    assert parsed is not None
    assert Path(parsed).resolve() == cfg.resolve()


def test_windows_pythonw_prefers_sibling_pythonw(tmp_path):
    py = tmp_path / "python.exe"
    pyw = tmp_path / "pythonw.exe"
    py.write_bytes(b"")
    pyw.write_bytes(b"")
    assert autostart.windows_pythonw(py) == pyw.resolve()

    py_only_dir = tmp_path / "only"
    py_only_dir.mkdir()
    py_only = py_only_dir / "python.exe"
    py_only.write_bytes(b"")
    assert autostart.windows_pythonw(py_only) == py_only.resolve()


def test_status_non_windows(tmp_path, monkeypatch):
    cfg = _write_minimal_config(tmp_path)
    monkeypatch.setattr(autostart, "_is_windows", lambda: False)
    result = autostart.status(cfg, repo_root=tmp_path)
    assert result["supported"] is False
    assert result["enabled"] is False
    assert result["matches_current"] is False


def test_status_enable_disable_windows_mocked(tmp_path, monkeypatch):
    cfg = tmp_path / "data dir" / "config.yaml"
    cfg.parent.mkdir()
    cfg.write_text("topics: []\n", encoding="utf-8")
    exe = tmp_path / "pythonw.exe"
    exe.write_bytes(b"")
    state = {"exists": False}

    def fake_run(cmd, env=None, **kwargs):
        assert cmd[0] == "powershell.exe"
        script = cmd[-1]
        if "Register-ScheduledTask" in script:
            state.update(
                exists=True,
                state="Ready",
                execute=env["PR_EXECUTE"],
                arguments=env["PR_ARGUMENTS"],
                working_dir=env["PR_WORKDIR"],
            )
            return subprocess.CompletedProcess(cmd, 0, stdout='{"ok":true}\n', stderr="")
        if "Unregister-ScheduledTask" in script:
            state.clear()
            state["exists"] = False
            return subprocess.CompletedProcess(cmd, 0, stdout='{"ok":true}\n', stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(state) + "\n", stderr="")

    monkeypatch.setattr(autostart, "_is_windows", lambda: True)
    monkeypatch.setattr(autostart.subprocess, "run", fake_run)

    s0 = autostart.status(cfg, repo_root=tmp_path, executable=exe)
    assert s0["supported"] is True
    assert s0["enabled"] is False

    s1 = autostart.enable(cfg, repo_root=tmp_path, executable=exe)
    assert s1["enabled"] is True
    assert s1["matches_current"] is True
    assert Path(s1["configured_config_path"]).resolve() == cfg.resolve()

    other_cfg = _write_minimal_config(tmp_path)
    s_other = autostart.status(other_cfg, repo_root=tmp_path, executable=exe)
    assert s_other["enabled"] is True
    assert s_other["matches_current"] is False

    s2 = autostart.disable(cfg, repo_root=tmp_path, executable=exe)
    assert s2["enabled"] is False


def test_setup_windowless_logging_redirects_and_rotates(tmp_path, monkeypatch):
    cfg = _write_minimal_config(tmp_path)
    log_file = autostart.log_path_for(cfg, tmp_path)
    log_file.parent.mkdir(parents=True, exist_ok=True)
    log_file.write_bytes(b"x" * (autostart.LOG_MAX_BYTES + 10))

    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    returned = autostart.setup_windowless_logging(cfg, tmp_path)
    try:
        assert returned == log_file
        assert log_file.with_suffix(".log.old").is_file()
        print("hello windowless", flush=True)
    finally:
        if sys.stdout is not None and sys.stdout is not sys.__stdout__:
            sys.stdout.close()
    assert "hello windowless" in log_file.read_text(encoding="utf-8")


def test_autostart_http_endpoints(tmp_path, monkeypatch):
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))
    cfg = _write_minimal_config(tmp_path)
    fake_state = {"enabled": False}

    def fake_status(config_path, *, repo_root=None):
        return {
            "supported": True,
            "platform": "win32",
            "method": "task_scheduler",
            "task_name": "Paper Radar",
            "enabled": fake_state["enabled"],
            "matches_current": fake_state["enabled"],
            "config_path": str(config_path),
            "configured_config_path": str(config_path) if fake_state["enabled"] else None,
            "error": None,
            "message": "ok",
        }

    def fake_enable(config_path, *, repo_root=None):
        fake_state["enabled"] = True
        return fake_status(config_path, repo_root=repo_root)

    def fake_disable(config_path, *, repo_root=None):
        fake_state["enabled"] = False
        return fake_status(config_path, repo_root=repo_root)

    monkeypatch.setattr(autostart, "status", fake_status)
    monkeypatch.setattr(autostart, "enable", fake_enable)
    monkeypatch.setattr(autostart, "disable", fake_disable)

    server = create_server(cfg, port=0)
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        r0 = requests.get(f"{base}/api/autostart", timeout=5)
        assert r0.status_code == 200
        d0 = r0.json()
        assert d0["supported"] is True
        assert d0["enabled"] is False
        assert d0["prompted"] is False

        bad = requests.post(f"{base}/api/autostart", json={"enabled": "yes"}, timeout=5)
        assert bad.status_code == 400

        r_dismiss = requests.post(f"{base}/api/autostart/dismiss", json={}, timeout=5)
        assert r_dismiss.status_code == 200
        assert r_dismiss.json()["prompted"] is True

        r_on = requests.post(f"{base}/api/autostart", json={"enabled": True}, timeout=5)
        assert r_on.status_code == 200
        assert r_on.json()["enabled"] is True
        assert r_on.json()["prompted"] is True

        r_off = requests.post(f"{base}/api/autostart", json={"enabled": False}, timeout=5)
        assert r_off.status_code == 200
        assert r_off.json()["enabled"] is False
    finally:
        server.shutdown()
        server.server_close()


def test_windows_one_click_scripts_exist_and_are_ascii():
    bat = ROOT / "Start-Paper-Radar.bat"
    vbs = ROOT / "Start-Paper-Radar.vbs"
    ps1 = ROOT / "local" / "windows" / "console.ps1"
    assert bat.is_file()
    assert vbs.is_file()
    assert ps1.is_file()
    bat_text = bat.read_bytes().decode("ascii")
    assert r"local\windows\console.ps1" in bat_text
    assert "-Start" in bat_text
    assert "-WindowStyle Hidden" in bat_text
    assert "-Hidden" in bat_text
    vbs_text = vbs.read_bytes().decode("ascii")
    assert r"local\windows\console.ps1" in vbs_text
    assert "-Start -Hidden" in vbs_text
    assert "shell.Run cmd, windowStyle, False" in vbs_text
    ps1_text = ps1.read_bytes().decode("ascii")
    assert "$ConfigPath" in ps1_text
    assert "$Stop" in ps1_text
    assert "$Hidden" in ps1_text
    assert "-WindowStyle Hidden" in ps1_text
    assert "Show-ErrorDialog" in ps1_text
    assert "/api/health" in ps1_text


def test_no_window_kwargs_on_windows(monkeypatch):
    from paper_radar import util

    monkeypatch.setattr(util.sys, "platform", "win32")
    kwargs = util.no_window_kwargs()
    if hasattr(util.subprocess, "CREATE_NO_WINDOW"):
        assert kwargs["creationflags"] == util.subprocess.CREATE_NO_WINDOW
    if hasattr(util.subprocess, "STARTUPINFO") and hasattr(util.subprocess, "STARTF_USESHOWWINDOW"):
        assert kwargs["startupinfo"].dwFlags & util.subprocess.STARTF_USESHOWWINDOW
        assert kwargs["startupinfo"].wShowWindow == getattr(util.subprocess, "SW_HIDE", 0)
