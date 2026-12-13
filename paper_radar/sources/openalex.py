"""OpenAlex recall: per-topic search + journal (ISSN) feeds.

Without an API key OpenAlex shares a small daily budget per IP; set
OPENALEX_API_KEY (free at https://openalex.org/settings/api) for reliability.
"""
from __future__ import annotations

from datetime import date, timedelta
import logging
import re

from ..config_schema import aliased_value
from ..http import request
from ..issn import checked_issn
from ..models import Paper
from .base import Source

log = logging.getLogger("paper_radar")
API = "https://api.openalex.org/works"


def _abstract(inv: dict | None) -> str:
    if not inv:
        return ""
    pos = {}
    for w, idx in inv.items():
        for i in idx:
            pos[i] = w
    return " ".join(pos[i] for i in sorted(pos))


def _oa_pdf(w: dict) -> str | None:
    """OpenAlex `pdf_url` is a direct PDF even when the link has no `.pdf` suffix."""
    ordered = []
    best = (w.get("best_oa_location") or {}).get("pdf_url")
    if best:
        ordered.append(best)
    for loc in w.get("locations") or []:
        if loc.get("pdf_url"):
            ordered.append(loc["pdf_url"])
    for url in ordered:
        if url and str(url).lower().startswith(("http://", "https://")):
            return str(url).strip()
    return None


def _pdf_candidates(w: dict) -> list[str]:
    urls = []
    best = w.get("best_oa_location") or {}
    if best.get("pdf_url"):
        urls.append(best["pdf_url"])
    oa = w.get("open_access") or {}
    if oa.get("oa_url"):
        urls.append(oa["oa_url"])
    for loc in w.get("locations") or []:
        if loc.get("pdf_url"):
            urls.append(loc["pdf_url"])
    return urls


def _affiliations(w: dict) -> list[str]:
    names = []
    for a in w.get("authorships") or []:
        for inst in a.get("institutions") or []:
            name = inst.get("display_name")
            if name and name not in names:
                names.append(name)
    return names[:8]


def _to_paper(w: dict, src: str) -> Paper:
    doi = (w.get("doi") or "").replace("https://doi.org/", "") or None
    aid = None
    blob = " ".join(_pdf_candidates(w))
    for loc in w.get("locations") or []:
        blob += " " + (loc.get("landing_page_url") or "")
    m = re.search(r"arxiv\.org/(?:abs|pdf)/(\d{4}\.\d{4,5})", blob)
    if m:
        aid = m.group(1)
    if doi and doi.lower().startswith("10.48550/arxiv."):
        aid = aid or doi.split("arxiv.", 1)[-1].split("v")[0]
    venue = ((w.get("primary_location") or {}).get("source") or {}).get("display_name") or ""
    source_type = ((w.get("primary_location") or {}).get("source") or {}).get("type") or ""
    pdf = _oa_pdf(w)
    cites = w.get("cited_by_count")
    paper = Paper(
        title=w.get("title") or w.get("display_name") or "",
        openalex_id=w.get("id"), abstract_source="openalex",
        abstract=_abstract(w.get("abstract_inverted_index")),
        authors=[a["author"]["display_name"] for a in (w.get("authorships") or [])[:20] if a.get("author")],
        published=w.get("publication_date") or "",
        url=(w.get("primary_location") or {}).get("landing_page_url") or w.get("id", ""),
        arxiv_id=aid, doi=doi, venue=venue if "arxiv" not in venue.lower() else "",
        pdf_url=pdf, affiliations=_affiliations(w),
        citation_count=cites if isinstance(cites, int) else None,
        sources=[src],
    )
    if source_type:
        paper.signals["source_type"] = str(source_type)
    biblio = w.get("biblio") or {}
    if isinstance(biblio, dict):
        for field_name in ("volume", "issue"):
            if biblio.get(field_name):
                paper.signals[field_name] = str(biblio[field_name])
        first_page, last_page = biblio.get("first_page"), biblio.get("last_page")
        if first_page:
            paper.signals["pages"] = f"{first_page}-{last_page}" if last_page and last_page != first_page else str(first_page)
    return paper


class _OpenAlexBase(Source):
    def _params(self, extra: dict) -> dict:
        p = {"per_page": int(aliased_value(self.scfg, "per_query")), **extra}
        p["per_page"] = max(1, min(100, p["per_page"]))
        if self.scfg.get("api_key"):
            p["api_key"] = self.scfg["api_key"]
        if self.scfg.get("email"):
            p["mailto"] = self.scfg["email"]
        return p

    def _get(self, params: dict) -> list[dict] | None:
        # Preserve older 101–200 result settings with two supported pages.
        requested = min(200, int(aliased_value(self.scfg, "per_query")))
        if requested > 100 and "page" not in params and "per_page" not in params:
            first = self._get({**params, "page": 1})
            if first is None or len(first) < 100:
                return first
            second = self._get({**params, "page": 2})
            return (first + (second or []))[:requested]
        r = request("GET", API, params=self._params(params), timeout=25, retries=2, backoff=2)
        if r is None or r.status_code != 200:
            log.warning("OpenAlex failed: %s", None if r is None else r.status_code)
            return None
        try:
            return r.json().get("results", [])
        except ValueError:
            log.warning("OpenAlex returned non-JSON")
            return None


class OpenAlexSource(_OpenAlexBase):
    name = "openalex"

    def fetch(self, topics) -> list[Paper]:
        out, fails = [], 0
        limit = int(self.scfg.get("max_failures", 2))
        raw_issns = self.scfg.get("issns")
        if isinstance(raw_issns, dict):
            issns = [str(v).strip() for v in raw_issns.values() if str(v or "").strip()]
        elif isinstance(raw_issns, (list, tuple, set)):
            issns = [str(v).strip() for v in raw_issns if str(v or "").strip()]
        else:
            issns = []
        since = date.today() - timedelta(days=self.window_days())
        base_filter = f"from_publication_date:{since.isoformat()}"
        if issns:
            base_filter += f",primary_location.source.issn:{'|'.join(dict.fromkeys(issns))}"
        for t in topics.values():
            if fails >= limit:
                log.warning("OpenAlex: repeated failures, skipping remaining topics")
                break
            queries = [t.query or t.name, *list(getattr(t, "extra_queries", None) or [])]
            topic_failed = False
            for i, q in enumerate(queries):
                res = self._get({"search": q, "filter": base_filter,
                                 "sort": "relevance_score:desc"})
                if res is None:
                    # Only the primary query spends the failure budget. Extras are optional.
                    if i == 0:
                        topic_failed = True
                    continue
                out += [_to_paper(w, "openalex") for w in res if w.get("title")]
            if topic_failed:
                fails += 1
                continue
            fails = 0
        return out


class OpenAlexJournalSource(_OpenAlexBase):
    """New articles from target journals (by ISSN) — replaces fragile IEEE RSS."""

    name = "journals"

    def fetch(self, topics) -> list[Paper]:
        self.warnings = []
        self.pages = 0
        self.per_journal = {}
        issns = {}
        for name, value in self.scfg.get("issns", {}).items():
            issn = checked_issn(value)
            if not issn:
                self._warn(f"{name} 的 ISSN 格式或校验位错误，已跳过")
            else:
                issns[name] = issn
                self.per_journal[f"期刊:{name}"] = 0
        if not issns:
            self.failed = True
            self._warn("没有有效的订阅期刊")
            return []
        self.days_used = self.window_days(minimum=28 if self.cfg.get("_journal_backfill") else 7)
        since = (date.today() - timedelta(days=self.days_used)).isoformat()
        codes = "|".join(dict.fromkeys(issns.values()))
        flt = f"primary_location.source.issn:{codes},from_publication_date:{since}"
        keyed = bool(self.scfg.get("api_key"))
        cap = max(1, int(self.scfg.get("max_pages") or 10))
        out, cursor, scanned = [], "*", 0
        visited = set()
        for page in range(1, cap + 1):
            paging = {"cursor": cursor} if keyed else {"page": page}
            params = self._params({"filter": flt, "sort": "publication_date:desc", "per_page": 100, **paging})
            r = request("GET", API, params=params, timeout=25, retries=2, backoff=2)
            if r is None or r.status_code != 200:
                status = "请求失败" if r is None else f"HTTP {r.status_code}"
                self._warn(f"期刊第 {page} 页{status}，结果可能不完整")
                break
            try:
                js = r.json()
                items, meta = js["results"], js["meta"]
                if not isinstance(items, list) or not isinstance(meta, dict):
                    raise ValueError
            except (ValueError, KeyError, TypeError):
                self._warn(f"期刊第 {page} 页响应异常，结果可能不完整")
                break
            self.pages += 1
            scanned += len(items)
            for item in items:
                if not item.get("title"):
                    continue
                out.append(_to_paper(item, "journals"))
                loc = (item.get("primary_location") or {}).get("source") or {}
                codes_here = {checked_issn(v) for v in loc.get("issn") or []}
                for name, issn in issns.items():
                    if issn in codes_here:
                        self.per_journal[f"期刊:{name}"] += 1
            total = meta.get("count")
            known = isinstance(total, int)
            if known and scanned >= total:
                break
            visited.add(cursor)
            cursor = meta.get("next_cursor")
            if not known and (not items or (keyed and not cursor) or (not keyed and len(items) < 100)):
                break
            if not items or (keyed and (not cursor or cursor in visited)):
                self._warn(f"期刊分页提前中断，已读取 {scanned} 条")
                break
            if page == cap or (not keyed and page == 100):
                count = f"{scanned}/{total}" if known else str(scanned)
                self._warn(f"期刊达到 {page} 页上限，已读取 {count} 条。请提高页数上限或缩短回溯范围")
                break
        self.failed = self.pages == 0
        return out

    def _warn(self, message):
        self.warnings.append(message)
        log.warning("%s", message)
