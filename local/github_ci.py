"""Operate the radar workflow on the repository's GitHub default branch."""
from __future__ import annotations

import base64
import json
import re
import subprocess
from urllib.parse import quote

from ruamel.yaml import YAML

from paper_radar.git_state import GitError, WORKFLOW
from paper_radar.util import no_window_kwargs


def _stored_auth_env(git) -> dict:
    env = git.network_env() | {"GH_PROMPT_DISABLED": "1", "NO_COLOR": "1"}
    # Inspect the CLI's stored logins even if a token is set for the parent process.
    for name in ("GH_TOKEN", "GITHUB_TOKEN"):
        env.pop(name, None)
    return env


def list_gh_accounts(git) -> dict:
    accounts: list[dict] = []
    status = {"installed": True, "accounts": accounts, "active": None, "error": None}
    try:
        result = subprocess.run(
            ["gh", "auth", "status", "--hostname", "github.com"],
            cwd=git.root, env=_stored_auth_env(git), capture_output=True,
            encoding="utf-8", errors="replace", timeout=8, **no_window_kwargs(),
        )
    except FileNotFoundError:
        return {**status, "installed": False, "error": "请先安装 GitHub CLI（gh）"}
    except (OSError, subprocess.SubprocessError):
        return {**status, "error": "无法检查 GitHub CLI 登录状态"}

    account = None
    for line in f"{result.stdout or ''}\n{result.stderr or ''}".splitlines():
        login = re.search(r"\bLogged in to (\S+) (account|as) ([\w\[\]-]+)", line)
        if login:
            host, login_format, user = login.groups()
            account = None
            if host == "github.com":
                account = {"user": user, "active": login_format == "as"}
                accounts.append(account)
            continue
        if "Failed to log in" in line:
            account = None
        if account is None:
            continue
        field, _, value = line.strip().removeprefix("- ").partition(": ")
        if field == "Active account":
            account["active"] = value.strip().lower() == "true"
        elif field == "Git operations protocol":
            account["protocol"] = value.strip()
        elif field.endswith("Token scopes"):
            scopes = (scope.strip(" '\"") for scope in value.split(","))
            account["scopes"] = [scope for scope in scopes if scope]
        else:
            protocol = re.search(r"Git operations for github\.com configured to use (\S+) protocol", line)
            if protocol:
                account["protocol"] = protocol[1]

    status["active"] = next((row["user"] for row in accounts if row["active"]), None)
    if not accounts:
        status["error"] = "未找到已登录的 GitHub 账号，请运行 gh auth login"
    elif result.returncode:
        status["error"] = "部分 GitHub 账号登录状态异常，请运行 gh auth status 查看"
    return status


def gh_token_for_user(git, user: str) -> str:
    error = f"无法读取 GitHub 账号 {user} 的令牌，请检查该账号是否已通过 gh auth login 登录"
    try:
        result = subprocess.run(
            ["gh", "auth", "token", "--hostname", "github.com", "--user", user],
            cwd=git.root, env=_stored_auth_env(git), capture_output=True,
            encoding="utf-8", errors="replace", timeout=8, **no_window_kwargs(),
        )
    except FileNotFoundError as exc:
        raise GitError("请先安装 GitHub CLI（gh）并运行 gh auth login") from exc
    except (OSError, subprocess.SubprocessError) as exc:
        raise GitError(error) from exc
    token = (result.stdout or "").strip()
    if result.returncode or not token:
        raise GitError(error)
    return token


class GitHubCI:
    def __init__(self, git, *, gh_user: str | None = None):
        self.git = git
        self.gh_user = gh_user
        self._gh_token: str | None = None
        self.remote, _ = git.upstream()
        url = git.output("remote", "get-url", self.remote)
        match = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
                             r"([\w.-]+/[\w.-]+)", url, re.ASCII)
        if not match:
            raise GitError("云端控制需要指向 github.com 的 Git 远端")
        self.repo = match[1].removesuffix(".git")
        self.workflow = f"repos/{self.repo}/actions/workflows/daily.yml"

    def _gh_env(self) -> dict:
        env = self.git.network_env() | {"GH_PROMPT_DISABLED": "1"}
        if self.gh_user:
            if self._gh_token is None:
                self._gh_token = gh_token_for_user(self.git, self.gh_user)
            env["GH_TOKEN"] = self._gh_token
        return env

    def api(self, path, method="GET", body=None):
        args = ["gh", "api", "--hostname", "github.com", "--method", method, path]
        if body is not None:
            args += ["--input", "-"]
        env = self._gh_env()
        try:
            result = subprocess.run(args, cwd=self.git.root, env=env, encoding="utf-8", errors="replace",
                                    input=json.dumps(body) if body is not None else None,
                                    capture_output=True, timeout=25, **no_window_kwargs())
        except FileNotFoundError as exc:
            raise GitError("请安装 GitHub CLI 并运行 gh auth login") from exc
        if result.returncode:
            raise GitError(result.stderr.strip() or "GitHub Actions 请求失败")
        return json.loads(result.stdout) if result.stdout.strip() else {}

    def status(self):
        repository = self.api(f"repos/{self.repo}")
        branch = repository["default_branch"]
        workflow = self.api(self.workflow)
        blob = self.api(f"repos/{self.repo}/contents/{WORKFLOW}?ref={quote(branch, safe='')}")
        source = base64.b64decode(blob["content"]).decode("utf-8")
        document = YAML(typ="safe").load(source)
        triggers = document.get("on") or {}
        schedules = triggers.get("schedule") or [] if isinstance(triggers, dict) else []
        dispatch = (triggers.get("workflow_dispatch") or {}) if isinstance(triggers, dict) else {}
        return {"repository": self.repo, "branch": branch, "state": workflow["state"],
                "url": f"https://github.com/{self.repo}/actions/workflows/daily.yml", "cron": [row["cron"] for row in schedules if "cron" in row],
                "can_dispatch": isinstance(triggers, dict) and "workflow_dispatch" in triggers,
                "can_dispatch_days": isinstance(dispatch, dict) and "days" in (dispatch.get("inputs") or {}),
                "legacy_history": "data/state.sqlite" in source and "data/pushed.jsonl" not in source,
                "gh_user": self.gh_user}

    def change_state(self, enabled):
        self.api(self.workflow + ("/enable" if enabled else "/disable"), "PUT")
        return {"state": self.api(self.workflow)["state"], "repository": self.repo}

    def dispatch(self, days: int | None = None):
        status = self.status()
        if status["state"] != "active" or not status["can_dispatch"]:
            raise GitError("请先恢复云端工作流，再发起立即推送")
        inputs = {"dry_run": "false"}
        if days is not None:
            if not status["can_dispatch_days"]:
                raise GitError("当前云端工作流不支持单次设置检索范围")
            inputs["days"] = str(days)
        self.api(self.workflow + "/dispatches", "POST", {"ref": status["branch"], "inputs": inputs})
        return {"submitted": True, "url": status["url"]}

    def list_secrets(self) -> list[str]:
        payload = self.api(f"repos/{self.repo}/actions/secrets")
        rows = payload.get("secrets") or []
        return sorted(str(row["name"]) for row in rows if isinstance(row, dict) and row.get("name"))

    def set_secrets(self, pairs: dict[str, str]) -> dict:
        if not pairs:
            raise GitError("没有可同步到 GitHub 的密钥，请先在下方填写并保存")
        env = self._gh_env()
        synced: list[str] = []
        for name, value in pairs.items():
            try:
                result = subprocess.run(
                    ["gh", "secret", "set", name, "--repo", self.repo],
                    cwd=self.git.root,
                    env=env,
                    input=value,
                    encoding="utf-8",
                    errors="replace",
                    capture_output=True,
                    timeout=25,
                    **no_window_kwargs(),
                )
            except FileNotFoundError as exc:
                raise GitError("请先安装 GitHub CLI（gh）并运行 gh auth login") from exc
            if result.returncode:
                raise GitError(result.stderr.strip() or f"同步 GitHub Secret {name} 失败")
            synced.append(name)
        return {"repository": self.repo, "synced": synced}
