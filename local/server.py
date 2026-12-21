"""Paper Radar console served only on the loopback interface."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from contextlib import closing, contextmanager
from copy import copy
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, RLock, Thread
from urllib.parse import parse_qs, quote, unquote, urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo

from croniter import croniter

from paper_radar import update as release_update
from paper_radar.adhoc import normalize_adhoc_params, run_adhoc_search
from paper_radar.config import ZOTERO_ENV_FIELDS, load_config
from paper_radar.git_state import GitError, GitState, proxy_setting
from paper_radar.institution import access_buttons
from paper_radar.interests.base import topic_profile_summary
from paper_radar.source_checks import probe
from paper_radar.sources.citations import refresh, watch_entries
from paper_radar.state import atomic_write, file_lock, format_state, is_deleted_paper, read_state
from paper_radar.store import DEFAULT_STATE_DB, INBOX_STATES, Store, now
from paper_radar.util import no_window_kwargs
from paper_radar.validate import ConfigError, validate_domain_schedule

from . import autostart, bib_export, zotero_sync
from .adhoc_store import AdhocStore
from .config_edit import ConfigEditor
from .download_providers import provider_statuses
from .eval_runner import evaluate
from .fetch_pdf import Fetcher, from_history, resolve_target
from .jobs import ACTIVE, Jobs
from .github_ci import GitHubCI, list_gh_accounts
from .installer import finish_code_update
from .secrets_store import SPEC_BY_KEY, SecretsStore, environment_readiness, mask_value
from .workspaces import WorkspaceRegistry

HOST, PORT = "127.0.0.1", 8765
WEB = Path(__file__).resolve().parent / "web"
STATIC = {
    "index.html", "styles.css", "theme.js", "app.js", "api.js",
    "pages_papers.js", "pages_workspace.js", "pages_admin.js", "pages_adhoc.js",
    "feishu-guide-1.png", "feishu-guide-2.png",
}
LOG = logging.getLogger("paper_radar.console")
NOTIFY_MODES = ("auto", "feishu", "none")
FEEDBACK_SCOPES = ("shared", "personal")
PREFERENCE_VALUES = {
    "inbox_density": ("comfortable", "compact"),
    "feedback_scope": FEEDBACK_SCOPES,
    "default_notify": NOTIFY_MODES,
}


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _array(value, name, *, maximum=100):
    if not isinstance(value, list) or len(value) > maximum or any(not isinstance(item, str) or not item.strip() for item in value):
        raise ConfigError(f"{name} 必须为有效列表，最多 {maximum} 项")
    return list(dict.fromkeys(value))


class Console:
    def __init__(self, config_path):
        self.workspace_lock = RLock()
        self._job_queues = {}
        self._download_locks = {}
        # The code loaded at startup stays the running version until a restart.
        self.running_identity = release_update.identity()
        self._load_workspace(Path(config_path).expanduser().resolve())
        self.workspaces = WorkspaceRegistry(self.config_path)
        self.stop = Event()

    def _load_workspace(self, config_path):
        root = config_path.parent
        cfg = load_config(config_path, check=False)
        with closing(Store(root / cfg.get("state_db", DEFAULT_STATE_DB))) as store:
            cache = store.cache_dir.resolve()
            data = store.data_dir.resolve()
            state_lock = store.lock_path.resolve()
        jobs = self._job_queues.get(cache)
        if jobs is None:
            jobs = self._job_queues[cache] = Jobs(cache / "jobs.json")
        self.config_path, self.root = config_path, root
        self.cache, self.data, self.state_lock = cache, data, state_lock
        self.settings = self.cache / "console.json"
        self.local_lock = self.cache / "console.lock"
        self.editor = ConfigEditor(self.config_path, self.state_lock)
        if self.config_path.name == "config.yaml" and self.editor.upgrade_starter(data):
            self._record_changes(changed=["config"])
        self.secrets = SecretsStore(self.root)
        self.adhoc = AdhocStore(self.cache, self.local_lock)
        self._gh_cache = {"at": 0.0, "data": None}
        self.jobs = jobs
        self.download_lock = self._download_locks.setdefault(cache, RLock())
        with closing(Store(root / cfg.get("state_db", DEFAULT_STATE_DB))) as store:
            self._prune_deleted_papers(store)

    def snapshot(self):
        # Keep requests and queued jobs on the workspace that accepted them.
        workspace = copy(self)
        workspace.workspaces = copy(self.workspaces)
        return workspace

    def close(self, *, cancel_pending=True):
        for jobs in self._job_queues.values():
            jobs.close(cancel_pending=cancel_pending)

    def has_active_jobs(self):
        return any(row["status"] in ACTIVE for jobs in self._job_queues.values() for row in jobs.list())

    def workspace_list(self):
        entries = self.workspaces.list()
        return {"active_id": next((entry["id"] for entry in entries if entry["is_active"]), None),
                "workspaces": entries}

    def add_workspace(self, body):
        initialize = body.get("initialize", False)
        if not isinstance(initialize, bool):
            raise ConfigError("initialize 须为布尔值")
        entry = self.workspaces.add(body.get("name"), body.get("config_path"), mode=body.get("mode", "local"),
                                    description=body.get("description", ""), initialize=initialize)
        return {"workspace": entry, "workspaces": self.workspaces.list()}

    def switch_workspace(self, workspace_id: str) -> dict:
        if not isinstance(workspace_id, str) or not workspace_id.strip():
            raise ConfigError("请选择工作区")
        with self.workspace_lock:
            entry = self.workspaces.get(workspace_id)
            config_path = Path(entry["config_path"])
            self._load_workspace(config_path)
            self.workspaces.current_config_path = config_path
            return {"active": {**entry, "is_active": True}, "workspaces": self.workspaces.list()}

    def remove_workspace(self, workspace_id):
        entry = self.workspaces.remove(workspace_id)
        return {"workspace": entry, "workspaces": self.workspaces.list()}

    @property
    def git(self):
        return GitState(self.root, self.state_lock, proxy=self.options().get("github_proxy"))

    def github_proxy(self, body=None):
        if body is not None:
            value = proxy_setting(body.get("mode"), body.get("address", ""))
            self.option("github_proxy", value)
        return self.git.proxy

    def github_status(self):
        return self.github_ci().status()

    def github_ci(self) -> GitHubCI:
        return GitHubCI(self.git, gh_user=self.options().get("github_account") or None)

    def github_accounts(self):
        return {**list_gh_accounts(self.git), "bound": self.options().get("github_account") or ""}

    def bind_github_account(self, body):
        user = body.get("user")
        if not isinstance(user, str):
            raise ConfigError("user 须为字符串")
        user = user.strip()
        self.option("github_account", user)
        self._gh_cache = {"at": 0.0, "data": None}
        return {"bound": user}

    def github_job(self, body):
        action = body.get("action")
        if action not in ("pause", "resume", "dispatch", "schedule"):
            raise ConfigError("未知的云端操作")
        days = body.get("days")
        if action == "dispatch" and days is not None and (type(days) is not int or not 1 <= days <= 365):
            raise ConfigError("本次检索范围必须为 1 到 365 天")
        if action == "schedule":
            cron = body.get("cron")
            if not isinstance(cron, str):
                raise ConfigError("请输入云端推送周期")
            cron = " ".join(cron.split())
            validate_domain_schedule({"schedule": {"cron": cron}})

        workspace = copy(self)

        def work(log):
            ci = workspace.github_ci()
            log(f"云端工作流 {ci.repo}/daily.yml")
            if action == "dispatch":
                return ci.dispatch(days) if days is not None else ci.dispatch()
            if action in {"pause", "resume"}:
                return ci.change_state(action == "resume")
            status = ci.status()
            if status["cron"] != [body.get("previous")]:
                raise GitError("云端周期已变化，请刷新后再保存")
            return ci.git.publish_schedule(ci.remote, status["branch"], cron, body["previous"])

        return self.jobs.submit("github_ci", work, token=action)

    def secrets_status(self, *, include_github=True, force_github=False):
        data = self.secrets.status()
        zotero = self.config()["zotero"]
        data["zotero_web"] = {
            "enabled": bool(zotero.get("enabled")),
            "library_type": "group" if zotero.get("library_type") in ("group", "groups") else "user",
        }
        for name, field in ZOTERO_ENV_FIELDS.items():
            info = data["values"][name]
            if not info["configured"] and (legacy := zotero[field]):
                info.update(configured=True, source="yaml")
                if info["secret"]:
                    info["preview"] = mask_value(str(legacy))
                else:
                    info["value"] = str(legacy)
        readiness = environment_readiness(self.root, self.secrets, self.git, check_gh_auth=False)
        data["readiness"] = readiness
        data["github_secrets"] = None
        data["github_secrets_error"] = None
        data["github_checked"] = False
        if include_github and readiness["gh_installed"] and readiness["git_ok"]:
            now_mono = time.monotonic()
            cached = self._gh_cache["data"]
            if not force_github and cached is not None and now_mono - self._gh_cache["at"] < 60:
                readiness["gh_authed"] = cached["gh_authed"]
                data["github_secrets"] = cached["github_secrets"]
                data["github_secrets_error"] = cached["github_secrets_error"]
                data["github_repository"] = cached["github_repository"]
                data["github_checked"] = True
            else:
                bound = bool(self.options().get("github_account"))
                if not bound:
                    full_ready = environment_readiness(self.root, self.secrets, self.git, check_gh_auth=True)
                    readiness["gh_authed"] = full_ready["gh_authed"]
                gh_list = None
                gh_err = None
                gh_repo = None
                if bound or readiness["gh_authed"]:
                    try:
                        ci = self.github_ci()
                        gh_list = ci.list_secrets()
                        gh_repo = ci.repo
                        readiness["gh_authed"] = True
                    except (GitError, OSError, subprocess.SubprocessError) as exc:
                        gh_err = str(exc)
                self._gh_cache.update({
                    "at": now_mono,
                    "data": {
                        "gh_authed": readiness["gh_authed"],
                        "github_secrets": gh_list,
                        "github_secrets_error": gh_err,
                        "github_repository": gh_repo,
                    },
                })
                data["github_secrets"] = gh_list
                data["github_secrets_error"] = gh_err
                if gh_repo:
                    data["github_repository"] = gh_repo
                data["github_checked"] = True
        elif include_github:
            data["github_checked"] = True
        return data

    def _config_signature(self):
        cfg, _ = self.editor.load()
        visible = self.editor.public(cfg)
        visible["watchlist"] = cfg.get("watchlist") or {}
        weekly = visible.setdefault("weekly", {})
        weekly.setdefault("enabled", weekly.get("weekday", 0) >= 0)
        # Empty editor sections and YAML formatting are not user edits.
        def compact(value):
            if isinstance(value, dict):
                return {k: v for k, item in value.items() if (v := compact(item)) not in ({}, [], "")}
            return value
        raw = json.dumps(compact(visible), sort_keys=True, ensure_ascii=False, default=str)
        return hashlib.sha256(raw.encode()).hexdigest()

    @contextmanager
    def track_config_edit(self):
        before = self._config_signature()
        yield
        after = self._config_signature()
        if before != after:
            self._record_changes(config_edit=(before, after))

    def _record_changes(self, *, changed=(), cleared=(), completed=None, config_edit=None, pushed_config=None):
        # Keep only opaque change IDs in the workspace cache. An older job
        # must not acknowledge edits made while it was running.
        with file_lock(self.local_lock):
            opts = self.options()
            pending = opts.setdefault("pending_sync", {})
            if config_edit:
                before, after = config_edit
                if "config" not in pending:
                    opts["config_sync_base"] = before
                if opts.get("config_sync_base") == after:
                    pending.pop("config", None)
                    opts.pop("config_sync_base", None)
                else:
                    pending["config"] = uuid4().hex
            for key, version in (completed or {}).items():
                if pending.get(key) == version:
                    pending.pop(key, None)
                    if key == "config":
                        opts.pop("config_sync_base", None)
            # An edit during push can even undo the original change. Compare
            # against the just-published snapshot, not the previous baseline.
            if pushed_config is not None and self._config_signature() != pushed_config:
                opts["config_sync_base"] = pushed_config
                pending.setdefault("config", uuid4().hex)
            for key in cleared:
                pending.pop(key, None)
            for key in changed:
                pending[key] = uuid4().hex
            atomic_write(self.settings, format_state(self.settings.name, opts))

    def save_config(self, body):
        with self.track_config_edit():
            result = self.editor.save(body.get("config"), body.get("revision"))
        pending = self.options().get("pending_sync", {})
        result["config_pending"] = "config" in pending or "manifest" in pending
        return result

    def save_secrets(self, body):
        values = body.get("values") if isinstance(body.get("values"), dict) else {}
        clear = body.get("clear") if isinstance(body.get("clear"), list) else []
        zotero = body.get("zotero_web", {})
        if not isinstance(zotero, dict) or set(zotero) - {"enabled", "library_type"}:
            raise ConfigError("Zotero 文献库设置格式无效")
        if "enabled" in zotero and not isinstance(zotero["enabled"], bool):
            raise ConfigError("Zotero 启用状态须为布尔值")
        if "library_type" in zotero and zotero["library_type"] not in ("user", "group"):
            raise ConfigError("Zotero 文献库类型须为个人库或群组库")
        if "zotero_web" in body and (library_id := values.get("ZOTERO_ID")) is not None:
            if not isinstance(library_id, str) or not re.fullmatch(r"[0-9]*", library_id.strip()):
                raise ConfigError("Zotero 文献库 ID 须为数字")
        previous = self.secrets.read_dotenv()
        with self.track_config_edit(), self.editor.edit_zotero_web(zotero):
            if values or clear:
                self.secrets.save(values, clear)
        current = self.secrets.read_dotenv()
        edited = {k for k in SPEC_BY_KEY if previous.get(k) != current.get(k)}
        changed = {k for k in edited if current.get(k)}
        if edited or changed:
            self._record_changes(changed=changed, cleared=edited - changed)
        return self.secrets_status(include_github=False)

    def test_feishu(self, body):
        return self.secrets.test_feishu(
            webhook=body.get("webhook") or "",
            secret=body.get("secret") or "",
        )

    def sync_secrets_github(self, body):
        requested = body.get("keys")
        if requested is not None:
            keys = _array(requested, "密钥列表", maximum=50)
            invalid = [k for k in keys if k not in SPEC_BY_KEY]
            if invalid:
                raise ConfigError(f"不支持的密钥项：{', '.join(invalid)}")
        else:
            keys = list(SPEC_BY_KEY)
        pending = self.options().get("pending_sync", {})
        effective = self.secrets.read_dotenv() if body.get("saved_only") else self.secrets.effective_values()
        pairs = {k: effective[k] for k in keys if effective.get(k)}
        if not pairs:
            raise ConfigError("本机还没有已保存的密钥可同步，请先填写并保存")

        workspace = copy(self)

        def work(log):
            ci = workspace.github_ci()
            if body.get("repository") and body["repository"] != ci.repo:
                raise ConfigError("关联仓库已变化，请重新查看推送内容")
            log(f"正在向 {ci.repo} 同步 {len(pairs)} 项 GitHub Actions Secrets")
            result = ci.set_secrets(pairs)
            workspace._record_changes(completed={k: pending[k] for k in result["synced"] if k in pending})
            log("已同步：" + "、".join(result["synced"]))
            return result

        return self.jobs.submit("github_secrets", work, token="github_secrets")

    def eval_cases(self, body=None):
        path = self.data / "eval_set.json"
        if body is None:
            raw = read_state(path)
            cases = raw.get("cases") if isinstance(raw, dict) and isinstance(raw.get("cases"), list) else []
            return {"cases": cases, "domain_enabled": bool((self.config().get("domain") or {}).get("enabled", True))}
        cases = body.get("cases")
        if not isinstance(cases, list) or len(cases) > 500:
            raise ConfigError("cases 须为列表，最多 500 条")
        cleaned = []
        for idx, item in enumerate(cases, 1):
            if not isinstance(item, dict):
                raise ConfigError(f"第 {idx} 条自检样例格式无效")
            title = str(item.get("title") or "").strip()
            if not title:
                raise ConfigError(f"第 {idx} 条自检样例缺少标题 (title)")
            cid = str(item.get("id") or f"case-{idx}").strip()
            entry = {"id": cid, "title": title}
            if item.get("abstract"):
                entry["abstract"] = str(item["abstract"]).strip()
            if "in_domain" in item and item["in_domain"] is not None:
                entry["in_domain"] = bool(item["in_domain"])
            for field in ("arxiv_id", "doi", "seed_topic", "direction", "distinct_from"):
                if item.get(field):
                    entry[field] = str(item[field]).strip()
            if "passes_gate" in item and item["passes_gate"] is not None:
                entry["passes_gate"] = bool(item["passes_gate"])
            cleaned.append(entry)
        with file_lock(self.state_lock):
            atomic_write(path, json.dumps({"cases": cleaned}, ensure_ascii=False, indent=2) + "\n")
        return {"cases": cleaned, "domain_enabled": bool((self.config().get("domain") or {}).get("enabled", True))}

    def store(self):
        cfg = self.config()
        return closing(Store(self.root / cfg.get("state_db", DEFAULT_STATE_DB)))

    def config(self):
        return load_config(self.config_path, check=False, prefer_zotero_dotenv=True)

    def options(self):
        return read_state(self.settings)

    def option(self, key, value):
        with file_lock(self.local_lock):
            settings = self.options()
            settings[key] = value
            atomic_write(self.settings, format_state(self.settings.name, settings))

    def preferences(self, body=None):
        if body is not None:
            for name, values in PREFERENCE_VALUES.items():
                if name in body and body[name] not in values:
                    raise ConfigError(f"{name} 须为 {'、'.join(values)} 之一")
            if "actor_name" in body and not isinstance(body["actor_name"], str):
                raise ConfigError("actor_name 须为字符串")
            with file_lock(self.local_lock):
                opts = self.options()
                opts.update({key: body[key] for key in PREFERENCE_VALUES if key in body})
                if "actor_name" in body:
                    opts["actor_name"] = body["actor_name"].strip()
                atomic_write(self.settings, format_state(self.settings.name, opts))
        else:
            opts = self.options()
        return {**{key: opts.get(key, values[0]) for key, values in PREFERENCE_VALUES.items()},
                "actor_name": opts.get("actor_name") or ""}

    def autostart_status(self):
        data = autostart.status(self.config_path, repo_root=WEB.parents[1])
        data["prompted"] = bool(self.options().get("autostart_prompted"))
        return data

    def set_autostart(self, enabled):
        if not isinstance(enabled, bool):
            raise ConfigError("enabled 须为布尔值")
        try:
            data = (
                autostart.enable(self.config_path, repo_root=WEB.parents[1])
                if enabled
                else autostart.disable(self.config_path, repo_root=WEB.parents[1])
            )
        except RuntimeError as exc:
            raise ApiError(500 if sys.platform == "win32" else 501, str(exc)) from exc
        self.option("autostart_prompted", True)
        data["prompted"] = True
        return data

    def dismiss_autostart_prompt(self):
        self.option("autostart_prompted", True)
        return self.autostart_status()

    def fetcher(self, store):
        cfg = self.config()
        output = (cfg.get("local_downloads") or {}).get("dir")
        output = self.root / Path(output).expanduser() if output else None
        return Fetcher(cfg, store, output)

    def overview(self):
        opts = self.options()
        read = read_state(self.cache / "read.json")
        counts = dict(active=0, archived=0, unread=0, downloaded=0)
        with self.store() as store:
            runs = store.runs()
            for row in store.recent_pushed(None):
                state = row.get("inbox_state", "active")
                if state == "active":
                    counts["active"] += 1
                    counts["unread"] += not read.get(row["key"])
                elif state in {"archived", "hidden"}:
                    counts["archived"] += 1
            counts["downloaded"] = len(self.fetcher(store).list_downloaded())
        try:
            status = self.git.status()
        except (OSError, subprocess.SubprocessError, GitError):
            status = {}
        workspace = next((entry for entry in self.workspaces.list() if entry["is_active"]), None)
        pending = opts.get("pending_sync", {})
        saved = self.secrets.read_dotenv()
        return {**status, **self.running_identity,
                "saved_secret_keys": [k for k in SPEC_BY_KEY if saved.get(k)],
                "pending_secret_keys": [k for k in SPEC_BY_KEY if k in pending and saved.get(k)],
                "config_pending": "config" in pending or "manifest" in pending,
                "feedback_pending": "feedback" in pending,
                "secrets_pending": any(k in SPEC_BY_KEY for k in pending), "last_run": runs[0] if runs else None,
                "manifest_at": read_state(self.data / "zotero_manifest.json").get("generated_at"),
                "active_jobs": sum(row["status"] in ACTIVE for row in self.jobs.list()),
                "local_schedule": bool(opts.get("local_schedule")),
                "auto_pull": bool(opts.get("auto_pull", True)),
                "pull_at": opts.get("pull_at"), "workspace": workspace,
                "mode": "hybrid" if self._auto_pull(opts) else "local",
                "feishu_configured": bool((self.config().get("feishu") or {}).get("webhook")),
                "github_account": opts.get("github_account") or "", "counts": counts}

    def _auto_pull(self, options):
        return bool(options.get("auto_pull", True)) and (self.root / ".git").exists()

    def papers(self, query):
        inbox_state = query.get("inbox_state", ["all"])[0]
        if inbox_state not in INBOX_STATES | {"all"}:
            raise ConfigError("inbox_state 须为 active、archived、hidden 或 all")
        with self.store() as store:
            fetcher = self.fetcher(store)
            downloads = fetcher.indexed()
            read = read_state(self.cache / "read.json")
            feedback = {r["key"]: r for r in store.feedback_rows()}
            versions = store.versions()
            cfg = self.config()
            dirs = {topic["id"]: topic["direction"] for topic in cfg.get("topics") or []}
            result = []
            for row in store.recent_pushed(None):
                raw_state = row.get("inbox_state", "active")
                state = "archived" if raw_state == "hidden" and inbox_state != "hidden" else raw_state
                if inbox_state != "all" and state != inbox_state:
                    continue
                key = row["key"]
                rating = feedback.get(key, {})
                payload = dict(row.get("payload") or {})
                payload.setdefault("access_buttons", (payload.get("signals") or {}).get("access") or [])
                if not payload["access_buttons"] and not payload.get("pdf_url") and row.get("doi"):
                    target = payload.get("publisher_url") or row.get("link") or "https://doi.org/" + row["doi"]
                    payload["access_buttons"] = [{"label": text, "url": url} for text, url in
                                                 access_buttons(target, cfg.get("institution") or {})]
                pushed_date = datetime.fromisoformat(row["pushed_at"]).astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
                item = {**row, "pushed_date": pushed_date, "direction": row.get("direction") or dirs.get(row["topic"], ""),
                        "payload": payload, "downloaded": bool(key in downloads and fetcher.path_for(key)),
                        "feedback": rating.get("label", 0), "read": bool(read.get(key)),
                        "inbox_state": state,
                        "dedup_cleared": bool(row.get("dedup_cleared")), "delivery": row.get("delivery", "feishu"),
                        "feedback_reason": rating.get("reason", ""), "feedback_scope": rating.get("scope", "shared"),
                        "version": versions.get(row.get("arxiv_id"))}
                text = " ".join(str(item.get(k) or "") for k in ("key", "title", "abstract", "authors", "doi", "venue"))
                if any(query.get(k) and query[k][0] != item.get(k) for k in ("direction", "topic")):
                    continue
                if query.get("date") and query["date"][0] != pushed_date:
                    continue
                if query.get("q") and query["q"][0].casefold() not in text.casefold():
                    continue
                result.append(item)
        return {"papers": result, "workspace_id": self.workspaces.active_id()}

    def update_paper_state(self, body):
        if "workspace_id" in body and body["workspace_id"] != self.workspaces.active_id():
            raise ApiError(409, "工作空间已切换，请刷新论文列表")
        keys = _array(body.get("keys"), "论文 key", maximum=2000)
        state, cleared = body.get("inbox_state"), body.get("dedup_cleared")
        expected = body.get("expected")
        if "inbox_state" in body and (not isinstance(state, str) or state not in INBOX_STATES):
            raise ConfigError("inbox_state 须为 active、archived 或 hidden")
        if "dedup_cleared" in body and not isinstance(cleared, bool):
            raise ConfigError("dedup_cleared 须为布尔值")
        if expected is not None and (not isinstance(expected, dict) or expected.keys() != set(keys)
                                     or any(not isinstance(stamp, str) for stamp in expected.values())):
            raise ConfigError("论文状态版本与所选论文不匹配")
        with self.store() as store:
            rows = store.update_paper_state(keys, inbox_state=state, dedup_cleared=cleared, expected=expected)
        return {"updated": len(rows), "papers": rows}

    def _prune_deleted_papers(self, store):
        deletions = store.paper_deletions()
        if not deletions:
            return
        with self.download_lock, file_lock(self.local_lock):
            path = self.cache / "read.json"
            marks = read_state(path)
            kept = {key: mark for key, mark in marks.items() if not is_deleted_paper(
                {"key": key}, mark.get("pushed_at", "") if isinstance(mark, dict) else "", deletions)}
            if kept != marks:
                atomic_write(path, format_state(path.name, kept))
            self.fetcher(store).prune_deleted_papers(deletions)
            self.jobs.prune_deleted_downloads(deletions)

    def delete_paper(self, key, body):
        workspace_id = body.get("workspace_id")
        if not workspace_id or workspace_id != self.workspaces.active_id():
            raise ApiError(409, "工作空间已切换，请刷新论文列表后再删除")
        pushed_at = body.get("pushed_at")
        if not isinstance(pushed_at, str) or not pushed_at.strip():
            raise ConfigError("请从论文详情发起删除")
        datetime.fromisoformat(pushed_at)
        with self.download_lock, self.store() as store:
            keys = store.delete_paper(key, pushed_at)
            if not keys:
                raise ApiError(404, "找不到这篇论文")
            self._prune_deleted_papers(store)
        return {"deleted": keys}

    def paper_rows(self, store, keys):
        rows = {row["key"]: row for row in store.recent_pushed(None)}
        downloads = self.fetcher(store).indexed()
        found = []
        for key in keys:
            if key in rows:
                row = rows[key]
            elif key in downloads:
                row = downloads[key].get("paper") or downloads[key]
            else:
                raise ApiError(404, f"找不到论文 {key}")
            if version := store.versions().get(row.get("arxiv_id")):
                row = {**row, **{k: v for k, v in version.items() if v},
                       "published": version.get("year") or row.get("published"),
                       "link": "https://doi.org/" + version["doi"]}
            found.append(row)
        return found

    def feedback(self, body):
        key, label = body.get("key"), body.get("label")
        if not isinstance(key, str) or type(label) is not int or label not in {-1, 0, 1}:
            raise ConfigError("反馈须提供论文 key 与 −1、0 或 1")
        reason = body.get("reason", "")
        actor = body.get("actor", self.options().get("actor_name") or "")
        scope = body.get("scope", "shared")
        if not isinstance(reason, str) or not isinstance(actor, str) or scope not in FEEDBACK_SCOPES:
            raise ConfigError("reason 与 actor 须为字符串，scope 须为 shared 或 personal")
        with self.store() as store:
            row = self.paper_rows(store, [key])[0]
            store.add_feedback(key, label, row.get("topic", ""), row["title"], row.get("s2_ref"),
                               reason=reason, actor=actor, scope=scope, pushed_at=row.get("pushed_at", ""))
        if scope == "shared":
            self._record_changes(changed=["feedback"])
        return {"key": key, "label": label}

    def clear_feedback(self, key):
        with self.store() as store:
            store.clear_feedback(key)
        self._record_changes(changed=["feedback"])
        return {"key": key, "label": 0}

    def mark_read(self, body):
        key, read = body.get("key"), body.get("read")
        if not isinstance(key, str) or not isinstance(read, bool):
            raise ConfigError("阅读状态无效")
        path = self.cache / "read.json"
        with file_lock(self.local_lock), self.store() as store:
            row = self.paper_rows(store, [key])[0]
            marks = read_state(path)
            if read:
                marks[key] = {"pushed_at": row.get("pushed_at") or now()}
            else:
                marks.pop(key, None)
            atomic_write(path, format_state(path.name, marks))
        return {"key": key, "read": read}

    def watchlist(self):
        cfg = self.config()
        watch = cfg.get("watchlist") or {}
        with self.store() as store:
            papers = watch_entries(cfg, store)
            keys = {p["key"] for p in papers}
            citations = {key: {r["key"]: r for r in (store.cache_get("citations:" + key) or [])} for key in keys}
            for row in store.recent_pushed(None):
                for entry in (row.get("payload") or {}).get("citation_context") or []:
                    key = entry.get("seed_key")
                    if key in citations:
                        citations[key].setdefault(row["key"], {**entry, "title": row["title"],
                                                              "url": row["link"], "published": row.get("published")})
            return {"papers": papers, "authors": watch.get("authors", []), "versions": store.versions(),
                    "citations": {key: sorted(group.values(), key=lambda item: item.get("published") or "",
                                              reverse=True) for key, group in citations.items()}}

    def refresh_watchlist(self, body):
        key = body.get("key")
        if key is not None and not isinstance(key, str):
            raise ConfigError("论文标识无效")

        workspace = copy(self)

        def work(log):
            log("核对预印本、正式版和引用来源")
            cfg = workspace.config()
            # A manual refresh covers recent months, independently of daily recall dates.
            cfg["lookback_days"] = int((cfg.get("watchlist") or {}).get("manual_days", 180))
            with workspace.store() as store:
                papers, versions = refresh(cfg, store, key=key)
                return {"citations": len(papers), "versions": versions}

        return self.jobs.submit("watchlist_refresh", work, token=key or "all")

    def zotero_tree(self):
        cfg = self.config().get("zotero") or {}
        result = {"collections": [], "options": self.options().get("zotero", {}),
                  "manifest_at": read_state(self.data / "zotero_manifest.json").get("generated_at"),
                  "web_api": {"enabled": bool(cfg.get("enabled")),
                              "configured": self._zotero_web_configured(cfg),
                              "dedup_enabled": bool(cfg.get("dedup_enabled", True))}}
        try:
            collections, items = zotero_sync.read_library(cfg)
            result["collections"] = zotero_sync.collection_tree(collections, items)
        except (OSError, RuntimeError, ValueError, sqlite3.Error) as exc:
            result["local_error"] = str(exc)[:600]
        return result

    @staticmethod
    def _zotero_web_configured(zcfg):
        return bool(zcfg.get("library_id") and zcfg.get("api_key"))

    def interests_profile(self):
        cfg = self.config()
        with self.store() as store:
            return {"topics": topic_profile_summary(cfg, store), "interests": cfg.get("interests") or {},
                    "zotero_web_configured": self._zotero_web_configured(cfg.get("zotero") or {})}

    def sync_zotero(self, body):
        fields = ("exclude", "dedup_exclude", "collection_topics", "negative_collection_topics", "collection_roles",
                  "auto_sync_minutes")
        options = self.options().get("zotero", {}) | {k: body[k] for k in
                   fields if k in body}
        options = {field: options[field] for field in fields if field in options}
        options["exclude"] = _array(options.get("exclude", []), "排除规则", maximum=2000)
        if "dedup_exclude" in options:
            options["dedup_exclude"] = _array(options["dedup_exclude"], "去重排除规则", maximum=2000)
        options.setdefault("collection_topics", {})
        minutes = options.get("auto_sync_minutes", 0)
        topics = {topic["id"] for topic in self.config().get("topics") or []}
        for field in ("collection_topics", "negative_collection_topics"):
            if field not in options:
                continue
            mapping = options[field]
            if field == "collection_topics" and not mapping:
                mapping = options[field] = {}
            if not isinstance(mapping, dict) or any(not isinstance(v, str) or v not in topics for v in mapping.values()):
                raise ConfigError(f"Zotero {field} 映射须指向现有子方向")
        if "collection_roles" in options:
            roles = options["collection_roles"]
            if not isinstance(roles, dict):
                raise ConfigError("collection_roles 须为映射")
            for role in roles.values():
                if not isinstance(role, dict) or ("dedup" in role and not isinstance(role["dedup"], bool)):
                    raise ConfigError("Zotero 分类角色格式无效")
                kind, topic = role.get("role", "none"), role.get("topic", "")
                if (kind not in ("none", "positive", "negative") or not isinstance(topic, str)
                        or ((topic or kind in ("positive", "negative")) and topic not in topics)):
                    raise ConfigError("Zotero 兴趣分类角色须指向现有子方向")
        if type(minutes) is not int or not 0 <= minutes <= 10080:
            raise ConfigError("自动刷新间隔须为 0–10080 分钟")
        options["auto_sync_minutes"] = minutes
        if body:
            self.option("zotero", options)

        workspace = copy(self)

        def work(log):
            log("读取本机 Zotero 并生成脱敏清单")
            cfg = workspace.config().get("zotero") or {}
            with file_lock(workspace.state_lock):
                manifest = zotero_sync.sync(cfg, workspace.data / "zotero_manifest.json", options)
            workspace.option("zotero_checked_at", now())
            if body:
                workspace._record_changes(changed=["manifest"])
            return {"records": len(manifest["records"]), "topics": len(manifest["seeds"]),
                    "manifest_at": manifest["generated_at"]}

        return self.jobs.submit("zotero_sync", work, token=json.dumps(options, sort_keys=True))

    def adhoc_search(self, body):
        normalize_adhoc_params(body)
        search_id = uuid4().hex[:12]
        workspace = copy(self)

        def work(log):
            cfg = workspace.config()
            with workspace.store() as store:
                result = run_adhoc_search(cfg, body, store=store, log=log)
            workspace.adhoc.save(search_id, result)
            return {"search_id": search_id}

        return self.jobs.submit("adhoc_search", work)

    def adhoc_record(self, search_id):
        if (record := self.adhoc.get(search_id)) is None:
            raise ApiError(404, "找不到主动检索记录")
        return record

    def delete_adhoc(self, search_id):
        if not self.adhoc.delete(search_id):
            raise ApiError(404, "找不到主动检索记录")
        return {"id": search_id, "deleted": True}

    def adhoc_to_inbox(self, search_id, body):
        record = self.adhoc_record(search_id)
        keys = _array(body["keys"], "论文 key", maximum=200) if "keys" in body else None
        papers = self.adhoc.papers_as_push_rows(record, keys)
        with self.store() as store:
            store.mark_pushed(papers, delivery="adhoc")
        return {"added": len(papers)}

    def adhoc_save_topic(self, search_id, body):
        draft = self.adhoc.paper_to_topic_draft(self.adhoc_record(search_id))
        for key in ("id", "direction", "name"):
            if key in body:
                if not isinstance(body[key], str) or not body[key].strip():
                    raise ConfigError(f"{key} 须为非空字符串")
                draft[key] = body[key].strip()
        with self.track_config_edit():
            return self.editor.add_topic(draft)

    def fetch(self, body):
        keys = _array(body.get("keys", []), "论文 key", maximum=100)
        targets = _array(body.get("targets", []), "下载目标", maximum=100)
        identifiers = dict.fromkeys([*keys, *targets])
        known_papers = {}
        if "paper" in body:
            row = body["paper"]
            if (not isinstance(row, dict) or not isinstance(row.get("title"), str) or not row["title"].strip()
                    or ("key" in row and not isinstance(row["key"], str))
                    or not isinstance(row.get("payload", {}), dict)):
                raise ConfigError("paper 须为包含题名的论文对象")
            row = {**row, "payload": {field: row[field] for field in ("pdf_url", "publisher_url", "access_buttons")
                                      if field in row} | row.get("payload", {})}
            identifier = row.get("key") or from_history(row).key
            known_papers[identifier] = row
            identifiers.setdefault(identifier)
        if not identifiers:
            raise ConfigError("请输入 DOI、arXiv ID 或题名")

        workspace = copy(self)
        # The download queue has one worker. Reuse the saved search rows across this batch.
        search_papers = None

        def saved_paper(identifier):
            nonlocal search_papers
            if search_papers is None:
                search_papers = {}
                for summary in workspace.adhoc.list():
                    if record := workspace.adhoc.get(summary["id"]):
                        for row in record["papers"]:
                            if row["key"] in identifiers:
                                search_papers.setdefault(row["key"], row)
            return search_papers.get(identifier)

        jobs = []
        requested_at = now()
        for identifier in identifiers:
            def work(log, identifier=identifier):
                with workspace.store() as store:
                    known = known_papers.get(identifier) or next(
                        (r for r in store.find_pushed(identifier) if r["key"] == identifier), None)
                    fetcher = workspace.fetcher(store)
                    if not known:
                        known = saved_paper(identifier)
                    if known:
                        paper = from_history(known)
                    elif indexed := fetcher.indexed().get(identifier):
                        paper = from_history(indexed.get("paper") or indexed)
                    else:
                        if identifier in keys and is_deleted_paper({"key": identifier}, "", store.paper_deletions()):
                            raise ApiError(404, "找不到下载所选的论文")
                        paper = resolve_target(fetcher.cfg, identifier)
                    with workspace.download_lock:
                        if is_deleted_paper({"key": identifier, "arxiv_id": paper.arxiv_id,
                                             "doi": paper.doi, "openalex_id": paper.openalex_id},
                                            requested_at, store.paper_deletions()):
                            raise ValueError("这篇论文已删除，请重新提交下载任务")
                        result = fetcher.fetch(paper, key=identifier if known else None,
                                               target=identifier, log=log)
                    return {"items": [result]}

            jobs.append(self.jobs.submit("fetch", work, token=identifier))
        return {"jobs": jobs}

    def download_stats(self):
        with self.store() as store:
            fetcher = self.fetcher(store)
            return {**fetcher.stats(), "files": fetcher.list_downloaded()}

    def delete_download(self, key):
        with self.download_lock, self.store() as store:
            return self.fetcher(store).delete_pdf(key)

    def _report_files(self):
        directory = (self.root / Path(self.config().get("report_dir") or "reports").expanduser()).resolve()
        reports = []
        if directory.is_dir():
            for path in directory.iterdir():
                if path.suffix.lower() not in {".md", ".html", ".json"} or path.is_symlink() or not path.is_file():
                    continue
                try:
                    reports.append((path, path.stat()))
                except FileNotFoundError:
                    continue
        return directory, reports

    def maintenance_stats(self):
        directory, reports = self._report_files()
        with self.store() as store:
            return {"reports": {"dir": str(directory), "count": len(reports),
                                "total_bytes": sum(stat.st_size for _, stat in reports)},
                    "downloads": self.fetcher(store).stats()}

    def clean(self, body):
        target, days = body.get("target"), body.get("older_than_days")
        if target not in ("reports", "downloads"):
            raise ConfigError("target 须为 reports 或 downloads")
        if days is not None and (type(days) is not int or not 0 <= days < datetime.now(timezone.utc).toordinal()):
            raise ConfigError("older_than_days 须为有效的非负整数或 null")
        if target == "downloads":
            with self.download_lock, self.store() as store:
                return {"target": target, **self.fetcher(store).clear_cache(older_than_days=days)}
        cutoff = None if days is None else time.time() - days * 86400
        _, reports = self._report_files()
        count = freed = 0
        for path, stat in reports:
            if cutoff is not None and stat.st_mtime >= cutoff:
                continue
            try:
                path.unlink()
            except FileNotFoundError:
                continue
            count += 1
            freed += stat.st_size
        return {"target": target, "deleted_count": count, "freed_bytes": freed}

    def _pull(self, log, code=False):
        log("获取远端分支并合并纯文本状态")
        git = self.git
        updates_app = code and self.root == release_update.application_root()
        if updates_app:
            source = release_update.source_git(proxy=git.proxy)
            with file_lock(source.lock_path):
                result = git.pull(code=True, data_dir=self.data)
        else:
            result = git.pull(code=code, data_dir=self.data)
        with self.store() as store:
            self._prune_deleted_papers(store)
        self.option("pull_at", now())
        if code:
            result.update(release_update.diff_flags(git, result["previous_revision"], result["code_revision"]))
            if updates_app:
                result = finish_code_update(source, {**result, "revision": result["code_revision"]}, log)
            else:
                result.update(requirements_changed=False, restart_required=False, instructions=[])
        if result.get("legacy"):
            log("已合并 GitHub 旧版 SQLite 中的推送与运行记录")
        return result

    def update_check(self, query):
        channel = (query.get("channel") or ["stable"])[0]
        # Releases belong to the installed source checkout, not the workspace config dir.
        return release_update.check_update(channel, proxy=self.options().get("github_proxy"))

    def changelog(self):
        return {"entries": release_update.read_changelog()}

    def update_apply(self, body):
        channel, tag, revision = body.get("channel"), body.get("tag"), body.get("revision")
        if channel not in release_update.CHANNELS:
            raise ConfigError("channel 须为 stable 或 beta")
        if not isinstance(tag, str) or not tag.strip():
            raise ConfigError("请选择要安装的发布标签")
        if not isinstance(revision, str) or not revision.strip():
            raise ConfigError("缺少发布标签的提交，请重新检查更新")
        proxy = self.options().get("github_proxy")

        def work(log):
            result = release_update.apply_update(channel, tag.strip(), revision.strip(), proxy=proxy, log=log)
            return finish_code_update(release_update.source_git(proxy=proxy), result, log)

        return self.jobs.submit("git_update", work, token=f"{channel}:{tag.strip()}:{revision.strip()}")

    def retry_update_dependencies(self, body):
        revision = body.get("revision")
        job = next((row for row in self.jobs.list()
                    if row["kind"] in {"git_update", "git_update_deps", "git_pull"}
                    and (row.get("result") or {}).get("revision") == revision
                    and "dependencies_installed" in (row.get("result") or {})), None)
        if not job or job["result"]["dependencies_installed"]:
            raise ConfigError("没有可以重试的依赖安装任务")
        git = release_update.source_git(proxy=self.options().get("github_proxy"))
        result = {key: value for key, value in job["result"].items()
                  if key not in {"dependencies_installed", "dependency_error"}}
        return self.jobs.submit("git_update_deps", lambda log: finish_code_update(git, result, log), token=revision)

    def git_job(self, body, push=False):
        workspace = copy(self)

        def work(log):
            if not push:
                return workspace._pull(log, code=body.get("code") is True)
            log("推送配置、反馈、脱敏清单和本地运行状态")
            pending = workspace.options().get("pending_sync", {})
            snapshot = workspace._config_signature()
            result = workspace.git.push("radar: sync local console", data_dir=workspace.data)
            completed = {"feedback"} if result["skipped"] else {"config", "feedback", "manifest"}
            workspace._record_changes(completed={k: pending[k] for k in completed if k in pending},
                                      pushed_config=snapshot if "config" in completed else None)
            with workspace.store() as store:
                workspace._prune_deleted_papers(store)
            if result["skipped"]:
                log("云端分支缺少新版归档脚本，原日报工作流保持不变")
            return result

        return self.jobs.submit("git_sync" if push else "git_pull", work, token=bool(body.get("code")))

    def run(self, body, *, slot=None):
        dry_run = body.get("dry_run", True)
        days = body.get("days")
        notify = body.get("notify", "auto")
        if not isinstance(dry_run, bool) or (days is not None and (type(days) is not int or not 1 <= days <= 365)):
            raise ConfigError("请选择运行模式，回溯天数须为 1–365 的整数")
        if notify not in NOTIFY_MODES:
            raise ConfigError("notify 须为 auto、feishu 或 none")

        workspace = copy(self)

        def work(log):
            run_notify = notify
            if notify == "feishu":
                if not (workspace.config().get("feishu") or {}).get("webhook"):
                    if not dry_run:
                        raise ConfigError("本机未配置 FEISHU_WEBHOOK，可先预演")
                    run_notify = "auto"
            if not dry_run and workspace._auto_pull(workspace.options()):
                try:
                    workspace._pull(log)
                except (GitError, OSError, subprocess.SubprocessError):
                    log("远端状态暂不可读，使用本地历史")
                if slot is not None:
                    with workspace.store() as store:
                        seen = next((r for r in store.runs() if r.get("success", True) and
                                     not r.get("dry_run") and r.get("mode") == "ci" and
                                     not (r.get("stats") or {}).get("lookback_partial_override") and
                                     datetime.fromisoformat(r["at"]) >= slot), None)
                    if seen:
                        workspace.option("run_slot", slot.isoformat())
                        return {"skipped": "云端已完成这个推送时段", "ci_run_at": seen["at"]}
            if slot is not None:
                workspace.option("run_slot", slot.isoformat())
            args = [sys.executable, "-u", "-m", "paper_radar", "-c", str(workspace.config_path),
                    "run", "--mode", "local", "--notify", run_notify]
            if dry_run:
                args.append("--dry-run")
            if days is not None:
                args += ["--days", str(days)]
            env = workspace.secrets.merged_env()
            # A registered workspace can contain only config and data, with no installed package.
            paths = [str(WEB.parents[1])]
            if env.get("PYTHONPATH"):
                paths.append(env["PYTHONPATH"])
            env.update(PYTHONPATH=os.pathsep.join(paths), PYTHONUNBUFFERED="1")
            with subprocess.Popen(args, cwd=workspace.root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  text=True, env=env, **no_window_kwargs()) as process:
                for line in process.stdout:
                    log(line)
                if process.wait():
                    raise RuntimeError("雷达运行失败，请查看任务日志")
            with workspace.store() as store:
                last = next((r for r in store.runs() if r.get("mode") == "local"), None)
            return {"dry_run": dry_run, "run": last}

        return self.jobs.submit("run", work, token="pipeline")

    def eval(self):
        workspace = copy(self)

        def work(log):
            log("运行领域、方向及中文去重回归")
            result = evaluate(workspace.config(), workspace.data / "eval_set.json")
            if not result["total"]:
                raise ValueError("eval_set.json 没有测试样本")
            if result["failed"]:
                log("未通过：" + "、".join(row["id"] for row in result["cases"] if not row["passed"]))
            return result

        return self.jobs.submit("eval", work, token="eval")

    def set_sync_mode(self, auto_pull):
        if not isinstance(auto_pull, bool):
            raise ConfigError("auto_pull 须为布尔值")
        self.option("auto_pull", auto_pull)
        return {"auto_pull": auto_pull}

    def set_schedule(self, enabled):
        if not isinstance(enabled, bool):
            raise ConfigError("enabled 须为布尔值")
        if enabled and not (self.config().get("schedule") or {}).get("cron"):
            raise ConfigError("请先配置推送 cron")
        self.option("local_schedule", enabled)
        return {"enabled": enabled}

    def schedule_tick(self):
        options = self.options()
        if not options.get("local_schedule"):
            return {"enabled": False}
        cron = (self.config().get("schedule") or {}).get("cron")
        if not cron:
            return {"enabled": False}
        instant = datetime.now(timezone.utc)
        slot = croniter(cron, instant - timedelta(minutes=90)).get_prev(datetime)
        if instant - slot <= timedelta(hours=4) and options.get("run_slot") != slot.isoformat():
            return self.run({"dry_run": False, "notify": "auto"}, slot=slot)
        return {"enabled": True}

    def background(self):
        next_pull = time.monotonic() + 5
        next_zotero = 0.0
        config_path = self.config_path
        while not self.stop.wait(25):
            try:
                with self.workspace_lock:
                    if self.stop.is_set():
                        return
                    current = time.monotonic()
                    if config_path != self.config_path:
                        config_path = self.config_path
                        next_pull = next_zotero = current
                    options = self.options()
                    if current >= next_pull:
                        next_pull = current + 1800
                        if self._auto_pull(options):
                            self.git_job({})
                    minutes = int((options.get("zotero") or {}).get("auto_sync_minutes") or 0)
                    if minutes and current >= next_zotero:
                        self.sync_zotero({})
                        next_zotero = current + minutes * 60
                    self.schedule_tick()
            except (ConfigError, ValueError, OSError, GitError):
                LOG.exception("后台定时操作失败")

    def open_path(self, path, *, reveal=False):
        if sys.platform == "win32":
            if reveal:
                subprocess.Popen(["explorer.exe", "/select,", str(path)])
            else:
                os.startfile(path)
        elif sys.platform == "darwin":
            flag = ["-R"] if reveal else []
            subprocess.run(["/usr/bin/open", *flag, str(path)], check=True, capture_output=True, timeout=8)
        elif shutil.which("xdg-open"):
            subprocess.Popen(["xdg-open", str(path.parent if reveal else path)])
        else:
            raise ApiError(501, "当前系统未配置文件管理器")
        return {"opened": True}


class Handler(BaseHTTPRequestHandler):
    server_version = "PaperRadar"

    @property
    def app(self):
        return self._app

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                         "img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        super().end_headers()

    def log_message(self, fmt, *args):
        LOG.debug(fmt, *args)

    def send_data(self, payload, kind, *, status=200, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(payload)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def send_json(self, data, status=200):
        self.send_data(json.dumps(data, ensure_ascii=False).encode("utf-8"),
                       "application/json; charset=utf-8", status=status)

    def send_pdf(self, path):
        total = path.stat().st_size
        start, end, status = 0, total - 1, 200
        headers = {"Accept-Ranges": "bytes", "Content-Disposition": f"inline; filename*=UTF-8''{quote(path.name)}"}
        if raw := self.headers.get("Range"):
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", raw)
            if match and (match[1] or match[2]):
                start = int(match[1]) if match[1] else max(0, total - int(match[2]))
                end = min(int(match[2]), end) if match[1] and match[2] else end
            if not match or not (match[1] or match[2]) or start > end:
                self.send_data(b"", "application/pdf", status=416, headers={"Content-Range": f"bytes */{total}"})
                return
            status = 206
            headers["Content-Range"] = f"bytes {start}-{end}/{total}"
        self.send_response(status)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Length", str(end - start + 1))
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command == "HEAD":
            return
        with path.open("rb") as f:
            f.seek(start)
            remaining = end - start + 1
            while remaining and (chunk := f.read(min(remaining, 65536))):
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def input(self, *, allow_empty=False):
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError as exc:
            raise ApiError(400, "请求长度无效") from exc
        if allow_empty and length == 0:
            return {}
        if self.headers.get_content_type() != "application/json":
            raise ApiError(415, "需要 application/json")
        if not 0 < length <= 2_000_000:
            raise ApiError(413, "请求内容超出限制")
        data = json.loads(self.rfile.read(length))
        if not isinstance(data, dict):
            raise ConfigError("请求体必须为 JSON 对象")
        return data

    def handle_request(self):
        try:
            port = self.server.server_port
            hosts = {f"localhost:{port}", f"127.0.0.1:{port}"}
            if self.headers.get("Host", "").lower() not in hosts:
                raise ApiError(403, "控制台仅接受本机连接")
            if self.headers.get("Origin") not in {None, *("http://" + host for host in hosts)}:
                raise ApiError(403, "请求来源与控制台不同")
            if self.headers.get("Sec-Fetch-Site") == "cross-site":
                raise ApiError(403, "控制台不接受跨站请求")
            parts = urlsplit(self.path)
            if parts.netloc or parts.scheme:
                raise ApiError(400, "请求路径无效")
            path = parts.path
            body = None
            if self.command in {"DELETE", "POST", "PUT"}:
                optional = self.command == "DELETE" or bool(
                    re.fullmatch(r"/api/search/adhoc/[^/]+/(to-inbox|save-topic)", path))
                body = self.input(allow_empty=optional)
            app = self.server.app
            with app.workspace_lock:
                if self.server.restarting and body is not None:
                    raise ApiError(503, "控制台正在重启，请稍后重试")
                if ((self.command == "POST" and path in {"/api/workspaces", "/api/workspaces/switch", "/api/github/account"})
                        or (self.command == "DELETE" and path.startswith("/api/workspaces/"))):
                    self._app = app
                    self.dispatch(path, parts.query, body)
                    return
                self._app = app.snapshot()
            self.dispatch(path, parts.query, body)
        except ApiError as exc:
            self.send_json({"error": str(exc)}, exc.status)
        except (ConfigError, ValueError) as exc:
            self.send_json({"error": str(exc)}, 400)
        except GitError as exc:
            self.send_json({"error": str(exc)}, 409)
        except (BrokenPipeError, ConnectionResetError):
            return
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            LOG.warning("request failed: %s", exc)
            self.send_json({"error": str(exc)[:600]}, 500)
        except Exception:
            LOG.exception("unexpected request error")
            self.send_json({"error": "本机服务处理请求时失败，详情见日志"}, 500)

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = handle_request

    def dispatch(self, path, query, body):
        if self.command in {"GET", "HEAD"}:
            self.read_request(path, parse_qs(query))
        elif self.command == "DELETE":
            self.delete_request(path, body)
        else:
            self.write_request(path, body)

    def read_request(self, path, query):
        app = self.app
        endpoints = {
            "/api/overview": lambda: {**app.overview(), "restart_supported": self.server.restartable},
            "/api/health": lambda: {"instance": self.server.instance},
            "/api/papers": lambda: app.papers(query),
            "/api/jobs": lambda: {"jobs": app.jobs.list()}, "/api/config": app.editor.get,
            "/api/watchlist": app.watchlist, "/api/zotero/tree": app.zotero_tree,
            "/api/github/ci": app.github_status, "/api/github/proxy": app.github_proxy,
            "/api/update": lambda: app.update_check(query),
            "/api/changelog": app.changelog,
            "/api/secrets": lambda: app.secrets_status(
                include_github=(query.get("cloud", ["1"])[0] != "0"),
                force_github=(query.get("refresh", ["0"])[0] == "1"),
            ),
            "/api/config/preset": lambda: {
                "config": ConfigEditor.public(ConfigEditor.yaml().load(WEB.parents[1] / "config.example.yaml")),
                "cases": read_state(WEB.parents[1] / "scripts/eval.example.json")["cases"],
            },
            "/api/eval-cases": app.eval_cases,
            "/api/workspaces": app.workspace_list, "/api/github/accounts": app.github_accounts,
            "/api/search/adhoc": lambda: {"searches": app.adhoc.list()},
            "/api/interests/profile": app.interests_profile, "/api/preferences": app.preferences,
            "/api/autostart": app.autostart_status,
            "/api/downloads/stats": app.download_stats,
            "/api/downloads/providers": lambda: {"providers": provider_statuses(app.config())},
            "/api/maintenance/stats": app.maintenance_stats,
        }
        if path in endpoints:
            self.send_json(endpoints[path]())
            return
        if path == "/api/runs":
            with app.store() as store:
                self.send_json({"runs": store.runs()})
            return
        if path.startswith("/api/jobs/"):
            job = app.jobs.get(path.removeprefix("/api/jobs/"))
            if job is None:
                raise ApiError(404, "没有找到该任务")
            self.send_json(job)
            return
        if match := re.fullmatch(r"/api/search/adhoc/([^/]+)", path):
            self.send_json(app.adhoc_record(unquote(match[1])))
            return
        if path.startswith("/api/papers/") and path.endswith("/pdf"):
            key = unquote(path.removeprefix("/api/papers/").removesuffix("/pdf"))
            with app.store() as store:
                pdf = app.fetcher(store).path_for(key)
            if pdf is None:
                raise ApiError(404, "论文 PDF 尚未下载")
            self.send_pdf(pdf)
            return
        if path == "/daily.template.yml":
            template = WEB.parents[1] / "deploy" / "daily.template.yml"
            self.send_data(template.read_bytes(), "text/plain; charset=utf-8", headers={"Cache-Control": "no-store"})
            return
        if path == "/favicon.ico":
            self.send_data(b"", "image/x-icon", status=204)
            return
        name = path.lstrip("/") or "index.html"
        if name not in STATIC:
            raise ApiError(404, "页面不存在")
        kinds = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".png": "image/png",
        }
        headers = {"Cache-Control": "public, max-age=86400"} if name.endswith(".png") else {"Cache-Control": "no-store"}
        self.send_data((WEB / name).read_bytes(), kinds[Path(name).suffix], headers=headers)

    def write_request(self, path, body):
        app = self.app
        if self.command == "PUT":
            if path == "/api/config":
                self.send_json(app.save_config(body))
                return
            if path == "/api/secrets":
                self.send_json(app.save_secrets(body))
                return
            if path == "/api/eval-cases":
                self.send_json(app.eval_cases(body))
                return
            if path == "/api/preferences":
                self.send_json(app.preferences(body))
                return
            raise ApiError(404, "操作不存在")
        if path == "/api/restart":
            self.restart_console()
            return
        handlers = {
            "/api/feedback": lambda: app.feedback(body), "/api/read": lambda: app.mark_read(body),
            "/api/config/validate": lambda: app.editor.save(body.get("config"), body.get("revision"), validate_only=True),
            "/api/zotero/sync": lambda: app.sync_zotero(body), "/api/fetch": lambda: app.fetch(body),
            "/api/watchlist/refresh": lambda: app.refresh_watchlist(body), "/api/run": lambda: app.run(body),
            "/api/eval": app.eval, "/api/git/pull": lambda: app.git_job(body),
            "/api/git/sync": lambda: app.git_job(body, push=True),
            "/api/github/ci": lambda: app.github_job(body),
            "/api/github/proxy": lambda: app.github_proxy(body),
            "/api/update": lambda: app.update_apply(body),
            "/api/update/dependencies": lambda: app.retry_update_dependencies(body),
            "/api/secrets/probe": lambda: {"message": probe(str(body.get("source")), app.secrets.effective_values())},
            "/api/secrets/test-feishu": lambda: app.test_feishu(body),
            "/api/secrets/sync-github": lambda: app.sync_secrets_github(body),
            "/api/schedule": lambda: app.set_schedule(body.get("enabled")),
            "/api/autostart": lambda: app.set_autostart(body.get("enabled")),
            "/api/autostart/dismiss": app.dismiss_autostart_prompt,
            "/api/sync-mode": lambda: app.set_sync_mode(body.get("auto_pull")),
            "/api/schedule/tick": app.schedule_tick,
            "/api/workspaces": lambda: app.add_workspace(body),
            "/api/workspaces/switch": lambda: app.switch_workspace(body.get("id")),
            "/api/github/account": lambda: app.bind_github_account(body),
            "/api/papers/state": lambda: app.update_paper_state(body),
            "/api/maintenance/clean": lambda: app.clean(body),
            "/api/search/adhoc": lambda: app.adhoc_search(body),
        }
        if path in handlers:
            self.send_json(handlers[path]())
            return
        if match := re.fullmatch(r"/api/search/adhoc/([^/]+)/(to-inbox|save-topic)", path):
            action = app.adhoc_to_inbox if match[2] == "to-inbox" else app.adhoc_save_topic
            self.send_json(action(unquote(match[1]), body))
            return
        if path == "/api/watchlist":
            with app.track_config_edit():
                app.editor.watchlist(body)
            self.send_json(app.watchlist())
            return
        if path == "/api/export":
            keys = _array(body.get("keys", []), "论文 key", maximum=2000)
            if not keys:
                raise ConfigError("请选择要导出的论文")
            fmt = body.get("format")
            with app.store() as store:
                content = bib_export.export(app.paper_rows(store, keys), fmt)
            filename = f"paper-radar.{bib_export.EXTENSIONS[fmt]}"
            self.send_data(content.encode("utf-8"), "text/plain; charset=utf-8",
                           headers={"Content-Disposition": f'attachment; filename="{filename}"'})
            return
        if path == "/api/downloads/open" or (path.startswith("/api/papers/") and path.endswith("/open")):
            with app.store() as store:
                fetcher = app.fetcher(store)
                if path == "/api/downloads/open":
                    self.send_json(app.open_path(fetcher.output))
                else:
                    key = unquote(path.removeprefix("/api/papers/").removesuffix("/open"))
                    pdf = fetcher.path_for(key)
                    if pdf is None:
                        raise ApiError(404, "论文 PDF 尚未下载")
                    self.send_json(app.open_path(pdf, reveal=True))
            return
        raise ApiError(404, "操作不存在")

    def restart_console(self):
        server = self.server
        app = server.app
        if not server.restartable:
            raise ApiError(409, "请重新运行控制台启动命令以启用页面重启")
        with app.workspace_lock:
            if server.restarting:
                raise ApiError(503, "控制台正在重启，请稍后重试")
            if app.has_active_jobs():
                raise ApiError(409, "还有后台任务在运行，请等任务完成后重启")
            server.restarting = True
            app.stop.set()
        try:
            self.send_json({"instance": server.instance}, 202)
        finally:
            server.shutdown()

    def delete_request(self, path, body):
        if match := re.fullmatch(r"/api/papers/([^/]+)", path):
            self.send_json(self.app.delete_paper(unquote(match[1]), body))
            return
        if match := re.fullmatch(r"/api/(workspaces|feedback|downloads|search/adhoc)/([^/]+)", path):
            app = self.app
            handlers = {"workspaces": app.remove_workspace, "feedback": app.clear_feedback,
                        "downloads": app.delete_download, "search/adhoc": app.delete_adhoc}
            self.send_json(handlers[match[1]](unquote(match[2])))
            return
        raise ApiError(404, "操作不存在")


def preferred_port():
    raw = os.environ.get("PAPER_RADAR_PORT", "").strip()
    return int(raw) if raw.isdigit() else PORT


def create_server(config_path, port=None, *, restartable=False, exact_port=False):
    port = preferred_port() if port is None else port
    last_error = None
    for candidate in range(port, port + (1 if exact_port else 1000)):
        try:
            server = ThreadingHTTPServer((HOST, candidate), Handler)
        except OSError as exc:
            last_error = exc
            continue
        if candidate != port:
            LOG.warning("端口 %s 不可用（%s），已改用 %s", port, last_error, candidate)
        try:
            server.app = Console(config_path)
        except Exception:
            server.server_close()
            raise
        server.restartable = restartable
        server.restarting = False
        server.instance = uuid4().hex
        return server
    where = f"{HOST}:{port}" if exact_port else f"{HOST} 从 {port} 起的 1000 个端口"
    raise OSError(f"无法绑定 {where}：{last_error}")


def serve(config_path, port=None, *, restartable=False, exact_port=False):
    server = create_server(config_path, port, restartable=restartable, exact_port=exact_port)
    app = server.app
    background = Thread(target=app.background, daemon=True)
    try:
        with server:
            # Finish requests already accepted before closing their job queues.
            server.daemon_threads = False
            background.start()
            LOG.info("本机控制台 http://%s:%s", HOST, server.server_port)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                server.restarting = False
            finally:
                app.stop.set()
    finally:
        if background.ident is not None:
            background.join()
        app.close(cancel_pending=not server.restarting)
    if server.restarting:
        LOG.info("正在重启本机控制台")
        return {"config_path": str(app.config_path), "port": server.server_port}
