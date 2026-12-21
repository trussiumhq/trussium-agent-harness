import json
from pathlib import Path
from typing import Any

import httpx
from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def _client(tmp_path: Path, monkeypatch: Any, capabilities: list[str], *, online: bool = True) -> tuple[TestClient, list[tuple[str, str, str, dict[str, Any]]]]:
    fleet_path = tmp_path / "fleet.json"
    fleet_path.write_text(
        json.dumps(
            {
                "node-a": {
                    "node_id": "node-a",
                    "mcp_url": "http://node-a.internal:8080/v1/mcp",
                    "mcp_token": "node-a-secret",
                    "online": online,
                    "capabilities": capabilities,
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(fleet_path))
    calls: list[tuple[str, str, str, dict[str, Any]]] = []

    class FakeSandbox:
        def __init__(self, url: str, token: str) -> None:
            self.url, self.token = url, token

        def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
            calls.append((self.url, self.token, name, arguments))
            if name == "desktop_screenshot":
                output = {"data": "cG5n", "media_type": "image/png", "width": 32, "height": 24}
            elif name == "search_files":
                output = {"query": arguments["query"], "matches": [{"path": "README.md", "line": 1, "text": "hello"}]}
            else:
                output = {"path": arguments.get("path"), "content": "hello", "total_lines": 1}
            return {"isError": False, "structuredContent": output}

        def list_tools(self) -> list[dict[str, str]]:
            return [{"name": name} for name in ("desktop_screenshot", "search_files", "read_file")]

        def close(self) -> None:
            pass

    app = create_app(
        store=HarnessStore(db_path=tmp_path / "harness.db"),
        sandbox_factory=FakeSandbox,
    )
    return TestClient(app), calls


def test_desktop_panel_calls_only_selected_capable_node(tmp_path: Path, monkeypatch: Any) -> None:
    client, calls = _client(tmp_path, monkeypatch, ["desktop", "files"])

    response = client.post(
        "/api/desktop/screenshot",
        json={"node_id": "node-a", "max_dim": 800},
    )

    assert response.status_code == 200
    assert response.json()["data"] == "cG5n"
    assert calls == [
        (
            "http://node-a.internal:8080/v1/mcp",
            "node-a-secret",
            "desktop_screenshot",
            {"max_dim": 800},
        )
    ]
    assert "node-a-secret" not in response.text


def test_files_panel_search_and_read_use_selected_node_workspace(tmp_path: Path, monkeypatch: Any) -> None:
    client, calls = _client(tmp_path, monkeypatch, ["files"])

    search = client.post(
        "/api/files/search",
        json={"node_id": "node-a", "query": "hello", "path": "docs"},
    )
    read = client.post(
        "/api/files/read",
        json={"node_id": "node-a", "path": "README.md", "start_line": 1, "end_line": 40},
    )

    assert search.status_code == read.status_code == 200
    assert search.json()["matches"][0]["path"] == "README.md"
    assert read.json()["content"] == "hello"
    assert [call[2] for call in calls] == ["search_files", "read_file"]
    assert all(call[0] == "http://node-a.internal:8080/v1/mcp" for call in calls)


def test_desktop_panel_fails_closed_when_capability_is_unavailable(tmp_path: Path, monkeypatch: Any) -> None:
    client, calls = _client(tmp_path, monkeypatch, ["files"])

    response = client.post("/api/desktop/screenshot", json={"node_id": "node-a"})

    assert response.status_code == 409
    assert response.json()["detail"] == "desktop_capability_unavailable"
    assert calls == []


def test_capability_discovery_only_returns_tools_actually_advertised(tmp_path: Path, monkeypatch: Any) -> None:
    client, _calls = _client(tmp_path, monkeypatch, ["desktop", "files"])

    response = client.get("/api/computer/capabilities?node_id=node-a")

    assert response.status_code == 200
    assert response.json() == {
        "node_id": "node-a",
        "capabilities": ["desktop", "files"],
        "available": True,
        "message": None,
    }
    assert "node-a-secret" not in response.text


def test_capability_discovery_reports_missing_local_sandbox_without_http_error(tmp_path: Path) -> None:
    class UnavailableSandbox:
        def __init__(self, _url: str, _token: str) -> None:
            pass

        def list_tools(self) -> list[dict[str, str]]:
            raise httpx.ConnectError("connection refused")

        def close(self) -> None:
            pass

    app = create_app(
        store=HarnessStore(db_path=tmp_path / "harness.db"),
        sandbox_factory=UnavailableSandbox,
    )

    response = TestClient(app).get("/api/computer/capabilities")

    assert response.status_code == 200
    assert response.json()["capabilities"] == []
    assert response.json()["available"] is False
    assert "Sandbox" in response.json()["message"]


def test_files_panel_rejects_offline_target_without_fallback(tmp_path: Path, monkeypatch: Any) -> None:
    client, calls = _client(tmp_path, monkeypatch, ["files"], online=False)

    response = client.post("/api/files/search", json={"node_id": "node-a", "query": "x"})

    assert response.status_code == 409
    assert response.json()["detail"] == "fleet_node_offline"
    assert calls == []
