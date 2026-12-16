from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import pytest

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.fleet_approval import issue_approval_header
from trussium_agent_harness.loop import AgentHarness, SIDE_EFFECT_TOOLS


def test_issue_approval_header_requires_a_high_entropy_secret() -> None:
    with pytest.raises(ValueError, match="at least 32 bytes"):
        issue_approval_header(
            "too-short", node_id="node-a", run_id="run-1",
            tool="browser_click", arguments={"x": 2},
        )


class _FakeRuntime:
    def __init__(self) -> None:
        self.responses = [
            {"choices": [{"message": {
                "role": "assistant", "content": "", "tool_calls": [{
                    "id": "call-1", "name": "browser_navigate",
                    "arguments": {"url": "https://example.com"},
                }],
            }}]},
            {"choices": [{"message": {"role": "assistant", "content": "Page opened."}}]},
        ]

    def complete(self, _payload: Mapping[str, Any]) -> dict[str, Any]:
        return self.responses.pop(0)

    def close(self) -> None:
        return


class _FakeSandbox:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any], str | None, str | None]] = []

    def list_tools(self) -> list[dict[str, Any]]:
        return [{"name": "browser_navigate", "description": "Navigate", "parameters": {}}]

    def call_tool(
        self, name: str, arguments: Mapping[str, Any], *, approval_header: str | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        self.calls.append((name, dict(arguments), approval_header, run_id))
        return {"structuredContent": {"url": "https://example.com"}}

    def close(self) -> None:
        return


def test_agent_loop_passes_permit_only_after_explicit_tool_approval() -> None:
    sandbox = _FakeSandbox()
    config = HarnessConfig(
        trussium_url="http://runtime", coding_model="local-test", vision_model="local-test",
        mcp_sandbox_url="http://sandbox/v1/mcp", mcp_sandbox_token="node-token",
        approval_mode="prompt", max_steps=3,
    )
    harness = AgentHarness(
        config,
        trussium_client=_FakeRuntime(),
        sandbox_client=sandbox,
        approval_prompt=lambda _tool, _args: True,
        approval_header_provider=lambda _tool, _args: "one-shot-signed-permit",
        approval_run_id_provider=lambda: "run-1",
    )

    result = harness.run("Use the browser to open the example page")

    assert result.status == "completed"
    assert sandbox.calls == [(
        "browser_navigate", {"url": "https://example.com"}, "one-shot-signed-permit", "run-1"
    )]
    assert {"browser_navigate", "browser_press_key", "run_command"}.issubset(SIDE_EFFECT_TOOLS)


def test_agent_loop_does_not_attach_permit_to_unapproved_or_read_only_tool() -> None:
    sandbox = _FakeSandbox()
    config = HarnessConfig(
        trussium_url="http://runtime", coding_model="local-test", vision_model="local-test",
        mcp_sandbox_url="http://sandbox/v1/mcp", mcp_sandbox_token="node-token",
        approval_mode="prompt", max_steps=3,
    )
    harness = AgentHarness(
        config,
        trussium_client=_FakeRuntime(),
        sandbox_client=sandbox,
        approval_prompt=lambda _tool, _args: False,
        approval_header_provider=lambda _tool, _args: None,
    )

    result = harness.run("Use the browser to open the example page")

    assert result.status == "completed"
    assert sandbox.calls == []
