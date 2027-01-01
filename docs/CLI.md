# Trussium terminal UI

The `trussium-agent-harness` package is published on PyPI. Install it with
Python 3.11 or newer, then start the service and terminal client:

```bash
python -m pip install --upgrade trussium-agent-harness
trussium serve
```

In another terminal, run `trussium chat` from the repository you want to work
in. For source installation, see the [README](../README.md#run-from-source).

The terminal client creates a persistent harness session, displays progress as
the run executes, asks for approval when a tool is requested, and prints the
assistant response when the run finishes. Each prompt includes the current
working directory, Git branch, and a compact `git status` snapshot so repository
tasks have useful context.

## Commands

Inside `trussium chat`:

- `/help` — show terminal commands.
- `/status` — show the current repository and Git status.
- `/model MODEL` — select a model for subsequent runs.
- `/exit` — leave the session.

The service must be running before `trussium chat`; it can use the local
runtime, Ollama, configured provider keys, or a cloud runtime according to the
harness Settings. The terminal UI does not bypass approval controls, and it
does not automatically commit, push, delete, or run destructive operations.

## Shared configuration

The CLI reads and writes the same `/api/settings` record used by the web UI.
Changes made in either interface are therefore visible to the other:

```bash
trussium config show
trussium config set coding_model gemini-3.5-flash-lite
trussium config set approval_mode prompt
trussium config set gemini_api_key   # prompts without echoing the key
trussium config clear gemini_api_key
```

Inside `trussium chat`, `/settings` displays the shared settings with secrets
redacted, and `/set KEY VALUE` updates them. API keys should be entered using
the interactive prompt rather than putting them in shell history.

The settings API returns only whether a secret is configured; it never returns
the stored value. Blank secret inputs preserve the existing value, and clearing
requires the explicit `config clear KEY` command or the matching clear action in
Settings. This prevents routine settings reads or unrelated edits from
overwriting credentials.

## Fleet computers

The terminal CLI uses the same Harness APIs and saved registrations as **Settings → Fleet**:

```bash
trussium fleet discover
trussium fleet list
trussium fleet status
trussium fleet pair worker-1
trussium fleet test worker-1
trussium fleet disconnect worker-1
```

`discover` lists local mDNS records as unverified hints. It does not connect a
node or select a run target. `pair NODE_ID` refreshes discovery, requires the
node to appear in that scan, and prompts for the short-lived code displayed
locally by the Sandbox's `pair-code` command. The code is not accepted as a
command-line argument, so it is not written to shell history. Pairing requires
HTTPS with a trusted certificate whose SAN matches the discovered endpoint
(configure TLS on an installed worker with `manage-worker.sh set-tls` /
`manage-worker.ps1 set-tls`, and set `TRUSSIUM_WORKER_CA_BUNDLE` on the Harness
when using a private CA). The CLI delegates claim, authenticated node identity verification,
credential storage, and redaction to the Harness API. It never prompts for or
prints the permanent node bearer token or approval secret.

`list` shows registered nodes; `status` refreshes their health; `test NODE_ID`
returns a nonzero exit status when that selected node is offline or fails
authentication. `disconnect NODE_ID` removes that Harness registration and its
locally saved credentials. Disconnecting does not rotate the worker's Sandbox
credentials; rotate them on the worker to revoke any other holders.

`trussium fleet update-status NODE_ID` reads the worker's authenticated update
state over verified HTTPS. It reports the running version, platform target,
update state/progress, and whether the worker has its supervised updater
installed. To relay and install the latest signed Sandbox release on exactly
one selected worker, run:

```bash
trussium fleet update worker-1 --confirm
```

This command requires the explicit `--confirm` flag, a saved worker approval
secret, verified HTTPS, and worker-reported updater availability. The Harness
relays only the matching platform's manifest and executable from the latest
GitHub release; the worker verifies the Ed25519 signature and artifact
metadata before activation. The worker restarts and checks its identity and
expected version, rolling back if that check fails. A single worker is
temporarily unavailable during restart. Older workers, workers without the
supervised updater, and platforms without published signed assets fail closed.
Do not treat this as zero-downtime or verified package behavior until the
release workflow and installed-worker update/rollback test pass.

Discovery uses mDNS on the local link and does not require internet access. It
may be blocked by Wi-Fi client isolation, firewalls, or multicast filtering.
Manual Fleet registration remains available in the web UI. Pairing fails
closed over HTTP, and the CLI does not silently switch to another worker.
Choose a worker explicitly in the Harness run-target control after pairing.

Use `--url` before the Fleet action when the Harness service is not running on
the default loopback address:

```bash
trussium fleet --url http://127.0.0.1:8787 discover
trussium fleet --url http://127.0.0.1:8787 pair worker-1
```
