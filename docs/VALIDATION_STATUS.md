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

## Deployment evidence

- Cloud API deployment workflow on `main` completed successfully.
- Cloud UI/Firebase workflow on `main` completed successfully.
- Harness UI changes are merged to `main` through PR #163 and PR #165.

## Remaining external check

Direct Cloud Run revision inspection requires a refreshed local gcloud credential. The current account reaches Google reauthentication but requires the account password interactively; no password or credential was entered by the agent. This does not change the successful CI, HTTP, or auth-protection evidence above.
