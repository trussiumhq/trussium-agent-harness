from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness


class _Runtime:
    def complete(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": '{"name":"run_command","arguments":{"command":"pwd"}}',
                }
            }]
        }

    def close(self) -> None:
        return None


class _Sandbox:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def list_tools(self) -> list[dict[str, Any]]:
        return [{
            "name": "search_files",
            "description": "Search workspace files",
            "inputSchema": {"type": "object", "properties": {}},
        }]

    def call_tool(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
        self.calls.append((name, dict(arguments)))
        return {"structuredContent": {}}

    def close(self) -> None:
        return None


def test_unavailable_inline_tool_request_is_not_reported_as_completed() -> None:
    config = HarnessConfig(
        trussium_url="http://runtime",
        coding_model="qwen2.5-coder:7b",
        vision_model="qwen2.5-coder:7b",
        mcp_sandbox_url="http://sandbox/v1/mcp",
        mcp_sandbox_token="test-token",
        max_steps=2,
    )
    sandbox = _Sandbox()
    events: list[dict[str, Any]] = []

    result = AgentHarness(
        config,
        trussium_client=_Runtime(),
        sandbox_client=sandbox,
        on_event=events.append,
    ).run("Run pwd on the selected worker.")

    assert result.status == "error"
    assert "get_workspace_info" in result.final_answer
    assert "No shell command was run" in result.final_answer
    assert sandbox.calls == []
    assert any(event.get("code") == "requested_tool_unavailable" for event in events)
