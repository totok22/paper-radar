"""Pluggable interest sources.

An InterestSource contributes to Topic profiles: descriptions, positive /
negative seed papers (S2-compatible IDs such as "ARXIV:2310.03026" or
"DOI:10.xxx"), and free-text examples used by the embedding pre-filter.
New sources (Zotero, Notion, a BibTeX file...) only need to implement
`contribute(topics)`.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field, replace

log = logging.getLogger("paper_radar")


@dataclass
class Topic:
    id: str
    name: str
    direction: str
    description: str
    positive_ids: list[str] = field(default_factory=list)
    negative_ids: list[str] = field(default_factory=list)
    positive_texts: list[str] = field(default_factory=list)
    negative_texts: list[str] = field(default_factory=list)
    query: str = ""  # short keyword query for search APIs (OpenAlex)
    extra_queries: list[str] = field(default_factory=list)  # extra recall queries (control, etc.)

    @property
    def profile_text(self) -> str:
        return " ".join([self.name, self.description, *self.positive_texts])


class InterestSource:
    name = "base"

    def contribute(self, topics: dict[str, Topic]) -> None:  # pragma: no cover
        raise NotImplementedError


def _sources_enabled(cfg: dict) -> dict[str, bool]:
    interests = cfg.get("interests") or {}
    return {source: bool(interests.get(f"use_{source}", True))
            for source in ("manual_seeds", "zotero", "feedback")}


def _contribute(source: InterestSource, topics: dict[str, Topic]) -> None:
    try:
        source.contribute(topics)
    except Exception as exc:
        log.warning("interest source %s failed: %s", source.name, exc)


def _contribute_zotero(cfg: dict, store, topics: dict[str, Topic]) -> None:
    from .zotero_source import ManifestInterestSource, ZoteroInterestSource, load_local_manifest

    if manifest := load_local_manifest(cfg, store):
        _contribute(ManifestInterestSource(manifest), topics)
    zcfg = cfg.get("zotero") or {}
    if zcfg.get("enabled"):
        _contribute(ZoteroInterestSource(zcfg, store), topics)


def _feedback_source(cfg: dict, store):
    from .feedback_source import FeedbackInterestSource

    return FeedbackInterestSource(store, scope=(cfg.get("interests") or {}).get("feedback_scope"))


def build_topics(cfg: dict, store=None) -> dict[str, Topic]:
    from .config_source import ConfigInterestSource

    topics: dict[str, Topic] = {}
    enabled = _sources_enabled(cfg)
    _contribute(ConfigInterestSource(cfg), topics)
    if store is not None and enabled["feedback"]:
        _contribute(_feedback_source(cfg, store), topics)
    if enabled["zotero"]:
        _contribute_zotero(cfg, store, topics)
    return topics


def topic_profile_summary(cfg: dict, store=None) -> list[dict]:
    """Describe the enabled seed sources and their effective inputs per topic."""
    from .config_source import ConfigInterestSource

    enabled = _sources_enabled(cfg)
    topics: dict[str, Topic] = {}
    _contribute(ConfigInterestSource(cfg), topics)
    configured = {row["id"]: row for row in cfg.get("topics", [])}
    zotero = {tid: replace(topic, positive_ids=[], negative_ids=[], positive_texts=[], negative_texts=[])
              for tid, topic in topics.items()}
    if enabled["zotero"]:
        _contribute_zotero(cfg, store, zotero)

    summaries = {}
    for tid, topic in topics.items():
        raw = configured[tid]
        summaries[tid] = {
            "id": tid, "name": topic.name, "direction": topic.direction, "description": topic.description,
            "query": topic.query, "extra_queries": topic.extra_queries,
            "manual_positive": (raw.get("positive") or []) if enabled["manual_seeds"] else [],
            "manual_negative": (raw.get("negative") or []) if enabled["manual_seeds"] else [],
            "zotero_positive_ids": list(dict.fromkeys(zotero[tid].positive_ids)),
            "zotero_negative_ids": list(dict.fromkeys(zotero[tid].negative_ids)),
            "feedback_positive": [], "feedback_negative": [], "sources_enabled": enabled.copy(),
        }
    if store is not None and enabled["feedback"]:
        source = _feedback_source(cfg, store)
        try:
            for topic, row, _ in source.signals(topics):
                field = "feedback_positive" if row["label"] > 0 else "feedback_negative"
                summaries[topic.id][field].append(row)
        except Exception as exc:
            log.warning("interest source %s failed: %s", source.name, exc)
    return list(summaries.values())
