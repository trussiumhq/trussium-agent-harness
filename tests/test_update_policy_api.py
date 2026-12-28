from __future__ import annotations

import json

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app


def test_update_policy_defaults_to_manual_and_persists(monkeypatch, tmp_path) -> None:
    fleet_file = tmp_path / "fleet.json"
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_file))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    with TestClient(create_app()) as client:
        response = client.post("/api/nodes", json={
            "node_id": "worker-policy",
            "mcp_url": "https://worker-policy.local:8443/v1/mcp",
            "mcp_token": "n" * 40,
            "approval_secret": "s" * 40,
        })
        assert response.status_code == 200

        default = client.get("/api/nodes/worker-policy/updates/policy")
        assert default.status_code == 200
        assert default.json()["policy"]["mode"] == "manual"

        updated = client.put(
            "/api/nodes/worker-policy/updates/policy",
            json={"mode": "maintenance_window", "timezone": "UTC", "start": "01:00", "end": "02:00"},
        )
        assert updated.status_code == 200
        assert updated.json()["policy"] == {
            "mode": "maintenance_window",
            "timezone": "UTC",
            "start": "01:00",
            "end": "02:00",
        }

    persisted = json.loads(fleet_file.read_text(encoding="utf-8"))
    assert persisted["worker-policy"]["update_policy"]["mode"] == "maintenance_window"

    with TestClient(create_app()) as client:
        loaded = client.get("/api/nodes/worker-policy/updates/policy")
        assert loaded.status_code == 200
        assert loaded.json()["policy"]["timezone"] == "UTC"


def test_update_policy_rejects_invalid_maintenance_window(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    with TestClient(create_app()) as client:
        client.post("/api/nodes", json={
            "node_id": "worker-policy",
            "mcp_url": "https://worker-policy.local:8443/v1/mcp",
            "mcp_token": "n" * 40,
            "approval_secret": "s" * 40,
        })
        response = client.put(
            "/api/nodes/worker-policy/updates/policy",
            json={"mode": "maintenance_window", "timezone": "Not/AZone", "start": "01:00", "end": "02:00"},
        )
    assert response.status_code == 422
    assert "IANA timezone" in response.json()["detail"]

def test_automatic_policy_requires_verified_https(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    with TestClient(create_app()) as client:
        registered = client.post("/api/nodes", json={
            "node_id": "worker-http",
            "mcp_url": "http://worker-http.local:8080/v1/mcp",
            "mcp_token": "n" * 40,
            "confirm_insecure_http": True,
        })
        assert registered.status_code == 200
        response = client.put(
            "/api/nodes/worker-http/updates/policy",
            json={"mode": "automatic"},
        )
    assert response.status_code == 409
    assert "verified HTTPS" in response.json()["detail"]
