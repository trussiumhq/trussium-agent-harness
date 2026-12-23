# Install and start Trussium Agent Harness

## Local computer

The Harness Python package installs its Python dependencies automatically. On
a computer with Python 3.11 or newer, install the Harness and run its guided
setup:

```sh
python -m pip install --upgrade trussium-agent-harness
trussium setup
```

The setup downloads the matching Trussium MCP Sandbox worker release, checks
the archive SHA-256 checksum, and asks you to choose the workspace the worker
may access. It generates and stores worker credentials in a protected
per-user file, installs the worker service, starts the Harness on
`127.0.0.1:8787`, and saves the local connection in Harness settings. You do
not need to export environment variables or copy a permanent token.

The integrated local worker binds to `127.0.0.1` and does not advertise itself
on the LAN. It enables the worker's file, shell, browser, and desktop tools;
the Harness still asks for approval before actions covered by its approval
settings. Browser control needs a supported Chrome or Chromium installation;
the worker detects standard install locations, so you do not need to enter a
browser path. Native desktop control may require macOS Screen Recording and
Accessibility permissions. The worker release is built for macOS 11 and
newer; browser availability also depends on the browser version supported by
that macOS release.

Open [http://127.0.0.1:8787](http://127.0.0.1:8787) if the browser does not
open automatically. The Harness service log is at `~/.trussium/harness.log`.

## Add another computer

Install the Sandbox worker on the other computer using its platform package
or release archive and choose the workspace it may access. The worker service
starts with a unique node ID and credentials. In Harness **Settings → Fleet**,
discover the worker and pair it explicitly using its one-time pairing code.
Discovery does not authenticate a computer or grant access. For fleet pairing,
the worker needs HTTPS with a trusted certificate whose subject alternative
name matches the advertised endpoint hostname; do not send credentials over
plain HTTP on a LAN.

If local multicast discovery is blocked by the network, use manual endpoint
entry. Discovery is local-link only and does not require an internet gateway.

## Remove the local worker

Use the worker management script installed with the worker. On macOS or
Linux:

```sh
~/.local/share/trussium-mcp-sandbox/manage-worker.sh uninstall
```

On Windows, run `manage-worker.ps1 uninstall` from
`%LOCALAPPDATA%\Trussium\McpSandbox`. Uninstall preserves worker credentials
by default; use the documented purge option only when you also intend to
revoke them.
