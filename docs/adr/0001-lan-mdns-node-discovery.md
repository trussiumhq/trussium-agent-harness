# ADR 0001: Local discovery for Sandbox fleet nodes

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The Harness needs a way to help users find Sandbox processes on the same LAN,
including networks with no internet gateway. Broad subnet scans, cloud relays,
and implicit trust would expand the network and security surface. DNS-SD records
are unauthenticated and may be spoofed, while the Sandbox already has per-node
bearer credentials and authenticated `/node/info` identity.

## Decision

- The Rust Sandbox advertises with a Trussium-specific mDNS/DNS-SD service type
  by default when a stable `SANDBOX_NODE_ID` and node bearer token are
  configured. Set `SANDBOX_MDNS_ENABLED=false` to disable advertising. The
  legacy Python Sandbox keeps advertising opt-in.
- Harness Fleet discovery is enabled by default and can be disabled in
  Settings. Discovery is local-link scoped, refreshed periodically while Fleet
  Settings is open, and never runs a broad subnet scan.
- Advertisements contain only node ID, friendly hostname, unique resolvable
  service hostname, listener port, transport scheme, and bounded capabilities.
  They never contain credentials, approval material, workspace paths, or
  allowlists.
- The friendly hostname reported by authenticated `/node/info` is distinct from
  the unique DNS-SD endpoint hostname used to resolve the connection. Stable
  node IDs distinguish duplicate friendly names.
- Discovery results remain untrusted hints. The user must select a result and
  explicitly connect. For HTTPS nodes with a trusted certificate matching the
  advertised endpoint, the Harness supports a short-lived, single-use worker
  pairing code. The connection flow authenticates `/node/info` and verifies the
  node ID and friendly hostname before credentials are saved. Manual credential
  entry remains the fallback.
- Run selection is separate and is never changed automatically. Failed health
  checks and offline targets fail closed; dispatch never falls back to a
  different node.
- The legacy `/api/nodes` registration endpoint remains for compatibility and
  stores a node as offline; it is not a runnable target until an authenticated
  health check succeeds.
- HTTPS is preferred and must validate against the DNS-SD endpoint hostname.
  Plain HTTP requires an explicit warning acknowledgement and is unencrypted;
  use it only on a trusted private LAN.
- mDNS is best-effort local-link discovery. It is not expected to cross routers
  or VLANs and may be blocked by multicast filtering or Wi-Fi client isolation.
- Kubernetes workers use a stable ClusterIP Service and Kubernetes DNS. They
  do not depend on mDNS; discovery and control remain separate from trust and
  authentication.

## Consequences

Configured Rust nodes can be found by the Harness without requiring an internet
gateway or DNS server. Discovery does not establish trust or guarantee that a
network permits multicast. CI validates parsing and authenticated multi-node
dispatch, and a local strict-native integration run has verified live multicast
discovery of two Sandbox nodes and native `.local` resolution. This does not
verify a gateway-disconnected physical Wi-Fi network or blocked-multicast/client
isolation behavior.

## Validation

See the [Fleet guide](../FLEET_AND_OBSERVABILITY.md) and
[validation record](../VALIDATION_STATUS.md) for unit, integration, CI, and
manual-network validation boundaries.
