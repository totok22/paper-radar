"""Normalize + dedup across arXiv ID / DOI / fuzzy title, and drop already-pushed."""
from __future__ import annotations

from difflib import SequenceMatcher

from .models import Paper, arxiv_from_doi, norm_arxiv, norm_doi, norm_title
from .pdf import annotate_local, looks_like_pdf


def _prefer_pdf(a: str | None, b: str | None) -> str | None:
    if looks_like_pdf(a) and not looks_like_pdf(b):
        return a
    if looks_like_pdf(b) and not looks_like_pdf(a):
        return b
    return a or b


def _merge(a: Paper, b: Paper) -> Paper:
    for f in ("venue", "comments", "doi", "arxiv_id", "s2_id", "published", "url", "code_url", "openalex_id"):
        va, vb = getattr(a, f), getattr(b, f)
        if not va:
            setattr(a, f, vb)
    def abstract_priority(paper):
        return (bool(paper.abstract), paper.abstract_source != "search_summary", len(paper.abstract))
    if abstract_priority(b) > abstract_priority(a):
        a.abstract, a.abstract_source = b.abstract, b.abstract_source
    a.signals = {**b.signals, **a.signals}
    a.pdf_url = _prefer_pdf(a.pdf_url, b.pdf_url)
    a.authors = a.authors or b.authors
    if len(b.affiliations) > len(a.affiliations):
        a.affiliations = b.affiliations
    if b.citation_count and (not a.citation_count or b.citation_count > a.citation_count):
        a.citation_count = b.citation_count
    a.categories = list(dict.fromkeys(a.categories + b.categories))
    a.sources = list(dict.fromkeys(a.sources + b.sources))
    return a


def _ids(p: Paper) -> list[str]:
    ids: list[str] = []
    aid = norm_arxiv(p.arxiv_id) or arxiv_from_doi(p.doi)
    if aid:
        p.arxiv_id = aid
        ids.append(f"arxiv:{aid}")
    doi = norm_doi(p.doi)
    if doi:
        p.doi = doi
        ids.append(f"doi:{doi}")
    if p.openalex_id:
        ids.append(f"openalex:{p.openalex_id}")
    return ids


def dedup(papers: list[Paper], seen_keys: set[str] = frozenset(), seen_titles: set[str] = frozenset(),
          fuzzy: float = 0.93) -> list[Paper]:
    by_id: dict[str, int] = {}
    titles: dict[str, int] = {}
    candidates: list[tuple[Paper, str, list[str]]] = []
    parents: list[int] = []

    def root(index: int) -> int:
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    for p in papers:
        nt = norm_title(p.title)
        cjk = sum("\u3400" <= c <= "\u9fff" for c in nt)
        if not nt or (len(nt) < 8 and cjk < 3):
            continue
        ids = _ids(p)
        index = len(candidates)
        candidates.append((p, nt, ids))
        parents.append(index)
        hits = [by_id[i] for i in ids if i in by_id]
        if nt in titles:
            hits.append(titles[nt])
        elif not hits and fuzzy < 1 and len(nt) >= 12:
            for title, match in titles.items():
                if title[:12] == nt[:12] and SequenceMatcher(None, nt, title).ratio() >= fuzzy:
                    hits.append(match)
                    break
        if hits:
            roots = {root(i) for i in hits}
            first = min(roots)
            for other in roots | {index}:
                parents[other] = first
        titles[nt] = index
        by_id.update(dict.fromkeys(ids, index))

    merged: dict[int, Paper] = {}
    seen: set[int] = set()
    for index, (p, title, ids) in enumerate(candidates):
        group = root(index)
        if p.key in seen_keys or seen_keys.intersection(ids) or title in seen_titles:
            seen.add(group)
        if group in merged:
            _merge(merged[group], p)
        else:
            merged[group] = p
    kept = [paper for group, paper in merged.items() if group not in seen]
    for paper in kept:
        annotate_local(paper)
    return kept
