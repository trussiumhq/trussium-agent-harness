# ADR 0001: Opt-in local discovery for Sandbox fleet nodes

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The Harness needs a way to help users find Sandbox processes on the same LAN,
including networks with no internet gateway. Broad subnet scans, cloud relays,
and implicit trust would expand the network and security surface. DNS-SD records
are unauthenticated and may be spoofed, while the Sandbox already has per-node
bearer credentials and authenticated `/node/info` identity.

## Decision

- Sandbox mDNS/DNS-SD advertising is opt-in and uses a Trussium-specific service
  type. In the Harness, discovery is disabled until the user enables it. While
  enabled, the Fleet settings panel scans on entry and refreshes periodically
  while open; users can also request an immediate scan. Refreshes are bounded
  and local-link scoped.
- Advertisements contain only node ID, friendly hostname, unique resolvable
  service hostname, listener port, transport scheme, and bounded capabilities.
  They never contain credentials, approval material, workspace paths, or
  allowlists.
- The friendly hostname reported by authenticated `/node/info` is distinct from
  the unique DNS-SD endpoint hostname used to resolve the connection. Stable node
  IDs distinguish duplicate friendly names.
- Discovery results remain hints. The user must select a result, supply that
  node's credentials, and explicitly connect. The interactive connection flow
  authenticates `/node/info` and verifies the node ID and friendly hostname
  before credentials are saved. Run selection is separate and is never changed
  automatically.
- Manual endpoint entry remains available. Failed health checks and offline
  targets fail closed; dispatch never falls back to a different node.
- The legacy `/api/nodes` registration endpoint remains for compatibility and
  stores a node as offline; it is not a runnable target until an authenticated
  health check succeeds.
- HTTPS is preferred and must validate against the DNS-SD endpoint hostname.
  Plain HTTP requires an explicit warning acknowledgement and is documented as
  unencrypted traffic suitable only for a trusted private LAN.
- mDNS is best-effort local-link discovery. It is not expected to cross routers
  or VLANs and may be blocked by multicast filtering or Wi-Fi client isolation.
- Trussium is a broader platform, so local mDNS is one discovery adapter rather
  than the fleet architecture itself. Any future Cloud or cross-network fleet
  path must use a separate transport and preserve the same explicit node
  registration, authenticated identity check, policy enforcement, and
  run-target selection; it must not make local discovery depend on the Cloud.

## Consequences

Users can discover nodes on a private Wi-Fi LAN without internet access or a
DNS server. Discovery does not establish trust or guarantee that a network
permits multicast. CI can validate parsing and authenticated multi-node
dispatch, but real multicast and gateway-disconnected Wi-Fi behavior must be
validated on the target network before those environments are claimed as tested.

## Validation

See the [Fleet guide](../FLEET_AND_OBSERVABILITY.md) for the current unit,
integration, CI, and manual-network validation boundaries.
