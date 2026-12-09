"""Evaluate configured domain rules against labeled, offline examples."""
from __future__ import annotations

from paper_radar.domain import allows_direction, relevant
from paper_radar.dedup import dedup
from paper_radar.interests import build_topics
from paper_radar.models import Paper, norm_title
from paper_radar.state import read_state


def evaluate(cfg, dataset):
    topics = build_topics(cfg)
    rows = []
    for item in read_state(dataset).get("cases", []):
        paper = Paper(item["title"], item.get("abstract", ""), arxiv_id=item.get("arxiv_id"),
                      doi=item.get("doi"), openalex_id=item.get("openalex_id"))
        domain = cfg.get("domain")
        observed = relevant(paper, domain)
        expected = item.get("in_domain")
        ok = expected is None or expected == observed
        if direction := item.get("direction"):
            ok = ok and allows_direction(direction, paper.text, domain, title=paper.title) == item.get("passes_gate")
        if other := item.get("distinct_from"):
            ok = ok and bool(norm_title(paper.title)) and len(dedup([paper, Paper(other)])) == 2
        if seed_topic := item.get("seed_topic"):
            topic = topics.get(seed_topic)
            ok = ok and bool(topic and paper.s2_ref in topic.positive_ids)
        rows.append({"id": item["id"], "title": paper.title, "passed": ok,
                     "in_domain": observed, "expected_in_domain": expected})
    passed = sum(row["passed"] for row in rows)
    return {"passed": passed, "failed": len(rows) - passed, "total": len(rows), "cases": rows}
