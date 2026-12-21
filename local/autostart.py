"""Manage Windows login autostart (no-admin HKCU Run) and windowless logging."""
from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

from paper_radar.util import no_window_kwargs

TASK_NAME = "Paper Radar"
RUN_KEY_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
LOG_MAX_BYTES = 5 * 1024 * 1024
_REPO_ROOT = Path(__file__).resolve().parents[1]


def _is_windows() -> bool:
    return sys.platform == "win32"


def _winreg():
    import winreg
    return winreg


def windows_pythonw(executable: str | Path | None = None) -> Path:
    """Return pythonw.exe beside the current interpreter when available."""
    py = Path(executable or sys.executable).resolve()
    if py.name.lower() == "python.exe":
        candidate = py.with_name("pythonw.exe")
        if candidate.is_file():
            return candidate
    return py


def launcher_script(repo_root: Path | None = None) -> Path:
    return (repo_root or _REPO_ROOT).resolve() / "local" / "windows" / "run_console.py"


def _norm_path(value: str | Path | None) -> str:
    if not value:
        return ""
    text = str(value).strip().strip('"')
    if not text:
        return ""
    try:
        return os.path.normcase(os.path.normpath(os.path.abspath(text)))
    except OSError:
        return os.path.normcase(os.path.normpath(text))


def _same_python_pair(actual: str | None, expected: str | Path) -> bool:
    if not actual:
        return False
    a = Path(_norm_path(actual))
    e = Path(_norm_path(expected))
    if a == e:
        return True
    return a.parent == e.parent and a.name in {"python.exe", "pythonw.exe"} and e.name in {"python.exe", "pythonw.exe"}


def build_arguments(config_path: str | Path, port: int | None = None) -> str:
    """Build arguments targeting the exact workspace config."""
    resolved = str(Path(config_path).expanduser().resolve())
    args = ["-m", "paper_radar", "-c", resolved, "ui"]
    if port is not None:
        args += ["--port", str(int(port))]
    return subprocess.list2cmdline(args)


def build_run_command(
    config_path: str | Path,
    *,
    repo_root: Path | None = None,
    executable: str | Path | None = None,
    port: int | None = None,
) -> str:
    """Build the HKCU Run command string (cwd-independent, windowless)."""
    exe = windows_pythonw(executable)
    script = launcher_script(repo_root)
    resolved = str(Path(config_path).expanduser().resolve())
    args = [str(exe), str(script), "-c", resolved]
    if port is not None:
        args += ["--port", str(int(port))]
    args.append("ui")
    return subprocess.list2cmdline(args)


def _split_windows_cmdline(command: str) -> list[str]:
    if not command:
        return []
    try:
        tokens = shlex.split(command, posix=False)
    except ValueError:
        tokens = command.split()
    out: list[str] = []
    for tok in tokens:
        if len(tok) >= 2 and tok[0] == tok[-1] == '"':
            tok = tok[1:-1]
        out.append(tok)
    return out


def extract_config_path(arguments: str, working_dir: str = "") -> str | None:
    """Parse `-c` / `--config` from a command or Arguments string."""
    cleaned = _split_windows_cmdline(arguments)
    for idx, tok in enumerate(cleaned):
        if tok in {"-c", "--config"} and idx + 1 < len(cleaned):
            raw = cleaned[idx + 1]
            p = Path(raw)
            if not p.is_absolute() and working_dir:
                p = Path(working_dir) / p
            return str(p)
        if tok.startswith("--config="):
            raw = tok.split("=", 1)[1]
            p = Path(raw)
            if not p.is_absolute() and working_dir:
                p = Path(working_dir) / p
            return str(p)
    if working_dir:
        return str(Path(working_dir) / "config.yaml")
    return None


def parse_run_command(command: str) -> dict:
    """Extract executable, script path, and config path from a Run registry value."""
    tokens = _split_windows_cmdline(command)
    exe = tokens[0] if tokens else ""
    script = ""
    if len(tokens) >= 2 and tokens[1] not in {"-m", "-c", "--config"} and tokens[1].lower().endswith((".py", ".pyw")):
        script = tokens[1]
    cfg = extract_config_path(command, str(Path(script).resolve().parents[2]) if script else "")
    return {"execute": exe, "script": script, "config_path": cfg}


def log_path_for(config_path: str | Path | None = None, repo_root: Path | None = None) -> Path:
    base = Path(config_path).expanduser().resolve().parent if config_path else (repo_root or _REPO_ROOT)
    return base / ".cache" / "windows" / "console.log"


def setup_windowless_logging(config_path: str | Path | None = None, repo_root: Path | None = None) -> Path | None:
    """Redirect stdout/stderr to a log file when launched under pythonw.exe."""
    if sys.stdout is not None and sys.stderr is not None:
        return None
    target = log_path_for(config_path, repo_root)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() and target.stat().st_size > LOG_MAX_BYTES:
            backup = target.with_suffix(".log.old")
            try:
                os.replace(target, backup)
            except OSError:
                pass
        stream = open(target, "a", encoding="utf-8", errors="replace", buffering=1)
    except OSError:
        return None
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream
    return target


def _read_run_value(task_name: str) -> str | None:
    winreg = _winreg()
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, winreg.KEY_READ) as key:
            value, _kind = winreg.QueryValueEx(key, task_name)
            return str(value) if value else None
    except FileNotFoundError:
        return None


def _write_run_value(task_name: str, command: str) -> None:
    winreg = _winreg()
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, winreg.KEY_WRITE) as key:
        winreg.SetValueEx(key, task_name, 0, winreg.REG_SZ, command)


def _delete_run_value(task_name: str) -> None:
    winreg = _winreg()
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY_PATH, 0, winreg.KEY_WRITE) as key:
            winreg.DeleteValue(key, task_name)
    except FileNotFoundError:
        return


def _read_legacy_task(task_name: str) -> dict | None:
    script = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
        "$t = Get-ScheduledTask -TaskName $env:PR_TASK_NAME -ErrorAction SilentlyContinue; "
        "if (-not $t) { '{\"exists\":false}'; exit 0 }; "
        "$a = $t.Actions | Select-Object -First 1; "
        "@{ exists=$true; state=[string]$t.State; execute=[string]$a.Execute; "
        "arguments=[string]$a.Arguments; working_dir=[string]$a.WorkingDirectory } | ConvertTo-Json -Compress"
    )
    try:
        proc = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
             "-ExecutionPolicy", "Bypass", "-Command", script],
            env={**os.environ, "PR_TASK_NAME": task_name},
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode or not (proc.stdout or "").strip():
        return None
    try:
        data = json.loads(proc.stdout.strip().splitlines()[-1])
        return data if data.get("exists") else None
    except json.JSONDecodeError:
        return None


def _remove_legacy_task(task_name: str) -> None:
    script = (
        "$t = Get-ScheduledTask -TaskName $env:PR_TASK_NAME -ErrorAction SilentlyContinue; "
        "if ($t) { Unregister-ScheduledTask -TaskName $env:PR_TASK_NAME -Confirm:$false }"
    )
    try:
        subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
             "-ExecutionPolicy", "Bypass", "-Command", script],
            env={**os.environ, "PR_TASK_NAME": task_name},
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10,
            **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return


def status(
    config_path: str | Path,
    *,
    repo_root: Path | None = None,
    executable: str | Path | None = None,
    task_name: str = TASK_NAME,
    check_legacy_task: bool = False,
) -> dict:
    cfg = Path(config_path).expanduser().resolve()
    root = (repo_root or _REPO_ROOT).resolve()
    base = {
        "supported": False,
        "platform": sys.platform,
        "method": None,
        "task_name": task_name,
        "enabled": False,
        "matches_current": False,
        "state": None,
        "executable": None,
        "arguments": None,
        "working_dir": None,
        "configured_config_path": None,
        "config_path": str(cfg),
        "log_path": str(log_path_for(cfg, root)) if _is_windows() else None,
        "error": None,
        "message": "当前仅在控制台内支持 Windows 登录自启；macOS 和 Linux 请参考使用手册运行安装命令。",
    }
    if not _is_windows():
        return base

    expected_exe = windows_pythonw(executable)
    expected_script = launcher_script(root)
    base.update(supported=True, method="registry_run", message="尚未开启登录自启")

    try:
        command = _read_run_value(task_name)
    except OSError as exc:
        return {**base, "error": str(exc), "message": f"无法读取登录自启设置：{exc}"}

    if command:
        parsed = parse_run_command(command)
        actual_exe = parsed["execute"]
        actual_script = parsed["script"]
        actual_cfg = parsed["config_path"]
        matches = (
            _same_python_pair(actual_exe, expected_exe)
            and bool(actual_script)
            and _norm_path(actual_script) == _norm_path(expected_script)
            and _norm_path(actual_cfg) == _norm_path(cfg)
        )
        msg = (
            "已开启登录自启（当前用户启动项，无需管理员权限），并指向当前工作空间。"
            if matches
            else "已存在登录自启项，但指向其他工作空间或路径，建议更新为当前配置。"
        )
        return {
            **base,
            "enabled": True,
            "matches_current": matches,
            "state": "Ready",
            "executable": actual_exe or None,
            "arguments": command,
            "working_dir": str(Path(actual_script).resolve().parents[2]) if actual_script else None,
            "configured_config_path": actual_cfg,
            "message": msg,
        }

    if check_legacy_task:
        legacy = _read_legacy_task(task_name)
        if legacy:
            actual_exe = legacy.get("execute") or ""
            actual_args = legacy.get("arguments") or ""
            actual_dir = legacy.get("working_dir") or ""
            actual_cfg = extract_config_path(actual_args, actual_dir)
            matches = (
                _same_python_pair(actual_exe, expected_exe)
                and _norm_path(actual_dir) == _norm_path(root)
                and _norm_path(actual_cfg) == _norm_path(cfg)
            )
            return {
                **base,
                "method": "task_scheduler",
                "enabled": True,
                "matches_current": matches,
                "state": legacy.get("state") or None,
                "executable": actual_exe or None,
                "arguments": actual_args or None,
                "working_dir": actual_dir or None,
                "configured_config_path": actual_cfg,
                "message": "已通过旧版计划任务开启登录自启。" if matches else "已存在旧版计划任务，建议点击更新为当前配置。",
            }

    return base


def enable(
    config_path: str | Path,
    *,
    repo_root: Path | None = None,
    executable: str | Path | None = None,
    task_name: str = TASK_NAME,
) -> dict:
    if not _is_windows():
        raise RuntimeError("当前系统暂不支持在控制台内启用登录自启")
    cfg = Path(config_path).expanduser().resolve()
    root = (repo_root or _REPO_ROOT).resolve()
    exe = windows_pythonw(executable)
    if not exe.is_file():
        raise RuntimeError(f"找不到 Python 可执行文件：{exe}")
    script = launcher_script(root)
    if not script.is_file():
        raise RuntimeError(f"找不到启动入口脚本：{script}")
    command = build_run_command(cfg, repo_root=root, executable=exe)
    try:
        _write_run_value(task_name, command)
    except OSError as exc:
        raise RuntimeError(f"写入当前用户启动项失败：{exc}") from exc
    return status(cfg, repo_root=root, executable=exe, task_name=task_name)


def disable(
    config_path: str | Path,
    *,
    repo_root: Path | None = None,
    executable: str | Path | None = None,
    task_name: str = TASK_NAME,
) -> dict:
    if not _is_windows():
        raise RuntimeError("当前系统暂不支持在控制台内关闭登录自启")
    cfg = Path(config_path).expanduser().resolve()
    root = (repo_root or _REPO_ROOT).resolve()
    try:
        _delete_run_value(task_name)
    except OSError as exc:
        raise RuntimeError(f"移除当前用户启动项失败：{exc}") from exc
    _remove_legacy_task(task_name)
    return status(cfg, repo_root=root, executable=executable, task_name=task_name)
