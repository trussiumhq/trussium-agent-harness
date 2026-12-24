# Trussium Agent Harness

<p align="center"><img src="https://raw.githubusercontent.com/trussiumhq/trussiumhq.github.io/main/content/assets/trussium-logo.svg" alt="Trussium logo" width="104"></p>

<p align="center"><strong>A local-first workspace for working with AI agents through Trussium.</strong></p>

<p align="center"><a href="https://docs.trussiumhq.com/agent-harness/">Trussium harness documentation</a> · <a href="https://trussiumhq.com/download">Downloads</a> · <a href="https://github.com/trussiumhq/trussium-agent-harness/releases">Releases</a></p>

Trussium Agent Harness is the chat and agent workspace for Trussium. It provides projects and sessions, model and provider settings, run progress, tool approvals, and a web UI. The Harness control-plane service is Python and stores local data in SQLite; computer tools run through the separate Rust-based Trussium MCP Sandbox. The Tauri project in `ui/src-tauri/` wraps the UI for desktop builds.

## What it provides

- A persistent workspace for projects, conversations, and run history.
- Model discovery and routing across configured cloud providers, local Ollama models, and the Trussium runtime.
- Optional image attachments, vision model selection, and rendered Markdown/code responses.
- Live run status, step and usage reporting, approval prompts, cancellation, and run detail history.
- A local MCP sandbox connection for filesystem and command tools, with approval behavior controlled by the harness and sandbox.
- Optional private-network fleet control: automatically discover MCP Sandbox workstations on the local link using mDNS/DNS-SD, explicitly pair over verified HTTPS with a short-lived worker code (or register manually), choose a run target, review remote approvals, and inspect node-bound Browser, Desktop, and Files capabilities. Discovery does not require internet or IP address exchange and does not establish trust. Fleet setup and the current observability contract are documented in [Fleet computer use](docs/FLEET_AND_OBSERVABILITY.md).
- Browser based and Tauri desktop UI builds. Native desktop installers bundle the Python Harness backend and the Rust local computer-tools worker; model services such as Ollama remain user-operated and separate.

The harness is the interaction and orchestration layer. The Trussium runtime performs model inference and policy controlled execution; MCP sandbox and Ollama are separate optional services.

The Harness engineering notes describe its agent loop, context, tools, memory,
permissions, verification, and current multi-subagent behavior in
[Agent engineering](docs/AGENT_ENGINEERING.md).

## Run from source

You need Python 3.12+ and Node.js 20+. From the repository root:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install fastapi uvicorn httpx pydantic python-multipart websockets \
  'zeroconf>=0.132.0,<1.0' \
  git+https://github.com/trussiumhq/trussium-python.git
cd ui
npm ci
npm run build
cd ..
PYTHONPATH=src .venv/bin/uvicorn trussium_agent_harness.server:create_app \
  --factory --host 127.0.0.1 --port 8787
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787). The health endpoint is `/health/live`. On Windows, use the equivalent `.venv\Scripts\python.exe` and `.venv\Scripts\uvicorn.exe` paths and set `PYTHONPATH` to `src` in your shell.

## Install the Python CLI

The harness package is available on PyPI for Python 3.12 and newer:

```bash
python -m pip install --upgrade trussium-agent-harness
trussium serve
```

The `trussium` command defaults to `127.0.0.1:8787`; use `trussium serve
--host 0.0.0.0 --port 8787` when exposing it from a trusted self-hosted
environment. `trussium --help` lists the available commands.

To install the local computer-tools worker and connect it to the Harness, run
`trussium setup`. It downloads the matching worker release, verifies its
published SHA-256 checksum, asks which workspace the worker may access, starts
the worker and Harness service, and saves the generated local credential in
Harness settings. The local worker listens on loopback only. No shell exports,
manual token copying, or separate dependency install is needed after Python
and the Harness package are installed. Remote computers still use the explicit
Fleet pairing flow. See [installation and pairing](docs/INSTALLATION.md).

For development from source, use the [source setup](#run-from-source). See
[PyPI publishing setup](docs/PYPI_PUBLISHING.md) for package and release
details.

For a Claude Code-style terminal workflow inside a repository, start the
service and run:

```bash
cd path/to/repository
trussium chat
```

The terminal UI reuses the web harness API, keeps a session, shows run
progress, includes Git branch/status context, and asks before approved tools
execute. See [the terminal UI guide](docs/CLI.md) for commands and setup.

The native desktop app is not bundled into the Python wheel. Platform installers
contain the desktop shell, Harness backend, and local Rust worker; install them
from the [downloads page](https://trussiumhq.com/download). The macOS installer
is a PKG and the Windows installer is an MSI. macOS and Windows packages remain
unsigned until Apple Developer ID notarization and Windows Authenticode signing
are configured, so the operating system may warn or block installation.
Running `trussium desktop` opens that page. `trussium desktop install` can
download the latest stable installer for the current operating system, verify
it against the published SHA-256 manifest when available, and launch the
native installer. It never installs prerelease or unsigned preview artifacts.
The first desktop launch installs and starts the local worker, creates the
default `Trussium Workspace`, starts the Harness service, and saves the local
connection without requiring Python, shell exports, or token copying. The
Python CLI remains available for source-based and self-hosted workflows.

For UI development, keep the Python service running and start Vite in another terminal:

```bash
cd ui
npm run dev
```

Vite proxies `/api` and `/health` to port 8787. `npm run build` writes the production UI to `src/trussium_agent_harness/static/` for the Python service to serve.

## Review code changes

Open a project with a linked Git checkout and select **Changes** in the
workbench header. The review sidebar shows staged, unstaged, and untracked
files. Filter by file path, choose a file, and use the line numbers and hunk
controls to inspect its patch. Select **Refresh** after editing or staging files.

Select **Open pull requests** to review GitHub changes for the repository
configured as the checkout's `origin`. Public repositories can be read
directly. For private repositories, configure the GitHub connector under
**Settings → Providers** with read access to the repository and its PRs.

In **Settings → Fleet**, choose **Review changes** next to a cloud sandbox.
**Uncommitted changes** shows staged, unstaged, and untracked files in that
sandbox's checkout. It requires a signed-in Harness and a review-enabled
sandbox. The public Cloud API endpoint is preconfigured; set
`TRUSSIUM_CLOUD_API_URL` only to override it for a self-hosted deployment. A sandbox started on an older
deployment can still use **Published branch** and **Open pull requests**.

**Published branch** compares changes already pushed to GitHub against the
repository's default branch. Opening a pull request requires a GitHub
connection with permission to create pull requests in the repository.

## Runtime and data

The harness can connect to a local Trussium runtime at
`http://127.0.0.1:9000`. Tool execution through the separately maintained
[Trussium MCP Sandbox](https://github.com/trussiumhq/trussium-mcp-sandbox) is
optional; when enabled, its default endpoint is
`http://127.0.0.1:8080/v1/mcp`. `trussium setup` installs and starts the local
Sandbox worker and connects it automatically. Local Ollama models still
require Ollama to be running and configured as a provider. Cloud and
bring-your-own-key providers are configured in Settings.

Agent execution defaults to **Automatic** in **Settings → Runtime**: signed-in
users run through Trussium Cloud, and signed-out users run locally. Choose
**Local** or **Trussium Cloud** to pin a default instead. A project target or a
target selected for an individual run takes precedence. Selecting Cloud while
signed out shows a sign-in notice and does not silently run locally.
Cloud runs use the hosted Trussium Runtime at `https://trussiumhq.com` and the
hosted MCP service at `https://trussiumhq.com/v1/mcp`; both are selected
together for the run, with the Cloud sign-in token authorizing both services.
Local Runtime and MCP Sandbox settings are kept separate and do not override
the hosted pair. A LAN worker is used only when explicitly selected for a
Local run. Cloud session sync and hosted-sandbox features use the same Cloud
API by default. The Harness stores the Cloud sign-in token in the
operating system credential store where available. If the OS store is
unavailable or locked, it reports and uses a per-user protected local file.
Signing out removes the saved Cloud token and Automatic mode returns to Local.

### Tool-enabled setup

For chat and model-only workflows, the Harness can run without the MCP
Sandbox. To set up local filesystem and shell tools on this computer, use
`trussium setup` as described above. To use another computer, install the
Sandbox worker on that computer and pair it from **Settings → Fleet**.
Browser and desktop capabilities depend on the worker release and the host
application permissions.

The local setup stores the generated worker credential in protected local
configuration and writes it to Harness Settings automatically. Remote worker
pairing requires a trusted HTTPS certificate that matches its advertised
endpoint hostname; discovery alone never connects or authorizes a node.

Projects, sessions, runs, and settings are stored in SQLite at `~/.trussium/harness.db`. Set `TRUSSIUM_HARNESS_DB` to use another path. Back up that file if you need to preserve local history.

See the [self hosted deployment guide](docs/SELF_HOSTED_DEPLOYMENT.md) for a server setup and the [release signing guide](docs/RELEASE_SIGNING.md) for native release requirements.

## Desktop and releases

The desktop project is a Tauri app around the UI and bundles the Python Harness service and Rust MCP Sandbox worker for local use. Ollama and hosted model services remain separate.

The [latest stable release](https://github.com/trussiumhq/trussium-agent-harness/releases/latest) contains the native platform installers. Checksums and GitHub provenance help verify artifact integrity and build origin; they are not platform code signatures. The macOS PKG is not notarized, and the Windows MSI is published with an unsigned filename until platform signing is configured. [Unsigned desktop previews](https://github.com/trussiumhq/trussium-agent-harness/releases/tag/desktop-preview) remain separate from stable downloads.

## Checks

```bash
PYTHONPATH=src .venv/bin/python -m pip install pytest
PYTHONPATH=src .venv/bin/pytest -q
cd ui
npm run build
PYTHONPATH=../src npm run test:e2e
```

The Playwright test command starts the Python service on port 8787 if it is not already running.
