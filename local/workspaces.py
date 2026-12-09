"""Persist a registry of local Paper Radar configuration files."""
from __future__ import annotations

import configparser
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

from paper_radar.git_state import sanitize_remote_url
from paper_radar.state import atomic_write, file_lock
from scripts.init_workspace import init_workspace

_ROOT = Path(__file__).resolve().parents[1]
_MODES = ("local", "hybrid", "cloud")


class WorkspaceRegistry:
    def __init__(self, current_config_path: Path, registry_path: Path | None = None):
        self.current_config_path = Path(current_config_path).expanduser().resolve()
        if registry_path is None:
            configured_path = os.environ.get("PAPER_RADAR_WORKSPACES_FILE")
            registry_path = Path(configured_path) if configured_path else Path.home() / ".paper-radar" / "workspaces.json"
        self.registry_path = Path(registry_path).expanduser().resolve()
        self._lock_path = self.registry_path.with_name(self.registry_path.name + ".lock")

        with file_lock(self._lock_path):
            entries = self._read()
            if not any(Path(entry["config_path"]) == self.current_config_path for entry in entries):
                name = self.current_config_path.parent.name or self.current_config_path.stem
                entries.append(self._entry(name, self.current_config_path, "local", ""))
                self._write(entries)

    def list(self) -> list[dict]:
        return [self._metadata(entry) for entry in self._read()]

    def active_id(self) -> str | None:
        return next((entry["id"] for entry in self._read()
                     if Path(entry["config_path"]) == self.current_config_path), None)

    def add(
        self, name: str, config_path: str | Path, *, mode: str = "local",
        description: str = "", initialize: bool = False,
    ) -> dict:
        if not isinstance(name, str) or not name.strip():
            raise ValueError("请输入工作区名称")
        if not isinstance(config_path, (str, Path)) or not str(config_path).strip():
            raise ValueError("请输入工作区配置文件路径")
        if mode not in _MODES:
            raise ValueError("工作区模式须为 local、hybrid 或 cloud")
        if not isinstance(description, str):
            raise ValueError("工作区说明须为字符串")
        path = Path(config_path).expanduser().resolve()

        with file_lock(self._lock_path):
            entries = self._read()
            if any(Path(entry["config_path"]) == path for entry in entries):
                raise ValueError(f"配置文件已注册：{path}")
            if path.exists() and not path.is_file():
                raise ValueError(f"配置路径须为文件：{path}")
            if not path.is_file():
                if not initialize:
                    raise ValueError(f"配置文件不存在：{path}")
                self._initialize(path, mode=mode)
            entry = self._entry(name.strip(), path, mode, description.strip())
            entries.append(entry)
            self._write(entries)
        return self._metadata(entry)

    def remove(self, workspace_id: str) -> dict:
        with file_lock(self._lock_path):
            entries = self._read()
            entry = self._find(entries, workspace_id)
            if Path(entry["config_path"]) == self.current_config_path:
                raise ValueError("不能移除当前工作区")
            entries.remove(entry)
            self._write(entries)
        return self._metadata(entry)

    def get(self, workspace_id: str) -> dict:
        entry = self._metadata(self._find(self._read(), workspace_id))
        if not entry["exists"]:
            raise ValueError(f"配置文件不存在：{entry['config_path']}")
        return entry

    def _read(self) -> list[dict]:
        try:
            entries = json.loads(self.registry_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []
        if not isinstance(entries, list):
            raise ValueError(f"工作区注册表须为列表：{self.registry_path}")
        return entries

    def _write(self, entries: list[dict]) -> None:
        atomic_write(self.registry_path, json.dumps(entries, ensure_ascii=False, indent=2) + "\n")

    @staticmethod
    def _entry(name: str, path: Path, mode: str, description: str) -> dict:
        slug = re.sub(r"[^a-z0-9]+", "-", path.parent.name.lower()).strip("-") or "workspace"
        digest = hashlib.sha256(os.fsencode(path)).hexdigest()[:12]
        return {
            "id": f"{slug}-{digest}",
            "name": name,
            "config_path": str(path),
            "mode": mode,
            "description": description,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }

    @staticmethod
    def _find(entries: list[dict], workspace_id: str) -> dict:
        for entry in entries:
            if entry["id"] == workspace_id:
                return entry
        raise ValueError(f"未找到工作区：{workspace_id}")

    @staticmethod
    def _git_remote_url(root: Path) -> str | None:
        cfg_path = root / ".git" / "config"
        if not cfg_path.is_file():
            return None
        parser = configparser.ConfigParser()
        try:
            parser.read(cfg_path, encoding="utf-8")
        except (configparser.Error, OSError, UnicodeDecodeError):
            return None
        for section in ('remote "origin"', 'remote "upstream"'):
            if parser.has_option(section, "url"):
                cleaned = sanitize_remote_url(parser.get(section, "url"))
                if cleaned:
                    return cleaned
        for section in parser.sections():
            if section.startswith('remote "') and parser.has_option(section, "url"):
                cleaned = sanitize_remote_url(parser.get(section, "url"))
                if cleaned:
                    return cleaned
        return None

    def _metadata(self, entry: dict) -> dict:
        path = Path(entry["config_path"])
        has_git = (path.parent / ".git").exists()
        return {
            **entry,
            "exists": path.is_file(),
            "has_git": has_git,
            "remote_url": self._git_remote_url(path.parent) if has_git else None,
            "is_active": path == self.current_config_path,
        }

    @staticmethod
    def _initialize(path: Path, *, mode: str = "local") -> None:
        init_workspace(
            path.parent,
            config_name=path.name,
            local_only=(mode == "local"),
            with_workflow=(mode in {"hybrid", "cloud"}),
            template_root=_ROOT,
        )
