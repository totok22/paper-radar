from datetime import date
from types import SimpleNamespace

import pytest

from paper_radar import http, source_checks
from paper_radar.issn import checked_issn
from paper_radar.models import Paper
from paper_radar.pipeline import _journal_backfill
from paper_radar.sources import crossref, openalex


def response(data, status=200):
    return SimpleNamespace(status_code=status, json=lambda: data, headers={})


def test_issn_checksum():
    assert checked_issn("0968090x") == "0968-090X"
    assert checked_issn("0005-1098") == "0005-1098"
    assert not checked_issn("0005-1099")
    assert not checked_issn("000-51098")


@pytest.mark.parametrize("key", ["", "mock"])
def test_journal_paging(monkeypatch, key):
    calls = []

    def get(*args, params, **kwargs):
        calls.append(params)
        return response({"results": [{"title": str(len(calls)), "primary_location": {
            "source": {"issn": ["0968-090X"]}}}], "meta": {"count": 2, "next_cursor": "next"}})

    monkeypatch.setattr(openalex, "request", get)
    source = openalex.OpenAlexJournalSource({"api_key": key, "issns": {"J": "0968090x"}}, {})
    assert len(source.fetch({})) == 2
    assert source.per_journal == {"期刊:J": 2}
    assert not source.warnings and source.pages == 2
    assert all(p["per_page"] == 100 for p in calls)
    if key:
        assert [p["cursor"] for p in calls] == ["*", "next"]
    else:
        assert [p["page"] for p in calls] == [1, 2]
        assert all("cursor" not in p for p in calls)


@pytest.mark.parametrize("cap,second,warning", [
    (1, None, "上限"), (3, None, "请求失败"), (3, response({}), "异常"),
    (3, response({"results": [{"title": "B"}], "meta": {"count": 3, "next_cursor": "x"}}), "中断"),
])
def test_partial_results_retained(monkeypatch, cap, second, warning):
    pages = iter([response({"results": [{"title": "A"}], "meta": {"count": 3, "next_cursor": "x"}}), second])
    monkeypatch.setattr(openalex, "request", lambda *a, **kw: next(pages))
    source = openalex.OpenAlexJournalSource({"api_key": "mock", "issns": {"J": "0005-1098"}, "max_pages": cap}, {})
    assert source.fetch({})[0].title == "A"
    assert warning in source.warnings[-1]


def test_backfill_after_successful_week():
    cfg = {"schedule": {"lookback_mode": "adaptive"}, "sources": {"journals": {"enabled": True}}}
    today = date(2026, 12, 13)
    stats = {"journal_backfill": True, "lookback_through": "2026-12-07"}
    assert _journal_backfill(cfg, [], today)
    assert not _journal_backfill(cfg, [{"stats": stats}], today)
    assert _journal_backfill(cfg, [{"stats": stats, "dry_run": True}], today)
    assert _journal_backfill(cfg, [{"stats": {**stats, "journal_warnings": ["截断"]}}], today)
    assert _journal_backfill(cfg, [{"stats": stats}], date(2026, 12, 14))
    assert not _journal_backfill({**cfg, "_days_override": 3}, [], today)


def test_restore_by_doi_before_filter(monkeypatch):
    papers = [Paper("a", doi="10.1000/a", sources=["openalex"]), Paper("b", doi="10.1000/B", sources=["journals"])]
    calls = []

    def get(*args, params, **kwargs):
        calls.append(params)
        return response({"message": {"items": [
            {"DOI": "10.1000/a", "abstract": "wrong" * 20},
            {"DOI": "10.1000/b", "abstract": "<jats:p>" + "x" * 80 + "</jats:p>"},
        ]}})

    monkeypatch.setattr(crossref, "request", get)
    assert crossref.restore_abstracts(papers, 80, 0) == 0
    assert crossref.restore_abstracts(papers, 80, 1) == 1
    assert len(calls) == 1 and calls[0]["filter"] == "doi:10.1000/b"
    assert not papers[0].abstract and papers[1].abstract == "x" * 80
    assert papers[1].abstract_source == "crossref" and papers[1].sources == ["journals"]


@pytest.mark.parametrize("status,expected", [(200, "0 / 1"), (401, "密钥无效"), (403, "权限"), (429, "限流"), (503, "请求失败")])
def test_probe_redaction(monkeypatch, status, expected):
    data = {"api_key": "sensitive", "rate_limit": {"daily_remaining_usd": 0, "daily_budget_usd": 1}}
    monkeypatch.setattr(source_checks.requests, "get", lambda *a, **kw: response(data, status))
    message = source_checks.probe("openalex", {"OPENALEX_API_KEY": "sensitive"})
    assert expected in message and "sensitive" not in message


def test_count_http_attempts(monkeypatch):
    responses = iter([response({}, 500), response({}), response({})])
    monkeypatch.setattr(http.requests, "request", lambda *a, **kw: next(responses))
    with http.count_requests() as counts:
        http.request("GET", "https://example.org", retries=2, backoff=0)
    http.request("GET", "https://example.org")
    assert counts == {"example.org": 2}


def test_old_topic_size_uses_two_pages(monkeypatch):
    calls = []

    def get(*args, params, **kwargs):
        calls.append(params)
        return response({"results": [{"title": "x"}] * 100})

    monkeypatch.setattr(openalex, "request", get)
    source = openalex.OpenAlexSource({"per_query": 145}, {})
    assert len(source._get({"search": "robots"})) == 145
    assert [(p["page"], p["per_page"]) for p in calls] == [(1, 100), (2, 100)]


def test_saved_sources(tmp_path):
    from contextlib import closing
    from paper_radar.store import Store

    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        paper = Paper("merged paper", sources=["semantic_scholar", "arxiv"])
        store.mark_pushed([paper], delivery="local")
        assert store.pushed_since(1)[0]["payload"]["sources"] == paper.sources
