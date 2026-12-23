import json
from pathlib import Path
from threading import Event

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import pytest

from trussium_agent_harness.server import create_app
from trussium_agent_harness.config import DEFAULT_CLOUD_SANDBOX_URL, DEFAULT_CLOUD_TRUSSIUM_URL
from trussium_agent_harness.loop import AgentRunResult
from trussium_agent_harness.store import HarnessStore


def test_settings_api_redacts_secrets_but_preserves_and_clears_them_explicitly(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    store.update_settings(store.get_settings().model_copy(update={
        "mcp_sandbox_token": "sandbox-secret",
        "gemini_api_key": "gemini-secret",
        "openai_api_key": "openai-secret",
        "anthropic_api_key": "anthropic-secret",
        "cf_api_token": "cloudflare-secret",
    }))
    client = TestClient(create_app(store=store))

    response = client.get("/api/settings")
    body = response.json()
    assert response.status_code == 200
    assert body["mcp_sandbox_token_configured"] is True
    assert body["gemini_api_key_configured"] is True
    assert body["openai_api_key_configured"] is True
    assert body["anthropic_api_key_configured"] is True
    assert body["cf_api_token_configured"] is True
    for secret in ("sandbox-secret", "gemini-secret", "openai-secret", "anthropic-secret", "cloudflare-secret"):
        assert secret not in response.text

    # An unrelated partial update must preserve secrets without echoing them.
    response = client.put("/api/settings", json={"coding_model": "test-model"})
    assert response.status_code == 200
    assert response.json()["gemini_api_key_configured"] is True
    assert store.get_settings().gemini_api_key == "gemini-secret"

    response = client.put("/api/settings", json={"clear_secret_fields": ["gemini_api_key"]})
    assert response.status_code == 200
    assert response.json()["gemini_api_key_configured"] is False
    assert store.get_settings().gemini_api_key == ""


def test_project_surface_and_lessons_endpoints(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    app = create_app(store=store)
    client = TestClient(app)
    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir)})
    assert created.status_code == 201
    project_id = created.json()["id"]

    res = client.get(f"/api/projects/{project_id}/surface")
    assert res.status_code == 200
    assert res.json() == {
        "project_id": project_id,
        "instructions": "",
        "guardrails": "",
        "lessons": "",
    }

    res = client.put(
        f"/api/projects/{project_id}/surface",
        json={"instructions": "Use pytest.", "guardrails": "Never skip tests."},
    )
    assert res.status_code == 200
    assert res.json()["instructions"] == "Use pytest."
    assert res.json()["guardrails"] == "Never skip tests."

    res = client.post(
        f"/api/projects/{project_id}/lessons",
        json={"lesson": "Always run playwright after UI edits."},
    )
    assert res.status_code == 201
    assert "Always run playwright after UI edits." in res.json()["lessons"]

    # Missing project returns 404
    assert client.get("/api/projects/missing/surface").status_code == 404
    assert client.put("/api/projects/missing/surface", json={"instructions": "x"}).status_code == 404
    assert client.post("/api/projects/missing/lessons", json={"lesson": "x"}).status_code == 404


def test_trace_refine_endpoint(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    app = create_app(store=store)
    client = TestClient(app)

    refine_res = client.post(
        "/api/trace/refine",
        json={
            "status": "failed",
            "steps": 1,
            "final_answer": "",
            "events": [{"type": "error", "message": "Missing test"}],
        },
    )
    assert refine_res.status_code == 200
    assert refine_res.json()["proposal"] is not None


def test_services_health_uses_saved_sandbox_url_when_environment_is_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from trussium_agent_harness import server

    store = HarnessStore(db_path=tmp_path / "harness.db")
    store.update_settings(
        store.get_settings().model_copy(
            update={"mcp_sandbox_url": "http://worker-1.local:8080/v1/mcp"}
        )
    )
    monkeypatch.setenv("MCP_SANDBOX_URL", "")
    checked_urls: list[str] = []

    class FakeResponse:
        status_code = 200

    class FakeAsyncClient:
        def __init__(self, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> "FakeAsyncClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, url: str) -> FakeResponse:
            checked_urls.append(url)
            return FakeResponse()

    monkeypatch.setattr(server.httpx, "AsyncClient", FakeAsyncClient)
    response = TestClient(create_app(store=store)).get("/api/services/health")

    assert response.status_code == 200
    assert response.json() == {"ok": True, "issues": []}
    assert "http://worker-1.local:8080/health/live" in checked_urls


def test_start_run_injects_harness_surface_into_system_prompt(tmp_path: Path) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    captured: dict[str, str] = {}

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(
            self, _goal: str, history: object = None, system_prompt: str = ""
        ) -> AgentRunResult:
            captured["system_prompt"] = system_prompt
            return AgentRunResult(status="finished", steps=1, final_answer="ok")

        def close(self) -> None:
            pass

    def fake_factory(_config: object, _prompt_fn: object, _emit: object) -> FakeHarness:
        return FakeHarness()

    app = create_app(store=store, harness_factory=fake_factory)
    client = TestClient(app)

    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir)})
    assert created.status_code == 201
    project_id = created.json()["id"]

    put_res = client.put(
        f"/api/projects/{project_id}/surface",
        json={
            "instructions": "Always run pytest.",
            "guardrails": "Never skip failing tests.",
            "lessons": "- Check static build before push.",
        },
    )
    assert put_res.status_code == 200

    run_res = client.post(
        "/api/runs",
        json={"goal": "Verify surface injection", "project_id": project_id},
    )
    assert run_res.status_code == 201

    import time

    for _ in range(50):
        if "system_prompt" in captured:
            break
        time.sleep(0.02)

    prompt = captured.get("system_prompt", "")
    assert "Project instructions:\nAlways run pytest." in prompt
    assert "Project guardrails:\nNever skip failing tests." in prompt
    assert "Project lessons:\n- Check static build before push." in prompt


def test_run_target_override_routes_without_changing_project(tmp_path: Path, monkeypatch) -> None:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    observed = Event()
    runtime_urls: list[str] = []
    sandbox_urls: list[str] = []
    sandbox_tokens: list[str] = []
    runtime_api_keys: list[str | None] = []

    # Local service configuration must not leak into a Cloud run. The local
    # Runtime and Sandbox may be configured to use another host entirely.
    store.update_settings(store.get_settings().model_copy(update={
        "trussium_url": "http://local-runtime.test:9000",
        "mcp_sandbox_url": "http://local-sandbox.test:8080/v1/mcp",
        "mcp_sandbox_token": "local-sandbox-token",
    }))

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None:
            pass

        def set_cancel_checker(self, _checker: object) -> None:
            pass

        def set_subagent_cancel_checker(self, _checker: object) -> None:
            pass

        def run(self, _goal: str, history: object = None, system_prompt: str = "") -> AgentRunResult:
            return AgentRunResult(status="finished", steps=1, final_answer="ok")

        def close(self) -> None:
            pass

    def fake_factory(config: object, _prompt_fn: object, _emit: object) -> FakeHarness:
        runtime_urls.append(config.trussium_url)  # type: ignore[attr-defined]
        sandbox_urls.append(config.mcp_sandbox_url)  # type: ignore[attr-defined]
        sandbox_tokens.append(config.mcp_sandbox_token)  # type: ignore[attr-defined]
        runtime_api_keys.append(config.trussium_api_key)  # type: ignore[attr-defined]
        observed.set()
        return FakeHarness()

    monkeypatch.setenv("TRUSSIUM_CREDENTIALS_PATH", str(tmp_path / "credentials.json"))
    client = TestClient(create_app(store=store, harness_factory=fake_factory))
    logged_in = client.post("/api/auth/login", json={"token": "test-cloud-auth", "email": "user@example.test"})
    assert logged_in.status_code == 200
    assert logged_in.json()["cloud_url"] == DEFAULT_CLOUD_TRUSSIUM_URL
    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir), "target": "local"})
    project_id = created.json()["id"]

    response = client.post("/api/runs", json={"goal": "Check route", "project_id": project_id, "target": "cloud"})
    assert response.status_code == 201
    assert observed.wait(2)
    assert runtime_urls == [DEFAULT_CLOUD_TRUSSIUM_URL]
    assert sandbox_urls == [DEFAULT_CLOUD_SANDBOX_URL]
    assert sandbox_tokens == ["test-cloud-auth"]
    assert runtime_api_keys == ["test-cloud-auth"]

    local_response = client.post(
        "/api/runs",
        json={"goal": "Check local route", "project_id": project_id, "target": "local"},
    )
    assert local_response.status_code == 201
    assert runtime_urls == [DEFAULT_CLOUD_TRUSSIUM_URL, "http://local-runtime.test:9000"]
    assert sandbox_urls == [DEFAULT_CLOUD_SANDBOX_URL, "http://local-sandbox.test:8080/v1/mcp"]
    assert sandbox_tokens == ["test-cloud-auth", "local-sandbox-token"]
    assert runtime_api_keys == ["test-cloud-auth", None]
    assert store.get_project(project_id).target == "local"  # type: ignore[union-attr]
    assert client.post("/api/runs", json={"goal": "Check route", "target": "invalid"}).status_code == 422
    assert client.post("/api/auth/logout").json()["signed_in"] is False
    assert client.get("/api/auth/status").json()["signed_in"] is False


def test_cloud_run_requires_cloud_login(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TRUSSIUM_CREDENTIALS_PATH", str(tmp_path / "credentials.json"))
    client = TestClient(create_app(store=HarnessStore(tmp_path / "harness.db")))

    response = client.post("/api/runs", json={"goal": "Run in the cloud", "target": "cloud"})

    assert response.status_code == 401
    assert "Sign in" in response.json()["detail"]


def test_targeted_run_uses_explicit_node_without_changing_runtime(tmp_path: Path, monkeypatch) -> None:
    import json
    import trussium_agent_harness.server as server_module

    store = HarnessStore(db_path=tmp_path / "harness.db")
    fleet_path = tmp_path / "fleet_nodes.json"
    fleet_path.write_text(json.dumps({"worker-a": {
        "node_id": "worker-a", "mcp_url": "http://100.64.0.10:8080/v1/mcp",
        "mcp_token": "node-secret", "online": True, "tags": ["linux"],
    }}))
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_path))
    observed = Event()
    configs: list[object] = []

    async def no_models(*_args: object, **_kwargs: object) -> object:
        from trussium_agent_harness.model_discovery import ModelCatalog
        return ModelCatalog(models=(), context_limits=(), cacheable=False)

    monkeypatch.setattr(server_module.ModelDiscoveryCache, "get", no_models)
    auth_headers: list[dict[str, str]] = []

    class NodeResponse:
        status_code = 200
        def json(self) -> dict[str, object]:
            return {"node_id": "worker-a", "os": "linux", "capabilities": ["files", "browser"]}

    class FakeAsyncClient:
        def __init__(self, **_kwargs: object) -> None: pass
        async def __aenter__(self) -> "FakeAsyncClient": return self
        async def __aexit__(self, *_args: object) -> None: pass
        async def get(self, _url: str, *, headers: dict[str, str]) -> NodeResponse:
            auth_headers.append(headers)
            return NodeResponse()

    monkeypatch.setattr(server_module.httpx, "AsyncClient", FakeAsyncClient)

    class FakeHarness:
        def set_pause_hook(self, _hook: object) -> None: pass
        def set_cancel_checker(self, _checker: object) -> None: pass
        def set_subagent_cancel_checker(self, _checker: object) -> None: pass
        def run(self, _goal: str, history: object = None, system_prompt: str = "") -> AgentRunResult:
            return AgentRunResult(status="finished", steps=1, final_answer="ok")
        def close(self) -> None: pass

    def fake_factory(config: object, _prompt_fn: object, emit: object) -> FakeHarness:
        configs.append(config)
        emit({"type": "tool_executed", "tool": "browser_screenshot"})  # type: ignore[operator]
        observed.set()
        return FakeHarness()

    client = TestClient(create_app(store=store, harness_factory=fake_factory))
    response = client.post("/api/runs", json={"goal": "Check target", "node_id": "worker-a"})
    assert response.status_code == 201
    assert observed.wait(2)
    assert configs[0].trussium_url == store.get_settings().trussium_url  # type: ignore[attr-defined]
    assert configs[0].mcp_sandbox_url == "http://100.64.0.10:8080/v1/mcp"  # type: ignore[attr-defined]
    assert configs[0].mcp_sandbox_token == "node-secret"  # type: ignore[attr-defined]
    assert auth_headers == [{"Authorization": "Bearer node-secret"}]
    assert response.json()["node_id"] == "worker-a"
    assert store.list_runs()[0].node_id == "worker-a"
    events = client.get(f"/api/runs/{response.json()['id']}/events").text
    assert '"node_id": "worker-a"' in events


def test_targeted_run_rejects_offline_node_without_fallback(tmp_path: Path, monkeypatch) -> None:
    import json
    fleet_path = tmp_path / "fleet_nodes.json"
    fleet_path.write_text(json.dumps({"worker-a": {
        "node_id": "worker-a", "mcp_url": "http://100.64.0.10:8080/v1/mcp",
        "mcp_token": "node-secret", "online": False,
    }}))
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_path))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))
    response = TestClient(create_app()).post("/api/runs", json={"goal": "Do not switch nodes", "node_id": "worker-a"})
    assert response.status_code == 409
    assert response.json()["detail"] == "fleet_node_offline"


def test_browser_stream_forwards_token_in_header_without_url_query(
    tmp_path: Path, monkeypatch
) -> None:
    from trussium_agent_harness import server

    store = HarnessStore(db_path=tmp_path / "harness.db")
    settings = store.get_settings().model_copy(
        update={
            "mcp_sandbox_url": "https://sandbox.internal/v1/mcp",
            "mcp_sandbox_token": "node-secret",
        }
    )
    store.update_settings(settings)
    captured: dict[str, object] = {}

    class FakeUpstream:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        def __aiter__(self):
            async def frames():
                yield '{"media_type":"image/png","data":"aGVsbG8="}'

            return frames()

    def fake_connect(url: str, **kwargs):
        captured["url"] = url
        captured.update(kwargs)
        return FakeUpstream()

    monkeypatch.setattr(server.websockets, "connect", fake_connect)
    client = TestClient(create_app(store=store))

    with client.websocket_connect(
        "/api/browser/stream", headers={"origin": "http://testserver"}
    ) as ws:
        assert ws.receive_text() == '{"media_type":"image/png","data":"aGVsbG8="}'

    assert captured["url"] == "wss://sandbox.internal/v1/browser/stream"
    assert "node-secret" not in str(captured["url"])
    assert captured["additional_headers"] == {"Authorization": "Bearer node-secret"}


def test_browser_stream_rejects_untrusted_origin(tmp_path: Path) -> None:
    client = TestClient(create_app(store=HarnessStore(db_path=tmp_path / "harness.db")))

    with pytest.raises(WebSocketDisconnect) as disconnected:
        with client.websocket_connect(
            "/api/browser/stream", headers={"origin": "https://attacker.example"}
        ):
            pass

    assert disconnected.value.code == 1008


def test_browser_stream_screenshot_fallback_stays_on_selected_node(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from trussium_agent_harness import server

    fleet_path = tmp_path / "fleet_nodes.json"
    fleet_path.write_text(
        json.dumps(
            {
                "node-b": {
                    "node_id": "node-b",
                    "mcp_url": "http://node-b.internal:8080/v1/mcp",
                    "mcp_token": "node-b-secret",
                    "online": True,
                    "capabilities": ["browser"],
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_path))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    requests: list[tuple[str, str, str]] = []

    class FakeSandbox:
        def __init__(self, url: str, token: str) -> None:
            requests.append((url, token, ""))

        def call_tool(self, name: str, _arguments: dict[str, object]) -> dict[str, object]:
            requests[-1] = (requests[-1][0], requests[-1][1], name)
            return {
                "isError": False,
                "structuredContent": {
                    "url": "https://node-b.example/current",
                    "data": "aGVsbG8=",
                    "media_type": "image/png",
                },
            }

        def close(self) -> None:
            return

    class FailedUpstream:
        async def __aenter__(self):
            raise OSError("live stream unavailable")

        async def __aexit__(self, *_args):
            return None

    monkeypatch.setattr(
        server.websockets, "connect", lambda *_args, **_kwargs: FailedUpstream()
    )
    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store, sandbox_factory=FakeSandbox))

    with client.websocket_connect("/api/browser/stream?node_id=node-b") as ws:
        frame = ws.receive_json()
        assert frame == {
            "media_type": "image/png",
            "data": "aGVsbG8=",
            "url": "https://node-b.example/current",
        }

    assert requests == [
        ("http://node-b.internal:8080/v1/mcp", "node-b-secret", "browser_screenshot")
    ]


def test_browser_stream_closes_when_screenshot_fallback_is_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from trussium_agent_harness import server

    fleet_path = tmp_path / "fleet_nodes.json"
    fleet_path.write_text(
        json.dumps(
            {
                "node-b": {
                    "node_id": "node-b",
                    "mcp_url": "http://node-b.internal:8080/v1/mcp",
                    "mcp_token": "node-b-secret",
                    "online": True,
                    "capabilities": [],
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_path))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    class FailedUpstream:
        async def __aenter__(self):
            raise OSError("live stream unavailable")

        async def __aexit__(self, *_args):
            return None

    monkeypatch.setattr(server.websockets, "connect", lambda *_args, **_kwargs: FailedUpstream())
    client = TestClient(create_app(store=HarnessStore(db_path=tmp_path / "harness.db")))

    with client.websocket_connect("/api/browser/stream?node_id=node-b") as ws:
        close_message = ws.receive()

    assert close_message["type"] == "websocket.close"
    assert close_message["code"] == 1011
