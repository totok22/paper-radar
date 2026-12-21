"""Manage local .env secrets safely without committing them to Git."""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from paper_radar.config import ZOTERO_ENV_FIELDS, parse_dotenv
from paper_radar.push import feishu as feishu_push
from paper_radar.util import no_window_kwargs

SECRET_SPECS = [
    # Feishu custom bot
    {"key": "FEISHU_WEBHOOK", "group": "feishu", "secret": True, "default": ""},
    {"key": "FEISHU_SECRET", "group": "feishu", "secret": True, "default": ""},
    # LLM (DeepSeek recommended)
    {"key": "LLM_API_KEY", "group": "llm", "secret": True, "default": ""},
    {"key": "LLM_BASE_URL", "group": "llm", "secret": False, "default": "https://api.deepseek.com"},
    {"key": "LLM_MODEL", "group": "llm", "secret": False, "default": "deepseek-flash"},
    {"key": "LLM_REASONING_EFFORT", "group": "llm", "secret": False, "default": ""},
    # Embedding (optional)
    {"key": "EMBED_API_KEY", "group": "embedding", "secret": True, "default": ""},
    {"key": "EMBED_BASE_URL", "group": "embedding", "secret": False, "default": ""},
    {"key": "EMBED_MODEL", "group": "embedding", "secret": False, "default": ""},
    # Academic data sources (optional)
    {"key": "S2_API_KEY", "group": "sources", "secret": True, "default": ""},
    {"key": "OPENALEX_EMAIL", "group": "sources", "secret": False, "default": ""},
    {"key": "OPENALEX_API_KEY", "group": "sources", "secret": True, "default": ""},
    {"key": "UNPAYWALL_EMAIL", "group": "sources", "secret": False, "default": ""},
    {"key": "CORE_API_KEY", "group": "sources", "secret": True, "default": ""},
    # Zotero Web API (optional)
    {"key": "ZOTERO_ID", "group": "zotero", "secret": False, "default": ""},
    {"key": "ZOTERO_KEY", "group": "zotero", "secret": True, "default": ""},
    # Feishu self-built app for PDF files (optional)
    {"key": "FEISHU_APP_ID", "group": "feishu_app", "secret": False, "default": ""},
    {"key": "FEISHU_APP_SECRET", "group": "feishu_app", "secret": True, "default": ""},
    {"key": "FEISHU_RECEIVE_ID", "group": "feishu_app", "secret": False, "default": ""},
    {"key": "FEISHU_RECEIVE_ID_TYPE", "group": "feishu_app", "secret": False, "default": "chat_id"},
]

SPEC_BY_KEY = {spec["key"]: spec for spec in SECRET_SPECS}


def mask_value(value: str) -> str:
    if not value:
        return ""
    if value.startswith(("http://", "https://")):
        parts = urlsplit(value)
        tail = value[-4:] if len(value) >= 8 else ""
        host = parts.netloc or "url"
        return f"{host}/…••••{tail}"
    if len(value) >= 8:
        return f"{value[:2]}••••{value[-4:]}"
    return "••••"


def _format_env_value(value: str) -> str:
    if not value:
        return '""'
    if any(c in value for c in (' ', '#', '"', "'", '$', '`', '\\')):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


def _write_dotenv_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".env.", dir=path.parent)
    tmp = Path(tmp_name)
    try:
        if os.name != "nt":
            os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


class SecretsStore:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.dotenv_path = self.root / ".env"

    def read_dotenv(self) -> dict[str, str]:
        return parse_dotenv(self.dotenv_path)

    def effective_values(self) -> dict[str, str]:
        dotenv = self.read_dotenv()
        result: dict[str, str] = {}
        for spec in SECRET_SPECS:
            key = spec["key"]
            result[key] = dotenv.get(key) or os.environ.get(key) or ""
        return result

    def merged_env(self) -> dict[str, str]:
        env = dict(os.environ)
        for key, value in self.read_dotenv().items():
            if value:
                env[key] = value
        return env

    def status(self) -> dict:
        dotenv = self.read_dotenv()
        items = {}
        for spec in SECRET_SPECS:
            key = spec["key"]
            in_dotenv = bool(dotenv.get(key))
            in_env = bool(os.environ.get(key))
            val = dotenv.get(key) or os.environ.get(key) or ""
            source = "dotenv" if in_dotenv else ("env" if in_env else None)
            if spec["secret"]:
                items[key] = {
                    "configured": bool(val),
                    "source": source,
                    "preview": mask_value(val),
                    "secret": True,
                    "group": spec["group"],
                }
            else:
                items[key] = {
                    "configured": bool(val),
                    "source": source,
                    "value": val,
                    "default": spec["default"],
                    "secret": False,
                    "group": spec["group"],
                }
        return {
            "dotenv_path": str(self.dotenv_path),
            "dotenv_exists": self.dotenv_path.is_file(),
            "values": items,
        }

    def save(self, updates: dict, clear: list[str] | tuple[str, ...] = ()) -> dict:
        if not isinstance(updates, dict):
            raise ValueError("updates 须为对象")
        if not isinstance(clear, (list, tuple)):
            raise ValueError("clear 须为列表")
        clear_set = set()
        for key in clear:
            if key not in SPEC_BY_KEY:
                raise ValueError(f"不支持的密钥项：{key}")
            clear_set.add(key)

        cleaned: dict[str, str] = {}
        for key, raw in updates.items():
            if key not in SPEC_BY_KEY:
                raise ValueError(f"不支持的密钥项：{key}")
            if raw is None:
                continue
            if not isinstance(raw, str):
                raise ValueError(f"{key} 须为字符串")
            val = raw.strip()
            if "\n" in val or "\r" in val or "\x00" in val:
                raise ValueError(f"{key} 不能包含换行或控制字符")
            spec = SPEC_BY_KEY[key]
            if not val:
                if not spec["secret"]:
                    clear_set.add(key)
                continue
            if key in {"FEISHU_WEBHOOK", "LLM_BASE_URL", "EMBED_BASE_URL"}:
                parts = urlsplit(val)
                if parts.scheme not in {"http", "https"} or not parts.netloc:
                    raise ValueError(f"{key} 须为有效的 http(s) 地址")
            if key == "FEISHU_RECEIVE_ID_TYPE" and val not in {"open_id", "chat_id"}:
                raise ValueError("FEISHU_RECEIVE_ID_TYPE 须为 open_id 或 chat_id")
            if key == "LLM_REASONING_EFFORT":
                val = val.lower()
                if val not in {"low", "medium", "high", "none"}:
                    raise ValueError("LLM_REASONING_EFFORT 须为 low、medium、high 或 none")
            cleaned[key] = val
            clear_set.discard(key)

        existing_lines = (
            self.dotenv_path.read_text(encoding="utf-8", errors="replace").splitlines()
            if self.dotenv_path.is_file()
            else ["# Paper Radar local secrets (auto-managed by console, gitignored)"]
        )
        written: set[str] = set()
        out_lines: list[str] = []
        for line in existing_lines:
            stripped = line.strip()
            candidate = stripped[7:].strip() if stripped.startswith("export ") else stripped
            if stripped and not stripped.startswith("#") and "=" in candidate:
                key = candidate.split("=", 1)[0].strip()
                if key in clear_set:
                    written.add(key)
                    continue
                if key in cleaned:
                    out_lines.append(f"{key}={_format_env_value(cleaned[key])}")
                    written.add(key)
                    continue
            out_lines.append(line)

        for spec in SECRET_SPECS:
            key = spec["key"]
            if key in cleaned and key not in written:
                out_lines.append(f"{key}={_format_env_value(cleaned[key])}")

        content = "\n".join(out_lines).rstrip() + "\n"
        _write_dotenv_atomic(self.dotenv_path, content)

        # Zotero credentials are read from the active workspace on each run.
        for key, val in cleaned.items():
            if key not in ZOTERO_ENV_FIELDS:
                os.environ[key] = val
        for key in clear_set - ZOTERO_ENV_FIELDS.keys():
            os.environ.pop(key, None)
        return self.status()

    def test_feishu(self, webhook: str = "", secret: str = "") -> dict:
        effective = self.effective_values()
        target_webhook = (webhook or "").strip() or effective.get("FEISHU_WEBHOOK", "")
        target_secret = (secret or "").strip() or effective.get("FEISHU_SECRET", "")
        if not target_webhook:
            raise ValueError("请先填写或保存 FEISHU_WEBHOOK")
        parts = urlsplit(target_webhook)
        if parts.scheme not in {"http", "https"} or not parts.netloc:
            raise ValueError("FEISHU_WEBHOOK 须为有效的 https:// 飞书机器人地址")
        card = {
            "msg_type": "interactive",
            "card": {
                "config": {"wide_screen_mode": True},
                "header": {
                    "template": "blue",
                    "title": {"tag": "plain_text", "content": "📡 Paper Radar 飞书连接测试成功"},
                },
                "elements": [
                    {
                        "tag": "markdown",
                        "content": (
                            "这条消息来自本机 Paper Radar 控制台，说明你的飞书自定义机器人已配置正确。\n\n"
                            f"- 签名校验：{'已启用（FEISHU_SECRET 校验通过）' if target_secret else '未填写 FEISHU_SECRET（建议在群机器人安全设置中开启签名校验）'}"
                        ),
                    }
                ],
            },
        }
        sent = feishu_push.send([card], target_webhook, target_secret)
        if sent < 1:
            raise RuntimeError("飞书测试消息发送失败，请检查 Webhook 地址和签名密钥（FEISHU_SECRET）是否匹配")
        return {"sent": True, "signed": bool(target_secret)}


def environment_readiness(root: Path, secrets: SecretsStore, git_state, *, check_gh_auth: bool = True) -> dict:
    """Inspect local prerequisites for onboarding on macOS, Windows, and Ubuntu."""
    eff = secrets.effective_values()
    os_name = {"darwin": "macOS", "win32": "Windows"}.get(sys.platform, "Linux")
    gh_path = shutil.which("gh")
    gh_authed = False
    if gh_path and check_gh_auth:
        try:
            proc = subprocess.run(
                [gh_path, "auth", "status", "--hostname", "github.com"],
                cwd=root,
                env=git_state.network_env() | {"GH_PROMPT_DISABLED": "1"},
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
                **no_window_kwargs(),
            )
            gh_authed = proc.returncode == 0
        except (OSError, subprocess.SubprocessError):
            gh_authed = False
    git_ok = (root / ".git").exists() and bool(shutil.which("git"))
    return {
        "os": os_name,
        "platform": sys.platform,
        "python": platform.python_version(),
        "python_ok": sys.version_info >= (3, 12),
        "git_ok": git_ok,
        "gh_installed": bool(gh_path),
        "gh_authed": gh_authed,
        "feishu_webhook": bool(eff.get("FEISHU_WEBHOOK")),
        "feishu_secret": bool(eff.get("FEISHU_SECRET")),
        "llm_api_key": bool(eff.get("LLM_API_KEY")),
        "zotero_web_api": bool(eff.get("ZOTERO_ID") and eff.get("ZOTERO_KEY")),
    }
