"""CLI coverage for the shared explicit Fleet APIs."""

from __future__ import annotations

import json
import ssl
from typing import Any, Self

from fastapi.testclient import TestClient

import trussium_agent_harness.cli as cli_mod
import trussium_agent_harness.server as server_mod
from trussium_agent_harness.server import create_app


def _patch_client(monkeypatch: Any, app: Any) -> None:
    monkeypatch.setattr(cli_mod.httpx, "Client", lambda *_args, **_kwargs: TestClient(app))


def test_fleet_discover_displays_hints_without_connecting(
    monkeypatch: Any, tmp_path: Any, capsys: Any
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    monkeypatch.setattr(
        server_mod,
        "discover_sandbox_nodes",
        lambda **_kwargs: [
            {
                "node_id": "worker-a",
                "hostname": "worker-a.local",
                "endpoint": "https://worker-a-123.local:8080/v1/mcp",
                "capabilities": ["files"],
                "tags": [],
            }
        ],
    )
    app = create_app()
    _patch_client(monkeypatch, app)

    assert cli_mod.main(["fleet", "discover", "--timeout", "0.5"]) == 0
    output = capsys.readouterr().out
    assert "unauthenticated hints" in output
    assert "worker-a.local" in output
    assert app.state is not None
    assert TestClient(app).get("/api/nodes").json() == {"nodes": []}


def test_fleet_pair_prompts_for_code_and_uses_pair_api_without_printing_credentials(
    monkeypatch: Any, tmp_path: Any, capsys: Any
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-pair.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-pair.db"))
    monkeypatch.setattr(
        server_mod,
        "discover_sandbox_nodes",
        lambda **_kwargs: [
            {
                "node_id": "worker-a",
                "hostname": "worker-a.local",
                "endpoint": "https://worker-a-123.local:8443/v1/mcp",
                "capabilities": ["files"],
                "tags": ["macos"],
            }
        ],
    )
    token = "t" * 48
    approval = "a" * 48
    pair_calls: list[dict[str, str]] = []

    class PairResponse:
        status_code = 200

        def json(self) -> dict[str, str]:
            return {"node_id": "worker-a", "mcp_token": token, "approval_secret": approval}

    class NodeInfoResponse:
        status_code = 200

        def json(self) -> dict[str, object]:
            return {"node_id": "worker-a", "hostname": "worker-a.local", "capabilities": ["files"]}

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            assert isinstance(kwargs.get("verify"), ssl.SSLContext)
            assert kwargs["timeout"] in {2.0, 5.0}

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def post(self, url: str, *, json: dict[str, str]) -> PairResponse:
            assert url == "https://worker-a-123.local:8443/v1/pair/claim"
            pair_calls.append(json)
            return PairResponse()

        async def get(self, _url: str, *, headers: dict[str, str]) -> NodeInfoResponse:
            assert headers == {"Authorization": f"Bearer {token}"}
            return NodeInfoResponse()

    monkeypatch.setattr(server_mod.httpx, "AsyncClient", FakeAsyncClient)
    monkeypatch.setattr(cli_mod, "getpass", lambda _prompt: "ABCD-EFGH-JKMN-PQRS")
    app = create_app()
    _patch_client(monkeypatch, app)

    assert cli_mod.main(["fleet", "pair", "worker-a"]) == 0
    output = capsys.readouterr().out
    assert "not selected as a run target" in output
    assert token not in output and approval not in output
    assert pair_calls == [{"node_id": "worker-a", "code": "ABCDEFGHJKMNPQRS"}]
    saved = TestClient(app).get("/api/nodes").json()["nodes"]
    assert len(saved) == 1 and saved[0]["node_id"] == "worker-a"
    assert "mcp_token" not in saved[0] and "approval_secret" not in saved[0]


def test_fleet_list_and_disconnect_use_existing_harness_api(
    monkeypatch: Any, tmp_path: Any, capsys: Any
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-list.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-list.db"))
    app = create_app()
    client = TestClient(app)
    registered = client.post(
        "/api/nodes",
        json={
            "node_id": "worker-a",
            "mcp_url": "http://worker-a.local:8080/v1/mcp",
            "mcp_token": "hidden-token",
            "approval_secret": "a" * 40,
            "confirm_insecure_http": True,
        },
    )
    assert registered.status_code == 200
    _patch_client(monkeypatch, app)

    assert cli_mod.main(["fleet", "list"]) == 0
    output = capsys.readouterr().out
    assert "worker-a" in output
    assert "hidden-token" not in output
    assert cli_mod.main(["fleet", "disconnect", "worker-a"]) == 0
    assert TestClient(app).get("/api/nodes").json() == {"nodes": []}


def test_fleet_test_returns_nonzero_for_an_offline_selected_node(
    monkeypatch: Any, tmp_path: Any, capsys: Any
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-offline.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-offline.db"))
    app = create_app()
    registered = TestClient(app).post(
        "/api/nodes",
        json={
            "node_id": "worker-offline",
            "mcp_url": "https://worker-offline.local:8443/v1/mcp",
            "mcp_token": "hidden-token",
            "approval_secret": "a" * 40,
        },
    )
    assert registered.status_code == 200

    class UnreachableResponse:
        status_code = 401

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, *_args: object, **_kwargs: object) -> UnreachableResponse:
            return UnreachableResponse()

    monkeypatch.setattr(server_mod.httpx, "AsyncClient", FakeAsyncClient)
    _patch_client(monkeypatch, app)
    assert cli_mod.main(["fleet", "test", "worker-offline"]) == 1
    assert "worker-offline: authentication_failed" in capsys.readouterr().out


def test_fleet_update_status_uses_harness_proxy_without_exposing_credentials(
    monkeypatch: Any, tmp_path: Any, capsys: Any
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-update.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-update.db"))
    app = create_app()
    client = TestClient(app)
    registered = client.post("/api/nodes", json={
        "node_id": "worker-update",
        "mcp_url": "https://worker-update.local:8443/v1/mcp",
        "mcp_token": "secret-worker-token-should-not-print",
        "approval_secret": "secret-approval-should-not-print-000000",
    })
    assert registered.status_code == 200

    class UpdateResponse:
        status_code = 200
        headers = {"content-length": "256"}

        async def aiter_bytes(self):
            yield json.dumps({
                "node_id": "worker-update",
                "version": "0.3.0",
                "target": "macos-x86_64",
                "policy": "manual",
                "state": "idle",
                "remote_activation": "unavailable",
                "update": None,
            }).encode()

    class UpdateStream:
        async def __aenter__(self) -> UpdateResponse:
            return UpdateResponse()

        async def __aexit__(self, *_args: object) -> None:
            return None

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            assert kwargs["timeout"] == 5.0
            assert isinstance(kwargs["verify"], ssl.SSLContext)
            assert kwargs["follow_redirects"] is False

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        def stream(self, method: str, url: str, *, headers: dict[str, str]) -> UpdateStream:
            assert method == "GET"
            assert url == "https://worker-update.local:8443/v1/updates/status"
            assert headers["Authorization"] == "Bearer secret-worker-token-should-not-print"
            return UpdateStream()

    monkeypatch.setattr(server_mod.httpx, "AsyncClient", FakeAsyncClient)
    _patch_client(monkeypatch, app)

    assert cli_mod.main(["fleet", "update-status", "worker-update"]) == 0
    output = capsys.readouterr().out
    assert "worker-update · version 0.3.0 · target macos-x86_64 · policy manual · idle" in output
    assert "remote activation unavailable" in output
    assert "secret-worker-token-should-not-print" not in output
    assert "secret-approval-should-not-print" not in output


def test_fleet_commands_url_quote_node_id_and_guard_partial_dicts(
    monkeypatch: Any, capsys: Any
) -> None:
    requested: list[tuple[str, str]] = []

    class FakeResponse:
        def __init__(self, payload: dict[str, object]) -> None:
            self._payload = payload

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, object]:
            return self._payload

    class FakeClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        def __enter__(self) -> Self:
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def get(self, path: str, **_kwargs: Any) -> FakeResponse:
            requested.append(("GET", path))
            if path == "/health/live":
                return FakeResponse({"status": "ok"})
            return FakeResponse({"state": "idle"})

        def post(self, path: str, **_kwargs: Any) -> FakeResponse:
            requested.append(("POST", path))
            return FakeResponse({"version": "1.2.3"})

        def delete(self, path: str, **_kwargs: Any) -> FakeResponse:
            requested.append(("DELETE", path))
            return FakeResponse({})

    monkeypatch.setattr(cli_mod.httpx, "Client", FakeClient)
    node_id = "worker/with spaces#1"
    encoded = "worker%2Fwith%20spaces%231"
    assert cli_mod.main(["fleet", "update-status", node_id]) == 0
    assert cli_mod.main(["fleet", "update", node_id, "--confirm"]) == 0
    assert cli_mod.main(["fleet", "disconnect", node_id]) == 0
    output = capsys.readouterr().out
    assert ("GET", f"/api/nodes/{encoded}/updates/status") in requested
    assert ("POST", f"/api/nodes/{encoded}/updates") in requested
    assert ("DELETE", f"/api/nodes/{encoded}") in requested
    assert "version unknown" in output
    assert "Update queued for worker/with spaces#1: 1.2.3 (queued, id unknown)." in output

