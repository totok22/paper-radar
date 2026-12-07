"""Paper Radar console served only on the loopback interface."""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from urllib.parse import parse_qs, quote, unquote, urlsplit
from zoneinfo import ZoneInfo

from croniter import croniter

from paper_radar.config import load_config
from paper_radar.git_state import GitError, GitState, proxy_setting
from paper_radar.institution import access_buttons
from paper_radar.sources.citations import refresh, watch_entries
from paper_radar.state import atomic_write, file_lock, format_state, read_state
from paper_radar.store import DEFAULT_STATE_DB, Store, now
from paper_radar.validate import ConfigError, validate_domain_schedule

from . import bib_export, zotero_sync
from .config_edit import ConfigEditor
from .eval_runner import evaluate
from .fetch_pdf import Fetcher, from_history, resolve_target
from .jobs import ACTIVE, Jobs
from .github_ci import GitHubCI
from .secrets_store import SPEC_BY_KEY, SecretsStore, environment_readiness

HOST, PORT = "127.0.0.1", 8765
WEB = Path(__file__).resolve().parent / "web"
STATIC = {
    "index.html", "styles.css", "app.js", "api.js",
    "pages_papers.js", "pages_workspace.js", "pages_admin.js",
    "feishu-guide-1.png", "feishu-guide-2.png",
}
LOG = logging.getLogger("paper_radar.console")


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
        self.config_path = Path(config_path).resolve()
        self.root = self.config_path.parent
        with self.store() as store:
            self.cache = store.cache_dir.resolve()
            self.data = store.data_dir.resolve()
            self.state_lock = store.lock_path.resolve()
        self.settings = self.cache / "console.json"
        self.local_lock = self.cache / "console.lock"
        self.editor = ConfigEditor(self.config_path, self.state_lock)
        self.secrets = SecretsStore(self.root)
        self._gh_cache = {"at": 0.0, "data": None}
        self.jobs = Jobs(self.cache / "jobs.json")
        self.stop = Event()

    @property
    def git(self):
        return GitState(self.root, self.state_lock, proxy=self.options().get("github_proxy"))

    def github_proxy(self, body=None):
        if body is not None:
            value = proxy_setting(body.get("mode"), body.get("address", ""))
            self.option("github_proxy", value)
        return self.git.proxy

    def github_status(self):
        return GitHubCI(self.git).status()

    def github_job(self, body):
        action = body.get("action")
        if action not in ("pause", "resume", "dispatch", "schedule"):
            raise ConfigError("未知的云端操作")
        if action == "schedule":
            cron = body.get("cron")
            if not isinstance(cron, str):
                raise ConfigError("请输入云端推送周期")
            cron = " ".join(cron.split())
            validate_domain_schedule({"schedule": {"cron": cron}})

        def work(log):
            git = self.git
            ci = GitHubCI(git)
            log(f"云端工作流 {ci.repo}/daily.yml")
            if action == "dispatch":
                return ci.dispatch()
            if action in {"pause", "resume"}:
                return ci.change_state(action == "resume")
            status = ci.status()
            if status["cron"] != [body.get("previous")]:
                raise GitError("云端周期已变化，请刷新后再保存")
            return git.publish_schedule(ci.remote, status["branch"], cron, body["previous"])

        return self.jobs.submit("github_ci", work, token=action)

    def secrets_status(self, *, include_github=True, force_github=False):
        data = self.secrets.status()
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
                full_ready = environment_readiness(self.root, self.secrets, self.git, check_gh_auth=True)
                readiness["gh_authed"] = full_ready["gh_authed"]
                gh_list = None
                gh_err = None
                gh_repo = None
                if readiness["gh_authed"]:
                    try:
                        ci = GitHubCI(self.git)
                        gh_list = ci.list_secrets()
                        gh_repo = ci.repo
                    except (GitError, OSError, subprocess.SubprocessError) as exc:
                        gh_err = str(exc)
                self._gh_cache = {
                    "at": now_mono,
                    "data": {
                        "gh_authed": readiness["gh_authed"],
                        "github_secrets": gh_list,
                        "github_secrets_error": gh_err,
                        "github_repository": gh_repo,
                    },
                }
                data["github_secrets"] = gh_list
                data["github_secrets_error"] = gh_err
                if gh_repo:
                    data["github_repository"] = gh_repo
                data["github_checked"] = True
        elif include_github:
            data["github_checked"] = True
        return data

    def save_secrets(self, body):
        values = body.get("values") if isinstance(body.get("values"), dict) else {}
        clear = body.get("clear") if isinstance(body.get("clear"), list) else []
        self.secrets.save(values, clear)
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
        effective = self.secrets.effective_values()
        pairs = {k: effective[k] for k in keys if effective.get(k)}
        if not pairs:
            raise ConfigError("本机还没有已保存的密钥可同步，请先填写并保存")

        def work(log):
            ci = GitHubCI(self.git)
            log(f"正在向 {ci.repo} 同步 {len(pairs)} 项 GitHub Actions Secrets")
            result = ci.set_secrets(pairs)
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
        if not isinstance(cases, list) or len(cases) > 100:
            raise ConfigError("cases 须为列表，最多 100 条")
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
        return load_config(self.config_path, check=False)

    def options(self):
        return read_state(self.settings)

    def option(self, key, value):
        with file_lock(self.local_lock):
            settings = self.options()
            settings[key] = value
            atomic_write(self.settings, format_state(self.settings.name, settings))

    def fetcher(self, store):
        cfg = self.config()
        output = (cfg.get("local_downloads") or {}).get("dir")
        output = self.root / Path(output).expanduser() if output else None
        return Fetcher(cfg, store, output)

    def overview(self):
        with self.store() as store:
            runs = store.runs()
        try:
            status = self.git.status()
        except (OSError, subprocess.SubprocessError, GitError):
            status = {}
        opts = self.options()
        return {**status, "last_run": runs[0] if runs else None,
                "manifest_at": read_state(self.data / "zotero_manifest.json").get("generated_at"),
                "active_jobs": sum(row["status"] in ACTIVE for row in self.jobs.list()),
                "local_schedule": bool(opts.get("local_schedule")),
                "auto_pull": bool(opts.get("auto_pull", True)),
                "pull_at": opts.get("pull_at")}

    def papers(self, query):
        with self.store() as store:
            fetcher = self.fetcher(store)
            downloads = fetcher.indexed()
            read = read_state(self.cache / "read.json")
            feedback = {r["key"]: r["label"] for r in store.feedback_rows()}
            versions = store.versions()
            cfg = self.config()
            dirs = {topic["id"]: topic["direction"] for topic in cfg.get("topics") or []}
            result = []
            for row in store.recent_pushed(None):
                key = row["key"]
                payload = dict(row.get("payload") or {})
                payload.setdefault("access_buttons", (payload.get("signals") or {}).get("access") or [])
                if not payload["access_buttons"] and not payload.get("pdf_url") and row.get("doi"):
                    target = payload.get("publisher_url") or row.get("link") or "https://doi.org/" + row["doi"]
                    payload["access_buttons"] = [{"label": text, "url": url} for text, url in
                                                 access_buttons(target, cfg.get("institution") or {})]
                pushed_date = datetime.fromisoformat(row["pushed_at"]).astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
                item = {**row, "pushed_date": pushed_date, "direction": row.get("direction") or dirs.get(row["topic"], ""),
                        "payload": payload, "downloaded": bool(key in downloads and fetcher.path_for(key)),
                        "feedback": feedback.get(key, 0), "read": bool(read.get(key)),
                        "version": versions.get(row.get("arxiv_id"))}
                text = " ".join(str(item.get(k) or "") for k in ("key", "title", "abstract", "authors", "doi", "venue"))
                if any(query.get(k) and query[k][0] != item.get(k) for k in ("direction", "topic")):
                    continue
                if query.get("date") and query["date"][0] != pushed_date:
                    continue
                if query.get("q") and query["q"][0].casefold() not in text.casefold():
                    continue
                result.append(item)
        return {"papers": result}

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
        with self.store() as store:
            row = self.paper_rows(store, [key])[0]
            store.add_feedback(key, label, row.get("topic", ""), row["title"], row.get("s2_ref"))
        return {"key": key, "label": label}

    def mark_read(self, body):
        key, read = body.get("key"), body.get("read")
        if not isinstance(key, str) or not isinstance(read, bool):
            raise ConfigError("阅读状态无效")
        with self.store() as store:
            self.paper_rows(store, [key])
        path = self.cache / "read.json"
        with file_lock(self.local_lock):
            marks = read_state(path)
            if read:
                marks[key] = True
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

        def work(log):
            log("核对预印本、正式版和引用来源")
            cfg = self.config()
            # A manual refresh covers recent months, independently of daily recall dates.
            cfg["lookback_days"] = int((cfg.get("watchlist") or {}).get("manual_days", 180))
            with self.store() as store:
                papers, versions = refresh(cfg, store, key=key)
                return {"citations": len(papers), "versions": versions}

        return self.jobs.submit("watchlist_refresh", work, token=key or "all")

    def zotero_tree(self):
        cfg = self.config().get("zotero") or {}
        collections, items = zotero_sync.read_library(cfg)
        return {"collections": zotero_sync.collection_tree(collections, items),
                "options": self.options().get("zotero", {}),
                "manifest_at": read_state(self.data / "zotero_manifest.json").get("generated_at")}

    def sync_zotero(self, body):
        options = self.options().get("zotero", {}) | {k: body[k] for k in
                   ("exclude", "collection_topics", "auto_sync_minutes") if k in body}
        exclude = _array(options.get("exclude", []), "排除规则", maximum=2000)
        mapping = options.get("collection_topics") or {}
        minutes = options.get("auto_sync_minutes", 0)
        topics = {topic["id"] for topic in self.config().get("topics") or []}
        if not isinstance(mapping, dict) or any(not isinstance(v, str) or v not in topics for v in mapping.values()):
            raise ConfigError("Zotero 映射须指向现有子方向")
        if type(minutes) is not int or not 0 <= minutes <= 10080:
            raise ConfigError("自动刷新间隔须为 0–10080 分钟")
        options = {"exclude": exclude, "collection_topics": mapping, "auto_sync_minutes": minutes}
        if body:
            self.option("zotero", options)

        def work(log):
            log("读取本机 Zotero 并生成脱敏清单")
            cfg = self.config().get("zotero") or {}
            with file_lock(self.state_lock):
                manifest = zotero_sync.sync(cfg, self.data / "zotero_manifest.json", options)
            self.option("zotero_checked_at", now())
            return {"records": len(manifest["records"]), "topics": len(manifest["seeds"]),
                    "manifest_at": manifest["generated_at"]}

        return self.jobs.submit("zotero_sync", work, token=json.dumps(options, sort_keys=True))

    def fetch(self, body):
        keys = _array(body.get("keys", []), "论文 key", maximum=50)
        targets = _array(body.get("targets", []), "下载目标", maximum=50)
        if not keys and not targets:
            raise ConfigError("请输入 DOI、arXiv ID 或题名")
        jobs = []
        for identifier in dict.fromkeys([*keys, *targets]):
            def work(log, identifier=identifier):
                cfg = self.config()
                with self.store() as store:
                    rows = store.find_pushed(identifier)
                    known = next((r for r in rows if r["key"] == identifier), None)
                    fetcher = self.fetcher(store)
                    if known:
                        paper = from_history(known)
                    elif indexed := fetcher.indexed().get(identifier):
                        paper = from_history(indexed.get("paper") or indexed)
                    else:
                        paper = resolve_target(cfg, identifier)
                    result = fetcher.fetch(paper, key=known["key"] if known else None,
                                           target=identifier, log=log)
                    return {"items": [result]}

            jobs.append(self.jobs.submit("fetch", work, token=identifier))
        return {"jobs": jobs}

    def _pull(self, log, code=False):
        log("获取远端分支并合并纯文本状态")
        result = self.git.pull(code=code, data_dir=self.data)
        if result.get("legacy"):
            log("已合并 GitHub 旧版 SQLite 中的推送与运行记录")
        self.option("pull_at", now())
        return result

    def git_job(self, body, push=False):
        def work(log):
            if not push:
                return self._pull(log, code=body.get("code") is True)
            log("推送配置、反馈、脱敏清单和本地运行状态")
            result = self.git.push("radar: sync local console")
            if result["skipped"]:
                log("云端分支缺少新版归档脚本，原日报工作流保持不变")
            return result

        return self.jobs.submit("git_sync" if push else "git_pull", work, token=bool(body.get("code")))

    def run(self, body, *, slot=None):
        dry_run = body.get("dry_run", True)
        days = body.get("days")
        if not isinstance(dry_run, bool) or (days is not None and (type(days) is not int or not 1 <= days <= 365)):
            raise ConfigError("请选择运行模式，回溯天数须为 1–365 的整数")

        def work(log):
            if not dry_run:
                cfg = self.config()
                if not (cfg.get("feishu") or {}).get("webhook"):
                    raise ConfigError("本机未配置 FEISHU_WEBHOOK，可先预演")
                try:
                    self._pull(log)
                except (GitError, OSError, subprocess.SubprocessError):
                    log("远端状态暂不可读，使用本地历史")
                if slot is not None:
                    with self.store() as store:
                        seen = next((r for r in store.runs() if r.get("success", True) and
                                     not r.get("dry_run") and r.get("mode") == "ci" and
                                     datetime.fromisoformat(r["at"]) >= slot), None)
                    if seen:
                        self.option("run_slot", slot.isoformat())
                        return {"skipped": "云端已完成这个推送时段", "ci_run_at": seen["at"]}
            if slot is not None:
                self.option("run_slot", slot.isoformat())
            args = [sys.executable, "-u", "-m", "paper_radar", "-c", str(self.config_path), "run", "--mode", "local"]
            if dry_run:
                args.append("--dry-run")
            if days is not None:
                args += ["--days", str(days)]
            with subprocess.Popen(args, cwd=self.root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  text=True, env=self.secrets.merged_env() | {"PYTHONUNBUFFERED": "1"}) as process:
                for line in process.stdout:
                    log(line)
                if process.wait():
                    raise RuntimeError("雷达运行失败，请查看任务日志")
            with self.store() as store:
                last = next((r for r in store.runs() if r.get("mode") == "local"), None)
            return {"dry_run": dry_run, "run": last}

        return self.jobs.submit("run", work, token="pipeline")

    def eval(self):
        def work(log):
            log("运行领域、方向及中文去重回归")
            result = evaluate(self.config(), self.data / "eval_set.json")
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
        if enabled:
            cfg = self.config()
            if not (cfg.get("feishu") or {}).get("webhook"):
                raise ConfigError("启用备选推送前需配置 FEISHU_WEBHOOK")
            if not (cfg.get("schedule") or {}).get("cron"):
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
            return self.run({"dry_run": False}, slot=slot)
        return {"enabled": True}

    def background(self):
        next_pull = time.monotonic() + 5
        next_zotero = 0.0
        while not self.stop.wait(25):
            try:
                current = time.monotonic()
                options = self.options()
                if current >= next_pull:
                    next_pull = current + 1800
                    if options.get("auto_pull", True) and (self.root / ".git").exists():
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
        return self.server.app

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

    def input(self):
        if self.headers.get_content_type() != "application/json":
            raise ApiError(415, "需要 application/json")
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError as exc:
            raise ApiError(400, "请求长度无效") from exc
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
            if self.command in {"GET", "HEAD"}:
                self.read_request(path, parse_qs(parts.query))
            else:
                self.write_request(path, self.input())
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

    do_GET = do_HEAD = do_POST = do_PUT = handle_request

    def read_request(self, path, query):
        app = self.app
        endpoints = {
            "/api/overview": app.overview, "/api/papers": lambda: app.papers(query),
            "/api/jobs": lambda: {"jobs": app.jobs.list()}, "/api/config": app.editor.get,
            "/api/watchlist": app.watchlist, "/api/zotero/tree": app.zotero_tree,
            "/api/github/ci": app.github_status, "/api/github/proxy": app.github_proxy,
            "/api/secrets": lambda: app.secrets_status(
                include_github=(query.get("cloud", ["1"])[0] != "0"),
                force_github=(query.get("refresh", ["0"])[0] == "1"),
            ),
            "/api/eval-cases": app.eval_cases,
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
        if path.startswith("/api/papers/") and path.endswith("/pdf"):
            key = unquote(path.removeprefix("/api/papers/").removesuffix("/pdf"))
            with app.store() as store:
                pdf = app.fetcher(store).path_for(key)
            if pdf is None:
                raise ApiError(404, "论文 PDF 尚未下载")
            self.send_pdf(pdf)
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
                self.send_json(app.editor.save(body.get("config"), body.get("revision")))
                return
            if path == "/api/secrets":
                self.send_json(app.save_secrets(body))
                return
            if path == "/api/eval-cases":
                self.send_json(app.eval_cases(body))
                return
            raise ApiError(404, "操作不存在")
        handlers = {
            "/api/feedback": lambda: app.feedback(body), "/api/read": lambda: app.mark_read(body),
            "/api/config/validate": lambda: app.editor.save(body.get("config"), body.get("revision"), validate_only=True),
            "/api/zotero/sync": lambda: app.sync_zotero(body), "/api/fetch": lambda: app.fetch(body),
            "/api/watchlist/refresh": lambda: app.refresh_watchlist(body), "/api/run": lambda: app.run(body),
            "/api/eval": app.eval, "/api/git/pull": lambda: app.git_job(body),
            "/api/git/sync": lambda: app.git_job(body, push=True),
            "/api/github/ci": lambda: app.github_job(body),
            "/api/github/proxy": lambda: app.github_proxy(body),
            "/api/secrets/test-feishu": lambda: app.test_feishu(body),
            "/api/secrets/sync-github": lambda: app.sync_secrets_github(body),
            "/api/schedule": lambda: app.set_schedule(body.get("enabled")),
            "/api/sync-mode": lambda: app.set_sync_mode(body.get("auto_pull")),
            "/api/schedule/tick": app.schedule_tick,
        }
        if path in handlers:
            self.send_json(handlers[path]())
            return
        if path == "/api/watchlist":
            app.editor.watchlist(body)
            self.send_json(app.watchlist())
            return
        if path == "/api/export":
            keys = _array(body.get("keys", []), "论文 key", maximum=500)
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


def preferred_port():
    raw = os.environ.get("PAPER_RADAR_PORT", "").strip()
    return int(raw) if raw.isdigit() else PORT


def create_server(config_path, port=None):
    port = preferred_port() if port is None else port
    last_error = None
    for candidate in range(port, port + 1000):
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
        return server
    raise OSError(f"{HOST} 从 {port} 起的 1000 个端口均无法绑定：{last_error}")


def serve(config_path, port=None):
    with create_server(config_path, port) as server:
        background = Thread(target=server.app.background, daemon=True)
        background.start()
        LOG.info("本机控制台 http://%s:%s", HOST, server.server_port)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.app.stop.set()
            background.join()
            server.app.jobs.close()
