"""Read-only release checks and explicit tag-based updates for a source checkout.

Release tags must be strict SemVer with a numeric ``major.minor.patch`` core
(an optional ``v`` prefix is accepted). The ``stable`` channel only accepts
tags without a prerelease part. The opt-in ``beta`` channel accepts stable
tags and prereleases whose first identifier is ``beta`` (for example
``v0.3.0-beta.1``); other prerelease kinds such as ``alpha`` or ``rc`` are
skipped until they are documented as a supported channel.
"""
from __future__ import annotations

import dataclasses
import functools
import hashlib
import os
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from . import __version__
from .git_state import GitError, GitState, proxy_setting
from .state import file_lock

CHANNELS = ("stable", "beta")
SEMVER = re.compile(
    r"^[vV]?(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<pre>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
REVISION = re.compile(r"^[0-9a-fA-F]{7,40}$")
UPDATE_REF = "refs/paper-radar/update"


class UpdateError(GitError):
    """The selected release cannot be applied to the current checkout."""


@functools.total_ordering
@dataclasses.dataclass(frozen=True)
class Version:
    major: int
    minor: int
    patch: int
    pre: tuple[str, ...] = ()

    def __str__(self):
        text = f"{self.major}.{self.minor}.{self.patch}"
        return text + ("-" + ".".join(self.pre) if self.pre else "")

    def __lt__(self, other):
        if not isinstance(other, Version):
            return NotImplemented
        core, other_core = (self.major, self.minor, self.patch), (other.major, other.minor, other.patch)
        if core != other_core:
            return core < other_core
        return _pre_less(self.pre, other.pre)


def _pre_less(left, right):
    """SemVer prerelease precedence: numeric identifiers sort numerically."""
    if left == right:
        return False
    if not left:
        return False
    if not right:
        return True
    for a, b in zip(left, right):
        if a == b:
            continue
        a_num, b_num = a.isdigit(), b.isdigit()
        if a_num and b_num:
            return int(a) < int(b)
        if a_num != b_num:
            return a_num
        return a < b
    return len(left) < len(right)


def parse_version(text):
    if not isinstance(text, str):
        return None
    match = SEMVER.fullmatch(text.strip())
    if match is None:
        return None
    pre = tuple(match["pre"].split(".")) if match["pre"] else ()
    if any(part.isdigit() and len(part) > 1 and part.startswith("0") for part in pre):
        return None
    return Version(int(match["major"]), int(match["minor"]), int(match["patch"]), pre)


def channel_accepts(channel, version):
    if channel not in CHANNELS:
        raise ValueError("channel 须为 stable 或 beta")
    if not version.pre:
        return True
    return channel == "beta" and version.pre[0].lower() == "beta"


def application_root() -> Path:
    """The source checkout that contains the running ``paper_radar`` package."""
    return Path(__file__).resolve().parents[1]


_RUNNING = {}


def running_commit(root=None):
    """Short SHA of the code loaded by this process, cached at first use.

    The cache must not be refreshed after an on-disk update: until the console
    restarts, the running version is still the old one.
    """
    root = Path(root) if root is not None else application_root()
    key = str(root)
    if key not in _RUNNING:
        if not (root / ".git").exists():
            _RUNNING[key] = None
        else:
            try:
                _RUNNING[key] = source_git(root).output("rev-parse", "--short=7", "HEAD", check=False) or None
            except (GitError, OSError, subprocess.SubprocessError):
                _RUNNING[key] = None
    return _RUNNING[key]


def identity():
    return {"version": __version__, "commit": running_commit()}


def source_git(root=None, proxy=None):
    root = Path(root) if root is not None else application_root()
    git_dir = root / ".git"
    if git_dir.is_dir():
        lock = git_dir / "paper-radar-update.lock"
    else:
        digest = hashlib.sha1(str(root).encode("utf-8")).hexdigest()[:12]
        lock = Path(tempfile.gettempdir()) / f"paper-radar-update-{digest}.lock"
    return GitState(root, lock, proxy=proxy or proxy_setting("inherit"))


def _network_env():
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env.setdefault("GCM_INTERACTIVE", "Never")
    return env


def _remote(git):
    remotes = git.output("remote", check=False).split()
    if not remotes:
        raise UpdateError("Git 工作区没有配置远程仓库，无法检查更新")
    override = git.output("config", "paper-radar.updateRemote", check=False)
    if override and override in remotes:
        return override
    if "upstream" in remotes:
        return "upstream"
    branch = git.output("branch", "--show-current", check=False)
    configured = git.output("config", f"branch.{branch}.remote", check=False) if branch else ""
    if configured and configured in remotes:
        return configured
    return "origin" if "origin" in remotes else remotes[0]


def _sanitize_remote_url(raw: str) -> str:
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


def _tag_records(raw):
    entries = {}
    for line in raw.splitlines():
        sha, _, ref = line.partition("\t")
        if not ref.startswith("refs/tags/"):
            continue
        name = ref[len("refs/tags/"):]
        if name.endswith("^{}"):
            entries.setdefault(name[:-3], {})["commit"] = sha
        else:
            entries.setdefault(name, {})["tag"] = sha
    records = []
    for name, entry in entries.items():
        revision = entry.get("commit") or entry.get("tag")
        if not revision:
            continue
        records.append({"tag": name, "revision": revision, "version": parse_version(name)})
    return records


def check_update(channel="stable", *, root=None, proxy=None, timeout=20):
    """List release tags and return the newest one allowed by ``channel``."""
    if channel not in CHANNELS:
        raise ValueError("channel 须为 stable 或 beta")
    root = Path(root) if root is not None else application_root()
    result = {"channel": channel, "available": False, "latest": None,
              "current_version": __version__, "current_commit": None,
              "can_apply": False, "reason": None}
    if not (root / ".git").exists():
        result["reason"] = "当前安装不是 Git 源码检出，无法自动更新，请手动升级或重新克隆仓库"
        return result
    result["can_apply"] = True
    git = source_git(root, proxy)
    try:
        head = git.output("rev-parse", "HEAD")
        result["current_commit"] = running_commit(root)
        result["installed_commit"] = head
        remote = _remote(git)
        result["remote"] = remote
        result["remote_url"] = _sanitize_remote_url(git.output("remote", "get-url", remote, check=False))
        raw = git.output("ls-remote", "--tags", remote, timeout=timeout, env=_network_env())
    except (GitError, OSError, subprocess.SubprocessError) as exc:
        result["can_apply"] = False
        result["reason"] = f"暂时无法读取发布标签：{exc}"
        return result

    records = [row for row in _tag_records(raw) if row["version"] is not None]
    installed = [row["version"] for row in records if row["revision"].lower() == head.lower()]
    running = parse_version(__version__)
    current = max(installed + ([running] if running else []), default=None)
    records = [row for row in records if channel_accepts(channel, row["version"])]
    if current is not None:
        records = [row for row in records if current < row["version"]]
    latest = max(records, key=lambda row: row["version"]) if records else None
    if latest is not None:
        result["available"] = True
        result["latest"] = {"version": str(latest["version"]), "tag": latest["tag"],
                            "revision": latest["revision"].lower()}
    else:
        result["reason"] = "没有找到高于当前版本的发布标签"
    return result


def _requirements_changed(paths):
    for name in paths:
        base = Path(name).name
        if re.fullmatch(r"requirements[^/]*\.txt", base) or base in {"pyproject.toml", "setup.py", "setup.cfg"}:
            return True
    return False


def _instructions(requirements_changed, restart_required):
    lines = []
    if requirements_changed:
        lines.append("依赖清单有变化，请手动运行 pip install -r requirements.txt（或按你的环境选择 requirements-local.txt）")
    if restart_required:
        lines.append("请手动重启 Paper Radar 控制台，新版本才会生效")
    if not lines:
        lines.append("本次更新无需额外操作")
    return lines


def diff_flags(git, old, new):
    """Describe changes between two revisions without installing or restarting anything."""
    paths = []
    if old and new and old != new:
        paths = [p for p in git.output("diff", "--name-only", old, new, check=False).splitlines() if p]
    requirements_changed = _requirements_changed(paths)
    restart_required = requirements_changed or any(p.startswith(("paper_radar/", "local/")) for p in paths)
    return {"changed_files": paths, "requirements_changed": requirements_changed,
            "restart_required": restart_required,
            "instructions": _instructions(requirements_changed, restart_required)}


def apply_update(channel, tag, revision, *, root=None, proxy=None, log=None):
    """Fast-forward the source checkout to an explicitly selected release tag.

    Local files outside the release diff, the current branch and the user's
    index are preserved. No dependency install or restart is performed.
    """
    if channel not in CHANNELS:
        raise UpdateError("channel 须为 stable 或 beta")
    if not isinstance(tag, str) or not tag or tag.startswith("-") or ".." in tag or any(c.isspace() for c in tag):
        raise UpdateError("请选择有效的发布标签")
    version = parse_version(tag)
    if version is None or not channel_accepts(channel, version):
        raise UpdateError("所选标签不属于该更新通道")
    if not isinstance(revision, str) or not REVISION.fullmatch(revision):
        raise UpdateError("缺少发布标签的提交，请重新检查更新")
    current = parse_version(__version__)
    if current is not None and version < current:
        raise UpdateError("所选版本低于当前运行版本，已拒绝降级")

    root = Path(root) if root is not None else application_root()
    if not (root / ".git").exists():
        raise UpdateError("当前安装不是 Git 源码检出，无法自动更新；请手动升级或重新克隆仓库")
    git = source_git(root, proxy)

    with file_lock(git.lock_path):
        old = git.output("rev-parse", "HEAD")
        remote = _remote(git)
        if log:
            log(f"从 {remote} 获取发布标签 {tag}")
        try:
            git.command("fetch", "--no-tags", "--force", remote, f"refs/tags/{tag}:{UPDATE_REF}",
                        timeout=120, env=_network_env())
            target = git.output("rev-parse", "--verify", f"{UPDATE_REF}^{{commit}}", check=False)
        except (GitError, subprocess.SubprocessError) as exc:
            raise UpdateError(f"获取发布标签失败：{exc}") from exc
        finally:
            try:
                git.command("update-ref", "-d", UPDATE_REF, check=False)
            except (GitError, OSError, subprocess.SubprocessError):
                pass
        if not target:
            raise UpdateError("发布标签没有指向有效的提交")
        if not target.lower().startswith(revision.lower()):
            raise UpdateError("发布标签已变动或与检查结果不一致，请重新检查更新")
        if git.command("merge-base", "--is-ancestor", "HEAD", target, check=False).returncode:
            raise UpdateError(
                "当前分支与所选版本已分叉，无法快进更新。"
                "若本地仓库包含个人配置或数据提交，建议改用独立数据工作空间，或先合并上游后再更新。"
            )
        if log:
            log(f"快进 {old[:7]} → {target[:7]}")
        merged = git.command("merge", "--ff-only", target, check=False)
        if merged.returncode:
            detail = merged.stderr.strip() or merged.stdout.strip()
            raise UpdateError("本地未提交的修改会与发布版本冲突，请先提交或暂存后重试：" + detail)
        new = git.output("rev-parse", "HEAD")
        flags = diff_flags(git, old, new)
        if log:
            for name in flags["changed_files"]:
                log(f"更新文件 {name}")
        return {"channel": channel, "tag": tag, "version": str(version),
                "revision": new, "previous_revision": old, **flags}
