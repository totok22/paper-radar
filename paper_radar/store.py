from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from .models import Paper, norm_arxiv, norm_doi, norm_title
from .state import (
    PAPER_DELETIONS, PAPER_HISTORY, atomic_write, deletion_id, feedback_order, file_lock, format_state,
    live_paper_history, merge_state, paper_identifiers, read_state, timestamp_key,
)

DEFAULT_STATE_DB = "data/state.sqlite"
CACHE_SCHEMA = "CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT, created_at TEXT)"
INBOX_STATES = {"active", "archived", "hidden"}


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def legacy_tables(db: sqlite3.Connection) -> dict[str, list[dict]]:
    """Decode an old radar database without importing its API cache."""
    db.row_factory = sqlite3.Row
    pushed = []
    for record in db.execute("SELECT * FROM pushed"):
        row = dict(record)
        row["payload"] = json.loads(row["payload"] or "{}")
        row["norm_title"] = norm_title(row["title"])
        row["arxiv_id"] = row.get("arxiv_id") or norm_arxiv(row["link"] if "arxiv.org/" in (row["link"] or "") else row["key"] if row["key"].startswith("arxiv:") else None)
        row["doi"] = row.get("doi") or norm_doi(row["key"] if row["key"].startswith("doi:") else None)
        pushed.append(row)
    return {
        "pushed.jsonl": pushed,
        "feedback.jsonl": [dict(row) for row in db.execute("SELECT * FROM feedback")],
        "runs.jsonl": [
            {"id": f"legacy:{r['id']}:{r['at']}", "at": r["at"], "mode": "ci",
             "stats": json.loads(r["stats"])}
            for r in db.execute("SELECT * FROM runs")
        ],
    }


def read_legacy(path: Path) -> dict[str, list[dict]]:
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        return legacy_tables(db)


class Store:
    def __init__(self, path: str | Path = DEFAULT_STATE_DB):
        legacy = Path(path)
        if legacy.name == "state.sqlite":
            self.data_dir = legacy.parent
            self.cache_dir = legacy.parent.parent / ".cache"
            cache_path = self.cache_dir / "radar_cache.sqlite"
        else:
            # Custom state paths retain independent histories in their own directory.
            self.data_dir = legacy.with_suffix(".state")
            self.cache_dir = self.data_dir / ".cache"
            cache_path = self.cache_dir / "radar_cache.sqlite"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.lock_path = self.cache_dir / "state.lock"
        self.db = sqlite3.connect(cache_path, timeout=20)
        self.db.row_factory = sqlite3.Row
        self.db.execute(CACHE_SCHEMA)
        if legacy.is_file():
            self.migrate(legacy)

    def migrate(self, legacy: Path) -> None:
        with file_lock(self.lock_path):
            marker = self.cache_dir / "legacy-migrated"
            if marker.exists():
                return
            # A newly provisioned CI cache may have no marker after migration.
            with closing(sqlite3.connect(legacy.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                tables = legacy_tables(db)
                for name, rows in tables.items():
                    self._merge_unlocked(name, rows)
                self.db.executemany("INSERT OR IGNORE INTO cache VALUES (?,?,?)", db.execute("SELECT * FROM cache"))
                self.db.commit()
            atomic_write(marker, "migrated\n")

    def _read(self, name: str):
        rows = read_state(self.data_dir / name)
        return live_paper_history(name, rows, self.paper_deletions()) if name in PAPER_HISTORY else rows

    def paper_deletions(self) -> dict:
        return read_state(self.data_dir / PAPER_DELETIONS)

    def _merge_unlocked(self, name: str, rows) -> None:
        path = self.data_dir / name
        deletions = self.paper_deletions() if name in PAPER_HISTORY else None
        merged = merge_state(name, read_state(path), rows, deletions=deletions)
        atomic_write(path, format_state(name, merged))

    def merge(self, name: str, rows) -> None:
        with file_lock(self.lock_path):
            self._merge_unlocked(name, rows)

    def seen_keys(self) -> set[str]:
        keys = set()
        for row in self._read("pushed.jsonl"):
            if row.get("dedup_cleared") is True:
                continue
            keys.update(paper_identifiers(row))
        for aid, version in self.versions().items():
            pair = {f"arxiv:{aid}", f"doi:{version['doi']}"} if version.get("doi") else {f"arxiv:{aid}"}
            if keys & pair:
                keys.update(pair)
        return keys

    def seen_titles(self) -> set[str]:
        return {title for row in self._read("pushed.jsonl")
                if row.get("dedup_cleared") is not True and (title := norm_title(row["title"]))}

    def mark_pushed(self, papers: list[Paper], *, delivery: str = "feishu") -> None:
        at = now()
        rows = []
        for p in papers:
            rows.append({
                "key": p.key, "norm_title": norm_title(p.title), "title": p.title,
                "link": p.link, "s2_ref": p.s2_ref, "arxiv_id": p.arxiv_id, "doi": p.doi,
                "openalex_id": p.openalex_id, "authors": p.authors, "abstract": p.abstract,
                "abstract_source": p.abstract_source, "published": p.published, "venue": p.venue,
                "topic": p.best_topic, "direction": p.signals.get("direction", ""),
                "score": p.final_score, "pushed_at": at,
                "delivery": delivery, "inbox_state": "active", "dedup_cleared": False,
                "state_updated_at": at,
                "payload": {
                    "sources": p.sources, "llm": p.llm, "signals": p.signals, "pdf_url": p.pdf_link,
                    "code_url": p.code_url, "direction_topic": p.best_topic,
                    "publisher_url": p.signals.get("publisher_url") or p.url or p.link,
                    "access_buttons": p.signals.get("access", []),
                    "citation_context": p.signals.get("citation_context", []),
                },
            })
        if rows:
            self.merge("pushed.jsonl", rows)

    def find_pushed(self, needle: str):
        rows = self.recent_pushed(None)
        exact = [row for row in rows if row["key"].casefold() == needle.casefold()]
        return exact or [row for row in rows if needle.casefold() in (row["key"] + " " + row["title"]).casefold()]

    def recent_pushed(self, limit: int | None = 30, *, inbox_state: str = "all") -> list[dict]:
        rows = [row for row in self._read("pushed.jsonl")
                if inbox_state == "all" or row.get("inbox_state", "active") == inbox_state]
        rows.sort(key=lambda row: (timestamp_key(row["pushed_at"]), row["score"] or 0), reverse=True)
        return rows[:limit]

    def update_paper_state(self, keys: list[str], *, inbox_state: str | None = None,
                           dedup_cleared: bool | None = None, expected: dict | None = None) -> list[dict]:
        if inbox_state is not None and inbox_state not in INBOX_STATES:
            raise ValueError(f"Invalid inbox state: {inbox_state!r}")
        selected = set(keys)
        if not selected:
            return []
        with file_lock(self.lock_path):
            rows = [row for row in self._read("pushed.jsonl") if row["key"] in selected
                    and (expected is None or expected.get(row["key"]) ==
                         (row.get("state_updated_at") or row["pushed_at"]))]
            at = now()
            for row in rows:
                row["state_updated_at"] = at
                if inbox_state is not None:
                    row["inbox_state"] = inbox_state
                if dedup_cleared is not None:
                    row["dedup_cleared"] = dedup_cleared
            if rows:
                self._merge_unlocked("pushed.jsonl", rows)
        return rows

    def delete_paper(self, key: str, pushed_at: str) -> list[str]:
        """Forget this recommendation and exact aliases. A later delivery is a new record."""
        with file_lock(self.lock_path):
            rows = self._read("pushed.jsonl")
            row = next((row for row in rows if row["key"] == key), None)
            cutoffs = self.paper_deletions()
            if row is None:
                if cutoffs.get(deletion_id(key), "") < timestamp_key(pushed_at):
                    return []
                keys = [key]  # A retry can finish cleaning up after the deletion was recorded.
            else:
                if row["pushed_at"] != pushed_at:
                    raise ValueError("论文已重新推荐，请刷新后再删除")
                identifiers = paper_identifiers(row)
                related = [(item["key"], paper_identifiers(item)) for item in rows]
                related.extend((None, paper_identifiers({**version, "arxiv_id": aid}))
                               for aid, version in self.versions().items())
                while True:
                    expanded = identifiers.union(*(ids for _, ids in related if ids & identifiers))
                    if expanded == identifiers:
                        break
                    identifiers = expanded
                keys = [other for other, ids in related if other is not None and ids & identifiers]
                cutoff = max(timestamp_key(now()),
                             *(timestamp_key(item["pushed_at"]) for item in rows if item["key"] in keys))
                self._merge_unlocked(PAPER_DELETIONS, {deletion_id(ident): cutoff for ident in identifiers})

            # Record the deletion first so interrupted cleanup cannot restore paper data.
            for name in PAPER_HISTORY:
                if (self.data_dir / name).is_file():
                    self._merge_unlocked(name, [])
            return keys

    def pushed_since(self, days: int):
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        return sorted((r for r in self._read("pushed.jsonl") if r["pushed_at"] >= cutoff),
                      key=lambda r: r["score"] or 0, reverse=True)

    def add_feedback(self, key: str, label: int, topic: str, title: str, s2_ref: str | None,
                     *, reason: str = "", actor: str = "", scope: str = "shared", pushed_at: str = "") -> None:
        row = {"key": key, "label": label, "topic": topic, "title": title, "s2_ref": s2_ref}
        row.update({k: v for k, v in (("reason", reason), ("actor", actor), ("scope", scope),
                                      ("pushed_at", pushed_at)) if v})
        with file_lock(self.lock_path):
            row["created_at"] = now()
            self._merge_unlocked("feedback.jsonl", [row])

    def clear_feedback(self, key: str, *, actor: str = "") -> None:
        self.add_feedback(key, 0, "", "", None, actor=actor)

    def feedback_rows(self, *, actor: str | None = None, include_personal: bool = True) -> list[dict]:
        """Return current ratings in time order, applying the requested filters first."""
        latest = {}
        for row in sorted(self._read("feedback.jsonl"), key=feedback_order):
            author = row.get("actor", "")
            global_clear = not author and row["label"] == 0
            if actor is not None and author != actor and not global_clear:
                continue
            if not include_personal and row.get("scope") == "personal":
                continue
            latest[row["key"]] = row
        return sorted((row for row in latest.values() if row["label"] != 0), key=feedback_order)

    def versions(self) -> dict:
        return self._read("versions.json")

    # --- cache -----------------------------------------------------------
    def cache_get(self, k: str, max_age_days: float | None = None, *, empty_max_age_days: float | None = None):
        r = self.db.execute("SELECT v, created_at FROM cache WHERE k=?", (k,)).fetchone()
        if not r:
            return None
        try:
            value = json.loads(r[0])
        except json.JSONDecodeError:
            return None
        age_days = None
        if r[1]:
            try:
                created = datetime.fromisoformat(r[1])
                if created.tzinfo is None:
                    created = created.replace(tzinfo=timezone.utc)
                age_days = (datetime.now(timezone.utc) - created).total_seconds() / 86400
            except ValueError:
                age_days = None
        empty = value in ("", None) or (isinstance(value, dict) and not value.get("url"))
        if empty and empty_max_age_days is not None and age_days is not None and age_days > empty_max_age_days:
            return None
        if max_age_days is not None and age_days is not None and age_days > max_age_days:
            return None
        return value

    def cache_set(self, k: str, v) -> None:
        self.cache_set_many([(k, v)])

    def cache_set_many(self, items: list[tuple[str, object]]) -> None:
        if not items:
            return
        ts = now()
        self.db.executemany(
            "INSERT OR REPLACE INTO cache VALUES (?,?,?)",
            [(k, json.dumps(v), ts) for k, v in items],
        )
        self.db.commit()

    def log_run(self, stats: dict, *, mode: str = "ci", dry_run: bool = False, success: bool = True) -> None:
        self.merge("runs.jsonl", [{"id": uuid4().hex, "at": now(), "mode": mode,
                                  "dry_run": dry_run, "success": success, "stats": stats}])

    def runs(self) -> list[dict]:
        return list(reversed(self._read("runs.jsonl")))

    def close(self) -> None:
        self.db.close()
