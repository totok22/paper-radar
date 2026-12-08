"""Enrich seed text from scholarly metadata, with a bounded fallback."""
from __future__ import annotations

import logging

from ..s2 import get_client

log = logging.getLogger("paper_radar")


def _fallback(ref, cfg):
    from urllib.parse import quote
    from ..sources.citations import _arxiv_meta, _openalex, crossref
    from ..sources.openalex import _abstract

    prefix, _, value = ref.partition(":")
    if prefix.upper() == "ARXIV":
        return _arxiv_meta(value)
    if prefix.upper() != "DOI":
        return {}
    work = _openalex(cfg, "/doi:" + quote(value, safe="/"), select="title,abstract_inverted_index")
    if work.get("title"):
        return {"title": work["title"], "abstract": _abstract(work.get("abstract_inverted_index"))}
    record = crossref(value)
    return {"title": (record.get("title") or [""])[0]}


def enrich_seed_texts(topics, store, api_key: str = "", cfg=None) -> int:
    refs = sorted({r for t in topics.values() for r in t.positive_ids + t.negative_ids})
    cache = {r: store.cache_get(f"seed:{r}") for r in refs}
    missing = [r for r, v in cache.items() if v is None]
    if missing:
        client = get_client(api_key)
        rows = client.paper_batch(missing, "title,abstract")
        # paper_batch dedupes ids; map back by the deduped order it returns.
        # It returns one row per unique id, in first-seen order.
        unique = list(dict.fromkeys(missing))
        if len(rows) == len(unique) and any(rows):
            for ref, d in zip(unique, rows):
                if not d:
                    continue
                v = f"{d.get('title') or ''}. {d.get('abstract') or ''}"
                store.cache_set(f"seed:{ref}", v)
                cache[ref] = v
        elif not any(rows):
            log.warning("S2 seed enrichment unavailable; using arXiv, OpenAlex and Crossref")
            for ref in missing[:int((cfg or {}).get("seed_fallback_limit", 6))]:
                d = _fallback(ref, cfg or {})
                if not d.get("title"):
                    continue
                text = f"{d['title']}. {d.get('abstract') or ''}"
                store.cache_set(f"seed:{ref}", text)
                cache[ref] = text
    n = 0
    for t in topics.values():
        for refs, texts in ((t.positive_ids, t.positive_texts), (t.negative_ids, t.negative_texts)):
            for ref in refs:
                if (text := (cache.get(ref) or "")[:1500]) and text not in texts:
                    texts.append(text)
                    n += 1
    return n
