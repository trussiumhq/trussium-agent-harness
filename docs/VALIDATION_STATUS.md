# Harness and Cloud validation record

Updated: 2026-12-08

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

All planned validation gates are complete.
