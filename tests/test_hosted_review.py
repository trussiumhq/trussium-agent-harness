from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_hosted_workspace_review_uses_cloud_session(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_CLOUD_API_URL", "https://cloud.example")
    monkeypatch.setenv("TRUSSIUM_CREDENTIALS_PATH", str(tmp_path / "credentials.json"))
    monkeypatch.setenv("TRUSSIUM_API_KEY", "fixture-cloud-session")
    real_async_client = httpx.AsyncClient

    def upstream(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "cloud.example"
        assert request.headers["Authorization"] == "Bearer fixture-cloud-session"
        assert request.method == "GET"
        if request.url.path == "/v1/sandboxes":
            return httpx.Response(200, json={"sandboxes": [{"sandbox_id": "sbx-fixture"}]})
        assert request.url.path == "/v1/sandboxes/sbx-fixture/review"
        if request.url.params:
            assert dict(request.url.params) == {"scope": "working", "path": "lib/space here.py"}
            return httpx.Response(200, json={"patch": "@@ -1 +1 @@\n-old\n+new", "limited": False})
        return httpx.Response(200, json={
            "branch": "main",
            "files": [{"scope": "working", "path": "lib/space here.py", "status": "M"}],
            "limited": False,
        })

    def client_with_transport(*args, **kwargs):
        return real_async_client(*args, transport=httpx.MockTransport(upstream), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client_with_transport)
    with TestClient(create_app(store=HarnessStore(tmp_path / "harness.sqlite"))) as client:
        assert client.get("/api/sandboxes").json()["sandboxes"] == [{"sandbox_id": "sbx-fixture"}]
        route = "/api/sandboxes/sbx-fixture/review"
        assert client.get(route).json()["files"][0]["status"] == "M"
        response = client.get(route, params={"scope": "working", "path": "lib/space here.py"})
        assert "+new" in response.json()["patch"]
        assert client.get(route, params={"scope": "working"}).status_code == 422
        assert client.get(route, headers={"Origin": "https://other.example"}).status_code == 403
        monkeypatch.delenv("TRUSSIUM_API_KEY")
        assert client.get(route).status_code == 401
