# Trussium Agent Harness

Local-first desktop and web agent harness for the **Trussium Cloud-Native AI Runtime**
(Linux, macOS, Windows, and Kubernetes), built on `trussium-sdk` (`trussium-python`)
and `trussium-mcp-sandbox`.

## Features

* **Local & Kubernetes Switching**: `--target local` defaults to `http://127.0.0.1:9000`
  and `http://127.0.0.1:8080/v1/mcp`; `--target kubernetes` defaults to in-cluster
  `trussium-system` services (overridable via `TRUSSIUM_URL` and `MCP_SANDBOX_URL`).
* **Per-Step Cloud/Local Model Routing**: Set `--coding-model` (e.g., local Ollama/vLLM)
  and `--vision-model` (e.g., Gemini or Claude) independently—when a `browser_screenshot`
  returns an image, subsequent steps route to `vision_model`.
* **Approval Policies**: `--approval prompt | auto | deny_side_effects` gates
  side-effecting tools (`write_file`, `edit_file`, `run_command`, `browser_click`,
  `browser_type`, `desktop_click`, `desktop_type`, `desktop_hotkey`,
  `desktop_scroll`, `app_focus`).

## Local Usage (Linux / macOS / Windows)

### Interactive Web UI (Projects, Folder Linking & Settings)

Start the local Harness UI server (SQLite-backed projects/settings + REST/SSE):

```bash
uv sync
uv run trussium-agent ui --host 127.0.0.1 --port 8787
```

Open `http://127.0.0.1:8787` to create persistent conversation sessions (`GET/POST /api/sessions`, `PATCH /api/sessions/{id}`, `GET /api/sessions/{id}/export`) and projects linked to local folders or
Kubernetes targets, delegate concurrent subtasks (`delegate_subagent` with optional `max_steps`, `allowed_tools`, and `POST /api/runs/{run_id}/subagents/{subagent_id}/cancel`) with live per-subagent model cards, configure `TRUSSIUM_URL`, `MCP_SANDBOX_URL`, `coding_model`,
`vision_model`, `fallback_model` (with `auto` role-based routing and
Workspace/Settings model dropdowns), `SCREENSHOT_MAX_DIM`, approve/deny side-effecting tools live,
monitor token and cost usage via the **Utilization Pill**, track conversation capacity with the **Context Window Meter**, switch appearance seamlessly with **OS Light/Dark Theme** support, and use the interactive **Internal Browser** panel (click-on-viewport, typing,
Back/Forward, **Live: On/Off** WebSocket CDP screencast stream, and **Take
Control / Resume Agent** takeover) backed by `trussium-mcp-sandbox`, with
per-agent model attribution (`Coding Agent`, `Vision Agent`, `Browser Agent`)
and automatic model discovery (`GET /api/models`).

Sessions are shown in collapsible groups keyed by project. Selecting a project
clears any session belonging to another project, while selecting a session also
switches the active project to that session's owner. This keeps the run scope
and conversation history aligned after refreshes and when projects contain many
sessions.

On the legacy runtime endpoint, the Harness makes one original model request
per logical model call. It may retry the same model once, after the original
one-second backoff, when the SDK confirms a connection or pool timeout before
dispatch. It does not retry an ambiguous timeout or sweep the discovered model
list. Catalog names do not establish tool or media compatibility. Auto can
still select the configured fallback as an initial model, but the Harness
does not dispatch it to retry a failed call. One unusable reply may receive a deliberate
same-model format correction when there is room in both the call and step budgets. Failed or
unconfirmed calls do not get guessed usage; runtime/provider-internal attempts
are outside the Harness limit and may be unknown.

### Native Desktop App (Tauri v2: `.dmg`, `.msi`/`.exe`, `.AppImage`/`.deb`)

The `desktop/` directory wraps the built `ui/` frontend in a Tauri v2 native shell
with a native OS directory picker (`tauri-plugin-dialog`) and automatic sidecar
startup/health check for `trussium-agent ui` on `127.0.0.1:8787`.

```bash
# Development (hot-reloads Vite UI + opens native Tauri window)
cd desktop && ../ui/node_modules/.bin/tauri dev

# Production installers (.dmg/.app on macOS, .msi/.exe on Windows, .AppImage/.deb on Linux)
cd desktop && ../ui/node_modules/.bin/tauri build
```

Built installers are written to `desktop/src-tauri/target/release/bundle/` (or `target/universal-apple-darwin/release/bundle/` for universal macOS builds). Tagged
releases (`v*`) also sync `desktop/src-tauri/tauri.conf.json` and `Cargo.toml`
versions to the release tag and build/attach a universal `.dmg` (Intel `x86_64` + Apple Silicon `arm64`), `.msi`, `.exe`,
`.AppImage`, `.deb`, and `SHA256SUMS-*.txt` files (with dot-normalized GitHub Release filenames) to GitHub Releases via
[release-desktop.yml](.github/workflows/release-desktop.yml).

Stable links that always resolve to the newest published desktop release are:

* macOS: `https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-macos-universal.dmg`
* Windows installer: `https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-windows-x64.msi`
* Windows portable: `https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-windows-x64.exe`
* Linux AppImage: `https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-linux-x64.AppImage`
* Linux Debian package: `https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-linux-x64.deb`

#### Optional Signing & Installer Verification

* **macOS Notarization Secrets** (optional): `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`.
* **Windows Code-Signing Secrets** (optional): `WINDOWS_CERTIFICATE` (base64 `.pfx`) and `WINDOWS_CERTIFICATE_PASSWORD`.
* **Verify Downloaded Installers**:
  * **macOS**: `shasum -a 256 -c SHA256SUMS-macOS.txt` and `spctl --assess --type open --context context:primary-signature --verbose Trussium.Agent.Harness_*.dmg`
  * **Windows (PowerShell)**: `Get-FileHash Trussium.Agent.Harness_* -Algorithm SHA256` and `Get-AuthenticodeSignature Trussium.Agent.Harness_*`
  * **Linux**: `sha256sum -c SHA256SUMS-Linux.txt`

### CLI Run

```bash
uv sync
MCP_SANDBOX_TOKEN=dev-sandbox-token uv run trussium-agent run \
  --target local \
  --coding-model qwen2.5-coder \
  --vision-model gemini-2.5-pro \
  --goal "Open https://example.com and summarize the page."
```

### Host-Native Desktop UI Mode (macOS / Linux / Windows)

Start `trussium-mcp-sandbox` directly on the host (with `DESKTOP_BACKEND=macos`,
`linux-x11`, `linux-wayland`, or `windows`) and run the harness with `--approval prompt`
so native desktop clicks, keystrokes, and app launches require confirmation. On
macOS, grant Screen Recording and Accessibility permissions to the host server.

## Kubernetes Usage

See [deploy/kubernetes.yaml](deploy/kubernetes.yaml) for a non-root `Job` connecting
to `trussium.trussium-system.svc.cluster.local:9000` and `trussium-mcp-sandbox`.

## Local End-to-End Smoke Verification

1. Start `trussium-mcp-sandbox` on port `8080`:

   ```bash
   WORKSPACE_ROOT=/tmp/trussium-smoke MCP_SANDBOX_TOKEN=smoke-token \
     uv --directory ../trussium-mcp-sandbox run trussium-mcp-sandbox
   ```

2. Start `trussium` on port `9000` (`trussium serve`).
3. Run the harness against both local services:

   ```bash
   TRUSSIUM_URL=http://127.0.0.1:9000 \
   MCP_SANDBOX_URL=http://127.0.0.1:8080/v1/mcp \
   MCP_SANDBOX_TOKEN=smoke-token \
   uv run trussium-agent run --target local --approval prompt \
     --goal "Write hello.txt and verify the workspace."
   ```

An automated localhost HTTP smoke test (`tests/test_e2e_smoke.py`) is also
included in the test suite.

The compiled UI has a browser acceptance fixture covering the workbench empty
state, responsive/narrow layout, sidebar visibility, scope controls, and
contrast. Locally it can be run with a Chromium binary:

```bash
build_dir="$(mktemp -d)"
node ui/node_modules/vite/bin/vite.js build ui --outDir "$build_dir"
CHROME_BIN="/path/to/chromium" node ui/tests/workbench-empty-state.browser.mjs "$build_dir"
```

The same check runs in CI after installing Chromium.

## Sessions & Cross-Session Context

See also: [Self-Hosted Local Setup Guide](docs/SELF_HOSTED_LOCAL_SETUP.md) for running `trussium-mcp-sandbox` and `trussium serve` locally with the OS desktop builds.

Sessions provide multi-turn conversation history, context isolation between tasks, and resumable transcripts:

- **Session isolation**: Each session (`POST /api/sessions`) stores its own messages (`GET /api/sessions/{session_id}/messages`). Starting a new session keeps a new task from inheriting large token histories from earlier tasks.
- **Project memory**: Store persistent notes/context per project (`GET /api/projects/{project_id}/memory`, `PUT /api/projects/{project_id}/memory`). Non-empty project memory is automatically injected into new runs for that project.
- **Session forking**: Continue from an existing session without carrying all raw tokens by calling `POST /api/sessions/{session_id}/fork`, which creates a new session seeded with a compact summary of the source session's recent messages.

## Development

```bash
uv sync
uv run ruff check src tests
uv run mypy src tests
uv run pytest
```
