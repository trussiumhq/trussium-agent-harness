# Trussium Agent Harness

Trussium Agent Harness is the chat and agent workspace for Trussium. It provides projects and sessions, model and provider settings, run progress, tool approvals, and a web UI. The Python service stores local data in SQLite and serves the built React UI. The Tauri project in `ui/src-tauri/` wraps that UI for desktop builds.

## Run from source

You need Python 3.12+ and Node.js 20+. From the repository root:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install fastapi uvicorn httpx pydantic python-multipart websockets \
  git+https://github.com/trussiumhq/trussium-python.git
cd ui
npm ci
npm run build
cd ..
PYTHONPATH=src .venv/bin/uvicorn trussium_agent_harness.server:create_app \
  --factory --host 127.0.0.1 --port 8787
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787). The health endpoint is `/health/live`. On Windows, use the equivalent `.venv\Scripts\python.exe` and `.venv\Scripts\uvicorn.exe` paths and set `PYTHONPATH` to `src` in your shell.

For UI development, keep the Python service running and start Vite in another terminal:

```bash
cd ui
npm run dev
```

Vite proxies `/api` and `/health` to port 8787. `npm run build` writes the production UI to `src/trussium_agent_harness/static/` for the Python service to serve.

## Runtime and data

The harness defaults to the local Trussium runtime at `http://127.0.0.1:9000` and the MCP sandbox at `http://127.0.0.1:8080/v1/mcp`. Start the services you intend to use, or change their addresses in Settings. Local Ollama models require Ollama to be running and configured as a provider. Cloud and bring your own key providers are configured in Settings.

Projects, sessions, runs, and settings are stored in SQLite at `~/.trussium/harness.db`. Set `TRUSSIUM_HARNESS_DB` to use another path. Back up that file if you need to preserve local history.

See the [self hosted deployment guide](docs/SELF_HOSTED_DEPLOYMENT.md) for a server setup and the [release signing guide](docs/RELEASE_SIGNING.md) for native release requirements.

## Desktop and releases

The desktop project is a Tauri shell around the UI. It does not bundle the Python runtime, MCP sandbox, or Ollama. Connect it to a running local or cloud service before using those capabilities.

The [latest stable release](https://github.com/trussiumhq/trussium-agent-harness/releases/latest) contains source and hosted UI bundles. Native installers are published as stable downloads only after signing and verification. [Unsigned desktop previews](https://github.com/trussiumhq/trussium-agent-harness/releases/tag/desktop-preview) are for testing and are kept separate from stable downloads.

## Checks

```bash
PYTHONPATH=src .venv/bin/python -m pip install pytest
PYTHONPATH=src .venv/bin/pytest -q
cd ui
npm run build
PYTHONPATH=../src npm run test:e2e
```

The Playwright test command starts the Python service on port 8787 if it is not already running.
