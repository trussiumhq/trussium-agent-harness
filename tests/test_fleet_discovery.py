from __future__ import annotations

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
        parsed_addresses=lambda: ["192.168.1.42", "127.0.0.1", "fe80::1%en0"],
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


def test_discovery_listener_preserves_duplicate_names_and_refreshes_addresses() -> None:
    address_a = ["192.168.1.42"]
    info_a = _service_info(node_id=b"node-a", server_name=b"studio-mac-a1b2.local.")
    info_a.parsed_addresses = lambda: list(address_a)
    info_b = _service_info(node_id=b"node-b", server_name=b"studio-mac-b2c3.local.")
    info_b.parsed_addresses = lambda: ["192.168.1.43"]
    records = {
        "Trussium-a._trussium-mcp._tcp.local.": info_a,
        "Trussium-b._trussium-mcp._tcp.local.": info_b,
    }

    class FakeZeroconf:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        def get_service_info(self, _service_type: str, name: str, timeout: int) -> Any:
            assert timeout <= 700
            return records[name]

        def close(self) -> None:
            pass

    class FakeBrowser:
        def __init__(self, zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            listener.add_service(
                zc, service_type, "Trussium-a._trussium-mcp._tcp.local."
            )
            listener.add_service(
                zc, service_type, "Trussium-b._trussium-mcp._tcp.local."
            )
            address_a[:] = ["192.168.1.44"]
            listener.update_service(
                zc, service_type, "Trussium-a._trussium-mcp._tcp.local."
            )

        def cancel(self) -> None:
            pass

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )

    assert [node["node_id"] for node in nodes] == ["node-a", "node-b"]
    assert {node["hostname"] for node in nodes} == {"studio-mac.local"}
    assert nodes[0]["addresses"] == ["192.168.1.44"]
    assert nodes[0]["endpoint_hostname"] == "studio-mac-a1b2.local"


def test_hostname_change_replaces_discovery_row_for_same_node_id() -> None:
    info = _service_info(node_id=b"stable-node", server_name=b"old-name.local.")

    class FakeZeroconf:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        def get_service_info(self, _service_type: str, _name: str, timeout: int) -> Any:
            assert timeout <= 700
            return info

        def close(self) -> None:
            pass

    class FakeBrowser:
        def __init__(self, zc: FakeZeroconf, service_type: str, listener: Any) -> None:
            service_name = "Trussium-stable._trussium-mcp._tcp.local."
            listener.add_service(zc, service_type, service_name)
            info.properties[b"hostname"] = b"new-name.local"
            info.server = b"new-name-1234.local."
            listener.update_service(zc, service_type, service_name)

        def cancel(self) -> None:
            pass

    nodes = fleet_discovery.discover_sandbox_nodes(
        timeout_seconds=0.25,
        zeroconf_factory=FakeZeroconf,
        browser_factory=FakeBrowser,
    )

    assert len(nodes) == 1
    assert nodes[0]["node_id"] == "stable-node"
    assert nodes[0]["hostname"] == "new-name.local"
    assert nodes[0]["endpoint_hostname"] == "new-name-1234.local"


def test_discovery_api_reports_unavailable_multicast_as_service_unavailable(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    def unavailable(**_kwargs: Any) -> list[dict[str, Any]]:
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(server, "discover_sandbox_nodes", unavailable)
    with TestClient(create_app()) as client:
        response = client.get("/api/nodes/discovered?timeout_seconds=0.25")

    assert response.status_code == 503
    assert response.json() == {
        "detail": "Local network discovery is unavailable: Operation not permitted"
    }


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


def test_discovered_connect_authenticates_identity_before_persisting_credentials(
    monkeypatch: Any, tmp_path
) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    authenticated_node_id = "node-a"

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
                    "hostname": "studio-mac.local"
                    if authenticated_node_id == "node-a"
                    else "other.local",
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

    authenticated_node_id = "node-a"
    hostname_spoof = client.post(
        "/api/nodes/discovered/connect",
        json={
            **body,
            "hostname": "spoofed-host.local",
            "mcp_url": "http://spoofed-host-service.local:8080/v1/mcp",
        },
    )
    assert hostname_spoof.status_code == 401
    assert "identity verification failed" in hostname_spoof.json()["detail"]
    assert [node["node_id"] for node in client.get("/api/nodes").json()["nodes"]] == [
        "node-a"
    ]

    invalid_endpoint = client.post(
        "/api/nodes/discovered/connect",
        json={**body, "mcp_url": "http://example.com/v1/mcp"},
    )
    assert invalid_endpoint.status_code == 400
