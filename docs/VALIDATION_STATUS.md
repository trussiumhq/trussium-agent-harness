# Harness and Cloud validation record

Updated: 2026-12-18

## Verified

- Harness UI production build passes.
- Harness Python quality gate passes: Ruff, mypy, and 88 pytest tests.
- Harness browser acceptance fixture passes in CI.
- Harness desktop builds pass on macOS, Ubuntu, and Windows in CI.
- Cloud UI production build passes.
- Cloud UI Playwright E2E passes for desktop and phone viewport (2/2).
- Cloud API `go test ./...` passes.
- Firebase hosting responds HTTP 200.
- Cloud API protected routes respond HTTP 401 without credentials.
- Hosted MCP and runtime respond HTTP 403 without IAM credentials.
- Production Firebase bundle uses `authDomain: trussiumhq.com`.

## Cloud Run deployment verification

- `trussium-cloud-api`: ready revision `trussium-cloud-api-00022-tx4`.
- `trussium-mcp-sandbox`: ready revision `trussium-mcp-sandbox-00001-xgc`.
- `trussium-runtime`: ready revision `trussium-runtime-00007-454`.
- MCP and runtime IAM policies grant `roles/run.invoker` only to `637338867233-compute@developer.gserviceaccount.com`; no public invoker binding is present.
- Cloud API deployment workflow on `main` completed successfully.
- Cloud UI/Firebase workflow on `main` completed successfully.
- Harness UI changes are merged to `main` through PR #163 and PR #165.

## Current status

Validation is ongoing. The LAN discovery implementation is under review in
[PR #274](https://github.com/trussiumhq/trussium-agent-harness/pull/274), which
closes [Issue #273](https://github.com/trussiumhq/trussium-agent-harness/issues/273).
Immediately before this documentation-only update, the preceding UI commit had
four successful checks, one in progress, and one skipped check. Its Linux and
Windows desktop builds, regular CI test job, and two-node authenticated fleet
integration job had passed; its macOS universal build was still running. The new
documentation commit starts a fresh check run, so consult the PR for current
results.

The two-node CI job uses fixture-backed mDNS records when its hosted runner
cannot receive multicast. That validates authentication, approval, and dispatch
against two Sandbox processes, but does not prove real LAN discovery. A local
Mac same-host check also succeeded: a temporary Sandbox advertised on the Wi-Fi
interface, `/health/live` returned 200, and the Harness discovery endpoint
returned its node ID, hostname, unique endpoint hostname, address, and
capabilities. The temporary service and its data were removed afterward. This
does not verify discovery between separate devices or with the internet gateway
disconnected; both remain outstanding. See
[Fleet and observability](FLEET_AND_OBSERVABILITY.md) for the manual validation
procedure and the evidence boundary. Do not treat CI success alone as completion
of the LAN discovery acceptance criteria.

A stricter two-node local recheck on 2026-12-18 required both Sandbox processes
to be found by live mDNS and failed: the active Wi-Fi interface (`en0`,
`192.168.2.108`) reported `No route to host` while sending to the mDNS multicast
group. The integration test therefore did not reach its authentication and
dispatch assertions in strict mode. This records a limitation of the current
test environment, not evidence that discovery works on a separate-device LAN.
Keep gateway-disconnected Wi-Fi discovery and multicast-blocked/client-isolated
network behavior open for a physical-device test.
