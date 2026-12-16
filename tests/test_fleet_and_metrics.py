from __future__ import annotations

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app


def test_fleet_nodes_crud_and_metrics() -> None:
    app = create_app()
    client = TestClient(app)

    assert client.get("/api/nodes").json() == {"nodes": []}

    create_res = client.post(
        "/api/nodes",
        json={
            "node_id": "workstation-1",
            "mcp_url": "http://10.0.0.5:8080/v1/mcp",
            "tags": ["gpu"],
            "policy": "ask-first",
        },
    )
    assert create_res.status_code == 200
    assert create_res.json()["node"]["node_id"] == "workstation-1"

    metrics_res = client.get("/metrics")
    assert metrics_res.status_code == 200
    assert "trussium_harness_up 1" in metrics_res.text
    assert "trussium_harness_fleet_nodes_total 1" in metrics_res.text

    del_res = client.delete("/api/nodes/workstation-1")
    assert del_res.status_code == 200
    assert client.get("/api/nodes").json() == {"nodes": []}
