from __future__ import annotations

import json
import logging
from collections import OrderedDict
from contextlib import closing
from datetime import datetime, timezone

from .dedup import dedup
from .interests import build_topics
from .interests.seeds import enrich_seed_texts
from .interests.zotero_source import excluded, load_manifest
from .pdf import resolve_pdfs
from .push import feishu
from .push import feishu_files
from .push import report
from .rank import signals as sig
from .rank.llm import LLMReviewer, fill_heuristic_text
from .rank.score import final_scores, lock_control_topics, mmr_select, prefilter
from .s2 import get_client
from .sources import REGISTRY
from .sources.citations import refresh
from .store import Store
from .util import shanghai_today
from .validate import ConfigError
from .weekly import maybe_weekly

log = logging.getLogger("paper_radar")


def effective_lookback(cfg: dict, runs: list[dict], *, today=None) -> int:
    if cfg.get("_days_override") is not None:
        return int(cfg["_days_override"])
    base = int(cfg.get("lookback_days", 3))
    schedule = cfg.get("schedule") or {}
    if not schedule.get("auto_lookback"):
        return base
    current = today or datetime.now(timezone.utc)
    for run in runs:
        if run.get("success", True) and not run.get("dry_run") and not (run.get("stats") or {}).get("no_mark"):
            at = datetime.fromisoformat(run["at"])
            if at.tzinfo is None:
                at = at.replace(tzinfo=timezone.utc)
            delta = (current - at).days + 1
            return min(int(schedule.get("max_lookback_days", 14)),
                       max(int(schedule.get("min_lookback_days", 3)), delta))
    return base


def run(cfg: dict, dry_run: bool = False, no_mark: bool = False, *, mode: str = "ci") -> dict:
    with closing(Store(cfg.get("state_db", "data/state.sqlite"))) as store:
        cfg = {**cfg, "lookback_days": effective_lookback(cfg, store.runs())}
        try:
            result = _run(cfg, store, dry_run, no_mark)
        except Exception as exc:
            store.log_run({"error": type(exc).__name__, "no_mark": no_mark}, mode=mode,
                          dry_run=dry_run, success=False)
            raise
        stats = result["stats"]
        store.log_run(stats, mode=mode, dry_run=dry_run,
                      success=not stats.get("delivery_failed") and not stats.get("all_sources_failed"))
        return result


def _run(cfg: dict, store: Store, dry_run: bool, no_mark: bool) -> dict:
    warnings = cfg.get("_warnings") or []
    for w in warnings:
        log.warning("config: %s", w)
    if not cfg.get("topics"):
        raise ConfigError("config.topics 为空")

    domain = cfg.get("domain")
    topics = build_topics(cfg, store)
    if not topics:
        raise ConfigError("没有可用的兴趣子方向")
    s2cfg = (cfg.get("sources") or {}).get("semantic_scholar") or {}
    s2key = s2cfg.get("api_key", "")
    s2_client = get_client(
        s2key,
        min_interval=float(s2cfg.get("min_interval", 1.1)),
        max_requests=int(s2cfg.get("max_requests", 300)),
        batch_size=int(s2cfg.get("batch_size", 500)),
    )
    n_seed = enrich_seed_texts(topics, store, s2key, cfg)
    log.info("topics=%d, seed abstracts=%d", len(topics), n_seed)

    raw, per_source, failed_sources = [], OrderedDict(), []
    for name, scfg in (cfg.get("sources") or {}).items():
        if not isinstance(scfg, dict) or not scfg.get("enabled", False) or name not in REGISTRY:
            continue
        try:
            source = REGISTRY[name]({**scfg}, cfg)
            got = source.fetch(topics)
            per_source.update(getattr(source, "per_journal", {}))
        except Exception as e:
            log.exception("source %s crashed: %s", name, e)
            got = []
            failed_sources.append(name)
        per_source[name] = len(got or [])
        log.info("source %-16s %4d papers", name, len(got or []))
        raw += got or []

    version_changes = {}
    if (cfg.get("watchlist") or {}).get("enabled"):
        try:
            citation_hits, version_changes = refresh(cfg, store, dry_run=dry_run)
            per_source["citations"] = len(citation_hits)
            raw.extend(citation_hits)
        except Exception as exc:
            log.warning("Citation Radar skipped: %s", exc)
    seen_keys = store.seen_keys()
    for aid, version in version_changes.items():
        aliases = {f"arxiv:{aid}", f"doi:{version['doi']}"}
        if aliases & seen_keys:
            seen_keys.update(aliases)
    cands = dedup(raw, seen_keys, store.seen_titles(), float(cfg.get("dedup_fuzzy", 0.93)))
    cands = excluded(cands, load_manifest(cfg, store))
    min_abs = int(cfg.get("min_abstract_chars", 80))
    cands = [p for p in cands if len(p.abstract or "") >= min_abs]
    log.info("after dedup/history/abstract filter: %d", len(cands))

    rk = cfg.get("ranking") or {}
    kept, vecs = prefilter(
        cands, topics, cfg.get("embedding") or {}, int(rk.get("top_k", 40)), store=store,
        min_emb=float(rk.get("min_emb", 0.35)), min_keep=int(rk.get("min_keep", 8)),
        direction_keep=int(rk.get("direction_keep", 6)),
        direction_min_emb=float(rk.get("direction_min_emb", 0.22)), domain=domain,
    )
    n_pre = len(kept)
    embedder_name = getattr(prefilter, "backend", "tfidf")

    sig.compute_basic(kept, domain)
    q = cfg.get("quality") or {}
    if q.get("hf_upvotes", True) and kept:
        try:
            log.info("HF upvotes matched: %d", sig.add_hf_upvotes(kept))
        except Exception as e:
            log.warning("HF upvotes skipped: %s", e)
    if q.get("author_hindex", True) and kept:
        try:
            log.info("S2 h-index matched: %d", sig.add_author_hindex(kept, s2key, store))
        except Exception as e:
            log.warning("S2 h-index skipped: %s", e)
    if q.get("openreview", True) and kept:
        try:
            log.info("OpenReview ratings: %d", sig.add_openreview(kept, store, int(q.get("openreview_limit", 8))))
        except Exception as e:
            log.warning("OpenReview skipped: %s", e)
    # Recompute venue/institution after S2 may have filled venue, and pick up code links.
    sig.compute_basic(kept, domain)

    reviewer = LLMReviewer(cfg.get("llm") or {}, topics, domain)
    n_llm = reviewer.review(kept)
    final_scores(kept, rk.get("weights") or {})
    # Lexical gate first: a high LLM score cannot rescue a warehouse robot or a manipulator.
    # min_keep already refused to backfill those papers, this is the second check.
    if n_llm:
        floor = float(rk.get("min_relevance", 5))
        keep_idx = [
            i for i, p in enumerate(kept)
            if not p.signals.get("off_domain")
            and (not p.llm or p.llm.get("heuristic") or p.llm.get("relevance", 0) >= floor)
        ]
        kept = [kept[i] for i in keep_idx]
        vecs = vecs[keep_idx] if vecs is not None and keep_idx else None
    else:
        thr = float(rk.get("min_heuristic", 0.0))
        keep_idx = [i for i, p in enumerate(kept) if not p.signals.get("off_domain") and p.final_score >= thr]
        kept = [kept[i] for i in keep_idx]
        vecs = vecs[keep_idx] if vecs is not None and keep_idx else None
    lock_control_topics(kept, topics, domain)
    selected = mmr_select(
        kept, vecs, int(rk.get("top_n", 12)), float(rk.get("mmr_lambda", 0.7)),
        int(rk.get("per_topic_max", 3)), int(rk.get("exploration_slots", 1)),
        direction_mins=rk.get("direction_mins"), domain=domain,
        per_direction_min=int(rk.get("per_direction_min", 1)),
    )
    fill_heuristic_text(selected, topics)
    try:
        resolve_pdfs(selected, cfg, store)
    except Exception as e:
        log.warning("PDF resolve skipped: %s", e)

    dirs = list(dict.fromkeys(t.direction for t in topics.values()))
    grouped = OrderedDict((d, []) for d in dirs)
    for p in sorted(selected, key=lambda x: -x.final_score):
        if p.signals.get("control_rejected"):
            direction = "其他"
        else:
            direction = topics[p.best_topic].direction if p.best_topic in topics else "其他"
        grouped.setdefault(direction, []).append(p)

    today = shanghai_today()
    stats = {
        "lookback_days": cfg["lookback_days"], "no_mark": no_mark,
        "failed_sources": failed_sources,
        "all_sources_failed": bool(failed_sources) and all(name in failed_sources for name in per_source if ":" not in name),
        "per_source": dict(per_source), "raw": len(raw), "candidates": len(cands),
        "prefiltered": n_pre, "selected": len(selected),
        "with_pdf": sum(1 for p in selected if p.pdf_link),
        "llm_reviewed": n_llm, "embedder": embedder_name,
        "s2_requests": s2_client.sent,
        "scorer": f"LLM({cfg.get('llm', {}).get('model', '')})" if n_llm else "启发式(无LLM key)",
    }
    mdp, _hp = report.write_report(grouped, topics, today, stats, cfg.get("report_dir", "reports"))
    stats["report"] = str(mdp)

    fs = cfg.get("feishu") or {}
    cards = feishu.build_cards(
        grouped, topics, today, stats, max_bytes=int(fs.get("max_card_bytes", 18000)),
    )
    delivered = []
    if dry_run or not fs.get("webhook"):
        out = f"{cfg.get('report_dir', 'reports')}/{today}.feishu.json"
        with open(out, "w", encoding="utf-8") as f:
            json.dump(cards, f, ensure_ascii=False, indent=1)
        log.info("dry-run / no webhook: Feishu cards written to %s", out)
        stats["pushed_cards"] = 0
    else:
        ordered = [paper for papers in grouped.values() for paper in papers]
        in_cards, offset = [], 0
        for card in cards:
            size = sum(row.get("tag") == "hr" for row in card["card"]["elements"])
            in_cards.append(ordered[offset:offset + size])
            offset += size

        def record_card(index):
            delivered.extend(in_cards[index])
            if not no_mark:
                store.mark_pushed(in_cards[index])

        stats["pushed_cards"] = feishu.send(cards, fs["webhook"], fs.get("secret", ""), on_sent=record_card)
        stats["delivery_failed"] = stats["pushed_cards"] != len(cards)

    # File messages go through the self-built app, never the custom-bot webhook.
    # dry-run must not download or upload.
    try:
        stats["pdf_files"] = feishu_files.deliver(
            sorted(selected if dry_run else delivered, key=lambda x: -x.final_score),
            fs, cfg.get("pdf") or {}, dry_run=dry_run,
        )
    except Exception as e:
        log.warning("Feishu PDF delivery skipped: %s", e)
        stats["pdf_files"] = {"enabled": feishu_files.enabled(fs), "sent": 0, "error": str(e)}

    try:
        weekly = maybe_weekly(cfg, store, topics, dry_run=dry_run, version_changes=version_changes)
        if weekly:
            stats["weekly"] = weekly
    except Exception as e:
        log.warning("weekly digest skipped: %s", e)
    return {"stats": stats, "grouped": grouped, "topics": topics}
