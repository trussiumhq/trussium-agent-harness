from __future__ import annotations

import json
import ssl
from types import SimpleNamespace
from typing import Any, Self

import pytest
from fastapi.testclient import TestClient

from trussium_agent_harness import fleet_discovery, server
from trussium_agent_harness.server import create_app


def _service_info(
    *,
    node_id: bytes = b"node-a",
    server_name: bytes = b"studio-mac.local.",
    scheme: bytes = b"http",
    capabilities: bytes = b"browser,files,unknown",
    port: int = 8080,
    addresses: list[str] | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        properties={
            b"version": b"1",
            b"node_id": node_id,
            b"hostname": b"studio-mac.local",
            b"scheme": scheme,
            b"capabilities": capabilities,
        },
        server=server_name,
        port=port,
        parsed_addresses=lambda: addresses or ["192.168.1.42", "127.0.0.1", "fe80::1%en0"],
    )


def test_parse_sandbox_service_returns_untrusted_normalized_hint() -> None:
    record = fleet_discovery.parse_sandbox_service(
        _service_info(), "node-a._trussium-mcp._tcp.local."
    )
    assert record == {
        "node_id": "node-a",
        "hostname": "studio-mac.local",
        "endpoint_hostname": "studio-mac.local",
        "port": 8080,
        "scheme": "http",
        "endpoint": "http://studio-mac.local:8080/v1/mcp",
        "addresses": ["192.168.1.42"],
        "capabilities": ["browser", "files"],
        "service_name": "node-a._trussium-mcp._tcp.local.",
        "status": "discovered",
        "authenticated": False,
    }


@pytest.mark.parametrize(
    "info",
    [
        None,
        _service_info(node_id=b""),
        _service_info(server_name=b"public.example."),
        _service_info(scheme=b"ftp"),
        _service_info(port=0),
        _service_info(node_id=b"node-a\nattacker"),
    ],
)
def test_parse_sandbox_service_rejects_malformed_or_non_local_records(
    info: Any,
) -> None:
    assert fleet_discovery.parse_sandbox_service(info) is None


def test_friendly_hostname_is_separate_from_unique_mdns_endpoint() -> None:
    info = _service_info(
        server_name=b"studio-mac-a1b2c3d4e5.local.",
    )
    record = fleet_discovery.parse_sandbox_service(info)
    assert record is not None
    assert record["hostname"] == "studio-mac.local"
    assert record["endpoint_hostname"] == "studio-mac-a1b2c3d4e5.local"
    assert record["endpoint"] == "http://studio-mac-a1b2c3d4e5.local:8080/v1/mcp"


def test_discovery_keeps_nodes_with_duplicate_friendly_hostnames() -> None:
    service_names = [
        "node-a._trussium-mcp._tcp.local.",
        "node-b._trussium-mcp._tcp.local.",
    ]
    service_infos = {
        service_names[0]: _service_info(
            node_id=b"node-a", server_name=b"studio-mac-a1b2c3d4e5.local."
        ),
        service_names[1]: _service_info(
            node_id=b"node-b", server_name=b"studio-mac-b2c3d4e5f6.local."
        ),
    }

    class FakeZeroconf:
        def get_service_info(self, _service_type: str, name: str, timeout: int) -> Any:
            assert timeout <= 700
            return service_infos[name]

        def close(self) -> None:
            return None

    class FakeBrowser:
        def __init__(self, _zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            assert service_type == fleet_discovery.SERVICE_TYPE
            for name in service_names:
                listener.add_service(_zc, service_type, name)

        def cancel(self) -> None:
            return None

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )

    assert [node["node_id"] for node in nodes] == ["node-a", "node-b"]
    assert [node["hostname"] for node in nodes] == [
        "studio-mac.local",
        "studio-mac.local",
    ]
    assert [node["endpoint_hostname"] for node in nodes] == [
        "studio-mac-a1b2c3d4e5.local",
        "studio-mac-b2c3d4e5f6.local",
    ]
    assert all(node["authenticated"] is False for node in nodes)


def test_discovery_drops_conflicting_records_with_duplicate_stable_node_id() -> None:
    service_names = [
        "node-a-one._trussium-mcp._tcp.local.",
        "node-a-two._trussium-mcp._tcp.local.",
        "node-b._trussium-mcp._tcp.local.",
    ]
    service_infos = {
        service_names[0]: _service_info(
            node_id=b"node-a", server_name=b"node-a-one.local.",
            addresses=["192.168.1.41"],
        ),
        service_names[1]: _service_info(
            node_id=b"node-a", server_name=b"node-a-two.local.",
            addresses=["192.168.1.42"],
        ),
        service_names[2]: _service_info(
            node_id=b"node-b", server_name=b"node-b.local.",
            addresses=["192.168.1.43"],
        ),
    }

    class FakeZeroconf:
        def get_service_info(self, _service_type: str, name: str, timeout: int) -> Any:
            return service_infos[name]

        def close(self) -> None:
            return None

    class FakeBrowser:
        def __init__(self, zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            for name in service_names:
                listener.add_service(zc, service_type, name)

        def cancel(self) -> None:
            return None

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )

    assert [node["node_id"] for node in nodes] == ["node-b"]
    assert nodes[0]["endpoint_hostname"] == "node-b.local"


def test_discovery_deduplicates_identical_advertisements() -> None:
    service_names = [
        "node-a-one._trussium-mcp._tcp.local.",
        "node-a-alias._trussium-mcp._tcp.local.",
    ]
    service_info = _service_info(
        node_id=b"node-a", server_name=b"node-a.local.",
        addresses=["192.168.1.41", "192.168.1.41"],
    )

    class FakeZeroconf:
        def get_service_info(self, _service_type: str, _name: str, timeout: int) -> Any:
            return service_info

        def close(self) -> None:
            return None

    class FakeBrowser:
        def __init__(self, zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            for name in service_names:
                listener.add_service(zc, service_type, name)

        def cancel(self) -> None:
            return None

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )
    assert len(nodes) == 1
    assert nodes[0]["node_id"] == "node-a"


def test_discovery_drops_stable_id_with_conflicting_resolved_addresses() -> None:
    service_names = ["one._trussium-mcp._tcp.local.", "two._trussium-mcp._tcp.local."]
    service_infos = {
        service_names[0]: _service_info(
            node_id=b"node-a", server_name=b"node-a.local.", addresses=["192.168.1.41"]
        ),
        service_names[1]: _service_info(
            node_id=b"node-a", server_name=b"node-a.local.", addresses=["192.168.1.42"]
        ),
    }

    class FakeZeroconf:
        def get_service_info(self, _service_type: str, name: str, timeout: int) -> Any:
            return service_infos[name]

        def close(self) -> None:
            return None

    class FakeBrowser:
        def __init__(self, zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            for name in service_names:
                listener.add_service(zc, service_type, name)

        def cancel(self) -> None:
            return None

    assert fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    ) == []


def test_discovery_listener_removes_records_and_closes_browser() -> None:
    info = _service_info()

    class FakeZeroconf:
        def __init__(self, **_kwargs: Any) -> None:
            self.closed = False

        def get_service_info(self, _service_type: str, _name: str, timeout: int) -> Any:
            assert timeout <= 700
            return info

        def close(self) -> None:
            self.closed = True

    class FakeBrowser:
        listener: Any
        canceled = False

        def __init__(self, _zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            assert service_type == fleet_discovery.SERVICE_TYPE
            self.listener = listener
            listener.add_service(_zc, service_type, "node-a._trussium-mcp._tcp.local.")
            listener.remove_service(
                _zc, service_type, "node-a._trussium-mcp._tcp.local."
            )

        def cancel(self) -> None:
            self.canceled = True

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )
    assert nodes == []


def test_discovery_listener_refreshes_changed_addresses_for_existing_service() -> None:
    current_info = _service_info(addresses=["192.168.1.42"])

    class FakeZeroconf:
        def get_service_info(self, _service_type: str, _name: str, timeout: int) -> Any:
            assert timeout <= 700
            return current_info

        def close(self) -> None:
            return None

    class FakeBrowser:
        def __init__(self, _zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            assert service_type == fleet_discovery.SERVICE_TYPE
            listener.add_service(_zc, service_type, "node-a._trussium-mcp._tcp.local.")
            nonlocal current_info
            current_info = _service_info(addresses=["192.168.1.43"])
            listener.update_service(_zc, service_type, "node-a._trussium-mcp._tcp.local.")

        def cancel(self) -> None:
            return None

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )
    assert len(nodes) == 1
    assert nodes[0]["addresses"] == ["192.168.1.43"]
    assert nodes[0]["endpoint_hostname"] == "studio-mac.local"


def test_discovery_listener_replaces_record_when_friendly_hostname_changes() -> None:
    service_name = "node-a._trussium-mcp._tcp.local."
    current_info = _service_info(
        server_name=b"node-a-unique.local.", addresses=["192.168.1.42"]
    )

    class FakeZeroconf:
        def get_service_info(self, _service_type: str, _name: str, timeout: int) -> Any:
            assert timeout <= 700
            return current_info

        def close(self) -> None:
            return None

    class FakeBrowser:
        def __init__(self, _zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            assert service_type == fleet_discovery.SERVICE_TYPE
            listener.add_service(_zc, service_type, service_name)
            nonlocal current_info
            current_info = _service_info(
                server_name=b"node-a-unique.local.", addresses=["192.168.1.43"]
            )
            current_info.properties[b"hostname"] = b"renamed-node.local"
            listener.update_service(_zc, service_type, service_name)

        def cancel(self) -> None:
            return None

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )

    assert len(nodes) == 1
    assert nodes[0]["node_id"] == "node-a"
    assert nodes[0]["hostname"] == "renamed-node.local"
    assert nodes[0]["endpoint_hostname"] == "node-a-unique.local"
    assert nodes[0]["addresses"] == ["192.168.1.43"]


def test_discovery_timeout_and_interface_are_bounded() -> None:
    with pytest.raises(ValueError, match="between 0.25 and 5 seconds"):
        fleet_discovery.discover_sandbox_nodes(timeout_seconds=5.1)
    with pytest.raises(ValueError, match="private LAN IP"):
        fleet_discovery.discover_sandbox_nodes(
            timeout_seconds=0.25, interface="8.8.8.8"
        )


def test_discovery_api_returns_hints_without_connecting_or_registering(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    record = fleet_discovery.parse_sandbox_service(_service_info())
    assert record is not None
    monkeypatch.setattr(server, "discover_sandbox_nodes", lambda **_kwargs: [record])
    client = TestClient(create_app())

    response = client.get(
        "/api/nodes/discovered?timeout_seconds=0.25&interface=192.168.1.10"
    )
    assert response.status_code == 200
    assert response.json()["authenticated"] is False
    assert response.json()["nodes"] == [record]
    assert client.get("/api/nodes").json() == {"nodes": []}
    assert client.get("/api/nodes/discovered?timeout_seconds=9").status_code == 400


@pytest.mark.parametrize(
    ("claim", "status"),
    [
        ({"node_id": "other-node", "mcp_token": "t" * 40, "approval_secret": "a" * 40}, 401),
        ({"node_id": "node-a", "mcp_token": "short", "approval_secret": "a" * 40}, 502),
    ],
)
def test_pairing_rejects_mismatched_identity_or_invalid_credentials_without_saving(
    monkeypatch: Any, tmp_path, claim: dict[str, str], status: int
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / f"fleet-pair-reject-{status}.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / f"harness-pair-reject-{status}.db"))

    class FakeResponse:
        status_code = 200

        def json(self) -> dict[str, str]:
            return claim

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def post(self, _url: str, *, json: dict[str, Any]) -> FakeResponse:
            return FakeResponse()

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    client = TestClient(create_app())
    response = client.post("/api/nodes/discovered/pair", json={
        "node_id": "node-a",
        "hostname": "studio-mac.local",
        "mcp_url": "https://studio-mac-endpoint.local:8443/v1/mcp",
        "code": "ABCD-EFGH-JKMN-PQRS",
    })

    assert response.status_code == status
    assert "t" * 40 not in response.text
    assert "a" * 40 not in response.text
    assert client.get("/api/nodes").json() == {"nodes": []}


def test_pairing_expired_code_returns_sanitized_error_and_saves_nothing(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-pair-expired.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-pair-expired.db"))

    class FakeResponse:
        status_code = 401
        text = "expired code; private-token-should-not-leak"

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            assert kwargs["timeout"] == 5.0
            assert isinstance(kwargs["verify"], ssl.SSLContext)

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def post(self, _url: str, *, json: dict[str, Any]) -> FakeResponse:
            return FakeResponse()

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    client = TestClient(create_app())
    response = client.post("/api/nodes/discovered/pair", json={
        "node_id": "node-a",
        "hostname": "studio-mac.local",
        "mcp_url": "https://studio-mac-endpoint.local:8443/v1/mcp",
        "code": "ABCD-EFGH-JKMN-PQRS",
    })

    assert response.status_code == 401
    assert "expired" in response.text
    assert "private-token-should-not-leak" not in response.text
    assert client.get("/api/nodes").json() == {"nodes": []}


def test_discovery_api_reports_unavailable_multicast_without_registering(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    def unavailable(**_kwargs: Any) -> list[dict[str, Any]]:
        raise OSError("multicast socket unavailable")

    monkeypatch.setattr(server, "discover_sandbox_nodes", unavailable)
    client = TestClient(create_app())

    response = client.get("/api/nodes/discovered?timeout_seconds=0.25")

    assert response.status_code == 503
    assert response.json()["detail"] == "Local network discovery is unavailable"
    assert client.get("/api/nodes").json() == {"nodes": []}


def test_worker_update_status_requires_verified_https_and_redacts_upstream_data(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-update-status.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-update-status.db"))

    client = TestClient(create_app())
    registered = client.post("/api/nodes", json={
        "node_id": "worker-a",
        "mcp_url": "https://worker-a-123456.local:8443/v1/mcp",
        "mcp_token": "n" * 40,
        "approval_secret": "s" * 40,
    })
    assert registered.status_code == 200

    expected_status = {
        "node_id": "worker-a",
        "version": "0.3.0",
        "target": "macos-x86_64",
        "policy": "manual",
        "state": "idle",
        "remote_activation": "unavailable",
        "update": {
            "id": "transaction-1",
            "version": "0.3.1",
            "state": "staged",
            "progress": 100,
            "error": "must-not-leak-secret-value",
            "artifact_path": "/private/path",
        },
        "secret": "must-not-leak-secret-value",
    }

    class FakeResponse:
        status_code = 200
        headers = {"content-length": "512"}

        async def aiter_bytes(self):
            yield json.dumps(expected_status).encode()

    class FakeStream:
        async def __aenter__(self) -> FakeResponse:
            return FakeResponse()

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

        def stream(self, method: str, url: str, *, headers: dict[str, str]) -> FakeStream:
            assert method == "GET"
            assert url == "https://worker-a-123456.local:8443/v1/updates/status"
            assert headers == {"Authorization": f"Bearer {'n' * 40}"}
            return FakeStream()

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    response = client.get("/api/nodes/worker-a/updates/status")
    assert response.status_code == 200
    assert response.json() == {
        "node_id": "worker-a",
        "version": "0.3.0",
        "target": "macos-x86_64",
        "policy": "manual",
        "state": "idle",
        "update": {
            "id": "transaction-1",
            "version": "0.3.1",
            "state": "staged",
            "progress": 100,
        },
        "remote_activation": "unavailable",
    }
    assert "must-not-leak-secret-value" not in response.text
    assert "/private/path" not in response.text


def test_worker_update_status_refuses_http_even_if_worker_is_manually_registered(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-http-update.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-http-update.db"))
    client = TestClient(create_app())
    registered = client.post("/api/nodes", json={
        "node_id": "worker-http",
        "mcp_url": "http://worker-http.local:8080/v1/mcp",
        "mcp_token": "n" * 40,
        "confirm_insecure_http": True,
    })
    assert registered.status_code == 200

    response = client.get("/api/nodes/worker-http/updates/status")

    assert response.status_code == 400
    assert "verified HTTPS" in response.json()["detail"]


def test_worker_update_relay_requires_confirmation_and_uses_allowlisted_release(
    monkeypatch: Any, tmp_path: Any
) -> None:
    import hashlib

    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-update-relay.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-update-relay.db"))
    client = TestClient(create_app())
    registered = client.post("/api/nodes", json={
        "node_id": "worker-relay",
        "mcp_url": "https://worker-relay.local:8443/v1/mcp",
        "mcp_token": "r" * 40,
        "approval_secret": "s" * 40,
    })
    assert registered.status_code == 200
    rejected = client.post("/api/nodes/worker-relay/updates", json={"confirm": False})
    assert rejected.status_code == 400

    artifact = b"signed worker image bytes"
    manifest = json.dumps({
        "schema": 1,
        "version": "0.3.1",
        "target": "linux-x86_64",
        "artifact_name": "update-artifact-linux-x86_64",
        "sha256": hashlib.sha256(artifact).hexdigest(),
        "size": len(artifact),
    }, separators=(",", ":"))
    envelope = json.dumps({"manifest": manifest, "signature": "opaque-signature"}, separators=(",", ":")).encode()
    assets = [
        {"name": "update-manifest-linux-x86_64.json", "browser_download_url": "https://github.com/trussiumhq/trussium-mcp-sandbox/releases/download/v0.3.1/update-manifest-linux-x86_64.json"},
        {"name": "update-artifact-linux-x86_64", "browser_download_url": "https://github.com/trussiumhq/trussium-mcp-sandbox/releases/download/v0.3.1/update-artifact-linux-x86_64"},
    ]
    calls: list[tuple[str, str, dict[str, str]]] = []
    relay_payloads: list[tuple[str, str, dict[str, str], bytes]] = []

    class FakeResponse:
        def __init__(self, status_code: int, body: bytes = b"", obj: Any = None):
            self.status_code = status_code
            self.headers = {"content-length": str(len(body))}
            self.body = body
            self.obj = obj

        def json(self) -> Any:
            return self.obj

        async def aiter_bytes(self):
            yield self.body

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any):
            assert kwargs["timeout"] == 30.0
            assert isinstance(kwargs["verify"], ssl.SSLContext)
            assert kwargs["follow_redirects"] is False

        async def __aenter__(self): return self
        async def __aexit__(self, *_args: Any): return None

        async def get(self, url: str, *, headers: dict[str, str] | None = None, follow_redirects: bool = False):
            assert follow_redirects is False
            calls.append(("GET", url, headers or {}))
            if url.endswith("/v1/updates/status"):
                return FakeResponse(200, obj={"node_id": "worker-relay", "version": "0.3.0", "target": "linux-x86_64", "state": "idle", "remote_activation": "available"})
            if url == "https://api.github.com/repos/trussiumhq/trussium-mcp-sandbox/releases/latest":
                return FakeResponse(200, obj={"tag_name": "v0.3.1", "assets": assets})
            if url.endswith("/manifest.json"):
                return FakeResponse(200, envelope)
            if url.endswith("/worker.bin"):
                return FakeResponse(200, artifact)
            raise AssertionError(f"Unexpected asset URL {url}")

        def stream(self, method: str, url: str, *, follow_redirects: bool = False, headers: dict[str, str] | None = None, content: Any = None):
            assert follow_redirects is False
            class Stream:
                async def __aenter__(self):
                    if method == "GET" and url.endswith("/v1/updates/status"):
                        self.response = FakeResponse(200, json.dumps({"node_id": "worker-relay", "version": "0.3.0", "target": "linux-x86_64", "state": "idle", "remote_activation": "available"}).encode())
                    elif method == "GET" and url == "https://api.github.com/repos/trussiumhq/trussium-mcp-sandbox/releases/latest":
                        self.response = FakeResponse(200, json.dumps({"tag_name": "v0.3.1", "assets": assets}).encode())
                    elif method == "GET" and url.endswith("/update-manifest-linux-x86_64.json"):
                        self.response = FakeResponse(200, envelope)
                    elif method == "GET" and url.endswith("/update-artifact-linux-x86_64"):
                        self.response = FakeResponse(200, artifact)
                    elif method in {"POST", "PUT"}:
                        calls.append((method, url, headers or {}))
                        body = b""
                        if method == "PUT":
                            chunks = []
                            async for chunk in content:
                                chunks.append(chunk)
                            body = b"".join(chunks)
                            assert body == artifact
                        else:
                            body = content
                        relay_payloads.append((method, url, headers or {}, body))
                        assert headers and headers.get("X-Trussium-Update-Approval")
                        self.response = FakeResponse(202, b"{}")
                    else:
                        raise AssertionError(f"Unexpected stream request {method} {url}")
                    return self.response
                async def __aexit__(self, *_args: Any): return None
            return Stream()

        async def post(self, url: str, *, content: bytes, headers: dict[str, str]):
            calls.append(("POST", url, headers))
            assert headers["X-Trussium-Update-Approval"]
            return FakeResponse(202)

        async def put(self, url: str, *, content: Any, headers: dict[str, str]):
            calls.append(("PUT", url, headers))
            assert b"".join(content) == artifact
            assert headers["X-Trussium-Update-Approval"]
            return FakeResponse(202)

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    response = client.post("/api/nodes/worker-relay/updates", json={"confirm": True})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["node_id"] == "worker-relay"
    assert body["version"] == "0.3.1"
    assert body["state"] == "queued"
    assert [method for method, _, _ in calls].count("PUT") == 1
    assert [method for method, _, _ in calls].count("POST") == 2
    assert [method for method, _, _, _ in relay_payloads] == ["POST", "PUT", "POST"]
    update_id = body["update_id"]
    for method, url, headers, request_body in relay_payloads:
        action = "create" if url.endswith("/v1/updates") else "artifact" if method == "PUT" else "activate"
        expected = hashlib.sha256(request_body).hexdigest()
        message = f"trussium-update-v1\nworker-relay\n{update_id}\n{action}\n{expected}".encode()
        import hmac
        expected_mac = hmac.new(b"s" * 40, message, hashlib.sha256).hexdigest()
        assert headers["X-Trussium-Update-Approval"] == expected_mac


def test_worker_update_status_caps_remote_response_size(monkeypatch: Any, tmp_path) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-large-update.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-large-update.db"))
    client = TestClient(create_app())
    registered = client.post("/api/nodes", json={
        "node_id": "worker-large",
        "mcp_url": "https://worker-large.local:8443/v1/mcp",
        "mcp_token": "n" * 40,
    })
    assert registered.status_code == 200

    class LargeResponse:
        status_code = 200
        headers = {"content-length": str(32 * 1024 + 1)}

        async def aiter_bytes(self):
            pytest.fail("An oversized response must be rejected before body iteration")
            yield b""

    class LargeStream:
        async def __aenter__(self) -> LargeResponse:
            return LargeResponse()

        async def __aexit__(self, *_args: object) -> None:
            return None

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            assert kwargs["follow_redirects"] is False

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        def stream(self, *_args: object, **_kwargs: object) -> LargeStream:
            return LargeStream()

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    response = client.get("/api/nodes/worker-large/updates/status")

    assert response.status_code == 502
    assert "response size limit" in response.json()["detail"]


def test_discovered_connect_authenticates_identity_before_persisting_credentials(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    authenticated_node_id = "node-a"
    authenticated_hostname = "studio-mac.local"

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, _url: str, **_kwargs: Any) -> Any:
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "node_id": authenticated_node_id,
                    "hostname": authenticated_hostname,
                    "capabilities": ["browser", "files"],
                    "allowed_tools": ["browser_navigate"],
                },
            )

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    client = TestClient(create_app())
    body = {
        "node_id": "node-a",
        "hostname": "studio-mac.local",
        "mcp_url": "http://studio-mac-a1b2c3d4e5.local:8080/v1/mcp",
        "mcp_token": "private-node-token",
        "approval_secret": "a" * 40,
        "allow_insecure_http": True,
        "confirm_insecure_http": True,
    }
    unacknowledged = client.post(
        "/api/nodes/discovered/connect",
        json={**body, "allow_insecure_http": False, "confirm_insecure_http": False},
    )
    assert unacknowledged.status_code == 400
    assert "credential exposure" in unacknowledged.json()["detail"]
    assert client.get("/api/nodes").json() == {"nodes": []}

    connected = client.post("/api/nodes/discovered/connect", json=body)
    assert connected.status_code == 200, connected.text
    assert connected.json()["node"]["online"] is True
    assert "private-node-token" not in connected.text
    assert "a" * 40 not in connected.text
    assert client.get("/api/nodes").json()["nodes"][0]["node_id"] == "node-a"

    authenticated_node_id = "spoofed-id"
    rejected = client.post(
        "/api/nodes/discovered/connect",
        json={
            **body,
            "node_id": "node-b",
            "hostname": "other.local",
            "mcp_url": "http://other.local:8080/v1/mcp",
        },
    )
    assert rejected.status_code == 401
    assert "not saved" in rejected.json()["detail"]
    assert [node["node_id"] for node in client.get("/api/nodes").json()["nodes"]] == [
        "node-a"
    ]

    # Explicit reauthentication of the same stable ID and authenticated
    # hostname remains supported so users can rotate saved credentials.
    authenticated_node_id = "node-a"
    reconnected = client.post(
        "/api/nodes/discovered/connect",
        json={
            **body,
            "mcp_token": "rotated-private-node-token",
            "approval_secret": "b" * 40,
        },
    )
    assert reconnected.status_code == 200, reconnected.text
    assert reconnected.json()["node"]["online"] is True
    assert "rotated-private-node-token" not in reconnected.text
    assert len(client.get("/api/nodes").json()["nodes"]) == 1

    # A separate authenticated endpoint must not replace a saved identity by
    # reusing its stable node ID with a different advertised hostname.
    authenticated_hostname = "other.local"
    collision = client.post(
        "/api/nodes/discovered/connect",
        json={
            **body,
            "hostname": "other.local",
            "mcp_url": "http://other-a1b2c3d4e5.local:8080/v1/mcp",
            "mcp_token": "other-private-token",
            "approval_secret": "c" * 40,
        },
    )
    assert collision.status_code == 409
    assert "saved node and credentials were not changed" in collision.json()["detail"]
    saved = (tmp_path / "fleet.json").read_text(encoding="utf-8")
    assert "studio-mac.local" in saved
    assert "rotated-private-node-token" in saved
    assert "other-private-token" not in saved

    invalid_endpoint = client.post(
        "/api/nodes/discovered/connect",
        json={**body, "mcp_url": "http://example.com/v1/mcp"},
    )
    assert invalid_endpoint.status_code == 400


def test_pairing_requires_valid_code_https_and_saves_only_verified_credentials(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-pair.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-pair.db"))
    token = "t" * 48
    approval = "a" * 48
    calls: list[tuple[str, Any, Any]] = []
    client_options: list[dict[str, Any]] = []

    class FakeResponse:
        status_code = 200

        def json(self) -> dict[str, Any]:
            return {"node_id": "node-a", "mcp_token": token, "approval_secret": approval}

    class FakeNodeInfoResponse:
        status_code = 200

        def json(self) -> dict[str, Any]:
            return {
                "node_id": "node-a",
                "hostname": "studio-mac.local",
                "capabilities": ["files"],
                "allowed_tools": ["read_file"],
            }

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            client_options.append(kwargs)

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def post(self, url: str, *, json: dict[str, Any]) -> FakeResponse:
            calls.append((url, json, None))
            return FakeResponse()

        async def get(self, url: str, *, headers: dict[str, str]) -> FakeNodeInfoResponse:
            calls.append((url, None, headers))
            return FakeNodeInfoResponse()

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    client = TestClient(create_app())
    body = {
        "node_id": "node-a",
        "hostname": "studio-mac.local",
        "mcp_url": "https://studio-mac-endpoint.local:8443/v1/mcp",
        "code": "abcd-efgh-jkmn-pqrs",
        "tags": ["macos"],
    }

    paired = client.post("/api/nodes/discovered/pair", json=body)
    assert paired.status_code == 200, paired.text
    assert paired.json()["node"]["node_id"] == "node-a"
    assert paired.json()["node"]["online"] is True
    assert token not in paired.text
    assert approval not in paired.text
    assert client_options[0]["timeout"] == 5.0
    assert isinstance(client_options[0]["verify"], ssl.SSLContext)
    assert calls[0] == (
        "https://studio-mac-endpoint.local:8443/v1/pair/claim",
        {"node_id": "node-a", "code": "ABCDEFGHJKMNPQRS"},
        None,
    )
    assert calls[1][2] == {"Authorization": f"Bearer {token}"}
    saved = client.get("/api/nodes").json()["nodes"][0]
    assert saved["node_id"] == "node-a"
    assert "mcp_token" not in saved and "approval_secret" not in saved


@pytest.mark.parametrize(
    ("url", "code"),
    [
        ("http://studio-mac-endpoint.local:8080/v1/mcp", "ABCD-EFGH-JKMN-PQRS"),
        ("https://public.example/v1/mcp", "ABCD-EFGH-JKMN-PQRS"),
        ("https://studio-mac-endpoint.local:8443/v1/mcp", "ABCD-EFGH-IJKL-PQRS"),
        ("https://studio-mac-endpoint.local:8443/v1/mcp?token=bad", "ABCD-EFGH-JKMN-PQRS"),
    ],
)
def test_pairing_rejects_plaintext_untrusted_or_malformed_inputs_before_network(
    monkeypatch: Any, tmp_path, url: str, code: str
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet-pair-invalid.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness-pair-invalid.db"))
    called = False

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            nonlocal called
            called = True

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    client = TestClient(create_app())
    response = client.post("/api/nodes/discovered/pair", json={
        "node_id": "node-a",
        "hostname": "studio-mac.local",
        "mcp_url": url,
        "code": code,
    })
    assert response.status_code == 400
    assert called is False
    assert client.get("/api/nodes").json() == {"nodes": []}
