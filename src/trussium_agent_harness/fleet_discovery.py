"""Bounded, opt-in DNS-SD discovery for local Trussium Sandbox nodes.

Records returned by this module are untrusted hints. Callers must not persist
or dispatch to a discovered endpoint until the user explicitly connects and
the Sandbox authenticates with the expected node ID.
"""

from __future__ import annotations

import ipaddress
import threading
from typing import Any

from zeroconf import ServiceBrowser, ServiceInfo, Zeroconf

SERVICE_TYPE = "_trussium-mcp._tcp.local."
_ALLOWED_CAPABILITIES = frozenset({"browser", "desktop", "files"})


def _decode(value: bytes | str | None, *, limit: int = 512) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        value = value.decode("utf-8", errors="replace")
    return value[:limit].strip()


def parse_sandbox_service(
    info: ServiceInfo | None, service_name: str = ""
) -> dict[str, Any] | None:
    """Normalize one DNS-SD record without trusting its advertised metadata."""
    if info is None or not (1 <= int(info.port) <= 65535):
        return None
    properties = info.properties or {}
    node_id = _decode(properties.get(b"node_id"), limit=128)
    endpoint_hostname = _decode(info.server, limit=255).rstrip(".").lower()
    # DNS-SD's SRV target is the unique resolvable host. The TXT hostname is
    # the operator-facing name returned by authenticated /node/info; those can
    # differ when two nodes share the same friendly hostname.
    hostname = _decode(properties.get(b"hostname"), limit=255).rstrip(".").lower()
    if not hostname:
        hostname = endpoint_hostname
    if (
        _decode(properties.get(b"version"), limit=8) != "1"
        or not node_id
        or len(node_id.encode("utf-8")) > 128
        or not hostname.endswith(".local")
        or not endpoint_hostname.endswith(".local")
        or any(char in node_id for char in "\x00\r\n")
    ):
        return None

    scheme = _decode(properties.get(b"scheme"), limit=8).lower()
    if scheme not in {"http", "https"}:
        return None
    raw_capabilities = _decode(properties.get(b"capabilities"), limit=256)
    capabilities = sorted(
        {
            capability
            for capability in raw_capabilities.split(",")
            if capability in _ALLOWED_CAPABILITIES
        }
    )
    addresses: list[str] = []
    for raw_address in info.parsed_addresses():
        try:
            address = ipaddress.ip_address(raw_address.split("%", 1)[0])
        except ValueError:
            continue
        if address.is_private and not address.is_loopback and not address.is_link_local:
            addresses.append(str(address))

    return {
        "node_id": node_id,
        "hostname": hostname,
        "endpoint_hostname": endpoint_hostname,
        "port": int(info.port),
        "scheme": scheme,
        "endpoint": f"{scheme}://{endpoint_hostname}:{int(info.port)}/v1/mcp",
        "addresses": sorted(set(addresses)),
        "capabilities": capabilities,
        "service_name": service_name[:255],
        "status": "discovered",
        "authenticated": False,
    }


def discover_sandbox_nodes(
    *,
    timeout_seconds: float = 1.5,
    interface: str | None = None,
    zeroconf_factory: Any = Zeroconf,
    browser_factory: Any = ServiceBrowser,
) -> list[dict[str, Any]]:
    """Listen briefly for Sandbox advertisements on one optional interface."""
    if not 0.25 <= timeout_seconds <= 5.0:
        raise ValueError("Discovery timeout must be between 0.25 and 5 seconds")
    interfaces = None
    if interface:
        parsed_interface = ipaddress.ip_address(interface.strip())
        if (
            parsed_interface.is_loopback
            or parsed_interface.is_link_local
            or not parsed_interface.is_private
        ):
            raise ValueError("Discovery interface must be a private LAN IP address")
        interfaces = [str(parsed_interface)]

    found: dict[str, dict[str, Any]] = {}
    lock = threading.Lock()

    class Listener:
        def add_service(self, zeroconf: Zeroconf, service_type: str, name: str) -> None:
            self._update(zeroconf, service_type, name)

        def update_service(
            self, zeroconf: Zeroconf, service_type: str, name: str
        ) -> None:
            self._update(zeroconf, service_type, name)

        def remove_service(
            self, _zeroconf: Zeroconf, _service_type: str, name: str
        ) -> None:
            with lock:
                for key in [
                    key for key, item in found.items() if item["service_name"] == name
                ]:
                    found.pop(key, None)

        @staticmethod
        def _update(zeroconf: Zeroconf, service_type: str, name: str) -> None:
            try:
                info = zeroconf.get_service_info(service_type, name, timeout=700)
            except (OSError, RuntimeError, TypeError, ValueError):
                return
            normalized = parse_sandbox_service(info, name)
            if normalized is None:
                return
            # Keep distinct advertisements until the full scan can detect a
            # stable-ID collision. Keying by the advertised identity alone
            # allowed the last conflicting endpoint to silently win.
            key = normalized["service_name"]
            with lock:
                found[key] = normalized

    zc = zeroconf_factory(interfaces=interfaces) if interfaces else zeroconf_factory()
    browser = None
    try:
        browser = browser_factory(zc, SERVICE_TYPE, Listener())
        threading.Event().wait(timeout_seconds)
    finally:
        if browser is not None:
            browser.cancel()
        zc.close()
    with lock:
        records = list(found.values())
    # A stable node ID must identify exactly one advertised identity and
    # endpoint in a scan. mDNS is unauthenticated, so do not arbitrarily pick
    # one of conflicting records (or let a later callback win).
    endpoints_by_id: dict[str, set[tuple[str, str, int, str, tuple[str, ...]]]] = {}
    for item in records:
        endpoints_by_id.setdefault(item["node_id"], set()).add(
            (
                item["hostname"],
                item["endpoint_hostname"],
                item["port"],
                item["scheme"],
                tuple(item["addresses"]),
            )
        )
    ambiguous_ids = {
        node_id for node_id, endpoints in endpoints_by_id.items() if len(endpoints) > 1
    }
    unique: dict[tuple[str, str, str, int, str, tuple[str, ...]], dict[str, Any]] = {}
    for item in records:
        if item["node_id"] in ambiguous_ids:
            continue
        fingerprint = (
            item["node_id"], item["hostname"], item["endpoint_hostname"],
            item["port"], item["scheme"], tuple(item["addresses"]),
        )
        unique.setdefault(fingerprint, item)
    return sorted(unique.values(), key=lambda item: (item["hostname"], item["node_id"]))
