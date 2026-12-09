from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import pymupdf
import pytest
import requests
import yaml

from local.fetch_pdf import Fetcher, validate_file
from local.server import create_server
from local.zotero_sync import make_manifest
from paper_radar.dedup import dedup
from paper_radar.git_state import GitState
from paper_radar.interests.zotero_source import excluded
from paper_radar.models import Paper, norm_title
from paper_radar.pdf import ieee_stamp_pdf, resolve_pdfs
from paper_radar.pipeline import effective_lookback
from paper_radar.rank.llm import normalize_review
from paper_radar.rank.signals import in_domain
from paper_radar.sources import citations
from paper_radar.state import read_state
from paper_radar.store import Store

ROOT = Path(__file__).resolve().parents[1]


def test_domain_and_unicode_dedup():
    cfg = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))
    assert in_domain(Paper("Off-road ground vehicles", "Compared with legged and quadruped baselines."), cfg["domain"])
    assert not in_domain(Paper("Quadruped control using MPC", "A quadruped controller."), cfg["domain"])
    assert in_domain(Paper("Quadruped locomotion"), {"strong_in": ["quadruped"], "exclude": []})
    assert norm_title("基于 ＭＰＣ 的跟踪") == "基于 mpc 的跟踪"
    p = Paper("越野轨迹跟踪", doi="10.1/work", abstract="long snippet " * 100, abstract_source="search_summary")
    a = Paper("车辆模型控制", openalex_id="https://openalex.org/W123")
    bridge = Paper("基于 ＭＰＣ 的车模", doi="10.1/work", openalex_id="W123",
                   abstract="Formal abstract", abstract_source="openalex")
    other = Paper("非结构化路面")
    assert dedup([p, a, bridge, other]) == [p, other]
    assert p.abstract == "Formal abstract"
    assert len(dedup([Paper("短标题"), Paper("短标题"), Paper("另一篇")])) == 2
    assert dedup([Paper("中文短论文", openalex_id="W123")], {"openalex:W123"}) == []
    for score in [0, 11, "NaN", float("inf")]:
        assert normalize_review({"tldr": "示例", "relevance": score}, set()) is None


def test_ieee_stamp_checked_before_acceptance(monkeypatch, tmp_path):
    link = "https://ieeexplore.ieee.org/stamp/stamp.jsp?arnumber=11373898"
    stamp = "https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=11373898&ref="
    assert ieee_stamp_pdf(link) == stamp
    assert ieee_stamp_pdf("https://other.example/stamp?arnumber=11373898") is None
    checked = []
    monkeypatch.setattr("paper_radar.pdf.confirm_pdf", lambda url, *_: checked.append(url) or True)
    p = Paper("A verified open IEEE article", url=link, doi="10.1109/example.1")
    assert resolve_pdfs([p], {"pdf": {"enabled": True}}, None) == 1
    assert checked == [stamp]
    assert p.pdf_link == stamp


def test_legacy_migration_and_schedule(tmp_path):
    legacy = tmp_path / "data/state.sqlite"
    legacy.parent.mkdir()
    with sqlite3.connect(legacy) as db:
        db.executescript("""
            CREATE TABLE pushed (key TEXT, norm_title TEXT, title TEXT, link TEXT, s2_ref TEXT,
                                 topic TEXT, score REAL, pushed_at TEXT, payload TEXT);
            CREATE TABLE feedback (key TEXT, label INTEGER, topic TEXT, title TEXT, s2_ref TEXT, created_at TEXT);
            CREATE TABLE runs (id INTEGER PRIMARY KEY, at TEXT, stats TEXT);
            CREATE TABLE cache (k TEXT PRIMARY KEY, v TEXT, created_at TEXT);
        """)
        date = "2026-11-01T00:00:00+00:00"
        db.execute("INSERT INTO pushed VALUES (?,?,?,?,?,?,?,?,?)",
                   ("arxiv:2408.04821", "", "无人车控制", "https://arxiv.org/abs/2408.04821", "ARXIV:2408.04821",
                    "test", 0.7, date, json.dumps({"llm": {"tldr": "中文"}})))
        db.execute("INSERT INTO feedback VALUES (?,?,?,?,?,?)",
                   ("arxiv:2408.04821", 1, "test", "无人车控制", "ARXIV:2408.04821", date))
        db.execute("INSERT INTO runs VALUES (?,?,?)", (1, date, '{"selected": 1}'))
        db.execute("INSERT INTO cache VALUES (?,?,?)", ("value", '{"a": 1}', date))
    original = legacy.read_bytes()
    with closing(Store(legacy)) as store:
        record = store.recent_pushed()[0]
        assert record["payload"]["llm"]["tldr"] == "中文"
        assert store.seen_titles() == {"无人车控制"}
        assert store.feedback_rows()[0]["label"] == 1
        assert store.cache_get("value") == {"a": 1}
        assert store.runs()[0]["stats"] == {"selected": 1}
    with closing(Store(legacy)) as store:
        assert len(store.runs()) == 1
    assert legacy.read_bytes() == original
    assert (tmp_path / ".cache/radar_cache.sqlite").is_file()
    cfg = {"schedule": {"auto_lookback": True, "min_lookback_days": 3, "max_lookback_days": 14}}
    test_time = datetime(2026, 11, 6, tzinfo=timezone.utc)
    assert effective_lookback(cfg, [{"at": test_time.isoformat(), "dry_run": True}, {"at": date}], today=test_time) == 6
    assert effective_lookback(cfg | {"_days_override": 2}, [{"at": date}], today=test_time) == 2


def test_zotero_manifest_dedup_and_privacy():
    cols = [{"key": "a", "name": "Lab", "parent": None},
            {"key": "b", "name": "Private", "parent": "a"},
            {"key": "c", "name": "Control", "parent": "a"}]
    items = [
        {"title": "仅本机可见的中文题名", "abstractNote": "secret", "collections": ["c"]},
        {"title": "Mapped paper", "DOI": "10.1016/example", "collections": ["c"], "extra": "secret"},
        {"title": "Personal note", "DOI": "10.1016/private", "collections": ["b"]},
    ]
    manifest = make_manifest(cols, items, {"exclude": ["Lab/Private/"], "collection_topics": {"c": "ctrl"}})
    assert manifest["seeds"] == {"ctrl": ["DOI:10.1016/example"]}
    assert len(manifest["records"]) == 2
    text = json.dumps(manifest, ensure_ascii=False)
    assert all(value not in text for value in ("仅本机", "secret", "Private", "Personal", "10.1016/private"))
    unknown = Paper("不相同的中文题名")
    assert excluded([Paper("仅本机可见的中文题名"), unknown], manifest) == [unknown]


def test_citation_version_and_s2_evidence(monkeypatch, tmp_path):
    doi = "10.1016/j.trc.2025.105487"
    version = {"DOI": doi, "title": ["VLM-MPC"], "container-title": ["Transportation Research Part C"],
               "type": "journal-article", "volume": "182", "page": "105487",
               "published": {"date-parts": [[2026, 1]]}}
    entry = {"arxiv_id": "2408.04821", "title": "VLM-MPC"}
    monkeypatch.setattr(citations, "_arxiv_meta", lambda aid: {"doi": doi})
    monkeypatch.setattr(citations, "crossref", lambda value: version if value == doi else {})
    found = citations.find_version({}, entry)
    assert found["doi"] == doi and found["venue"] == "Transportation Research Part C"
    assert citations._references(entry, found) == ["ARXIV:2408.04821", f"DOI:{doi}"]

    class ExampleGraph:
        def request(self, *args, **kwargs):
            return type("Response", (), {"status_code": 200, "json": lambda self: {"data": [{
                "citingPaper": {"title": "VLM-CASE: Context-adaptive safety envelopes",
                                "externalIds": {"ArXiv": "2607.05180"}, "publicationDate": "2026-07-06"},
                "contexts": ["We compare VLM-MPC as an experimental baseline."],
                "intents": ["result"], "isInfluential": True,
            }]}})()

    monkeypatch.setattr(citations, "get_client", lambda *_: ExampleGraph())
    monkeypatch.setattr(citations, "_work_ids", lambda *_: [])
    result = citations.citation_papers({}, entry, found, since="2026-07-01")
    assert len(result) == 1 and result[0].arxiv_id == "2607.05180"
    evidence = result[0].signals["citation_context"][0]
    assert evidence["influential"] and "baseline" in evidence["contexts"][0]
    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        paper = Paper("VLM-MPC trajectories", arxiv_id="2408.04821")
        store.mark_pushed([paper])
        store.merge("versions.json", {"2408.04821": found})
        assert f"doi:{doi}" in store.seen_keys()


def _git(path, *args):
    return subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True, text=True).stdout.strip()


def test_git_state_union_and_unrelated_index(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_AUTHOR_NAME", "Radar Test")
    monkeypatch.setenv("GIT_AUTHOR_EMAIL", "test@example.test")
    monkeypatch.setenv("GIT_COMMITTER_NAME", "Radar Test")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "test@example.test")
    origin, cloud, local = (tmp_path / name for name in ("origin", "cloud", "local"))
    origin.mkdir()
    cloud.mkdir()
    _git(origin, "init", "--bare", "-b", "main")
    _git(cloud, "init", "-b", "main")
    _git(cloud, "remote", "add", "origin", str(origin))
    cfg = cloud / "config.yaml"
    cfg.write_text("private: local\nschedule: daily\n")
    _git(cloud, "add", "config.yaml")
    _git(cloud, "commit", "-m", "seed")
    _git(cloud, "push", "-u", "origin", "main")
    _git(tmp_path, "clone", str(origin), str(local))
    (local / "unrelated").write_text("local staged\n")
    _git(local, "add", "unrelated")
    (local / "config.yaml").write_text("private: local\nschedule: weekly\n")
    for root, aid in ((cloud, "2408.04821"), (local, "2507.15266")):
        with closing(Store(root / "data/state.sqlite")) as store:
            store.mark_pushed([Paper("A test paper with id " + aid, arxiv_id=aid)])
            store.add_feedback(f"arxiv:{aid}", 1, "topic", aid, f"ARXIV:{aid}")
    GitState(cloud).push("cloud", paths=["data/pushed.jsonl", "data/feedback.jsonl"])
    GitState(local).pull()
    assert "schedule: weekly" in (local / "config.yaml").read_text()
    GitState(local).push("local")
    assert _git(local, "diff", "--cached", "--name-only") == "unrelated"
    assert "unrelated" not in _git(origin, "ls-tree", "-r", "--name-only", "main")
    data = _git(origin, "show", "main:data/pushed.jsonl")
    assert len(data.splitlines()) == 2
    assert '"label": 1' in _git(origin, "show", "main:data/feedback.jsonl")
    assert "schedule: weekly" in _git(origin, "show", "main:config.yaml")


def test_git_deletion_blocks_stale_history_and_accepts_a_later_recommendation(tmp_path, monkeypatch):
    for name in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{name}_NAME", "Radar Test")
        monkeypatch.setenv(f"GIT_{name}_EMAIL", "test@example.test")
    origin, cloud, local = (tmp_path / name for name in ("origin", "cloud", "local"))
    origin.mkdir()
    cloud.mkdir()
    _git(origin, "init", "--bare", "-b", "main")
    _git(cloud, "init", "-b", "main")
    _git(cloud, "remote", "add", "origin", str(origin))
    paper = Paper("A recommendation eligible for permanent deletion", arxiv_id="2501.12345", doi="10.123/alias")
    alias = Paper(paper.title, doi=paper.doi)
    with closing(Store(cloud / "data/state.sqlite")) as store:
        store.mark_pushed([paper, alias])
        store.add_feedback(alias.key, 1, "topic", alias.title, alias.s2_ref)
    _git(cloud, "add", "data")
    _git(cloud, "commit", "-m", "seed")
    _git(cloud, "push", "-u", "origin", "main")
    _git(tmp_path, "clone", str(origin), str(local))

    with closing(Store(local / "data/state.sqlite")) as store:
        old, = [row for row in store.recent_pushed() if row["key"] == paper.key]
        assert set(store.delete_paper(paper.key, old["pushed_at"])) == {paper.key, alias.key}
        assert not store.seen_keys() and not store.seen_titles()
    GitState(local).push("delete", paths=["data/paper_deletions.json"])
    assert _git(origin, "show", "main:data/pushed.jsonl") == ""
    assert _git(origin, "show", "main:data/feedback.jsonl") == ""
    assert paper.title not in _git(origin, "show", "main:data/paper_deletions.json")

    with closing(Store(cloud / "data/state.sqlite")) as store:
        # This checkout has not imported the deletion. Editing an old row changes only its state timestamp.
        stale, = store.update_paper_state([paper.key], inbox_state="archived")
        store.add_feedback(paper.key, -1, "topic", paper.title, paper.s2_ref, pushed_at=old["pushed_at"])
    GitState(cloud).push("stale update", paths=["data/pushed.jsonl", "data/feedback.jsonl"])
    assert _git(origin, "show", "main:data/pushed.jsonl") == ""
    assert _git(origin, "show", "main:data/feedback.jsonl") == ""

    with closing(Store(cloud / "data/state.sqlite")) as store:
        store.mark_pushed([paper])
        store.merge("pushed.jsonl", [stale])
    GitState(cloud).push("new delivery", paths=["data/pushed.jsonl"])
    GitState(local).pull()
    with closing(Store(local / "data/state.sqlite")) as store:
        new, = store.recent_pushed()
        assert new["pushed_at"] > old["pushed_at"] and new["inbox_state"] == "active"
        assert store.seen_keys() == {paper.key, alias.key}
        assert store.feedback_rows() == []
        with pytest.raises(ValueError, match="重新推荐"):
            store.delete_paper(paper.key, old["pushed_at"])


def _pdf(path, title):
    with pymupdf.open() as document:
        page = document.new_page()
        page.insert_text((60, 80), title)
        document.save(path)


def test_console_http_end_to_end(tmp_path, monkeypatch):
    cfg = tmp_path / "config.yaml"
    cfg.write_text("topics:\n  - {id: ctrl, name: 控制, direction: 运动控制, description: tracking}\n"
                   "  - {id: ctrl_mpc, name: MPC, direction: 运动控制, description: tracking, "
                   "positive: [{id: 'ARXIV:2408.04821'}]}\n"
                   "schedule: {cron: '30 0 * * *'}\nweekly: {weekday: -1}\n", encoding="utf-8")
    workflow = tmp_path / ".github/workflows/daily.yml"
    workflow.parent.mkdir(parents=True)
    workflow.write_text('on:\n  schedule:\n    - cron: "30 0 * * *"\n')
    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        p = Paper("Vehicle Path Tracking on Rough Terrain", arxiv_id="2408.04821", authors=["A. Author"])
        p.best_topic = "ctrl"
        p.final_score = 0.8
        store.mark_pushed([p])
        (store.data_dir / "eval_set.json").write_bytes((ROOT / "data/eval_set.json").read_bytes())
    monkeypatch.setattr("local.fetch_pdf._download", lambda _url, path: _pdf(path, p.title))
    monkeypatch.setattr("local.zotero_sync.read_library", lambda _cfg: (
        [{"key": "A", "name": "Articles", "parent": None}],
        [{"title": "测试中文论文", "DOI": "10.1234/example", "collections": ["A"]}],
    ))
    server = create_server(cfg, port=0)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    url = f"http://127.0.0.1:{server.server_port}"

    def get(path):
        response = requests.get(url + path, timeout=5)
        response.raise_for_status()
        return response.json()

    def post(path, payload):
        response = requests.post(url + path, json=payload, timeout=5)
        response.raise_for_status()
        return response.json()

    def finish(job):
        for _ in range(100):
            current = get("/api/jobs/" + job["id"])
            if current["status"] not in {"running", "queued"}:
                assert current["status"] == "succeeded", current["error"]
                return current["result"]
            time.sleep(0.015)
        pytest.fail("job did not finish")

    try:
        assert requests.get(url, timeout=5).status_code == 200
        assert requests.get(url + "/app.js", timeout=5).headers["Content-Type"].startswith("text/javascript")
        assert get("/api/github/proxy") == {"mode": "inherit", "address": ""}
        assert post("/api/github/proxy", {"mode": "manual", "address": "7890"})["address"] == "http://127.0.0.1:7890"
        assert requests.get(url + "/api/papers", headers={"Host": "example.com"}, timeout=5).status_code == 403
        assert requests.post(url + "/api/feedback", headers={"Origin": "https://example.com"},
                             json={"key": p.key, "label": 1}, timeout=5).status_code == 403
        assert get("/api/papers?q=tracking")["papers"][0]["key"] == p.key
        assert post("/api/feedback", {"key": p.key, "label": 1})["label"] == 1
        assert post("/api/read", {"key": p.key, "read": True})["read"]
        assert get("/api/papers")["papers"][0]["read"]
        assert requests.post(url + "/api/export", json={"keys": [p.key], "format": "ris"},
                             timeout=5).text.startswith("TY  -")
        watch = post("/api/watchlist", {"add": [{"title": p.title, "arxiv_id": p.arxiv_id}]})
        assert watch["papers"][0]["arxiv_id"] == p.arxiv_id
        assert get("/api/zotero/tree")["collections"][0]["count"] == 1
        manifest = finish(post("/api/zotero/sync", {"collection_topics": {"A": "ctrl"}}))
        assert manifest["records"] == 1
        assert read_state(tmp_path / "data/zotero_manifest.json")["seeds"]["ctrl"] == ["DOI:10.1234/example"]
        result = finish(post("/api/fetch", {"keys": [p.key]})["jobs"][0])["items"][0]
        assert result["status"] == "open_access_downloaded" and result["pages"] == 1
        pdf = requests.get(url + "/api/papers/" + quote(p.key, safe="") + "/pdf",
                           headers={"Range": "bytes=0-4"}, timeout=5)
        assert pdf.status_code == 206 and pdf.content == b"%PDF-"
        assert get("/api/papers")["papers"][0]["downloaded"]
        assert finish(post("/api/eval", {}))["failed"] == 0
        current = get("/api/config")
        current["config"]["schedule"]["cron"] = "45 1 * * *"
        assert post("/api/config/validate", current)["warnings"] == []
        response = requests.put(url + "/api/config", json=current, timeout=5)
        assert response.status_code == 200 and "45 1" in workflow.read_text()
        assert requests.put(url + "/api/config", json=current, timeout=5).status_code == 400
    finally:
        server.shutdown()
        server.server_close()
        server.app.jobs.close()
        worker.join(timeout=2)


def test_pdf_title_validation_and_manual_auth(tmp_path, monkeypatch):
    path = tmp_path / "wrong.pdf"
    _pdf(path, "An unrelated paper")
    paper = Paper("Long expected paper title", doi="10.1109/example")
    with pytest.raises(ValueError, match="未匹配"):
        validate_file(path, paper)
    monkeypatch.setattr("local.fetch_pdf.resolve_pdfs", lambda *args: 0)
    monkeypatch.setattr("local.fetch_pdf._institutional", lambda *args:
                        ({"status": "carsi_waiting_user", "reason": "login"}, []))
    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        fetcher = Fetcher({}, store)
        assert fetcher.fetch(paper)["status"] == "carsi_waiting_user"
        assert fetcher.path_for(paper.key) is None


def test_cleared_feedback_leaves_no_negative_seed(tmp_path):
    from paper_radar.interests.base import Topic
    from paper_radar.interests.feedback_source import FeedbackInterestSource

    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        p = Paper("A learned vehicle controller", arxiv_id="2408.04821")
        store.add_feedback(p.key, 1, "ctrl", p.title, p.s2_ref)
        store.add_feedback(p.key, 0, "ctrl", p.title, p.s2_ref)
        topic = Topic("ctrl", "Control", "Control", "Vehicle control")
        FeedbackInterestSource(store).contribute({"ctrl": topic})
    assert not topic.negative_ids and not topic.positive_ids


def test_citation_empty_s2_page_is_recoverable():
    class EmptyGraph:
        def request(self, *args, **kwargs):
            return type("Response", (), {"status_code": 200, "json": lambda self: {"data": None}})()

    assert citations._s2_edges(EmptyGraph(), "ARXIV:2408.04821", "references", "") == []


@pytest.mark.parametrize("paper, is_cnki", [
    (Paper("Vehicle control design indexed by IEEE", doi="10.1109/test"), False),
    (Paper("基于模型预测控制的车辆试验研究"), True),
])
def test_institutional_fallback_and_pdf_validation(tmp_path, monkeypatch, paper, is_cnki):
    script = tmp_path / "batch_download.mjs"
    script.touch()
    monkeypatch.setenv("PAPER_RADAR_DOWNLOADER", str(script))
    monkeypatch.setenv("PAPER_RADAR_NODE", "node")
    monkeypatch.setattr("local.fetch_pdf.resolve_pdfs", lambda *_: 0)
    calls = []

    def fake_adapter(args, **kwargs):
        calls.append(args)
        assert "--import" in args and "--no-si" in args
        work = Path(args[args.index("--out") + 1])
        if not is_cnki and "--route" not in args:
            result = {"status": "credentials_missing"}
        else:
            assert args[args.index("--route") + 1] == ("cnki" if is_cnki else "web_access")
            result = {"status": "downloaded"}
            out = work / "article.pdf"
            with pymupdf.open() as document:
                page = document.new_page()
                page.insert_text((60, 80), paper.title, fontname="china-s" if is_cnki else "helv")
                document.save(out)
        (work / "manifest.json").write_text(json.dumps({"results": [result]}))
        return subprocess.CompletedProcess(args, 0, stdout=b"", stderr=b"")

    monkeypatch.setattr("local.fetch_pdf.subprocess.run", fake_adapter)
    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        fetched = Fetcher({}, store).fetch(paper)
        assert fetched["status"] == "downloaded" and fetched["pages"] == 1
        assert len(calls) == (1 if is_cnki else 2)


def test_seed_fallback_with_s2_unavailable(tmp_path, monkeypatch):
    from paper_radar.interests.base import Topic
    from paper_radar.interests.seeds import enrich_seed_texts

    empty = type("EmptyS2", (), {"paper_batch": lambda self, ids, fields: [None] * len(ids)})()
    monkeypatch.setattr("paper_radar.interests.seeds.get_client", lambda *_: empty)
    monkeypatch.setattr(citations, "_arxiv_meta", lambda _: {"title": "VLM-MPC", "abstract": "Primary abstract"})
    t = Topic("ctrl", "Control", "Control", "Tracking", positive_ids=["ARXIV:2408.04821"])
    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        assert enrich_seed_texts({"ctrl": t}, store) == 1
        assert t.positive_texts == ["VLM-MPC. Primary abstract"]
        assert store.cache_get("seed:ARXIV:2408.04821") == t.positive_texts[0]


def test_legacy_remote_history_and_published_schedule(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_AUTHOR_NAME", "Radar Test")
    monkeypatch.setenv("GIT_AUTHOR_EMAIL", "test@example.test")
    monkeypatch.setenv("GIT_COMMITTER_NAME", "Radar Test")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "test@example.test")
    origin, cloud, console = (tmp_path / name for name in ("origin.git", "cloud", "console"))
    origin.mkdir()
    cloud.mkdir()
    _git(origin, "init", "--bare", "-b", "main")
    _git(cloud, "init", "-b", "main")
    _git(cloud, "remote", "add", "origin", str(origin))
    (cloud / "data").mkdir()
    db = cloud / "data/state.sqlite"
    with closing(sqlite3.connect(db)) as conn:
        conn.executescript("""
            CREATE TABLE pushed(key TEXT, title TEXT, link TEXT, topic TEXT, score REAL,
                                pushed_at TEXT, payload TEXT);
            CREATE TABLE feedback(key TEXT, label INT, created_at TEXT);
            CREATE TABLE runs(id INTEGER, at TEXT, stats TEXT);
            INSERT INTO pushed VALUES('arxiv:2408.04821','Legacy remote PDF','https://arxiv.org/abs/2408.04821',
                'ctrl',0.8,'2026-11-10T02:00:00+00:00','{}');
            INSERT INTO runs VALUES(1,'2026-11-10T02:00:00+00:00','{"selected":1}');
        """)
    workflow = cloud / ".github/workflows/daily.yml"
    workflow.parent.mkdir(parents=True)
    workflow.write_text("on:\n  schedule:\n    - cron: '30 0 * * *'\n  workflow_dispatch:\n")
    (cloud / "config.yaml").write_text("lookback_days: 3\n")
    _git(cloud, "add", ".")
    _git(cloud, "commit", "-m", "legacy")
    _git(cloud, "push", "origin", "main")
    _git(tmp_path, "clone", str(origin), str(console))
    (console / "data/state.sqlite").unlink()
    (console / "config.yaml").write_text("lookback_days: 90\n")
    git = GitState(console)
    assert git.pull()["legacy"]
    assert not git.pull()["legacy"]
    with closing(Store(console / "data/state.sqlite")) as store:
        assert store.recent_pushed()[0]["title"] == "Legacy remote PDF"
        assert len(store.runs()) == 1
    git.publish_schedule("origin", "main", "30 0 * * 1", "30 0 * * *")
    assert "30 0 * * 1" in _git(origin, "show", "main:.github/workflows/daily.yml")
    assert "30 0 * * 1" in _git(origin, "show", "main:config.yaml")
    assert (console / "config.yaml").read_text() == "lookback_days: 90\n"
    from paper_radar.git_state import GitError
    with pytest.raises(GitError, match="云端周期已更新"):
        git.publish_schedule("origin", "main", "30 0 * * 4", "30 0 * * *")


def test_github_operations_use_configured_proxy(monkeypatch, tmp_path):
    import base64
    from local.github_ci import GitHubCI
    from paper_radar.git_state import GitError, proxy_setting

    git = GitState(tmp_path, proxy=proxy_setting("manual", "7890"))
    monkeypatch.setattr(git, "upstream", lambda: ("origin", "feature"))
    monkeypatch.setattr(git, "output", lambda *args: "https://github.com/example/paper-radar.git")
    seen = []
    paused = False

    def fake_gh(args, **kwargs):
        nonlocal paused
        assert kwargs["env"]["HTTPS_PROXY"] == "http://127.0.0.1:7890"
        assert kwargs["env"]["GH_PROMPT_DISABLED"] == "1"
        method, path = args[5:7]
        seen.append((method, path))
        if path.endswith("/disable") or path.endswith("/enable"):
            paused = path.endswith("/disable")
            return subprocess.CompletedProcess(args, 0, "", "")
        if path.endswith("/dispatches"):
            assert json.loads(kwargs["input"]) == {"ref": "main", "inputs": {"dry_run": "false"}}
            return subprocess.CompletedProcess(args, 0, "", "")
        if "/contents/" in path:
            data = {"content": base64.b64encode(
                b"on:\n  schedule:\n    - cron: '30 0 * * *'\n  workflow_dispatch:\n").decode()}
        elif path.endswith("daily.yml"):
            data = {"state": "disabled_manually" if paused else "active",
                    "html_url": "https://github.com/example/paper-radar/actions/workflows/daily.yml"}
        else:
            data = {"default_branch": "main"}
        return subprocess.CompletedProcess(args, 0, json.dumps(data), "")

    monkeypatch.setattr("local.github_ci.subprocess.run", fake_gh)
    ci = GitHubCI(git)
    assert ci.status()["cron"] == ["30 0 * * *"]
    assert ci.change_state(False)["state"] == "disabled_manually"
    with pytest.raises(GitError, match="恢复"):
        ci.dispatch()
    assert ci.change_state(True)["state"] == "active"
    assert ci.dispatch()["submitted"]
    assert seen[-1][1].endswith("/dispatches")


def test_direct_and_invalid_proxy():
    from paper_radar.git_state import proxy_setting

    assert proxy_setting("manual", "http://127.0.0.1:8080/")["address"] == "http://127.0.0.1:8080"
    for value in ("http://user:secret@localhost:8888", "http://localhost", "0", "65536", "file:///tmp/proxy"):
        with pytest.raises(ValueError):
            proxy_setting("manual", value)
    direct = GitState(Path("."), proxy=proxy_setting("direct"))
    assert direct.network_env({"HTTPS_PROXY": "stale", "NO_PROXY": "*", "KEEP": "1"}) == {"KEEP": "1"}


@pytest.mark.skipif(sys.platform != "win32", reason="Requires Windows file locking")
def test_windows_file_lock_serializes_threads(tmp_path):
    from paper_radar.state import file_lock

    path = tmp_path / "state.lock"
    started, acquired = threading.Event(), threading.Event()

    def worker():
        started.set()
        with file_lock(path):
            acquired.set()

    with file_lock(path):
        thread = threading.Thread(target=worker)
        thread.start()
        assert started.wait(2)
        assert not acquired.wait(0.1)
    thread.join(timeout=2)
    assert acquired.is_set()
