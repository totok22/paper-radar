"""Atomic, mergeable state files shared by CI and the local console."""
from __future__ import annotations

import errno
import hashlib
import json
import os
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from .models import norm_arxiv, norm_doi, norm_openalex

PAPER_DELETIONS = "paper_deletions.json"
PAPER_HISTORY = ("pushed.jsonl", "feedback.jsonl")
STATE_FILES = (PAPER_DELETIONS, *PAPER_HISTORY, "runs.jsonl", "versions.json")
PAPER_STATE_FIELDS = ("inbox_state", "dedup_cleared", "state_updated_at")


def parse_state(name: str, content: str):
    if name.endswith(".jsonl"):
        return [json.loads(line) for line in content.splitlines() if line.strip()]
    return json.loads(content) if content.strip() else {}


def format_state(name: str, value) -> str:
    if name.endswith(".jsonl"):
        return "".join(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in value)
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def read_state(path: Path):
    return parse_state(path.name, path.read_text(encoding="utf-8") if path.exists() else "")


def atomic_write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
            f.close()
            for attempt in range(12):
                try:
                    os.replace(tmp, path)
                    break
                except PermissionError:
                    if os.name != "nt" or attempt == 11:
                        raise
                    time.sleep(0.05)
        finally:
            f.close()
            tmp.unlink(missing_ok=True)


@contextmanager
def file_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as f:
        if os.name == "nt":
            import msvcrt

            deadline = time.monotonic() + 120
            while True:
                f.seek(0)
                try:
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError as exc:
                    if exc.errno not in {errno.EACCES, errno.EDEADLK} or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.05)
        else:
            import fcntl

            fcntl.flock(f, fcntl.LOCK_EX)
        # Closing the descriptor releases the lock on either platform.
        yield


def timestamp_key(value: str) -> str:
    """Compare UTC timestamps written with different ISO-8601 precision or offsets."""
    try:
        timestamp = datetime.fromisoformat(value)
    except ValueError:
        return value
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)
    return timestamp.astimezone(timezone.utc).isoformat(timespec="microseconds")


def feedback_order(row: dict) -> tuple:
    return (timestamp_key(row["created_at"]), row["key"], row["label"] == 0,
            json.dumps(row, sort_keys=True))


def paper_identifiers(row: dict) -> set[str]:
    identifiers = {row["key"]} if row.get("key") else set()
    for field, prefix, normalize in (("arxiv_id", "arxiv", norm_arxiv), ("doi", "doi", norm_doi),
                                     ("openalex_id", "openalex", norm_openalex)):
        if value := normalize(row.get(field)):
            identifiers.add(f"{prefix}:{value}")
    return identifiers


def deletion_id(identifier: str) -> str:
    return hashlib.sha256(identifier.encode("utf-8")).hexdigest()


def paper_deleted_at(row: dict, deletions: dict) -> str:
    if not deletions:
        return ""
    return max((deletions.get(deletion_id(identifier), "") for identifier in paper_identifiers(row)), default="")


def is_deleted_paper(row: dict, stamp: str, deletions: dict) -> bool:
    cutoff = paper_deleted_at(row, deletions)
    return bool(cutoff and (not stamp or timestamp_key(stamp) <= cutoff))


def live_paper_history(name, rows, deletions):
    if not deletions or name not in PAPER_HISTORY:
        return rows
    return [row for row in rows if not is_deleted_paper(
        row, row.get("pushed_at") or row.get("created_at", ""), deletions)]


def _merge_pushed(left, right):
    content_by_key = {}
    state_by_key = {}
    for row in [*left, *right]:
        key = row["key"]
        content = {k: v for k, v in row.items() if k not in PAPER_STATE_FIELDS}
        state = {k: row[k] for k in PAPER_STATE_FIELDS if k in row}
        pushed_at = timestamp_key(row["pushed_at"])
        updated_at = row.get("state_updated_at")
        content_order = (pushed_at, json.dumps(content, sort_keys=True))
        state_order = (bool(updated_at), timestamp_key(updated_at) if updated_at else pushed_at,
                       json.dumps(state, sort_keys=True))
        if key not in content_by_key or content_order > content_by_key[key][0]:
            content_by_key[key] = (content_order, content)
        if key not in state_by_key or state_order > state_by_key[key][0]:
            state_by_key[key] = (state_order, state)
    return [{**content_by_key[key][1], **state_by_key[key][1]}
            for key in sorted(content_by_key, key=lambda key: (content_by_key[key][0][0], key))]


def merge_state(name: str, left, right, *, deletions=None):
    """Union events and resolve repeated identifiers by timestamp and stable tie-break."""
    if name == PAPER_DELETIONS:
        return {ident: max(timestamp_key(left.get(ident, "")), timestamp_key(right.get(ident, "")))
                for ident in left.keys() | right.keys()}
    left = live_paper_history(name, left, deletions)
    right = live_paper_history(name, right, deletions)
    if name == "versions.json":
        merged = {}
        for key in left.keys() | right.keys():
            rows = [row for row in (left.get(key), right.get(key)) if row is not None]
            combined = {}
            for row in sorted(rows, key=lambda row: (row.get("checked_at", ""), json.dumps(row, sort_keys=True))):
                combined.update({k: v for k, v in row.items() if v is not None and v != ""})
            merged[key] = combined
        return merged
    if name == "runs.jsonl":
        rows = {row.get("id") or json.dumps(row, sort_keys=True): row for row in [*left, *right]}
        return sorted(rows.values(), key=lambda row: (row["at"], str(row.get("id", ""))))
    if name == "feedback.jsonl":
        rows = {json.dumps(row, sort_keys=True): row for row in [*left, *right]}
        return sorted(rows.values(), key=feedback_order)
    return _merge_pushed(left, right)
