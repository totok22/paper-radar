"""Local history and conversion actions for ad-hoc searches."""
from __future__ import annotations

import re
from pathlib import Path

from paper_radar.adhoc import DIRECTION, TOPIC_ID, search_title
from paper_radar.models import Paper
from paper_radar.state import atomic_write, file_lock, format_state, read_state, timestamp_key
from paper_radar.store import now
from paper_radar.validate import ConfigError

_SEARCH_ID = re.compile(r"[A-Za-z0-9_-]+")
_HISTORY_LIMIT = 200


def _valid_id(search_id: str) -> bool:
    return isinstance(search_id, str) and _SEARCH_ID.fullmatch(search_id) is not None


class AdhocStore:
    def __init__(self, cache_dir: Path, lock_path: Path):
        self.directory = Path(cache_dir) / "adhoc_searches"
        self.lock_path = Path(lock_path)

    def _path(self, search_id: str) -> Path:
        if not _valid_id(search_id):
            raise ConfigError("检索 ID 仅允许字母、数字、连字符和下划线")
        return self.directory / f"{search_id}.json"

    @staticmethod
    def _read(path: Path) -> dict | None:
        try:
            if path.is_symlink() or not path.is_file():
                return None
            row = read_state(path)
        except (FileNotFoundError, ValueError):
            return None
        if (isinstance(row, dict) and row.get("id") == path.stem and isinstance(row.get("created_at"), str)
                and isinstance(row.get("papers"), list) and isinstance(row.get("params"), dict)
                and isinstance(row.get("stats"), dict) and isinstance(row.get("title"), str)):
            return row
        return None

    def _records(self) -> list[dict]:
        rows = [row for path in self.directory.glob("*.json")
                if _valid_id(path.stem) and (row := self._read(path)) is not None]
        rows.sort(key=lambda row: (timestamp_key(row["created_at"]), row["id"]), reverse=True)
        return rows

    def save(self, search_id: str, record: dict) -> dict:
        path = self._path(search_id)
        params = record["params"]
        with file_lock(self.lock_path):
            previous = self._read(path) or {}
            saved = {
                "id": search_id, "created_at": record.get("created_at") or previous.get("created_at") or now(),
                "title": search_title(params["goal"]), "params": params,
                "stats": record["stats"], "papers": record["papers"],
            }
            atomic_write(path, format_state(path.name, saved))
            for old in self._records()[_HISTORY_LIMIT:]:
                self._path(old["id"]).unlink(missing_ok=True)
        return saved

    def list(self) -> list[dict]:
        with file_lock(self.lock_path):
            return [
                {**{key: row[key] for key in ("id", "created_at", "title", "params", "stats")},
                 "paper_count": len(row["papers"])}
                for row in self._records()
            ]

    def get(self, search_id: str) -> dict | None:
        return self._read(self._path(search_id))

    def delete(self, search_id: str) -> bool:
        path = self._path(search_id)
        with file_lock(self.lock_path):
            try:
                path.unlink()
            except FileNotFoundError:
                return False
        return True

    @staticmethod
    def paper_to_topic_draft(record: dict) -> dict:
        params = record["params"]
        goal = params["goal"]
        query, *extras = params.get("queries") or [" ".join(goal.split())[:120]]
        return {
            "id": f"adhoc-{record['id']}", "direction": DIRECTION,
            "name": record.get("title") or search_title(goal), "query": query,
            "extra_queries": extras, "description": goal,
            "positive": [{"id": seed} for seed in params.get("seed_ids") or []], "negative": [],
        }

    @staticmethod
    def papers_as_push_rows(record: dict, keys: list[str] | None = None) -> list[Paper]:
        selected = set(keys) if keys is not None else None
        papers = []
        for row in record["papers"]:
            if selected is not None and row["key"] not in selected:
                continue
            payload = row.get("payload") or {}
            signals = dict(payload.get("signals") or {})
            signals["direction"] = row.get("direction") or DIRECTION
            if payload.get("publisher_url"):
                signals["publisher_url"] = payload["publisher_url"]
            if "access_buttons" in payload:
                signals["access"] = payload["access_buttons"]
            s2_ref = row.get("s2_ref") or ""
            s2_id = s2_ref if s2_ref and not s2_ref.upper().startswith(("ARXIV:", "DOI:")) else None
            papers.append(Paper(
                title=row["title"], abstract=row.get("abstract") or "", authors=list(row.get("authors") or []),
                published=row.get("published") or "", venue=row.get("venue") or "", url=row.get("link") or "",
                arxiv_id=row.get("arxiv_id"), doi=row.get("doi"), openalex_id=row.get("openalex_id"), s2_id=s2_id,
                abstract_source=row.get("abstract_source") or "", citation_count=signals.get("citation_count"),
                best_topic=row.get("topic") or TOPIC_ID, final_score=row.get("score") or 0.0,
                pdf_url=payload.get("pdf_url"), code_url=payload.get("code_url"),
                llm=dict(payload.get("llm") or {}), signals=signals,
            ))
        return papers
