from __future__ import annotations

from .base import InterestSource, Topic


class ConfigInterestSource(InterestSource):
    """Topics defined in config.yaml (the primary, Zotero-free source)."""

    name = "config"

    def __init__(self, cfg: dict):
        self.cfg = cfg

    def contribute(self, topics: dict[str, Topic]) -> None:
        use_manual = (self.cfg.get("interests") or {}).get("use_manual_seeds", True)
        for t in self.cfg.get("topics", []):
            pos = (t.get("positive") or []) if use_manual else []
            neg = (t.get("negative") or []) if use_manual else []
            queries = [text for q in (t.get("queries") or []) if q and (text := str(q).strip())]
            query = (t.get("query") or "").strip()
            if not query and queries:
                query = queries[0]
            extras = dict.fromkeys(text for q in [*(t.get("extra_queries") or []), *queries]
                                   if q and (text := str(q).strip()) and text != query)
            topics[t["id"]] = Topic(
                id=t["id"],
                name=t["name"],
                direction=t["direction"],
                description=t.get("description", ""),
                query=query,
                extra_queries=list(extras),
                positive_ids=[p["id"] for p in pos if p.get("id")],
                positive_texts=[p.get("title", "") for p in pos],
                negative_ids=[p["id"] for p in neg if isinstance(p, dict) and p.get("id")],
                negative_texts=[p if isinstance(p, str) else p.get("title", "") for p in neg],
            )
