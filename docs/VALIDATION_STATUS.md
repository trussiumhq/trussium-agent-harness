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
At Harness commit `7dcc6bf` on 2026-12-18, PR #274's GitHub checks passed:
the Python test job, the two-node authenticated browser-dispatch workflow, and
the macOS universal, Ubuntu, and Windows desktop builds. The deploy workflow
was skipped because this was a pull request. Local validation recorded for the
discovery work includes all 15 `test_fleet_discovery.py` tests, Ruff
check/format, the UI production build, and the targeted responsive Fleet
Playwright test. On 2026-12-18, the strict two-Sandbox integration test also
passed locally with `TRUSSIUM_REQUIRE_LIVE_MDNS=1` and the current Sandbox
checkout's interpreter (`1 passed`): both live service records were discovered
and native `.local` hostname resolution/authenticated dispatch completed without
fixture fallback. This validates two local processes on one Mac and its active
Wi-Fi interface only.

The passing two-node CI job runs with `TRUSSIUM_REQUIRE_LIVE_MDNS=0` and can use
service-record fixtures when its hosted runner cannot receive multicast. It
validates authentication, approval, and dispatch against two Sandbox processes,
but does not by itself prove real LAN discovery. Earlier local strict multicast
attempts failed because the active Wi-Fi interface returned `No route to host`;
the 2026-12-18 strict test subsequently passed and supersedes that earlier
result for this Mac/network state. Neither local result verifies discovery
between separate devices or with the internet gateway disconnected; both remain
outstanding. See
[Fleet and observability](FLEET_AND_OBSERVABILITY.md) for the manual validation
procedure and the evidence boundary. Do not treat CI success alone as completion
of the LAN discovery acceptance criteria.

Still required for acceptance: a physical second-device Wi-Fi test, the same
test with the internet gateway disconnected, and a blocked-multicast or
client-isolated case confirming the UI guidance and manual endpoint fallback.
Keep all three open until tested on the actual network/device combination.
