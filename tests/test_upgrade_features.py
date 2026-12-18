"""Offline regression coverage for Paper Radar's local and cloud upgrades."""
from __future__ import annotations

import json
from contextlib import closing
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
from http.client import HTTPConnection
from io import BytesIO
from pathlib import Path
from subprocess import CompletedProcess
from threading import Thread
from types import SimpleNamespace
from urllib.parse import quote

import numpy as np
import pymupdf
import pytest
import requests
import yaml
from ruamel.yaml import YAML

from local import download_providers, github_ci
from local.adhoc_store import AdhocStore
from local.config_edit import ConfigEditor
from local.download_providers import DirectInstitutionalHttpProvider, NatureDownloaderProvider
from local.fetch_pdf import Fetcher
from local.github_ci import GitHubCI, list_gh_accounts
from local.server import Console, create_server
from local.zotero_sync import make_manifest
from paper_radar import adhoc, pipeline
from paper_radar.config import load_config
from paper_radar.git_state import GitState
from paper_radar.interests import Topic, build_topics
from paper_radar.interests.base import topic_profile_summary
from paper_radar.interests.seeds import enrich_seed_texts
from paper_radar.interests.zotero_source import ZoteroInterestSource, excluded, load_manifest
from paper_radar.models import Paper, norm_title
from paper_radar.rank import score
from paper_radar.sources import deepseek_search
from paper_radar.sources.openalex import OpenAlexSource
from paper_radar.state import format_state, merge_state, read_state
from paper_radar.store import Store
from paper_radar.validate import ConfigError


ROOT = Path(__file__).resolve().parents[1]
TOPIC = {"id": "graphs", "name": "Graph learning", "direction": "Machine learning",
         "description": "Graph neural networks and message passing",
         "query": "graph neural networks"}
WEBHOOK = "https://example.invalid/feishu"


def unexpected_call(*args, **kwargs):
    pytest.fail("Unexpected external request or subprocess")


@pytest.fixture(autouse=True)
def isolate_external_services(monkeypatch, tmp_path):
    monkeypatch.setattr(requests.Session, "request", unexpected_call)
    for name in ("FEISHU_WEBHOOK", "FEISHU_SECRET", "FEISHU_APP_ID", "FEISHU_APP_SECRET",
                 "FEISHU_RECEIVE_ID", "LLM_API_KEY", "EMBED_API_KEY", "ZOTERO_ID", "ZOTERO_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))


@pytest.fixture
def state(tmp_path):
    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        yield store


@pytest.fixture
def config_path(tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text(yaml.safe_dump({
        "topics": [TOPIC],
        "domain": {"enabled": False},
        "schedule": {"cron": "30 0 * * 1"},
        "sources": {"openalex": {"enabled": True}},
        "quality": {"hf_upvotes": False, "author_hindex": False, "openreview": False},
        "report_dir": str(tmp_path / "reports"),
        "state_db": str(tmp_path / "data/state.sqlite"),
    }), encoding="utf-8")
    return path


def test_example_config_uses_canonical_fields(tmp_path):
    # Copy the shipped file so the developer's adjacent .env cannot affect it.
    path = tmp_path / "config.example.yaml"
    path.write_bytes((ROOT / path.name).read_bytes())
    template = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert all(topic["query"] for topic in template["topics"])
    assert {"top_k", "top_n"} <= template["ranking"].keys()
    assert "per_query" in template["sources"]["openalex"]
    assert "queries_per_topic" in template["sources"]["deepseek_search"]
    assert template["schedule"]["lookback_mode"] == "adaptive"
    assert template["schedule"]["first_lookback_days"] == 14
    assert "skip_if_empty" in template["feishu"]
    assert "interests" in template and template["zotero"]["enabled"] is False
    cfg = load_config(path)
    assert cfg["_warnings"] == []
    assert all(topic["query"] for topic in cfg["topics"])
    assert cfg["ranking"]["top_k"] >= cfg["ranking"]["top_n"] > 0
    assert cfg["sources"]["openalex"]["per_query"] > 0
    assert cfg["sources"]["deepseek_search"]["queries_per_topic"] > 0
    assert cfg["schedule"]["overlap_days"] == 1
    assert cfg["feishu"]["skip_if_empty"] is True
    assert cfg["interests"] == {"use_manual_seeds": True, "use_zotero": True, "use_feedback": True}
    assert cfg["zotero"]["enabled"] is False


def test_legacy_config_aliases_are_normalized(tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text(yaml.safe_dump({
        "topics": [{**TOPIC, "query": "", "queries": ["graph networks", "graph pooling", "graph pooling"],
                    "extra_queries": ["message passing", "graph networks"]}],
        "ranking": {"top_k_llm": 17, "final_top_n": 5},
        "sources": {"openalex": {"per_topic": 9}, "deepseek_search": {"max_queries": 2}},
        "zotero": {"manifest_path": "data/legacy.json"},
    }), encoding="utf-8")
    cfg = load_config(path)
    assert cfg["topics"][0]["query"] == "graph networks"
    assert cfg["topics"][0]["extra_queries"] == ["message passing", "graph pooling"]
    assert (cfg["ranking"]["top_k"], cfg["ranking"]["top_n"]) == (17, 5)
    assert cfg["sources"]["openalex"]["per_query"] == 9
    assert cfg["sources"]["deepseek_search"]["queries_per_topic"] == 2
    assert cfg["zotero"]["manifest"]["path"] == "data/legacy.json"


@pytest.mark.parametrize("suffix", ["", "peer reviewed"])
def test_deepseek_generic_queries_omit_legacy_driving_suffix(monkeypatch, suffix):
    calls = []

    def search(method, url, *, json, **kwargs):
        assert method == "POST"
        calls.append(json["query"])
        return SimpleNamespace(status_code=200, json=lambda: {"results": []})

    monkeypatch.setattr(deepseek_search, "request", search)
    monkeypatch.setattr(deepseek_search, "shanghai_today", lambda: "2026-01-20")
    topics = build_topics({"topics": [{**TOPIC, "extra_queries": ["graph pooling"]}]})
    source = deepseek_search.DeepSeekSearchSource(
        {"api_key": "fake-search-key", "queries_per_topic": 3, "query_suffix": suffix},
        {"domain": {"enabled": False}, "lookback_days": 3},
    )
    assert source.fetch(topics) == []
    assert len(calls) == 4
    assert all(query.startswith(TOPIC["query"]) for query in calls[:3])
    assert calls[3].startswith("graph pooling")
    assert all("autonomous driving" not in query and "after:2026-01-13" in query for query in calls)
    if suffix:
        assert all(suffix in query for query in calls)


@pytest.mark.parametrize(("overlap", "expected"), [(0, 5), (2, 7), (7, 10)])
def test_effective_lookback_applies_overlap_and_clamps(overlap, expected):
    cfg = {"schedule": {"auto_lookback": True, "overlap_days": overlap,
                        "min_lookback_days": 3, "max_lookback_days": 10}}
    runs = [
        {"at": "2026-01-19T00:00:00+00:00", "success": False},
        {"at": "2026-01-18T00:00:00+00:00", "dry_run": True},
        {"at": "2026-01-17T00:00:00+00:00", "stats": {"no_mark": True}},
        {"at": "2026-01-15T00:00:00+00:00", "success": True},
    ]
    today = datetime(2026, 1, 20, tzinfo=timezone.utc)
    assert pipeline.effective_lookback(cfg, runs, today=today) == expected


@pytest.fixture
def graph_paper():
    return Paper(
        "Graph Neural Networks with Adaptive Message Passing",
        abstract="Graph neural networks improve message passing across sparse graphs. " * 2,
        arxiv_id="2601.01234", authors=["Ada Graph"], best_topic=TOPIC["id"],
    )


@pytest.mark.parametrize(("mode", "notify", "webhook"), [
    pytest.param("local", "auto", "", id="no-webhook"),
    pytest.param("ci", "none", WEBHOOK, id="explicitly-silent"),
])
def test_pipeline_local_delivery(config_path, state, graph_paper, monkeypatch, mode, notify, webhook):
    monkeypatch.setenv("FEISHU_WEBHOOK", webhook)
    monkeypatch.setattr(OpenAlexSource, "fetch", lambda self, topics: [graph_paper])
    monkeypatch.setattr(pipeline, "resolve_pdfs", lambda *args: None)
    monkeypatch.setattr(pipeline.feishu, "send", unexpected_call)
    monkeypatch.setattr(pipeline.feishu_files, "deliver", unexpected_call)
    cfg = load_config(config_path)
    assert cfg["feishu"]["webhook"] == webhook
    stats = pipeline.run(cfg, dry_run=False, mode=mode, notify=notify)["stats"]

    assert stats["selected"] == 1
    assert stats["delivery"] == "local"
    assert stats["delivery_failed"] is False
    assert stats["pushed_cards"] == 0
    assert graph_paper.title in Path(stats["report"]).read_text(encoding="utf-8")
    assert [(row["key"], row["delivery"]) for row in read_state(state.data_dir / "pushed.jsonl")] == [
        (graph_paper.key, "local"),
    ]
    run, = state.runs()
    assert run["success"] is True and run["dry_run"] is False
    assert run["mode"] == mode
    assert run["stats"] == stats


def test_feishu_skip_if_empty_does_not_send(config_path, state, monkeypatch):
    monkeypatch.setenv("FEISHU_WEBHOOK", WEBHOOK)
    monkeypatch.setattr(OpenAlexSource, "fetch", lambda self, topics: [])
    monkeypatch.setattr(pipeline.feishu, "build_cards", unexpected_call)
    monkeypatch.setattr(pipeline.feishu, "send", unexpected_call)
    cfg = load_config(config_path)
    cfg["feishu"]["skip_if_empty"] = True
    stats = pipeline.run(cfg)["stats"]

    assert stats["selected"] == stats["pushed_cards"] == 0
    assert stats["skipped_empty"] is True
    assert state.recent_pushed() == []
    assert state.runs()[0]["success"] is True


@pytest.mark.parametrize("inbox_state", ["archived", "hidden"])
def test_paper_state_merge_preserves_inbox_and_dedup_independently(
    state, graph_paper, monkeypatch, inbox_state,
):
    monkeypatch.setattr("paper_radar.store.now", lambda: "2026-01-10T00:00:00+00:00")
    state.mark_pushed([graph_paper])
    remote = state.recent_pushed()
    assert remote[0]["inbox_state"] == "active"
    monkeypatch.setattr("paper_radar.store.now", lambda: "2026-01-11T00:00:00+00:00")
    state.update_paper_state([graph_paper.key], inbox_state=inbox_state)

    assert state.recent_pushed(inbox_state=inbox_state)[0]["key"] == graph_paper.key
    assert state.seen_keys() == {graph_paper.key}
    assert state.seen_titles() == {norm_title(graph_paper.title)}
    local = state.recent_pushed()
    for left, right in [(remote, local), (local, remote)]:
        assert merge_state("pushed.jsonl", left, right) == local

    monkeypatch.setattr("paper_radar.store.now", lambda: "2026-01-12T00:00:00+00:00")
    state.update_paper_state([graph_paper.key], dedup_cleared=True)
    assert state.seen_keys() == state.seen_titles() == set()
    cleared = state.recent_pushed()
    assert cleared[0]["inbox_state"] == inbox_state
    assert cleared[0]["dedup_cleared"] is True
    assert merge_state("pushed.jsonl", cleared, remote) == cleared
    state.merge("pushed.jsonl", remote)
    assert state.recent_pushed() == cleared
    assert state.seen_keys() == state.seen_titles() == set()


def test_feedback_tombstone_survives_merging_old_feedback(state, graph_paper, monkeypatch):
    path = state.data_dir / "feedback.jsonl"
    monkeypatch.setattr("paper_radar.store.now", lambda: "2026-01-10T00:00:00+00:00")
    state.add_feedback(graph_paper.key, -1, TOPIC["id"], graph_paper.title, graph_paper.s2_ref,
                       actor="reviewer", scope="personal")
    remote = read_state(path)
    assert state.feedback_rows() == remote
    monkeypatch.setattr("paper_radar.store.now", lambda: "2026-01-11T00:00:00+00:00")
    state.clear_feedback(graph_paper.key)
    assert state.feedback_rows() == state.feedback_rows(actor="reviewer") == []

    local = read_state(path)
    assert [(row["key"], row["label"]) for row in local] == [(graph_paper.key, -1), (graph_paper.key, 0)]
    assert merge_state("feedback.jsonl", remote, local) == local
    state.merge("feedback.jsonl", remote)
    assert read_state(path) == local
    assert state.feedback_rows() == []


def test_enrich_seed_texts_uses_negative_ids(state, monkeypatch):
    topics = build_topics({"topics": [{
        **TOPIC, "positive": [{"id": "ARXIV:2601.00001"}],
        "negative": [{"id": "DOI:10.1234/negative", "title": "Manual negative example"}],
    }]})
    topic = topics[TOPIC["id"]]
    state.cache_set("seed:ARXIV:2601.00001", "Cached positive example")

    def batch(refs, fields):
        assert refs == ["DOI:10.1234/negative"]
        assert fields == "title,abstract"
        return [{"title": "Fetched negative example", "abstract": "Out-of-scope research."}]

    monkeypatch.setattr("paper_radar.interests.seeds.get_client", lambda _: SimpleNamespace(paper_batch=batch))
    assert enrich_seed_texts(topics, state) == 2
    assert topic.positive_texts[-1] == "Cached positive example"
    assert topic.negative_texts == ["Manual negative example", "Fetched negative example. Out-of-scope research."]
    assert enrich_seed_texts(topics, state) == 0


def test_prefilter_without_negatives_encodes_only_profiles_and_papers(monkeypatch, graph_paper):
    topic = Topic(TOPIC["id"], TOPIC["name"], TOPIC["direction"], TOPIC["description"],
                  negative_texts=["", "   "])

    def encode(self, texts):
        assert texts == [topic.profile_text, graph_paper.text]
        return np.array([[1.0, 0.0], [0.8, 0.6]])

    monkeypatch.setattr(score.Embedder, "encode", encode)
    kept, vectors = score.prefilter(
        [graph_paper], {topic.id: topic}, {"negative_weight": 1.0}, top_k=1,
        domain={"enabled": False, "embedding_negative": "disabled domain negative"},
    )
    assert kept == [graph_paper]
    assert vectors.tolist() == [[0.8, 0.6]]
    assert graph_paper.emb_scores[topic.id] == pytest.approx(0.8)


@pytest.fixture
def interest_config(state):
    cfg = {
        "topics": [
            {**TOPIC, "positive": [{"id": "DOI:10.1234/manual-positive", "title": "Manual positive"}],
             "negative": [{"id": "DOI:10.1234/manual-negative"}, "Manual negative text"]},
            {"id": "systems", "name": "Systems", "direction": "Computing", "query": "distributed systems"},
        ],
        "interests": {"feedback_scope": "shared"},
    }
    manifest = {
        "seeds": {TOPIC["id"]: ["DOI:10.1234/zotero-positive"]},
        "negative_seeds": {TOPIC["id"]: ["DOI:10.1234/zotero-negative"]},
    }
    state.data_dir.mkdir(parents=True, exist_ok=True)
    path = state.data_dir / "zotero_manifest.json"
    path.write_text(format_state(path.name, manifest), encoding="utf-8")
    for name, label, reason, scope in [
        ("liked", 1, "", "shared"),
        ("relevant-dislike", -1, "less_like_this", "shared"),
        ("already-read", -1, "already_read", "shared"),
        ("misclassified", -1, "wrong_topic", "shared"),
        ("personal-dislike", -1, "off_topic", "personal"),
    ]:
        state.add_feedback(f"doi:10.1234/{name}", label, TOPIC["id"], name, f"DOI:10.1234/{name}",
                           reason=reason, scope=scope)
    state.add_feedback("doi:10.1234/sys", 1, "systems", "Related systems paper", "DOI:10.1234/sys")
    return cfg


@pytest.mark.parametrize("disabled", [None, "manual_seeds", "zotero", "feedback"])
def test_interest_sources_are_independent_and_profile_counts_are_per_topic(state, interest_config, disabled):
    if disabled:
        interest_config["interests"][f"use_{disabled}"] = False
    topics = build_topics(interest_config, state)
    topic = topics[TOPIC["id"]]
    expected_ids = {
        "manual_seeds": ("DOI:10.1234/manual-positive", "DOI:10.1234/manual-negative"),
        "zotero": ("DOI:10.1234/zotero-positive", "DOI:10.1234/zotero-negative"),
        "feedback": ("DOI:10.1234/liked", "DOI:10.1234/relevant-dislike"),
    }
    assert set(topics) == {TOPIC["id"], "systems"}
    assert set(topic.positive_ids) == {refs[0] for name, refs in expected_ids.items() if name != disabled}
    assert set(topic.negative_ids) == {refs[1] for name, refs in expected_ids.items() if name != disabled}

    profiles = {row["id"]: row for row in topic_profile_summary(interest_config, state)}
    fields = ("manual_positive", "manual_negative", "zotero_positive_ids", "zotero_negative_ids",
              "feedback_positive", "feedback_negative")
    count = {source: int(source != disabled) for source in expected_ids}
    graph = profiles[TOPIC["id"]]
    assert graph["sources_enabled"] == {source: bool(enabled) for source, enabled in count.items()}
    assert [len(graph[field]) for field in fields] == [
        count["manual_seeds"], 2 * count["manual_seeds"], count["zotero"], count["zotero"],
        count["feedback"], count["feedback"],
    ]
    assert [len(profiles["systems"][field]) for field in fields] == [0, 0, 0, 0, count["feedback"], 0]
    assert [row["title"] for row in graph["feedback_negative"]] == (
        ["relevant-dislike"] if count["feedback"] else []
    )
    if disabled is None:
        interest_config["interests"].pop("feedback_scope")
        assert set(build_topics(interest_config, state)[TOPIC["id"]].negative_ids) == (
            set(topic.negative_ids) | {"DOI:10.1234/personal-dislike"}
        )


def test_zotero_web_paginates_caches_seeds_and_excludes_library_items(state, monkeypatch):
    base = "https://api.zotero.org/users/12345"
    config = {
        "enabled": True, "library_id": "12345", "api_key": "fake-zotero-key",
        "collection_map": {"Read Next": TOPIC["id"]}, "negative_collection_map": {"NEG": TOPIC["id"]},
    }
    collections = [{"key": "POS", "data": {"name": "Read Next"}}, *[
        {"key": f"C{i}", "data": {"name": f"Collection {i}"}} for i in range(99)
    ], {"key": "NEG", "data": {"name": "Out of Scope"}}]
    positive = {"title": "Positive cloud example", "abstractNote": "Useful evidence.",
                "DOI": "10.1234/cloud-positive", "collections": ["POS"]}
    negative = {"title": "Negative cloud example", "abstractNote": "Unrelated evidence.",
                "url": "https://arxiv.org/abs/2601.02345v2", "collections": ["NEG"]}
    top_items = [{"data": positive}, *[
        {"data": {"itemType": "attachment", "title": f"Attachment {i}"}} for i in range(99)
    ], {"data": negative}, {"data": {"title": "Cloud title only"}}]
    endpoints = {base + "/collections": collections, base + "/items/top": top_items}
    calls = []

    def request(self, method, url, *, params, headers, allow_redirects, **kwargs):
        assert method == "GET"
        assert headers["Zotero-API-Version"] == "3"
        assert headers["Zotero-API-Key"] == config["api_key"]
        assert allow_redirects is False
        assert params["limit"] == 100
        start = params["start"]
        calls.append((url.removeprefix(base), start))
        rows = endpoints[url]
        return SimpleNamespace(status_code=200, headers={"Total-Results": str(len(rows))},
                               json=lambda: rows[start:start + params["limit"]])

    monkeypatch.setattr(requests.Session, "request", request)
    topics = build_topics({"topics": [TOPIC]})
    ZoteroInterestSource(config, state).contribute(topics)
    topic = topics[TOPIC["id"]]
    assert topic.positive_ids == ["DOI:10.1234/cloud-positive"]
    assert topic.negative_ids == ["ARXIV:2601.02345"]
    assert topic.positive_texts == ["Positive cloud example. Useful evidence."]
    assert topic.negative_texts == ["Negative cloud example. Unrelated evidence."]
    assert calls == [("/collections", 0), ("/collections", 100), ("/items/top", 0), ("/items/top", 100)]

    monkeypatch.setattr(requests.Session, "request", unexpected_call)
    # Reopen SQLite so cache reuse cannot come from the previous source instance.
    with closing(Store(state.data_dir / "state.sqlite")) as reopened:
        manifest = load_manifest({"zotero": config}, reopened)
    assert len(manifest["records"]) == 3
    assert "Cloud title only" not in json.dumps(manifest)
    unrelated = Paper("New research outside the library")
    assert excluded([
        Paper("Different title", doi="10.1234/cloud-positive"),
        Paper("Other title", arxiv_id="2601.02345"),
        Paper("Cloud title only"),
        unrelated,
    ], manifest) == [unrelated]


def test_manifest_collection_roles_decouple_dedup_and_seeds():
    roles = {
        "archive": {"dedup": True, "role": "none"},
        "ignore": {"dedup": False, "role": "none"},
        "positive": {"dedup": False, "role": "positive", "topic": TOPIC["id"]},
        "negative": {"dedup": False, "role": "negative", "topic": TOPIC["id"]},
        "dual": {"dedup": True, "role": "positive", "topic": TOPIC["id"]},
    }
    collections = [{"key": key, "name": key.capitalize(), "parent": None} for key in roles]
    items = [{"collections": [key], "DOI": f"10.1234/{key}", "title": key} for key in roles]
    manifest = make_manifest(collections, items, {
        "collection_roles": roles, "collection_topics": {"archive": TOPIC["id"]},
        "dedup_exclude": ["dual"],
    })
    assert {row["doi"] for row in manifest["records"]} == {"10.1234/archive", "10.1234/dual"}
    assert manifest["seeds"] == {TOPIC["id"]: ["DOI:10.1234/dual", "DOI:10.1234/positive"]}
    assert manifest["negative_seeds"] == {TOPIC["id"]: ["DOI:10.1234/negative"]}


def test_adhoc_search_ranks_generic_results_without_mutating_workspace(
    config_path, state, graph_paper, monkeypatch,
):
    config = load_config(config_path)
    # Daily settings deliberately differ from the search request.
    config["domain"] = {"enabled": True, "exclude": ["graph neural networks"]}
    before_config = deepcopy(config)
    raw_config = config_path.read_bytes()
    state.mark_pushed([graph_paper], delivery="local")
    pushed = state.data_dir / "pushed.jsonl"
    raw_history = pushed.read_bytes()
    other = Paper("Fermentation Conditions of Sourdough Cultures",
                  abstract="The temperature and acidity of traditional starters were measured.")

    def fetch(source, topics):
        assert source.cfg["domain"]["enabled"] is False
        topic, = topics.values()
        assert topic.query == "graph neural networks"
        assert topic.extra_queries == ["message passing"]
        return [other, graph_paper]

    monkeypatch.setattr(OpenAlexSource, "fetch", fetch)
    monkeypatch.setattr(adhoc, "resolve_pdfs", lambda *args: None)
    result = adhoc.run_adhoc_search(config, {
        "goal": "Graph neural networks and message passing",
        "queries": ["graph neural networks", "message passing"],
        "sources": ["openalex"], "top_n": 2, "use_llm": False,
    }, store=state)
    assert result["stats"]["per_source"] == {"openalex": 2}
    assert result["stats"]["selected"] == 2
    assert json.loads(json.dumps(result)) == result
    best, second = result["papers"]
    assert [best["key"], second["key"]] == [graph_paper.key, other.key]
    assert best["score"] > second["score"]
    assert best["payload"]["pdf_url"] == graph_paper.pdf_link
    assert all(row["topic"] == adhoc.TOPIC_ID for row in result["papers"])
    assert config == before_config
    assert config_path.read_bytes() == raw_config
    assert pushed.read_bytes() == raw_history


def test_adhoc_store_persistence_conversions_and_path_traversal(state, graph_paper, tmp_path):
    history = AdhocStore(state.cache_dir, state.lock_path)
    paper = {
        "key": graph_paper.key, "title": graph_paper.title, "arxiv_id": graph_paper.arxiv_id,
        "s2_ref": graph_paper.s2_ref, "authors": graph_paper.authors, "abstract": graph_paper.abstract,
        "score": 0.85, "payload": {"pdf_url": graph_paper.pdf_link, "llm": {"heuristic": True}},
    }
    result = {
        "params": {"goal": "Graph  learning", "queries": ["graph networks", "graph pooling"],
                   "seed_ids": [graph_paper.s2_ref]},
        "papers": [paper], "stats": {"selected": 1}, "created_at": "2026-01-20T00:00:00+00:00",
    }
    saved = history.save("graph-search", result)
    history.save("older", {**result, "created_at": "2026-01-19T00:00:00+00:00"})
    reopened = AdhocStore(state.cache_dir, state.lock_path)
    assert reopened.get("graph-search") == saved
    recent, older = reopened.list()
    assert [recent["id"], older["id"]] == ["graph-search", "older"]
    assert recent["title"] == "Graph learning"
    assert recent["paper_count"] == 1
    assert "papers" not in recent

    draft = reopened.paper_to_topic_draft(saved)
    assert draft["id"] == "adhoc-graph-search"
    assert draft["query"] == "graph networks"
    assert draft["extra_queries"] == ["graph pooling"]
    assert draft["positive"] == [{"id": graph_paper.s2_ref}]
    restored, = reopened.papers_as_push_rows(saved, [graph_paper.key])
    assert isinstance(restored, Paper)
    assert (restored.key, restored.title, restored.authors, restored.final_score, restored.pdf_link) == (
        graph_paper.key, graph_paper.title, graph_paper.authors, 0.85, graph_paper.pdf_link,
    )
    assert reopened.papers_as_push_rows(saved, ["missing"]) == []

    outside = state.cache_dir / "outside.json"
    outside.write_text("keep", encoding="utf-8")
    for invalid in ("../outside", str(tmp_path / "outside"), r"..\outside"):
        for action in (reopened.get, reopened.delete):
            with pytest.raises(ConfigError):
                action(invalid)
        with pytest.raises(ConfigError):
            reopened.save(invalid, result)
    assert outside.read_text(encoding="utf-8") == "keep"
    assert reopened.delete("graph-search") is True
    assert reopened.get("graph-search") is None
    assert reopened.delete("graph-search") is False
    assert [row["id"] for row in reopened.list()] == ["older"]


def pdf_bytes(title):
    with pymupdf.open() as document:
        document.new_page().insert_text((60, 80), title)
        return document.tobytes()


@pytest.mark.parametrize("matching_title", [True, False], ids=["matching-pdf", "wrong-paper"])
def test_direct_http_provider_follows_pdf_meta_and_validates_identity(
    tmp_path, state, monkeypatch, matching_title,
):
    paper = Paper("Locally Authorized Graph Learning", url="https://publisher.example/article")
    pdf = pdf_bytes(paper.title if matching_title else "Unrelated paper on sourdough")
    landing = b'<html><meta content="../files/article.pdf" name="citation_pdf_url"></html>'
    responses = {
        paper.url: ("https://publisher.example/view/article", "text/html", landing),
        "https://publisher.example/files/article.pdf": (
            "https://publisher.example/files/article.pdf", "application/pdf", pdf,
        ),
    }
    calls = []

    def request(self, method, url, *, stream, **kwargs):
        assert method.upper() == "GET" and stream is True
        calls.append(url)
        resolved_url, content_type, body = responses[url]
        response = requests.Response()
        response.status_code = 200
        response.url = resolved_url
        response.headers["Content-Type"] = content_type
        response.raw = BytesIO(body)
        return response

    monkeypatch.setattr(requests.Session, "request", request)
    monkeypatch.setattr("local.fetch_pdf.subprocess.run", unexpected_call)
    monkeypatch.setattr(download_providers.shutil, "which", unexpected_call)
    reply = DirectInstitutionalHttpProvider().try_download(paper, tmp_path, {}, state, [], lambda _: None)
    assert calls == list(responses)
    if matching_title:
        assert reply["status"] == "downloaded"
        assert reply["source"] == "direct_http"
        assert reply["proof"] == {"bytes": len(pdf), "pages": 1, "sha256": sha256(pdf).hexdigest()}
        assert reply["file"].read_bytes() == pdf
    else:
        assert reply["status"] == "failed"
        assert not list(tmp_path.glob("*.pdf"))


@pytest.mark.parametrize("missing", ["node", "script"])
def test_nature_downloader_reports_optional_route_skipped(tmp_path, state, graph_paper, monkeypatch, missing):
    script = tmp_path / "downloader.mjs"
    if missing == "node":
        script.touch()
    monkeypatch.setenv("PAPER_RADAR_DOWNLOADER", str(script))
    monkeypatch.delenv("PAPER_RADAR_NODE", raising=False)
    monkeypatch.setattr(download_providers.shutil, "which", lambda program: None if missing == "node" else "node")
    monkeypatch.setattr("local.fetch_pdf.subprocess.run", unexpected_call)
    provider = NatureDownloaderProvider()
    assert provider.is_available({})[0] is False
    result = provider.try_download(graph_paper, tmp_path, {}, state, [], lambda _: None)
    assert result["skipped"] is True
    assert result["status"] == "skipped"
    assert result["error"]


def test_fetcher_cache_lists_cleans_and_rejects_escaping_paths(tmp_path, state):
    downloads = tmp_path / "downloads"
    fetcher = Fetcher({"local_downloads": {"providers": ["direct_http"]}}, state, downloads)
    old_path = downloads / "old.pdf"
    recent_path = downloads / "recent.pdf"
    outside = tmp_path / "outside.pdf"
    notes = downloads / "notes.txt"
    for path, content in [(old_path, b"old paper"), (recent_path, b"recent paper"),
                          (outside, b"keep"), (notes, b"notes")]:
        path.write_bytes(content)
    fetcher.record({"key": "old", "path": str(old_path), "downloaded_at": "2000-01-01T00:00:00+00:00"})
    fetcher.record({"key": "recent", "path": str(recent_path), "downloaded_at": "2999-01-01T00:00:00+00:00"})
    fetcher.record({"key": "escape", "path": str(downloads / ".." / outside.name)})
    fetcher.record({"key": "notes", "path": str(notes)})

    assert [row["key"] for row in fetcher.list_downloaded()] == ["recent", "old"]
    stats = fetcher.stats()
    assert stats["dir"] == str(downloads.resolve())
    assert stats["count"] == 2 and stats["total_bytes"] == len(b"old paperrecent paper")
    assert [provider["id"] for provider in stats["providers"] if provider["enabled"]] == ["direct_http"]
    for key in ("escape", "notes"):
        assert fetcher.path_for(key) is None
        assert fetcher.delete_pdf(key) == {"key": key, "deleted": False, "freed_bytes": 0}

    assert fetcher.clear_cache(older_than_days=30) == {"deleted_count": 1, "freed_bytes": len(b"old paper")}
    assert not old_path.exists()
    assert recent_path.is_file()
    assert fetcher.stats()["count"] == 1
    assert fetcher.delete_pdf("recent") == {"key": "recent", "deleted": True, "freed_bytes": len(b"recent paper")}
    assert not recent_path.exists()
    orphan = downloads / "orphan.pdf"
    orphan.write_bytes(b"unindexed")
    assert fetcher.clear_cache() == {"deleted_count": 1, "freed_bytes": len(b"unindexed")}
    assert not orphan.exists()
    assert outside.read_bytes() == b"keep"
    assert notes.read_bytes() == b"notes"
    assert fetcher.list_downloaded() == []


def test_github_user_is_bound_via_token_without_auth_switch(tmp_path, monkeypatch):
    inherited = {"GH_TOKEN": "parent-gh-token", "GITHUB_TOKEN": "parent-github-token",
                 "HTTPS_PROXY": "http://localhost:7890"}
    git = SimpleNamespace(
        root=tmp_path, upstream=lambda: ("origin", "main"),
        network_env=lambda: inherited,
        output=lambda *args: "https://github.com/papers/radar.git",
    )
    calls = []

    def run(args, *, env, cwd, **kwargs):
        calls.append(args)
        assert cwd == tmp_path
        assert env["HTTPS_PROXY"] == inherited["HTTPS_PROXY"]
        assert env["GH_PROMPT_DISABLED"] == "1"
        if args[1:3] == ["auth", "status"]:
            assert "GH_TOKEN" not in env and "GITHUB_TOKEN" not in env
            return CompletedProcess(args, 0, "", """
github.com
  ✓ Logged in to github.com account alice (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token scopes: 'repo', 'workflow'
  ✓ Logged in to github.com account bob (keyring)
  - Active account: false
  - Git operations protocol: ssh
  - Token scopes: 'repo'
github.example
  ✓ Logged in to github.example account other (keyring)
  - Active account: true
""")
        if args[1:3] == ["auth", "token"]:
            assert args[args.index("--user") + 1] == "bob"
            assert "GH_TOKEN" not in env and "GITHUB_TOKEN" not in env
            return CompletedProcess(args, 0, "bob-test-token\n", "")
        assert args[1] == "api"
        assert env["GH_TOKEN"] == "bob-test-token"
        return CompletedProcess(args, 0, '{"ok": true}', "")

    monkeypatch.setattr(github_ci.subprocess, "run", run)
    status = list_gh_accounts(git)
    assert status == {"installed": True, "active": "alice", "error": None, "accounts": [
        {"user": "alice", "active": True, "protocol": "https", "scopes": ["repo", "workflow"]},
        {"user": "bob", "active": False, "protocol": "ssh", "scopes": ["repo"]},
    ]}
    ci = GitHubCI(git, gh_user="bob")
    assert ci.api("repos/papers/radar") == {"ok": True}
    assert ci.api(ci.workflow) == {"ok": True}
    assert sum(args[1:3] == ["auth", "token"] for args in calls) == 1
    assert all(args[1:3] != ["auth", "switch"] for args in calls)
    assert inherited["GH_TOKEN"] == "parent-gh-token"


def test_workspace_registry_initializes_switches_and_removes_without_deleting(
    config_path, state, graph_paper, tmp_path,
):
    state.mark_pushed([graph_paper])
    console = Console(config_path)
    try:
        first, = console.workspaces.list()
        assert first["is_active"] is True
        new_path = tmp_path / "separate" / "config.yaml"
        workspace = console.workspaces.add("Separate", new_path, initialize=True, mode="hybrid")
        assert workspace["mode"] == "hybrid" and workspace["exists"] is True
        assert load_config(new_path)["topics"]
        assert console.switch_workspace(workspace["id"])["active"]["id"] == workspace["id"]
        assert console.config_path == new_path.resolve()
        with console.store() as isolated:
            assert isolated.recent_pushed() == []
            isolated.mark_pushed([Paper("Other workspace paper")])
            separate_history = isolated.data_dir / "pushed.jsonl"
        assert console.workspace_list()["active_id"] == workspace["id"]
        assert console.switch_workspace(first["id"])["active"]["id"] == first["id"]
        with console.store() as original:
            assert [row["key"] for row in original.recent_pushed()] == [graph_paper.key]
        assert console.workspaces.remove(workspace["id"])["id"] == workspace["id"]
        assert console.workspaces.list() == [first]
        assert new_path.is_file() and separate_history.is_file()
    finally:
        console.close()


def test_config_editor_round_trips_expanded_sections_and_filters_secrets(config_path, state):
    original = config_path.read_text(encoding="utf-8")
    config_path.write_text(
        "# Keep the workspace heading\n" + original
        + "ranking:\n  top_k: 20  # Keep the ranking explanation\n",
        encoding="utf-8",
    )
    editor = ConfigEditor(config_path, state.lock_path)
    revision = editor.get()["revision"]
    edits = {
        "local_downloads": {"dir": "selected-pdfs", "providers": ["direct_http"]},
        "ranking": {"top_k": 18, "top_n": 4, "min_emb": 0.2},
        "sources": {"arxiv": {"enabled": True, "categories": ["cs.LG"], "max_results": 25}},
        "interests": {"use_manual_seeds": False, "use_zotero": False, "use_feedback": True,
                      "feedback_scope": "shared"},
        "feishu": {"skip_if_empty": False, "webhook": WEBHOOK, "app_secret": "fake-app-secret"},
        "zotero": {"enabled": False, "api_key": "fake-web-api-key"},
        "llm": {"api_key": "fake-llm-api-key", "summary_length": "detailed",
                "summary_focus": "优先保留量化结果", "evaluation_focus": "关注开源基线"},
    }
    saved = editor.save(edits, revision)
    raw = config_path.read_text(encoding="utf-8")
    cfg = yaml.safe_load(raw)
    assert saved["revision"] != revision
    assert "# Keep the workspace heading" in raw and "# Keep the ranking explanation" in raw
    for name in ("local_downloads", "ranking", "interests"):
        assert cfg[name] == saved["config"][name] == edits[name]
    assert cfg["sources"]["arxiv"] == saved["config"]["sources"]["arxiv"] == edits["sources"]["arxiv"]
    assert cfg["feishu"] == saved["config"]["feishu"] == {"skip_if_empty": False}
    assert cfg["zotero"] == {"enabled": False}
    assert cfg["llm"] == saved["config"]["llm"] == {
        "summary_length": "detailed", "summary_focus": "优先保留量化结果",
        "evaluation_focus": "关注开源基线",
    }
    assert ConfigEditor.public({"llm": {**cfg["llm"], "api_key": "hidden"}})["llm"] == cfg["llm"]
    assert all(secret not in raw for secret in ("webhook:", "api_key:", "app_secret:", WEBHOOK))
    with pytest.raises(ConfigError, match="摘要长度"):
        editor.save({"llm": {"summary_length": "unsupported"}}, saved["revision"])
    with pytest.raises(ConfigError, match="评价偏好"):
        editor.save({"llm": {"evaluation_focus": "长" * 241}}, saved["revision"])
    assert editor.get()["revision"] == saved["revision"]


@pytest.fixture
def console_server(config_path, monkeypatch):
    monkeypatch.setattr(GitState, "status", lambda self: {})
    server = create_server(config_path, port=0)
    worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    worker.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        server.app.close()
        worker.join(timeout=2)


def console_request(server, method, path, payload=None, *, content_type="application/json", status=200):
    encoding = {"Content-Type": "application/json"} if payload is not None else {}
    body = json.dumps(payload) if payload is not None else None
    with closing(HTTPConnection("127.0.0.1", server.server_port, timeout=5)) as connection:
        connection.request(method, path, body=body, headers=encoding)
        response = connection.getresponse()
        data = response.read()
    assert response.status == status, (method, path, response.status, data.decode("utf-8"))
    assert response.getheader("Content-Type").startswith(content_type)
    return json.loads(data) if content_type == "application/json" else data


def test_inbox_delete_cleans_managed_download_and_accepts_legacy_archive(console_server, state, graph_paper):
    state.mark_pushed([graph_paper], delivery="local")
    state.update_paper_state([graph_paper.key], inbox_state="hidden", dedup_cleared=True)
    call = lambda method, path, payload=None: console_request(console_server, method, path, payload)
    archive = call("GET", "/api/papers?inbox_state=archived")
    paper, = archive["papers"]
    assert paper["inbox_state"] == "archived" and paper["dedup_cleared"]
    key = quote(paper["key"], safe="")
    call("POST", "/api/read", {"key": paper["key"], "read": True})
    call("POST", "/api/feedback", {"key": paper["key"], "label": 1})
    fetcher = console_server.app.fetcher(state)
    pdf = fetcher.output / "stored.pdf"
    pdf.write_bytes(b"%PDF-1.4")
    metadata = {"key": paper["key"], "path": str(pdf), "downloaded_at": paper["pushed_at"]}
    fetcher.record(metadata)

    body = {"pushed_at": paper["pushed_at"], "workspace_id": archive["workspace_id"]}
    console_request(console_server, "DELETE", f"/api/papers/{key}",
                    {**body, "workspace_id": "other-workspace"}, status=409)
    assert pdf.is_file()
    result = call("DELETE", f"/api/papers/{key}", body)
    assert result == {"deleted": [paper["key"]]}
    assert call("GET", "/api/papers")["papers"] == []
    assert state.feedback_rows() == []
    assert read_state(state.cache_dir / "read.json") == {}
    assert not pdf.exists()
    assert fetcher.indexed() == {}
    assert read_state(fetcher.log_path)["results"] == []
    assert call("DELETE", f"/api/papers/{key}", body) == result
    with pytest.raises(ValueError, match="已删除"):
        fetcher.record(metadata)


def test_archiving_undo_uses_the_version_of_the_change(console_server, state, graph_paper):
    state.mark_pushed([graph_paper])
    original, = state.recent_pushed()
    key = original["key"]

    def move(next_state, expected):
        return console_request(console_server, "POST", "/api/papers/state", {
            "keys": [key], "inbox_state": next_state, "expected": {key: expected},
        })

    archived, = move("archived", original["state_updated_at"])["papers"]
    assert archived["inbox_state"] == "archived"
    restored, = move("active", archived["state_updated_at"])["papers"]
    assert restored["inbox_state"] == "active"
    assert move("archived", original["state_updated_at"])["papers"] == []
    assert state.seen_keys() == {key}


def test_upgraded_console_endpoints_over_http(console_server, state, config_path, graph_paper):
    state.mark_pushed([graph_paper], delivery="local")
    state.add_feedback(graph_paper.key, 1, TOPIC["id"], graph_paper.title, graph_paper.s2_ref)
    report_dir = config_path.parent / "reports"
    report_dir.mkdir()
    report = report_dir / "daily.md"
    report.write_bytes(b"old report")
    keep = report_dir / "keep.txt"
    keep.write_bytes(b"unrelated")
    console_server.app.adhoc.save("example", {
        "params": {"goal": "Graph learning"}, "stats": {"selected": 0}, "papers": [],
    })

    def call(method, path, payload=None, **kwargs):
        return console_request(console_server, method, path, payload, **kwargs)

    overview = call("GET", "/api/overview")
    assert overview["feishu_configured"] is False
    assert overview["counts"] == {"active": 1, "archived": 0, "unread": 1, "downloaded": 0}
    paper, = call("GET", "/api/papers?inbox_state=active")["papers"]
    assert (paper["key"], paper["feedback"], paper["delivery"]) == (graph_paper.key, 1, "local")
    profile, = call("GET", "/api/interests/profile")["topics"]
    assert profile["id"] == TOPIC["id"]
    assert [row["key"] for row in profile["feedback_positive"]] == [graph_paper.key]

    updated = call("POST", "/api/papers/state", {"keys": [graph_paper.key], "inbox_state": "archived"})
    assert updated["updated"] == 1
    assert call("GET", "/api/papers?inbox_state=active")["papers"] == []
    key = quote(graph_paper.key, safe="")
    assert call("DELETE", f"/api/feedback/{key}") == {"key": graph_paper.key, "label": 0}
    archived, = call("GET", "/api/papers?inbox_state=archived")["papers"]
    assert (archived["key"], archived["inbox_state"], archived["feedback"]) == (graph_paper.key, "archived", 0)
    assert state.seen_keys() == {graph_paper.key}
    assert call("GET", "/api/interests/profile")["topics"][0]["feedback_positive"] == []

    downloads = call("GET", "/api/downloads/stats")
    assert downloads["count"] == downloads["total_bytes"] == 0
    assert downloads["files"] == []
    defaults = call("GET", "/api/preferences")
    assert defaults["default_notify"] == "auto"
    preferences = {"actor_name": "Ada", "inbox_density": "compact",
                   "feedback_scope": "personal", "default_notify": "none"}
    assert call("PUT", "/api/preferences", preferences) == preferences
    assert call("GET", "/api/preferences") == preferences
    registry = call("GET", "/api/workspaces")
    workspace, = registry["workspaces"]
    assert workspace["id"] == registry["active_id"] == overview["workspace"]["id"]
    assert workspace["config_path"] == str(config_path.resolve())

    maintenance = call("GET", "/api/maintenance/stats")
    assert maintenance["reports"] == {"dir": str(report_dir.resolve()), "count": 1, "total_bytes": 10}
    assert call("POST", "/api/maintenance/clean", {"target": "reports"}) == {
        "target": "reports", "deleted_count": 1, "freed_bytes": 10,
    }
    assert not report.exists() and keep.is_file()
    search, = call("GET", "/api/search/adhoc")["searches"]
    assert (search["id"], search["title"], search["paper_count"]) == ("example", "Graph learning", 0)
    assert call("POST", "/api/schedule", {"enabled": True}) == {"enabled": True}
    assert call("GET", "/api/overview")["local_schedule"] is True
    js = call("GET", "/pages_adhoc.js", content_type="text/javascript")
    assert js == (ROOT / "local/web/pages_adhoc.js").read_bytes()
    assert b"export " in js
    template = call("GET", "/daily.template.yml", content_type="text/plain")
    assert template == (ROOT / "deploy/daily.template.yml").read_bytes()


@pytest.mark.parametrize(("file", "trigger"), [
    (".github/workflows/daily.yml", "schedule"),
    (".github/workflows/radar-reusable.yml", "workflow_call"),
    ("deploy/daily.template.yml", "schedule"),
])
def test_workflows_parse_as_action_yaml(file, trigger):
    document = YAML(typ="safe").load((ROOT / file).read_text(encoding="utf-8"))
    assert trigger in document["on"]
    assert document["jobs"]


def test_deployment_passes_each_reusable_secret_explicitly():
    yaml = YAML(typ="safe")
    engine = yaml.load(ROOT / ".github/workflows/radar-reusable.yml")
    caller = yaml.load(ROOT / "deploy/daily.template.yml")
    names = engine["on"]["workflow_call"]["secrets"]
    assert caller["jobs"]["radar"]["secrets"] == {
        name: "${{ secrets." + name + " }}" for name in names
    }


def test_cloud_missing_webhook_is_preview(config_path, state, graph_paper, monkeypatch):
    monkeypatch.setenv("FEISHU_WEBHOOK", "")
    monkeypatch.setattr(OpenAlexSource, "fetch", lambda self, topics: [graph_paper])
    monkeypatch.setattr(pipeline, "resolve_pdfs", lambda *args: None)
    monkeypatch.setattr(pipeline.feishu, "send", unexpected_call)
    stats = pipeline.run(load_config(config_path), mode="ci", dry_run=False)["stats"]
    assert stats["delivery"] == "missing_webhook"
    assert stats["pushed_cards"] == 0
    assert "入选 1" in Path(stats["report"]).read_text(encoding="utf-8")
    assert not state.seen_keys()
