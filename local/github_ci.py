"""Operate the radar workflow on the repository's GitHub default branch."""
from __future__ import annotations

import base64
import json
import re
import subprocess
from urllib.parse import quote

from ruamel.yaml import YAML

from paper_radar.git_state import GitError, WORKFLOW


class GitHubCI:
    def __init__(self, git):
        self.git = git
        self.remote, _ = git.upstream()
        url = git.output("remote", "get-url", self.remote)
        match = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
                             r"([\w.-]+/[\w.-]+)", url, re.ASCII)
        if not match:
            raise GitError("云端控制需要指向 github.com 的 Git 远端")
        self.repo = match[1].removesuffix(".git")
        self.workflow = f"repos/{self.repo}/actions/workflows/daily.yml"

    def api(self, path, method="GET", body=None):
        args = ["gh", "api", "--hostname", "github.com", "--method", method, path]
        if body is not None:
            args += ["--input", "-"]
        env = self.git.network_env() | {"GH_PROMPT_DISABLED": "1"}
        try:
            result = subprocess.run(args, cwd=self.git.root, env=env, encoding="utf-8", errors="replace",
                                    input=json.dumps(body) if body is not None else None,
                                    capture_output=True, timeout=25)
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
        return {"repository": self.repo, "branch": branch, "state": workflow["state"],
                "url": f"https://github.com/{self.repo}/actions/workflows/daily.yml", "cron": [row["cron"] for row in schedules if "cron" in row],
                "can_dispatch": isinstance(triggers, dict) and "workflow_dispatch" in triggers,
                "legacy_history": "data/state.sqlite" in source and "data/pushed.jsonl" not in source}

    def change_state(self, enabled):
        self.api(self.workflow + ("/enable" if enabled else "/disable"), "PUT")
        return {"state": self.api(self.workflow)["state"], "repository": self.repo}

    def dispatch(self):
        status = self.status()
        if status["state"] != "active" or not status["can_dispatch"]:
            raise GitError("请先恢复云端工作流，再发起立即推送")
        self.api(self.workflow + "/dispatches", "POST", {
            "ref": status["branch"], "inputs": {"dry_run": "false"},
        })
        return {"submitted": True, "url": status["url"]}
