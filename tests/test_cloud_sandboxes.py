from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app


def test_cloud_sandboxes_lifecycle_and_persistence(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_SANDBOXES_FILE", str(tmp_path / "cloud_sandboxes.json"))
    app = create_app()
    client = TestClient(app)

    assert client.get("/api/sandboxes").json() == {"sandboxes": []}

    create_res = client.post(
        "/api/sandboxes",
        json={
            "project_id": "proj-1",
            "repo_url": "https://github.com/trussiumhq/trussium",
            "branch": "main",
        },
    )
    assert create_res.status_code == 200
    sandbox = create_res.json()["sandbox"]
    assert sandbox["project_id"] == "proj-1"
    assert sandbox["status"] == "ready"
    sid = sandbox["sandbox_id"]

    # Verify persistence across app restarts
    app_reloaded = create_app()
    client_reloaded = TestClient(app_reloaded)
    listed = client_reloaded.get("/api/sandboxes").json()["sandboxes"]
    assert len(listed) == 1
    assert listed[0]["sandbox_id"] == sid

    del_res = client.delete(f"/api/sandboxes/{sid}")
    assert del_res.status_code == 200
    assert client.get("/api/sandboxes").json() == {"sandboxes": []}
