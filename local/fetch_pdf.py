"""Download and verify main-article PDFs using public and authorized routes."""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

import requests

from paper_radar.institution import access_buttons
from paper_radar.models import Paper, norm_title
from paper_radar.pdf import resolve_pdfs
from paper_radar.sources.citations import _arxiv_meta, _openalex, paper_entry
from paper_radar.sources.openalex import _to_paper
from paper_radar.util import no_window_kwargs
from paper_radar.state import atomic_write, file_lock, format_state, is_deleted_paper, read_state
from paper_radar.store import now

from .download_providers import enabled_providers, provider_attempt, provider_statuses

MAX_PDF_BYTES = 100 * 1024 * 1024
DOWNLOADER = Path.home() / ".agents/skills/nature-downloader/scripts/batch_download.mjs"
WAITING = {"carsi_waiting_user", "login_required", "api_fallback_confirmation_required",
           "carsi_required", "session_expired", "verification_required", "captcha_required",
           "auth_required", "institution_login_required"}
_PAGE_EARLY_ACCESS = re.compile(
    r"\b(early access|early view|article in press|online first|uncorrected proof|"
    r"accepted for publication|this article has been accepted)\b",
    re.I,
)
_PAGE_PREPRINT = re.compile(
    r"(arxiv\s*:\s*\d{4}\.\d{4,5}|preprint submitted to|under review as a conference paper|working paper)",
    re.I,
)
_PAGE_FORMAL = re.compile(
    r"(\bvol\.\s*\d+|\bno\.\s*\d+|\bpp\.\s*\d+\s*[-–]\s*\d+|ieee transactions on|"
    r"international journal of|transportation research part|journal of field robotics|"
    r"automatica\s+\d+|©\s*20\d{2}\s*ieee|elsevier\s+(?:ltd|b\.v\.))",
    re.I,
)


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


def inspect_first_page_status(text: str, metadata: dict | None = None) -> dict:
    """Inspect page-1 header/footer text to distinguish published, Early Access, and preprint PDFs."""
    meta = metadata or {}
    blob = "\n".join(part for part in (text or "", meta.get("subject") or "", meta.get("title") or "") if part)
    if match := _PAGE_EARLY_ACCESS.search(blob):
        return {
            "pdf_pub_status": "early_access",
            "pdf_pub_label": "Early Access",
            "pdf_pub_note": " ".join(match.group(0).split())[:80],
        }
    if match := _PAGE_PREPRINT.search(blob):
        return {
            "pdf_pub_status": "preprint",
            "pdf_pub_label": "预印本/投稿稿",
            "pdf_pub_note": " ".join(match.group(0).split())[:80],
        }
    if match := _PAGE_FORMAL.search(blob):
        return {
            "pdf_pub_status": "published",
            "pdf_pub_label": "正式出版稿",
            "pdf_pub_note": " ".join(match.group(0).split())[:80],
        }
    return {"pdf_pub_status": "unknown", "pdf_pub_label": "", "pdf_pub_note": ""}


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
        proof = {"bytes": size, "pages": document.page_count, "sha256": digest}
        page_status = inspect_first_page_status(text, metadata)
        if page_status["pdf_pub_status"] != "unknown":
            proof.update(page_status)
        return proof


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
        process = subprocess.run([*command, *extra], capture_output=True, timeout=timeout, check=False,
                                 **no_window_kwargs())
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

    def _pdf_path(self, value: str | Path | None) -> Path | None:
        if not value:
            return None
        path = Path(value).resolve()
        if path.is_relative_to(self.output) and path.suffix.lower() == ".pdf":
            return path
        return None

    def path_for(self, key):
        result = self.indexed().get(key) or {}
        path = self._pdf_path(result.get("path"))
        return path if path is not None and path.is_file() else None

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
        attempts: list[dict] = []
        with tempfile.TemporaryDirectory(prefix="radar-pdf-", dir=self.output) as directory:
            stage = Path(directory)
            reply = self._run_providers(paper, stage, related_titles, log, attempts)
            if reply and reply.get("file"):
                return self._save({**result, "attempts": attempts}, Path(reply["file"]), reply["proof"],
                                  reply.get("status") or "downloaded", reply.get("source") or "")
        waiting = next((item for item in attempts if item["status"] in WAITING), None)
        result["attempts"] = attempts
        result["access_buttons"] = self._access_links(paper)
        if waiting:
            result.update(status=waiting["status"], route_status=waiting["status"],
                          reason="需要完成校园网或出版商登录验证后重试")
        else:
            result.update(status="no_authorized_pdf_found", route_status="no_authorized_pdf_found",
                          reason="无开放全文，且当前网络未直连成功；可通过下方出版商或 WebVPN 链接手动打开")
        self.record(result)
        return result

    def _run_providers(self, paper, stage: Path, related_titles, log, attempts: list[dict]):
        """Try each enabled provider in order; return the first verified file."""
        for provider in enabled_providers(self.cfg):
            try:
                reply = provider.try_download(paper, stage, self.cfg, self.store, related_titles, log)
            except (OSError, RuntimeError, ValueError, requests.RequestException) as exc:
                reply = {"error": f"{provider.label}失败（{type(exc).__name__}）", "status": "failed",
                         "skipped": False}
            attempts.append(provider_attempt(provider, reply.get("status"),
                                             reply.get("error") or "已完成", skipped=reply.get("skipped", False)))
            file = reply.get("file")
            if file:
                path = Path(file).resolve()
                if path.is_relative_to(stage.resolve()) and path.is_file():
                    return reply
        return None

    def _access_links(self, paper) -> list[dict]:
        target = paper.url or paper.link or (
            "https://kns.cnki.net/" if re.search(r"[\u3400-\u9fff]", paper.title) else "")
        base = []
        for item in paper.signals.get("access") or []:
            if isinstance(item, dict) and item.get("url"):
                base.append({"label": str(item.get("label") or "访问链接"), "url": str(item["url"])})
            elif isinstance(item, (list, tuple)) and len(item) == 2:
                base.append({"label": str(item[0]), "url": str(item[1])})
        if not base and target:
            base = [{"label": label, "url": url} for label, url in
                    access_buttons(target, self.cfg.get("institution") or {})]
        head = []
        doi_url = f"https://doi.org/{paper.doi}" if paper.doi else ""
        if doi_url:
            head.append({"label": "DOI", "url": doi_url})
        publisher = paper.url or paper.link or ""
        if publisher.lower().startswith(("http://", "https://")) and publisher.rstrip("/") != doi_url.rstrip("/"):
            head.append({"label": "出版商页面", "url": publisher})
        merged, seen = [], set()
        for item in [*head, *base]:
            if item["url"] and item["url"] not in seen:
                seen.add(item["url"])
                merged.append(item)
        return merged

    def _save(self, result, temporary, proof, status, source):
        key = result["key"]
        safe = re.sub(r'[^\w. -]+', '_', result["title"]).strip(". ")[:55] or "paper"
        suffix = hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]
        path = self.output / f"{safe}-{suffix}.pdf"
        result.update(proof, status=status, source=source, path=str(path))
        self.record(result, temporary=temporary)
        return result

    def record(self, result, *, temporary=None):
        with file_lock(self.lock):
            if self._is_deleted_download(result, self.store.paper_deletions()):
                raise ValueError("这篇论文已删除，请重新提交下载任务")
            if temporary is not None:
                os.replace(temporary, result["path"])
            if result.get("path"):
                index = self.indexed()
                index[result["key"]] = result
                atomic_write(self.index, format_state(self.index.name, index))
            old = read_state(self.log_path).get("results", [])
            atomic_write(self.log_path, format_state(self.log_path.name, {"results": [*old[-999:], result]}))

    @staticmethod
    def _is_deleted_download(result, deletions):
        paper = {**(result.get("paper") or {}), "key": result["key"]}
        return is_deleted_paper(paper, result.get("downloaded_at", ""), deletions)

    def prune_deleted_papers(self, deletions):
        with file_lock(self.lock):
            index = self.indexed()
            kept = {key: row for key, row in index.items() if not self._is_deleted_download(row, deletions)}
            if kept != index:
                kept_paths = {self._pdf_path(row.get("path")) for row in kept.values()}
                for key in index.keys() - kept.keys():
                    path = self._pdf_path(index[key].get("path"))
                    if path is not None and path not in kept_paths:
                        path.unlink(missing_ok=True)
                atomic_write(self.index, format_state(self.index.name, kept))
            old = read_state(self.log_path).get("results", [])
            results = [row for row in old if not self._is_deleted_download(row, deletions)]
            if results != old:
                atomic_write(self.log_path, format_state(self.log_path.name, {"results": results}))

    def list_downloaded(self) -> list[dict]:
        """Downloaded records whose PDF still exists inside the download dir."""
        rows = []
        for row in self.indexed().values():
            path = self._pdf_path(row.get("path"))
            if path is None or not path.is_file():
                continue
            rows.append({**row, "size_bytes": path.stat().st_size, "exists": True})
        rows.sort(key=lambda item: str(item.get("downloaded_at") or ""), reverse=True)
        return rows

    def stats(self) -> dict:
        rows = self.list_downloaded()
        return {"dir": str(self.output), "count": len(rows),
                "total_bytes": sum(row["size_bytes"] for row in rows),
                "providers": provider_statuses(self.cfg)}

    def delete_pdf(self, key: str) -> dict:
        freed = 0
        with file_lock(self.lock):
            index = self.indexed()
            row = index.get(key) or {}
            indexed_path = row.get("path")
            path = self._pdf_path(indexed_path)
            if indexed_path and path is None:
                return {"key": key, "deleted": False, "freed_bytes": 0}
            if path is not None and path.is_file():
                freed = path.stat().st_size
                path.unlink(missing_ok=True)
            deleted = key in index
            if deleted:
                index.pop(key, None)
                atomic_write(self.index, format_state(self.index.name, index))
        return {"key": key, "deleted": deleted, "freed_bytes": freed}

    def clear_cache(self, *, older_than_days: int | None = None) -> dict:
        cutoff = None
        if older_than_days is not None:
            cutoff = datetime.now(timezone.utc) - timedelta(days=max(0, int(older_than_days)))
        deleted = freed = 0
        with file_lock(self.lock):
            index = self.indexed()
            changed = False
            kept = set()
            for key, row in list(index.items()):
                path = self._pdf_path(row.get("path"))
                if path is None:
                    continue
                if cutoff is not None and not _older_than(row.get("downloaded_at"), path, cutoff):
                    kept.add(path)
                    continue
                if path.is_file():
                    freed += path.stat().st_size
                    path.unlink(missing_ok=True)
                index.pop(key, None)
                deleted += 1
                changed = True
            for path in self.output.rglob("*.pdf"):
                resolved_path = self._pdf_path(path)
                if resolved_path is None or resolved_path in kept or not path.is_file():
                    continue
                if cutoff is not None and not _older_than(None, path, cutoff):
                    continue
                freed += path.stat().st_size
                path.unlink(missing_ok=True)
                deleted += 1
                changed = True
            if changed:
                atomic_write(self.index, format_state(self.index.name, index))
        return {"deleted_count": deleted, "freed_bytes": freed}


def _older_than(stamp, path: Path, cutoff: datetime) -> bool:
    when = None
    if stamp:
        try:
            when = datetime.fromisoformat(str(stamp))
        except ValueError:
            when = None
    if when is None:
        when = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when <= cutoff
