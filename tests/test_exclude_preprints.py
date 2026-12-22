import numpy as np

from paper_radar import pipeline
from paper_radar.models import Paper


def test_filter_preserves_embedding_rows(monkeypatch):
    papers = [Paper(status, signals={"pub_status": status}) for status in
              ("preprint", "accepted", "unknown", "published", "early_access")]
    monkeypatch.setattr(pipeline, "verify_papers_status", lambda *a, **kw: None)
    kept, vectors = pipeline._exclude_preprints({}, papers, np.eye(5))
    assert kept == [papers[1], papers[3], papers[4]]
    np.testing.assert_array_equal(vectors, np.eye(5)[[1, 3, 4]])


def test_filter_offline(monkeypatch):
    def offline(*args, **kwargs):
        raise TimeoutError

    monkeypatch.setattr(pipeline, "verify_papers_status", offline)
    papers = [Paper("draft", arxiv_id="2401.01234"), Paper("unknown")]
    assert pipeline._exclude_preprints({}, papers, np.eye(2)) == ([], None)
    published = Paper("published", venue="Nature", doi="10.1234/example")
    assert pipeline._exclude_preprints({}, papers + [published], None) == ([published], None)


def test_switch_round_trip(tmp_path):
    from pathlib import Path
    from local.config_edit import ConfigEditor

    path = tmp_path / "config.yaml"
    example = Path(__file__).resolve().parents[1] / "config.example.yaml"
    path.write_text(example.read_text(encoding="utf-8").replace("  exclude_preprints: false\n", ""),
                    encoding="utf-8")
    editor = ConfigEditor(path, tmp_path / "config.lock")
    for enabled in (True, False):
        editor.save({"ranking": {"exclude_preprints": enabled}})
        assert editor.public(editor.load()[0])["ranking"]["exclude_preprints"] is enabled
