from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import httpx
import pytest

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, ModelCompletionError, _request_timed_out


class _Runtime:
    def __init__(self, responses: list[dict[str, Any]]) -> None:
        self.responses = responses
        self.payloads: list[dict[str, Any]] = []

    def complete(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        self.payloads.append(dict(payload))
        return self.responses.pop(0)

    def close(self) -> None:
        return None


class _Sandbox:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def list_tools(self) -> list[dict[str, Any]]:
        return [{
            "name": "search_files",
            "description": "Search workspace files",
            "inputSchema": {"type": "object", "properties": {
                "query": {"type": "string"}, "path": {"type": "string"},
            }},
        }]

    def call_tool(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
        self.calls.append((name, dict(arguments)))
        return {"structuredContent": {"matches": []}}

    def close(self) -> None:
        return None


def _config() -> HarnessConfig:
    return HarnessConfig(
        trussium_url="http://runtime",
        coding_model="qwen2.5-coder:7b",
        vision_model="qwen2.5-coder:7b",
        mcp_sandbox_url="http://sandbox/v1/mcp",
        mcp_sandbox_token="test-token",
        max_steps=4,
    )


def test_explicit_tool_request_retries_then_executes_tool() -> None:
    runtime = _Runtime([
        {"choices": [{"message": {"role": "assistant", "content": "No matches found."}}]},
        {"choices": [{"message": {
            "role": "assistant", "content": "", "tool_calls": [{
                "id": "call-1", "name": "search_files",
                "arguments": {"query": "needle", "path": "."},
            }],
        }}]},
        {"choices": [{"message": {"role": "assistant", "content": "No matches found."}}]},
    ])
    sandbox = _Sandbox()
    result = AgentHarness(_config(), trussium_client=runtime, sandbox_client=sandbox).run(
        "Use the read-only search_files tool to search `.` for `needle`."
    )

    assert result.status == "completed"
    assert sandbox.calls == [("search_files", {"query": "needle", "path": "."})]
    assert len(runtime.payloads) == 3
    assert runtime.payloads[0]["tool_choice"] == {
        "type": "function", "name": "search_files"
    }
    assert runtime.payloads[1]["tool_choice"] == {
        "type": "function", "name": "search_files"
    }
    assert "tool_choice" not in runtime.payloads[2]
    assert any(
        "You have not executed the explicitly requested tool" in str(message.get("content"))
        for message in runtime.payloads[1]["messages"]
    )


def test_explicit_tool_request_fails_without_claiming_unverified_result() -> None:
    runtime = _Runtime([
        {"choices": [{"message": {"role": "assistant", "content": "No matches found."}}]},
        {"choices": [{"message": {"role": "assistant", "content": "No matches found."}}]},
    ])
    sandbox = _Sandbox()
    events: list[dict[str, Any]] = []
    result = AgentHarness(
        _config(), trussium_client=runtime, sandbox_client=sandbox, on_event=events.append
    ).run("Use the read-only search_files tool to search `.` for `needle`.")

    assert result.status == "error"
    assert "no result was verified" in result.final_answer
    assert sandbox.calls == []
    assert any(event.get("code") == "requested_tool_not_called" for event in events)


def test_explicit_tool_request_dispatches_nested_inline_json_arguments() -> None:
    runtime = _Runtime([
        {"choices": [{"message": {
            "role": "assistant",
            "content": '{"name":"search_files","arguments":{"query":"needle", "path":"."}}',
        }}]},
        {"choices": [{"message": {"role": "assistant", "content": "No matches found."}}]},
    ])
    sandbox = _Sandbox()
    result = AgentHarness(_config(), trussium_client=runtime, sandbox_client=sandbox).run(
        "Use the read-only search_files tool to search `.` for `needle`."
    )

    assert result.status == "completed"
    assert sandbox.calls == [("search_files", {"query": "needle", "path": "."})]
    assert runtime.payloads[0]["tool_choice"] == {
        "type": "function", "name": "search_files"
    }
    assert "tool_choice" not in runtime.payloads[1]


def test_provider_timeout_is_distinguished_from_an_unconfirmed_failure() -> None:
    runtime_error = RuntimeError("Trussium runtime request failed.")
    runtime_error.__cause__ = httpx.ReadTimeout("timed out")

    assert _request_timed_out(runtime_error)


def test_runtime_provider_timeout_code_is_recognized() -> None:
    class RuntimeAPIError(RuntimeError):
        code = "provider_request_timeout"

    assert _request_timed_out(RuntimeAPIError("normalized timeout"))

    class _TimeoutRuntime:
        def complete(self, _payload: Mapping[str, Any]) -> dict[str, Any]:
            raise RuntimeAPIError("normalized timeout")

        def close(self) -> None:
            return None

    events: list[dict[str, Any]] = []
    with pytest.raises(ModelCompletionError, match="provider exceeded its request deadline"):
        AgentHarness(
            _config(),
            trussium_client=_TimeoutRuntime(),  # type: ignore[arg-type]
            sandbox_client=_Sandbox(),
            on_event=events.append,
        ).run("run pwd for me")
    assert events[-1]["usage_status"] == "timeout_unknown"
