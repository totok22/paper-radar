"""Track citations and identify formal publications of watched preprints."""
from __future__ import annotations

import logging
import re
from datetime import date, timedelta
from urllib.parse import quote

from ..dedup import dedup
from ..http import request
from ..models import Paper, arxiv_from_doi, norm_arxiv, norm_doi, norm_openalex, norm_title
from ..s2 import get_client
from ..store import now
from .deepseek_search import biblio_from_crossref, parse_arxiv_atom, titles_match
from .openalex import API as OPENALEX, _to_paper
from .semantic_scholar import FIELDS, s2_to_paper

log = logging.getLogger("paper_radar")
S2 = "https://api.semanticscholar.org/graph/v1"
CROSSREF = "https://api.crossref.org/works"
ARXIV = "https://export.arxiv.org/api/query"
_ARXIV = re.compile(r"(?:[a-z.\-]+/\d{7}|\d{4}\.\d{4,5})", re.I)
_DOI = re.compile(r"10\.\d{4,9}/[^\s]+", re.I)
_AUTHOR = re.compile(r"(?:A\d+|OPENALEX:A\d+|S2:\d+|(?:ORCID:)?\d{4}-\d{4}-\d{4}-\d{3}[\dX])", re.I)


def author_id(value: str) -> str:
    value = re.sub(r"^https?://(?:openalex\.org|orcid\.org)/", "", value.strip(), flags=re.I)
    if not _AUTHOR.fullmatch(value):
        raise ValueError("作者请输入 OpenAlex Author ID、S2:作者ID 或 ORCID")
    return value.upper().removeprefix("OPENALEX:").removeprefix("ORCID:")


def paper_entry(value) -> dict:
    if isinstance(value, str):
        raw = value.strip()
        if raw.startswith("title:"):
            return {"title": raw[6:].strip()}
        value = {"doi": raw} if _DOI.fullmatch(norm_doi(raw) or "") else (
            {"arxiv_id": raw} if _ARXIV.fullmatch(norm_arxiv(raw) or "") else
            {"openalex_id": raw} if norm_openalex(raw) else {"title": raw})
    if not isinstance(value, dict):
        raise ValueError("论文须提供 DOI、arXiv ID、OpenAlex ID 或标题")
    doi, aid, oid = (norm_doi(value.get("doi")), norm_arxiv(value.get("arxiv_id")),
                     norm_openalex(value.get("openalex_id")))
    if (doi and not _DOI.fullmatch(doi)) or (aid and not _ARXIV.fullmatch(aid)):
        raise ValueError("DOI 或 arXiv ID 格式无效")
    if value.get("openalex_id") and not oid:
        raise ValueError("OpenAlex Work ID 格式无效")
    aid = aid or arxiv_from_doi(doi)
    title = str(value.get("title") or "").strip()
    if not any((title, doi, aid, oid)):
        raise ValueError("追踪论文缺少标识与标题")
    return {k: v for k, v in {"title": title, "doi": doi, "arxiv_id": aid, "openalex_id": oid}.items() if v}


def entry_key(entry: dict) -> str:
    for field, prefix in (("arxiv_id", "arxiv:"), ("doi", "doi:"), ("openalex_id", "openalex:")):
        if entry.get(field):
            return prefix + entry[field]
    return "title:" + norm_title(entry.get("title", ""))


def watch_entries(cfg, store):
    setting = cfg.get("watchlist", {})
    entries = {}
    for row in setting.get("papers", []):
        entry = paper_entry(row)
        entries[entry_key(entry)] = entry
    for feedback in reversed(store.feedback_rows()):
        if feedback["label"] <= 0:
            continue
        key = feedback["key"]
        pushed = store.find_pushed(key)
        entry = paper_entry({**(pushed[0] if pushed else paper_entry(key)), "title": feedback["title"]})
        entries.setdefault(entry_key(entry), entry)
    return [{"key": key, **row} for key, row in entries.items()]


def _json(response):
    if response is None or response.status_code != 200:
        return {}
    try:
        data = response.json()
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def crossref(doi):
    return _json(request("GET", f"{CROSSREF}/{quote(doi, safe='/')}", timeout=12, retries=1)).get("message") or {}


def _openalex(cfg, suffix="", **params):
    options = (cfg.get("sources") or {}).get("openalex") or {}
    if options.get("api_key"):
        params["api_key"] = options["api_key"]
    if options.get("email"):
        params["mailto"] = options["email"]
    return _json(request("GET", OPENALEX + suffix, params=params, timeout=12, retries=1))


def _arxiv_meta(aid):
    response = request("GET", ARXIV, params={"id_list": aid}, timeout=12, retries=1)
    if response is None or response.status_code != 200:
        return {}
    return parse_arxiv_atom(response.text).get(aid) or {}


def _author_overlap(left, right):
    a, b = [norm_title(name) for name in left], [norm_title(name) for name in right]
    return bool(set(a) & set(b) or {name.split()[-1] for name in a if name} &
                {name.split()[-1] for name in b if name})


def _version(message):
    info = biblio_from_crossref(message)
    return {"doi": info["doi"], "venue": info["venue"], "title": (message.get("title") or [""])[0],
            "volume": message.get("volume", ""), "issue": message.get("issue", ""),
            "pages": message.get("page") or message.get("article-number") or "",
            "year": info["published"][:4], "checked_at": now()}


def find_version(cfg, entry):
    aid = entry.get("arxiv_id")
    if not aid:
        return None
    preprint = _arxiv_meta(aid)
    arxiv_doi = f"10.48550/arxiv.{aid}"
    source = crossref(arxiv_doi)
    related = (source.get("relation") or {}).get("is-preprint-of") or []
    declared = [r["id"] for r in related if r.get("id-type") == "doi" and r.get("id")]
    if doi := norm_doi(preprint.get("doi") or entry.get("doi")):
        if doi != arxiv_doi:
            declared.insert(0, doi)
    for doi in dict.fromkeys(declared):
        result = crossref(doi)
        if result.get("type") in {"journal-article", "proceedings-article"}:
            return _version(result)
    title = preprint.get("title") or entry.get("title")
    authors = preprint.get("authors") or []
    if not title or not authors:
        return None
    works = _openalex(cfg, search=title, per_page=5).get("results") or []
    for work in works:
        p = _to_paper(work, "openalex")
        if p.doi and p.doi != arxiv_doi and p.venue and work.get("type") == "article":
            if titles_match(title, p.title, 0.94) and _author_overlap(authors, p.authors):
                result = crossref(p.doi)
                if result:
                    return _version(result)
    data = _json(request("GET", CROSSREF, params={"query.bibliographic": title, "rows": 5,
                                                 "filter": "type:journal-article"}, timeout=12, retries=1))
    for result in (data.get("message") or {}).get("items", []):
        if titles_match(title, (result.get("title") or [""])[0], 0.94):
            if _author_overlap(authors, biblio_from_crossref(result)["authors"]):
                return _version(result)
    return None


def _references(entry, version):
    refs = []
    if aid := entry.get("arxiv_id"):
        refs.append(f"ARXIV:{aid}")
    for doi in dict.fromkeys((entry.get("doi"), (version or {}).get("doi"))):
        if doi and not arxiv_from_doi(doi):
            refs.append(f"DOI:{doi}")
    return refs


def _s2_edges(client, ref, relation, since, *, pages=2):
    output = []
    for page in range(pages):
        response = client.request("GET", f"{S2}/paper/{quote(ref, safe=':')}/{relation}",
                                  params={"fields": FIELDS + ",contexts,intents,isInfluential,year",
                                          "limit": 100, "offset": page * 100},
                                  retries=1, timeout=10)
        data = _json(response)
        for edge in data.get("data") or []:
            item = edge.get("citingPaper" if relation == "citations" else "citedPaper") or {}
            if not item.get("title"):
                continue
            year = str(item.get("year") or "")[:4]
            if since and (item.get("publicationDate") or (year + "-12-31" if year else "")) < since:
                continue
            paper = s2_to_paper(item, "citations")
            output.append((paper, {"contexts": edge.get("contexts") or [], "intents": edge.get("intents") or [],
                                   "influential": bool(edge.get("isInfluential")), "source": "semantic_scholar"}))
        if not data.get("next"):
            break
    return output


def _work_ids(cfg, entry, version):
    result = [entry.get("openalex_id")]
    for ref in _references(entry, version):
        doi = ref[4:] if ref.startswith("DOI:") else "10.48550/arxiv." + ref[6:]
        work = _openalex(cfg, "/doi:" + quote(doi, safe="/"), select="id")
        result.append(norm_openalex(work.get("id")))
    return list(dict.fromkeys(work_id for work_id in result if work_id))


def citation_papers(cfg, entry, version=None, since="", relation="citations"):
    opts = (cfg.get("sources") or {}).get("semantic_scholar") or {}
    client = get_client(opts.get("api_key") or "")
    rows = []
    source_entry = entry
    if not _references(entry, version) and not entry.get("openalex_id") and entry.get("title"):
        works = _openalex(cfg, search=entry["title"], per_page=5).get("results") or []
        for item in works:
            paper = _to_paper(item, "openalex")
            if norm_title(paper.title) == norm_title(entry["title"]):
                source_entry = {**entry, "doi": paper.doi, "openalex_id": paper.openalex_id}
                break
    for ref in _references(source_entry, version):
        rows += _s2_edges(client, ref, relation, since)
    for oid in _work_ids(cfg, source_entry, version):
        if relation == "references":
            work_ids = _openalex(cfg, f"/{oid}", select="referenced_works").get("referenced_works") or []
            ids = "|".join(filter(None, (norm_openalex(v) for v in work_ids[:50])))
            if not ids:
                continue
            filters = "openalex_id:" + ids
        else:
            filters = "cites:" + oid + (",from_publication_date:" + since if since else "")
        works = _openalex(cfg, filter=filters, sort="publication_date:desc", per_page=50).get("results", [])
        rows += [(_to_paper(w, "citations"), {"source": "openalex"}) for w in works or []]
    context = {}
    for paper, evidence in rows:
        old = context.setdefault(norm_title(paper.title), {"contexts": [], "intents": [], "influential": False})
        for field in ("contexts", "intents"):
            old[field] = list(dict.fromkeys([*old[field], *evidence.get(field, [])]))
        old["influential"] |= evidence.get("influential", False)
    result = dedup([p for p, _ in rows], fuzzy=1)
    for p in result:
        evidence = context.get(norm_title(p.title), {})
        p.signals["citation_context"] = [{**evidence, "seed": entry.get("title") or entry_key(entry),
                                          "seed_key": entry_key(entry)}]
    return result


def author_papers(cfg, author, since):
    if author.startswith("S2:"):
        opts = (cfg.get("sources") or {}).get("semantic_scholar") or {}
        client = get_client(opts.get("api_key") or "")
        data = _json(client.request("GET", f"{S2}/author/{author[3:]}/papers", retries=1, timeout=10,
                                    params={"fields": FIELDS + ",year", "limit": 100}))
        return [s2_to_paper(row, "citations") for row in (data.get("data") or [])
                if (row.get("publicationDate") or f"{row.get('year') or 0}-12-31") >= since]
    field = "author.id" if author.startswith("A") else "author.orcid"
    value = author if field == "author.id" else "https://orcid.org/" + author
    works = _openalex(cfg, filter=f"{field}:{value},from_publication_date:{since}", per_page=50).get("results", [])
    return [_to_paper(w, "citations") for w in works or []]


def refresh(cfg, store, *, key=None, dry_run=False, update_versions=True, scan_citations=True):
    opts = cfg.get("watchlist") or {}
    if not opts.get("enabled", bool(opts)) and not key:
        return [], {}
    entries = watch_entries(cfg, store)
    if key:
        entries = [row for row in entries if row["key"] == key or key in
                   {row.get("arxiv_id"), row.get("doi"), row.get("openalex_id")}]
        if not entries:
            raise ValueError("追踪清单中找不到该论文")
    else:
        entries = entries[:int(opts.get("max_seeds_per_run", 5))]
    versions, changes, papers = store.versions(), {}, []
    since = (date.today() - timedelta(days=int(cfg.get("lookback_days", 3)))).isoformat()
    for entry in entries:
        aid = entry.get("arxiv_id")
        version = versions.get(aid)
        if aid and not version and update_versions:
            version = find_version(cfg, entry)
            if version:
                changes[aid] = version
        if scan_citations:
            got = citation_papers(cfg, entry, version, since=since)
            if not dry_run:
                cached = store.cache_get("citations:" + entry["key"]) or []
                rows = {row["key"]: row for row in cached}
                for p in got:
                    rows[p.key] = {"key": p.key, "title": p.title, "doi": p.doi, "url": p.link,
                                   "published": p.published, **p.signals["citation_context"][0]}
                store.cache_set("citations:" + entry["key"],
                                sorted(rows.values(), key=lambda r: r["published"], reverse=True)[:100])
            papers.extend(got)
    authors = [author_id(a) for a in opts.get("authors", [])]
    if scan_citations and not key:
        for author in authors[:int(opts.get("max_authors_per_run", 3))]:
            papers.extend(author_papers(cfg, author, since))
    if changes and not dry_run:
        store.merge("versions.json", changes)
    return papers, changes
