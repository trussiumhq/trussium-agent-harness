"""Unit and API tests for the local Harness SQLite store and REST/SSE server."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, AgentRunResult
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_store_projects_and_settings_crud(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    try:
        settings = store.get_settings()
        assert settings.screenshot_max_dim == 1024
        assert settings.approval_mode == "prompt"

        updated = store.update_settings(
            settings.model_copy(
                update={
                    "coding_model": "qwen2.5-coder",
                    "vision_model": "qwen3-vl:2b",
                    "screenshot_max_dim": 768,
                    "approval_mode": "auto",
                }
            )
        )
        assert updated.coding_model == "qwen2.5-coder"
        assert updated.screenshot_max_dim == 768

        proj = store.create_project(
            payload=__import__(
                "trussium_agent_harness.store", fromlist=["ProjectCreate"]
            ).ProjectCreate(
                name="demo",
                folder_path=str(tmp_path),
                target="local",
            )
        )
        assert len(store.list_projects()) == 1
        assert store.get_project(proj.id) is not None
        assert store.delete_project(proj.id) is True
        assert store.list_projects() == []
    finally:
        store.close()


def test_server_projects_settings_and_sse_approval(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")

    class FakeHarness(AgentHarness):
        def __init__(
            self,
            cfg: HarnessConfig,
            approval_prompt: Callable[[str, Mapping[str, Any]], bool],
            on_event: Callable[[dict[str, Any]], None],
        ) -> None:
            self._cfg = cfg
            self._prompt = approval_prompt
            self._send_event = on_event

        def close(self) -> None:
            return None

        def run(self, goal: str, *, system_prompt: str | None = None) -> AgentRunResult:
            self._send_event({"type": "step_started", "step": 1, "model": self._cfg.coding_model})
            approved = self._prompt("write_file", {"path": "out.txt"})
            self._send_event(
                {
                    "type": "tool_executed" if approved else "tool_denied",
                    "step": 1,
                    "tool": "write_file",
                }
            )
            answer = f"done:{approved}"
            self._send_event({"type": "completed", "step": 1, "final_answer": answer})
            return AgentRunResult(status="completed", steps=1, final_answer=answer)

    app = create_app(
        store=store,
        harness_factory=lambda cfg, prompt, emit: FakeHarness(cfg, prompt, emit),
    )

    with TestClient(app) as client:
        assert client.get("/health/live").json() == {"status": "ok"}

        p = client.post(
            "/api/projects",
            json={"name": "demo", "folder_path": str(tmp_path), "target": "local"},
        ).json()
        assert p["name"] == "demo"

        run = client.post(
            "/api/runs",
            json={"goal": "Write out.txt", "project_id": p["id"]},
        ).json()
        run_id = run["id"]

        collected: list[dict[str, Any]] = []
        with client.stream("GET", f"/api/runs/{run_id}/events") as stream:
            for line in stream.iter_lines():
                if not line.startswith("data: "):
                    continue
                payload = json.loads(line.removeprefix("data: "))
                if not payload:
                    continue
                collected.append(payload)
                if payload.get("type") == "approval_required":
                    resp = client.post(f"/api/runs/{run_id}/approve", json={"approved": True})
                    assert resp.status_code == 200

        types = [ev["type"] for ev in collected]
        assert types == ["step_started", "approval_required", "tool_executed", "completed"]
        assert collected[-1]["final_answer"] == "done:True"

    store.close()
