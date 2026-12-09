"""Load local exclusion lists from Markdown/TXT/JSON inventories and PDF directories."""
from __future__ import annotations

import json
import logging
import re
from hashlib import sha256
from pathlib import Path

from ..models import arxiv_from_doi, norm_arxiv, norm_doi, norm_title

log = logging.getLogger("paper_radar")

_DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s<>\"'\]\),;]+)", re.I)
_ARXIV_PREFIXED = re.compile(r"(?:arxiv\.org/(?:abs|pdf|html)/|\barxiv\s*:\s*)((?:\d{4}\.\d{4,5})|(?:[a-z\-]+/\d{7}))", re.I)
_ARXIV_BARE = re.compile(r"(?<![\d.])((?:1\d|2[0-9])(?:0[1-9]|1[0-2])\.\d{4,5})(?:v\d+)?(?![\d.])")
_MD_LINK = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_LEADING_LIST = re.compile(r"^\s*(?:[-*+]\s+|\d+[.)]\s+|\[\d+\]\s+)")
_TRAILING_PDF_HASH = re.compile(r"-[0-9a-f]{8,16}$", re.I)
_PURE_META = re.compile(r"^(?:https?://\S+|10\.\d{4,9}/\S+|\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?|\d+(?:\.\d+)?)$", re.I)


def _title_hash(title: str) -> str:
    normalized = norm_title(title)
    return sha256(normalized.encode("utf-8")).hexdigest() if normalized else ""


def _clean_text(raw: str) -> str:
    text = _MD_LINK.sub(r"\1", raw or "")
    text = re.sub(r"[`*_~]+", "", text)
    return " ".join(text.split()).strip()


def _maybe_title(text: str) -> str:
    cleaned = _clean_text(text)
    if len(cleaned) < 10 or _PURE_META.fullmatch(cleaned):
        return ""
    if len(norm_title(cleaned)) < 8:
        return ""
    return cleaned


def _record(doi: str | None = None, arxiv_id: str | None = None, title: str = "", title_hash_val: str = "") -> dict | None:
    d = norm_doi(doi)
    a = norm_arxiv(arxiv_id) or arxiv_from_doi(d)
    th = title_hash_val.strip() if isinstance(title_hash_val, str) and title_hash_val.strip() else (_title_hash(title) if title else "")
    row = {k: v for k, v in (("doi", d), ("arxiv_id", a), ("title_hash", th)) if v}
    return row or None


def _extract_ids_from_text(text: str) -> tuple[list[str], list[str]]:
    dois = []
    for m in _DOI_RE.finditer(text):
        cleaned = norm_doi(m.group(1).rstrip(".,;:)"))
        if cleaned and cleaned not in dois:
            dois.append(cleaned)
    arxivs = []
    for pat in (_ARXIV_PREFIXED, _ARXIV_BARE):
        for m in pat.finditer(text):
            cleaned = norm_arxiv(m.group(1))
            if cleaned and cleaned not in arxivs:
                arxivs.append(cleaned)
    return dois, arxivs


def parse_exclusion_file(path: Path) -> list[dict]:
    """Parse a JSON, Markdown, or plain-text paper list into exclusion records."""
    if not path.is_file():
        return []
    raw = path.read_text(encoding="utf-8", errors="replace")
    records: list[dict] = []

    if path.suffix.lower() == ".json":
        try:
            payload = json.loads(raw)
        except ValueError as exc:
            log.warning("Exclusion JSON invalid (%s): %s", path, exc)
            return []
        rows = payload.get("records") if isinstance(payload, dict) else payload
        if isinstance(rows, list):
            for item in rows:
                if isinstance(item, str):
                    dois, arxivs = _extract_ids_from_text(item)
                    if dois or arxivs:
                        for d in dois:
                            if rec := _record(doi=d):
                                records.append(rec)
                        for a in arxivs:
                            if rec := _record(arxiv_id=a):
                                records.append(rec)
                    elif title := _maybe_title(item):
                        if rec := _record(title=title):
                            records.append(rec)
                elif isinstance(item, dict):
                    rec = _record(
                        doi=item.get("doi"),
                        arxiv_id=item.get("arxiv_id"),
                        title=str(item.get("title") or ""),
                        title_hash_val=str(item.get("title_hash") or ""),
                    )
                    if rec:
                        records.append(rec)
        return records

    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or set(stripped) <= set("|-: "):
            continue
        dois, arxivs = _extract_ids_from_text(stripped)
        for d in dois:
            if rec := _record(doi=d):
                records.append(rec)
        for a in arxivs:
            if rec := _record(arxiv_id=a):
                records.append(rec)
        if stripped.startswith("|") and stripped.endswith("|"):
            for cell in stripped.strip("|").split("|"):
                if title := _maybe_title(cell):
                    if rec := _record(title=title):
                        records.append(rec)
        else:
            candidate = _LEADING_LIST.sub("", stripped)
            candidate = _DOI_RE.sub("", candidate)
            candidate = _ARXIV_PREFIXED.sub("", candidate)
            if title := _maybe_title(candidate):
                if rec := _record(title=title):
                    records.append(rec)
    return records


def scan_exclusion_dir(path: Path, *, max_files: int = 2000) -> list[dict]:
    """Extract arXiv IDs and normalized filename titles from a local PDF directory."""
    if not path.is_dir():
        return []
    records: list[dict] = []
    for idx, pdf_file in enumerate(sorted(path.rglob("*.pdf"))):
        if idx >= max_files:
            break
        stem = _TRAILING_PDF_HASH.sub("", pdf_file.stem).strip()
        dois, arxivs = _extract_ids_from_text(stem)
        for d in dois:
            if rec := _record(doi=d):
                records.append(rec)
        for a in arxivs:
            if rec := _record(arxiv_id=a):
                records.append(rec)
        cleaned = re.sub(r"[_\-]+", " ", stem).strip()
        if title := _maybe_title(cleaned):
            if rec := _record(title=title):
                records.append(rec)
    return records


def load_local_exclusions(cfg: dict, store=None) -> list[dict]:
    """Load deduplicated exclusion records from configured local files and PDF folders."""
    exc_cfg = cfg.get("exclusions") or {}
    if not isinstance(exc_cfg, dict):
        return []
    base_dir = store.data_dir.parent if store is not None else Path.cwd()

    def _resolve(raw_path: str) -> Path:
        p = Path(str(raw_path)).expanduser()
        return p if p.is_absolute() else (base_dir / p)

    out: list[dict] = []
    seen: set[tuple] = set()

    def _add(rows: list[dict]) -> None:
        for row in rows:
            key = (row.get("doi"), row.get("arxiv_id"), row.get("title_hash"))
            if key not in seen:
                seen.add(key)
                out.append(row)

    for raw in exc_cfg.get("files") or []:
        if not str(raw or "").strip():
            continue
        target = _resolve(raw)
        if not target.is_file():
            log.info("Exclusion file not found (skipped): %s", target)
            continue
        try:
            _add(parse_exclusion_file(target))
        except OSError as exc:
            log.warning("Failed to read exclusion file %s: %s", target, exc)

    for raw in exc_cfg.get("dirs") or []:
        if not str(raw or "").strip():
            continue
        target = _resolve(raw)
        if not target.is_dir():
            log.info("Exclusion directory not found (skipped): %s", target)
            continue
        try:
            _add(scan_exclusion_dir(target))
        except OSError as exc:
            log.warning("Failed to scan exclusion dir %s: %s", target, exc)

    return out
