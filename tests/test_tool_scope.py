"""Private, inert fixtures for runtime tool-scope decisions."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from copy import deepcopy
from typing import Any, cast

import pytest
from trussium_sdk import TrussiumClient

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, MCPSandboxClient


class FixtureSandbox(MCPSandboxClient):
    def __init__(self, names: tuple[str, ...]) -> None:
        self.names = names
        self.calls: list[str] = []
        self.discovery_count = 0

    def list_tools(self) -> list[dict[str, Any]]:
        self.discovery_count += 1
        return [{"name": name, "parameters": {}} for name in self.names]

    def call_tool(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
        self.calls.append(name)
        return {"structuredContent": {"fixture": True}}


class FixtureModel:
    def __init__(self, respond: Callable[[Mapping[str, Any]], dict[str, Any]]) -> None:
        self.respond = respond
        self.payloads: list[dict[str, Any]] = []

    def complete(
        self, payload: Mapping[str, Any], *, request_id: str | None = None
    ) -> dict[str, Any]:
        self.payloads.append(deepcopy(dict(payload)))
        return {"choices": [{"message": self.respond(payload)}]}


def call(identifier: str, name: str, **args: Any) -> dict[str, Any]:
    return {"id": identifier, "name": name, "arguments": args}


def scripted(*calls: dict[str, Any]) -> FixtureModel:
    def respond(payload: Mapping[str, Any]) -> dict[str, Any]:
        if payload["messages"][-1]["role"] == "tool":
            return {"role": "assistant", "content": "Fixture complete."}
        return {"role": "assistant", "tool_calls": list(calls)}

    return FixtureModel(respond)


def run_fixture(
    goal: str,
    model: FixtureModel,
    sandbox: FixtureSandbox,
    *,
    allowed_tools: frozenset[str] | None = None,
    allow_subagents: bool = False,
    approval: Callable[[str, Mapping[str, Any]], bool] | None = None,
) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    cfg = HarnessConfig(
        trussium_url="http://fixture.invalid",
        coding_model="fixture-model",
        vision_model="fixture-model",
        mcp_sandbox_url="http://fixture.invalid/v1/mcp",
        mcp_sandbox_token="",
        approval_mode="prompt",
    )
    result = AgentHarness(
        cfg,
        trussium_client=cast(TrussiumClient, model),
        sandbox_client=sandbox,
        approval_prompt=approval,
        on_event=events.append,
        allowed_tools=allowed_tools,
        allow_subagents=allow_subagents,
    ).run(goal)
    assert result.status == "completed"
    return events


def names(payload: Mapping[str, Any]) -> list[str]:
    return [tool["name"] for tool in payload.get("tools", [])]


def denial_codes(events: list[dict[str, Any]]) -> list[str]:
    return [event["reason"] for event in events if event["type"] == "tool_denied"]


def test_dispatch_requires_exact_role_advertised_tool_before_policy() -> None:
    sandbox = FixtureSandbox(("read_file", "browser_screenshot"))
    fixture = scripted(
        call("known-and-allowed", "read_file"),
        call("known-but-unadvertised", "browser_screenshot"),
        call("unrecognized", "fixture-missing"),
    )
    approval_attempts: list[str] = []

    def approve(name: str, _args: Mapping[str, Any]) -> bool:
        approval_attempts.append(name)
        return True

    events = run_fixture(
        "Check project file",
        fixture,
        sandbox,
        approval=approve,
    )
    assert names(fixture.payloads[0]) == ["read_file"]
    assert sandbox.calls == ["read_file"]
    assert approval_attempts == []
    assert denial_codes(events) == ["tool_outside_scope", "tool_not_recognized"]
    tool_replies = {
        message["tool_call_id"]: json.loads(message["content"])
        for message in fixture.payloads[-1]["messages"]
        if message["role"] == "tool"
    }
    assert tool_replies["known-but-unadvertised"] == {
        "error": "tool_outside_scope",
        "message": "This tool is not available in the current run or role.",
    }
    unknown_event = next(e for e in events if e.get("reason") == "tool_not_recognized")
    assert "tool" not in unknown_event
    assert "fixture-missing" not in unknown_event["message"]


def test_chat_only_does_not_discover_or_dispatch_tools() -> None:
    sandbox = FixtureSandbox(("read_file",))
    fixture = scripted(call("not-advertised", "read_file"))
    events = run_fixture("Hello", fixture, sandbox)
    assert names(fixture.payloads[0]) == []
    assert sandbox.discovery_count == 0
    assert not sandbox.calls
    assert denial_codes(events) == ["tool_not_recognized"]


def test_coding_does_not_fall_back_to_unrelated_catalog() -> None:
    sandbox = FixtureSandbox(("browser_screenshot",))
    fixture = scripted(call("outside-coding-scope", "browser_screenshot"))
    events = run_fixture("Check project file", fixture, sandbox)
    assert names(fixture.payloads[0]) == []
    assert not sandbox.calls
    assert denial_codes(events) == ["tool_outside_scope"]


def test_empty_scope_cannot_be_broadened_by_a_catalog_entry() -> None:
    sandbox = FixtureSandbox(("read_file", "delegate_subagent"))
    fixture = scripted(
        call("empty-file", "read_file"),
        call("internal-not-authorized", "delegate_subagent"),
    )
    events = run_fixture(
        "Check project file",
        fixture,
        sandbox,
        allow_subagents=True,
        allowed_tools=frozenset(),
    )
    assert names(fixture.payloads[0]) == []
    assert not sandbox.calls
    assert not [e for e in events if e["type"] == "subagent_started"]
    assert denial_codes(events) == ["tool_outside_scope", "tool_outside_scope"]


@pytest.mark.parametrize("variant", ["browser_click_at", "browser_type_text", "browser_press_key"])
@pytest.mark.parametrize("approved", [True, False])
def test_browser_action_variants_are_exact_and_require_approval(
    variant: str, approved: bool
) -> None:
    sandbox = FixtureSandbox((variant, "browser_click"))
    fixture = scripted(
        call("requested-variant", variant),
        call("not-an-authorized-alias", variant.upper()),
        call("separately-registered", "browser_click"),
    )
    approvals: list[str] = []

    def approve(name: str, _args: Mapping[str, Any]) -> bool:
        approvals.append(name)
        return approved

    events = run_fixture(
        "Inspect browser state",
        fixture,
        sandbox,
        allowed_tools=frozenset({variant}),
        approval=approve,
    )
    assert names(fixture.payloads[0]) == [variant]
    assert approvals == [variant]
    assert sandbox.calls == ([variant] if approved else [])
    assert [
        e.get("reason")
        for e in events
        if e.get("reason") in {"tool_not_recognized", "tool_outside_scope"}
    ] == ["tool_not_recognized", "tool_outside_scope"]
    if not approved:
        replies = {
            message["tool_call_id"]: json.loads(message["content"])
            for message in fixture.payloads[-1]["messages"]
            if message["role"] == "tool"
        }
        assert replies["requested-variant"] == {"error": "action_denied_by_policy"}


@pytest.mark.parametrize("requested", [None, [], ["read_file", "browser_screenshot"]])
def test_child_uses_parent_scope_and_cannot_delegate_again(requested: list[str] | None) -> None:
    sandbox = FixtureSandbox(("read_file", "browser_screenshot", "delegate_subagent"))
    child_goal = "Inspect browser preview"
    delegate_args: dict[str, Any] = {"role": "browser", "goal": child_goal}
    if requested is not None:
        delegate_args["allowed_tools"] = requested

    def respond(payload: Mapping[str, Any]) -> dict[str, Any]:
        last = payload["messages"][-1]
        if last["role"] == "tool":
            return {"role": "assistant", "content": "Fixture complete."}
        if last["content"] == child_goal:
            return {
                "role": "assistant",
                "tool_calls": [
                    call("child-file", "read_file"),
                    call("child-browser", "browser_screenshot"),
                    call("child-nested", "delegate_subagent"),
                ],
            }
        return {
            "role": "assistant",
            "tool_calls": [call("delegate", "delegate_subagent", **delegate_args)],
        }

    fixture = FixtureModel(respond)
    events = run_fixture("Check project file", fixture, sandbox, allow_subagents=True)
    assert names(fixture.payloads[0]) == ["read_file", "delegate_subagent"]
    child = next(p for p in fixture.payloads if p["messages"][-1]["content"] == child_goal)
    assert names(child) == ([] if requested == [] else ["read_file"])
    assert sandbox.calls == ([] if requested == [] else ["read_file"])
    assert len([e for e in events if e["type"] == "subagent_started"]) == 1
    denied_child_tools = {
        event["tool"]
        for event in events
        if event.get("subagent_id") and event["type"] == "tool_denied"
    }
    expected = {"browser_screenshot", "delegate_subagent"}
    if requested == []:
        expected.add("read_file")
    assert denied_child_tools == expected


def test_inline_tool_names_are_not_translated_to_other_operations() -> None:
    sandbox = FixtureSandbox(("read_file", "browser_screenshot"))

    def respond(payload: Mapping[str, Any]) -> dict[str, Any]:
        if len(payload["messages"]) > 2:
            return {"role": "assistant", "content": "Fixture complete."}
        return {
            "role": "assistant",
            "content": "\n".join(
                json.dumps({"name": n, "arguments": {}})
                for n in ("READ_FILE", "browser_screenshot")
            ),
        }

    fixture = FixtureModel(respond)
    run_fixture("Check project file", fixture, sandbox)
    assert names(fixture.payloads[0]) == ["read_file"]
    assert sandbox.calls == []


def test_invalid_delegated_scope_does_not_start_a_child() -> None:
    sandbox = FixtureSandbox(("read_file",))
    fixture = scripted(
        call(
            "invalid-scope", "delegate_subagent", role="coding", goal="Inspect", allowed_tools=None
        )
    )
    events = run_fixture("Check project file", fixture, sandbox, allow_subagents=True)
    assert names(fixture.payloads[0]) == ["read_file", "delegate_subagent"]
    assert denial_codes(events) == ["tool_request_invalid"]
    assert not [event for event in events if event["type"] == "subagent_started"]
    assert sandbox.calls == []
