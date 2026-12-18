from __future__ import annotations

import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from trussium_agent_harness.checkpoints import FileCheckpointRecorder, sha256_text
from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


class _FakeRuntime:
    def __init__(self, responses: list[dict[str, Any]]) -> None:
        self._responses = list(responses)

    def complete(self, _payload: Mapping[str, Any]) -> dict[str, Any]:
        return self._responses.pop(0)

    def close(self) -> None:
        return None


class _LocalWorkspaceSandbox:
    def __init__(self, root: Path) -> None:
        self._root = root.resolve()

    def list_tools(self) -> list[dict[str, Any]]:
        return [
            {
                "name": "write_file",
                "description": "Write a file",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "content": {"type": "string"},
                        "overwrite": {"type": "boolean"},
                    },
                },
            },
            {
                "name": "edit_file",
                "description": "Edit a file",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "target_text": {"type": "string"},
                        "replacement": {"type": "string"},
                    },
                },
            },
        ]

    def call_tool(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
        rel = str(arguments["path"])
        target = (self._root / rel).resolve()
        target.relative_to(self._root)
        if name == "write_file":
            overwrite = bool(arguments.get("overwrite", False))
            if target.exists() and not overwrite:
                return {"isError": True, "structuredContent": {"error": "already_exists"}}
            target.parent.mkdir(parents=True, exist_ok=True)
            content = str(arguments["content"])
            target.write_text(content, encoding="utf-8")
            return {"structuredContent": {"path": rel, "bytes_written": len(content.encode("utf-8"))}}
        if name == "edit_file":
            if not target.is_file():
                return {"isError": True, "structuredContent": {"error": "not_found"}}
            existing = target.read_text(encoding="utf-8")
            old = str(arguments["target_text"])
            new = str(arguments["replacement"])
            if old not in existing:
                return {"isError": True, "structuredContent": {"error": "target_not_found"}}
            target.write_text(existing.replace(old, new), encoding="utf-8")
            return {"structuredContent": {"path": rel, "replacements": existing.count(old)}}
        raise RuntimeError(f"Unsupported tool: {name}")

    def close(self) -> None:
        return None


def _harness_config() -> HarnessConfig:
    return HarnessConfig(
        trussium_url="http://runtime",
        coding_model="qwen2.5-coder:7b",
        vision_model="qwen2.5-coder:7b",
        mcp_sandbox_url="http://sandbox/v1/mcp",
        mcp_sandbox_token="test-token",
        approval_mode="auto",
        max_steps=8,
    )


def _wait_for_run(client: TestClient, run_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        runs = client.get("/api/runs").json()
        match = next((r for r in runs if r["id"] == run_id), None)
        if match is not None and match["status"] != "running":
            return match
        time.sleep(0.02)
    raise AssertionError(f"Run {run_id} did not finish in time")


def test_agent_loop_records_single_pre_run_checkpoint_across_multiple_edits(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    existing = workspace / "notes.txt"
    existing.write_text("alpha\n", encoding="utf-8")

    store = HarnessStore(db_path=tmp_path / "harness.db")
    store.update_settings(store.get_settings().model_copy(update={"approval_mode": "auto"}))
    run = store.create_run(project_id=None, goal="edit and create files")
    recorder = FileCheckpointRecorder(store, run.id, workspace_root=workspace)

    runtime = _FakeRuntime(
        [
            {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "c1",
                                    "name": "edit_file",
                                    "arguments": {
                                        "path": "notes.txt",
                                        "target_text": "alpha",
                                        "replacement": "beta",
                                    },
                                }
                            ],
                        }
                    }
                ]
            },
            {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "c2",
                                    "name": "edit_file",
                                    "arguments": {
                                        "path": "./notes.txt",
                                        "target_text": "beta",
                                        "replacement": "gamma",
                                    },
                                },
                                {
                                    "id": "c3",
                                    "name": "write_file",
                                    "arguments": {
                                        "path": "sub/created.txt",
                                        "content": "hello world\n",
                                    },
                                },
                                {
                                    "id": "c4",
                                    "name": "write_file",
                                    "arguments": {
                                        "path": "notes.txt",
                                        "content": "should fail",
                                        "overwrite": False,
                                    },
                                },
                            ],
                        }
                    }
                ]
            },
            {"choices": [{"message": {"role": "assistant", "content": "Done."}}]},
        ]
    )
    sandbox = _LocalWorkspaceSandbox(workspace)
    harness = AgentHarness(
        _harness_config(),
        trussium_client=runtime,
        sandbox_client=sandbox,
        checkpoint_recorder=recorder,
    )
    result = harness.run("Update notes.txt and create sub/created.txt")
    assert result.status == "completed"

    checkpoints = store.list_run_checkpoints(run.id)
    assert [cp.path for cp in checkpoints] == ["notes.txt", "sub/created.txt"]

    notes_cp, created_cp = checkpoints
    assert notes_cp.existed_before is True
    assert notes_cp.original_content == "alpha\n"
    assert notes_cp.sha256_before == sha256_text("alpha\n")
    assert notes_cp.sha256_after == sha256_text("gamma\n")

    assert created_cp.existed_before is False
    assert created_cp.original_content is None
    assert created_cp.sha256_before is None
    assert created_cp.sha256_after == sha256_text("hello world\n")


def test_checkpoints_and_undo_endpoints_restore_and_delete_files(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    existing = workspace / "app.py"
    existing.write_text("VALUE = 1\n", encoding="utf-8")

    store = HarnessStore(db_path=tmp_path / "harness.db")
    store.update_settings(store.get_settings().model_copy(update={"approval_mode": "auto"}))
    runtime = _FakeRuntime(
        [
            {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "c1",
                                    "name": "edit_file",
                                    "arguments": {
                                        "path": "app.py",
                                        "target_text": "VALUE = 1",
                                        "replacement": "VALUE = 2",
                                    },
                                },
                                {
                                    "id": "c2",
                                    "name": "write_file",
                                    "arguments": {
                                        "path": "new_module.py",
                                        "content": "CREATED = True\n",
                                    },
                                },
                            ],
                        }
                    }
                ]
            },
            {"choices": [{"message": {"role": "assistant", "content": "Updated."}}]},
        ]
    )

    def harness_factory(
        config: HarnessConfig,
        approval_prompt: Any,
        on_event: Any,
    ) -> AgentHarness:
        return AgentHarness(
            config,
            trussium_client=runtime,
            sandbox_client=_LocalWorkspaceSandbox(workspace),
            approval_prompt=approval_prompt,
            on_event=on_event,
        )

    app = create_app(store=store, harness_factory=harness_factory)
    client = TestClient(app)

    project_res = client.post("/api/projects", json={"name": "demo", "folder_path": str(workspace)})
    assert project_res.status_code == 201
    project_id = project_res.json()["id"]

    run_res = client.post(
        "/api/runs",
        json={"project_id": project_id, "goal": "Edit app.py and add new_module.py"},
    )
    assert run_res.status_code == 201
    run_id = run_res.json()["id"]
    finished = _wait_for_run(client, run_id)
    assert finished["status"] == "completed"
    assert existing.read_text(encoding="utf-8") == "VALUE = 2\n"
    assert (workspace / "new_module.py").is_file()

    cp_res = client.get(f"/api/runs/{run_id}/checkpoints")
    assert cp_res.status_code == 200
    cp_list = cp_res.json()
    assert len(cp_list) == 2
    by_path = {item["path"]: item for item in cp_list}
    assert by_path["app.py"]["existed_before"] is True
    assert by_path["app.py"]["sha256_before"] == sha256_text("VALUE = 1\n")
    assert by_path["app.py"]["sha256_after"] == sha256_text("VALUE = 2\n")
    assert by_path["new_module.py"]["existed_before"] is False
    assert by_path["new_module.py"]["sha256_before"] is None
    assert by_path["new_module.py"]["sha256_after"] == sha256_text("CREATED = True\n")

    undo_res = client.post(f"/api/runs/{run_id}/undo")
    assert undo_res.status_code == 200
    assert undo_res.json() == {
        "run_id": run_id,
        "restored": ["app.py"],
        "deleted": ["new_module.py"],
        "forced": False,
    }
    assert existing.read_text(encoding="utf-8") == "VALUE = 1\n"
    assert not (workspace / "new_module.py").exists()

    assert client.get("/api/runs/missing-run/checkpoints").status_code == 404
    assert client.post("/api/runs/missing-run/undo").status_code == 404


def test_undo_returns_409_checkpoint_conflict_on_later_edit_unless_forced(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    target_file = workspace / "config.txt"
    target_file.write_text("port=8000\n", encoding="utf-8")
    created_file = workspace / "temp.txt"

    store = HarnessStore(db_path=tmp_path / "harness.db")
    store.update_settings(store.get_settings().model_copy(update={"approval_mode": "auto"}))
    runtime = _FakeRuntime(
        [
            {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "c1",
                                    "name": "edit_file",
                                    "arguments": {
                                        "path": "config.txt",
                                        "target_text": "8000",
                                        "replacement": "9000",
                                    },
                                },
                                {
                                    "id": "c2",
                                    "name": "write_file",
                                    "arguments": {
                                        "path": "temp.txt",
                                        "content": "temp\n",
                                    },
                                },
                            ],
                        }
                    }
                ]
            },
            {"choices": [{"message": {"role": "assistant", "content": "Done."}}]},
        ]
    )

    def harness_factory(
        config: HarnessConfig,
        approval_prompt: Any,
        on_event: Any,
    ) -> AgentHarness:
        return AgentHarness(
            config,
            trussium_client=runtime,
            sandbox_client=_LocalWorkspaceSandbox(workspace),
            approval_prompt=approval_prompt,
            on_event=on_event,
        )

    app = create_app(store=store, harness_factory=harness_factory)
    client = TestClient(app)

    project_id = client.post(
        "/api/projects", json={"name": "demo", "folder_path": str(workspace)}
    ).json()["id"]
    run_id = client.post(
        "/api/runs", json={"project_id": project_id, "goal": "Update config"}
    ).json()["id"]
    _wait_for_run(client, run_id)

    # External edit after the run finished
    target_file.write_text("port=9999\n", encoding="utf-8")

    conflict_res = client.post(f"/api/runs/{run_id}/undo")
    assert conflict_res.status_code == 409
    assert conflict_res.json()["detail"] == "checkpoint_conflict"
    # Two-phase undo must not touch any files when a conflict is detected
    assert target_file.read_text(encoding="utf-8") == "port=9999\n"
    assert created_file.is_file()

    # Force undo via query param succeeds and restores pre-run state
    forced_res = client.post(f"/api/runs/{run_id}/undo?force=true")
    assert forced_res.status_code == 200
    assert forced_res.json() == {
        "run_id": run_id,
        "restored": ["config.txt"],
        "deleted": ["temp.txt"],
        "forced": True,
    }
    assert target_file.read_text(encoding="utf-8") == "port=8000\n"
    assert not created_file.exists()
