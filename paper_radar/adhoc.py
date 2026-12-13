"""Search one research topic without updating subscriptions or push history."""
from __future__ import annotations

import re
from copy import deepcopy
from datetime import date, timedelta
from math import log10

from .dedup import dedup
from .interests.base import Topic
from .interests.seeds import enrich_seed_texts
from .interests.zotero_source import excluded, load_manifest
from .models import Paper, norm_arxiv, norm_doi
from .pdf import resolve_pdfs
from .rank import signals as sig
from .rank.llm import LLMReviewer, fill_heuristic_text
from .rank.score import final_scores, mmr_select, prefilter
from .sources import REGISTRY
from .sources.arxiv import ArxivSource
from .sources.citations import _work_ids, apply_publication_status, classify_publication_status, paper_entry, verify_papers_status
from .sources.crossref import CrossrefJournalSource, collect_issns, normalize_issn
from .sources.openalex import OpenAlexSource, _to_paper
from .validate import ConfigError

TOPIC_ID = "adhoc"
DIRECTION = "主动检索"
_PRESET_DAYS = {"latest": 14, "survey": 365, "seeds": 365, "classic": 1825}
_MAX_DAYS = 3650
_SOURCES = ("arxiv", "openalex", "crossref", "semantic_scholar", "deepseek_search")
_PUB_TIERS = ("published", "early_access", "accepted", "preprint")
_ARXIV_ID = re.compile(r"(?:\d{4}\.\d{4,5}|[a-z][a-z.\-]*/\d{7})", re.I)
_DOI = re.compile(r"10\.\d{4,9}/\S+", re.I)
_SEARCH_TERMS = re.compile(r'"[^"\n]+"|[\w]+(?:-[\w]+)*')
_STOP_WORDS = frozenset(
    "a an and for in of on or the to with recent latest last past year years paper papers find search".split()
)


def search_title(goal: str) -> str:
    text = " ".join(goal.split())
    return text if len(text) <= 72 else text[:71].rstrip() + "…"


def _strings(params: dict, key: str) -> list[str]:
    values = params.get(key, [])
    if not isinstance(values, list) or any(not isinstance(value, str) or not value.strip() for value in values):
        raise ConfigError(f"{key} 须为非空字符串的列表")
    return list(dict.fromkeys(value.strip() for value in values))


def _seed_id(value: str) -> str:
    arxiv = norm_arxiv(value)
    if arxiv and _ARXIV_ID.fullmatch(arxiv):
        return f"ARXIV:{arxiv.lower()}"
    doi = norm_doi(value)
    if doi and _DOI.fullmatch(doi):
        return f"DOI:{doi}"
    raise ConfigError("seed_ids 中的标识须为有效的 arXiv ID 或 DOI")


def normalize_adhoc_params(params: dict) -> dict:
    if not isinstance(params, dict):
        raise ConfigError("主动检索参数须为 JSON 对象")
    goal = params.get("goal")
    if not isinstance(goal, str) or not 1 <= len(goal.strip()) <= 1500:
        raise ConfigError("goal 须为 1–1500 字符的研究目标")
    goal = goal.strip()
    custom_prompt = params.get("custom_prompt", "")
    if not isinstance(custom_prompt, str):
        raise ConfigError("custom_prompt 须为字符串")
    preset = params.get("preset", "survey")
    if not isinstance(preset, str) or preset not in _PRESET_DAYS:
        raise ConfigError("preset 须为 latest、survey、seeds 或 classic")
    days = params.get("days", _PRESET_DAYS[preset])
    if days is not None and (type(days) is not int or days < 0):
        raise ConfigError("days 须为非负整数或 null")
    top_n = params.get("top_n", 20)
    if type(top_n) is not int or not 1 <= top_n <= 50:
        raise ConfigError("top_n 须为 1–50 的整数")
    skip_dedup = params.get("skip_dedup", True)
    use_llm = params.get("use_llm", True)
    use_configured_journals = params.get("use_configured_journals", False)
    verify_status = params.get("verify_status", False)
    if (not isinstance(skip_dedup, bool) or not isinstance(use_llm, bool)
            or not isinstance(use_configured_journals, bool) or not isinstance(verify_status, bool)):
        raise ConfigError("skip_dedup、use_llm、use_configured_journals 与 verify_status 须为布尔值")

    raw_issns = _strings(params, "journal_issns")
    journal_issns: list[str] = []
    for raw in raw_issns:
        norm = normalize_issn(raw)
        if not norm:
            raise ConfigError(f"journal_issns 中的 ISSN 格式无效: {raw}")
        if norm not in journal_issns:
            journal_issns.append(norm)

    publication_tiers = _strings(params, "publication_tiers")
    if any(tier not in _PUB_TIERS for tier in publication_tiers):
        raise ConfigError("publication_tiers 仅支持 published、early_access、accepted 和 preprint")

    queries = _strings(params, "queries")
    if not queries:
        parts = re.split(r"[;\n；。！？]+|(?<=[.!?])\s+", goal)
        queries = list(dict.fromkeys(" ".join(part.split())[:120] for part in parts if part.strip()))
        queries = queries[:4] or [" ".join(goal.split())[:120]]
    seeds = list(dict.fromkeys(_seed_id(value) for value in _strings(params, "seed_ids")))
    default_sources = ["arxiv", "openalex", "semantic_scholar"] if seeds else ["arxiv", "openalex"]
    sources = _strings(params, "sources") if "sources" in params else default_sources
    if any(name not in _SOURCES for name in sources):
        raise ConfigError("sources 仅支持 arxiv、openalex、crossref、semantic_scholar 和 deepseek_search")

    return {
        "goal": goal, "queries": queries, "custom_prompt": custom_prompt.strip(), "preset": preset,
        "days": min(days, _MAX_DAYS) if days else None, "sources": sources, "seed_ids": seeds,
        "top_n": top_n, "skip_dedup": skip_dedup, "use_llm": use_llm,
        "journal_issns": journal_issns, "use_configured_journals": use_configured_journals,
        "verify_status": verify_status, "publication_tiers": publication_tiers,
    }


class _TopicArxivSource(ArxivSource):
    def __init__(self, scfg: dict, cfg: dict, queries: list[str]):
        super().__init__(scfg, cfg)
        self.queries = queries

    def build_queries(self) -> list[str]:
        queries = []
        for query in self.queries:
            terms = [term.strip('"') for term in _SEARCH_TERMS.findall(query)]
            keywords = [term for term in terms if term.casefold() not in _STOP_WORDS and not term.isdecimal()]
            if terms:
                fields = [f'all:"{term}"' for term in dict.fromkeys(keywords or terms)]
                queries.append(" AND ".join(fields))
        return list(dict.fromkeys(queries))


def _openalex_seed_papers(source: OpenAlexSource, seeds: list[str]) -> list[Paper]:
    work_ids = list(dict.fromkeys(
        work_id for seed in seeds for work_id in _work_ids(source.cfg, paper_entry(seed), None)
    ))
    papers = []
    for work_id in work_ids:
        rows = source._get({
            "filter": f"cites:{work_id},from_publication_date:{source.since.isoformat()}",
            "sort": "cited_by_count:desc",
        })
        papers.extend(_to_paper(row, "openalex") for row in rows or [] if row.get("title"))
    return papers


def _paper_row(paper: Paper) -> dict:
    return {
        "key": paper.key, "title": paper.title, "authors": paper.authors, "abstract": paper.abstract,
        "published": paper.published, "venue": paper.venue, "link": paper.link, "doi": paper.doi,
        "arxiv_id": paper.arxiv_id, "openalex_id": paper.openalex_id, "s2_ref": paper.s2_ref,
        "score": paper.final_score, "topic": TOPIC_ID, "direction": DIRECTION,
        "payload": {
            "llm": paper.llm, "signals": paper.signals, "pdf_url": paper.pdf_link,
            "code_url": paper.code_url, "publisher_url": paper.signals.get("publisher_url") or paper.url or paper.link,
            "access_buttons": paper.signals.get("access", []),
        },
    }


def run_adhoc_search(cfg: dict, params: dict, *, store=None, log=lambda _msg: None) -> dict:
    params = normalize_adhoc_params(params)
    goal = params["goal"]
    query, *extras = params["queries"]
    topic = Topic(id=TOPIC_ID, name=search_title(goal), direction=DIRECTION, description=goal,
                  query=query, extra_queries=extras, positive_ids=params["seed_ids"].copy())
    topics = {topic.id: topic}
    domain = {"enabled": False, "scope_prompt": params["custom_prompt"] or goal}
    days = params["days"] or _MAX_DAYS
    adhoc_cfg = deepcopy(cfg)
    source_cfgs = adhoc_cfg.get("sources") or {}
    names = params["sources"]
    source_cfgs = {name: {**(source_cfgs.get(name) or {}), "enabled": name in names}
                   for name in dict.fromkeys([*source_cfgs, *names])}
    adhoc_cfg.update(domain=domain, lookback_days=days, sources=source_cfgs)
    for name in ("openalex", "crossref"):
        if name in source_cfgs:
            source_cfgs[name]["lookback_days"] = days
    configured_issns = collect_issns(((cfg.get("sources") or {}).get("journals") or {}).get("issns"))
    active_issns = list(dict.fromkeys([
        *params["journal_issns"],
        *(configured_issns if params["use_configured_journals"] else []),
    ]))
    if active_issns:
        source_cfgs.setdefault("openalex", {})["issns"] = active_issns
        source_cfgs.setdefault("crossref", {})["issns"] = active_issns
    if "arxiv" in names:
        source_cfgs["arxiv"].update(mode="api", listing_fallback=False, full_categories=[], keyword_categories=[])
    if "deepseek_search" in names:
        source_cfgs["deepseek_search"].update(query_suffix="", lookback_days=days)
    if "semantic_scholar" in names:
        source_cfgs["semantic_scholar"]["lookback_days"] = days
    if "crossref" in names:
        source_cfgs["crossref"].setdefault("per_query", 15)

    s2_key = (source_cfgs.get("semantic_scholar") or {}).get("api_key") or ""
    if topic.positive_ids and store is not None:
        try:
            enrich_seed_texts(topics, store, s2_key, adhoc_cfg)
        except Exception as exc:
            log(f"Seed enrichment failed: {exc}")

    raw, per_source, failed_sources = [], {}, []
    for name in names:
        found = []
        try:
            factory = REGISTRY[name]
            options = source_cfgs[name].copy()
            source = (_TopicArxivSource(options, adhoc_cfg, params["queries"])
                      if factory is ArxivSource else factory(options, adhoc_cfg))
            found.extend(source.fetch(topics) or [])
            if params["preset"] == "seeds" and topic.positive_ids and isinstance(source, OpenAlexSource):
                found.extend(_openalex_seed_papers(source, topic.positive_ids))
        except Exception as exc:
            failed_sources.append(name)
            log(f"Source {name} failed: {exc}")
        per_source[name] = len(found)
        log(f"Source {name}: {len(found)} papers")
        raw.extend(found)

    # When ISSN hard-filtering is enabled and OpenAlex fails or yields nothing, fall back to Crossref.
    if active_issns and "openalex" in names and "crossref" not in names and not per_source.get("openalex"):
        try:
            cr_opts = {**(source_cfgs.get("crossref") or {}), "issns": active_issns, "enabled": True}
            cr_found = CrossrefJournalSource(cr_opts, adhoc_cfg).fetch(topics) or []
            per_source["crossref_fallback"] = len(cr_found)
            log(f"Crossref ISSN fallback: {len(cr_found)} papers")
            raw.extend(cr_found)
        except Exception as exc:
            log(f"Crossref ISSN fallback failed: {exc}")

    use_history = not params["skip_dedup"] and store is not None
    seen_keys = store.seen_keys() if use_history else set()
    seen_titles = store.seen_titles() if use_history else set()
    since = (date.today() - timedelta(days=days)).isoformat()
    # Some adapters query wider windows. Keep hits with unknown publication dates.
    in_window = [paper for paper in raw if not paper.published or paper.published >= since]
    cands = dedup(in_window, seen_keys, seen_titles, float(adhoc_cfg.get("dedup_fuzzy", 0.93)))
    if not params["skip_dedup"]:
        cands = excluded(cands, load_manifest(adhoc_cfg, store))

    top_n = params["top_n"]
    kept, vecs = prefilter(cands, topics, adhoc_cfg.get("embedding") or {}, top_k=max(top_n * 2, 30), store=store,
                           min_emb=0.0, min_keep=min(len(cands), max(top_n, 15)), domain=domain)
    sig.compute_basic(kept, domain)
    llm = adhoc_cfg.get("llm") or {}
    llm_reviewed = 0
    if kept and params["use_llm"] and llm.get("api_key"):
        try:
            reviewer = LLMReviewer(llm, topics, domain)
            # The daily reviewer clears its scope when the lexical domain filter is disabled.
            reviewer.scope = f"{goal}\n\n{params['custom_prompt']}" if params["custom_prompt"] else goal
            llm_reviewed = reviewer.review(kept)
        except Exception as exc:
            log(f"LLM review failed: {exc}")

    ranking = adhoc_cfg.get("ranking") or {}
    final_scores(kept, ranking.get("weights") or {})
    for paper in kept:
        if paper.citation_count is not None:
            paper.signals["citation_count"] = paper.citation_count
            if params["preset"] == "classic" and paper.citation_count > 0:
                boost = 0.08 * min(1.0, log10(1 + paper.citation_count) / 3)
                paper.final_score = min(1.0, paper.final_score + boost)
    selected = mmr_select(kept, vecs, top_n, lam=float(ranking.get("mmr_lambda", 0.7)),
                          per_topic_max=top_n, domain=domain)
    verified_published = 0
    if selected and params["verify_status"]:
        try:
            verified_published = verify_papers_status(adhoc_cfg, selected, max_lookups=len(selected))
        except Exception as exc:
            log(f"Publication status verification failed: {exc}")
    for paper in selected:
        if not paper.signals.get("pub_status"):
            apply_publication_status(paper, classify_publication_status(paper))
    if params["publication_tiers"]:
        allowed_tiers = set(params["publication_tiers"])
        selected = [paper for paper in selected if paper.signals.get("pub_status") in allowed_tiers]
    fill_heuristic_text(selected, topics)
    if selected:
        try:
            resolve_pdfs(selected, adhoc_cfg, store)
        except Exception as exc:
            log(f"PDF resolution failed: {exc}")
    papers = [_paper_row(paper) for paper in sorted(selected, key=lambda paper: paper.final_score, reverse=True)]
    stats = {
        "lookback_days": days, "per_source": per_source, "failed_sources": failed_sources,
        "all_sources_failed": bool(names) and all(name in failed_sources and not per_source[name] for name in names),
        "raw": len(raw), "candidates": len(cands), "prefiltered": len(kept), "selected": len(papers),
        "with_pdf": sum(bool(row["payload"]["pdf_url"]) for row in papers), "llm_reviewed": llm_reviewed,
        "journal_issns": len(active_issns), "verified_published": verified_published,
    }
    return {"params": params, "stats": stats, "papers": papers}
