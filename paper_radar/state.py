"""Atomic, mergeable state files shared by CI and the local console."""
from __future__ import annotations

import errno
import json
import os
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

STATE_FILES = ("pushed.jsonl", "feedback.jsonl", "runs.jsonl", "versions.json")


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


def merge_state(name: str, left, right):
    """Union events and resolve repeated identifiers by timestamp and stable tie-break."""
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
        return sorted(rows.values(), key=lambda row: (row["created_at"], row["key"], json.dumps(row, sort_keys=True)))
    rows = {}
    for row in sorted([*left, *right], key=lambda row: (row["pushed_at"], json.dumps(row, sort_keys=True))):
        rows[row["key"]] = row
    return sorted(rows.values(), key=lambda row: (row["pushed_at"], row["key"]))
