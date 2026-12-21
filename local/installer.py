"""Install Paper Radar console dependencies for setup and updates."""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import venv
from pathlib import Path

from paper_radar.git_state import GitError, GitState, proxy_setting
from paper_radar.state import file_lock
from paper_radar.util import no_window_kwargs

PYPI_INDEX = "https://pypi.org/simple"


def finish_code_update(git: GitState, result: dict, log) -> dict:
    if not result.get("requirements_changed"):
        return result

    try:
        with file_lock(git.lock_path):
            if git.output("rev-parse", "HEAD") != result["revision"]:
                raise GitError("本机代码版本已变化，请重新检查更新")
            _install(git, log)
    except (GitError, OSError, subprocess.SubprocessError) as exc:
        log(f"依赖安装失败：{exc}")
        return {**result, "dependencies_installed": False, "dependency_error": str(exc)[:600]}
    return {**result, "dependencies_installed": True}


def _install(git: GitState, log):
    python = Path(sys.executable)
    if python.name.lower() == "pythonw.exe":
        python = python.with_name("python.exe")
    command, env = pip_install_args(python, git)
    log("正在从官方 PyPI 安装依赖，网络连接沿用 GitHub 代理设置")
    try:
        completed = subprocess.run(
            command, cwd=git.root, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace", timeout=900,
            **no_window_kwargs(),
        )
    except subprocess.TimeoutExpired as exc:
        raise GitError("依赖安装超过 15 分钟，可以检查代理后重试") from exc
    if completed.returncode:
        tail = [line for line in completed.stdout.splitlines() if line.strip()][-4:]
        raise GitError("\n".join(tail) or f"pip 退出码 {completed.returncode}")
    log("依赖安装完成")


def pip_install_args(python, git: GitState, *, dry_run=False):
    env = git.network_env()
    for name in ("PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "PIP_NO_INDEX", "PIP_FIND_LINKS",
                 "PIP_PROXY", "PIP_TRUSTED_HOST", "PIP_TARGET", "PIP_PREFIX", "PIP_ROOT", "PIP_USER"):
        env.pop(name, None)
    env["PIP_CONFIG_FILE"] = os.devnull
    command = [
        str(python), "-m", "pip", "--disable-pip-version-check", "--no-input",
        "install", "--index-url", PYPI_INDEX, "--prefer-binary",
        "--timeout", "30", "--retries", "2", "-r", "requirements-local.txt",
    ]
    if dry_run:
        command.append("--dry-run")
    return command, env


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="创建或复用 .venv，并从官方 PyPI 安装本机控制台依赖")
    network = parser.add_mutually_exclusive_group()
    network.add_argument("--proxy", help="HTTP(S) 代理地址或本机端口，默认沿用当前环境")
    network.add_argument("--direct", action="store_true", help="直连 PyPI")
    parser.add_argument("--dry-run", action="store_true", help="检查依赖解析，不安装包")
    args = parser.parse_args(argv)
    if sys.version_info < (3, 12):
        parser.error("需要 Python 3.12 或更新版本")

    try:
        proxy = proxy_setting("manual", args.proxy) if args.proxy else proxy_setting("direct" if args.direct else "inherit")
    except ValueError as exc:
        parser.error(str(exc))

    root = Path(__file__).resolve().parents[1]
    environment = root / ".venv"
    python = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.is_file() or not (environment / "pyvenv.cfg").is_file():
        venv.EnvBuilder(with_pip=True).create(environment)
    command, env = pip_install_args(python, GitState(root, proxy=proxy), dry_run=args.dry_run)
    return subprocess.call(command, cwd=root, env=env)


if __name__ == "__main__":
    sys.exit(main())
