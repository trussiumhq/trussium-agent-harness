"""Tests for auto model resolution and configured fallback persistence."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness
from trussium_agent_harness.store import HarnessSettings, HarnessStore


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


class _RoleRoutingTrussium:
    def __init__(self) -> None:
        self.models_called: list[str] = []

    def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
        model = str(payload["model"])
        self.models_called.append(model)
        return {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": f"done with {model}",
                    }
                }
            ]
        }


def test_auto_mode_picks_coding_vs_browser_models() -> None:
    cfg = HarnessConfig(
        trussium_url="http://127.0.0.1:9000",
        coding_model="auto",
        vision_model="auto",
        mcp_sandbox_url="http://127.0.0.1:8080/v1/mcp",
        mcp_sandbox_token="tok",
        available_models=("qwen2.5-coder:7b", "gemini-3.5-flash-lite"),
    )

    coding_client = _RoleRoutingTrussium()
    coding_events: list[dict[str, Any]] = []
    AgentHarness(
        cfg,
        trussium_client=coding_client,
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=coding_events.append,
    ).run("Inspect README.md")
    assert coding_client.models_called == ["qwen2.5-coder:7b"]
    assert coding_events[0]["agent"] == "coding"
    assert coding_events[0]["model"] == "qwen2.5-coder:7b"

    browser_client = _RoleRoutingTrussium()
    browser_events: list[dict[str, Any]] = []
    AgentHarness(
        cfg,
        trussium_client=browser_client,
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=browser_events.append,
    ).run("Open https://example.com in the browser")
    assert browser_client.models_called == ["gemini-3.5-flash-lite"]
    assert browser_events[0]["agent"] == "browser"
    assert browser_events[0]["model"] == "gemini-3.5-flash-lite"


def test_configured_fallback_remains_an_initial_default_if_auto_has_no_candidates() -> None:
    cfg = HarnessConfig(
        trussium_url="https://runtime.example.invalid",
        coding_model="auto",
        vision_model="auto",
        fallback_model="explicit-default",
        mcp_sandbox_url="https://sandbox.example.invalid/v1/mcp",
        mcp_sandbox_token="",
    )
    client = _RoleRoutingTrussium()
    result = AgentHarness(
        cfg,
        trussium_client=client,
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
    ).run("Hello")
    assert result.status == "completed"
    assert client.models_called == ["explicit-default"]


def test_store_persists_fallback_model(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    updated = store.update_settings(
        HarnessSettings(
            coding_model="auto", vision_model="auto", fallback_model="gemini-3.5-flash-lite"
        )
    )
    assert updated.coding_model == "auto"
    assert updated.vision_model == "auto"
    assert updated.fallback_model == "gemini-3.5-flash-lite"
