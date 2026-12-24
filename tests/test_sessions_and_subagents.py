"""Tests for persistent conversation sessions and concurrent multi-subagent delegation."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


class _FakeSandbox:
    def list_tools(self) -> list[dict[str, Any]]:
        return [
            {
                "name": "read_file",
                "description": "Read a file",
                "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}}},
            },
            {
                "name": "browser_navigate",
                "description": "Navigate browser",
                "inputSchema": {"type": "object", "properties": {"url": {"type": "string"}}},
            },
        ]

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return {"structuredContent": {"ok": True, "tool": name, "arguments": arguments}}


class _ConcurrentSubagentTrussium:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.calls.append(payload)
        messages = payload["messages"]
        user_text = str(messages[-1].get("content", ""))
        last_role = str(messages[-1].get("role", ""))
        if last_role == "tool":
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "Both subagents finished cleanly.",
                        }
                    }
                ]
            }
        if "Subtask A" in user_text:
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "coding subtask done",
                        }
                    }
                ]
            }
        if "Subtask B" in user_text:
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "browser subtask done",
                        }
                    }
                ]
            }
        return {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "del-1",
                                "name": "delegate_subagent",
                                "arguments": {
                                    "role": "coding",
                                    "goal": "Subtask A",
                                    "model": "qwen2.5-coder:7b",
                                },
                            },
                            {
                                "id": "del-2",
                                "name": "delegate_subagent",
                                "arguments": {
                                    "role": "browser",
                                    "goal": "Subtask B",
                                    "model": "gemini-3.5-flash-lite",
                                },
                            },
                        ],
                    }
                }
            ]
        }


def test_concurrent_subagent_delegation_emits_attributed_events() -> None:
    cfg = HarnessConfig(
        trussium_url="http://127.0.0.1:9000",
        coding_model="auto",
        vision_model="auto",
        mcp_sandbox_url="http://127.0.0.1:8080/v1/mcp",
        mcp_sandbox_token="tok",
        available_models=("qwen2.5-coder:7b", "gemini-3.5-flash-lite"),
    )
    events: list[dict[str, Any]] = []
    res = AgentHarness(
        cfg,
        trussium_client=_ConcurrentSubagentTrussium(),
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=events.append,
    ).run("Delegate two tasks concurrently")

    assert res.status == "completed"
    assert res.final_answer == "Both subagents finished cleanly."
    started = [ev for ev in events if ev["type"] == "subagent_started"]
    completed = [ev for ev in events if ev["type"] == "subagent_completed"]
    assert len(started) == 2
    assert len(completed) == 2
    assert {(ev["agent"], ev["model"]) for ev in started} == {
        ("coding", "qwen2.5-coder:7b"),
        ("browser", "gemini-3.5-flash-lite"),
    }


def test_session_history_persists_across_runs(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    seen_histories: list[list[dict[str, Any]]] = []

    class _SessionAwareHarness:
        def set_pause_hook(self, _hook: Any) -> None:
            return None

        def run(self, goal: str, *, history: list[dict[str, Any]] | None = None) -> Any:
            seen_histories.append(list(history or []))
            return type(
                "Res",
                (),
                {"status": "completed", "steps": 1, "final_answer": f"reply to {goal}"},
            )()

        def close(self) -> None:
            return None

    app = create_app(
        store=store,
        harness_factory=lambda _cfg, _prompt, _emit: _SessionAwareHarness(),  # type: ignore[arg-type,return-value]
    )
    client = TestClient(app)
    sess_resp = client.post("/api/sessions", json={"title": "Demo Session"})
    assert sess_resp.status_code == 201
    session_id = sess_resp.json()["id"]

    r1 = client.post("/api/runs", json={"goal": "First question", "session_id": session_id})
    assert r1.status_code == 201
    # Consume SSE stream to ensure worker completes
    with client.stream("GET", f"/api/runs/{r1.json()['id']}/events") as stream:
        list(stream.iter_lines())

    r2 = client.post("/api/runs", json={"goal": "Follow-up", "session_id": session_id})
    assert r2.status_code == 201
    with client.stream("GET", f"/api/runs/{r2.json()['id']}/events") as stream:
        list(stream.iter_lines())

    assert seen_histories[0] == []
    assert seen_histories[1] == [
        {"role": "user", "content": "First question"},
        {"role": "assistant", "content": "reply to First question"},
    ]
    msgs = client.get(f"/api/sessions/{session_id}/messages")
    assert msgs.status_code == 200
    assert len(msgs.json()) == 4


def test_session_rename_and_export(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    app = create_app(store=store)
    client = TestClient(app)

    created = client.post("/api/sessions", json={"title": "Initial Title"}).json()
    session_id = created["id"]
    store.append_session_message(session_id, role="user", content="Hello")
    store.append_session_message(session_id, role="assistant", content="Hi there")

    renamed = client.patch(f"/api/sessions/{session_id}", json={"title": "Renamed Session"})
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "Renamed Session"

    md_export = client.get(f"/api/sessions/{session_id}/export?format=markdown")
    assert md_export.status_code == 200
    assert "# Renamed Session" in md_export.json()["markdown"]
    assert "Hello" in md_export.json()["markdown"]

    json_export = client.get(f"/api/sessions/{session_id}/export?format=json")
    assert json_export.status_code == 200
    assert json_export.json()["session"]["title"] == "Renamed Session"
    assert len(json_export.json()["messages"]) == 2


def test_session_archive_restore_and_delete(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    app = create_app(store=store)
    client = TestClient(app)

    created = client.post("/api/sessions", json={"title": "Lifecycle Session"}).json()
    session_id = created["id"]
    archived = client.patch(f"/api/sessions/{session_id}", json={"archived": True})
    assert archived.status_code == 200
    assert archived.json()["archived"] is True
    assert client.get("/api/sessions").json()[0]["archived"] is True

    restored = client.patch(f"/api/sessions/{session_id}", json={"archived": False})
    assert restored.status_code == 200
    assert restored.json()["archived"] is False

    deleted = client.delete(f"/api/sessions/{session_id}")
    assert deleted.status_code == 204
    assert client.get(f"/api/sessions/{session_id}/messages").status_code == 404


def test_subagent_budget_allowed_tools_and_cancellation() -> None:
    seen_tools: list[list[str]] = []

    class _PolicyTrussium:
        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            messages = payload["messages"]
            last_role = str(messages[-1].get("role", ""))
            user_text = str(messages[-1].get("content", ""))
            if last_role == "tool":
                return {
                    "choices": [{"message": {"role": "assistant", "content": "Parent finished."}}]
                }
            if "Scoped subtask" in user_text:
                seen_tools.append([t["name"] for t in payload["tools"]])
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "rf-1",
                                        "name": "read_file",
                                        "arguments": {"path": "README.md"},
                                    }
                                ],
                            }
                        }
                    ]
                }
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "del-pol",
                                    "name": "delegate_subagent",
                                    "arguments": {
                                        "role": "coding",
                                        "goal": "Scoped subtask",
                                        "max_steps": 1,
                                        "allowed_tools": ["read_file"],
                                    },
                                }
                            ],
                        }
                    }
                ]
            }

    cfg = HarnessConfig(
        trussium_url="http://127.0.0.1:9000",
        coding_model="qwen2.5-coder:7b",
        vision_model="gemini-3.5-flash-lite",
        mcp_sandbox_url="http://127.0.0.1:8080/v1/mcp",
        mcp_sandbox_token="tok",
    )
    events: list[dict[str, Any]] = []
    harness = AgentHarness(
        cfg,
        trussium_client=_PolicyTrussium(),
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=events.append,
    )
    res = harness.run("Test subagent budget")
    assert res.status == "completed"
    assert seen_tools == [["read_file"]]
    completed = [ev for ev in events if ev["type"] == "subagent_completed"]
    assert len(completed) == 1
    assert completed[0]["status"] == "max_steps_reached"
    assert completed[0]["steps"] == 1

    # Also verify cooperative cancellation on a subagent
    events_cancel: list[dict[str, Any]] = []
    harness_cancel = AgentHarness(
        cfg,
        trussium_client=_PolicyTrussium(),
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=events_cancel.append,
    )
    harness_cancel.set_subagent_cancel_checker(lambda _sid: True)
    res_cancel = harness_cancel.run("Test subagent cancel")
    assert res_cancel.status == "completed"
    cancelled = [ev for ev in events_cancel if ev["type"] == "subagent_completed"]
    assert len(cancelled) == 1
    assert cancelled[0]["status"] == "cancelled"


def test_subagent_explicit_empty_tool_allowlist_stays_empty() -> None:
    child_tool_sets: list[list[str]] = []

    class _EmptyScopeTrussium:
        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            messages = payload["messages"]
            last_role = str(messages[-1].get("role", ""))
            user_text = str(messages[-1].get("content", ""))
            if last_role == "tool":
                return {"choices": [{"message": {"role": "assistant", "content": "Done."}}]}
            if user_text == "No tools subtask":
                child_tool_sets.append(
                    [str(tool["name"]) for tool in payload.get("tools", [])]
                )
                return {"choices": [{"message": {"role": "assistant", "content": "Reviewed without tools."}}]}
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "empty-scope",
                                    "name": "delegate_subagent",
                                    "arguments": {
                                        "role": "coding",
                                        "goal": "No tools subtask",
                                        "allowed_tools": [],
                                    },
                                }
                            ],
                        }
                    }
                ]
            }

    cfg = HarnessConfig(
        trussium_url="http://127.0.0.1:9000",
        coding_model="qwen2.5-coder:7b",
        vision_model="gemini-3.5-flash-lite",
        mcp_sandbox_url="http://127.0.0.1:8080/v1/mcp",
        mcp_sandbox_token="tok",
    )
    result = AgentHarness(
        cfg,
        trussium_client=_EmptyScopeTrussium(),
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
    ).run("Delegate with no tools")

    assert result.status == "completed"
    assert child_tool_sets == [[]]
