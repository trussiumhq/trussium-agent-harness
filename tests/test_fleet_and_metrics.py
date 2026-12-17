from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app


def test_fleet_nodes_crud_and_metrics(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet_nodes.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    app = create_app()
    client = TestClient(app)

    assert client.get("/api/nodes").json() == {"nodes": []}

    create_res = client.post(
        "/api/nodes",
        json={
            "node_id": "workstation-1",
            "mcp_url": "http://10.0.0.5:8080/v1/mcp",
            "mcp_token": "node-secret",
            "confirm_insecure_http": True,
            "tags": ["gpu"],
            "policy": "ask-first",
        },
    )
    assert create_res.status_code == 200
    assert create_res.json()["node"]["node_id"] == "workstation-1"

    # Verify persistence across app restarts
    app_reloaded = create_app()
    client_reloaded = TestClient(app_reloaded)
    assert len(client_reloaded.get("/api/nodes").json()["nodes"]) == 1

    health_res = client.get("/api/nodes/health")
    assert health_res.status_code == 200
    assert health_res.json()["nodes"][0]["online"] is False

    assert client.post("/api/nodes/scan", json={"hosts": ["127.0.0.1"]}).status_code == 405

    metrics_res = client.get("/metrics")
    assert metrics_res.status_code == 200
    assert "trussium_harness_up 1" in metrics_res.text
    assert "trussium_harness_fleet_nodes_total 1" in metrics_res.text
    assert 'trussium_harness_fleet_node_online{node_id="workstation-1"} 0' in metrics_res.text
    assert 'trussium_harness_fleet_node_last_seen_timestamp_seconds{node_id="workstation-1"} 0.000' in metrics_res.text
    assert 'trussium_harness_fleet_node_probe_duration_seconds_count{node_id="workstation-1"} 1' in metrics_res.text
    assert "node-secret" not in metrics_res.text
    assert "10.0.0.5" not in metrics_res.text

    del_res = client.delete("/api/nodes/workstation-1")
    assert del_res.status_code == 200
    assert client.get("/api/nodes").json() == {"nodes": []}
    assert 'node_id="workstation-1"' not in client.get("/metrics").text


def test_metrics_escape_node_id_labels(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet_nodes.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    client = TestClient(create_app())
    node_id = 'node"line\nbreak'
    response = client.post(
        "/api/nodes",
        json={
            "node_id": node_id,
            "mcp_url": "http://127.0.0.1:8080/v1/mcp",
            "mcp_token": "secret",
            "confirm_insecure_http": True,
        },
    )
    assert response.status_code == 200
    metrics = client.get("/metrics").text
    assert 'node_id="node\\"line\\nbreak"' in metrics
    assert "node_id=\"node\"line" not in metrics
    assert "secret" not in metrics


def test_fleet_registration_requires_and_redacts_node_credentials(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet_nodes.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    client = TestClient(create_app())
    body = {"node_id": "desk-1", "mcp_url": "http://127.0.0.1:8080/v1/mcp"}

    assert client.post("/api/nodes", json=body).status_code == 400
    approval_secret = "a" * 40
    response = client.post("/api/nodes", json={**body, "mcp_token": "secret", "approval_secret": approval_secret, "confirm_insecure_http": True})
    assert response.status_code == 200
    assert "mcp_token" not in response.json()["node"]
    assert "approval_secret" not in response.json()["node"]
    assert response.json()["node"]["approval_configured"] is True
    assert "mcp_token" not in client.get("/api/nodes").text
    assert approval_secret not in client.get("/api/nodes").text
    assert (tmp_path / "fleet_nodes.json").stat().st_mode & 0o777 == 0o600


def test_fleet_api_rejects_cross_origin_requests(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet_nodes.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    client = TestClient(create_app())
    response = client.get("/api/nodes", headers={"Origin": "https://attacker.example"})
    assert response.status_code == 403
    protected = client.post(
        "/api/runs/not-a-run/approve",
        json={"approved": True},
        headers={"Origin": "https://attacker.example"},
    )
    assert protected.status_code == 403
