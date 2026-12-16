# Fleet Control & Self-Hosted Observability

## 1. Hub-and-Spoke Fleet Control
Run `trussium` + `trussium-agent-harness` on your primary GPU/CPU workstation (the hub), and run `trussium-mcp-sandbox` on each remote workstation:

```bash
SANDBOX_NODE_ID=gpu-worker-1 \
SANDBOX_NODE_TAGS=gpu,linux \
SANDBOX_NODE_POLICY=ask-first \
SANDBOX_NODE_TOKEN=your-node-token \
trussium-mcp-sandbox
```

Register nodes via `POST /api/nodes`:
```json
{
  "node_id": "gpu-worker-1",
  "mcp_url": "http://100.x.y.z:8080/v1/mcp",
  "tags": ["gpu", "linux"],
  "policy": "ask-first"
}
```

## 2. Self-Hosted Observability (Prometheus + Tempo + Grafana)
Start the lightweight observability stack on your hub machine:

```bash
docker compose -f docker-compose.observability.yml up -d
```

- **Prometheus**: `http://localhost:9090` (scrapes `/metrics` on `:8787` and `:8080`)
- **Tempo**: `http://localhost:3200` (OTLP gRPC on `:4317`, HTTP on `:4318`)
- **Grafana**: `http://localhost:3000`
