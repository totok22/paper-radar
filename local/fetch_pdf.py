"""Download and verify main-article PDFs using public and authorized routes."""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

import requests

from paper_radar.institution import access_buttons
from paper_radar.models import Paper, norm_title
from paper_radar.pdf import resolve_pdfs
from paper_radar.sources.citations import _arxiv_meta, _openalex, paper_entry
from paper_radar.sources.openalex import _to_paper
from paper_radar.state import atomic_write, file_lock, format_state, read_state
from paper_radar.store import now

MAX_PDF_BYTES = 100 * 1024 * 1024
DOWNLOADER = Path.home() / ".agents/skills/nature-downloader/scripts/batch_download.mjs"
WAITING = {"carsi_waiting_user", "login_required", "api_fallback_confirmation_required",
           "carsi_required", "session_expired", "verification_required", "captcha_required",
           "auth_required", "institution_login_required"}


def from_history(row):
    body = row.get("payload") or {}
    p = Paper(title=row["title"], authors=row.get("authors") or [], abstract=row.get("abstract") or "",
              arxiv_id=row.get("arxiv_id"), doi=row.get("doi"), openalex_id=row.get("openalex_id"),
              venue=row.get("venue") or "", published=row.get("published") or "",
              url=body.get("publisher_url") or row.get("link") or "", pdf_url=body.get("pdf_url"))
    p.signals.update(body.get("signals") or {})
    p.signals["access"] = body.get("access_buttons") or p.signals.get("access") or []
    return p


def resolve_target(cfg, target):
    from .bib_export import verify

    ref = paper_entry(target)
    if aid := ref.get("arxiv_id"):
        meta = _arxiv_meta(aid)
        return Paper(title=meta.get("title") or ref.get("title") or f"arXiv:{aid}", arxiv_id=aid,
                     abstract=meta.get("abstract", ""), published=meta.get("published", ""),
                     authors=meta.get("authors", []), url=f"https://arxiv.org/abs/{aid}")
    if doi := ref.get("doi"):
        row = verify({"doi": doi, "title": ref.get("title") or doi})
        return Paper(title=row["title"], doi=doi, url=f"https://doi.org/{doi}", venue=row.get("venue", ""),
                     authors=row.get("authors") or [], published=row.get("published") or "")
    if oid := ref.get("openalex_id"):
        if work := _openalex(cfg, "/" + oid):
            return _to_paper(work, "openalex")
        raise ValueError("OpenAlex 暂未返回该论文")
    return Paper(title=ref["title"])


def _compact(text):
    return re.sub(r"[^\w]", "", norm_title(text))


def validate_file(path: Path, paper: Paper, *, related_titles=()) -> dict:
    import pymupdf

    size = path.stat().st_size
    if not 100 <= size <= MAX_PDF_BYTES:
        raise ValueError("PDF 大小超出有效范围")
    with path.open("rb") as f:
        if f.read(5) != b"%PDF-":
            raise ValueError("响应没有 PDF 文件头")
        f.seek(0)
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    with pymupdf.open(path) as document:
        if document.needs_pass or not document.is_pdf or document.page_count < 1:
            raise ValueError("PDF 无可读页面")
        text = document[0].get_text()
        metadata = document.metadata or {}
        plain = (text + "\n" + (metadata.get("subject") or "")).casefold()
        searchable = _compact(text + "\n" + (metadata.get("title") or ""))
        titles = [_compact(title) for title in (paper.title, *related_titles) if title]
        title_hit = any(len(title) >= 5 and title in searchable for title in titles)
        doi_hit = bool(paper.doi and paper.doi.casefold() in re.sub(r"\s+", "", plain))
        arxiv_hit = bool(paper.arxiv_id and re.search(r"arxiv\s*:\s*" + re.escape(paper.arxiv_id) + r"(?!\d)", plain))
        if not (title_hit or doi_hit or arxiv_hit):
            raise ValueError("PDF 首页和文档元数据均未匹配题名、DOI 或 arXiv ID")
        return {"bytes": size, "pages": document.page_count, "sha256": digest}


def _download(url, target):
    from paper_radar.http import request

    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username:
        raise ValueError("PDF 来源不是有效网页链接")
    response = request("GET", url, stream=True, timeout=45, retries=1, pace=0)
    if response is None:
        raise ValueError("PDF 来源未响应")
    with response:
        response.raise_for_status()
        size = 0
        with target.open("wb") as f:
            for chunk in response.iter_content(65536):
                size += len(chunk)
                if size > MAX_PDF_BYTES:
                    raise ValueError("PDF 超过文件大小上限")
                f.write(chunk)


def _institutional(paper, work, options):
    script = Path(os.environ.get("PAPER_RADAR_DOWNLOADER") or DOWNLOADER).expanduser()
    node = os.environ.get("PAPER_RADAR_NODE") or shutil.which("node")
    if not node or not script.is_file():
        return {"status": "no_authorized_pdf_found", "reason": "本机未配置 nature-downloader 或 Node.js"}, []
    cnki = "cnki.net" in paper.url.lower() or bool(re.search(r"[\u3400-\u9fff]", paper.title))
    if cnki and paper.title and paper.title != paper.doi:
        args = ["--title", paper.title, "--route", "cnki", "--cnki-format", "pdf"]
    elif paper.doi:
        args = ["--dois", paper.doi]
    else:
        args = ["--title", paper.title]
    args.append("--api-fallback-web" if options.get("institutional_fallback", True)
                else "--no-api-fallback-web")
    timeout = int(options.get("route_timeout_seconds", 210))
    hook = Path(__file__).with_name("manual_verification.mjs")
    command = [node, "--import", str(hook), str(script.resolve()), *args, "--no-si", "--out", str(work)]
    manifest = work / "manifest.json"

    def invoke(extra=()):
        manifest.unlink(missing_ok=True)
        process = subprocess.run([*command, *extra], capture_output=True, timeout=timeout, check=False)
        return process, read_state(manifest).get("results") or []

    try:
        process, results = invoke()
        if (paper.doi and not cnki and options.get("institutional_fallback", True)
                and results and results[0].get("status") == "credentials_missing"):
            process, results = invoke(("--route", "web_access"))
    except subprocess.TimeoutExpired:
        return {"status": "no_authorized_pdf_found", "reason": "校园网下载超时"}, []
    if not results:
        stderr = process.stderr.decode("utf-8", errors="replace").lower()
        reason = "下载通道没有返回结果"
        if "cdp proxy not reachable" in stderr or "remote debugging" in stderr:
            reason = "校园网浏览器连接不可用，请启动已登录的浏览器和 nature-downloader 连接服务"
        return {"status": "no_authorized_pdf_found", "reason": reason}, []
    result = results[0]
    status = str(result.get("status") or "")
    actual = "carsi_waiting_user" if (status in WAITING or re.search(r"carsi|captcha|login|verification", status)) else "no_authorized_pdf_found"
    return {"status": actual, "route_status": status,
            "reason": f"nature-downloader: {status}"}, sorted(work.rglob("*.pdf"))


class Fetcher:
    def __init__(self, cfg, store, output=None):
        self.cfg = cfg
        self.store = store
        self.output = Path(output or store.cache_dir / "downloads").expanduser().resolve()
        self.output.mkdir(parents=True, exist_ok=True)
        self.index = store.cache_dir / "local_downloads.json"
        self.lock = store.cache_dir / "downloads.lock"
        self.log_path = self.output / "logs.json"

    def indexed(self):
        return read_state(self.index)

    def path_for(self, key):
        result = self.indexed().get(key) or {}
        if not result.get("path"):
            return None
        path = Path(result["path"]).resolve()
        return path if path.is_relative_to(self.output) and path.is_file() and path.suffix.lower() == ".pdf" else None

    def fetch(self, paper, *, key=None, target=None, log=lambda _message: None):
        key = key or paper.key
        if self.path_for(key):
            return self.indexed()[key]
        result = {"key": key, "title": paper.title, "target": target or key, "downloaded_at": now(),
                  "paper": {"title": paper.title, "doi": paper.doi, "arxiv_id": paper.arxiv_id,
                            "authors": paper.authors, "venue": paper.venue, "published": paper.published,
                            "link": paper.link, "key": key}}
        versions = self.store.versions()
        version = versions.get(paper.arxiv_id) or next(
            (v for v in versions.values() if paper.doi and v.get("doi") == paper.doi), {})
        related_titles = [version.get("title", "")]
        log("查找开放获取版本")
        with tempfile.TemporaryDirectory(prefix="radar-pdf-", dir=self.output) as directory:
            stage = Path(directory)
            temporary = stage / "article.pdf"
            resolve_pdfs([paper], self.cfg, self.store)
            if paper.pdf_link:
                try:
                    _download(paper.pdf_link, temporary)
                    proof = validate_file(temporary, paper, related_titles=related_titles)
                    return self._save(result, temporary, proof, "open_access_downloaded",
                                      paper.signals.get("pdf_source") or "open_access")
                except (OSError, RuntimeError, ValueError, requests.RequestException) as exc:
                    log(f"开放获取文件未通过校验：{exc}" if isinstance(exc, ValueError)
                        else f"开放获取下载失败（{type(exc).__name__}）")
                    temporary.unlink(missing_ok=True)
            log("查询已授权的出版商和校园网通道")
            route, files = _institutional(paper, stage, self.cfg.get("local_downloads") or {})
            for file in files:
                if not file.resolve().is_relative_to(stage.resolve()):
                    continue
                try:
                    proof = validate_file(file, paper, related_titles=related_titles)
                except (ValueError, RuntimeError) as exc:
                    log(str(exc))
                    continue
                status = "open_access_downloaded" if route.get("route_status") == "open_access_downloaded" else "downloaded"
                return self._save(result, file, proof, status, "nature-downloader")
            access = paper.signals.get("access") or [{"label": label, "url": url} for label, url in
                                                     access_buttons(paper.url or paper.link or
                                                                    ("https://kns.cnki.net/" if re.search(
                                                                        r"[\u3400-\u9fff]", paper.title) else ""),
                                                                    self.cfg.get("institution") or {})]
            result.update(route, access_buttons=access)
            if files:
                result["reason"] = "授权通道返回的文件未通过论文身份校验"
        self.record(result)
        return result

    def _save(self, result, temporary, proof, status, source):
        key = result["key"]
        safe = re.sub(r'[^\w. -]+', '_', result["title"]).strip(". ")[:55] or "paper"
        suffix = hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]
        path = self.output / f"{safe}-{suffix}.pdf"
        os.replace(temporary, path)
        result.update(proof, status=status, source=source, path=str(path))
        self.record(result)
        return result

    def record(self, result):
        with file_lock(self.lock):
            if result.get("path"):
                index = self.indexed()
                index[result["key"]] = result
                atomic_write(self.index, format_state(self.index.name, index))
            old = read_state(self.log_path).get("results", [])
            atomic_write(self.log_path, format_state(self.log_path.name, {"results": [*old[-999:], result]}))
