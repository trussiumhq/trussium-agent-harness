# Focused UI tests

The one-off result regression test renders the component without a browser,
server, model, or credentials. From `ui/`, with the locked UI dependencies
installed:

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/one-off-run-result.test.tsx --bundle --platform=node --format=cjs --jsx=automatic --outfile="$tmp/one-off-run-result.test.cjs"
node --test "$tmp/one-off-run-result.test.cjs"
```

To verify the compiled application with synthetic API requests and run events,
point the browser fixture at an isolated Vite output directory:

```sh
from=$(mktemp -d)
./node_modules/.bin/vite build --outDir "$from"
CHROME_BIN="/path/to/Chrome" node tests/one-off-run-result.browser.mjs "$from"
```

The fixture uses an ephemeral loopback port and a disposable Chrome profile. It
does not contact a model, a running Harness, or an external service.

The capability catalog is a read-only reference. Run its standalone SSR test
from `ui/` with existing dependencies:

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/capability-catalog.test.tsx --bundle --platform=node --format=cjs --jsx=automatic --outfile="$tmp/capability-catalog.test.cjs"
node --test "$tmp/capability-catalog.test.cjs"
```

The catalog is a separate **Capabilities** disclosure in the workbench header
and receives only the theme, not workspace settings. On desktop and at 390 px,
Tab to Capabilities and press Enter. Tab then Enter on a Copy button should only
copy the named example and announce the result, never submit the composer or
make a request. Escape closes the reference and returns focus to its summary.
Pending Approve and Deny buttons must remain visible and reachable when the
reference is open. Providers/MCP remain unverified descriptions rather than
live status or selectors. The workbench browser fixture covers these checks.

The standalone runtime capability preview is fixture-only and not mounted in
the app. It does not issue requests or expose controls. It distinguishes a
valid empty discovery response from an unavailable response, preserves the
runtime's configured contract order, and rejects stale scope/revision pairs.
Run its focused renderer/adapter regression from `ui/`:

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/capability-discovery-preview.test.tsx --bundle --platform=node --format=cjs --jsx=automatic --outfile="$tmp/capability-discovery-preview.test.cjs"
node --test "$tmp/capability-discovery-preview.test.cjs"
```

Before live integration, discovery would need to be bound to the same
server-resolved runtime as the selected workspace would use. Neither a
Local/Kubernetes display label nor the global model catalog establishes that
identity. A future caller must tag a successful discovery sample with an
opaque resolved scope and a fresh revision, not with a raw runtime URL.
