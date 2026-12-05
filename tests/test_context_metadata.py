"""Runtime-reported model windows and per-call prompt usage."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from trussium_sdk import TrussiumClient

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, _reported_input_tokens
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_models_keep_existing_names_and_only_explicit_runtime_limits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    def discovery(_client: httpx.Client, url: str) -> httpx.Response:
        calls.append(url)
        if url == "http://fixture.invalid/v1/models":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"id": "exact-model", "context_length": 8192},
                        {"id": "conflicting", "context_length": 4096},
                        {"id": "unknown"},
                        {"id": "string-limit", "context_length": "32768"},
                        {"id": "zero-limit", "context_length": 0},
                        {"id": "bool-limit", "context_length": True},
                        {"id": "", "context_length": 4096},
                    ],
                    "models": [
                        {"id": "exact-model", "context_length": 8192},
                        {"id": "conflicting", "context_length": 8192},
                        {"id": "conflicting", "context_length": 4096},
                    ],
                },
            )
        assert url == "http://127.0.0.1:11434/api/tags"
        return httpx.Response(
            200,
            json={"models": [{"name": "local-model", "context_length": 2048}]},
        )

    monkeypatch.setattr(httpx.Client, "get", discovery)
    store = HarnessStore(tmp_path / "context.db")
    store.update_settings(
        store.get_settings().model_copy(
            update={"trussium_url": "http://fixture.invalid", "coding_model": "configured-model"}
        )
    )
    try:
        with TestClient(create_app(store=store)) as client:
            response = client.request("GET", "/api/models")
            assert response.status_code == 200
            payload = response.json()
    finally:
        store.close()
    assert calls == ["http://fixture.invalid/v1/models", "http://127.0.0.1:11434/api/tags"]
    assert payload["models"][:7] == [
        "exact-model",
        "conflicting",
        "unknown",
        "string-limit",
        "zero-limit",
        "bool-limit",
        "local-model",
    ]
    assert payload["coding_model"] == "configured-model"
    assert "configured-model" in payload["models"]
    assert payload["model_context_limits"] == {"exact-model": 8192}


@pytest.mark.parametrize(
    ("usage", "expected"),
    [
        (None, None),
        ({"output_tokens": 3, "total_tokens": 1850}, None),
        ({"input_tokens": 0, "total_tokens": 89}, None),
        ({"input_tokens": False}, None),
        ({"input_tokens": -4}, None),
        ({"input_tokens": "32"}, None),
        ({"input_tokens": 7, "total_tokens": 10000}, 7),
        ({"prompt_tokens": 31, "total_tokens": 10000}, 31),
        ({"input_tokens": 11, "prompt_tokens": 12}, None),
        ({"input_tokens": 11, "prompt_tokens": 11}, 11),
    ],
)
def test_prompt_usage_is_never_inferred_from_totals(usage: Any, expected: int | None) -> None:
    assert _reported_input_tokens({"usage": usage}) == expected


@pytest.mark.parametrize(
    ("completed_model", "expected_limit"),
    [("served-model", 4096), ("unlisted-model", None), (None, None)],
)
def test_context_sample_uses_actual_completed_model_not_the_alias_or_fallback_request(
    completed_model: str | None, expected_limit: int | None
) -> None:
    events: list[dict[str, Any]] = []
    requested: list[str] = []

    def complete(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/chat/completions"
        body = json.loads(request.content)
        requested.append(body["model"])
        if body["model"] == "requested-model":
            return httpx.Response(400, json={"error": "mock primary unavailable"})
        assert body["model"] == "fallback-request"
        return httpx.Response(
            200,
            json={
                "model": completed_model,
                "choices": [{"message": {"role": "assistant", "content": "Mock response."}}],
                "usage": {"input_tokens": 19, "output_tokens": 3, "total_tokens": 22},
            },
        )

    config = HarnessConfig(
        trussium_url="http://fixture.invalid",
        coding_model="requested-model",
        vision_model="requested-model",
        fallback_model="fallback-request",
        mcp_sandbox_url="http://never-contact.invalid/v1/mcp",
        mcp_sandbox_token="",
        model_context_limits=(
            ("requested-model", 1000),
            ("fallback-request", 2000),
            ("served-model", 4096),
        ),
    )
    with httpx.Client(
        base_url=config.trussium_url, transport=httpx.MockTransport(complete)
    ) as transport:
        harness = AgentHarness(
            config,
            trussium_client=TrussiumClient(config.trussium_url, http_client=transport),
            on_event=events.append,
        )
        try:
            result = harness.run("Hello")
        finally:
            harness.close()
    assert result.status == "completed"
    assert requested == ["requested-model", "fallback-request"]
    assert [e for e in events if e["type"] == "model_context"] == [
        {
            "type": "model_context",
            "step": 1,
            "agent": "coding",
            "model": completed_model,
            "input_tokens": 19,
            "context_limit": expected_limit,
        }
    ]
