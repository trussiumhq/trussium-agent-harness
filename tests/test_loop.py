"""Offline unit tests for the Trussium agent harness loop and config."""

from __future__ import annotations

import json
from typing import Any

import httpx
from trussium_sdk import TrussiumClient

from trussium_agent_harness.config import (
    DEFAULT_K8S_SANDBOX_URL,
    DEFAULT_K8S_TRUSSIUM_URL,
    DEFAULT_LOCAL_TRUSSIUM_URL,
    HarnessConfig,
)
from trussium_agent_harness.loop import AgentHarness, MCPSandboxClient


def test_config_switches_between_local_and_kubernetes() -> None:
    local_cfg = HarnessConfig.from_env(target="local", coding_model="ollama/qwen")
    assert local_cfg.trussium_url == DEFAULT_LOCAL_TRUSSIUM_URL
    assert local_cfg.vision_model == "ollama/qwen"

    k8s_cfg = HarnessConfig.from_env(
        target="kubernetes",
        coding_model="vllm/qwen",
        vision_model="gemini-2.5-pro",
    )
    assert k8s_cfg.trussium_url == DEFAULT_K8S_TRUSSIUM_URL
    assert k8s_cfg.mcp_sandbox_url == DEFAULT_K8S_SANDBOX_URL
    assert k8s_cfg.vision_model == "gemini-2.5-pro"


def test_harness_routes_vision_after_screenshot_and_gates_side_effects() -> None:
    trussium_requests: list[dict[str, Any]] = []
    sandbox_calls: list[str] = []

    def trussium_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        trussium_requests.append(body)
        step = len(trussium_requests)
        if step == 1:
            return httpx.Response(
                200,
                json={
                    "id": "chat-1",
                    "provider": "ollama",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [
                                    {"id": "c1", "name": "browser_screenshot", "arguments": {}}
                                ],
                            },
                            "finish_reason": "tool_call",
                        }
                    ],
                    "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
                },
            )
        if step == 2:
            return httpx.Response(
                200,
                json={
                    "id": "chat-2",
                    "provider": "gemini",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [
                                    {
                                        "id": "c2",
                                        "name": "write_file",
                                        "arguments": {"path": "out.txt", "content": "hi"},
                                    }
                                ],
                            },
                            "finish_reason": "tool_call",
                        }
                    ],
                    "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "chat-3",
                "provider": "gemini",
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Done."},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"input_tokens": 12, "output_tokens": 2, "total_tokens": 14},
            },
        )

    def sandbox_handler(req: httpx.Request) -> httpx.Response:
        rpc = json.loads(req.content.decode("utf-8"))
        if rpc["method"] == "tools/list":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": rpc["id"],
                    "result": {
                        "tools": [
                            {
                                "name": "browser_screenshot",
                                "description": "Shot",
                                "inputSchema": {},
                            },
                            {"name": "write_file", "description": "Write", "inputSchema": {}},
                        ]
                    },
                },
            )
        tool_name = rpc["params"]["name"]
        sandbox_calls.append(tool_name)
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": rpc["id"],
                "result": {
                    "isError": False,
                    "structuredContent": {
                        "media_type": "image/png",
                        "data": "aGVsbG8=",
                        "url": "https://example.com",
                    },
                },
            },
        )

    cfg = HarnessConfig(
        trussium_url="http://trussium.local",
        coding_model="qwen2.5-coder",
        vision_model="gemini-2.5-pro",
        mcp_sandbox_url="http://sandbox.local/v1/mcp",
        mcp_sandbox_token="tok",
        approval_mode="deny_side_effects",
        max_steps=5,
    )
    t_client = TrussiumClient(
        "http://trussium.local",
        http_client=httpx.Client(
            base_url="http://trussium.local",
            transport=httpx.MockTransport(trussium_handler),
        ),
    )
    s_client = MCPSandboxClient(
        "http://sandbox.local/v1/mcp",
        "tok",
        http_client=httpx.Client(transport=httpx.MockTransport(sandbox_handler)),
    )
    harness = AgentHarness(cfg, trussium_client=t_client, sandbox_client=s_client)
    try:
        result = harness.run("Take a screenshot and write out.txt")
    finally:
        harness.close()

    assert result.status == "completed"
    assert result.final_answer == "Done."
    assert trussium_requests[0]["model"] == "qwen2.5-coder"
    assert trussium_requests[1]["model"] == "gemini-2.5-pro"
    assert sandbox_calls == ["browser_screenshot"]
    assert trussium_requests[1]["messages"][-1]["content"][1]["type"] == "image"
    assert json.loads(trussium_requests[2]["messages"][-1]["content"]) == {
        "error": "action_denied_by_policy"
    }


def test_harness_gates_desktop_and_app_focus_side_effects() -> None:
    from trussium_agent_harness.loop import SIDE_EFFECT_TOOLS

    assert {
        "desktop_click",
        "desktop_type",
        "desktop_hotkey",
        "desktop_scroll",
        "app_focus",
    }.issubset(SIDE_EFFECT_TOOLS)
    assert "desktop_screenshot" not in SIDE_EFFECT_TOOLS
    assert "app_list_windows" not in SIDE_EFFECT_TOOLS


def test_harness_injects_default_system_prompt_and_emits_tool_output() -> None:
    from trussium_agent_harness.loop import DEFAULT_SYSTEM_PROMPT

    captured_requests: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []

    def trussium_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        captured_requests.append(body)
        if len(captured_requests) == 1:
            return httpx.Response(
                200,
                json={
                    "id": "c1",
                    "provider": "ollama",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [
                                    {
                                        "id": "call-1",
                                        "name": "run_command",
                                        "arguments": {"command": "python3 -c 'print(42)'"},
                                    }
                                ],
                            },
                            "finish_reason": "tool_call",
                        }
                    ],
                    "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "c2",
                "provider": "ollama",
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Output: 42"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
            },
        )

    def sandbox_handler(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content.decode("utf-8"))
        if payload["method"] == "tools/list":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "tools": [{"name": "run_command", "inputSchema": {"type": "object"}}]
                    },
                },
            )
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {"structuredContent": {"exit_code": 0, "stdout": "42\n"}},
            },
        )

    cfg = HarnessConfig.from_env(target="local", approval_mode="auto")
    harness = AgentHarness(
        cfg,
        trussium_client=TrussiumClient(
            cfg.trussium_url,
            http_client=httpx.Client(
                base_url=cfg.trussium_url,
                transport=httpx.MockTransport(trussium_handler),
            ),
        ),
        sandbox_client=MCPSandboxClient(
            cfg.mcp_sandbox_url,
            cfg.mcp_sandbox_token,
            http_client=httpx.Client(transport=httpx.MockTransport(sandbox_handler)),
        ),
        on_event=events.append,
    )
    try:
        res = harness.run("print 42 using python")
    finally:
        harness.close()

    assert res.status == "completed"
    assert captured_requests[0]["messages"][0] == {
        "role": "system",
        "content": DEFAULT_SYSTEM_PROMPT,
    }
    tool_events = [ev for ev in events if ev["type"] == "tool_executed"]
    assert len(tool_events) == 1
    assert tool_events[0]["arguments"] == {"command": "python3 -c 'print(42)'"}
    assert "42" in tool_events[0]["output"]


def test_harness_scopes_to_coding_tools_for_coding_goals() -> None:
    captured_tools: list[list[str]] = []

    def trussium_handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        captured_tools.append([tool["name"] for tool in body["tools"]])
        return httpx.Response(
            200,
            json={
                "id": "c1",
                "provider": "ollama",
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Done"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
            },
        )

    def sandbox_handler(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {
                    "tools": [
                        {"name": "run_command", "inputSchema": {"type": "object"}},
                        {"name": "read_file", "inputSchema": {"type": "object"}},
                        {"name": "browser_screenshot", "inputSchema": {"type": "object"}},
                        {"name": "desktop_click", "inputSchema": {"type": "object"}},
                    ]
                },
            },
        )

    cfg = HarnessConfig.from_env(target="local", approval_mode="auto")
    harness = AgentHarness(
        cfg,
        trussium_client=TrussiumClient(
            cfg.trussium_url,
            http_client=httpx.Client(
                base_url=cfg.trussium_url,
                transport=httpx.MockTransport(trussium_handler),
            ),
        ),
        sandbox_client=MCPSandboxClient(
            cfg.mcp_sandbox_url,
            cfg.mcp_sandbox_token,
            http_client=httpx.Client(transport=httpx.MockTransport(sandbox_handler)),
        ),
    )
    try:
        harness.run("print hello world using python")
        harness.run("Open https://example.com and take a screenshot")
    finally:
        harness.close()

    assert captured_tools[0] == ["run_command", "read_file", "delegate_subagent"]
    assert captured_tools[1] == [
        "run_command",
        "read_file",
        "browser_screenshot",
        "desktop_click",
        "delegate_subagent",
    ]


def test_harness_emits_agent_roles_and_retries_raw_tool_json() -> None:
    events: list[dict[str, Any]] = []
    calls = 0

    def trussium_handler(req: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        body = json.loads(req.content.decode("utf-8"))
        if calls == 1:
            return httpx.Response(
                200,
                json={
                    "id": "c1",
                    "provider": "ollama",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": '{"name": "print", "arguments": {"content": "hi"}}',
                            },
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
                },
            )
        if calls == 2:
            return httpx.Response(
                200,
                json={
                    "id": "c2",
                    "provider": "ollama",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [
                                    {
                                        "id": "tc1",
                                        "name": "run_command",
                                        "arguments": {"command": "python3 -c 'print(1)'"},
                                    }
                                ],
                            },
                            "finish_reason": "tool_call",
                        }
                    ],
                    "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "c3",
                "provider": "ollama",
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Printed 1"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
            },
        )

    def sandbox_handler(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content.decode("utf-8"))
        if payload["method"] == "tools/list":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "tools": [{"name": "run_command", "inputSchema": {"type": "object"}}]
                    },
                },
            )
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {"structuredContent": {"exit_code": 0, "stdout": "1\n"}},
            },
        )

    cfg = HarnessConfig.from_env(target="local", approval_mode="auto")
    harness = AgentHarness(
        cfg,
        trussium_client=TrussiumClient(
            cfg.trussium_url,
            http_client=httpx.Client(
                base_url=cfg.trussium_url,
                transport=httpx.MockTransport(trussium_handler),
            ),
        ),
        sandbox_client=MCPSandboxClient(
            cfg.mcp_sandbox_url,
            cfg.mcp_sandbox_token,
            http_client=httpx.Client(transport=httpx.MockTransport(sandbox_handler)),
        ),
        on_event=events.append,
    )
    try:
        res = harness.run("print 1 using python")
    finally:
        harness.close()

    assert res.status == "completed"
    assert res.final_answer == "Printed 1"
    assert calls == 3
    assert events[0]["agent"] == "coding"
    assert [e["agent"] for e in events if e["type"] == "tool_executed"] == ["coding"]
