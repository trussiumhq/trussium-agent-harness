from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from trussium_sdk import APIError

import trussium_agent_harness.server as server_mod
from trussium_agent_harness.config import DEFAULT_CLOUD_TRUSSIUM_URL
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessSettings, HarnessStore


def _make_store(
    tmp_path: Path,
    *,
    trussium_url: str = "http://127.0.0.1:9000",
    coding_model: str = "gemini-3.5-flash-lite",
    mcp_sandbox_url: str = "",
) -> HarnessStore:
    store = HarnessStore(tmp_path / "harness.db")
    store.update_settings(
        HarnessSettings(
            trussium_url=trussium_url,
            coding_model=coding_model,
            vision_model=coding_model,
            mcp_sandbox_url=mcp_sandbox_url,
            mcp_sandbox_token="",
        )
    )
    return store


def test_setup_status_reports_mcp_and_fleet_optional(tmp_path: Path) -> None:
    store = _make_store(tmp_path, mcp_sandbox_url="")
    client = TestClient(create_app(store=store))

    res = client.get("/api/setup/status")
    assert res.status_code == 200
    assert res.json() == {
        "model": "gemini-3.5-flash-lite",
        "runtime_url": "http://127.0.0.1:9000",
        "mcp_configured": False,
        "mcp_optional": True,
        "fleet_optional": True,
    }


def test_setup_verify_succeeds_without_mcp_or_fleet(tmp_path: Path, monkeypatch) -> None:
    captured: list[tuple[str, dict[str, Any]]] = []

    class FakeTrussiumClient:
        def __init__(self, base_url: str, **_: Any) -> None:
            self.base_url = base_url

        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            captured.append((self.base_url, payload))
            return {"choices": [{"message": {"role": "assistant", "content": "OK"}}]}

    monkeypatch.setattr(server_mod, "TrussiumClient", FakeTrussiumClient)
    store = _make_store(
        tmp_path,
        trussium_url="http://127.0.0.1:9000/",
        coding_model="qwen3:8b",
        mcp_sandbox_url="",
    )
    client = TestClient(create_app(store=store))

    res = client.post("/api/setup/verify")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["model"] == "qwen3:8b"
    assert body["runtime_url"] == "http://127.0.0.1:9000"
    assert isinstance(body["latency_ms"], int) and body["latency_ms"] >= 0
    assert body["mcp_optional"] is True
    assert body["error"] is None

    assert len(captured) == 1
    assert captured[0][0] == "http://127.0.0.1:9000"
    assert captured[0][1] == {
        "model": "qwen3:8b",
        "messages": [{"role": "user", "content": "Reply with OK"}],
    }


def test_setup_verify_accepts_request_overrides_and_target(tmp_path: Path, monkeypatch) -> None:
    captured: list[tuple[str, dict[str, Any]]] = []

    class FakeTrussiumClient:
        def __init__(self, base_url: str, **_: Any) -> None:
            self.base_url = base_url

        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            captured.append((self.base_url, payload))
            return {"choices": [{"message": {"role": "assistant", "content": "OK"}}]}

    monkeypatch.setattr(server_mod, "TrussiumClient", FakeTrussiumClient)
    store = _make_store(tmp_path)
    client = TestClient(create_app(store=store))

    res = client.post(
        "/api/setup/verify",
        json={"model": "gpt-5.4", "target": "cloud"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["model"] == "gpt-5.4"
    assert body["runtime_url"] == DEFAULT_CLOUD_TRUSSIUM_URL
    assert body["mcp_optional"] is True
    assert body["error"] is None
    assert captured[0][0] == DEFAULT_CLOUD_TRUSSIUM_URL
    assert captured[0][1]["model"] == "gpt-5.4"


def test_setup_verify_returns_actionable_error_when_runtime_unreachable(
    tmp_path: Path, monkeypatch
) -> None:
    class UnreachableClient:
        def __init__(self, base_url: str, **_: Any) -> None:
            self.base_url = base_url

        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            raise RuntimeError("Trussium runtime request failed.")

    monkeypatch.setattr(server_mod, "TrussiumClient", UnreachableClient)
    store = _make_store(tmp_path, trussium_url="http://127.0.0.1:9999", coding_model="llama3.2")
    client = TestClient(create_app(store=store))

    res = client.post("/api/setup/verify")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is False
    assert body["model"] == "llama3.2"
    assert body["runtime_url"] == "http://127.0.0.1:9999"
    assert body["mcp_optional"] is True
    assert isinstance(body["latency_ms"], int) and body["latency_ms"] >= 0
    assert body["error"] is not None
    assert "http://127.0.0.1:9999" in body["error"]
    assert "llama3.2" in body["error"]


def test_setup_verify_returns_actionable_error_for_api_errors(
    tmp_path: Path, monkeypatch
) -> None:
    store = _make_store(tmp_path, coding_model="missing-model")
    client = TestClient(create_app(store=store))

    class NotFoundClient:
        def __init__(self, base_url: str, **_: Any) -> None:
            pass

        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            raise APIError(404, "model_not_found")

    monkeypatch.setattr(server_mod, "TrussiumClient", NotFoundClient)
    res_404 = client.post("/api/setup/verify")
    assert res_404.status_code == 200
    body_404 = res_404.json()
    assert body_404["ok"] is False
    assert "404" in body_404["error"]
    assert "missing-model" in body_404["error"]

    class UnauthorizedClient:
        def __init__(self, base_url: str, **_: Any) -> None:
            pass

        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            raise APIError(401, "unauthorized")

    monkeypatch.setattr(server_mod, "TrussiumClient", UnauthorizedClient)
    res_401 = client.post("/api/setup/verify")
    assert res_401.status_code == 200
    body_401 = res_401.json()
    assert body_401["ok"] is False
    assert "Authentication failed" in body_401["error"]
    assert "401" in body_401["error"]


def test_setup_verify_handles_missing_config_and_error_payload(
    tmp_path: Path, monkeypatch
) -> None:
    store = _make_store(tmp_path, trussium_url="", coding_model="gpt-4.1-mini")
    client = TestClient(create_app(store=store))

    res_no_url = client.post("/api/setup/verify")
    assert res_no_url.status_code == 200
    assert res_no_url.json()["ok"] is False
    assert "Runtime URL is not configured" in res_no_url.json()["error"]

    res_no_model = client.post(
        "/api/setup/verify",
        json={"runtime_url": "http://127.0.0.1:9000", "model": "  "},
    )
    assert res_no_model.status_code == 200
    assert res_no_model.json()["ok"] is False
    assert "Coding model is not configured" in res_no_model.json()["error"]

    class ErrorPayloadClient:
        def __init__(self, base_url: str, **_: Any) -> None:
            pass

        def complete(self, payload: dict[str, Any]) -> dict[str, Any]:
            return {"error": "backend overloaded"}

    monkeypatch.setattr(server_mod, "TrussiumClient", ErrorPayloadClient)
    res_err_payload = client.post(
        "/api/setup/verify",
        json={"runtime_url": "http://127.0.0.1:9000", "model": "gpt-4.1-mini"},
    )
    assert res_err_payload.status_code == 200
    assert res_err_payload.json()["ok"] is False
    assert "backend overloaded" in res_err_payload.json()["error"]
