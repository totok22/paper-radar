"""Defaults and compatibility rules for Paper Radar configuration."""
from __future__ import annotations

from copy import deepcopy


SCHEDULE_DEFAULTS = {"min_lookback_days": 3, "max_lookback_days": 14, "overlap_days": 1}
FIRST_LOOKBACK_DAYS = 14
FEISHU_DEFAULTS = {"skip_if_empty": True}
PDF_DEFAULTS = {"push_top_n": 0}
INTEREST_DEFAULTS = {"use_manual_seeds": True, "use_zotero": True, "use_feedback": True}
EXCLUSION_DEFAULTS = {"files": [], "dirs": []}
SUMMARY_LENGTHS = {
    "brief": ("2–3", 90, 150),
    "standard": ("3–5", 160, 240),
    "detailed": ("4–6", 240, 360),
}
DEFAULT_SUMMARY_LENGTH = "standard"
WRITING_FOCUS_LIMIT = 240
LOCAL_DOWNLOAD_DEFAULTS = {
    "dir": "",
    "providers": ["open_access", "direct_http", "nature_downloader"],
    "institutional_fallback": True,
}

_ALIASES = {
    "top_k": ("top_k_llm", 40),
    "top_n": ("final_top_n", 12),
    "per_query": ("per_topic", 50),
    "queries_per_topic": ("max_queries", 3),
}


def aliased_value(section: dict, key: str) -> int:
    """Prefer the canonical option, even when its value is zero."""
    alias, default = _ALIASES[key]
    return section.get(key, section.get(alias, default))


def _normalize_topic(topic: dict) -> None:
    queries = topic.get("queries")
    if not isinstance(queries, list) or not queries:
        return
    if not str(topic.get("query") or "").strip():
        topic["query"] = queries[0]
        queries = queries[1:]
    primary = str(topic["query"]).strip()
    extras = [*(topic.get("extra_queries") or []), *queries]
    extras = dict.fromkeys(str(query).strip() for query in extras if query is not None)
    topic["extra_queries"] = [query for query in extras if query and query != primary]


# The console and older data repositories used different source option names.
_SOURCE_KEYS = {
    "arxiv": {"categories": "full_categories", "filtered_categories": "keyword_categories",
              "category_keywords": "keywords"},
    "semantic_scholar": {"per_seed_limit": "limit"},
}


def source_options(name, section):
    options = dict(section)
    for field, runtime in _SOURCE_KEYS.get(name, {}).items():
        if field in options:
            options[runtime] = options[field]
        elif runtime in options:
            options[field] = options[runtime]
    return options


def normalize_config(cfg: dict) -> dict:
    """Return a copy with canonical keys filled in while preserving other options."""
    cfg = deepcopy(cfg)
    for key, defaults in (
        ("schedule", SCHEDULE_DEFAULTS),
        ("feishu", FEISHU_DEFAULTS),
        ("pdf", PDF_DEFAULTS),
        ("interests", INTEREST_DEFAULTS),
        ("exclusions", EXCLUSION_DEFAULTS),
        ("local_downloads", LOCAL_DOWNLOAD_DEFAULTS),
        ("zotero", {"enabled": False}),
    ):
        if cfg.get(key) is None:
            cfg[key] = {}
        if isinstance(cfg[key], dict):
            cfg[key] = deepcopy(defaults) | cfg[key]

    if isinstance(topics := cfg.get("topics"), list):
        for topic in topics:
            if isinstance(topic, dict):
                _normalize_topic(topic)

    ranking = cfg.get("ranking") or {}
    if isinstance(ranking, dict):
        cfg["ranking"] = ranking | {key: aliased_value(ranking, key) for key in ("top_k", "top_n")}

    sources = cfg.get("sources") or {}
    if isinstance(sources, dict):
        cfg["sources"] = sources
        for name in _SOURCE_KEYS:
            if isinstance(sources.get(name), dict):
                sources[name] = source_options(name, sources[name])
        for name, key in (("openalex", "per_query"), ("deepseek_search", "queries_per_topic")):
            section = sources.get(name) or {}
            if isinstance(section, dict):
                sources[name] = section | {key: aliased_value(section, key)}

    zotero = cfg["zotero"]
    if isinstance(zotero, dict) and isinstance(manifest := zotero.get("manifest") or {}, dict):
        manifest.setdefault("enabled", True)
        if path := zotero.get("manifest_path") or manifest.get("path"):
            manifest["path"] = zotero["manifest_path"] = path
        zotero["manifest"] = manifest
    return cfg
