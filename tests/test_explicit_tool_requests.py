from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness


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


def test_unsupported_browser_request_gets_actionable_message_before_model_call() -> None:
    runtime = _Runtime([])
    sandbox = _Sandbox()
    events: list[dict[str, Any]] = []

    result = AgentHarness(
        _config(), trussium_client=runtime, sandbox_client=sandbox, on_event=events.append
    ).run("Open a browser page and fill the contact form.")

    assert result.status == "error"
    assert "cannot do browser automation" in result.final_answer
    assert "currently exposes: files" in result.final_answer
    assert "enable that capability" in result.final_answer
    assert "No action was run." in result.final_answer
    assert runtime.payloads == []
    assert sandbox.calls == []
    assert any(
        event.get("code") == "requested_capability_unavailable"
        and event.get("capability") == "browser"
        for event in events
    )


def test_named_native_application_request_selects_desktop_tools() -> None:
    tools = [
        {"name": name, "description": name, "inputSchema": {"type": "object"}}
        for name in (
            "read_file",
            "browser_navigate",
            "desktop_screenshot",
            "desktop_click",
            "app_list_windows",
            "app_focus",
        )
    ]

    selected = AgentHarness._select_tools(
        tools, "Open Chrome on worker-1 and fill the sign-in form"
    )
    selected_names = {tool["name"] for tool in selected}

    assert {"app_list_windows", "app_focus", "desktop_screenshot", "desktop_click"} <= selected_names
    assert "browser_navigate" not in selected_names
    assert "read_file" not in selected_names


def test_named_native_application_request_without_desktop_fails_before_model_call() -> None:
    runtime = _Runtime([])
    sandbox = _Sandbox()
    events: list[dict[str, Any]] = []

    result = AgentHarness(
        _config(), trussium_client=runtime, sandbox_client=sandbox, on_event=events.append
    ).run("Open Calculator on worker-1")

    assert result.status == "error"
    assert "cannot do desktop control" in result.final_answer
    assert "No action was run." in result.final_answer
    assert runtime.payloads == []
    assert sandbox.calls == []
    assert any(
        event.get("code") == "requested_capability_unavailable"
        and event.get("capability") == "desktop"
        for event in events
    )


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


def test_pwd_request_uses_read_only_workspace_info_tool() -> None:
    class WorkspaceInfoSandbox(_Sandbox):
        def list_tools(self) -> list[dict[str, Any]]:
            return [
                {
                    "name": "get_workspace_info",
                    "description": "Return the configured workspace directory without running a shell.",
                    "parameters": {"type": "object", "properties": {}},
                },
                {
                    "name": "read_file",
                    "description": "Read a workspace file.",
                    "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
                },
                {
                    "name": "search_files",
                    "description": "Search workspace files.",
                    "parameters": {"type": "object", "properties": {"query": {"type": "string"}}},
                },
            ]

        def call_tool(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
            self.calls.append((name, dict(arguments)))
            return {"structuredContent": {"working_directory": "/workspace/demo"}}

    runtime = _Runtime([
        {"choices": [{"message": {
            "role": "assistant", "tool_calls": [{
                "id": "call-workspace-info", "name": "get_workspace_info", "arguments": {},
            }, {
                "id": "call-unavailable-shell", "name": "run_command",
                "arguments": {"command": "pwd"},
            }],
        }}]},
    ])
    sandbox = WorkspaceInfoSandbox()
    result = AgentHarness(_config(), trussium_client=runtime, sandbox_client=sandbox).run(
        "run pwd for me on worker-1"
    )

    assert result.status == "completed"
    assert sandbox.calls == [("get_workspace_info", {})]
    assert runtime.payloads[0]["tool_choice"] == {
        "type": "function", "name": "get_workspace_info"
    }
    assert len(runtime.payloads) == 1
    assert "/workspace/demo" in result.final_answer


def test_pwd_request_explains_when_sandbox_lacks_workspace_info() -> None:
    runtime = _Runtime([])
    sandbox = _Sandbox()
    events: list[dict[str, Any]] = []
    result = AgentHarness(
        _config(), trussium_client=runtime, sandbox_client=sandbox, on_event=events.append
    ).run("run pwd for me on worker-1")

    assert result.status == "error"
    assert "read-only `get_workspace_info`" in result.final_answer
    assert "SANDBOX_ALLOWED_TOOLS" in result.final_answer
    assert "No shell command was run" in result.final_answer
    assert runtime.payloads == []
    assert sandbox.calls == []
    assert any(
        event.get("code") == "requested_tool_unavailable"
        and event.get("tool") == "get_workspace_info"
        for event in events
    )
