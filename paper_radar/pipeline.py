from __future__ import annotations

import json
import logging
from collections import OrderedDict
from contextlib import closing
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from inspect import signature
from math import ceil

from croniter import CroniterBadDateError, croniter

from .config_schema import FEISHU_DEFAULTS, FIRST_LOOKBACK_DAYS, PDF_DEFAULTS, SCHEDULE_DEFAULTS, aliased_value
from .dedup import dedup
from .http import count_requests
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
from .sources.citations import classify_publication_status, refresh, verify_papers_status
from .sources.crossref import restore_abstracts
from .store import Store
from .util import shanghai_today
from .validate import ConfigError
from .weekly import maybe_weekly

log = logging.getLogger("paper_radar")


@dataclass(frozen=True)
class Lookback:
    days: int
    omitted_days: int = 0
    partial_override: bool = False


def _exclude_preprints(cfg, papers, vecs):
    try:
        verify_papers_status(cfg, papers, max_lookups=len(papers))
    except Exception as exc:
        log.warning("Publication verification failed, using available metadata: %s", exc)
    indices = []
    for i, paper in enumerate(papers):
        status = paper.signals.get("pub_status") or classify_publication_status(paper)["status"]
        if status in {"published", "early_access", "accepted"}:
            indices.append(i)
    log.info("Publication filter kept %d/%d papers", len(indices), len(papers))
    return [papers[i] for i in indices], vecs[indices] if vecs is not None and indices else None


def _adaptive_limit(cron: str | None, current: datetime) -> int:
    if not cron:
        return 30
    try:
        current = current.astimezone(timezone.utc)
        previous = croniter(cron, current + timedelta(seconds=1)).get_prev(datetime)
        upcoming = croniter(cron, current).get_next(datetime)
    except CroniterBadDateError:
        return 30
    # Leave room for at least one missed run even for schedules longer than a week.
    interval = ceil((upcoming - previous) / timedelta(days=1))
    return max(30, 2 * interval + 2)


def _planned_lookback(cfg: dict, runs: list[dict], current: datetime) -> Lookback:
    base = int(cfg.get("lookback_days", 3))
    schedule = SCHEDULE_DEFAULTS | (cfg.get("schedule") or {})
    mode = schedule.get("lookback_mode", "custom" if schedule.get("auto_lookback") else "fixed")
    if mode == "fixed":
        return Lookback(base)
    for run in runs:
        stats = run.get("stats") or {}
        if (not run.get("success", True) or run.get("dry_run")
                or stats.get("no_mark") or stats.get("lookback_partial_override")):
            continue
        at = datetime.fromisoformat(run["at"])
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        if mode == "adaptive":
            through = stats.get("lookback_through")
            last_date = date.fromisoformat(through) if through else at.astimezone(current.tzinfo).date()
            requested = max(3, (current.date() - last_date).days + 2)
            days = min(_adaptive_limit(schedule.get("cron"), current), requested)
            return Lookback(days, omitted_days=requested - days)
        delta = (current - at).days + int(schedule["overlap_days"])
        days = min(int(schedule["max_lookback_days"]), max(int(schedule["min_lookback_days"]), delta))
        return Lookback(days, omitted_days=max(0, delta - days))
    default = FIRST_LOOKBACK_DAYS if mode == "adaptive" else base
    return Lookback(int(schedule.get("first_lookback_days", default)))


def _lookback(cfg: dict, runs: list[dict], current: datetime) -> Lookback:
    override = cfg.get("_days_override")
    if override is None:
        return _planned_lookback(cfg, runs, current)
    adaptive = (cfg.get("schedule") or {}).get("lookback_mode") == "adaptive"
    days = int(override)
    return Lookback(days, partial_override=adaptive and days < _planned_lookback(cfg, runs, current).days)


def _journal_backfill(cfg, runs, today):
    journals = (cfg.get("sources") or {}).get("journals") or {}
    adaptive = (cfg.get("schedule") or {}).get("lookback_mode") == "adaptive"
    if (not journals.get("enabled") or not journals.get("weekly_backfill", adaptive)
            or cfg.get("_days_override") is not None):
        return False
    for run in runs:
        stats = run.get("stats") or {}
        if (run.get("success", True) and not run.get("dry_run") and not stats.get("no_mark")
                and stats.get("journal_backfill") and stats.get("lookback_through")
                and not stats.get("journal_warnings")):
            return (today - date.fromisoformat(stats["lookback_through"])).days >= 7
    return True


def effective_lookback(cfg: dict, runs: list[dict], *, today=None) -> int:
    return _lookback(cfg, runs, today or datetime.now().astimezone()).days


def _mark_pushed(store: Store, papers: list, delivery: str) -> None:
    mark_pushed = store.mark_pushed
    try:
        signature(mark_pushed).bind(papers, delivery=delivery)
    except TypeError:
        mark_pushed(papers)
    else:
        mark_pushed(papers, delivery=delivery)


def run(cfg: dict, dry_run: bool = False, no_mark: bool = False, *, mode: str = "ci", notify: str = "auto") -> dict:
    with closing(Store(cfg.get("state_db", "data/state.sqlite"))) as store:
        current = datetime.now().astimezone()
        runs = store.runs()
        window = _lookback(cfg, runs, current)
        window_stats = {
            "lookback_from": (current.date() - timedelta(days=window.days)).isoformat(),
            "lookback_through": current.date().isoformat(),
            "lookback_omitted_days": window.omitted_days,
            "lookback_partial_override": window.partial_override,
        }
        log.info("本次检索基础范围 %s 至 %s（回溯 %d 天）",
                 window_stats["lookback_from"], window_stats["lookback_through"], window.days)
        if window.omitted_days:
            log.warning("有 %d 天超出自动补查范围，可手动扩大范围补查", window.omitted_days)
        cfg = {**cfg, "lookback_days": window.days, "_lookback_stats": window_stats,
               "_journal_backfill": _journal_backfill(cfg, runs, current.date())}
        try:
            result = _run(cfg, store, dry_run, no_mark, mode=mode, notify=notify)
        except Exception as exc:
            store.log_run({"error": type(exc).__name__, "no_mark": no_mark}, mode=mode,
                          dry_run=dry_run, success=False)
            raise
        stats = result["stats"]
        stats.update(window_stats)
        store.log_run(stats, mode=mode, dry_run=dry_run,
                      success=not stats.get("delivery_failed") and not stats.get("all_sources_failed"))
        return result


def _run(cfg: dict, store: Store, dry_run: bool, no_mark: bool, *, mode: str = "ci", notify: str = "auto") -> dict:
    fs = FEISHU_DEFAULTS | (cfg.get("feishu") or {})
    webhook = fs.get("webhook")
    if notify == "feishu" and not webhook:
        raise ConfigError("未配置 FEISHU_WEBHOOK，无法推送到飞书")
    local_delivery = notify == "none" or (notify == "auto" and mode == "local" and not webhook)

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

    requests_by_source, journal_stats = {}, {}
    raw, per_source, failed_sources = [], OrderedDict(), []
    for name, scfg in (cfg.get("sources") or {}).items():
        if not isinstance(scfg, dict) or not scfg.get("enabled", False) or name not in REGISTRY:
            continue
        try:
            with count_requests() as counts:
                source = REGISTRY[name]({**scfg}, cfg)
                got = source.fetch(topics)
            if name == "journals":
                journal_stats = {"journal_days": getattr(source, "days_used", None),
                                 "journal_pages": getattr(source, "pages", 0),
                                 "journal_warnings": getattr(source, "warnings", []),
                                 "journal_backfill": bool(cfg.get("_journal_backfill"))}
                if getattr(source, "failed", False):
                    failed_sources.append(name)
            per_source.update(getattr(source, "per_journal", {}))
        except Exception as e:
            log.exception("source %s crashed: %s", name, e)
            got = []
            failed_sources.append(name)
            if name == "journals":
                journal_stats["journal_warnings"] = ["期刊检索异常，结果可能不完整，请检查运行日志"]
        requests_by_source[name] = counts.total()
        per_source[name] = len(got or [])
        log.info("source %-16s %4d papers", name, len(got or []))
        raw += got or []

    version_changes = {}
    if (cfg.get("watchlist") or {}).get("enabled"):
        try:
            with count_requests() as counts:
                citation_hits, version_changes = refresh(cfg, store, dry_run=dry_run)
            requests_by_source["citations"] = counts.total()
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
    before_abstract = len(cands)
    with count_requests() as counts:
        restored = restore_abstracts(cands, min_abs, int(cfg.get("abstract_restore_limit", 20)))
    abstract_requests = counts.total()
    cands = [p for p in cands if len(p.abstract or "") >= min_abs]
    log.info("after dedup/history/abstract filter: %d", len(cands))

    rk = cfg.get("ranking") or {}
    kept, vecs = prefilter(
        cands, topics, cfg.get("embedding") or {}, int(aliased_value(rk, "top_k")), store=store,
        min_emb=float(rk.get("min_emb", 0.35)), min_keep=int(rk.get("min_keep", 8)),
        direction_keep=int(rk.get("direction_keep", 6)),
        direction_min_emb=float(rk.get("direction_min_emb", 0.22)), domain=domain,
    )
    n_pre = len(kept)
    if rk.get("exclude_preprints") and kept:
        kept, vecs = _exclude_preprints(cfg, kept, vecs)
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
        kept, vecs, int(aliased_value(rk, "top_n")), float(rk.get("mmr_lambda", 0.7)),
        int(rk.get("per_topic_max", 3)), int(rk.get("exploration_slots", 1)),
        direction_mins=rk.get("direction_mins"), domain=domain,
        per_direction_min=int(rk.get("per_direction_min", 1)),
    )
    fill_heuristic_text(selected, topics)
    try:
        with count_requests() as pdf_counts:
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
        **cfg.get("_lookback_stats", {}),
        **journal_stats,
        "source_requests": requests_by_source,
        "source_selected": {k: sum(k in p.sources for p in selected) for k in per_source if ":" not in k},
        "core_requests": pdf_counts.get("api.core.ac.uk", 0),
        "core_pdfs": sum(p.signals.get("pdf_source") == "core" for p in selected),
        "abstract_requests": abstract_requests, "abstract_restored": restored,
        "abstract_filtered": before_abstract - len(cands),
        "failed_sources": failed_sources,
        "all_sources_failed": bool(failed_sources) and all(name in failed_sources for name in per_source if ":" not in name),
        "per_source": dict(per_source), "raw": len(raw), "candidates": len(cands),
        "prefiltered": n_pre, "selected": len(selected),
        "with_pdf": sum(1 for p in selected if p.pdf_link),
        "llm_reviewed": n_llm, "embedder": embedder_name,
        "s2_requests": s2_client.sent,
        "scorer": f"LLM({cfg.get('llm', {}).get('model', '')})" if n_llm else "启发式(无LLM key)",
        "pushed_cards": 0, "delivery_failed": False,
    }
    mdp, _hp = report.write_report(grouped, topics, today, stats, cfg.get("report_dir", "reports"))
    stats["report"] = str(mdp)

    if local_delivery:
        stats["delivery"] = "local"
        if not dry_run and not no_mark and selected:
            _mark_pushed(store, selected, delivery="local")

    delivered = []
    preview = dry_run or (not webhook and not local_delivery)
    send_feishu = not preview and not local_delivery
    skip_empty = send_feishu and not selected and fs["skip_if_empty"]
    if send_feishu:
        stats["delivery"] = "feishu"
    if skip_empty:
        stats["skipped_empty"] = True
    if preview or (send_feishu and not skip_empty):
        cards = feishu.build_cards(
            grouped, topics, today, stats, max_bytes=int(fs.get("max_card_bytes", 18000)),
            include_empty=not fs["skip_if_empty"],
        )

    if preview:
        if not dry_run:
            stats["delivery"] = "missing_webhook"
            log.warning("云端未收到 FEISHU_WEBHOOK，仅生成预览。请检查仓库密钥和工作流的 secrets 映射。")
        out = f"{cfg.get('report_dir', 'reports')}/{today}.feishu.json"
        with open(out, "w", encoding="utf-8") as f:
            json.dump(cards, f, ensure_ascii=False, indent=1)
        log.info("dry-run / no webhook: Feishu cards written to %s", out)
    elif send_feishu and not skip_empty:
        ordered = [paper for papers in grouped.values() for paper in papers]
        in_cards, offset = [], 0
        for card in cards:
            size = sum(row.get("tag") == "hr" for row in card["card"]["elements"])
            in_cards.append(ordered[offset:offset + size])
            offset += size

        def record_card(index):
            papers = in_cards[index]
            delivered.extend(papers)
            if papers and not no_mark:
                _mark_pushed(store, papers, delivery="feishu")

        stats["pushed_cards"] = feishu.send(cards, webhook, fs.get("secret", ""), on_sent=record_card)
        stats["delivery_failed"] = stats["pushed_cards"] != len(cards)

    # File messages go through the self-built app, never the custom-bot webhook.
    # dry-run must not download or upload.
    stats["pdf_files"] = {"enabled": False, "sent": 0}
    if not local_delivery and (dry_run or delivered):
        try:
            stats["pdf_files"] = feishu_files.deliver(
                sorted(selected if dry_run else delivered, key=lambda x: -x.final_score),
                fs, PDF_DEFAULTS | (cfg.get("pdf") or {}), dry_run=dry_run,
            )
        except Exception as e:
            log.warning("Feishu PDF delivery skipped: %s", e)
            stats["pdf_files"] = {"enabled": feishu_files.enabled(fs), "sent": 0, "error": str(e)}

    try:
        weekly_cfg = cfg | {"feishu": fs | {"webhook": ""}} if local_delivery or skip_empty else cfg
        weekly = maybe_weekly(weekly_cfg, store, topics, dry_run=dry_run, version_changes=version_changes)
        if weekly:
            stats["weekly"] = weekly
    except Exception as e:
        log.warning("weekly digest skipped: %s", e)
    return {"stats": stats, "grouped": grouped, "topics": topics}
