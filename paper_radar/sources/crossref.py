"""Crossref targeted journal recall with OpenAlex single-DOI abstract restoration.

Crossref's ``filter=from-pub-date:...,issn:...`` provides hard journal ISSN
filtering without OpenAlex full-text search rate limits. For matched DOIs whose
Crossref record omits an abstract or open-access PDF link, this module queries
OpenAlex's single-work DOI endpoint (``/works/doi:<doi>``) to reconstruct the
abstract from ``abstract_inverted_index`` and collect OA PDF locations.
"""
from __future__ import annotations

import html
import logging
import re
from datetime import date, timedelta
from urllib.parse import quote

from ..http import request
from ..models import Paper, norm_doi, norm_openalex, norm_title
from .base import Source
from .deepseek_search import biblio_from_crossref
from .openalex import API as OPENALEX_API, _abstract, _affiliations, _oa_pdf, _pdf_candidates

log = logging.getLogger("paper_radar")

API = "https://api.crossref.org/works"
_ISSN_RE = re.compile(r"^(\d{4})-?(\d{3}[\dXx])$")
_JATS_TAG = re.compile(r"<[^>]+>")
_LEADING_ABSTRACT = re.compile(r"^\s*abstract\s*[:.\-]?\s*", re.I)


def normalize_issn(value: str | None) -> str | None:
    """Normalize an ISSN to ``XXXX-XXXX`` (uppercase X), or return None."""
    raw = str(value or "").strip()
    m = _ISSN_RE.fullmatch(raw)
    if not m:
        return None
    return f"{m.group(1)}-{m.group(2).upper()}"


def collect_issns(raw) -> list[str]:
    """Extract deduplicated normalized ISSNs from a dict, list, or comma/newline string."""
    if not raw:
        return []
    if isinstance(raw, dict):
        items = list(raw.values())
    elif isinstance(raw, (list, tuple, set)):
        items = list(raw)
    elif isinstance(raw, str):
        items = re.split(r"[\s,;]+", raw)
    else:
        return []
    out: list[str] = []
    for item in items:
        norm = normalize_issn(item)
        if norm and norm not in out:
            out.append(norm)
    return out


def strip_jats(raw: str | None) -> str:
    """Strip JATS/HTML markup from Crossref abstract fields."""
    if not raw:
        return ""
    text = _JATS_TAG.sub(" ", str(raw))
    text = html.unescape(text)
    text = " ".join(text.split())
    return _LEADING_ABSTRACT.sub("", text).strip()


def crossref_item_to_paper(item: dict, source: str = "crossref") -> Paper | None:
    """Convert one Crossref work item into a Paper."""
    if not isinstance(item, dict):
        return None
    title = " ".join(str(t) for t in (item.get("title") or []) if t).strip()
    if not title:
        return None
    info = biblio_from_crossref(item)
    doi = info.get("doi") or norm_doi(item.get("DOI"))
    abstract = strip_jats(item.get("abstract"))
    cites = item.get("is-referenced-by-count")
    url = str(item.get("URL") or "").strip() or (f"https://doi.org/{doi}" if doi else "")
    paper = Paper(
        title=title,
        abstract=abstract,
        abstract_source="crossref" if abstract else "",
        authors=info.get("authors") or [],
        published=info.get("published") or "",
        url=url,
        doi=doi,
        venue=info.get("venue") or "",
        citation_count=cites if isinstance(cites, int) else None,
        sources=[source],
    )
    if cr_type := str(item.get("type") or "").strip():
        paper.signals["crossref_type"] = cr_type
    if volume := str(item.get("volume") or "").strip():
        paper.signals["volume"] = volume
    if issue := str(item.get("issue") or "").strip():
        paper.signals["issue"] = issue
    pages = str(item.get("page") or item.get("article-number") or "").strip()
    if pages:
        paper.signals["pages"] = pages
    issns = collect_issns(item.get("ISSN"))
    if issns:
        paper.signals["issns"] = issns
    return paper


def enrich_from_openalex_doi(paper: Paper, cfg: dict | None = None) -> bool:
    """Fill missing abstract, OA PDF, affiliations, and source type via OpenAlex DOI GET."""
    doi = norm_doi(paper.doi)
    if not doi:
        return False
    oa_cfg = ((cfg or {}).get("sources") or {}).get("openalex") or {}
    params: dict[str, str] = {}
    if oa_cfg.get("api_key"):
        params["api_key"] = str(oa_cfg["api_key"])
    if oa_cfg.get("email"):
        params["mailto"] = str(oa_cfg["email"])
    r = request(
        "GET",
        f"{OPENALEX_API}/doi:{quote(doi, safe='/')}",
        params=params or None,
        timeout=20,
        retries=1,
        backoff=1,
    )
    if r is None or r.status_code != 200:
        return False
    try:
        work = r.json()
    except ValueError:
        return False
    if not isinstance(work, dict):
        return False

    changed = False
    if not paper.openalex_id and (oid := norm_openalex(work.get("id"))):
        paper.openalex_id = oid
        changed = True
    abstract = _abstract(work.get("abstract_inverted_index"))
    if abstract and (not paper.abstract or len(abstract) > len(paper.abstract)):
        paper.abstract = abstract
        paper.abstract_source = "openalex"
        changed = True
    pdf = _oa_pdf(work)
    if pdf and not paper.pdf_url:
        paper.pdf_url = pdf
        changed = True
    if not paper.arxiv_id:
        blob = " ".join(_pdf_candidates(work))
        for loc in work.get("locations") or []:
            if isinstance(loc, dict):
                blob += " " + str(loc.get("landing_page_url") or "")
        m = re.search(r"arxiv\.org/(?:abs|pdf)/(\d{4}\.\d{4,5})", blob, re.I)
        if m:
            paper.arxiv_id = m.group(1)
            changed = True
    if not paper.affiliations and (affs := _affiliations(work)):
        paper.affiliations = affs
        changed = True
    cites = work.get("cited_by_count")
    if isinstance(cites, int) and (paper.citation_count is None or cites > paper.citation_count):
        paper.citation_count = cites
        changed = True
    src = (work.get("primary_location") or {}).get("source") or {}
    if isinstance(src, dict):
        if stype := str(src.get("type") or "").strip():
            paper.signals["source_type"] = stype
        if sname := str(src.get("display_name") or "").strip():
            if not paper.venue and "arxiv" not in sname.lower():
                paper.venue = sname
                changed = True
    return changed


class CrossrefJournalSource(Source):
    """Targeted scholarly recall via Crossref (supports hard ISSN filtering)."""

    name = "crossref"

    def _headers(self) -> dict[str, str]:
        email = (
            self.scfg.get("email")
            or ((self.cfg.get("sources") or {}).get("openalex") or {}).get("email")
            or ""
        ).strip()
        agent = f"paper-radar/1.0 (mailto:{email})" if email else "paper-radar/1.0"
        return {"User-Agent": agent}

    def _issns(self) -> list[str]:
        direct = collect_issns(self.scfg.get("issns"))
        if direct:
            return direct
        if self.scfg.get("use_configured_journals"):
            journal_issns = ((self.cfg.get("sources") or {}).get("journals") or {}).get("issns")
            return collect_issns(journal_issns)
        return []

    def fetch(self, topics) -> list[Paper]:
        issns = self._issns()
        rows = max(1, min(50, int(self.scfg.get("per_query", 15))))
        enrich_limit = max(0, int(self.scfg.get("enrich_limit", 24)))
        days = self.window_days()
        if self.scfg.get("use_configured_journals") and not self.scfg.get("issns") and issns:
            journal_cfg = self.cfg["sources"]["journals"]
            days = max(days, 7, int(journal_cfg.get("lookback_days") or 0),
                       28 if self.cfg.get("_journal_backfill") else 0)
        since = date.today() - timedelta(days=days)
        filter_parts = [f"from-pub-date:{since.isoformat()}"]
        filter_parts.extend(f"issn:{issn}" for issn in issns)
        flt = ",".join(filter_parts)

        out: list[Paper] = []
        seen: set[str] = set()
        for t in topics.values():
            queries = [t.query or t.name, *list(getattr(t, "extra_queries", None) or [])]
            for q in queries:
                q = " ".join(str(q or "").split())
                if not q:
                    continue
                r = request(
                    "GET",
                    API,
                    params={"query": q, "filter": flt, "rows": rows},
                    headers=self._headers(),
                    timeout=25,
                    retries=2,
                    backoff=2,
                )
                if r is None or r.status_code != 200:
                    log.warning("Crossref failed: %s", None if r is None else r.status_code)
                    continue
                try:
                    items = (r.json().get("message") or {}).get("items") or []
                except ValueError:
                    log.warning("Crossref returned non-JSON")
                    continue
                for item in items:
                    paper = crossref_item_to_paper(item, "crossref")
                    if paper is None:
                        continue
                    dedup_key = paper.doi or norm_title(paper.title)
                    if not dedup_key or dedup_key in seen:
                        continue
                    seen.add(dedup_key)
                    out.append(paper)

        enriched = 0
        for paper in out:
            if enriched >= enrich_limit:
                break
            if not paper.doi:
                continue
            if paper.abstract and paper.pdf_url:
                continue
            enriched += 1
            try:
                enrich_from_openalex_doi(paper, self.cfg)
            except Exception as exc:  # noqa: BLE001
                log.info("OpenAlex DOI enrich skipped for %s: %s", paper.doi, exc)
        return out


def restore_abstracts(papers: list[Paper], minimum: int, limit: int = 20) -> int:
    """One bounded Crossref batch, matched strictly by DOI after history dedup."""
    wanted = {}
    for paper in sorted(papers, key=lambda p: "journals" not in p.sources):
        if len(wanted) >= min(limit, 20):
            break
        if len(paper.abstract or "") >= minimum or not {"journals", "openalex"}.intersection(paper.sources):
            continue
        doi = norm_doi(paper.doi)
        if doi and doi.startswith("10.") and "," not in doi and len(doi) <= 150:
            wanted[doi] = paper
    if not wanted:
        return 0
    params = {"filter": ",".join(f"doi:{d}" for d in wanted), "rows": len(wanted), "select": "DOI,abstract"}
    r = request("GET", API, params=params, timeout=10, retries=1)
    if r is None or r.status_code != 200:
        log.warning("Crossref 摘要补全请求失败")
        return 0
    restored = 0
    try:
        for item in r.json()["message"]["items"]:
            paper = wanted.get(norm_doi(item.get("DOI")))
            abstract = strip_jats(item.get("abstract"))
            if paper and len(abstract) >= minimum and len(paper.abstract or "") < minimum:
                paper.abstract = abstract
                paper.abstract_source = "crossref"
                restored += 1
    except (ValueError, KeyError, TypeError, AttributeError):
        log.warning("Crossref 摘要响应异常")
    return restored
