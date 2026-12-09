"""Zotero Web API seeds and deduplication against local and cloud libraries."""
from __future__ import annotations

import logging
import re
from hashlib import sha256
from pathlib import Path
from urllib.parse import quote

from ..http import request
from ..models import arxiv_from_doi, norm_arxiv, norm_doi, norm_title
from ..state import read_state
from .base import InterestSource, Topic

log = logging.getLogger("paper_radar")
ARXIV_ID = r"\d{4}\.\d{4,5}|[a-z][a-z.\-]*/\d{7}"
ARXIV_RE = re.compile(rf"(?:arxiv\.org/(?:abs|pdf|html)/|\barxiv:\s*|^\s*)({ARXIV_ID})(?!\d)",
                      re.I | re.M)


def _web_rows(url: str, headers: dict) -> list[dict]:
    rows = []
    for _ in range(50):
        response = request("GET", url, headers=headers, params={"start": len(rows), "limit": 100},
                           timeout=15, retries=2, allow_redirects=False)
        if response is None or response.status_code != 200:
            status = response.status_code if response is not None else "unavailable"
            raise ValueError(f"Zotero {url.rsplit('/', 1)[-1]} request failed ({status})")
        page = response.json()
        if not isinstance(page, list) or any(not isinstance(row, dict) for row in page):
            raise ValueError("Zotero returned an invalid page")
        rows.extend(page[:100])
        total = response.headers.get("Total-Results")
        if not page or (len(rows) >= int(total) if total else len(page) < 100):
            break
    return rows


def _item_summary(data: dict) -> dict:
    meta = "\n".join(str(data.get(field) or "") for field in ("url", "extra", "archiveID", "repository"))
    extra_doi = re.search(r"^doi:\s*(10\.\S+)", meta, re.I | re.M)
    doi = norm_doi(data.get("DOI") or (extra_doi[1] if extra_doi else None))
    match = ARXIV_RE.search(meta)
    arxiv_id = arxiv_from_doi(doi) or (norm_arxiv(match[1]) if match else None)
    return {"title": data.get("title") or "", "abstract": (data.get("abstractNote") or "")[:500],
            "doi": doi, "arxiv_id": arxiv_id, "collections": data.get("collections") or []}


def fetch_web_library(zcfg: dict, store=None) -> dict:
    """Fetch a bounded library summary and reuse it for six hours when cached."""
    library_id, api_key = zcfg.get("library_id"), zcfg.get("api_key")
    if not (library_id and api_key):
        return {}
    library = "groups" if zcfg.get("library_type") in {"group", "groups"} else "users"
    url = f"https://api.zotero.org/{library}/{quote(str(library_id), safe='')}"
    key_hash = sha256(api_key.encode("utf-8")).hexdigest()
    cache_key = f"zotero:web:v3:{library}:{library_id}:{key_hash}"
    if store is not None:
        cached = store.cache_get(cache_key, max_age_days=0.25)
        if cached is not None:
            return cached
    headers = {"Zotero-API-Version": "3", "Zotero-API-Key": api_key}
    try:
        collections = {}
        for row in _web_rows(f"{url}/collections", headers):
            data = row.get("data")
            if not isinstance(data, dict):
                continue
            key = row.get("key") or data.get("key")
            if key and data.get("name"):
                collections[key] = data["name"]
        items = []
        for row in _web_rows(f"{url}/items/top", headers):
            data = row.get("data")
            if not isinstance(data, dict) or data.get("deleted"):
                continue
            if data.get("itemType") not in {"attachment", "note", "annotation"}:
                items.append(_item_summary(data))
    except ValueError as exc:
        log.warning("Zotero Web API unavailable: %s", exc)
        return {}
    summary = {"collections": collections, "items": items}
    if store is not None:
        store.cache_set(cache_key, summary)
    return summary


class ZoteroInterestSource(InterestSource):
    name = "zotero"

    def __init__(self, zcfg: dict, store=None):
        self.cfg = zcfg
        self.store = store

    def contribute(self, topics: dict[str, Topic]) -> None:
        positive = self.cfg.get("collection_map") or {}
        negative = self.cfg.get("negative_collection_map") or {}
        if not topics or not (positive or negative):
            return
        library = fetch_web_library(self.cfg, self.store)
        collections = library.get("collections", {})
        for item in library.get("items", []):
            ref = None
            if doi := item["doi"]:
                ref = f"DOI:{doi}"
            elif aid := item["arxiv_id"]:
                ref = f"ARXIV:{aid}"
            text = ". ".join(part for part in (item["title"], item["abstract"]) if part)
            for mapping, is_negative in ((positive, False), (negative, True)):
                targets = {mapping.get(collections.get(key)) or mapping.get(key) for key in item["collections"]}
                for target in targets:
                    topic = topics.get(target)
                    if topic is None:
                        continue
                    ids, texts = ((topic.negative_ids, topic.negative_texts) if is_negative
                                  else (topic.positive_ids, topic.positive_texts))
                    if ref and ref not in ids:
                        ids.append(ref)
                    if text and text not in texts:
                        texts.append(text)


def title_hash(title: str) -> str:
    """Match local titles without publishing the Zotero library's raw titles."""
    normalized = norm_title(title)
    return sha256(normalized.encode("utf-8")).hexdigest() if normalized else ""


class ManifestInterestSource(InterestSource):
    name = "zotero-manifest"

    def __init__(self, manifest):
        self.manifest = manifest

    def contribute(self, topics):
        for field, target in (("seeds", "positive_ids"), ("negative_seeds", "negative_ids")):
            for topic_id, refs in (self.manifest.get(field) or {}).items():
                if topic_id in topics:
                    getattr(topics[topic_id], target).extend(refs)


def load_local_manifest(cfg, store):
    zcfg = cfg.get("zotero") or {}
    if not (zcfg.get("manifest") or {}).get("enabled", True):
        return {}
    if configured := zcfg.get("manifest_path"):
        path = Path(configured).expanduser()
        if store is not None and not path.is_absolute():
            path = store.data_dir.parent / path
    elif store is not None:
        path = store.data_dir / "zotero_manifest.json"
    else:
        return {}
    try:
        manifest = read_state(path)
        if not isinstance(manifest, dict):
            raise ValueError(f"Expected a manifest object in {path}")
        return manifest
    except (OSError, ValueError) as exc:
        log.warning("Zotero manifest unavailable: %s", exc)
        return {}


def load_manifest(cfg, store):
    from .exclude_source import load_local_exclusions

    manifest = load_local_manifest(cfg, store)
    zcfg = cfg.get("zotero") or {}
    fields = ("doi", "arxiv_id", "title_hash")
    records = list(manifest.get("records") or [])
    seen = {tuple(record.get(field) for field in fields) for record in records}

    def _append_rows(rows):
        for row in rows:
            identifiers = tuple(row.get(field) for field in fields)
            if any(identifiers) and identifiers not in seen:
                records.append({field: value for field, value in zip(fields, identifiers) if value})
                seen.add(identifiers)

    if (zcfg.get("enabled") and zcfg.get("library_id") and zcfg.get("api_key")
            and zcfg.get("dedup_enabled", True)):
        library = fetch_web_library(zcfg, store)
        if library:
            _append_rows([
                {"doi": item["doi"], "arxiv_id": item["arxiv_id"], "title_hash": title_hash(item["title"]) or None}
                for item in library.get("items", [])
            ])
    local_rows = load_local_exclusions(cfg, store)
    if local_rows:
        _append_rows(local_rows)
    return {**manifest, "records": records} if records else manifest


def excluded(papers, manifest):
    identifiers = {field: {r[field] for r in manifest.get("records", []) if r.get(field)}
                   for field in ("doi", "arxiv_id", "title_hash")}
    return [p for p in papers if p.doi not in identifiers["doi"] and p.arxiv_id not in identifiers["arxiv_id"]
            and title_hash(p.title) not in identifiers["title_hash"]]
