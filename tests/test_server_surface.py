from pathlib import Path
from threading import Event

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.config import DEFAULT_CLOUD_TRUSSIUM_URL
from trussium_agent_harness.loop import AgentRunResult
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


def test_trace_refine_endpoint(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    app = create_app(store=store)
    client = TestClient(app)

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


def test_start_run_injects_harness_surface_into_system_prompt(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    captured: dict[str, str] = {}

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(
            self, _goal: str, history: object = None, system_prompt: str = ""
        ) -> AgentRunResult:
            captured["system_prompt"] = system_prompt
            return AgentRunResult(status="finished", steps=1, final_answer="ok")

        def close(self) -> None:
            pass

    def fake_factory(_config: object, _prompt_fn: object, _emit: object) -> FakeHarness:
        return FakeHarness()

    app = create_app(store=store, harness_factory=fake_factory)
    client = TestClient(app)

    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir)})
    assert created.status_code == 201
    project_id = created.json()["id"]

    put_res = client.put(
        f"/api/projects/{project_id}/surface",
        json={
            "instructions": "Always run pytest.",
            "guardrails": "Never skip failing tests.",
            "lessons": "- Check static build before push.",
        },
    )
    assert put_res.status_code == 200

    run_res = client.post(
        "/api/runs",
        json={"goal": "Verify surface injection", "project_id": project_id},
    )
    assert run_res.status_code == 201

    import time

    for _ in range(50):
        if "system_prompt" in captured:
            break
        time.sleep(0.02)

    prompt = captured.get("system_prompt", "")
    assert "Project instructions:\nAlways run pytest." in prompt
    assert "Project guardrails:\nNever skip failing tests." in prompt
    assert "Project lessons:\n- Check static build before push." in prompt


def test_run_target_override_routes_without_changing_project(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    observed = Event()
    runtime_urls: list[str] = []

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(self, _goal: str, history: object = None, system_prompt: str = "") -> AgentRunResult:
            return AgentRunResult(status="finished", steps=1, final_answer="ok")

        def close(self) -> None:
            pass

    def fake_factory(config: object, _prompt_fn: object, _emit: object) -> FakeHarness:
        runtime_urls.append(config.trussium_url)  # type: ignore[attr-defined]
        observed.set()
        return FakeHarness()

    client = TestClient(create_app(store=store, harness_factory=fake_factory))
    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir), "target": "local"})
    project_id = created.json()["id"]

    response = client.post("/api/runs", json={"goal": "Check route", "project_id": project_id, "target": "cloud"})
    assert response.status_code == 201
    assert observed.wait(2)
    assert runtime_urls == [DEFAULT_CLOUD_TRUSSIUM_URL]
    assert store.get_project(project_id).target == "local"  # type: ignore[union-attr]
    assert client.post("/api/runs", json={"goal": "Check route", "target": "invalid"}).status_code == 422
