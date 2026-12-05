"""Approval isolation tests with synthetic actions and no sandbox calls."""

from __future__ import annotations

import json
import queue
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from typing import Any

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from trussium_agent_harness import server
from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, AgentRunResult
from trussium_agent_harness.store import HarnessStore


def test_parallel_actions_can_only_be_decided_by_their_own_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pending: queue.Queue[dict[str, Any]] = queue.Queue()
    publish = server._ActiveRun._push_locked

    def observe(state: server._ActiveRun, event: dict[str, Any] | None) -> None:
        publish(state, event)
        if event is not None and event["type"] == "approval_required":
            pending.put(event)

    class FakeHarness(AgentHarness):
        def __init__(
            self,
            _config: HarnessConfig,
            prompt: Callable[[str, Mapping[str, Any]], bool],
            _emit: Callable[[dict[str, Any]], None],
        ) -> None:
            self._prompt = prompt

        def close(self) -> None:
            pass

        def run(
            self,
            goal: str,
            *,
            system_prompt: str | None = None,
            history: Any = None,
        ) -> AgentRunResult:
            with ThreadPoolExecutor(max_workers=2) as workers:
                first = workers.submit(self._prompt, "synthetic", {"label": "first"})
                second = workers.submit(self._prompt, "synthetic", {"label": "second"})
                result = f"{first.result()},{second.result()}"
            return AgentRunResult(status="completed", steps=1, final_answer=result)

    def unavailable(_client: httpx.Client, url: str, **_kwargs: Any) -> httpx.Response:
        if url.endswith(("/v1/models", "/api/tags")):
            return httpx.Response(404)
        raise AssertionError("Unexpected request in mocked test")

    monkeypatch.setattr(server._ActiveRun, "_push_locked", observe)
    monkeypatch.setattr(server, "APPROVAL_TIMEOUT_SECONDS", 5.0)
    monkeypatch.setattr(httpx.Client, "get", unavailable)
    store = HarnessStore(tmp_path / "run.db")
    app = server.create_app(store=store, harness_factory=FakeHarness)

    with TestClient(app) as client:
        run = client.post("/api/runs", json={"goal": "Mock task", "approval_protocol": 2})
        assert run.status_code == 201
        run_id = run.json()["id"]
        path = f"/api/runs/{run_id}/approve"
        approvals = [pending.get(timeout=2), pending.get(timeout=2)]
        ids = {ev["arguments"]["label"]: ev["approval_id"] for ev in approvals}
        assert len(set(ids.values())) == 2

        missing = client.post(path, json={"approved": True})
        assert (missing.status_code, missing.json()["detail"]) == (409, "approval_id_required")
        stale = client.post(path, json={"approval_id": "stale", "approved": True})
        assert (stale.status_code, stale.json()["detail"]) == (409, "approval_not_pending")
        assert client.post(path, json={"approval_id": ids["second"], "approved": False}).is_success
        duplicate = client.post(path, json={"approval_id": ids["second"], "approved": True})
        assert (duplicate.status_code, duplicate.json()["detail"]) == (409, "approval_not_pending")
        assert client.post(path, json={"approval_id": ids["first"], "approved": True}).is_success

        # TestClient's underlying GET sends the ASGI response normally; the
        # httpx discovery stub above only replaces its .get convenience method.
        events_response = client.request("GET", f"/api/runs/{run_id}/events")
        resolved = {
            data["approval_id"]: (data["approved"], data["reason"])
            for line in events_response.text.splitlines()
            if line.startswith("data: ")
            and (data := json.loads(line.removeprefix("data: "))).get("type") == "approval_resolved"
        }
        assert resolved == {ids["first"]: (True, "approved"), ids["second"]: (False, "denied")}
        assert store.list_runs()[0].final_answer == "True,False"

    store.close()


def test_legacy_client_gets_one_unkeyed_prompt_at_a_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(server, "APPROVAL_TIMEOUT_SECONDS", 2.0)
    run = server._ActiveRun()
    barrier = Barrier(3)

    def ask() -> bool:
        barrier.wait(timeout=1)
        return run.request_approval("run-test", "synthetic", {})

    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(ask)
        second = workers.submit(ask)
        barrier.wait(timeout=1)
        a = run.events.get(timeout=1)
        assert a is not None and a["type"] == "approval_required"
        with run.lock:
            assert list(run.pending_approvals) == [a["approval_id"]]
        run.resolve_approval(None, True)
        b = run.events.get(timeout=1)
        assert b is not None and b["approval_id"] != a["approval_id"]
        with pytest.raises(HTTPException, match="approval_not_pending"):
            run.resolve_approval(a["approval_id"], True)
        run.resolve_approval(None, False)
        assert sorted([first.result(timeout=1), second.result(timeout=1)]) == [False, True]


def test_cancel_wakes_all_pending_keyed_approvals_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(server, "APPROVAL_TIMEOUT_SECONDS", 2.0)
    run = server._ActiveRun(approval_protocol=2)

    with ThreadPoolExecutor(max_workers=2) as workers:
        results = [
            workers.submit(run.request_approval, "run-test", "synthetic", {}) for _ in range(2)
        ]
        requests = [run.events.get(timeout=1), run.events.get(timeout=1)]
        assert all(event is not None and event["type"] == "approval_required" for event in requests)
        run.cancel()
        assert [result.result(timeout=1) for result in results] == [False, False]

    assert run.pending_approvals == {}
    resolved = [run.events.get_nowait(), run.events.get_nowait()]
    assert all(
        event is not None
        and (event["type"], event["approved"], event["reason"])
        == ("approval_resolved", False, "cancelled")
        for event in resolved
    )
    assert not run.request_approval("run-test", "synthetic", {})
    assert run.events.empty()


def test_expired_id_cannot_decide_a_new_action(monkeypatch: pytest.MonkeyPatch) -> None:
    run = server._ActiveRun(approval_protocol=2)
    monkeypatch.setattr(server, "APPROVAL_TIMEOUT_SECONDS", 0.0)
    assert not run.request_approval("run-test", "synthetic", {})
    expired = run.events.get_nowait()
    resolved = run.events.get_nowait()
    assert expired is not None and resolved is not None
    assert resolved["reason"] == "expired"
    assert resolved["approval_id"] == expired["approval_id"]

    monkeypatch.setattr(server, "APPROVAL_TIMEOUT_SECONDS", 2.0)
    with ThreadPoolExecutor(max_workers=1) as workers:
        current = workers.submit(run.request_approval, "run-test", "synthetic", {})
        newer = run.events.get(timeout=1)
        assert newer is not None
        with pytest.raises(HTTPException, match="approval_not_pending"):
            run.resolve_approval(expired["approval_id"], True)
        run.resolve_approval(newer["approval_id"], False)
        assert current.result(timeout=1) is False
