import pytest

from paper_radar.s2 import reset_client


@pytest.fixture(autouse=True)
def _reset_s2_client():
    reset_client()
    yield
    reset_client()


@pytest.fixture(autouse=True)
def _isolate_workspaces_registry(tmp_path, monkeypatch):
    monkeypatch.setenv("PAPER_RADAR_WORKSPACES_FILE", str(tmp_path / "workspaces.json"))
