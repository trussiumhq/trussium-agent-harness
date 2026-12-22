# LAN discovery validation record

Updated: 2026-12-23

This record distinguishes verified local and CI behavior from physical-network cases that still need testing. See the [Fleet guide](FLEET_AND_OBSERVABILITY.md) for setup and test commands and [ADR 0001](adr/0001-lan-mdns-node-discovery.md) for the discovery and trust decisions.

## Verified

- Harness discovery unit tests: `tests/test_fleet_discovery.py` — 15 passed locally. Coverage includes malformed and non-local records, duplicate friendly names, removed records, address changes, unavailable multicast, and the invariant that discovery returns hints without registering nodes.
- Rust Sandbox unit tests: `cargo test --manifest-path rust/Cargo.toml --locked` — 29 passed locally. Coverage includes duplicate DNS-SD identities, changing/lost addresses, advertisement records, unavailable discovery, authentication, approvals, and workspace boundaries.
- Strict native-mDNS integration on macOS: `TRUSSIUM_REQUIRE_NATIVE_MDNS=1` with the Rust Sandbox built using `--features browser` — 2 passed locally. Two Rust Sandbox processes advertised over multicast; the Harness resolved their `.local` service names, explicitly connected and authenticated, dispatched the approved browser action to the selected node, rejected a spoofed identity, rejected offline dispatch without peer fallback, and verified that rotating a node token rejects the old token. Both test nodes ran on the same physical Mac.
- Harness CI on PR #330: CI passed (4 successful checks; deploy skipped) and Fleet integration passed for CPU and Rust two-node jobs. The shared CI runner can use service-record fixtures when multicast is unavailable, so its green result does not prove real LAN discovery.
- Mobile Fleet layout: PR #328 merged after UI and multi-platform checks passed. This validates the tested app layout changes; it does not establish browser behavior on every device or OS.

## Not yet verified

- Discovery and control between separate physical computers on a Wi-Fi LAN with the internet gateway disconnected.
- Behavior with multicast blocked or Wi-Fi client isolation enabled, including the manual-entry fallback on those networks.
- Firewall and mDNS behavior across macOS, Windows, and Linux hosts beyond the CI environments.
- Discovery across routers or VLANs; mDNS is local-link scoped and cross-network discovery is unsupported.
- Secure transport for a particular LAN. Plain HTTP is unencrypted. Use a trusted certificate and HTTPS for bearer credentials and tool traffic; do not describe HTTP over Wi-Fi as secure.

## Current status

Parsing, local strict native multicast, same-host `.local` resolution, authentication, selected-node dispatch, and fail-closed behavior have test evidence. Physical gateway-off Wi-Fi and blocked-multicast/client-isolation scenarios remain open validation work. No claim is made that mDNS crosses VLANs or that plain HTTP protects credentials.
