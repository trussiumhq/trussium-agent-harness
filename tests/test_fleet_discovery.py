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
