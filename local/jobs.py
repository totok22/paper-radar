"""Persistent task status with one download worker and one operations worker."""
from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from threading import RLock
from uuid import uuid4

from paper_radar.state import atomic_write, format_state, is_deleted_paper, read_state
from paper_radar.store import now

ACTIVE = {"queued", "running"}
logger = logging.getLogger("paper_radar.console")


class Jobs:
    def __init__(self, path: Path):
        self.path = path
        self.lock = RLock()
        self.rows = read_state(path)
        self.downloads = ThreadPoolExecutor(max_workers=1, thread_name_prefix="radar-pdf")
        self.ops = ThreadPoolExecutor(max_workers=1, thread_name_prefix="radar-ops")
        for row in self.rows.values():
            if row["status"] in ACTIVE:
                row.update(status="failed", error="控制台已重启，可以重试此任务")
        if self.rows:
            self._save()

    def _save(self):
        ordered = sorted(self.rows.values(), key=lambda row: (row["status"] in ACTIVE, row["created_at"]), reverse=True)
        self.rows = {r["id"]: r for r in ordered[:300]}
        atomic_write(self.path, format_state(self.path.name, self.rows))

    def list(self):
        with self.lock:
            return deepcopy(sorted(self.rows.values(), key=lambda row: row["created_at"], reverse=True))

    def get(self, job_id):
        with self.lock:
            return deepcopy(self.rows.get(job_id))

    def prune_deleted_downloads(self, deletions):
        with self.lock:
            removed = []
            for job_id, job in self.rows.items():
                if job["kind"] != "fetch":
                    continue
                items = (job.get("result") or {}).get("items", [])
                if is_deleted_paper({"key": job.get("token")}, job["created_at"], deletions) or any(
                    is_deleted_paper({**(item.get("paper") or {}), "key": item.get("key")},
                                     job["created_at"], deletions) for item in items
                ):
                    removed.append(job_id)
            if removed:
                for job_id in removed:
                    self.rows.pop(job_id)
                self._save()

    def submit(self, kind, function, *, token=None):
        with self.lock:
            if token is not None:
                for row in self.rows.values():
                    if row["kind"] == kind and row.get("token") == token and row["status"] in ACTIVE:
                        return deepcopy(row)
            if sum(row["status"] in ACTIVE for row in self.rows.values()) >= 100:
                raise ValueError("后台队列已满，请等待现有任务")
            job_id = uuid4().hex[:12]
            self.rows[job_id] = {"id": job_id, "kind": kind, "status": "queued", "log": [],
                                 "result": None, "error": None, "created_at": now(), "token": token}
            self._save()
            executor = self.downloads if kind == "fetch" else self.ops
            executor.submit(self._run, job_id, function)
            return self.get(job_id)

    def _run(self, job_id, function):
        def log(message):
            with self.lock:
                if job_id not in self.rows:
                    return
                lines = self.rows[job_id]["log"]
                lines.append(str(message).rstrip()[:1600])
                del lines[:-250]
                self._save()

        with self.lock:
            if job_id not in self.rows:
                return
            self.rows[job_id].update(status="running", started_at=now())
            self._save()
        try:
            result = function(log)
            fields = {"status": "succeeded", "result": result}
        except Exception as exc:
            logger.warning("job %s failed: %s", job_id, exc)
            fields = {"status": "failed", "error": str(exc)[:600]}
        with self.lock:
            if job_id in self.rows:
                self.rows[job_id].update(**fields, finished_at=now())
                self._save()

    def close(self, *, cancel_pending=True):
        self.downloads.shutdown(wait=True, cancel_futures=cancel_pending)
        self.ops.shutdown(wait=True, cancel_futures=cancel_pending)
