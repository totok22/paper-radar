"""Pluggable main-article PDF download providers for the local console.

Each provider answers one question: can this machine obtain the PDF of `paper`
right now? The chain runs in the configured order and stops at the first file
that passes `validate_file`. Providers never raise: they return a structured
reply so the console can show step-by-step diagnostics instead of a traceback.
"""
from __future__ import annotations

import os
import re
import shutil
from pathlib import Path
from typing import TypedDict
from urllib.parse import urljoin, urlsplit

import requests

from paper_radar.pdf import ieee_stamp_pdf

DEFAULT_ORDER = ("open_access", "direct_http", "nature_downloader")
REQUEST_TIMEOUT = 20
HTML_LIMIT = 1024 * 1024
BROWSER_HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"),
    "Accept": "application/pdf,text/html;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}


class ProviderAttempt(TypedDict):
    provider: str
    label: str
    status: str
    reason: str
    skipped: bool


def provider_attempt(provider, status, reason, *, skipped: bool = False) -> ProviderAttempt:
    """One diagnostic row for the console's download log."""
    return {"provider": provider.id, "label": provider.label, "status": status or "failed",
            "reason": reason or "", "skipped": bool(skipped)}


def _failure(provider, status, reason, *, skipped: bool = False) -> dict:
    return {"error": reason, "status": status, "route_status": status, "skipped": bool(skipped)}


def _fetch_pdf():
    """Late import: `fetch_pdf` owns the shared helpers and imports this module."""
    from . import fetch_pdf

    return fetch_pdf


def _write_stream(response, target: Path, limit: int) -> None:
    total = 0
    with target.open("wb") as f:
        for chunk in response.iter_content(65536):
            total += len(chunk)
            if total > limit:
                raise ValueError("PDF 超过文件大小上限")
            f.write(chunk)
    if total < 100:
        raise ValueError("响应没有 PDF 文件头")


def _read_prefix(response, limit: int) -> bytes:
    chunks, total = [], 0
    for chunk in response.iter_content(65536):
        chunks.append(chunk)
        total += len(chunk)
        if total >= limit:
            break
    return b"".join(chunks)[:limit]


_META_TAG = re.compile(r"<meta\b[^>]*>", re.I)
_META_ATTR = re.compile(r"""([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))""")


def citation_pdf_url(html: str) -> str | None:
    """Return `<meta name="citation_pdf_url">` (the publisher's own PDF hint)."""
    for tag in _META_TAG.findall(html):
        attrs = {m.group(1).lower(): (m.group(2) or m.group(3) or m.group(4) or "")
                 for m in _META_ATTR.finditer(tag)}
        if attrs.get("name", "").strip().lower() == "citation_pdf_url" and attrs.get("content"):
            return attrs["content"].strip()
    return None


def _network_reason(exc: Exception) -> str:
    if isinstance(exc, requests.exceptions.Timeout):
        return "直连请求超时，出版商可能限流或要求登录"
    if isinstance(exc, requests.exceptions.SSLError):
        return "直连证书校验失败，网络可能被代理拦截"
    if isinstance(exc, requests.exceptions.ConnectionError):
        return "当前网络未获得该出版商全文直连权限"
    if isinstance(exc, requests.exceptions.HTTPError):
        code = getattr(getattr(exc, "response", None), "status_code", None)
        return f"出版商返回 HTTP {code}，需要登录或订阅" if code else "出版商拒绝了直连请求"
    return f"直连失败（{type(exc).__name__}）"


class DownloadProvider:
    id = ""
    label = ""

    def is_available(self, cfg: dict) -> tuple[bool, str]:
        return True, ""

    def try_download(self, paper, stage_dir: Path, cfg: dict, store, related_titles: list[str], log) -> dict:
        raise NotImplementedError


class OpenAccessProvider(DownloadProvider):
    """The existing OA waterfall: arXiv, OpenAlex, HAL, CORE, OpenAIRE."""

    id = "open_access"
    label = "开放获取"

    def try_download(self, paper, stage_dir: Path, cfg: dict, store, related_titles: list[str], log) -> dict:
        fp = _fetch_pdf()
        log("查找开放获取版本")
        try:
            fp.resolve_pdfs([paper], cfg, store)
        except (OSError, RuntimeError, ValueError, requests.RequestException) as exc:
            return _failure(self, "failed", f"开放获取检索失败（{type(exc).__name__}）")
        if not paper.pdf_link:
            return _failure(self, "empty", "未找到可验证的开放获取全文")
        target = Path(stage_dir) / "oa_article.pdf"
        try:
            fp._download(paper.pdf_link, target)
            proof = fp.validate_file(target, paper, related_titles=related_titles)
        except (OSError, RuntimeError, ValueError, requests.RequestException) as exc:
            target.unlink(missing_ok=True)
            reason = str(exc) if isinstance(exc, ValueError) else f"开放获取下载失败（{type(exc).__name__}）"
            return _failure(self, "failed", reason)
        return {"file": target, "proof": proof, "status": "open_access_downloaded",
                "source": paper.signals.get("pdf_source") or "open_access",
                "route_status": "open_access_downloaded"}


class DirectInstitutionalHttpProvider(DownloadProvider):
    """Campus network direct HTTP: resolve DOI/landing page and read its PDF hint.

    Needs only this machine's IP. DOI resolution is attempted when the config
    declares an institution (i.e. the user is on campus); a publisher landing
    URL carried by the paper is always worth probing.
    """

    id = "direct_http"
    label = "校园网直连 HTTP"

    def is_available(self, cfg: dict) -> tuple[bool, str]:
        return True, "使用本机网络直连出版商，无需 Ego Lite 或 Node.js"

    def try_download(self, paper, stage_dir: Path, cfg: dict, store, related_titles: list[str], log) -> dict:
        stage = Path(stage_dir)
        doi_url = f"https://doi.org/{paper.doi}" if paper.doi else ""
        landing = (paper.url or "").strip()
        publisher = landing if landing.lower().startswith(("http://", "https://")) else ""
        campus = bool((cfg.get("institution") or {}).get("enabled", False))
        candidates = []
        if doi_url and campus:
            candidates.append(doi_url)
        if publisher and publisher.rstrip("/") != doi_url.rstrip("/"):
            candidates.append(publisher)
        if not candidates:
            if doi_url:
                return _failure(self, "skipped", "未启用校园网配置，跳过 DOI 直连", skipped=True)
            return _failure(self, "skipped", "没有 DOI 或出版商链接可用于直连", skipped=True)
        log("尝试校园网直连出版商全文")
        notes = []
        for index, url in enumerate(candidates):
            target = stage / f"direct_{index}.pdf"
            try:
                reply = self._probe(url, target, paper, related_titles)
            except ValueError as exc:
                target.unlink(missing_ok=True)
                notes.append(f"直连返回的文件未通过校验：{exc}")
                continue
            except (requests.RequestException, OSError) as exc:
                target.unlink(missing_ok=True)
                notes.append(_network_reason(exc))
                continue
            if reply:
                return reply
            notes.append("直连返回的页面需要登录或验证")
        reason = "；".join(dict.fromkeys(notes)) or "当前网络未获得该出版商全文直连权限"
        return _failure(self, "failed", reason)

    def _probe(self, url: str, target: Path, paper, related_titles) -> dict | None:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("直连链接不是有效网页地址")
        fp = _fetch_pdf()
        response = requests.get(url, headers=BROWSER_HEADERS, timeout=REQUEST_TIMEOUT,
                                allow_redirects=True, stream=True)
        with response:
            response.raise_for_status()
            final_url = response.url
            content_type = (response.headers.get("Content-Type") or "").lower()
            if "application/pdf" in content_type:
                _write_stream(response, target, fp.MAX_PDF_BYTES)
                return self._verified(target, fp.validate_file(target, paper, related_titles=related_titles))
            raw = _read_prefix(response, HTML_LIMIT)
        if raw[:5] == b"%PDF-":
            self._fetch_file(url, target)
            return self._verified(target, fp.validate_file(target, paper, related_titles=related_titles))
        hint = citation_pdf_url(raw.decode("utf-8", errors="replace"))
        pdf_candidates: list[str] = []
        if hint:
            absolute = urljoin(final_url, hint)
            if stamp := ieee_stamp_pdf(absolute):
                pdf_candidates.append(stamp)
            pdf_candidates.append(absolute)
        for fallback_url in (final_url, url):
            if stamp := ieee_stamp_pdf(fallback_url):
                pdf_candidates.append(stamp)
        last_error: ValueError | None = None
        for candidate in dict.fromkeys(pdf_candidates):
            parsed = urlsplit(candidate)
            if parsed.scheme not in {"http", "https"} or not parsed.hostname:
                continue
            try:
                self._fetch_file(candidate, target)
                return self._verified(target, fp.validate_file(target, paper, related_titles=related_titles))
            except ValueError as exc:
                target.unlink(missing_ok=True)
                last_error = exc
        if last_error is not None:
            raise last_error
        return None

    def _fetch_file(self, url: str, target: Path) -> None:
        fp = _fetch_pdf()
        with requests.get(url, headers=BROWSER_HEADERS, timeout=REQUEST_TIMEOUT,
                          allow_redirects=True, stream=True) as response:
            response.raise_for_status()
            _write_stream(response, target, fp.MAX_PDF_BYTES)

    def _verified(self, target: Path, proof: dict) -> dict:
        return {"file": target, "proof": proof, "status": "downloaded",
                "source": "direct_http", "route_status": "downloaded"}


class NatureDownloaderProvider(DownloadProvider):
    """Optional nature-downloader browser route (needs Node.js + its script)."""

    id = "nature_downloader"
    label = "Nature Downloader (可选)"

    def is_available(self, cfg: dict) -> tuple[bool, str]:
        fp = _fetch_pdf()
        node = os.environ.get("PAPER_RADAR_NODE") or shutil.which("node")
        script = Path(os.environ.get("PAPER_RADAR_DOWNLOADER") or fp.DOWNLOADER).expanduser()
        if not node or not script.is_file():
            return False, "未安装（可选，不影响 OA 与校园网直连）"
        return True, "已配置"

    def try_download(self, paper, stage_dir: Path, cfg: dict, store, related_titles: list[str], log) -> dict:
        fp = _fetch_pdf()
        available, note = self.is_available(cfg)
        log("尝试已授权的校园网浏览器通道")
        work = Path(stage_dir) / "nd"
        work.mkdir(parents=True, exist_ok=True)
        # `_institutional` returns immediately with a clean reason when the
        # optional downloader is absent, so a single code path stays enough.
        route, files = fp._institutional(paper, work, cfg.get("local_downloads") or {})
        for file in files:
            path = Path(file).resolve()
            if not path.is_relative_to(work.resolve()):
                continue
            try:
                proof = fp.validate_file(path, paper, related_titles=related_titles)
            except (ValueError, RuntimeError) as exc:
                log(str(exc))
                continue
            status = "open_access_downloaded" if route.get("route_status") == "open_access_downloaded" else "downloaded"
            return {"file": path, "proof": proof, "status": status, "source": "nature-downloader",
                    "route_status": route.get("route_status") or status}
        status = str(route.get("status") or "no_authorized_pdf_found")
        if not available and status in {"", "skipped", "no_authorized_pdf_found"}:
            return _failure(self, "skipped", "未配置可选的 nature-downloader", skipped=True)
        reason = "授权通道返回的文件未通过论文身份校验" if files else (route.get("reason") or note or "授权通道没有返回可用的 PDF")
        return _failure(self, status, reason)


_PROVIDER_TYPES = (OpenAccessProvider, DirectInstitutionalHttpProvider, NatureDownloaderProvider)


def _provider_map() -> dict[str, DownloadProvider]:
    return {cls.id: cls() for cls in _PROVIDER_TYPES}


def enabled_providers(cfg: dict) -> list[DownloadProvider]:
    """Providers in the order the config asks for (unknown ids are ignored)."""
    configured = (cfg.get("local_downloads") or {}).get("providers")
    order = [str(item) for item in configured] if isinstance(configured, list) and configured else list(DEFAULT_ORDER)
    known = _provider_map()
    return [known[name] for name in dict.fromkeys(order) if name in known]


def provider_statuses(cfg: dict) -> list[dict]:
    enabled = {provider.id for provider in enabled_providers(cfg)}
    rows = []
    for provider in _provider_map().values():
        available, note = provider.is_available(cfg)
        rows.append({"id": provider.id, "label": provider.label, "enabled": provider.id in enabled,
                     "available": bool(available), "note": note})
    return rows
