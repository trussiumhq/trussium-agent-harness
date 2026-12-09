"""Inert SDK-transport fixtures: no provider, runtime, or tool network calls."""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from concurrent.futures import CancelledError
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from trussium_sdk import TrussiumClient

from trussium_agent_harness import loop as harness_loop
from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, ModelCompletionError


class _Clock:
    now = 0.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, delay: float) -> None:
        self.now += delay


@pytest.fixture(autouse=True)
def clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    fixture_clock = _Clock()
    monkeypatch.setattr(harness_loop, "time", fixture_clock)
    return fixture_clock


def _response(content: str, *, usage: dict[str, Any] | None = None) -> dict[str, Any]:
    result: dict[str, Any] = {"choices": [{"message": {"role": "assistant", "content": content}}]}
    if usage is not None:
        result["usage"] = usage
    return result


class _InertSandbox:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def list_tools(self) -> list[dict[str, Any]]:
        return [
            {"name": "read_file", "description": "Fixture only", "inputSchema": {"type": "object"}}
        ]

    def call_tool(self, name: str, _arguments: dict[str, Any]) -> dict[str, Any]:
        assert name == "read_file"
        self.calls.append(name)
        return {"structuredContent": {"content": "Confirmed fixture result; no filesystem access."}}


@dataclass
class _Fixture:
    harness: AgentHarness
    requests: list[dict[str, Any]]
    events: list[dict[str, Any]]
    sandbox: _InertSandbox

    @property
    def attempts(self) -> list[dict[str, Any]]:
        return [event for event in self.events if event["type"] == "model_attempt"]


@contextmanager
def _harness(
    script: Sequence[dict[str, Any] | httpx.Response | Exception],
    *,
    max_steps: int = 8,
    cancel_after_first: bool = False,
) -> Iterator[_Fixture]:
    requests: list[dict[str, Any]] = []

    def mock(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/chat/completions"
        requests.append(json.loads(request.content))
        assert len(requests) <= len(script), "unexpected extra request"
        item = script[len(requests) - 1]
        if isinstance(item, Exception):
            raise item
        if isinstance(item, httpx.Response):
            return item
        return httpx.Response(200, json=item)

    sandbox = _InertSandbox()
    events: list[dict[str, Any]] = []
    config = HarnessConfig(
        trussium_url="https://runtime.example.invalid",
        coding_model="primary-model",
        vision_model="primary-model",
        mcp_sandbox_url="https://sandbox.example.invalid/v1/mcp",
        mcp_sandbox_token="",
        fallback_model="explicit-alternate",
        available_models=("primary-model", "explicit-alternate", "discovered-model"),
        max_steps=max_steps,
    )
    with httpx.Client(base_url=config.trussium_url, transport=httpx.MockTransport(mock)) as http:
        harness = AgentHarness(
            config,
            trussium_client=TrussiumClient(http_client=http),
            sandbox_client=sandbox,  # type: ignore[arg-type]
            on_event=events.append,
            allow_subagents=False,
            is_cancelled=lambda: cancel_after_first and bool(requests),
        )
        yield _Fixture(harness, requests, events, sandbox)


@pytest.mark.parametrize("timeout", [httpx.PoolTimeout, httpx.ConnectTimeout])
def test_only_typed_pre_dispatch_timeout_permits_identical_retry(
    timeout: type[httpx.TimeoutException],
    clock: _Clock,
) -> None:
    with _harness(
        [
            timeout("abstract fixture transport detail"),
            _response("Answer.", usage={"prompt_tokens": 10, "completion_tokens": 0}),
        ]
    ) as fixture:
        result = fixture.harness.run("Hello")
    assert result.final_answer == "Answer."
    assert clock.now == pytest.approx(1)
    assert len(fixture.requests) == 2
    assert fixture.requests[0] == fixture.requests[1]
    first, second = fixture.attempts
    assert first == {
        "type": "model_attempt",
        "step": 1,
        "logical_step": 1,
        "attempt": 1,
        "phase": "initial",
        "agent": "coding",
        "model": "primary-model",
        "outcome": "failed",
        "usage_status": "not_dispatched",
        "input_tokens": None,
        "output_tokens": None,
    }
    assert second["phase"] == "pre_dispatch_retry"
    assert second["usage_status"] == "reported"
    assert (second["input_tokens"], second["output_tokens"]) == (10, 0)


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ReadTimeout("untrusted read details"),
        httpx.WriteTimeout("untrusted write details"),
        httpx.ConnectError("untrusted TLS details"),
        httpx.RemoteProtocolError("untrusted protocol details"),
        RuntimeError("503 request failed or timed out"),
        CancelledError("untrusted cancellation detail"),
        httpx.Response(503, json={"detail": {"code": "fixture-possibly-after-dispatch"}}),
    ],
)
def test_unknown_or_permanent_error_never_replays_or_exposes_details(
    failure: Exception | httpx.Response,
    clock: _Clock,
) -> None:
    with (
        _harness([failure]) as fixture,
        pytest.raises(
            ModelCompletionError,
                match=r"^The model request failed before a confirmed response\. Check the selected model, provider credentials, and runtime connection\.$",
        ) as caught,
    ):
        fixture.harness.run("Hello")
    assert clock.now == 0
    assert caught.value.code == "unconfirmed"
    assert [request["model"] for request in fixture.requests] == ["primary-model"]
    assert len(fixture.attempts) == 1
    attempt = fixture.attempts[0]
    assert attempt["outcome"] == "failed"
    assert attempt["usage_status"] == "unknown"
    assert attempt["input_tokens"] is None and attempt["output_tokens"] is None
    assert "untrusted" not in json.dumps(fixture.events)
    assert not any(event["type"] == "model_switched" for event in fixture.events)


def test_cloud_auth_failure_is_actionable_and_not_retried() -> None:
    response = httpx.Response(
        401, request=httpx.Request("POST", "https://runtime.example.invalid/v1/chat/completions")
    )
    with (
        _harness(
            [
                httpx.HTTPStatusError(
                    "fixture auth failure", request=response.request, response=response
                )
            ]
        ) as fixture,
        pytest.raises(
            ModelCompletionError, match="Cloud authentication expired or was rejected"
        ) as caught,
    ):
        fixture.harness.run("Hello")
    assert caught.value.code == "unauthorized"
    assert len(fixture.requests) == 1
    assert fixture.attempts[0]["usage_status"] == "unauthorized"


def test_provider_quota_failure_is_actionable_and_not_retried() -> None:
    response = httpx.Response(
        429, request=httpx.Request("POST", "https://runtime.example.invalid/v1/chat/completions")
    )
    with (
        _harness(
            [httpx.HTTPStatusError("fixture quota failure", request=response.request, response=response)]
        ) as fixture,
        pytest.raises(ModelCompletionError, match="Provider quota reached") as caught,
    ):
        fixture.harness.run("Hello")
    assert caught.value.code == "quota"
    assert len(fixture.requests) == 1
    assert fixture.attempts[0]["usage_status"] == "quota_exhausted"


def test_two_pre_dispatch_failures_stop_without_alt_model() -> None:
    with (
        _harness([httpx.PoolTimeout("fixture"), httpx.ConnectTimeout("fixture")]) as fixture,
        pytest.raises(ModelCompletionError, match="could not send the model request") as caught,
    ):
        fixture.harness.run("Hello")
    assert caught.value.code == "not_dispatched"
    assert [r["model"] for r in fixture.requests] == ["primary-model"] * 2
    assert [e["attempt"] for e in fixture.attempts] == [1, 2]


def test_cancel_before_retry_is_a_worker_cancellation(clock: _Clock) -> None:
    with _harness([httpx.PoolTimeout("fixture")], cancel_after_first=True) as fixture:
        result = fixture.harness.run("Hello")
    assert len(fixture.requests) == 1 and clock.now == 0
    assert result.status == "cancelled" and result.steps == 0
    assert fixture.events[-1] == {"type": "cancelled", "step": 0}


def test_cancellation_during_backoff_interrupts_the_wait(clock: _Clock) -> None:
    with _harness([httpx.PoolTimeout("fixture")]) as fixture:
        fixture.harness.set_cancel_checker(lambda: clock.now >= 0.1)
        result = fixture.harness.run("Hello")
    assert result.status == "cancelled"
    assert len(fixture.requests) == 1 and 0.1 <= clock.now < 1


def test_retry_keeps_confirmed_tool_output_and_never_replays_the_tool() -> None:
    tool_message = {
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {"id": "fixture-1", "name": "read_file", "arguments": {"path": "fake"}}
                    ],
                }
            }
        ]
    }
    history = [{"role": "user", "content": f"Earlier entry {i}"} for i in range(12)]
    with _harness([tool_message, httpx.PoolTimeout("fixture"), _response("Done.")]) as fixture:
        result = fixture.harness.run("Inspect the file", history=history)
    assert result.final_answer == "Done."
    assert fixture.sandbox.calls == ["read_file"]
    assert fixture.requests[1] == fixture.requests[2]
    messages = fixture.requests[1]["messages"]
    assert messages[1:13] == history
    assert messages[13] == {"role": "user", "content": "Inspect the file"}
    assert messages[-1]["role"] == "tool" and messages[-1]["tool_call_id"] == "fixture-1"
    assert "Confirmed fixture result" in messages[-1]["content"]


@pytest.mark.parametrize(
    "answer",
    [
        '{"name":"Example","version":1}',
        '{"name":"read_file","version":1}',
        '{"name":"unadvertised_tool","arguments":{"path":"fixture"}}',
        '{"name":"read_file","arguments":"ordinary data, not a tool argument object"}',
        '{"name":"read_file","arguments":{"path":"fixture"',
        'An example: {"name":"read_file","arguments":{"path":"fixture"}}',
        '```json\n{"name":"Example","version":1}\n```',
    ],
)
def test_ordinary_or_ambiguous_json_remains_an_answer_with_tools_present(answer: str) -> None:
    with _harness([_response(answer)]) as fixture:
        result = fixture.harness.run("Inspect the file and return JSON")
    assert result.final_answer == answer
    assert len(fixture.requests) == 1
    assert [tool["name"] for tool in fixture.requests[0]["tools"]] == ["read_file"]
    assert [event["phase"] for event in fixture.attempts] == ["initial"]
    assert not fixture.sandbox.calls


@pytest.mark.parametrize(
    "raw_tool_json",
    [
        '{"name":"read_file","arguments":{"path":"fixture"}}',
        '```json\n{"name":"read_file","arguments":{"path":"fixture"}}\n```',
    ],
)
def test_completed_tool_shaped_text_gets_one_correction_without_dispatch(
    raw_tool_json: str,
) -> None:
    with _harness([_response(raw_tool_json), _response("Corrected answer.")]) as fixture:
        result = fixture.harness.run("Inspect the file")
    assert result.final_answer == "Corrected answer."
    assert [r["model"] for r in fixture.requests] == ["primary-model"] * 2
    assert [e["phase"] for e in fixture.attempts] == ["initial", "format_correction"]
    assert [e["attempt"] for e in fixture.attempts] == [1, 2]
    assert [e["logical_step"] for e in fixture.attempts] == [1, 1]
    assert [e["step"] for e in fixture.attempts] == [1, 2]
    first_messages, corrected = (r["messages"] for r in fixture.requests)
    assert corrected[: len(first_messages)] == first_messages
    assert corrected[-2]["content"] == raw_tool_json
    assert "Do not return raw tool JSON" in corrected[-1]["content"]
    assert not fixture.sandbox.calls


def test_empty_reply_can_be_corrected_once_to_the_requested_json() -> None:
    desired = '{"name":"Example","version":1}'
    with _harness([_response(" "), _response(desired)]) as fixture:
        result = fixture.harness.run("Inspect the file and return JSON")
    assert result.final_answer == desired
    assert [event["phase"] for event in fixture.attempts] == ["initial", "format_correction"]
    assert len(fixture.requests) == 2 and not fixture.sandbox.calls


@pytest.mark.parametrize(
    ("script", "steps", "number"),
    [
        ([_response("")], 1, 1),
        ([httpx.PoolTimeout("fixture"), _response("")], 8, 2),
        ([_response(""), httpx.PoolTimeout("fixture")], 8, 2),
        ([_response(""), _response("")], 8, 2),
    ],
)
def test_format_correction_cannot_extend_request_or_step_budget(
    script: list[dict[str, Any] | Exception],
    steps: int,
    number: int,
) -> None:
    with _harness(script, max_steps=steps) as fixture, pytest.raises(ModelCompletionError):
        fixture.harness.run("Hello")
    assert len(fixture.requests) == number
    assert {request["model"] for request in fixture.requests} == {"primary-model"}
    assert all(event["logical_step"] == 1 for event in fixture.attempts)


@pytest.mark.parametrize(
    "usage",
    [
        None,
        {"input_tokens": 0, "output_tokens": 0},
        {"input_tokens": 4, "output_tokens": 1, "completion_tokens": 2},
        {"input_tokens": 4, "output_tokens": True},
    ],
)
def test_no_guess_when_usage_report_is_absent_or_invalid(usage: dict[str, Any] | None) -> None:
    with _harness([_response("Answer.", usage=usage)]) as fixture:
        assert fixture.harness.run("Hello").final_answer == "Answer."
    assert fixture.attempts[0]["usage_status"] == "unknown"
    assert fixture.attempts[0]["input_tokens"] is None
    assert fixture.attempts[0]["output_tokens"] is None


def test_unusable_response_shape_is_safe_to_display_and_not_replayed() -> None:
    with (
        _harness([{"choices": [], "error": "untrusted body detail"}]) as fixture,
        pytest.raises(ModelCompletionError, match=r"^The model returned an unusable response\.$"),
    ):
        fixture.harness.run("Hello")
    assert len(fixture.requests) == 1
    assert fixture.attempts[0]["outcome"] == "response_received"
    assert fixture.attempts[0]["usage_status"] == "unknown"
    assert "untrusted body detail" not in json.dumps(fixture.events)
