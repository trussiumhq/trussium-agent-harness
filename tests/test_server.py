"""Unit and API tests for the local Harness SQLite store and REST/SSE server."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness, AgentRunResult
from trussium_agent_harness.server import RunAttachment, _normalise_attachments, create_app
from trussium_agent_harness.store import HarnessStore


def test_run_attachments_validate_supported_media() -> None:
    import base64

    encoded = base64.b64encode(b"hello from attachment").decode()
    parts = _normalise_attachments([
        RunAttachment(name="notes.txt", media_type="text/plain", data=f"data:text/plain;base64,{encoded}"),
        RunAttachment(name="diagram.png", media_type="image/png", data="aGVsbG8="),
        RunAttachment(name="brief.pdf", media_type="application/pdf", data="aGVsbG8="),
    ])
    assert parts[0]["text"] == "hello from attachment"
    assert parts[1]["kind"] == "binary" and parts[1]["media_type"] == "image/png"
    assert parts[2]["kind"] == "binary" and parts[2]["media_type"] == "application/pdf"


def test_usage_limits_include_image_credit_policy(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    try:
        app = create_app(store=store)
        with TestClient(app) as client:
            response = client.get("/api/usage/limits?model=gemini-3.5-flash-lite")
        assert response.status_code == 200
        body = response.json()
        assert body["image_credits_monthly"] > 0
        assert body["image_credits_remaining"] == body["image_credits_monthly"]
        assert body["image_reset_window"] == "monthly"
        assert body["image_generation_routes"] == ["hosted", "byo", "local"]
    finally:
        store.close()


def test_store_projects_and_settings_crud(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    try:
        settings = store.get_settings()
        assert settings.screenshot_max_dim == 1024
        assert settings.approval_mode == "prompt"

        updated = store.update_settings(
            settings.model_copy(
                update={
                    "coding_model": "qwen2.5-coder",
                    "vision_model": "qwen3-vl:2b",
                    "screenshot_max_dim": 768,
                    "approval_mode": "auto",
                }
            )
        )
        assert updated.coding_model == "qwen2.5-coder"
        assert updated.screenshot_max_dim == 768

        proj = store.create_project(
            payload=__import__(
                "trussium_agent_harness.store", fromlist=["ProjectCreate"]
            ).ProjectCreate(
                name="demo",
                folder_path=str(tmp_path),
                target="local",
            )
        )
        assert len(store.list_projects()) == 1
        assert store.get_project(proj.id) is not None
        assert store.delete_project(proj.id) is True
        assert store.list_projects() == []
    finally:
        store.close()


def test_server_projects_settings_and_sse_approval(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")

    class FakeHarness(AgentHarness):
        def __init__(
            self,
            cfg: HarnessConfig,
            approval_prompt: Callable[[str, Mapping[str, Any]], bool],
            on_event: Callable[[dict[str, Any]], None],
        ) -> None:
            self._cfg = cfg
            self._prompt = approval_prompt
            self._send_event = on_event

        def close(self) -> None:
            return None

        def run(
            self,
            goal: str,
            *,
            system_prompt: str | None = None,
            history: Any = None,
        ) -> AgentRunResult:
            self._send_event({"type": "step_started", "step": 1, "model": self._cfg.coding_model})
            approved = self._prompt("write_file", {"path": "out.txt"})
            self._send_event(
                {
                    "type": "tool_executed" if approved else "tool_denied",
                    "step": 1,
                    "tool": "write_file",
                }
            )
            answer = f"done:{approved}"
            self._send_event({"type": "completed", "step": 1, "final_answer": answer})
            return AgentRunResult(status="completed", steps=1, final_answer=answer)

    app = create_app(
        store=store,
        harness_factory=lambda cfg, prompt, emit: FakeHarness(cfg, prompt, emit),
    )

    with TestClient(app) as client:
        assert client.get("/health/live").json() == {"status": "ok"}

        p = client.post(
            "/api/projects",
            json={"name": "demo", "folder_path": str(tmp_path), "target": "local"},
        ).json()
        assert p["name"] == "demo"

        run = client.post(
            "/api/runs",
            json={"goal": "Write out.txt", "project_id": p["id"]},
        ).json()
        run_id = run["id"]

        collected: list[dict[str, Any]] = []
        with client.stream("GET", f"/api/runs/{run_id}/events") as stream:
            for line in stream.iter_lines():
                if not line.startswith("data: "):
                    continue
                payload = json.loads(line.removeprefix("data: "))
                if not payload:
                    continue
                collected.append(payload)
                if payload.get("type") == "approval_required":
                    resp = client.post(f"/api/runs/{run_id}/approve", json={"approved": True})
                    assert resp.status_code == 200

        types = [ev["type"] for ev in collected]
        assert types == ["step_started", "approval_required", "tool_executed", "completed"]
        assert collected[-1]["final_answer"] == "done:True"

    store.close()


def test_internal_browser_endpoints(tmp_path: Path) -> None:
    import httpx

    from trussium_agent_harness.loop import MCPSandboxClient

    calls: list[tuple[str, dict[str, Any]]] = []

    def sandbox_handler(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content.decode("utf-8"))
        params = payload["params"]
        name = str(params["name"])
        args = dict(params["arguments"])
        calls.append((name, args))
        if name == "browser_screenshot":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {
                        "structuredContent": {
                            "url": "https://example.com/",
                            "data": "ZmFrZV9wbmc=",
                            "media_type": "image/png",
                        }
                    },
                },
            )
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {"structuredContent": {"url": args.get("url", "https://example.com/")}},
            },
        )

    store = HarnessStore(tmp_path / "harness.db")
    app = create_app(
        store=store,
        sandbox_factory=lambda url, token: MCPSandboxClient(
            url,
            token,
            http_client=httpx.Client(transport=httpx.MockTransport(sandbox_handler)),
        ),
    )

    with TestClient(app) as client:
        nav = client.post("/api/browser/navigate", json={"url": "example.com"})
        assert nav.status_code == 200
        assert nav.json() == {
            "url": "https://example.com/",
            "image_data": "ZmFrZV9wbmc=",
            "image_media_type": "image/png",
        }

        scroll = client.post("/api/browser/scroll", json={"delta_x": 0, "delta_y": 450})
        assert scroll.status_code == 200
        assert scroll.json()["image_data"] == "ZmFrZV9wbmc="

        shot = client.post("/api/browser/screenshot", json={"full_page": False})
        assert shot.status_code == 200
        assert shot.json()["url"] == "https://example.com/"

        click = client.post("/api/browser/click", json={"x": 150, "y": 300})
        assert click.status_code == 200

        typed = client.post("/api/browser/type", json={"text": "hello", "submit": True})
        assert typed.status_code == 200

        keyed = client.post("/api/browser/type", json={"key": "Enter"})
        assert keyed.status_code == 200

        back = client.post("/api/browser/back")
        assert back.status_code == 200

        fwd = client.post("/api/browser/forward")
        assert fwd.status_code == 200

    assert [c[0] for c in calls] == [
        "browser_navigate",
        "browser_screenshot",
        "browser_scroll",
        "browser_screenshot",
        "browser_screenshot",
        "browser_click_at",
        "browser_screenshot",
        "browser_type_text",
        "browser_screenshot",
        "browser_press_key",
        "browser_screenshot",
        "browser_back",
        "browser_screenshot",
        "browser_forward",
        "browser_screenshot",
    ]
    assert calls[0][1] == {"url": "https://example.com"}
    assert calls[5][1] == {"x": 150, "y": 300}
    assert calls[7][1] == {"text": "hello", "submit": True}
    assert calls[9][1] == {"key": "Enter"}
    store.close()


def test_run_pause_and_resume_endpoints(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    app = create_app(store=store)
    with TestClient(app) as client:
        assert client.post("/api/runs/missing/pause").status_code == 404
        assert client.post("/api/runs/missing/resume").status_code == 404
    store.close()


def test_browser_stream_websocket_fallback(tmp_path: Path) -> None:
    import httpx

    from trussium_agent_harness.loop import MCPSandboxClient

    def sandbox_handler(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": payload["id"],
                "result": {
                    "structuredContent": {
                        "url": "https://example.com/",
                        "data": "ZmFrZV9wbmc=",
                        "media_type": "image/png",
                    }
                },
            },
        )

    store = HarnessStore(tmp_path / "harness.db")
    store.update_settings(
        store.get_settings().model_copy(update={"mcp_sandbox_url": "http://127.0.0.1:1/v1/mcp"})
    )
    app = create_app(
        store=store,
        sandbox_factory=lambda url, token: MCPSandboxClient(
            url,
            token,
            http_client=httpx.Client(transport=httpx.MockTransport(sandbox_handler)),
        ),
    )

    with TestClient(app) as client, client.websocket_connect("/api/browser/stream") as ws:
        frame = ws.receive_json()
        assert frame == {
            "media_type": "image/png",
            "data": "ZmFrZV9wbmc=",
            "url": "https://example.com/",
        }
    store.close()


def test_list_models_includes_configured_defaults(tmp_path: Path) -> None:
    store = HarnessStore(tmp_path / "harness.db")
    app = create_app(store=store)
    with TestClient(app) as client:
        res = client.get("/api/models")
        assert res.status_code == 200
        body = res.json()
        assert body["coding_model"] in body["models"]
        assert body["vision_model"] in body["models"]
        assert set(body["model_capabilities"]) >= set(body["models"])
        image_models = [name for name in body["models"] if "image" in name]
        assert image_models
        assert all(body["model_capabilities"][name]["image_generation"] for name in image_models)
    store.close()
