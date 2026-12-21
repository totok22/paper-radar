"""Synchronize selected radar state without changing the user's Git index."""
from __future__ import annotations

import argparse
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from .store import read_legacy
from .state import (
    PAPER_DELETIONS, PAPER_HISTORY, STATE_FILES, atomic_write, file_lock, format_state, merge_state, parse_state,
)
from .util import no_window_kwargs

HISTORY = tuple(f"data/{name}" for name in STATE_FILES)
LOCAL_SETTINGS = ("config.yaml", ".github/workflows/daily.yml", "data/zotero_manifest.json")
CI_STATE = (*HISTORY,)
WORKFLOW = ".github/workflows/daily.yml"


class GitError(RuntimeError):
    pass


def sanitize_remote_url(raw: str) -> str:
    """Strip embedded credentials from a remote URL while keeping host and path."""
    text = (raw or "").strip()
    if not text:
        return ""
    if "://" in text:
        parts = urlsplit(text)
        host = parts.hostname or ""
        if parts.port:
            host = f"{host}:{parts.port}"
        return urlunsplit((parts.scheme, host, parts.path, "", ""))
    return text


def proxy_setting(mode: str, address: str = "") -> dict:
    if mode not in ("inherit", "direct", "manual"):
        raise ValueError("请选择 GitHub 代理模式")
    if mode != "manual":
        return {"mode": mode, "address": ""}
    if not isinstance(address, str):
        raise ValueError("代理地址须为 HTTP 或 HTTPS URL")
    address = address.strip()
    if address.isascii() and address.isdigit():
        address = f"http://127.0.0.1:{address}"
    try:
        url = urlsplit(address)
        if (url.scheme not in {"http", "https"} or not url.hostname or not url.port
                or url.username is not None or url.path not in {"", "/"} or url.query or url.fragment
                or any(c.isspace() for c in address)):
            raise ValueError()
    except ValueError as exc:
        raise ValueError("请输入 HTTP(S) 代理地址或本机代理端口，例如 7890") from exc
    return {"mode": mode, "address": f"{url.scheme}://{url.netloc}"}


class GitState:
    def __init__(self, root: Path, lock_path: Path | None = None, *, proxy=None):
        self.root = root
        self.lock_path = lock_path or self.root / ".cache/state.lock"
        self.proxy = proxy or proxy_setting("inherit")

    def network_env(self, env=None):
        result = dict(os.environ if env is None else env)
        if self.proxy["mode"] != "inherit":
            for key in ("http_proxy", "https_proxy", "all_proxy", "no_proxy"):
                result.pop(key, None)
                result.pop(key.upper(), None)
            if self.proxy["mode"] == "manual":
                for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
                    result[key] = self.proxy["address"]
        return result

    def command(self, *args, input=None, env=None, check=True, timeout=120):
        if not (self.root / ".git").exists():
            raise GitError("当前配置目录没有 Git 工作区")
        prefix = ["git"]
        if args[0] in {"fetch", "push", "ls-remote"}:
            env = self.network_env(env)
            if self.proxy["mode"] != "inherit":
                address = self.proxy["address"]
                prefix += ["-c", "http.proxy=" + address, "-c", "http.https://github.com/.proxy=" + address]
        proc = subprocess.run([*prefix, *args], cwd=self.root, input=input, env=env, errors="replace",
                              text=True, encoding="utf-8", capture_output=True, timeout=timeout,
                              **no_window_kwargs())
        if check and proc.returncode:
            raise GitError(proc.stderr.strip() or proc.stdout.strip() or f"git {args[0]} 失败")
        return proc

    def output(self, *args, **kwargs):
        return self.command(*args, **kwargs).stdout.strip()

    def status(self) -> dict:
        branch = self.output("branch", "--show-current", check=False)
        remote, peer = self.upstream() if branch else ("", "")
        counts = self.output("rev-list", "--left-right", "--count", f"HEAD...{remote}/{peer}", check=False).split()
        remote_name = remote or "origin"
        remote_url = sanitize_remote_url(self.output("remote", "get-url", remote_name, check=False))
        return {"branch": branch, "dirty": bool(self.output("status", "--porcelain", check=False)),
                "sync_branch": f"{remote}/{peer}" if peer else None,
                "remote_url": remote_url or None,
                "ahead": int(counts[0]) if counts else None, "behind": int(counts[1]) if counts else None}

    def upstream(self, branch=None):
        if branch:
            return "origin", branch
        local = self.output("branch", "--show-current")
        if not local:
            raise GitError("请切换到有分支名的工作区")
        remote = self.output("config", f"branch.{local}.remote", check=False) or "origin"
        ref = self.output("config", f"branch.{local}.merge", check=False)
        if ref:
            return remote, ref.removeprefix("refs/heads/")
        if self.output("show-ref", "--verify", f"refs/remotes/{remote}/{local}", check=False):
            return remote, local
        default = self.output("symbolic-ref", f"refs/remotes/{remote}/HEAD", check=False)
        return remote, default.removeprefix(f"refs/remotes/{remote}/") or local

    def fetch(self, remote, branch):
        self.command("fetch", "--no-tags", remote, branch)
        return self.output("rev-parse", "FETCH_HEAD")

    def revision_file(self, revision, name):
        result = self.command("show", f"{revision}:{name}", check=False)
        return result.stdout if result.returncode == 0 else None

    def working_file(self, name):
        path = self.root / name
        return path.read_text(encoding="utf-8") if path.is_file() else None

    def merge_file(self, name, local, peer, base, *, deletions=None):
        if name in HISTORY:
            basename = Path(name).name
            return format_state(basename, merge_state(basename, parse_state(basename, peer or ""),
                                                     parse_state(basename, local or ""), deletions=deletions))
        if local is None or local == base or local == peer:
            return peer
        if peer == base or peer is None:
            return local
        if base is None:
            raise GitError(f"{name} 在两端各自创建，请先合并内容")
        with tempfile.TemporaryDirectory() as work:
            files = [Path(work) / n for n in ("local", "base", "remote")]
            for path, content in zip(files, (local, base, peer)):
                path.write_text(content, encoding="utf-8")
            result = self.command("merge-file", "-p", *(str(p) for p in files), check=False)
            if result.returncode:
                raise GitError(f"{name} 有内容冲突，请先合并两端修改")
            return result.stdout

    def import_history(self, revision, *, data_dir=None):
        data_dir = data_dir or self.root / "data"
        with file_lock(self.lock_path):
            return self._import_history(revision, data_dir)

    def _import_history(self, revision, data_dir):
        changes = {}
        legacy = {}
        blob = self.output("rev-parse", "--verify", f"{revision}:data/state.sqlite", check=False)
        marker = self.lock_path.parent / "remote-legacy-blob"
        if blob and (not marker.exists() or marker.read_text(encoding="utf-8").strip() != blob
                     or not (data_dir / "pushed.jsonl").exists()):
            with tempfile.TemporaryDirectory() as temp:
                snapshot = Path(temp) / "state.sqlite"
                with snapshot.open("wb") as stream:
                    subprocess.run(["git", "cat-file", "blob", blob], cwd=self.root, stdout=stream,
                                   check=True, timeout=60, **no_window_kwargs())
                legacy = read_legacy(snapshot)
        deletions = {}
        for name in HISTORY:
            basename = Path(name).name
            path = data_dir / basename
            current = path.read_text(encoding="utf-8") if path.is_file() else None
            incoming = self.revision_file(revision, name)
            if basename in legacy:
                remote = merge_state(basename, legacy[basename], parse_state(basename, incoming or ""))
                incoming = format_state(basename, remote)
            if incoming is not None or (current is not None and deletions and basename in PAPER_HISTORY):
                merged = self.merge_file(name, current, incoming, None, deletions=deletions)
                if basename == PAPER_DELETIONS:
                    deletions = parse_state(basename, merged)
                if merged != current:
                    changes[path] = merged
        for path, content in changes.items():
            atomic_write(path, content)
        if legacy:
            atomic_write(marker, blob + "\n")
        return {"revision": revision, "updated": [p.name for p in changes], "legacy": bool(legacy)}

    def pull(self, *, code=False, data_dir=None):
        with file_lock(self.lock_path):
            remote, branch = self.upstream()
            peer = self.fetch(remote, branch)
            code_revisions = {}
            if code:
                previous = self.output("rev-parse", "HEAD")
                self.command("merge", "--ff-only", peer)
                code_revisions = {"previous_revision": previous, "code_revision": self.output("rev-parse", "HEAD")}
            result = self._import_history(peer, data_dir or self.root / "data")
            return {**result, "code": code, **code_revisions}

    def _publish(self, peer, remote, branch, message, changes):
        with tempfile.TemporaryDirectory() as work:
            env = os.environ | {"GIT_INDEX_FILE": str(Path(work) / "index")}
            self.command("read-tree", peer, env=env)
            for name, content in changes.items():
                blob = self.output("hash-object", "-w", "--stdin", input=content, env=env)
                self.command("update-index", "--add", "--cacheinfo", f"100644,{blob},{name}", env=env)
            tree = self.output("write-tree", env=env)
            if tree == self.output("rev-parse", f"{peer}^{{tree}}"):
                return peer, None
            target = self.output("commit-tree", tree, "-p", peer, input=message + "\n", env=env)
            result = self.command("push", remote, f"{target}:refs/heads/{branch}", check=False)
            return target, result

    def publish_schedule(self, remote, branch, cron, previous):
        from ruamel.yaml import YAML
        from io import StringIO

        with file_lock(self.lock_path):
            peer = self.fetch(remote, branch)
            yaml = YAML()
            changes = {}
            for name in (WORKFLOW, "config.yaml"):
                raw = self.revision_file(peer, name)
                if raw is None:
                    raise GitError(f"云端分支缺少 {name}")
                obj = yaml.load(raw)
                if name == WORKFLOW:
                    schedule = (obj.get("on") or {}).get("schedule")
                    if not isinstance(schedule, list) or len(schedule) != 1 or "cron" not in schedule[0]:
                        raise GitError("云端工作流需要恰好一条 cron，多个周期请在 GitHub 编辑")
                    target = schedule[0]
                    if target["cron"] not in {previous, cron}:
                        raise GitError("云端周期已更新，刷新状态后再保存")
                else:
                    target = obj.setdefault("schedule", {})
                if target.get("cron") != cron:
                    target["cron"] = cron
                    stream = StringIO()
                    yaml.dump(obj, stream)
                    changes[name] = stream.getvalue()
            target, result = self._publish(peer, remote, branch, "radar: update CI schedule", changes)
            if result is not None and result.returncode:
                raise GitError(result.stderr.strip() or "云端周期发布失败，请刷新后重试")
            return {"revision": target, "branch": branch, "cron": cron, "updated": list(changes)}

    def push(self, message, *, paths=(*HISTORY, *LOCAL_SETTINGS), branch=None, attempts=3, data_dir=None):
        data_dir = data_dir or self.root / "data"
        with file_lock(self.lock_path):
            remote, branch = self.upstream(branch)
            head = self.output("rev-parse", "HEAD")
            deletion_path = f"data/{PAPER_DELETIONS}"
            paper_paths = tuple(f"data/{name}" for name in PAPER_HISTORY)
            if deletion_path in paths:
                paths = dict.fromkeys([*paths, *paper_paths])
            snapshots = {}
            for name in paths:
                if name in HISTORY:
                    file = data_dir / Path(name).name
                    snapshots[name] = file.read_text(encoding="utf-8") if file.is_file() else None
                else:
                    snapshots[name] = self.working_file(name)
            local_deletions = snapshots.get(deletion_path) or ""
            for attempt in range(attempts):
                peer = self.fetch(remote, branch)
                base = self.output("merge-base", head, peer, check=False)
                changes = {}
                skipped = []
                remote_deletions = self.revision_file(peer, deletion_path) or ""
                deletions = parse_state(PAPER_DELETIONS, self.merge_file(
                    deletion_path, local_deletions, remote_deletions, None))
                for name, local in snapshots.items():
                    incoming = self.revision_file(peer, name)
                    script = ".github/scripts/commit-state.sh"
                    if name == WORKFLOW and local and script in local and not self.revision_file(peer, script):
                        skipped.append(name)
                        continue
                    clean_history = bool(deletions and name in paper_paths and incoming is not None)
                    if (local is None or local == incoming) and not clean_history:
                        continue
                    prior = self.revision_file(base, name) if base else None
                    merged = self.merge_file(name, local, incoming, prior, deletions=deletions)
                    if merged is not None and merged != incoming:
                        changes[name] = merged
                target, result = self._publish(peer, remote, branch, message, changes)
                if result is not None and result.returncode:
                    if attempt + 1 == attempts:
                        raise GitError(result.stderr.strip() or "Git 推送失败")
                    continue
                self._import_history(target, data_dir)
                return {"revision": target, "updated": list(changes), "skipped": skipped}
        raise GitError("Git 推送失败")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("message")
    parser.add_argument("paths", nargs="+")
    args = parser.parse_args()
    paths = []
    for name in args.paths:
        if name.rstrip("/") == "reports":
            paths.extend(str(p) for p in sorted(Path("reports").glob("*")) if p.suffix in {".md", ".html"})
        elif name in CI_STATE:
            paths.append(name)
        else:
            parser.error(f"CI 不可发布 {name}")
    radar = GitState(Path.cwd())
    result = radar.push(args.message, paths=paths, branch=os.environ.get("GITHUB_REF_NAME"),
                        attempts=int(os.environ.get("PUSH_ATTEMPTS", 5)))
    print(result)


if __name__ == "__main__":
    main()
