# Trussium Agent Harness

<p align="center"><img src="https://raw.githubusercontent.com/trussiumhq/trussiumhq.github.io/main/content/assets/trussium-logo.svg" alt="Trussium logo" width="104"></p>

<p align="center"><strong>A local-first workspace for working with AI agents through Trussium.</strong></p>

<p align="center"><a href="https://docs.trussiumhq.com/agent-harness/">Trussium harness documentation</a> · <a href="https://trussiumhq.com/download">Downloads</a> · <a href="https://github.com/trussiumhq/trussium-agent-harness/releases">Releases</a></p>

Trussium Agent Harness is the chat and agent workspace for Trussium. It provides projects and sessions, model and provider settings, run progress, tool approvals, and a web UI. The Python service stores local data in SQLite and serves the built React UI. The Tauri project in `ui/src-tauri/` wraps that UI for desktop builds.

## What it provides

- A persistent workspace for projects, conversations, and run history.
- Model discovery and routing across configured cloud providers, local Ollama models, and the Trussium runtime.
- Optional image attachments, vision model selection, and rendered Markdown/code responses.
- Live run status, step and usage reporting, approval prompts, cancellation, and run detail history.
- A local MCP sandbox connection for filesystem and command tools, with approval behavior controlled by the harness and sandbox.
- Optional private-network fleet control: discover MCP Sandbox workstations on the local link using opt-in mDNS/DNS-SD, explicitly authenticate and connect a node, choose a run target, review remote approvals, and inspect node-bound Browser, Desktop, and Files capabilities. Discovery does not require internet and does not establish trust. Fleet setup and the current observability contract are documented in [Fleet computer use](docs/FLEET_AND_OBSERVABILITY.md).
- Browser based and Tauri desktop UI builds. The desktop wrapper connects to the harness service; it does not bundle the Python backend or model services.

The harness is the interaction and orchestration layer. The Trussium runtime performs model inference and policy controlled execution; MCP sandbox and Ollama are separate optional services.

Local model inference can take longer than hosted API calls, especially on CPU.
The runtime allows 180 seconds per non-streaming provider request by default.
The Harness waits up to 240 seconds for the runtime response; set
`TRUSSIUM_TIMEOUT_SECONDS` on the Harness service to change that client deadline.
When a request times out after reaching a provider, its final usage may be
unknown, so check runtime/provider health before retrying a tool operation.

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

The native desktop app is intentionally not bundled into the Python wheel.
DMG, MSI, AppImage, and DEB packages contain the desktop shell and are
platform-specific; install those from the [downloads page](https://trussiumhq.com/download).
Running `trussium desktop` opens that page. `trussium desktop install` can
download the latest stable installer for the current operating system, verify
it against the published SHA-256 manifest when available, and launch the
native installer. It never installs prerelease or unsigned preview artifacts.
Keeping the Python service and
desktop shell separate keeps `pip install` small and preserves the existing
self-hosted and local-runtime workflows.

For UI development, keep the Python service running and start Vite in another terminal:

```bash
cd ui
npm run dev
```

Vite proxies `/api` and `/health` to port 8787. `npm run build` writes the production UI to `src/trussium_agent_harness/static/` for the Python service to serve.

## Runtime and data

The harness can connect to a local Trussium runtime at
`http://127.0.0.1:9000`. Tool execution through the separately maintained
[Trussium MCP Sandbox](https://github.com/trussiumhq/trussium-mcp-sandbox) is
optional; when enabled, its default endpoint is
`http://127.0.0.1:8080/v1/mcp`. The harness does not install or start either
service. Start only the services you intend to use, or change their addresses
in Settings. Local Ollama models likewise require Ollama to be running and
configured as a provider. Cloud and bring-your-own-key providers are
configured in Settings.

### Tool-enabled setup

For chat and model-only workflows, the Harness can run without the MCP
Sandbox. Agent runs that use filesystem, shell, browser, or other MCP tools
require the Sandbox to be running separately. From the Sandbox repository:

```bash
mkdir -p workspace
MCP_SANDBOX_TOKEN=dev-sandbox-token docker compose up --build
```

Then set the MCP endpoint in Harness Settings to
`http://127.0.0.1:8080/v1/mcp` and configure the matching token. The Harness
does not install or start the Sandbox; approvals remain enforced by the
Harness and the Sandbox policy.

Projects, sessions, runs, and settings are stored in SQLite at `~/.trussium/harness.db`. Set `TRUSSIUM_HARNESS_DB` to use another path. Back up that file if you need to preserve local history.

See the [self hosted deployment guide](docs/SELF_HOSTED_DEPLOYMENT.md) for a server setup and the [release signing guide](docs/RELEASE_SIGNING.md) for native release requirements.

## Desktop and releases

The desktop project is a Tauri shell around the UI. It does not bundle the Python runtime, MCP sandbox, or Ollama. Connect it to a running local or cloud service before using those capabilities.

The [latest stable release](https://github.com/trussiumhq/trussium-agent-harness/releases/latest) contains source and hosted UI bundles and may include unsigned native installers. Checksums and GitHub provenance help verify artifact integrity and build origin; they are not platform code signatures. macOS installers are not notarized, and Windows is excluded from stable releases until SignPath signing is configured. [Unsigned desktop previews](https://github.com/trussiumhq/trussium-agent-harness/releases/tag/desktop-preview) remain separate from stable downloads.

## Checks

```bash
PYTHONPATH=src .venv/bin/python -m pip install pytest
PYTHONPATH=src .venv/bin/pytest -q
cd ui
npm run build
PYTHONPATH=../src npm run test:e2e
```

The Playwright test command starts the Python service on port 8787 if it is not already running.
