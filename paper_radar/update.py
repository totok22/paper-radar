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
from urllib.parse import quote

import requests

from . import __version__
from .git_state import GitError, GitState, proxy_setting, sanitize_remote_url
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
    return sanitize_remote_url(raw)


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


_HEADING_DATE = re.compile(r"^(?P<title>.+?)\s*[（(](?P<date>\d{4}-\d{2}-\d{2})[）)]\s*$")
_MD_LINK = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_BOLD_BULLET = re.compile(r"^\*\*(?P<title>.+?)\*\*\s*(?:[。：:–—-]\s*)?(?P<text>.*)$")
_GITHUB_HTTPS = re.compile(r"^https?://(?:www\.)?github\.com/(?P<slug>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$", re.IGNORECASE)
_GITHUB_SSH = re.compile(r"^(?:git@github\.com:|ssh://(?:[^@\s]+@)?github\.com(?::\d+)?/)(?P<slug>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$", re.IGNORECASE)


def _clean_inline_markdown(text: str) -> str:
    cleaned = _MD_LINK.sub(r"\1", text or "")
    cleaned = cleaned.replace("`", "")
    return cleaned.strip()


def _parse_markdown_bullets(lines: list[str], *, max_items: int | None = 50) -> list[dict]:
    items = []
    for raw in lines:
        stripped = raw.strip()
        if not stripped.startswith(("- ", "* ")):
            continue
        body = stripped[2:].strip()
        if not body:
            continue
        match = _BOLD_BULLET.match(body)
        if match:
            title = _clean_inline_markdown(match.group("title"))
            text = _clean_inline_markdown(match.group("text"))
        else:
            title = ""
            text = _clean_inline_markdown(body)
        if title or text:
            items.append({"title": title, "text": text})
            if max_items is not None and len(items) >= max_items:
                break
    return items


def read_changelog(root=None, *, limit: int | None = None) -> list[dict]:
    """Parse user-facing release sections from the local ``CHANGELOG.md``."""
    path = (Path(root) if root is not None else application_root()) / "CHANGELOG.md"
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return []

    sections: list[tuple[str, list[str]]] = []
    current_heading = None
    current_lines: list[str] = []
    for line in raw.splitlines():
        if line.startswith("## "):
            if current_heading is not None:
                sections.append((current_heading, current_lines))
            current_heading = line[3:].strip()
            current_lines = []
        elif current_heading is not None:
            current_lines.append(line)
    if current_heading is not None:
        sections.append((current_heading, current_lines))

    entries = []
    for heading, lines in sections:
        items = _parse_markdown_bullets(lines)
        if not items:
            continue
        match = _HEADING_DATE.match(heading)
        version = match.group("title").strip() if match else heading.strip()
        release_date = match.group("date") if match else ""
        is_unreleased = version.lower() in {"未发布", "unreleased"}
        entries.append({
            "version": version,
            "date": release_date,
            "is_unreleased": is_unreleased,
            "items": items,
        })
        if limit is not None and len(entries) >= limit:
            break
    return entries


def _github_repo_slug(remote_url: str) -> str | None:
    text = (remote_url or "").strip()
    if not text:
        return None
    for pattern in (_GITHUB_HTTPS, _GITHUB_SSH):
        match = pattern.match(text)
        if match:
            return match.group("slug")
    return None


def fetch_release_notes(remote_url: str, tag: str, *, proxy=None, timeout: int = 6) -> dict | None:
    """Best-effort fetch of GitHub release notes for an available update tag."""
    slug = _github_repo_slug(remote_url)
    if not slug or not tag:
        return None
    url = f"https://api.github.com/repos/{slug}/releases/tags/{quote(tag, safe='')}"
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "paper-radar"}
    try:
        with requests.Session() as session:
            mode = (proxy or {}).get("mode", "inherit") if isinstance(proxy, dict) else "inherit"
            address = (proxy or {}).get("address", "") if isinstance(proxy, dict) else ""
            if mode == "direct":
                session.trust_env = False
            elif mode == "manual" and address:
                session.proxies = {"http": address, "https": address}
            response = session.get(url, headers=headers, timeout=timeout)
            if response.status_code != 200:
                return None
            data = response.json()
    except (requests.RequestException, ValueError, OSError):
        return None
    if not isinstance(data, dict):
        return None
    body = str(data.get("body") or "").strip()
    items = _parse_markdown_bullets(body.splitlines())
    plain_lines = []
    if not items and body:
        for line in body.splitlines():
            s = _clean_inline_markdown(line.lstrip("#").strip())
            if s:
                plain_lines.append(s)
                if len(plain_lines) >= 6:
                    break
    return {
        "tag": tag,
        "name": str(data.get("name") or tag).strip(),
        "published_at": str(data.get("published_at") or "")[:10],
        "url": str(data.get("html_url") or f"https://github.com/{slug}/releases/tag/{quote(tag, safe='')}"),
        "items": items,
        "summary": "\n".join(plain_lines),
    }


def check_update(channel="stable", *, root=None, proxy=None, timeout=20):
    """List release tags and return the newest one allowed by ``channel``."""
    if channel not in CHANNELS:
        raise ValueError("channel 须为 stable 或 beta")
    root = Path(root) if root is not None else application_root()
    result = {"channel": channel, "available": False, "latest": None,
              "current_version": __version__, "current_commit": None,
              "can_apply": False, "reason": None,
              "restart_required": False, "requirements_changed": False,
              "changelog": read_changelog(root), "latest_notes": None}
    if not (root / ".git").exists():
        result["reason"] = "当前安装不是 Git 源码检出，无法自动更新，请手动升级或重新克隆仓库"
        return result
    result["can_apply"] = True
    git = source_git(root, proxy)
    try:
        head = git.output("rev-parse", "HEAD")
        running_sha = running_commit(root)
        result["current_commit"] = running_sha
        result["installed_commit"] = head
        if running_sha and head and not head.lower().startswith(running_sha.lower()):
            flags = diff_flags(git, running_sha, head)
            result["restart_required"] = flags["restart_required"]
            result["requirements_changed"] = flags["requirements_changed"]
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
        result["latest_notes"] = fetch_release_notes(
            result.get("remote_url", ""), latest["tag"], proxy=proxy, timeout=min(timeout, 6),
        )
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
        lines.append("请重启 Paper Radar 控制台以加载新版本")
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
