# Self-Hosted Deployment Guide

This guide covers deploying **Trussium Agent Harness** and its companion services on your own server or VM.

## Architecture & Ports

| Service | Default Port | Purpose |
| --- | --- | --- |
| `trussium-agent-harness` | `8787` | FastAPI backend, SQLite store, and React Web UI |
| `trussium-mcp-sandbox` | `8080` | Sandboxed filesystem/shell MCP tool server |
| `ollama` | `11434` | Local LLM & vision model runtime (optional if using cloud providers only) |

## Prerequisites

- **Python**: 3.12+ (with `uv` or `venv`) for the Harness service
- **Rust**: 1.86+ and Cargo for building the MCP Sandbox from source
- **Node.js**: 20+ (only needed if rebuilding `ui/` from source)
- **Ollama** (optional, for local models such as `qwen2.5-coder:7b` and `qwen3-vl:2b`)

## 1. Install & Build

```bash
git clone https://github.com/trussiumhq/trussium-agent-harness.git
cd trussium-agent-harness
uv venv .venv
uv pip install --python .venv/bin/python fastapi uvicorn httpx pydantic python-multipart websockets \
  git+https://github.com/trussiumhq/trussium-python.git

# Optional: rebuild the static UI bundle
cd ui && npm ci && npm run build && cd ..
```

## 2. Start the MCP Sandbox

```bash
git clone https://github.com/trussiumhq/trussium-mcp-sandbox.git
cd trussium-mcp-sandbox
cargo build --release --locked --manifest-path rust/Cargo.toml

WORKSPACE_ROOT=/path/to/your/workspace \
SANDBOX_NODE_ID=worker-1 \
MCP_SANDBOX_TOKEN=replace-with-a-unique-random-token \
SANDBOX_NODE_TOKEN=replace-with-the-same-token \
SANDBOX_FLEET_APPROVAL_SECRET=replace-with-a-unique-32-byte-or-longer-secret \
  rust/target/release/trussium-mcp-sandbox-rs
```

> [!IMPORTANT]
> The Rust Sandbox listens on `0.0.0.0:8080` by default. Keep it behind a trusted network boundary, use a unique bearer token and approval secret per node, and configure the same credentials when explicitly connecting it in **Settings → Fleet**. With a node ID and token configured, LAN mDNS advertising is enabled by default. Do not use the placeholder values above as production credentials.

## 3. Start Local Models (Optional)

```bash
ollama serve
ollama pull qwen2.5-coder:7b
ollama pull qwen3-vl:2b
```

## 4. Start Trussium Agent Harness

```bash
cd /path/to/trussium-agent-harness
TRUSSIUM_HARNESS_DB=/var/lib/trussium/harness.db \
  PYTHONPATH=src .venv/bin/uvicorn trussium_agent_harness.server:create_app \
  --factory --host 127.0.0.1 --port 8787
```

- Chat history, projects, and settings are stored in SQLite at `$TRUSSIUM_HARNESS_DB` (defaults to `~/.trussium/harness.db`).
- Back up this file or mount `/var/lib/trussium` on a persistent volume.

## 5. Configure Providers & Keys

You can configure provider credentials either via environment variables or in the UI under **Settings → Providers**:

- **Cloudflare Workers AI** (image generation & STT): `CF_ACCOUNT_ID`, `CF_API_TOKEN`
- **Google Gemini**: `GEMINI_API_KEY`
- **OpenAI / Anthropic**: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`

## 6. Reverse Proxy & TLS

Bind `trussium-agent-harness` to `127.0.0.1:8787` and terminate TLS in front of it with Caddy, Nginx, or a Cloudflare Tunnel. Example Caddyfile:

```caddyfile
agents.example.com {
    reverse_proxy 127.0.0.1:8787
}
```
## Downloading the latest build

Releases are published from version tags by GitHub Actions. Always use the
[latest release](https://github.com/trussiumhq/trussium-agent-harness/releases/latest)
instead of hard-coding a version. Each release includes:

- a source archive for running the harness locally;
- a hosted-UI archive (`.tar.gz` and `.zip`) containing the built UI and hosting configuration.

The hosted UI is platform-independent. The harness runtime is Python-based, so
install it from the source archive on macOS, Linux, or Windows with Python 3.12+
and the dependencies listed below.

Native installer signing and release setup is documented in
[RELEASE_SIGNING.md](RELEASE_SIGNING.md).

