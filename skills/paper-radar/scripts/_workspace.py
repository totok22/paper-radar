"""Locate the repository even when invoked through an installed skill symlink."""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from paper_radar.config import load_config
from paper_radar.store import DEFAULT_STATE_DB, Store


def parser(description):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("-c", "--config", type=Path, default=ROOT / "config.yaml")
    return parser


def context(path):
    cfg = load_config(path)
    return cfg, Store(path.resolve().parent / cfg.get("state_db", DEFAULT_STATE_DB))


def rows(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, dict) and isinstance(data.get("papers"), list):
        data = data["papers"]
    if not isinstance(data, list) or any(not isinstance(r, (dict, str)) for r in data):
        raise SystemExit("输入须为论文条目数组")
    return data


def dump(data):
    print(json.dumps(data, ensure_ascii=False, indent=2))
