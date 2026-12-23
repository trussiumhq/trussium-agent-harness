"""Contract tests for CLI <-> API <-> Store settings and session/run parity."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
import pytest

import trussium_agent_harness.cli as cli_mod
from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentRunResult
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore, default_db_path


def _patch_cli_http_client(monkeypatch: pytest.MonkeyPatch, app: Any) -> None:
    """Route cli.httpx.Client calls directly to the in-process FastAPI app."""

    def _client_factory(*_args: Any, **_kwargs: Any) -> TestClient:
        return TestClient(app)

    monkeypatch.setattr(cli_mod.httpx, "Client", _client_factory)


def test_settings_parity_between_cli_api_store_and_harness_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "shared-harness.db"
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(db_path))
    assert default_db_path() == db_path

    captured_configs: list[HarnessConfig] = []

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(self, _goal: str, history: object = None, system_prompt: str = "") -> AgentRunResult:
            return AgentRunResult(status="finished", steps=1, final_answer="done")

        def close(self) -> None:
            pass

    def fake_factory(config: HarnessConfig, _prompt_fn: object, _emit: object) -> FakeHarness:
        captured_configs.append(config)
        return FakeHarness()

    store = HarnessStore()
    app = create_app(store=store, harness_factory=fake_factory)
    _patch_cli_http_client(monkeypatch, app)

    # 1. Update settings via CLI (`trussium config set ...`) -> /api/settings
    assert cli_mod.main(["config", "set", "coding_model", "qwen2.5-coder:14b"]) == 0
    assert cli_mod.main(["config", "set", "vision_model", "qwen2.5-vl:7b"]) == 0
    assert cli_mod.main(["config", "set", "trussium_url", "http://127.0.0.1:9123/"]) == 0
    assert cli_mod.main(["config", "set", "approval_mode", "auto"]) == 0

    # 2. Verify fresh HarnessStore reading TRUSSIUM_HARNESS_DB sees the exact same values
    reopened_store = HarnessStore()
    persisted = reopened_store.get_settings()
    assert persisted.coding_model == "qwen2.5-coder:14b"
    assert persisted.vision_model == "qwen2.5-vl:7b"
    assert persisted.trussium_url == "http://127.0.0.1:9123/"
    assert persisted.approval_mode == "auto"

    # 3. Verify GET /api/settings and GET /api/setup/status reflect the persisted settings
    client = TestClient(create_app(store=reopened_store, harness_factory=fake_factory))
    settings_res = client.get("/api/settings")
    assert settings_res.status_code == 200
    assert settings_res.json()["coding_model"] == "qwen2.5-coder:14b"
    assert settings_res.json()["vision_model"] == "qwen2.5-vl:7b"
    assert settings_res.json()["trussium_url"] == "http://127.0.0.1:9123/"

    setup_res = client.get("/api/setup/status")
    assert setup_res.status_code == 200
    assert setup_res.json()["model"] == "qwen2.5-coder:14b"
    assert setup_res.json()["runtime_url"] == "http://127.0.0.1:9123"

    # 4. Verify HarnessConfig.from_env() matches the same configuration contract
    monkeypatch.setenv("TRUSSIUM_CODING_MODEL", persisted.coding_model)
    monkeypatch.setenv("TRUSSIUM_VISION_MODEL", persisted.vision_model)
    monkeypatch.setenv("TRUSSIUM_URL", persisted.trussium_url)
    monkeypatch.setenv("TRUSSIUM_APPROVAL_MODE", persisted.approval_mode)
    env_config = HarnessConfig.from_env()
    assert env_config.coding_model == persisted.coding_model
    assert env_config.vision_model == persisted.vision_model
    assert env_config.trussium_url == persisted.trussium_url
    assert env_config.approval_mode == persisted.approval_mode

    # 5. Verify a run started via POST /api/runs receives the same HarnessConfig values
    run_res = client.post("/api/runs", json={"goal": "Check config parity"})
    assert run_res.status_code == 201
    for _ in range(50):
        if captured_configs:
            break
        time.sleep(0.02)
    assert len(captured_configs) == 1
    run_config = captured_configs[0]
    assert run_config.coding_model == env_config.coding_model
    assert run_config.vision_model == env_config.vision_model
    assert run_config.trussium_url == env_config.trussium_url
    assert run_config.approval_mode == env_config.approval_mode

    reopened_store.close()
    store.close()


def test_cli_config_show_reflects_api_settings_updates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    db_path = tmp_path / "cli-show.db"
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(db_path))

    store = HarnessStore()
    app = create_app(store=store)
    _patch_cli_http_client(monkeypatch, app)

    client = TestClient(app)
    current = client.get("/api/settings").json()
    current["coding_model"] = "llama3.3:70b"
    current["trussium_url"] = "http://localhost:9009"
    current["openai_api_key"] = "sk-test-secret"
    put_res = client.put("/api/settings", json=current)
    assert put_res.status_code == 200

    assert cli_mod.main(["config", "show"]) == 0
    out = capsys.readouterr().out
    assert "coding_model=llama3.3:70b" in out
    assert "trussium_url=http://localhost:9009" in out
    assert "openai_api_key=configured" in out
    assert "sk-test-secret" not in out

    assert cli_mod.main(["config", "clear", "openai_api_key"]) == 0
    assert client.get("/api/settings").json()["openai_api_key_configured"] is False

    store.close()


def test_session_run_fork_events_and_checkpoints_parity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "sessions-parity.db"
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(db_path))

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    target_file = workspace / "notes.txt"
    target_file.write_text("before\n", encoding="utf-8")

    store = HarnessStore()

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(self, goal: str, history: object = None, system_prompt: str = "") -> AgentRunResult:
            # Simulate a progress event and a file edit checkpointed on the active run
            runs = store.list_runs(limit=1)
            assert runs
            active_run_id = runs[0].id
            target_file.write_text("after\n", encoding="utf-8")
            store.record_file_checkpoint(
                run_id=active_run_id,
                path="notes.txt",
                workspace_root=str(workspace),
                existed_before=True,
                original_content="before\n",
                sha256_before="sha-before",
                sha256_after="sha-after",
            )
            self._emit({"type": "progress", "message": f"Processed: {goal[:20]}"})
            return AgentRunResult(status="finished", steps=2, final_answer="Updated notes.txt")

        def close(self) -> None:
            pass

        def __init__(self, emit: Any) -> None:
            self._emit = emit

    def fake_factory(_config: HarnessConfig, _prompt_fn: object, emit: object) -> FakeHarness:
        return FakeHarness(emit)

    app = create_app(store=store, harness_factory=fake_factory)
    client = TestClient(app)

    # Create project and session via API
    proj_res = client.post(
        "/api/projects",
        json={"name": "parity-proj", "folder_path": str(workspace)},
    )
    assert proj_res.status_code == 201
    project_id = proj_res.json()["id"]

    sess_res = client.post(
        "/api/sessions",
        json={"project_id": project_id, "title": "Parity Session"},
    )
    assert sess_res.status_code == 201
    session_id = sess_res.json()["id"]

    # Start run via API and stream SSE events
    run_res = client.post(
        "/api/runs",
        json={"goal": "Update notes.txt", "session_id": session_id, "project_id": project_id},
    )
    assert run_res.status_code == 201
    run_id = run_res.json()["id"]

    streamed_events: list[dict[str, Any]] = []
    saw_done = False
    with client.stream("GET", f"/api/runs/{run_id}/events") as stream:
        assert stream.status_code == 200
        for line in stream.iter_lines():
            if line == "event: done":
                saw_done = True
            elif line.startswith("data: "):
                payload = json.loads(line[6:])
                if payload:
                    streamed_events.append(payload)

    event_types = [ev.get("type") for ev in streamed_events]
    assert "progress" in event_types
    assert saw_done is True

    # Verify a fresh HarnessStore reading TRUSSIUM_HARNESS_DB sees session, run, messages, and checkpoints
    reader_store = HarnessStore()
    try:
        stored_sessions = reader_store.list_sessions()
        assert any(s.id == session_id and s.title == "Parity Session" for s in stored_sessions)

        api_sessions = client.get("/api/sessions").json()
        assert [s["id"] for s in api_sessions] == [s.id for s in stored_sessions]

        stored_run = reader_store.get_run(run_id)
        assert stored_run is not None
        assert stored_run.session_id == session_id
        assert stored_run.status == "finished"
        assert stored_run.steps == 2
        assert stored_run.final_answer == "Updated notes.txt"

        api_runs = client.get("/api/runs").json()
        assert any(r["id"] == run_id and r["status"] == "finished" for r in api_runs)

        stored_messages = reader_store.list_session_messages(session_id)
        assert [(m.role, m.content) for m in stored_messages] == [
            ("user", "Update notes.txt"),
            ("assistant", "Updated notes.txt"),
        ]
        api_messages = client.get(f"/api/sessions/{session_id}/messages").json()
        assert [(m["role"], m["content"]) for m in api_messages] == [
            (m.role, m.content) for m in stored_messages
        ]

        # Checkpoint parity
        stored_checkpoints = reader_store.list_run_checkpoints(run_id)
        assert len(stored_checkpoints) == 1
        assert stored_checkpoints[0].path == "notes.txt"
        api_checkpoints = client.get(f"/api/runs/{run_id}/checkpoints").json()
        assert len(api_checkpoints) == 1
        assert api_checkpoints[0]["path"] == stored_checkpoints[0].path
        assert api_checkpoints[0]["sha256_before"] == "sha-before"
        assert api_checkpoints[0]["sha256_after"] == "sha-after"

        # Fork session parity
        fork_res = client.post(f"/api/sessions/{session_id}/fork", params={"title": "Forked Parity"})
        assert fork_res.status_code == 201
        forked_id = fork_res.json()["id"]
        assert forked_id != session_id

        forked_store_session = reader_store.get_session(forked_id)
        assert forked_store_session is not None
        assert forked_store_session.title == "Forked Parity"
        assert forked_store_session.project_id == project_id

        forked_store_msgs = reader_store.list_session_messages(forked_id)
        forked_api_msgs = client.get(f"/api/sessions/{forked_id}/messages").json()
        assert [(m.role, m.content) for m in forked_store_msgs] == [
            (m["role"], m["content"]) for m in forked_api_msgs
        ]
        assert len(forked_store_msgs) == 1
        assert forked_store_msgs[0].role == "assistant"
        assert "Update notes.txt" in forked_store_msgs[0].content
        assert "Updated notes.txt" in forked_store_msgs[0].content
    finally:
        reader_store.close()
        store.close()


def test_cli_chat_persists_session_and_run_to_shared_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    db_path = tmp_path / "cli-chat-parity.db"
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(db_path))

    store = HarnessStore()

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(self, _goal: str, history: object = None, system_prompt: str = "") -> AgentRunResult:
            return AgentRunResult(status="finished", steps=1, final_answer="CLI parity reply")

        def close(self) -> None:
            pass

    app = create_app(store=store, harness_factory=lambda *_: FakeHarness())
    _patch_cli_http_client(monkeypatch, app)

    prompts = iter(["Hello from CLI", "/exit"])
    monkeypatch.setattr("builtins.input", lambda _prompt="": next(prompts))

    assert cli_mod.main(["chat"]) == 0
    out = capsys.readouterr().out
    assert "CLI parity reply" in out

    reader_store = HarnessStore()
    try:
        sessions = reader_store.list_sessions()
        assert len(sessions) == 1
        runs = reader_store.list_runs()
        assert len(runs) == 1
        assert runs[0].session_id == sessions[0].id
        assert runs[0].status == "finished"
        msgs = reader_store.list_session_messages(sessions[0].id)
        assert any(m.role == "assistant" and m.content == "CLI parity reply" for m in msgs)
    finally:
        reader_store.close()
        store.close()
