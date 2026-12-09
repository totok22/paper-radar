"""LLM review (OpenAI-compatible, default DeepSeek). Falls back to a heuristic.

Papers are reviewed in small batches so a daily run stays inside the GitHub
Actions window. A batch that comes back malformed is retried, then split into
single calls. Papers the model never scores keep the embedding heuristic and
still get a short Chinese blurb for the card.
"""
from __future__ import annotations

import json
import logging
import math
import re
from concurrent.futures import ThreadPoolExecutor

from ..config_schema import DEFAULT_SUMMARY_LENGTH, SUMMARY_LENGTHS, WRITING_FOCUS_LIMIT
from ..domain import domain_options
from ..http import request
from ..util import openai_url

log = logging.getLogger("paper_radar")

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.I)
_ABSTRACT_INPUT_CHARS = 2400

SINGLE = """你负责按以下范围筛选研究文献。
{scope}
兴趣子方向：
{topics}
{writing_preferences}

论文：
标题：{title}
作者：{authors}
备注/录用信息：{comments}
摘要：{abstract}

只输出一个 JSON 对象，不要其他文字：
{{"topic": "<最相关的子方向 id，必须来自上面的列表>",
  "relevance": <1-10 整数，与该子方向的相关度>,
  "novelty": <1-10 整数>,
  "rigor": <1-10 整数，实验与验证的严谨度>,
  "beginner": <1-10 整数，对入门者的可读性>,
  "tldr": "<中文摘要，通常 {summary_length}。写清研究问题、核心方法、验证设置和主要结果。原摘要有对照、量化结果或适用限制时保留，材料较少时简写>",
  "reason": "<中文评价，通常 1–2 句、60–120 字。说明与当前子方向匹配或偏离的具体原因，并指出值得精读的证据或来源提到的限制。材料较少时简写>"}}
注意核对论文实际研究对象与输入输出接口：若仅关键词重合但实际研究对象、控制目标或载体与范围不符（如仅预测周边他车轨迹而非自车底盘动力学控制，或非目标载体），relevance 给 1-3。与所有子方向无关时，relevance 给 1-3。"""

BATCH = """你负责按以下范围筛选研究文献。
{scope}
兴趣子方向：
{topics}
{writing_preferences}

待评论文（JSON）：
{items}

只输出一个 JSON 对象，不要其他文字：
{{"reviews": [
  {{"i": <序号>, "topic": "<子方向 id>", "relevance": <1-10>, "novelty": <1-10>,
    "rigor": <1-10>, "beginner": <1-10>,
    "tldr": "<中文摘要，通常 {summary_length}。写清研究问题、核心方法、验证设置和主要结果。原摘要有对照、量化结果或适用限制时保留，材料较少时简写>",
    "reason": "<中文评价，通常 1–2 句、60–120 字。说明与当前子方向匹配或偏离的具体原因，并指出值得精读的证据或来源提到的限制。材料较少时简写>"}}
]}}
reviews 必须覆盖每一篇。注意核对论文实际研究对象与输入输出接口，仅关键词重合但对象/目标不符或与所有子方向无关时，relevance 给 1-3。"""


def extract_json(txt: str):
    raw = _FENCE.sub("", (txt or "").strip())
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass
    for pat in (r"\{.*\}", r"\[.*\]"):
        m = re.search(pat, raw, re.S)
        if not m:
            continue
        try:
            return json.loads(m.group(0))
        except json.JSONDecodeError:
            continue
    raise ValueError("no json")


def normalize_review(d: dict, valid_topics: set[str], *, summary_limit: int = 280) -> dict | None:
    if not isinstance(d, dict):
        return None
    try:
        scores = {field: float(d.get(field, 5)) for field in ("relevance", "novelty", "rigor", "beginner")}
        if any(not math.isfinite(score) or not 1 <= score <= 10 for score in scores.values()):
            return None
        out = {
            "topic": str(d.get("topic") or ""),
            **scores,
            "tldr": str(d.get("tldr") or "").strip()[:summary_limit],
            "reason": str(d.get("reason") or "").strip()[:150],
        }
    except (TypeError, ValueError):
        return None
    if out["topic"] not in valid_topics:
        out["topic"] = ""
    if not out["tldr"]:
        return None
    return out


def heuristic_text(p, topics) -> dict:
    t = topics.get(p.best_topic)
    name = t.name if t else "综合"
    bits = []
    if p.signals.get("venue_name"):
        bits.append(f"刊会线索：{p.signals['venue_name']}")
    if p.code_url:
        bits.append("摘要里有代码链接")
    if p.signals.get("rigor_hits"):
        bits.append("实验线索：" + "、".join(p.signals["rigor_hits"][:3]))
    if p.signals.get("hf_upvotes"):
        bits.append(f"Hugging Face {p.signals['hf_upvotes']} 赞")
    if p.signals.get("institution"):
        bits.append(f"机构：{p.signals['institution']}")
    sent = re.split(r"(?<=[.!?])\s", (p.abstract or "").strip())
    first = (sent[0] if sent else "")[:90]
    reason = f"与「{name}」的兴趣画像最接近。" + (" ".join(bits) if bits else "未调用大模型，相关度来自嵌入预筛。")
    return {
        "topic": p.best_topic,
        "tldr": f"（启发式）{name}：{first}"[:80],
        "reason": reason[:120],
        "heuristic": True,
    }


def fill_heuristic_text(papers, topics) -> None:
    for p in papers:
        if not p.llm:
            p.llm = heuristic_text(p, topics)


class LLMReviewer:
    def __init__(self, lcfg: dict, topics: dict, domain=None):
        self.cfg = lcfg or {}
        opts = domain_options(domain)
        self.scope = opts["scope_prompt"] if opts["enabled"] else ""
        self.topics = topics
        self.enabled = bool(self.cfg.get("api_key"))
        self.valid = set(topics)
        self.topic_txt = "\n".join(
            f"- {t.id}（{t.direction}/{t.name}）：{t.description[:180]}" for t in topics.values()
        )
        preset = self.cfg.get("summary_length")
        if not isinstance(preset, str) or preset not in SUMMARY_LENGTHS:
            preset = DEFAULT_SUMMARY_LENGTH
        sentences, min_chars, max_chars = SUMMARY_LENGTHS[preset]
        preferences = {}
        for field, label in (("summary_focus", "摘要关注点"), ("evaluation_focus", "评价偏好")):
            value = self.cfg.get(field)
            if isinstance(value, str) and value.strip():
                preferences[label] = value.strip()[:WRITING_FOCUS_LIMIT]
        self.writing_prompt = {
            "summary_length": f"{sentences} 句、{min_chars}–{max_chars} 字",
            "writing_preferences": (
                "\n写作偏好只用于对应的中文摘要或评价。以论文来源为据，评分规则和输出结构沿用下述要求。\n"
                + json.dumps(preferences, ensure_ascii=False) if preferences else ""
            ),
        }
        self.summary_limit = max_chars + 40
        self.single_max_tokens = 900 if preset == "detailed" else 700

    def review(self, papers) -> int:
        if not self.enabled or not papers:
            if not self.enabled:
                log.info("LLM_API_KEY not set: heuristic scoring, no model TL;DR")
            return 0
        batch = max(1, int(self.cfg.get("batch_size", 4)))
        groups = [papers[i:i + batch] for i in range(0, len(papers), batch)]
        workers = max(1, int(self.cfg.get("concurrency", 2)))
        with ThreadPoolExecutor(workers) as ex:
            parts = list(ex.map(self._batch, groups))
        ok = 0
        for group, got in zip(groups, parts):
            for p, res in zip(group, got):
                if res:
                    p.llm = res
                    if res.get("topic") in self.topics:
                        p.best_topic = res["topic"]
                    ok += 1
        if ok == 0:
            log.warning("all LLM calls failed; heuristic scoring used")
        else:
            log.info("LLM reviewed %d/%d with %s", ok, len(papers), self.cfg.get("model"))
        return ok

    def _batch(self, papers) -> list[dict | None]:
        if len(papers) == 1:
            return [self._one(papers[0])]
        got = self._call_batch(papers)
        if got and any(got):
            missing = [p for p, r in zip(papers, got) if not r]
            if missing:
                extra = {id(p): self._one(p) for p in missing}
                got = [r or extra[id(p)] for p, r in zip(papers, got)]
            return got
        return [self._one(p) for p in papers]

    def _paper_item(self, i: int, p) -> dict:
        return {
            "i": i,
            "title": p.title,
            "authors": ", ".join(p.authors[:6]),
            "comments": (p.comments or p.venue or "无")[:240],
            "abstract": (p.abstract or "")[:_ABSTRACT_INPUT_CHARS],
        }

    def _call_batch(self, papers) -> list[dict | None] | None:
        items = [self._paper_item(i + 1, p) for i, p in enumerate(papers)]
        msg = BATCH.format(scope=self.scope, topics=self.topic_txt, items=json.dumps(items, ensure_ascii=False),
                           **self.writing_prompt)
        txt = self._chat(msg, max_tokens=(self.single_max_tokens + 200) * min(len(papers), 5))
        if not txt:
            return None
        try:
            data = extract_json(txt)
        except ValueError:
            return None
        rows = data.get("reviews") if isinstance(data, dict) else data
        if not isinstance(rows, list):
            return None
        by_i: dict[int, dict] = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            try:
                idx = int(row.get("i"))
            except (TypeError, ValueError):
                continue
            norm = normalize_review(row, self.valid, summary_limit=self.summary_limit)
            if norm:
                by_i[idx] = norm
        return [by_i.get(i + 1) for i in range(len(papers))]

    def _one(self, p) -> dict | None:
        msg = SINGLE.format(
            scope=self.scope, topics=self.topic_txt, title=p.title, authors=", ".join(p.authors[:8]),
            comments=(p.comments or p.venue or "无")[:300], abstract=(p.abstract or "")[:_ABSTRACT_INPUT_CHARS],
            **self.writing_prompt,
        )
        txt = self._chat(msg, max_tokens=self.single_max_tokens)
        if not txt:
            return None
        try:
            return normalize_review(extract_json(txt), self.valid, summary_limit=self.summary_limit)
        except ValueError:
            return None

    def _reasoning_params(self) -> dict:
        extra: dict = {}
        effort = str(self.cfg.get("reasoning_effort") or "").strip().lower()
        if effort and effort not in {"none", "off", "false"}:
            extra["reasoning_effort"] = effort
        thinking = self.cfg.get("thinking")
        if isinstance(thinking, dict) and thinking:
            extra["thinking"] = dict(thinking)
        elif thinking is True:
            extra["thinking"] = {"type": "enabled"}
        elif isinstance(thinking, str):
            val = thinking.strip().lower()
            if val in {"enabled", "on", "true"}:
                extra["thinking"] = {"type": "enabled"}
            elif val in {"disabled", "off", "false"}:
                extra["thinking"] = {"type": "disabled"}
        return extra

    def _chat(self, msg: str, max_tokens: int) -> str | None:
        url = openai_url(self.cfg.get("base_url") or "https://api.deepseek.com", "/chat/completions")
        reasoning = self._reasoning_params()
        thinking_enabled = bool(
            reasoning.get("reasoning_effort")
            or (isinstance(reasoning.get("thinking"), dict) and reasoning["thinking"].get("type") == "enabled")
        )
        effective_max_tokens = max_tokens
        if thinking_enabled:
            floor = int(self.cfg.get("reasoning_max_tokens") or min(max_tokens * 3, 8192))
            effective_max_tokens = max(max_tokens, floor)
        body = {
            "model": self.cfg.get("model") or "deepseek-flash",
            "temperature": float(self.cfg.get("temperature", 0.1)),
            "max_tokens": effective_max_tokens,
            "messages": [{"role": "user", "content": msg}],
        }
        use_json = bool(self.cfg.get("json_mode", True))
        use_reasoning = bool(reasoning)
        use_temp = True
        attempts = max(1, int(self.cfg.get("max_retries", 2)))
        budget = attempts + (1 if use_json else 0) + (1 if use_reasoning else 0)
        for _ in range(budget):
            payload = dict(body)
            if not use_temp:
                payload.pop("temperature", None)
            if use_json:
                payload["response_format"] = {"type": "json_object"}
            if use_reasoning:
                payload.update(reasoning)
            r = request(
                "POST", url, timeout=90, retries=2,
                headers={"Authorization": f"Bearer {self.cfg['api_key']}"},
                json=payload, pace=0,
            )
            if r is not None and r.status_code == 400:
                err_low = (r.text or "").lower()
                if use_temp and "temperature" in err_low:
                    log.info("LLM rejected temperature; retrying without temperature")
                    use_temp = False
                    continue
                if use_reasoning and (any(k in err_low for k in ("reasoning", "thinking")) or not use_json):
                    log.info("LLM rejected reasoning/thinking params; retrying without them")
                    use_reasoning = False
                    continue
                if use_json:
                    log.info("LLM rejected json_mode; retrying without response_format")
                    use_json = False
                    continue
            if r is None or r.status_code != 200:
                log.debug("LLM error: %s", None if r is None else r.text[:200])
                continue
            try:
                return r.json()["choices"][0]["message"]["content"]
            except (KeyError, ValueError, IndexError, TypeError) as e:
                log.debug("LLM body parse error: %s", e)
        return None
