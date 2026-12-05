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

The catalog is nested under **Run details** and receives only the theme, not
workspace settings. On desktop and at 390 px, open Run details, Tab to the
collapsed capability reference, and press Enter. Tab then Enter on a Copy
button should only copy the named example and announce the result, never submit
the composer or make a request. Escape closes the nested reference and returns
focus to its summary; a second Escape closes Run details. Pending Approve and
Deny buttons must remain visible and clickable with the popover open.
Providers/MCP remain unverified descriptions rather than live status or
selectors.
