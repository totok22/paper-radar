"""Round-trip the editable YAML sections and the corresponding workflow cron."""
from __future__ import annotations

import hashlib
import io
from collections.abc import Mapping
from pathlib import Path

from ruamel.yaml import YAML

from paper_radar.state import atomic_write, file_lock
from paper_radar.validate import ConfigError, validate_config

FIELDS = ("domain", "topics", "schedule")
SOURCE_FIELDS = {"journals": ("enabled", "issns", "issn_candidates", "lookback_days", "max_pages"),
                 "rss": ("enabled", "feeds", "lookback_days")}


def _plain(value):
    if isinstance(value, Mapping):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def _update(target, changes):
    for key, value in changes.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            # Submitted dictionaries represent complete editable fields, including deletions.
            for old in list(target[key]):
                if old not in value:
                    del target[key][old]
            _update(target[key], value)
        elif isinstance(value, list) and isinstance(target.get(key), list):
            existing = target[key]
            if all(isinstance(row, dict) and row.get("id") for row in value):
                by_id = {row.get("id"): row for row in existing if isinstance(row, dict)}
                updated = []
                for row in value:
                    item = by_id.get(row["id"], {})
                    _update(item, row)
                    updated.append(item)
                if list(existing) != updated:
                    existing[:] = updated
            elif list(existing) != value:
                existing[:] = value
        elif target.get(key) != value:
            target[key] = value


class ConfigEditor:
    def __init__(self, config_path: Path, lock_path: Path):
        self.path = config_path
        self.workflow = config_path.parent / ".github/workflows/daily.yml"
        self.lock_path = lock_path

    @staticmethod
    def yaml():
        parser = YAML()
        parser.preserve_quotes = True
        parser.indent(mapping=2, sequence=4, offset=2)
        return parser

    @staticmethod
    def revision(raw):
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def load(self):
        raw = self.path.read_text(encoding="utf-8")
        return self.yaml().load(raw), self.revision(raw)

    @staticmethod
    def public(cfg):
        visible = {key: cfg[key] for key in FIELDS if key in cfg}
        visible["sources"] = {source: {key: data[key] for key in fields if key in data}
                              for source, fields in SOURCE_FIELDS.items()
                              for data in [(cfg.get("sources") or {}).get(source) or {}]}
        return _plain(visible)

    def get(self):
        cfg, revision = self.load()
        return {"config": self.public(cfg), "revision": revision}

    def _dump(self, value):
        stream = io.StringIO()
        self.yaml().dump(value, stream)
        return stream.getvalue()

    def save(self, changes, revision=None, *, validate_only=False):
        with file_lock(self.lock_path):
            cfg, head = self.load()
            if revision is not None and revision != head:
                raise ConfigError("配置已有其他改动，请重新载入后再保存")
            if not isinstance(changes, dict):
                raise ConfigError("config 必须为配置对象")
            previous_cron = (cfg.get("schedule") or {}).get("cron")
            _update(cfg, {key: changes[key] for key in FIELDS if key in changes})
            sources = changes.get("sources") or {}
            if not isinstance(sources, dict):
                raise ConfigError("sources 必须为映射")
            for source, editable in SOURCE_FIELDS.items():
                if source in sources:
                    if not isinstance(sources[source], dict):
                        raise ConfigError(f"{source} 必须为映射")
                    current = cfg.setdefault("sources", {}).setdefault(source, {})
                    _update(current, {key: val for key, val in sources[source].items() if key in editable})
            warnings = validate_config(cfg)
            cron = (cfg.get("schedule") or {}).get("cron")
            workflow = None
            workflow_before = None
            if cron and self.workflow.is_file():
                workflow_before = self.workflow.read_text(encoding="utf-8")
                current = self.yaml().load(workflow_before)
                schedules = current["on"]["schedule"]
                if not schedules or "cron" not in schedules[0]:
                    raise ConfigError("daily.yml 缺少 schedule cron")
                if cron != schedules[0]["cron"]:
                    schedules[0]["cron"] = cron
                    workflow = self._dump(current)
            if cron != previous_cron and not self.workflow.is_file() and self.workflow.parent.exists():
                raise ConfigError("找不到 .github/workflows/daily.yml")
            if not validate_only:
                output = self._dump(cfg)
                if workflow is not None:
                    atomic_write(self.workflow, workflow)
                try:
                    atomic_write(self.path, output)
                except OSError:
                    if workflow is not None:
                        atomic_write(self.workflow, workflow_before)
                    raise
                head = self.revision(output)
            return {"config": self.public(cfg), "revision": head, "warnings": warnings}

    def watchlist(self, body):
        from paper_radar.sources.citations import author_id, entry_key, paper_entry

        with file_lock(self.lock_path):
            cfg, _ = self.load()
            settings = cfg.setdefault("watchlist", {})
            rows = body.get("papers", settings.get("papers", []))
            if not isinstance(rows, list):
                raise ConfigError("papers 必须为列表")
            entries = {}
            add = body.get("add") or []
            add = add if isinstance(add, list) else [add]
            for row in [*rows, *add]:
                normalized = paper_entry(row)
                entries[entry_key(normalized)] = normalized
            remove = body.get("remove") or []
            for remove in remove if isinstance(remove, list) else [remove]:
                key = remove if isinstance(remove, str) and remove in entries else entry_key(paper_entry(remove))
                entries.pop(key, None)
            authors = body.get("authors", settings.get("authors", []))
            if not isinstance(authors, list) or any(not isinstance(author, str) for author in authors):
                raise ConfigError("authors 必须为作者 ID 列表")
            settings["papers"] = list(entries.values())
            settings["authors"] = list(dict.fromkeys(author_id(a) for a in authors))
            validate_config(cfg)
            atomic_write(self.path, self._dump(cfg))
