from __future__ import annotations

import json
from contextlib import closing
from pathlib import Path

import pymupdf
import pytest

from local.config_edit import ConfigEditor
from local.download_providers import DirectInstitutionalHttpProvider
from local.fetch_pdf import inspect_first_page_status, validate_file
from local.secrets_store import SecretsStore
from paper_radar import adhoc
from paper_radar.config import load_config
from paper_radar.interests.base import Topic
from paper_radar.interests.exclude_source import parse_exclusion_file, scan_exclusion_dir
from paper_radar.interests.zotero_source import excluded, load_manifest
from paper_radar.models import Paper
from paper_radar.rank.llm import LLMReviewer
from paper_radar.rank.signals import compute_basic, in_domain, venue_signal
from paper_radar.sources import citations, crossref
from paper_radar.store import Store
from paper_radar.validate import ConfigError


def _make_pdf(path: Path, text: str) -> Path:
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), text)
    doc.save(path)
    doc.close()
    return path


class _Resp:
    def __init__(self, status_code=200, payload=None, text="", content=b"", url="", headers=None):
        self.status_code = status_code
        self._payload = payload
        self.text = text
        self.content = content
        self.url = url
        self.headers = headers or {}

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_content(self, chunk_size=65536):
        yield self.content

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_crossref_issn_source_and_openalex_doi_enrichment(monkeypatch):
    assert crossref.normalize_issn("15523098") == "1552-3098"
    assert crossref.normalize_issn("0968-090x") == "0968-090X"
    assert crossref.normalize_issn("invalid") is None
    assert crossref.strip_jats("<jats:title>Abstract</jats:title><jats:p>A &amp; B</jats:p>") == "A & B"

    seen_calls = []

    def fake_request(method, url, **kwargs):
        seen_calls.append((url, kwargs.get("params") or {}))
        if url == crossref.API:
            return _Resp(200, {
                "message": {
                    "items": [{
                        "DOI": "10.1109/TRO.2026.100001",
                        "title": ["Off-Road Predictive Control with Foundation Models"],
                        "container-title": ["IEEE Transactions on Robotics"],
                        "type": "journal-article",
                        "volume": "42",
                        "issue": "2",
                        "page": "101-118",
                        "ISSN": ["1552-3098"],
                        "is-referenced-by-count": 19,
                        "published-online": {"date-parts": [[2026, 5, 10]]},
                        "author": [{"given": "Ada", "family": "Lovelace"}],
                    }],
                },
            })
        if "/works/doi:" in url:
            return _Resp(200, {
                "id": "https://openalex.org/W4400123456",
                "abstract_inverted_index": {"Off-road": [0], "MPC": [1], "improves": [2], "safety.": [3]},
                "best_oa_location": {"pdf_url": "https://arxiv.org/pdf/2601.12345"},
                "primary_location": {"source": {"type": "journal", "display_name": "IEEE Transactions on Robotics"}},
            })
        return _Resp(404, {})

    monkeypatch.setattr(crossref, "request", fake_request)
    src = crossref.CrossrefJournalSource(
        {"issns": ["1552-3098", "0005-1098"], "per_query": 10},
        {"lookback_days": 365, "sources": {"openalex": {"email": "lab@example.edu"}}},
    )
    topic = Topic(id="t1", direction="控制", name="越野控制", description="off-road mpc", query="off-road mpc")
    papers = src.fetch({"t1": topic})

    assert len(papers) == 1
    p = papers[0]
    assert p.doi == "10.1109/tro.2026.100001"
    assert p.abstract == "Off-road MPC improves safety."
    assert p.abstract_source == "openalex"
    assert p.pdf_url == "https://arxiv.org/pdf/2601.12345"
    assert p.signals["crossref_type"] == "journal-article"
    assert p.signals["source_type"] == "journal"
    cr_filter = seen_calls[0][1]["filter"]
    assert "issn:1552-3098,issn:0005-1098" in cr_filter


def test_find_version_supports_conference_and_status_classification(monkeypatch):
    monkeypatch.setattr(citations, "_arxiv_meta", lambda aid: {
        "title": "TALSC: Language Control for Driving",
        "authors": ["Alice Chen"],
        "comments": "Accepted by IEEE GLOBECOM 2026",
    })
    monkeypatch.setattr(citations, "crossref", lambda doi: {})
    monkeypatch.setattr(citations, "_openalex", lambda cfg, **kw: {"results": []})
    monkeypatch.setattr(citations, "request", lambda method, url, **kw: _Resp(200, {
        "message": {
            "items": [{
                "DOI": "10.1109/GLOBECOM.2026.999999",
                "title": ["TALSC: Language Control for Driving"],
                "container-title": ["IEEE GLOBECOM"],
                "type": "proceedings-article",
                "author": [{"given": "Alice", "family": "Chen"}],
                "published-online": {"date-parts": [[2026, 11, 1]]},
            }],
        },
    }))

    ver = citations.find_version({}, {"arxiv_id": "2601.00001", "title": "TALSC: Language Control for Driving"})
    assert ver is not None
    assert ver["doi"] == "10.1109/globecom.2026.999999"
    assert ver["venue"] == "IEEE GLOBECOM"
    assert ver["type"] == "proceedings-article"

    accepted_paper = Paper(
        title="EMMA: Multimodal Driving",
        arxiv_id="2410.23262",
        comments="Accepted to TMLR",
    )
    assert citations.classify_publication_status(accepted_paper)["status"] == "accepted"

    early_paper = Paper(
        title="Early Access Control",
        doi="10.1109/TITS.2026.12345",
        venue="IEEE Transactions on Intelligent Transportation Systems",
        comments="IEEE Early Access",
    )
    assert citations.classify_publication_status(early_paper)["status"] == "early_access"

    preprint = Paper(title="Pure Preprint", arxiv_id="2602.00002")
    assert citations.classify_publication_status(preprint)["status"] == "preprint"

    formal = Paper(
        title="Formal Journal Article",
        doi="10.1016/j.automatica.2026.111111",
        venue="Automatica",
    )
    assert citations.classify_publication_status(formal)["status"] == "published"


def test_adhoc_issn_hard_filter_crossref_fallback_and_verify_status(monkeypatch):
    with pytest.raises(ConfigError):
        adhoc.normalize_adhoc_params({"goal": "mpc", "journal_issns": ["bad-issn"]})
    with pytest.raises(ConfigError):
        adhoc.normalize_adhoc_params({"goal": "mpc", "publication_tiers": ["bogus"]})

    norm = adhoc.normalize_adhoc_params({
        "goal": "off-road vehicle mpc",
        "sources": ["openalex"],
        "use_configured_journals": True,
        "journal_issns": ["00051098"],
        "verify_status": True,
        "publication_tiers": ["published"],
    })
    assert norm["journal_issns"] == ["0005-1098"]
    assert norm["use_configured_journals"] is True
    assert norm["verify_status"] is True

    captured = {}

    class EmptyOpenAlex:
        def __init__(self, scfg, cfg):
            captured["oa_issns"] = scfg.get("issns")

        def fetch(self, topics):
            return []

    class FakeCrossref:
        def __init__(self, scfg, cfg):
            captured["cr_issns"] = scfg.get("issns")

        def fetch(self, topics):
            return [
                Paper(
                    title="Automatica Vehicle MPC",
                    abstract="Model predictive control for off-road vehicles with real-time guarantees.",
                    doi="10.1016/j.automatica.2026.10001",
                    venue="Automatica",
                    published="2026-06-01",
                    sources=["crossref"],
                ),
                Paper(
                    title="Unpublished Preprint",
                    abstract="Model predictive control preprint on off-road vehicles.",
                    arxiv_id="2606.00009",
                    published="2026-06-02",
                    sources=["arxiv"],
                ),
            ]

    monkeypatch.setitem(adhoc.REGISTRY, "openalex", EmptyOpenAlex)
    monkeypatch.setattr(adhoc, "CrossrefJournalSource", FakeCrossref)
    monkeypatch.setattr(adhoc, "verify_papers_status", lambda cfg, papers, **kw: 0)
    monkeypatch.setattr(adhoc, "resolve_pdfs", lambda *a, **kw: None)

    cfg = {
        "sources": {"journals": {"issns": {"T-RO": "1552-3098"}}},
        "embedding": {"provider": "tfidf"},
        "llm": {},
    }
    res = adhoc.run_adhoc_search(cfg, {
        "goal": "off-road vehicle mpc",
        "sources": ["openalex"],
        "use_configured_journals": True,
        "journal_issns": ["0005-1098"],
        "verify_status": True,
        "publication_tiers": ["published"],
        "use_llm": False,
    })

    assert set(captured["oa_issns"]) == {"0005-1098", "1552-3098"}
    assert set(captured["cr_issns"]) == {"0005-1098", "1552-3098"}
    assert res["stats"]["journal_issns"] == 2
    assert res["stats"]["per_source"]["crossref_fallback"] == 2
    assert len(res["papers"]) == 1
    assert res["papers"][0]["title"] == "Automatica Vehicle MPC"
    assert res["papers"][0]["payload"]["signals"]["pub_status"] == "published"
    assert res["papers"][0]["payload"]["signals"]["pub_status_label"] == "正式见刊"


def test_llm_reasoning_effort_payload_and_fallback(monkeypatch, tmp_path):
    sent_payloads = []

    def fake_request(method, url, **kwargs):
        payload = kwargs["json"]
        sent_payloads.append(payload)
        if "reasoning_effort" in payload:
            return _Resp(400, text='{"error": "unsupported parameter: reasoning_effort"}')
        return _Resp(200, {
            "choices": [{
                "message": {
                    "content": json.dumps({
                        "topic": "t1", "relevance": 8, "novelty": 7, "rigor": 8, "beginner": 7,
                        "tldr": "面向越野车 MPC 的自适应控制方法。", "reason": "研究对象与目标方向完全一致。",
                    }),
                },
            }],
        })

    monkeypatch.setattr("paper_radar.rank.llm.request", fake_request)
    topic = Topic(id="t1", direction="控制", name="越野 MPC", description="off-road mpc")

    # 1) Default: no reasoning_effort / thinking sent.
    sent_payloads.clear()
    r_default = LLMReviewer({"api_key": "k", "model": "deepseek-flash"}, {"t1": topic})
    p1 = Paper(title="Paper 1", abstract="Off-road vehicle MPC.")
    assert r_default.review([p1]) == 1
    assert "reasoning_effort" not in sent_payloads[0]
    assert "thinking" not in sent_payloads[0]
    assert sent_payloads[0]["max_tokens"] == 500

    # 2) With reasoning_effort=high: included, max_tokens scaled up, and cleanly downgraded on 400.
    sent_payloads.clear()
    r_high = LLMReviewer(
        {"api_key": "k", "model": "deepseek-v4-pro", "reasoning_effort": "high"},
        {"t1": topic},
    )
    p2 = Paper(title="Paper 2", abstract="Off-road vehicle MPC.")
    assert r_high.review([p2]) == 1
    assert sent_payloads[0]["reasoning_effort"] == "high"
    assert sent_payloads[0]["max_tokens"] >= 1500
    assert "reasoning_effort" not in sent_payloads[1]

    # 3) SecretsStore validation & config.py env loading.
    secrets = SecretsStore(tmp_path)
    secrets.save({"LLM_REASONING_EFFORT": "high"})
    assert secrets.effective_values()["LLM_REASONING_EFFORT"] == "high"
    with pytest.raises(ValueError):
        secrets.save({"LLM_REASONING_EFFORT": "ultra"})

    cfg_path = tmp_path / "config.yaml"
    cfg_path.write_text(
        "topics:\n  - id: t1\n    direction: d\n    name: n\n    query: q\n",
        encoding="utf-8",
    )
    loaded = load_config(cfg_path)
    assert loaded["llm"]["reasoning_effort"] == "high"


def test_direct_http_ieee_stamp_pdf_and_first_page_status(monkeypatch, tmp_path):
    early_pdf = _make_pdf(
        tmp_path / "early.pdf",
        "IEEE TRANSACTIONS ON ROBOTICS — EARLY ACCESS\n"
        "Off-Road Predictive Vehicle Control\n"
        "DOI: 10.1109/TRO.2026.123456\n",
    )
    preprint_pdf = _make_pdf(
        tmp_path / "preprint.pdf",
        "arXiv:2601.12345v1 [cs.RO]\nOff-Road Predictive Vehicle Control\n",
    )
    formal_pdf = _make_pdf(
        tmp_path / "formal.pdf",
        "IEEE TRANSACTIONS ON ROBOTICS, VOL. 42, NO. 3, PP. 101-118\n"
        "Off-Road Predictive Vehicle Control\n"
        "DOI: 10.1109/TRO.2026.123456\n",
    )

    paper = Paper(
        title="Off-Road Predictive Vehicle Control",
        doi="10.1109/tro.2026.123456",
        arxiv_id="2601.12345",
    )
    proof_early = validate_file(early_pdf, paper)
    assert proof_early["pdf_pub_status"] == "early_access"
    assert proof_early["pdf_pub_label"] == "Early Access"

    proof_pre = validate_file(preprint_pdf, paper)
    assert proof_pre["pdf_pub_status"] == "preprint"

    proof_formal = validate_file(formal_pdf, paper)
    assert proof_formal["pdf_pub_status"] == "published"
    assert proof_formal["pdf_pub_label"] == "正式出版稿"

    assert inspect_first_page_status("Generic whitepaper text")["pdf_pub_status"] == "unknown"

    requested_urls = []
    formal_bytes = formal_pdf.read_bytes()

    def fake_get(url, **kwargs):
        requested_urls.append(url)
        if url.startswith("https://doi.org/"):
            return _Resp(
                200,
                content=b'<html><head><meta name="citation_pdf_url" content="https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=10543210"></head></html>',
                url="https://ieeexplore.ieee.org/document/10543210",
                headers={"Content-Type": "text/html"},
            )
        if "stampPDF/getPDF.jsp?tp=&arnumber=10543210" in url:
            return _Resp(
                200,
                content=formal_bytes,
                url=url,
                headers={"Content-Type": "application/pdf"},
            )
        return _Resp(403, content=b"<html>forbidden</html>", url=url, headers={"Content-Type": "text/html"})

    monkeypatch.setattr("local.download_providers.requests.get", fake_get)
    provider = DirectInstitutionalHttpProvider()
    stage = tmp_path / "stage"
    stage.mkdir()
    reply = provider.try_download(
        paper,
        stage,
        {"institution": {"enabled": True}},
        None,
        [],
        lambda _m: None,
    )
    assert reply["status"] == "downloaded"
    assert reply["proof"]["pdf_pub_status"] == "published"
    assert any("stampPDF/getPDF.jsp?tp=&arnumber=10543210" in u for u in requested_urls)


def test_local_exclusion_files_dirs_and_config_editor(tmp_path):
    md_file = tmp_path / "PDF清单.md"
    md_file.write_text(
        "# 已有文献\n"
        "- [VLM-MPC](https://arxiv.org/abs/2408.04821) DOI: 10.1016/j.trc.2025.105487\n"
        "| 序号 | 题名 |\n|---|---|\n"
        "| 1 | Context-Adaptive Safety Envelopes for Vehicles |\n",
        encoding="utf-8",
    )
    json_file = tmp_path / "extra.json"
    json_file.write_text(
        json.dumps([{"doi": "10.1109/TITS.2025.888888", "title": "JSON Excluded Paper"}]),
        encoding="utf-8",
    )
    pdf_dir = tmp_path / "pdfs"
    pdf_dir.mkdir()
    (pdf_dir / "2503.09999_Off_Road_Control.pdf").write_bytes(b"%PDF-1.4")

    assert len(parse_exclusion_file(md_file)) >= 3
    assert len(scan_exclusion_dir(pdf_dir)) >= 1

    with closing(Store(tmp_path / "data/state.sqlite")) as store:
        cfg = {
            "zotero": {"manifest": {"enabled": False}},
            "exclusions": {
                "files": [str(md_file), str(json_file), str(tmp_path / "missing.md")],
                "dirs": [str(pdf_dir), str(tmp_path / "missing_dir")],
            },
        }
        manifest = load_manifest(cfg, store)
        keep = Paper(title="Fresh Off-Road Paper", doi="10.1109/TRO.2026.777777")
        cands = [
            Paper(title="Duplicate by arXiv", arxiv_id="2408.04821"),
            Paper(title="Duplicate by Table Title", doi=None),
            Paper(title="Context-Adaptive Safety Envelopes for Vehicles"),
            Paper(title="Duplicate by JSON DOI", doi="10.1109/TITS.2025.888888"),
            Paper(title="Duplicate by PDF Dir", arxiv_id="2503.09999"),
            keep,
        ]
        remaining = excluded(cands, manifest)
        assert [p.title for p in remaining] == ["Duplicate by Table Title", "Fresh Off-Road Paper"]

    cfg_path = tmp_path / "config.yaml"
    cfg_path.write_text(
        "topics:\n  - id: t1\n    direction: d\n    name: n\n    query: q\n",
        encoding="utf-8",
    )
    editor = ConfigEditor(cfg_path, tmp_path / "config.lock")
    saved = editor.save({"exclusions": {"files": ["PDF清单.md"], "dirs": ["pdfs"]}})
    assert saved["config"]["exclusions"] == {"files": ["PDF清单.md"], "dirs": ["pdfs"]}


def test_top_venue_tiers_and_expanded_domain_exclusions():
    for venue in ("Automatica", "IEEE/ASME Transactions on Mechatronics", "COMMTR", "OJCSYS", "Journal of Field Robotics"):
        score, name = venue_signal(Paper(title="Control", venue=venue, doi="10.1000/test"))
        assert score >= 0.75 and name

    p = Paper(title="Automatica Control", venue="Automatica", doi="10.1016/j.automatica.2026.1")
    compute_basic([p])
    assert p.signals["pub_status"] == "published"

    assert not in_domain(Paper("High-speed train control with MPC", "Railway locomotive braking control."))
    assert not in_domain(Paper("Fruit harvesting agricultural robot MPC", "Orchard picking robot."))
    assert in_domain(Paper("Off-road unmanned ground vehicle MPC", "Evaluated on DARPA RACER terrain."))
