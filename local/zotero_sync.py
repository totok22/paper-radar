"""Read Zotero locally and write an allowlisted manifest for CI."""
from __future__ import annotations

import re
import shutil
import sqlite3
import tempfile
from collections import Counter
from contextlib import closing, contextmanager
from pathlib import Path

import requests
from pathspec import GitIgnoreSpec

from paper_radar.interests.zotero_source import title_hash
from paper_radar.models import arxiv_from_doi, norm_arxiv, norm_doi
from paper_radar.state import atomic_write, format_state, read_state
from paper_radar.store import now

API = "http://127.0.0.1:23119/api/users/0"
DEFAULT_DB = Path.home() / "Zotero/zotero.sqlite"


def _api_rows(endpoint):
    rows = []
    with requests.Session() as session:
        session.trust_env = False
        while True:
            response = session.get(API + endpoint, params={"start": len(rows), "limit": 100},
                                   headers={"Zotero-API-Version": "3"}, timeout=5, allow_redirects=False)
            response.raise_for_status()
            page = response.json()
            if not isinstance(page, list) or any(not isinstance(row.get("data"), dict) for row in page):
                raise ValueError("Zotero 本地 API 返回了无效数据")
            rows.extend(page)
            total = response.headers.get("Total-Results")
            if not page or (total and len(rows) >= int(total)) or (not total and len(page) < 100):
                return rows


def _from_api():
    collections = [{"key": d["key"], "name": d["name"], "parent": d.get("parentCollection") or None}
                   for row in _api_rows("/collections") for d in [row["data"]]]
    items = [r["data"] for r in _api_rows("/items/top") if r["data"].get("itemType") not in
             {"attachment", "note", "annotation"} and not r["data"].get("deleted")]
    return collections, items


@contextmanager
def _snapshot(path: Path):
    # The live DB can be exclusively locked. Copy the DB and sidecar only when
    # both are stable across the copy, then let SQLite replay the snapshot WAL.
    sources = [Path(str(path) + suffix) for suffix in ("", "-wal", "-journal")]

    def revision():
        result = []
        for src in sources:
            try:
                st = src.stat()
                result.append((st.st_ino, st.st_size, st.st_mtime_ns))
            except FileNotFoundError:
                result.append(None)
        return result

    if not path.is_file():
        raise FileNotFoundError("找不到 Zotero 数据库，请检查数据库路径或启动 Zotero 本地 API")
    with tempfile.TemporaryDirectory(prefix="paper-radar-zotero-") as work:
        for _ in range(4):
            before = revision()
            for src, prev in zip(sources, before):
                target = Path(work) / src.name
                try:
                    if prev:
                        shutil.copyfile(src, target)
                    else:
                        target.unlink(missing_ok=True)
                except FileNotFoundError:
                    break
            else:
                if revision() == before:
                    with closing(sqlite3.connect(Path(work) / path.name)) as db:
                        db.row_factory = sqlite3.Row
                        db.execute("PRAGMA query_only=ON")
                        yield db
                    return
        raise RuntimeError("Zotero 数据库正在写入，请稍后重试或启用本地 API")


def _from_sqlite(path):
    with _snapshot(path) as db:
        collections = [dict(row) for row in db.execute("""
            SELECT c.key, c.collectionName AS name, parent.key AS parent
            FROM collections c JOIN libraries l ON c.libraryID=l.libraryID
            LEFT JOIN collections parent ON c.parentCollectionID=parent.collectionID
            WHERE l.type='user' AND c.collectionID NOT IN (SELECT collectionID FROM deletedCollections)
        """)]
        items = {}
        for row in db.execute("""
            SELECT i.itemID, f.fieldName, v.value
            FROM items i JOIN libraries l ON l.libraryID=i.libraryID
            JOIN itemTypesCombined t ON t.itemTypeID=i.itemTypeID
            JOIN itemData d ON d.itemID=i.itemID
            JOIN fieldsCombined f ON f.fieldID=d.fieldID
            JOIN itemDataValues v ON v.valueID=d.valueID
            WHERE l.type='user' AND t.typeName NOT IN ('attachment', 'note', 'annotation')
              AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
              AND f.fieldName IN ('title', 'DOI', 'url', 'extra', 'archiveID', 'repository')
        """):
            items.setdefault(row["itemID"], {"collections": []})[row["fieldName"]] = row["value"]
        for row in db.execute("""
            SELECT ci.itemID, c.key FROM collectionItems ci JOIN collections c USING (collectionID)
            WHERE ci.collectionID NOT IN (SELECT collectionID FROM deletedCollections)
        """):
            if row["itemID"] in items:
                items[row["itemID"]]["collections"].append(row["key"])
        return collections, list(items.values())


def read_library(cfg: dict):
    source = cfg.get("local_source", "auto")
    if source in {"api", "auto"}:
        try:
            return _from_api()
        except (requests.RequestException, ValueError):
            if source == "api":
                raise
    return _from_sqlite(Path(cfg.get("db_path") or DEFAULT_DB).expanduser())


def collection_tree(collections, items):
    table = {c["key"]: dict(c) for c in collections}
    counts = Counter(key for row in items for key in row.get("collections", []))
    for key, row in table.items():
        names, seen = [row["name"]], {key}
        parent = row["parent"]
        while parent in table and parent not in seen:
            names.append(table[parent]["name"])
            seen.add(parent)
            parent = table[parent]["parent"]
        row["path"] = "/".join(reversed(names))
        row["count"] = counts[key]
    return sorted(table.values(), key=lambda r: (r["path"].casefold(), r["key"]))


def make_manifest(collections, items, options):
    tree = {row["key"]: row for row in collection_tree(collections, items)}
    rules = options.get("exclude") or []
    patterns = ["/" + tree[rule]["path"] + "/" if rule in tree else rule for rule in rules]
    exclude = GitIgnoreSpec.from_lines(patterns)
    mapping = options.get("collection_topics") or {}

    def included(key):
        row = tree.get(key)
        return bool(row and key not in rules and not exclude.match_file(row["path"] + "/")
                    and not exclude.match_file(row["path"]))

    records = {}
    seeds: dict[str, set[str]] = {}
    for item in items:
        keys = item.get("collections") or []
        allowed = [key for key in keys if included(key)]
        if keys and not allowed:
            continue
        meta = "\n".join(str(item.get(field) or "") for field in ("url", "extra", "archiveID", "repository"))
        found_doi = re.search(r"(?im)^doi:\s*(10\.\S+)", meta)
        doi = norm_doi(item.get("DOI") or (found_doi[1] if found_doi else None))
        if doi and not re.fullmatch(r"10\.\d{4,9}/\S+", doi):
            doi = None
        hit = re.search(r"(?:arxiv(?:\.org/(?:abs|pdf)/|:)|^)(\d{4}\.\d{4,5})(?:v\d+)?",
                        meta, re.I | re.M)
        aid = arxiv_from_doi(doi) or (norm_arxiv(hit[1]) if hit else None)
        record = {field: value for field, value in
                  (("doi", doi), ("arxiv_id", aid), ("title_hash", title_hash(item.get("title") or ""))) if value}
        if not record:
            continue
        records[tuple(sorted(record.items()))] = record
        ref = f"ARXIV:{aid}" if aid else f"DOI:{doi}" if doi else None
        for key in allowed:
            topic = mapping.get(key) or mapping.get(tree[key]["path"])
            if topic and ref:
                seeds.setdefault(topic, set()).add(ref)
    return {"schema": 1, "generated_at": now(), "records": [records[k] for k in sorted(records)],
            "seeds": {topic: sorted(refs) for topic, refs in sorted(seeds.items())}}


def sync(cfg, destination: Path, options):
    collections, items = read_library(cfg)
    manifest = make_manifest(collections, items, options)
    previous = read_state(destination)
    if all(previous.get(k) == manifest[k] for k in ("schema", "records", "seeds")):
        return previous
    atomic_write(destination, format_state(destination.name, manifest))
    return manifest
