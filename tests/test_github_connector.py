from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app


def test_github_connector_connect_and_disconnect(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_GITHUB_CONNECTOR_FILE", str(tmp_path / "github_connector.json"))
    monkeypatch.setenv("TRUSSIUM_GITHUB_SKIP_VERIFY", "1")
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)

    app = create_app()
    client = TestClient(app)

    assert client.get("/api/connectors/github").json() == {"connected": False, "username": None, "repos": []}

    res = client.post("/api/connectors/github", json={"token": "ghp_secret_123", "username": "octocat"})
    assert res.status_code == 200
    assert res.json() == {"connected": True, "username": "octocat"}

    status = client.get("/api/connectors/github").json()
    assert status["connected"] is True
    assert status["username"] == "octocat"
    assert "ghp_secret_123" not in str(status)

    del_res = client.delete("/api/connectors/github")
    assert del_res.status_code == 200
    assert client.get("/api/connectors/github").json()["connected"] is False
