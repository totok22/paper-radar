"""Manage Windows login autostart and windowless logging for Paper Radar console."""
from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

from paper_radar.util import no_window_kwargs

TASK_NAME = "Paper Radar"
LOG_MAX_BYTES = 5 * 1024 * 1024
_REPO_ROOT = Path(__file__).resolve().parents[1]

_PS_STATUS = r"""
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName $env:PR_TASK_NAME -ErrorAction SilentlyContinue
if (-not $task) {
    @{ exists = $false } | ConvertTo-Json -Compress
    exit 0
}
$action = $task.Actions | Select-Object -First 1
@{
    exists = $true
    state = [string]$task.State
    execute = [string]$action.Execute
    arguments = [string]$action.Arguments
    working_dir = [string]$action.WorkingDirectory
} | ConvertTo-Json -Compress
"""

_PS_ENABLE = r"""
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:PR_EXECUTE `
    -Argument $env:PR_ARGUMENTS -WorkingDirectory $env:PR_WORKDIR
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$options = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $env:PR_TASK_NAME -Action $action -Trigger $trigger `
    -Principal $principal -Settings $options -Force | Out-Null
@{ ok = $true } | ConvertTo-Json -Compress
"""

_PS_DISABLE = r"""
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName $env:PR_TASK_NAME -ErrorAction SilentlyContinue
if ($task) {
    Unregister-ScheduledTask -TaskName $env:PR_TASK_NAME -Confirm:$false
}
@{ ok = $true } | ConvertTo-Json -Compress
"""


def _is_windows() -> bool:
    return sys.platform == "win32"


def windows_pythonw(executable: str | Path | None = None) -> Path:
    """Return pythonw.exe beside the current interpreter when available."""
    py = Path(executable or sys.executable).resolve()
    if py.name.lower() == "python.exe":
        candidate = py.with_name("pythonw.exe")
        if candidate.is_file():
            return candidate
    return py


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
    """Build Windows Scheduled Task arguments targeting the exact workspace config."""
    resolved = str(Path(config_path).expanduser().resolve())
    args = ["-m", "paper_radar", "-c", resolved, "ui"]
    if port is not None:
        args += ["--port", str(int(port))]
    return subprocess.list2cmdline(args)


def extract_config_path(arguments: str, working_dir: str = "") -> str | None:
    """Parse `-c` / `--config` from a task's Arguments string."""
    if not arguments:
        return None
    try:
        tokens = shlex.split(arguments, posix=False)
    except ValueError:
        tokens = arguments.split()
    cleaned = [tok[1:-1] if len(tok) >= 2 and tok[0] == tok[-1] == '"' else tok for tok in tokens]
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


def _run_ps(script: str, extra_env: dict[str, str]) -> dict:
    env = {**os.environ, **extra_env}
    try:
        proc = subprocess.run(
            [
                "powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
                "-ExecutionPolicy", "Bypass", "-Command", script,
            ],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            **no_window_kwargs(),
        )
    except FileNotFoundError as exc:
        raise RuntimeError("未找到 PowerShell，无法管理 Windows 登录自启任务") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("操作 Windows 计划任务超时，请稍后重试") from exc
    if proc.returncode:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(detail[:500] or f"Windows 计划任务命令失败（退出码 {proc.returncode}）")
    raw = (proc.stdout or "").strip()
    if not raw:
        return {}
    try:
        return json.loads(raw.splitlines()[-1])
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"无法解析 Windows 计划任务返回结果：{raw[:200]}") from exc


def status(
    config_path: str | Path,
    *,
    repo_root: Path | None = None,
    executable: str | Path | None = None,
    task_name: str = TASK_NAME,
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
    base.update(supported=True, method="task_scheduler", message="尚未开启登录自启")
    try:
        data = _run_ps(_PS_STATUS, {"PR_TASK_NAME": task_name})
    except RuntimeError as exc:
        return {**base, "error": str(exc), "message": f"无法读取登录自启状态：{exc}"}

    if not data.get("exists"):
        return base

    actual_exe = data.get("execute") or ""
    actual_args = data.get("arguments") or ""
    actual_dir = data.get("working_dir") or ""
    actual_cfg = extract_config_path(actual_args, actual_dir)
    matches = (
        _same_python_pair(actual_exe, expected_exe)
        and _norm_path(actual_dir) == _norm_path(root)
        and _norm_path(actual_cfg) == _norm_path(cfg)
    )
    msg = (
        "已开启登录自启，并指向当前工作空间。"
        if matches
        else "已存在登录自启任务，但指向其他工作空间或路径，建议更新为当前配置。"
    )
    return {
        **base,
        "enabled": True,
        "matches_current": matches,
        "state": data.get("state") or None,
        "executable": actual_exe or None,
        "arguments": actual_args or None,
        "working_dir": actual_dir or None,
        "configured_config_path": actual_cfg,
        "message": msg,
    }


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
    args = build_arguments(cfg)
    _run_ps(_PS_ENABLE, {
        "PR_TASK_NAME": task_name,
        "PR_EXECUTE": str(exe),
        "PR_ARGUMENTS": args,
        "PR_WORKDIR": str(root),
    })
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
    _run_ps(_PS_DISABLE, {"PR_TASK_NAME": task_name})
    return status(cfg, repo_root=root, executable=executable, task_name=task_name)
