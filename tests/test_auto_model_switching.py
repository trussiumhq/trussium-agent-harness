"""Tests for auto model resolution, automatic fallback switching, and store persistence."""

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


class _FailingPrimaryTrussium:
    def __init__(self) -> None:
        self.models_called: list[str] = []

    def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
        model = str(payload["model"])
        self.models_called.append(model)
        if model == "qwen2.5-coder:7b":
            raise RuntimeError("primary_unavailable")
        return {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": f"recovered with {model}",
                    }
                }
            ]
        }


class _InvalidFormatPrimaryTrussium:
    def __init__(self) -> None:
        self.models_called: list[str] = []

    def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
        model = str(payload["model"])
        self.models_called.append(model)
        if model == "qwen3:0.6b":
            return {
                "choices": [{"message": {"role": "assistant", "content": '{"name":"read_file"}'}}]
            }
        return {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": f"valid answer from {model}",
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
        trussium_client=coding_client,  # type: ignore[arg-type]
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
        trussium_client=browser_client,  # type: ignore[arg-type]
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=browser_events.append,
    ).run("Open https://example.com in the browser")
    assert browser_client.models_called == ["gemini-3.5-flash-lite"]
    assert browser_events[0]["agent"] == "browser"
    assert browser_events[0]["model"] == "gemini-3.5-flash-lite"


def test_fallback_model_on_provider_error_and_invalid_tool_json() -> None:
    cfg = HarnessConfig(
        trussium_url="http://127.0.0.1:9000",
        coding_model="qwen2.5-coder:7b",
        vision_model="gemini-3.5-flash-lite",
        fallback_model="gemini-3.5-flash-lite",
        mcp_sandbox_url="http://127.0.0.1:8080/v1/mcp",
        mcp_sandbox_token="tok",
        available_models=("qwen2.5-coder:7b", "gemini-3.5-flash-lite"),
    )
    events: list[dict[str, Any]] = []
    res = AgentHarness(
        cfg,
        trussium_client=_FailingPrimaryTrussium(),  # type: ignore[arg-type]
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=events.append,
    ).run("Fix bug")
    assert res.status == "completed"
    assert res.final_answer == "recovered with gemini-3.5-flash-lite"
    assert any(
        ev["type"] == "model_switched"
        and ev["from_model"] == "qwen2.5-coder:7b"
        and ev["model"] == "gemini-3.5-flash-lite"
        for ev in events
    )

    cfg_fmt = HarnessConfig(
        trussium_url="http://127.0.0.1:9000",
        coding_model="qwen3:0.6b",
        vision_model="gemini-3.5-flash-lite",
        fallback_model="gemini-3.5-flash-lite",
        mcp_sandbox_url="http://127.0.0.1:8080/v1/mcp",
        mcp_sandbox_token="tok",
        available_models=("qwen3:0.6b", "gemini-3.5-flash-lite"),
    )
    fmt_events: list[dict[str, Any]] = []
    res_fmt = AgentHarness(
        cfg_fmt,
        trussium_client=_InvalidFormatPrimaryTrussium(),  # type: ignore[arg-type]
        sandbox_client=_FakeSandbox(),  # type: ignore[arg-type]
        on_event=fmt_events.append,
    ).run("Read file")
    assert res_fmt.status == "completed"
    assert res_fmt.final_answer == "valid answer from gemini-3.5-flash-lite"
    assert any(
        ev["type"] == "model_switched" and ev["model"] == "gemini-3.5-flash-lite"
        for ev in fmt_events
    )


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
