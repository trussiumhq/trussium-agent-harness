# Install and start Trussium Agent Harness

## Native desktop app

For a no-command installation, download the installer for the current platform
from [trussiumhq.com/download](https://trussiumhq.com/download). The macOS PKG
and Windows MSI include the Harness backend and local Rust worker. On first
launch, the app creates a `Trussium Workspace`, installs the worker as a
per-user background service, starts the Harness, verifies the worker, and
connects it locally. No Python installation, environment exports, copied
tokens, or separate worker download are required. Ollama and model-provider
services are still separate.

The macOS PKG is not Apple signed or notarized, and the Windows MSI is not
Authenticode signed. macOS and Windows may show an operating-system warning;
checksums and build provenance verify artifact integrity and origin, not
publisher identity. macOS worker binaries target macOS 11 and newer, but the
native desktop installer still needs validation on an actual macOS 11.7.4 host.

After Trussium Cloud sign-in, the Harness stores the Cloud token in the
operating system credential store when supported (macOS Keychain, Windows
Credential Manager, or Linux Secret Service). If that store is unavailable or
locked, the app reports that it is using a per-user protected local file. The
Cloud Runtime and hosted MCP endpoints are included as public configuration;
installers do not contain account tokens, worker credentials, or signing keys.

## Local computer

For source-based setup, the Harness Python package installs its Python
dependencies automatically. On a computer with Python 3.11 or newer, install
the Harness and run its guided setup:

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
name matches the advertised endpoint hostname (configure it on an installed
worker with `manage-worker.sh set-tls` or `manage-worker.ps1 set-tls`, and use
`TRUSSIUM_WORKER_CA_BUNDLE` on the Harness if using a private CA); do not send
credentials over plain HTTP on a LAN.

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
