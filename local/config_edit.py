"""Round-trip the editable YAML sections and the corresponding workflow cron."""
from __future__ import annotations

import hashlib
import io
from collections.abc import Mapping
from contextlib import contextmanager
from pathlib import Path

from ruamel.yaml import YAML

from paper_radar.config_schema import normalize_config, source_options
from paper_radar.issn import checked_issn
from paper_radar.state import atomic_write, file_lock, read_state
from paper_radar.validate import ConfigError, validate_config

FIELDS = ("lookback_days", "domain", "topics", "schedule", "ranking", "llm", "feishu", "pdf",
          "interests", "zotero", "exclusions", "local_downloads", "weekly")
# Sections where only the listed subkeys may be read or written. Secrets such as
# feishu.webhook / feishu.app_secret / zotero.api_key stay out of the Web Console
# and out of config.yaml.
SECTION_FIELDS = {
    "schedule": ("cron", "auto_lookback", "lookback_mode", "first_lookback_days",
                 "min_lookback_days", "max_lookback_days", "overlap_days"),
    "ranking": ("exclude_preprints", "top_k", "min_emb", "min_keep", "direction_keep", "direction_min_emb",
                "min_relevance", "top_n", "per_direction_min", "direction_mins",
                "exploration_slots", "mmr_lambda", "per_topic_max"),
    "llm": ("summary_length", "summary_focus", "evaluation_focus"),
    "feishu": ("skip_if_empty", "max_card_bytes"),
    "pdf": ("push_top_n", "max_bytes"),
    "interests": ("use_manual_seeds", "use_zotero", "use_feedback", "feedback_scope"),
    "zotero": ("enabled", "library_type", "dedup_enabled", "collection_map",
               "negative_collection_map", "manifest_path", "local_source", "db_path"),
    "exclusions": ("files", "dirs"),
    "local_downloads": ("dir", "providers", "institutional_fallback", "route_timeout_seconds"),
    "weekly": ("enabled", "weekday", "days", "top_n"),
}
SOURCE_FIELDS = {
    "arxiv": ("enabled", "categories", "filtered_categories", "category_keywords",
              "max_results", "lookback_days"),
    "openalex": ("enabled", "per_query", "max_failures", "lookback_days"),
    "crossref": ("enabled", "issns", "use_configured_journals", "per_query", "enrich_limit", "lookback_days"),
    "journals": ("enabled", "issns", "issn_candidates", "lookback_days", "max_pages", "weekly_backfill", "per_journal"),
    "semantic_scholar": ("enabled", "per_seed_limit", "lookback_days", "min_interval",
                         "max_requests"),
    "deepseek_search": ("enabled", "lookback_days", "queries_per_topic", "max_requests",
                        "min_rerank_score", "query_suffix"),
    "rss": ("enabled", "feeds", "lookback_days"),
}


def _plain(value):
    if isinstance(value, Mapping):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def _is_mapping(value) -> bool:
    return isinstance(value, Mapping) and not isinstance(value, str)


def _assign(target, key, value):
    if target.get(key) != value:
        target[key] = value


def _merge_topics(existing, submitted):
    """Merge topic rows by id so deletions and new rows both round-trip."""
    by_id = {row.get("id"): row for row in existing if isinstance(row, dict)}
    merged = []
    for row in submitted:
        item = by_id.get(row["id"])
        if item is None:
            item = {}
        item.update(row)
        merged.append(item)
    return merged


def _validated_warnings(cfg) -> list[str]:
    """Validate a normalized plain copy so ruamel comments stay untouched."""
    return validate_config(normalize_config(_plain(cfg)))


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
        visible = {}
        for key in FIELDS:
            if key not in cfg:
                continue
            value = cfg[key]
            allowed = SECTION_FIELDS.get(key)
            if allowed is None:
                visible[key] = value
            elif _is_mapping(value):
                visible[key] = {field: value[field] for field in allowed if field in value}
        sources = cfg.get("sources") or {}
        visible["sources"] = {
            source: {field: value for field, value in source_options(source, sources.get(source) or {}).items()
                     if field in fields}
            for source, fields in SOURCE_FIELDS.items()
        }
        return _plain(visible)

    def upgrade_starter(self, data_dir):
        """Replace untouched 0.4.5 example sections once, never a user's own research profile."""
        local = Path(__file__).resolve().parent
        with file_lock(self.lock_path):
            cfg, _ = self.load()
            topics = cfg.get("topics")
            if not isinstance(topics, list) or (topics and (not isinstance(topics[0], dict) or topics[0].get("id") != "main_topic_1")):
                return False
            previous = self.yaml().load(local / "starter_045.yaml")
            if topics != previous["topics"] and not (
                topics == [] and cfg.get("domain") == previous["domain"]
                and cfg.get("sources") == previous["sources"]
            ):
                return False
            defaults = self.yaml().load(local.parent / "config.example.yaml")
            cfg["topics"] = defaults["topics"]
            for name in ("domain", "ranking", "weekly"):
                if name not in cfg or cfg[name] == previous[name]:
                    cfg[name] = defaults[name]
            sources = cfg.setdefault("sources", {})
            for name, original in previous["sources"].items():
                if name not in sources or sources[name] == original:
                    sources[name] = defaults["sources"][name]
            _validated_warnings(cfg)
            examples = data_dir / "eval_set.json"
            if not examples.exists() or read_state(examples) == {"cases": []}:
                template = local.parent / "scripts/eval.example.json"
                atomic_write(examples, template.read_text(encoding="utf-8"))
            atomic_write(self.path, self._dump(cfg))
            return True

    def get(self):
        cfg, revision = self.load()
        return {"config": self.public(cfg), "revision": revision}

    @contextmanager
    def edit_zotero_web(self, changes):
        """Serialize credential writes and roll back settings if saving .env fails."""
        with file_lock(self.lock_path):
            original = None
            if changes:
                raw = self.path.read_text(encoding="utf-8")
                cfg = self.yaml().load(raw)
                existing = cfg.get("zotero") or {}
                if any(existing.get(key) != value for key, value in changes.items()):
                    self._apply_sections(cfg, {"zotero": changes})
                    atomic_write(self.path, self._dump(cfg))
                    original = raw
            try:
                yield
            except (OSError, ValueError):
                if original is not None:
                    atomic_write(self.path, original)
                raise

    def _dump(self, value):
        stream = io.StringIO()
        self.yaml().dump(value, stream)
        return stream.getvalue()

    def _apply_sections(self, cfg, changes):
        for key in FIELDS:
            if key not in changes:
                continue
            value = changes[key]
            if key == "topics":
                if not isinstance(value, list) or any(
                        not isinstance(row, dict) or not row.get("id") for row in value):
                    raise ConfigError("topics 必须为带 id 的子方向列表")
                existing = cfg.get("topics")
                if not isinstance(existing, list):
                    existing = []
                    cfg["topics"] = existing
                merged = _merge_topics(existing, value)
                if list(existing) != merged:
                    existing[:] = merged
                continue
            allowed = SECTION_FIELDS.get(key)
            if allowed is None:
                _assign(cfg, key, value)
                continue
            if not _is_mapping(value):
                raise ConfigError(f"{key} 必须为映射")
            editable = {field: value[field] for field in allowed if field in value}
            if not editable:
                continue
            section = cfg.get(key)
            if not _is_mapping(section):
                section = {}
                cfg[key] = section
            for field, submitted in editable.items():
                _assign(section, field, submitted)

    def save(self, changes, revision=None, *, validate_only=False):
        with file_lock(self.lock_path):
            cfg, head = self.load()
            if revision is not None and revision != head:
                raise ConfigError("配置已有其他改动，请重新载入后再保存")
            if not isinstance(changes, dict):
                raise ConfigError("config 必须为配置对象")
            previous_cron = (cfg.get("schedule") or {}).get("cron")
            self._apply_sections(cfg, changes)
            sources = changes.get("sources") or {}
            if not isinstance(sources, dict):
                raise ConfigError("sources 必须为映射")
            for source, editable in SOURCE_FIELDS.items():
                if source not in sources:
                    continue
                if not isinstance(sources[source], dict):
                    raise ConfigError(f"{source} 必须为映射")
                current = cfg.setdefault("sources", {}).setdefault(source, {})
                if source == "journals" and "issns" in sources[source]:
                    subscriptions = sources[source]["issns"]
                    if not isinstance(subscriptions, dict):
                        raise ConfigError("请按期刊名称填写 ISSN")
                    previous = current.get("issns") or {}
                    for name, value in subscriptions.items():
                        if previous.get(name) != value and not checked_issn(value):
                            raise ConfigError(f"请检查 {name} 的 ISSN 格式和末位校验码")
                for key in editable:
                    if key in sources[source]:
                        for name, value in source_options(source, {key: sources[source][key]}).items():
                            if name == key or name in current:
                                _assign(current, name, value)
            warnings = _validated_warnings(cfg)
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

    def add_topic(self, topic: dict) -> dict:
        """Append one topic atomically, validating id uniqueness and schema."""
        if not isinstance(topic, dict):
            raise ConfigError("子方向必须为映射")
        topic = _plain(topic)
        for key in ("id", "name", "direction"):
            if not str(topic.get(key) or "").strip():
                raise ConfigError(f"子方向缺少 {key}")
        with file_lock(self.lock_path):
            cfg, _ = self.load()
            topics = cfg.get("topics")
            if not isinstance(topics, list):
                topics = []
                cfg["topics"] = topics
            if any(isinstance(row, dict) and row.get("id") == topic["id"] for row in topics):
                raise ConfigError(f"子方向 id 已存在: {topic['id']}")
            topics.append(topic)
            warnings = _validated_warnings(cfg)
            output = self._dump(cfg)
            atomic_write(self.path, output)
            return {"config": self.public(cfg), "revision": self.revision(output),
                    "warnings": warnings}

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
