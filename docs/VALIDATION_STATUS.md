# Harness and Cloud validation record

Updated: 2026-12-22

## Verified

- Harness UI production build passes.
- Harness Python quality gate passes: Ruff, mypy, and 88 pytest tests.
- Harness browser acceptance fixture passes in CI.
- Fleet discovery unit coverage includes malformed service records, duplicate
  friendly hostnames, stale records, address changes, and unavailable mDNS.
- Pairing tests cover HTTPS-only claims, trusted-certificate enforcement,
  one-time code expiry/replay, authenticated node identity, and ensuring failed
  claims do not save credentials. The Sandbox repository includes a Harness
  pairing smoke script, but its current CI workflow does not run that script.
  Physical-device pairing and its TLS trust setup remain unverified.
- Harness worker update status and signed artifact relay are implemented and
  covered by mocked route/CLI tests. Those tests do not prove a packaged worker
  can activate an update and roll back after a failed post-restart check.
- The two-node fleet integration test starts two Sandbox processes and covers
  explicit connection, authentication, selected-node approval/dispatch, and
  offline fail-closed behavior. The standard CI path may use service-record
  fixtures when multicast is unavailable, so that path does not prove native
  mDNS delivery or `.local` resolution across physical computers.
- A live Harness Fleet session displayed `worker-1` from its mDNS advertisement
  and separately showed the registered node as authenticated and connected.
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

## Remaining LAN validation

- Physical-device discovery and authenticated dispatch still need a recorded
  test with two computers on the same Wi-Fi network while the internet gateway
  is disconnected. This evidence is required before claiming that setup works
  without internet access.
- Blocked multicast/client isolation, platform-specific firewall behavior,
  and manual endpoint fallback need to be checked for each supported
  OS/network combination. The fixture-backed CI path does not cover those
  conditions.
- Do not describe all LAN validation gates as complete until these checks have
  been recorded. Keep identity authentication, HTTP risk acknowledgement, and
  fail-closed behavior enabled during testing.
- Do not describe remote update as release-validated until GitHub package
  workflows pass and at least one installed worker completes both an update
  and a forced rollback test.
