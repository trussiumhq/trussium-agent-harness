from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from trussium_agent_harness.cloud_runtime import CloudRuntimeBridge, CloudRuntimeError
from trussium_agent_harness.server import create_app


def _make_mock_transport(recorded: list[tuple[str, str, dict[str, Any] | None, dict[str, str]]]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        recorded.append((request.method, request.url.path, body, dict(request.headers)))

        path = request.url.path
        if request.method == "POST" and path == "/v1/runtimes/register":
            return httpx.Response(
                201,
                json={
                    "runtime": {
                        "id": "rt-123",
                        "name": body["name"],
                        "workspace_id": body["workspace_id"],
                        "capabilities": body["capabilities"],
                        "status": "online",
                    },
                    "token": "rtok-secret-1",
                },
            )
        if request.method == "GET" and path == "/v1/runtimes":
            return httpx.Response(
                200,
                json={
                    "runtimes": [
                        {"id": "rt-123", "name": "local-dev", "status": "online"}
                    ]
                },
            )
        if request.method == "POST" and path == "/v1/runtimes/rt-123/heartbeat":
            if not body or body.get("token") != "rtok-secret-1":
                return httpx.Response(401, json={"error": "runtime_token_invalid"})
            return httpx.Response(
                200,
                json={"runtime": {"id": "rt-123", "status": "online"}},
            )
        if request.method == "POST" and path == "/v1/runtimes/rt-123/events":
            return httpx.Response(
                201,
                json={
                    "event": {
                        "id": "evt-1",
                        "runtime_id": "rt-123",
                        "type": body.get("type"),
                        "payload": body.get("payload"),
                    }
                },
            )
        if request.method == "POST" and path == "/v1/runtimes/rt-123/approvals":
            return httpx.Response(
                200,
                json={
                    "routed": True,
                    "runtime_id": "rt-123",
                    "approval_id": body.get("approval_id"),
                    "approved": body.get("approved"),
                },
            )
        if request.method == "DELETE" and path == "/v1/runtimes/rt-123":
            return httpx.Response(
                200,
                json={"runtime": {"id": "rt-123", "status": "revoked"}},
            )
        return httpx.Response(404, json={"error": "not_found"})

    return httpx.MockTransport(handler)


def test_cloud_runtime_bridge_unit_lifecycle() -> None:
    recorded: list[tuple[str, str, dict[str, Any] | None, dict[str, str]]] = []
    transport = _make_mock_transport(recorded)
    bridge = CloudRuntimeBridge(
        "https://cloud.trussium.test/",
        api_token="api-tok-1",
        tenant_id="tenant-1",
        transport=transport,
    )

    async def run_lifecycle() -> None:
        reg = await bridge.register("local-dev", "ws-1", ["exec", "git"])
        assert reg["runtime"]["id"] == "rt-123"
        token = reg["token"]
        assert token == "rtok-secret-1"

        listed = await bridge.list_runtimes()
        assert len(listed["runtimes"]) == 1

        hb = await bridge.heartbeat("rt-123", token)
        assert hb["runtime"]["status"] == "online"

        evt = await bridge.post_event(
            "rt-123",
            token,
            {"type": "tool.started", "payload": {"tool": "bash"}},
        )
        assert evt["event"]["type"] == "tool.started"

        apr = await bridge.route_approval(
            "rt-123",
            {"run_id": "run-1", "approval_id": "apr-1", "approved": True},
        )
        assert apr["routed"] is True

        rev = await bridge.revoke("rt-123")
        assert rev["runtime"]["status"] == "revoked"

        with pytest.raises(CloudRuntimeError) as exc_info:
            await bridge.heartbeat("rt-123", "bad-token")
        assert exc_info.value.status_code == 401
        assert "runtime_token_invalid" in exc_info.value.detail

    asyncio.run(run_lifecycle())

    methods_paths = [(m, p) for m, p, _, _ in recorded]
    assert methods_paths == [
        ("POST", "/v1/runtimes/register"),
        ("GET", "/v1/runtimes"),
        ("POST", "/v1/runtimes/rt-123/heartbeat"),
        ("POST", "/v1/runtimes/rt-123/events"),
        ("POST", "/v1/runtimes/rt-123/approvals"),
        ("DELETE", "/v1/runtimes/rt-123"),
        ("POST", "/v1/runtimes/rt-123/heartbeat"),
    ]
    assert recorded[0][3]["authorization"] == "Bearer api-tok-1"
    assert recorded[0][3]["x-tenant-id"] == "tenant-1"
    assert recorded[3][3]["x-runtime-token"] == "rtok-secret-1"


def test_cloud_runtime_endpoints_require_sign_in(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TRUSSIUM_CLOUD_API_URL", raising=False)
    monkeypatch.setenv("TRUSSIUM_CREDENTIALS_PATH", str(tmp_path / "credentials.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    app = create_app()
    client = TestClient(app)

    assert client.get("/api/cloud/runtimes").status_code == 401
    assert (
        client.post(
            "/api/cloud/runtimes/register",
            json={"name": "local-dev", "workspace_id": "ws-1"},
        ).status_code
        == 401
    )
    assert (
        client.post(
            "/api/cloud/runtimes/rt-123/heartbeat",
            json={"token": "rtok"},
        ).status_code
        == 401
    )
    assert (
        client.post(
            "/api/cloud/runtimes/rt-123/events",
            json={"type": "tool.started", "payload": {}},
        ).status_code
        == 401
    )
    assert (
        client.post(
            "/api/cloud/runtimes/rt-123/approvals",
            json={"approval_id": "apr-1", "approved": True},
        ).status_code
        == 401
    )
    assert client.delete("/api/cloud/runtimes/rt-123").status_code == 401


def test_cloud_runtime_server_proxy_endpoints(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TRUSSIUM_CLOUD_API_URL", "https://cloud.trussium.test")
    monkeypatch.setenv("TRUSSIUM_CREDENTIALS_PATH", str(tmp_path / "credentials.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    recorded: list[tuple[str, str, dict[str, Any] | None, dict[str, str]]] = []
    transport = _make_mock_transport(recorded)

    real_async_client = httpx.AsyncClient

    def mock_async_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", mock_async_client)

    app = create_app()
    client = TestClient(app)
    client.post("/api/auth/login", json={"token": "firebase-user-token", "email": "user@example.test"})

    reg_res = client.post(
        "/api/cloud/runtimes/register",
        json={
            "name": "local-dev",
            "workspace_id": "ws-1",
            "capabilities": ["exec", "git"],
        },
    )
    assert reg_res.status_code == 200
    reg_data = reg_res.json()
    assert reg_data["runtime"]["id"] == "rt-123"
    token = reg_data["token"]

    list_res = client.get("/api/cloud/runtimes")
    assert list_res.status_code == 200
    assert list_res.json()["runtimes"][0]["id"] == "rt-123"

    hb_res = client.post(
        "/api/cloud/runtimes/rt-123/heartbeat",
        json={"token": token},
    )
    assert hb_res.status_code == 200
    assert hb_res.json()["runtime"]["status"] == "online"

    evt_res = client.post(
        "/api/cloud/runtimes/rt-123/events",
        json={
            "token": token,
            "type": "tool.started",
            "payload": {"tool": "bash"},
        },
    )
    assert evt_res.status_code == 200
    assert evt_res.json()["event"]["type"] == "tool.started"

    apr_res = client.post(
        "/api/cloud/runtimes/rt-123/approvals",
        json={
            "run_id": "run-1",
            "approval_id": "apr-1",
            "approved": True,
            "reason": "user confirmed",
        },
    )
    assert apr_res.status_code == 200
    assert apr_res.json()["routed"] is True

    del_res = client.delete("/api/cloud/runtimes/rt-123")
    assert del_res.status_code == 200
    assert del_res.json()["runtime"]["status"] == "revoked"

    bad_hb = client.post(
        "/api/cloud/runtimes/rt-123/heartbeat",
        json={"token": "wrong-token"},
    )
    assert bad_hb.status_code == 401
