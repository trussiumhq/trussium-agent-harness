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


def test_tauri_localhost_origins_are_allowed_by_protect_fleet_api(monkeypatch, tmp_path) -> None:
    monkeypatch.delenv("TRUSSIUM_HARNESS_UI_ORIGINS", raising=False)
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    with TestClient(create_app()) as client:
        for origin in ("http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"):
            resp = client.get("/api/nodes", headers={"Origin": origin})
            assert resp.status_code == 200
        blocked = client.get("/api/nodes", headers={"Origin": "https://evil.example"})
        assert blocked.status_code == 403


def test_update_policy_preserves_in_flight_update_attempt(monkeypatch, tmp_path) -> None:
    fleet_file = tmp_path / "fleet.json"
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_file))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    with TestClient(create_app()) as client:
        client.post("/api/nodes", json={
            "node_id": "worker-inflight",
            "mcp_url": "https://worker-inflight.local:8443/v1/mcp",
            "mcp_token": "n" * 40,
            "approval_secret": "s" * 40,
        })
        data = json.loads(fleet_file.read_text(encoding="utf-8"))
        data["worker-inflight"]["update_attempt"] = {"state": "downloading", "version": "1.2.3"}
        fleet_file.write_text(json.dumps(data), encoding="utf-8")

    with TestClient(create_app()) as client:
        updated = client.put("/api/nodes/worker-inflight/updates/policy", json={"mode": "automatic"})
        assert updated.status_code == 200
        assert updated.json()["last_attempt"] == {"state": "downloading", "version": "1.2.3"}

    persisted = json.loads(fleet_file.read_text(encoding="utf-8"))
    assert persisted["worker-inflight"]["update_attempt"] == {"state": "downloading", "version": "1.2.3"}

    # Once attempt is finished, policy change clears it as before.
    persisted["worker-inflight"]["update_attempt"] = {"state": "failed", "version": "1.2.3"}
    fleet_file.write_text(json.dumps(persisted), encoding="utf-8")
    with TestClient(create_app()) as client:
        updated = client.put("/api/nodes/worker-inflight/updates/policy", json={"mode": "manual"})
        assert updated.status_code == 200
        assert updated.json()["last_attempt"] is None


def test_fleet_node_start_update_negative_paths(monkeypatch, tmp_path) -> None:
    import hashlib
    import trussium_agent_harness.server as server_mod

    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    def make_client(status_payload: dict, release_payload: dict | None = None, manifest_bytes: bytes = b"", artifact_bytes: bytes = b""):
        class FakeStreamResp:
            def __init__(self, status_code: int, body: bytes):
                self.status_code = status_code
                self.headers = {}
                self._body = body

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def aiter_bytes(self):
                yield self._body

        class FakeAsyncClient:
            def __init__(self, **_kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            def stream(self, method: str, url: str, **_kwargs):
                if url.endswith("/v1/updates/status"):
                    return FakeStreamResp(200, json.dumps(status_payload).encode())
                if "api.github.com" in url:
                    return FakeStreamResp(200, json.dumps(release_payload or {}).encode())
                if "update-manifest-" in url:
                    return FakeStreamResp(200, manifest_bytes)
                if "update-artifact-" in url:
                    return FakeStreamResp(200, artifact_bytes)
                if url.endswith("/v1/updates"):
                    return FakeStreamResp(202, b"{}")
                raise AssertionError(f"Unexpected request: {method} {url}")

        return FakeAsyncClient

    def make_release(version: str, label: str = "linux-x86_64", artifact: str = "update-artifact-linux-x86_64"):
        tag = f"v{version}"
        return {
            "tag_name": tag,
            "assets": [
                {
                    "name": f"update-manifest-{label}.json",
                    "browser_download_url": f"https://github.com/trussiumhq/trussium-mcp-sandbox/releases/download/{tag}/update-manifest-{label}.json",
                },
                {
                    "name": artifact,
                    "browser_download_url": f"https://github.com/trussiumhq/trussium-mcp-sandbox/releases/download/{tag}/{artifact}",
                },
            ],
        }

    with TestClient(create_app()) as client:
        client.post("/api/nodes", json={
            "node_id": "worker-neg",
            "mcp_url": "https://worker-neg.local:8443/v1/mcp",
            "mcp_token": "n" * 40,
            "approval_secret": "s" * 40,
        })

        # 1. remote_activation != "available"
        monkeypatch.setattr(server_mod.httpx, "AsyncClient", make_client({
            "node_id": "worker-neg", "remote_activation": "unavailable", "state": "idle", "target": "linux-x86_64", "version": "0.1.0",
        }))
        resp = client.post("/api/nodes/worker-neg/updates", json={"confirm": True})
        assert resp.status_code == 501

        # 2. wrong/unsupported platform target
        monkeypatch.setattr(server_mod.httpx, "AsyncClient", make_client({
            "node_id": "worker-neg", "remote_activation": "available", "state": "idle", "target": "freebsd-arm64", "version": "0.1.0",
        }))
        resp = client.post("/api/nodes/worker-neg/updates", json={"confirm": True})
        assert resp.status_code == 400

        # 3. old/same version
        artifact_data = b"binary-bytes"
        manifest_body = json.dumps({
            "schema": 1, "target": "linux-x86_64", "artifact_name": "update-artifact-linux-x86_64",
            "version": "1.0.0", "size": len(artifact_data), "sha256": hashlib.sha256(artifact_data).hexdigest(),
        })
        manifest_env = json.dumps({"manifest": manifest_body}).encode()
        monkeypatch.setattr(server_mod.httpx, "AsyncClient", make_client(
            {"node_id": "worker-neg", "remote_activation": "available", "state": "idle", "target": "linux-x86_64", "version": "1.0.0"},
            release_payload=make_release("1.0.0"),
            manifest_bytes=manifest_env,
            artifact_bytes=artifact_data,
        ))
        resp = client.post("/api/nodes/worker-neg/updates", json={"confirm": True})
        assert resp.status_code == 409

        # 4. tampered digest
        tampered_manifest_body = json.dumps({
            "schema": 1, "target": "linux-x86_64", "artifact_name": "update-artifact-linux-x86_64",
            "version": "1.1.0", "size": len(artifact_data), "sha256": "0" * 64,
        })
        tampered_env = json.dumps({"manifest": tampered_manifest_body}).encode()
        monkeypatch.setattr(server_mod.httpx, "AsyncClient", make_client(
            {"node_id": "worker-neg", "remote_activation": "available", "state": "idle", "target": "linux-x86_64", "version": "1.0.0"},
            release_payload=make_release("1.1.0"),
            manifest_bytes=tampered_env,
            artifact_bytes=artifact_data,
        ))
        resp = client.post("/api/nodes/worker-neg/updates", json={"confirm": True})
        assert resp.status_code == 502
        assert "digest" in resp.json()["detail"]
