from pathlib import Path
from typing import Self

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_service_health_uses_saved_local_sandbox_default(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.delenv("MCP_SANDBOX_URL", raising=False)

    class HealthyResponse:
        status_code = 200

    class HealthyClient:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, _url: str) -> HealthyResponse:
            return HealthyResponse()

    import trussium_agent_harness.server as server_module

    monkeypatch.setattr(server_module.httpx, "AsyncClient", HealthyClient)
    store = HarnessStore(db_path=tmp_path / "harness.db")

    with TestClient(create_app(store=store)) as client:
        response = client.get("/api/services/health")

    assert response.status_code == 200
    assert response.json() == {"ok": True, "issues": []}
    store.close()
