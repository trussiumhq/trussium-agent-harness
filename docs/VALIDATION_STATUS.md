# Fleet and package validation record

Updated: 2026-12-31

This record distinguishes verified local and CI behavior from physical-network
cases that still need testing. See the [Fleet guide](FLEET_AND_OBSERVABILITY.md)
for setup and test commands and [ADR 0001](adr/0001-lan-mdns-node-discovery.md)
for discovery and trust decisions.

## Verified

- Harness discovery unit tests cover malformed and non-local records, duplicate
  friendly names, removed records, address changes, unavailable multicast, and
  the invariant that discovery returns hints without registering nodes.
- Rust Sandbox unit tests cover duplicate DNS-SD identities, changing/lost
  addresses, advertisement records, unavailable discovery, authentication,
  approvals, and workspace boundaries.
- Strict native-mDNS integration on macOS has exercised two Sandbox processes,
  `.local` resolution, explicit authenticated connection, selected-node
  approved dispatch, spoofed identity rejection, offline fail-closed dispatch,
  and token rotation. Both test nodes ran on one physical Mac.
- CI two-node fleet runs cover CPU and Rust Sandbox paths. Shared runners may
  use service-record fixtures when multicast is unavailable; green CI does not
  prove physical LAN discovery.
- Fleet UI includes a short-lived, single-use pairing flow for trusted HTTPS
  nodes and a manual credential fallback. Pairing and TLS trust are covered by
  automated tests; physical-device pairing remains unverified.
- Worker update status and signed artifact relay have mocked route/CLI coverage.
  This does not prove an installed worker can activate an update and roll back
  after a failed post-restart health check.
- The Harness has displayed `worker-1` from an mDNS advertisement and separately
  shown the registered node as authenticated and connected.
- Harness desktop builds pass on macOS, Ubuntu, and Windows CI runners.
- Harness PR [#339](https://github.com/trussiumhq/trussium-agent-harness/pull/339)
  merged with 12 post-merge checks passed. This included Linux and Windows
  desktop builds, macOS PKG validation on CI, standard CI, and CPU/Rust
  two-node fleet integration. The macOS package check ran for 7m48s and
  succeeded; this validates the CI package path, not macOS 11.7.4 runtime
  compatibility.
- Harness PR [#344](https://github.com/trussiumhq/trussium-agent-harness/pull/344)
  switched local worker setup verification to the first-install verification
  command; PR [#347](https://github.com/trussiumhq/trussium-agent-harness/pull/347)
  added configurable signed worker update policies; PRs
  [#348](https://github.com/trussiumhq/trussium-agent-harness/pull/348) and
  [#349](https://github.com/trussiumhq/trussium-agent-harness/pull/349) restored
  desktop packaging CI and kept the macOS `.app` bundle for `pkgbuild`.
- Harness PRs [#352](https://github.com/trussiumhq/trussium-agent-harness/pull/352)
  and [#353](https://github.com/trussiumhq/trussium-agent-harness/pull/353)
  fixed UI favicon, 403 handling, live status indicators, narrow-pane layout,
  signed-out cloud sandbox gating, and Fleet pairing/update hints; PR
  [#354](https://github.com/trussiumhq/trussium-agent-harness/pull/354) declared
  the `trussium` console script entry point.
- Sandbox PR [#93](https://github.com/trussiumhq/trussium-mcp-sandbox/pull/93)
  merged. Its post-merge run [#195](https://github.com/trussiumhq/trussium-mcp-sandbox/actions/runs/51668846725)
  passed all 10 jobs: Linux and Windows Rust tests, quality, container/Kubernetes,
  browser contract, CPU/Rust two-node Harness integration, and optional desktop
  builds on Linux, Windows, and macOS 15 Intel.
- Sandbox PR [#47](https://github.com/trussiumhq/trussium-mcp-sandbox/pull/47)
  moved mDNS advertising outside the async lifespan; PR
  [#94](https://github.com/trussiumhq/trussium-mcp-sandbox/pull/94) refreshed
  the worker release validation record; PR
  [#96](https://github.com/trussiumhq/trussium-mcp-sandbox/pull/96) ran the
  arm64 macOS PKG install smoke test on Apple Silicon; PR
  [#97](https://github.com/trussiumhq/trussium-mcp-sandbox/pull/97) added
  `set-tls` to the worker management scripts; release
  [`v0.21.2`](https://github.com/trussiumhq/trussium-mcp-sandbox/releases/tag/v0.21.2)
  published on 2026-12-28.
- Release workflow [#81](https://github.com/trussiumhq/trussium-mcp-sandbox/actions/runs/51668846556)
  completed its Linux and Windows package jobs and macOS 11+ Intel and arm64
  signed-worker release jobs. The Intel PKG install/smoke test passed on a
  macOS 15 Intel runner. These CI package checks do not prove macOS 11.7.4
  runtime compatibility or an installed worker's update/rollback behavior.

## Not yet verified

- Discovery and control between separate physical computers on Wi-Fi with the
  internet gateway disconnected.
- Behavior with multicast blocked or Wi-Fi client isolation enabled, including
  manual endpoint fallback on those networks.
- Firewall and mDNS behavior on every supported macOS, Windows, and Linux host.
- Discovery across routers or VLANs; mDNS is local-link scoped and cross-network
  discovery is unsupported.
- End-to-end secure transport for a particular LAN. Plain HTTP is unencrypted;
  use HTTPS with a trusted certificate for bearer credentials and tool traffic.
- A packaged worker's update activation and forced rollback on a physical host.
- Native installer behavior on an actual macOS 11.7.4 Intel computer. The
  macOS 11+ package compatibility claim remains unverified at its oldest
  supported version until this host test is recorded.

## Remaining LAN validation

- Record a two-computer Wi-Fi test with the internet gateway disconnected before
  claiming gateway-free physical-network operation.
- Check blocked multicast/client isolation, platform-specific firewall behavior,
  and manual endpoint fallback for supported OS/network combinations. Fixture
  backed CI does not cover those conditions.
- Keep identity authentication, explicit HTTP risk acknowledgement, and
  fail-closed behavior enabled during testing.
- Do not describe remote updates as release-validated until package workflows
  pass and an installed worker completes both an update and forced rollback.

The remaining remote update, physical-host macOS compatibility, and onboarding
release-readiness work is tracked in
[issue #342](https://github.com/trussiumhq/trussium-agent-harness/issues/342).
