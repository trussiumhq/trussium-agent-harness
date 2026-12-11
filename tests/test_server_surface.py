from pathlib import Path

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_project_surface_and_lessons_endpoints(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    app = create_app(store=store)
    client = TestClient(app)
    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir)})
    assert created.status_code == 201
    project_id = created.json()["id"]

    res = client.get(f"/api/projects/{project_id}/surface")
    assert res.status_code == 200
    assert res.json() == {
        "project_id": project_id,
        "instructions": "",
        "guardrails": "",
        "lessons": "",
    }

    res = client.put(
        f"/api/projects/{project_id}/surface",
        json={"instructions": "Use pytest.", "guardrails": "Never skip tests."},
    )
    assert res.status_code == 200
    assert res.json()["instructions"] == "Use pytest."
    assert res.json()["guardrails"] == "Never skip tests."

    res = client.post(
        f"/api/projects/{project_id}/lessons",
        json={"lesson": "Always run playwright after UI edits."},
    )
    assert res.status_code == 201
    assert "Always run playwright after UI edits." in res.json()["lessons"]

    # Missing project returns 404
    assert client.get("/api/projects/missing/surface").status_code == 404
    assert client.put("/api/projects/missing/surface", json={"instructions": "x"}).status_code == 404
    assert client.post("/api/projects/missing/lessons", json={"lesson": "x"}).status_code == 404


def test_demo_run_and_trace_refine_endpoints(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    app = create_app(store=store)
    client = TestClient(app)

    demo_res = client.post("/api/demo/run", json={"goal": "Verify deployment"})
    assert demo_res.status_code == 200
    body = demo_res.json()
    assert body["status"] == "finished"
    assert body["steps"] >= 1
    assert isinstance(body["events"], list)

    refine_res = client.post(
        "/api/trace/refine",
        json={
            "status": "failed",
            "steps": 1,
            "final_answer": "",
            "events": [{"type": "error", "message": "Missing test"}],
        },
    )
    assert refine_res.status_code == 200
    assert refine_res.json()["proposal"] is not None
