# Self-Hosted Local Setup Guide (Open-Source)

When you download the **Trussium Agent Harness** desktop installer for your OS (macOS `.dmg`, Linux `.AppImage`/`.deb`, or Windows `.msi`/`.exe`) and want to run **everything locally on your own machine**, you need two local backend services running alongside the app:

1. **`trussium-mcp-sandbox`** (port `8080`) — executes file, shell, and browser tools in your workspace.
2. **`trussium serve`** (port `9000`) — routes requests to your local Ollama models and/or BYO cloud API keys.

---

## Prerequisites

- **Python 3.12+** and [`uv`](https://docs.astral.sh/uv/)
- **Git**
- *(Optional)* **[Ollama](https://ollama.com/)** if you want to run local open-source models (e.g. `ollama pull qwen2.5-coder:7b`).

---

## 1. Start `trussium-mcp-sandbox` (port `8080`)

Clone and start the MCP sandbox pointing at the workspace folder you want the agent to access:

### macOS / Linux
```bash
git clone https://github.com/trussiumhq/trussium-mcp-sandbox.git
cd trussium-mcp-sandbox
WORKSPACE_ROOT="$HOME/Projects" MCP_SANDBOX_TOKEN="local-dev-token" \
  uv run trussium-mcp-sandbox
```

### Windows (PowerShell)
```powershell
git clone https://github.com/trussiumhq/trussium-mcp-sandbox.git
cd trussium-mcp-sandbox
$env:WORKSPACE_ROOT = "$HOME\Projects"
$env:MCP_SANDBOX_TOKEN = "local-dev-token"
uv run trussium-mcp-sandbox
```

---

## 2. Start `trussium serve` (port `9000`)

Clone and start the Trussium runtime:

### macOS / Linux
```bash
git clone https://github.com/trussiumhq/trussium.git
cd trussium
uv sync
# Optional: set cloud API keys if using BYO cloud models
export GEMINI_API_KEY="your-key"
export TRUSSIUM_PROVIDER='{"name":"auto"}'
uv run trussium serve
```

### Windows (PowerShell)
```powershell
git clone https://github.com/trussiumhq/trussium.git
cd trussium
uv sync
$env:GEMINI_API_KEY = "your-key"
$env:TRUSSIUM_PROVIDER = '{"name":"auto"}'
uv run trussium serve
```

---

## 3. Connect the Desktop App (or Web UI)

1. Launch the **Trussium Agent Harness** desktop app you downloaded for your OS.
2. Open **Settings** and verify:
   - `TRUSSIUM_URL`: `http://127.0.0.1:9000`
   - `MCP_SANDBOX_URL`: `http://127.0.0.1:8080/v1/mcp`
   - `MCP_SANDBOX_TOKEN`: `local-dev-token` (matching step 1)
   - *(Optional)* Add your BYO API keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) and click **Save Settings**.
3. Select a model (e.g. `qwen2.5-coder:7b` via Ollama, or `auto`) and start a session.
