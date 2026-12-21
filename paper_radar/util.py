"""Small shared helpers."""
from __future__ import annotations

from datetime import datetime
import subprocess
import sys
from zoneinfo import ZoneInfo


def no_window_kwargs() -> dict:
    """Suppress transient console windows when spawning helpers on Windows."""
    if sys.platform == "win32":
        kwargs: dict = {}
        flag = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if flag:
            kwargs["creationflags"] = flag
        if hasattr(subprocess, "STARTUPINFO") and hasattr(subprocess, "STARTF_USESHOWWINDOW"):
            info = subprocess.STARTUPINFO()
            info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            info.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
            kwargs["startupinfo"] = info
        return kwargs
    return {}


def shanghai_today() -> str:
    """Calendar date in China, so the 00:30 UTC run is labeled as that morning."""
    return datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()


def openai_url(base: str, suffix: str) -> str:
    """Join an OpenAI-compatible base URL with `/chat/completions` or `/embeddings`.

    Accepts both `https://api.deepseek.com` and `https://api.deepseek.com/v1`,
    and a base that already ends with the suffix.
    """
    b = (base or "").rstrip("/")
    suf = suffix if suffix.startswith("/") else f"/{suffix}"
    if b.endswith(suf):
        return b
    return b + suf
