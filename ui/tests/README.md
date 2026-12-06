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

The Settings UI build ID is derived from the loaded frontend entry, not the
server version. Run its standalone parsing and rendering regression test:

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/ui-build-info.test.tsx --bundle --platform=node --format=cjs --jsx=automatic --outfile="$tmp/ui-build-info.test.cjs"
node --test "$tmp/ui-build-info.test.cjs"
```

Conversation Steps record only structural events seen in this browser, not a
complete run receipt. Per conversation, up to four recent observations are
retained, subject to 200 events per run and the existing 32,000-character
storage budget. A stream interruption is attached to its exact run. This
test covers the legacy snapshot, ownership, redaction and limits:

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/run-step-snapshot.test.ts --bundle --platform=node --format=cjs --outfile="$tmp/run-step-snapshot.test.cjs"
node --test "$tmp/run-step-snapshot.test.cjs"
```

The provider usage decoder treats incomplete responses as unavailable and
validates chart rows independently. The browser `context-meter` suite also
checks that malformed aggregate data cannot interrupt the composer.

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/provider-telemetry.test.ts --bundle --platform=node --format=cjs --outfile="$tmp/provider-telemetry.test.cjs"
node --test "$tmp/provider-telemetry.test.cjs"
```

The shared Steps view gives live and restored updates the same human-readable
labels. Live updates can show known action categories, a validated model
label, and supported subagent outcomes; raw arguments, output, and failure
messages are not part of Steps. Browser storage retains the same structural
fields as before, and the displayed time is relative to the first update
shown, not the worker's runtime.

```sh
tmp=$(mktemp -d)
./node_modules/.bin/esbuild tests/run-steps.test.tsx --bundle --platform=node --format=cjs --jsx=automatic --outfile="$tmp/run-steps.test.cjs"
node --test "$tmp/run-steps.test.cjs"
```

The one-off result, stream display batch, interruption, and run-stop browser
fixtures exercise the same compiled Steps component without live calls.
