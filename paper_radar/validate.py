"""Fail fast on a broken config; warn on softer issues."""
from __future__ import annotations

import re

from .config_schema import DEFAULT_SUMMARY_LENGTH, SCHEDULE_DEFAULTS, SUMMARY_LENGTHS, WRITING_FOCUS_LIMIT, aliased_value
from .issn import checked_issn


class ConfigError(ValueError):
    pass


def validate_config(cfg: dict) -> list[str]:
    """Return warnings. Raise ConfigError when the run cannot proceed."""
    warnings: list[str] = []
    topics = cfg.get("topics") or []
    if not isinstance(topics, list) or not topics:
        raise ConfigError("config.topics 为空：至少需要一个兴趣子方向")
    ids: list[str] = []
    for i, t in enumerate(topics):
        if not isinstance(t, dict):
            raise ConfigError(f"topics[{i}] 不是映射")
        for k in ("id", "name", "direction"):
            if not str(t.get(k) or "").strip():
                raise ConfigError(f"topics[{i}] 缺少 {k}")
        ids.append(t["id"])
        queries = t.get("queries")
        has_queries = isinstance(queries, list) and any(str(q or "").strip() for q in queries)
        if not (t.get("description") or t.get("query") or has_queries):
            warnings.append(f"子方向 {t['id']} 没有 description/query，检索和嵌入都会变弱")
    dup = {x for x in ids if ids.count(x) > 1}
    if dup:
        raise ConfigError(f"子方向 id 重复: {', '.join(sorted(dup))}")

    llm = cfg.get("llm", {})
    if not isinstance(llm, dict):
        raise ConfigError("llm 必须为映射")
    summary_length = llm.get("summary_length", DEFAULT_SUMMARY_LENGTH)
    if not isinstance(summary_length, str) or summary_length not in SUMMARY_LENGTHS:
        raise ConfigError("摘要长度须为简洁、标准或详细")
    for key, label in (("summary_focus", "摘要关注点"), ("evaluation_focus", "评价偏好")):
        focus = llm.get(key, "")
        if not isinstance(focus, str) or len(focus) > WRITING_FOCUS_LIMIT:
            raise ConfigError(f"{label}须为不超过 {WRITING_FOCUS_LIMIT} 字的文本")

    rk = cfg.get("ranking") or {}
    if not isinstance(rk.get("exclude_preprints", False), bool):
        raise ConfigError("ranking.exclude_preprints 必须是布尔值")
    try:
        top_k = int(aliased_value(rk, "top_k"))
        top_n = int(aliased_value(rk, "top_n"))
    except (TypeError, ValueError) as e:
        raise ConfigError(f"ranking.top_k / top_n 必须是整数: {e}") from e
    if top_k < 1 or top_n < 1:
        raise ConfigError("ranking.top_k 和 top_n 必须 ≥ 1")
    if top_n > top_k:
        warnings.append(f"ranking.top_n ({top_n}) > top_k ({top_k})，推送数不会超过预筛数")
    weights = rk.get("weights") or {}
    if weights:
        try:
            total = sum(float(v) for v in weights.values())
        except (TypeError, ValueError) as e:
            raise ConfigError(f"ranking.weights 必须是数字: {e}") from e
        if abs(total - 1.0) > 0.08:
            warnings.append(f"ranking.weights 之和为 {total:.2f}（不是 1），分数仍会按这些权重相加")

    issns = ((cfg.get("sources") or {}).get("journals") or {}).get("issns") or {}
    if not isinstance(issns, dict):
        raise ConfigError("请按期刊名称填写 ISSN")
    for name, issn in issns.items():
        if not checked_issn(issn):
            warnings.append(f"期刊 {name} 的 ISSN 格式或校验位错误: {issn}")

    days = cfg.get("lookback_days", 3)
    try:
        if int(days) < 1:
            raise ConfigError("lookback_days 必须 ≥ 1")
    except (TypeError, ValueError) as e:
        raise ConfigError(f"lookback_days 必须是整数: {e}") from e
    exclusions = cfg.get("exclusions") or {}
    if not isinstance(exclusions, dict):
        raise ConfigError("exclusions 必须为映射")
    for key in ("files", "dirs"):
        if key in exclusions and (
            not isinstance(exclusions[key], list)
            or any(not isinstance(item, str) for item in exclusions[key])
        ):
            raise ConfigError(f"exclusions.{key} 必须为路径字符串列表")

    validate_domain_schedule(cfg)
    return warnings


def validate_domain_schedule(cfg: dict) -> None:
    from croniter import croniter

    domain = cfg.get("domain") or {}
    schedule = cfg.get("schedule") or {}
    if not isinstance(domain, dict) or not isinstance(schedule, dict):
        raise ConfigError("domain 与 schedule 必须为映射")
    for key in ("strong_in", "weak_in", "exclude"):
        if key in domain and (not isinstance(domain[key], list) or
                              any(not isinstance(term, str) or not term.strip() for term in domain[key])):
            raise ConfigError(f"domain.{key} 必须为非空词条列表")
    gates = domain.get("direction_gates", {})
    if not isinstance(gates, dict):
        raise ConfigError("domain.direction_gates 必须为映射")
    for index, gate in gates.items():
        if not isinstance(gate, dict):
            raise ConfigError(f"方向 {index} 的规则必须为映射")
        for key in ("require_patterns", "reject_title_patterns"):
            patterns = gate.get(key, [])
            if not isinstance(patterns, list):
                raise ConfigError(f"{index}.{key} 必须为列表")
            for pattern in patterns:
                try:
                    re.compile(pattern)
                except (TypeError, re.error) as exc:
                    raise ConfigError(f"{index}.{key} 的正则表达式无效") from exc
    cron = schedule.get("cron")
    if cron is not None and (not isinstance(cron, str) or len(cron.split()) != 5 or
                             not re.fullmatch(r"[0-9A-Za-z*/ ,\-]+", cron) or not croniter.is_valid(cron)):
        raise ConfigError("schedule.cron 必须为有效的五段 UTC cron 表达式")
    if "lookback_mode" in schedule and schedule["lookback_mode"] not in ("adaptive", "custom", "fixed"):
        raise ConfigError("检索范围模式必须为自动补查、自定义规则或固定范围")
    if "first_lookback_days" in schedule:
        first = schedule["first_lookback_days"]
        if type(first) is not int or not 1 <= first <= 365:
            raise ConfigError("首次检索范围必须为 1 到 365 天")
    try:
        lo = int(schedule.get("min_lookback_days", SCHEDULE_DEFAULTS["min_lookback_days"]))
        hi = int(schedule.get("max_lookback_days", SCHEDULE_DEFAULTS["max_lookback_days"]))
        overlap = int(schedule.get("overlap_days", SCHEDULE_DEFAULTS["overlap_days"]))
    except (ValueError, TypeError) as exc:
        raise ConfigError("回溯窗口必须使用整数天数") from exc
    if not 1 <= lo <= hi:
        raise ConfigError("回溯窗口应满足 1 ≤ 最短天数 ≤ 最长天数")
    if overlap < 0:
        raise ConfigError("schedule.overlap_days 必须 ≥ 0")
