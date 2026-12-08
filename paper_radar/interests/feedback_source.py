from __future__ import annotations

from .base import InterestSource, Topic

NEGATIVE_REASONS = {"", "off_topic", "low_quality", "less_like_this"}


class FeedbackInterestSource(InterestSource):
    """Feed the latest explicit ratings back into topic profiles."""

    name = "feedback"

    def __init__(self, store, *, scope: str | None = None):
        self.store = store
        self.scope = scope

    def signals(self, topics: dict[str, Topic]):
        rows = (self.store.feedback_rows(include_personal=False) if self.scope == "shared"
                else self.store.feedback_rows())
        for row in rows:
            label = row["label"]
            if not label or (label < 0 and (row.get("reason") or "") not in NEGATIVE_REASONS):
                continue
            topic = topics.get(row.get("topic"))
            if topic is not None:
                yield topic, row, True
            elif row.get("s2_ref"):
                for target in topics.values():
                    yield target, row, False

    def contribute(self, topics: dict[str, Topic]) -> None:
        for topic, row, include_text in self.signals(topics):
            ids, texts = ((topic.positive_ids, topic.positive_texts) if row["label"] > 0
                          else (topic.negative_ids, topic.negative_texts))
            if ref := row.get("s2_ref"):
                ids.append(ref)
            if include_text and (title := row.get("title")):
                texts.append(title)
