"""End-to-end fleet control across two authenticated MCP Sandbox services.

This test uses real HTTP processes and Chromium, but injects a deterministic
Harness driver so it exercises fleet routing and approval without a model API
or GPU dependency.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar
from urllib.parse import urlparse

import httpx
import pytest
from fastapi.testclient import TestClient

import trussium_agent_harness.server as harness_server
from trussium_agent_harness.loop import MCPSandboxClient
from trussium_agent_harness.server import create_app


class _SandboxProcess:
    def __init__(self, node_id: str, token: str, approval_secret: str, workspace: Path, port: int, log: Path) -> None:
        self.node_id = node_id
        self.token = token
        self.approval_secret = approval_secret
        self.workspace = workspace
        self.port = port
        self.log = log
        self.process: subprocess.Popen[bytes] | None = None
        self._log_stream: Any = None
        self._tmp_dir: Path | None = None

    @property
    def mcp_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1/mcp"

    def start(self) -> None:
        self.workspace.mkdir(parents=True, exist_ok=True)
        self._tmp_dir = Path(tempfile.mkdtemp(prefix=f"{self.node_id}-"))
        self._log_stream = self.log.open("ab")
        env = {
            **os.environ,
            "TMPDIR": str(self._tmp_dir),
            "HOST": "0.0.0.0",
            "PORT": str(self.port),
            "WORKSPACE_ROOT": str(self.workspace),
            "SANDBOX_NODE_ID": self.node_id,
            "SANDBOX_MDNS_ENABLED": "true",
            "SANDBOX_MDNS_HOSTNAME": f"{self.node_id}.local",
            "SANDBOX_DISCOVERY_HOSTNAME": f"{self.node_id}.local",
            "SANDBOX_NODE_POLICY": "ask-first",
            "SANDBOX_ALLOWED_TOOLS": (
                "get_workspace_info,read_file,search_files,browser_navigate,browser_screenshot"
            ),
            "SANDBOX_NODE_TOKEN": self.token,
            "MCP_SANDBOX_TOKEN": self.token,
            "SANDBOX_FLEET_APPROVAL_SECRET": self.approval_secret,
        }
        if os.environ.get("CI") or os.environ.get("SANDBOX_CHROME_NO_SANDBOX"):
            env["SANDBOX_CHROME_NO_SANDBOX"] = "1"
        sandbox_bin = os.environ.get("TRUSSIUM_SANDBOX_BIN", "").strip()
        command = (
            [sandbox_bin]
            if sandbox_bin
            else [
                sys.executable,
                "-c",
                "from trussium_mcp_sandbox.app import main; main()",
            ]
        )
        self.process = subprocess.Popen(
            command,
            env=env,
            stdout=self._log_stream,
            stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise AssertionError(
                    f"Sandbox {self.node_id} exited during startup:\n{self.log.read_text(errors='replace')}"
                )
            try:
                response = httpx.get(
                    f"http://127.0.0.1:{self.port}/health/live", timeout=0.25
                )
                if response.status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            time.sleep(0.1)
        self.stop()
        raise AssertionError(
            f"Sandbox {self.node_id} did not become healthy:\n{self.log.read_text(errors='replace')}"
        )

    def stop(self) -> None:
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.process = None
        if self._log_stream is not None:
            self._log_stream.close()
            self._log_stream = None
        if self._tmp_dir is not None:
            shutil.rmtree(self._tmp_dir, ignore_errors=True)
            self._tmp_dir = None


class _PageHandler(BaseHTTPRequestHandler):
    requested_paths: ClassVar[list[str]] = []
    lock: ClassVar[threading.Lock] = threading.Lock()

    def do_GET(self) -> None:
        with self.lock:
            self.requested_paths.append(self.path)
        path = self.path.strip("/") or "hub"
        body = f"<html><title>{path}</title><body>served {path}</body></html>".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format: str, *_args: object) -> None:
        return


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _mcp_call(url: str, token: str, method: str, params: dict[str, Any]) -> httpx.Response:
    return httpx.post(
        url,
        headers={"Authorization": f"Bearer {token}"},
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
        timeout=10,
    )


def _wait_for_run(client: TestClient, run_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        runs = client.get("/api/runs").json()
        run = next((item for item in runs if item["id"] == run_id), None)
        if run is not None and run["status"] != "running":
            return run
        time.sleep(0.05)
    raise AssertionError(f"Run {run_id} did not finish")


def _events_for_run(client: TestClient, run_id: str) -> list[dict[str, Any]]:
    response = client.get(f"/api/runs/{run_id}/events")
    assert response.status_code == 200
    return [
        json.loads(line.removeprefix("data: "))
        for line in response.text.splitlines()
        if line.startswith("data: {")
    ]


def test_two_authenticated_nodes_route_approval_and_fail_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A selected node gets an approved action; peer/offline nodes get none."""
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet_nodes.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    _PageHandler.requested_paths = []
    web_server = ThreadingHTTPServer(("127.0.0.1", 0), _PageHandler)
    web_thread = threading.Thread(target=web_server.serve_forever, daemon=True)
    web_thread.start()
    page_url = f"http://127.0.0.1:{web_server.server_port}/node-a"

    node_a = _SandboxProcess(
        "node-a", "node-a-token-v1", "a" * 40, tmp_path / "workspace-a", _free_port(), tmp_path / "node-a.log"
    )
    node_b = _SandboxProcess(
        "node-b", "node-b-token", "b" * 40, tmp_path / "workspace-b", _free_port(), tmp_path / "node-b.log"
    )
    node_a.workspace.mkdir(parents=True)
    (node_a.workspace / "a-only.txt").write_text("belongs to node A", encoding="utf-8")
    node_b.workspace.mkdir(parents=True)
    (node_b.workspace / "b-only.txt").write_text("belongs to node B", encoding="utf-8")

    approval_seen = threading.Event()
    approval_payload: dict[str, Any] = {}
    direct_run_started = threading.Event()
    direct_run_release = threading.Event()

    class DeterministicHarness:
        def __init__(self, config: Any, prompt: Any, on_event: Any) -> None:
            self.sandbox = MCPSandboxClient(config.mcp_sandbox_url, config.mcp_sandbox_token)
            self.prompt = prompt
            self.on_event = on_event

        def set_pause_hook(self, _hook: Any) -> None:
            return

        def set_cancel_checker(self, _checker: Any) -> None:
            return

        def set_subagent_cancel_checker(self, _checker: Any) -> None:
            return

        def set_approval_header_provider(self, provider: Any) -> None:
            self.approval_header_provider = provider

        def set_approval_run_id_provider(self, provider: Any) -> None:
            self.approval_run_id_provider = provider

        def run(self, _goal: str, **_kwargs: Any) -> SimpleNamespace:
            if _goal == "Hold for direct computer control":
                direct_run_started.set()
                direct_run_release.wait(timeout=15)
                return SimpleNamespace(status="complete", steps=1, final_answer="ready")
            if _goal == "Run on reconnected offline node":
                return SimpleNamespace(status="complete", steps=0, final_answer="reconnected")
            args = {"url": page_url}
            if not self.prompt("browser_navigate", args):
                self.on_event({"type": "tool_denied", "step": 1, "tool": "browser_navigate"})
                return SimpleNamespace(status="complete", steps=1, final_answer="denied")
            result = self.sandbox.call_tool(
                "browser_navigate", args,
                approval_header=self.approval_header_provider("browser_navigate", args),
                run_id=self.approval_run_id_provider(),
            )
            self.on_event(
                {
                    "type": "tool_executed",
                    "step": 1,
                    "tool": "browser_navigate",
                    "arguments": args,
                    "result": result.get("structuredContent"),
                }
            )
            return SimpleNamespace(status="complete", steps=1, final_answer="navigated")

        def close(self) -> None:
            self.sandbox.close()

    def factory(config: Any, prompt: Any, on_event: Any) -> DeterministicHarness:
        def prompt_and_observe(tool_name: str, arguments: dict[str, Any]) -> bool:
            approval_payload.update({"tool": tool_name, "arguments": dict(arguments)})
            approval_seen.set()
            return prompt(tool_name, arguments)

        return DeterministicHarness(config, prompt_and_observe, on_event)

    try:
        node_a.start()
        node_b.start()
        app = create_app(harness_factory=factory)
        with TestClient(app) as client:
            discovery_response = client.get("/api/nodes/discovered?timeout_seconds=3")
            assert discovery_response.status_code == 200, discovery_response.text
            discovery = discovery_response.json()
            hints = {node["node_id"]: node for node in discovery["nodes"]}
            strict_live_mdns = os.environ.get("TRUSSIUM_REQUIRE_LIVE_MDNS", "").lower() in {
                "1", "true", "yes",
            }
            strict_native_mdns = os.environ.get("TRUSSIUM_REQUIRE_NATIVE_MDNS", "").lower() in {
                "1", "true", "yes",
            }
            strict_live_mdns = strict_live_mdns or strict_native_mdns
            if not {node_a.node_id, node_b.node_id} <= set(hints):
                if strict_live_mdns:
                    pytest.fail(
                        "Live mDNS did not discover both test Sandboxes; strict mode forbids "
                        f"synthetic service-record fallback. Discovery response: {discovery}"
                    )
                # Shared CI runners and local sandboxes may disable multicast.
                # Keep the real discovery attempt visible, then use parsed
                # service-shaped records to validate the remaining live HTTP,
                # authentication, approval, and selected-node dispatch path.
                print(
                    "mDNS multicast was unavailable; continuing the two-node "
                    "authentication/dispatch integration with service-record fixtures."
                )
                monkeypatch.setattr(
                    harness_server,
                    "discover_sandbox_nodes",
                    lambda **_kwargs: [
                        {
                            "node_id": node.node_id,
                            "hostname": f"{node.node_id}.local",
                            "endpoint_hostname": f"{node.node_id}-service.local",
                            "port": node.port,
                            "scheme": "http",
                            "endpoint": f"http://{node.node_id}-service.local:{node.port}/v1/mcp",
                            "addresses": ["127.0.0.1"],
                            "capabilities": ["browser", "files"],
                            "service_name": f"Trussium-{node.node_id}._trussium-mcp._tcp.local.",
                            "status": "discovered",
                            "authenticated": False,
                        }
                        for node in (node_a, node_b)
                    ],
                )
                discovery_response = client.get(
                    "/api/nodes/discovered?timeout_seconds=3"
                )
                assert discovery_response.status_code == 200, discovery_response.text
                discovery = discovery_response.json()
                hints = {node["node_id"]: node for node in discovery["nodes"]}
            assert {node_a.node_id, node_b.node_id} <= set(hints), discovery
            assert client.get("/api/nodes").json() == {"nodes": []}, "discovery must not auto-connect nodes"

            mdns_hosts = {
                urlparse(hints[node.node_id]["endpoint"]).hostname: "127.0.0.1"
                for node in (node_a, node_b)
            }
            if strict_native_mdns:
                # This mode is for a LAN-capable runner or workstation. Do not
                # replace native .local resolution with a loopback test shim.
                for hostname in mdns_hosts:
                    assert hostname
                    socket.getaddrinfo(hostname, None, type=socket.SOCK_STREAM)
            else:
                # CI often lacks an mDNS resolver. Keep the service hostnames in
                # the advertised endpoint while routing authenticated requests
                # to the local test listeners through a deterministic DNS shim.
                real_getaddrinfo = socket.getaddrinfo

                def resolve_test_mdns(host: Any, *args: Any, **kwargs: Any):
                    host = mdns_hosts.get(host, host)
                    return real_getaddrinfo(host, *args, **kwargs)

                monkeypatch.setattr(socket, "getaddrinfo", resolve_test_mdns)

                real_async_get = httpx.AsyncClient.get

                async def resolve_async_test_mdns(
                    async_client: httpx.AsyncClient, url: Any, *args: Any, **kwargs: Any
                ):
                    parsed = urlparse(str(url))
                    if parsed.hostname in mdns_hosts and parsed.port is not None:
                        url = parsed._replace(netloc=f"127.0.0.1:{parsed.port}").geturl()
                    return await real_async_get(async_client, url, *args, **kwargs)

                monkeypatch.setattr(httpx.AsyncClient, "get", resolve_async_test_mdns)

            for node in (node_a, node_b):
                response = client.post(
                    "/api/nodes/discovered/connect",
                    json={
                        "node_id": node.node_id,
                        "hostname": hints[node.node_id]["hostname"],
                        "mcp_url": hints[node.node_id]["endpoint"],
                        "mcp_token": node.token,
                        "approval_secret": node.approval_secret,
                        "allow_insecure_http": True,
                        "confirm_insecure_http": True,
                    },
                )
                assert response.status_code == 200, response.text
                assert node.token not in response.text
                assert node.approval_secret not in response.text
                connected = client.post(f"/api/nodes/{node.node_id}/test")
                assert connected.status_code == 200
                assert connected.json()["node"]["online"] is True

            spoofed = client.post(
                "/api/nodes/discovered/connect",
                json={
                    "node_id": "spoofed-node",
                    "hostname": hints[node_a.node_id]["hostname"],
                    "mcp_url": hints[node_a.node_id]["endpoint"],
                    "mcp_token": node_a.token,
                    "approval_secret": "s" * 40,
                    "allow_insecure_http": True,
                    "confirm_insecure_http": True,
                },
            )
            assert spoofed.status_code == 401
            assert "credentials were not saved" in spoofed.json()["detail"]
            assert all(node["node_id"] != "spoofed-node" for node in client.get("/api/nodes").json()["nodes"])

            unscoped_remote_action = client.post(
                "/api/browser/navigate", json={"node_id": "node-a", "url": page_url}
            )
            assert unscoped_remote_action.status_code == 409
            assert unscoped_remote_action.json()["detail"] == "remote_mutation_requires_active_run"
            assert _PageHandler.requested_paths == []

            offline_url = f"http://127.0.0.1:{_free_port()}/v1/mcp"
            assert client.post(
                "/api/nodes",
                json={"node_id": "node-offline", "mcp_url": offline_url, "mcp_token": "offline-token", "approval_secret": "c" * 40, "confirm_insecure_http": True},
            ).status_code == 200
            assert client.post("/api/nodes/node-offline/test").json()["node"]["online"] is False

            for node in (node_a, node_b):
                root = f"http://127.0.0.1:{node.port}"
                assert httpx.get(f"{root}/node/info", timeout=5).status_code == 401
                assert httpx.get(
                    f"{root}/node/info",
                    headers={"Authorization": "Bearer incorrect-token"},
                    timeout=5,
                ).status_code == 401
                assert _mcp_call(
                    node.mcp_url, "incorrect-token", "tools/list", {}
                ).status_code == 401

            allowed = _mcp_call(node_a.mcp_url, node_a.token, "tools/list", {})
            assert allowed.status_code == 200
            unauthenticated_mutation = _mcp_call(
                node_a.mcp_url, node_a.token, "tools/call",
                {"name": "browser_navigate", "arguments": {"url": page_url}},
            )
            assert unauthenticated_mutation.status_code == 200
            assert "approval permit required" in unauthenticated_mutation.text
            assert page_url not in _PageHandler.requested_paths
            tools = {tool["name"] for tool in allowed.json()["result"]["tools"]}
            assert {"read_file", "browser_navigate"}.issubset(tools)
            assert "run_command" not in tools

            if "get_workspace_info" in tools:
                workspace_info = _mcp_call(
                    node_a.mcp_url, node_a.token, "tools/call",
                    {"name": "get_workspace_info", "arguments": {}},
                )
                assert workspace_info.status_code == 200
                assert workspace_info.json()["result"]["structuredContent"] == {
                    "working_directory": str(node_a.workspace.resolve())
                }

            denied = _mcp_call(
                node_a.mcp_url,
                node_a.token,
                "tools/call",
                {"name": "run_command", "arguments": {"command": "echo unsafe"}},
            )
            assert denied.status_code == 200
            assert denied.json()["error"]["code"] == -32003

            read_a = _mcp_call(
                node_a.mcp_url,
                node_a.token,
                "tools/call",
                {"name": "read_file", "arguments": {"path": "a-only.txt"}},
            )
            assert read_a.json()["result"]["structuredContent"]["content"] == "belongs to node A"
            escaped = _mcp_call(
                node_b.mcp_url,
                node_b.token,
                "tools/call",
                {"name": "read_file", "arguments": {"path": "../workspace-a/a-only.txt"}},
            )
            assert escaped.json()["result"]["isError"] is True

            # The Harness Files panel uses the exact selected node's
            # workspace APIs; it cannot read a peer node's workspace.
            node_b_file = client.post(
                "/api/files/read",
                json={"node_id": "node-b", "path": "b-only.txt"},
            )
            assert node_b_file.status_code == 200
            assert node_b_file.json()["content"] == "belongs to node B"
            cross_node_file = client.post(
                "/api/files/read",
                json={"node_id": "node-a", "path": "b-only.txt"},
            )
            assert cross_node_file.status_code == 502

            # Fleet metrics expose useful health, latency, and bounded tool
            # outcomes without leaking endpoint URLs, credentials, or paths.
            metrics = client.get("/metrics")
            assert metrics.status_code == 200
            metric_text = metrics.text
            assert 'trussium_harness_fleet_node_online{node_id="node-a"} 1' in metric_text
            assert 'trussium_harness_fleet_node_online{node_id="node-b"} 1' in metric_text
            probe_count = next(
                int(line.rsplit(" ", 1)[1])
                for line in metric_text.splitlines()
                if line.startswith('trussium_harness_fleet_node_probe_duration_seconds_count{node_id="node-a"}')
            )
            assert probe_count >= 1
            assert 'trussium_harness_computer_tool_calls_total{node_id="node-a",tool="read_file",outcome="failure"} 1' in metric_text
            assert 'trussium_harness_computer_tool_calls_total{node_id="node-b",tool="read_file",outcome="success"} 1' in metric_text
            assert node_a.token not in metric_text
            assert node_b.token not in metric_text
            assert node_a.mcp_url not in metric_text
            assert "b-only.txt" not in metric_text

            node_capabilities = client.get("/api/computer/capabilities?node_id=node-a")
            assert node_capabilities.status_code == 200
            assert node_capabilities.json()["capabilities"] == ["browser", "files"]
            unavailable_desktop = client.post(
                "/api/desktop/screenshot", json={"node_id": "node-a"}
            )
            assert unavailable_desktop.status_code == 409
            assert unavailable_desktop.json()["detail"] == "desktop_capability_unavailable"

            started = client.post(
                "/api/runs",
                json={"goal": "Open the node-specific page", "node_id": "node-a"},
            )
            assert started.status_code == 201
            run_id = started.json()["id"]
            assert started.json()["node_id"] == "node-a"
            assert approval_seen.wait(timeout=10)
            assert approval_payload == {"tool": "browser_navigate", "arguments": {"url": page_url}}

            panel_read = client.post(
                "/api/files/read",
                json={"node_id": "node-a", "run_id": run_id, "path": "a-only.txt"},
            )
            assert panel_read.status_code == 200
            assert panel_read.json()["content"] == "belongs to node A"
            mismatched_panel_read = client.post(
                "/api/files/read",
                json={"node_id": "node-b", "run_id": run_id, "path": "b-only.txt"},
            )
            assert mismatched_panel_read.status_code == 409
            assert mismatched_panel_read.json()["detail"] == "run_target_mismatch"

            approval_result = None
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                approval_result = client.post(
                    f"/api/runs/{run_id}/approve", json={"approved": True}
                )
                if approval_result.status_code == 200:
                    break
                assert approval_result.status_code == 409
                time.sleep(0.05)
            assert approval_result is not None and approval_result.status_code == 200

            finished = _wait_for_run(client, run_id)
            assert finished["status"] == "complete"
            assert finished["node_id"] == "node-a"
            events = _events_for_run(client, run_id)
            approval_request = next(event for event in events if event["type"] == "approval_required")
            approval_decision = next(event for event in events if event["type"] == "approval_decision")
            tool_event = next(event for event in events if event["type"] == "tool_executed")
            panel_event = next(event for event in events if event["type"] == "computer_use")
            assert approval_request["run_id"] == run_id
            assert approval_request["node_id"] == "node-a"
            assert approval_request["tool"] == "browser_navigate"
            assert approval_decision["run_id"] == run_id
            assert approval_decision["node_id"] == "node-a"
            assert approval_decision["approved"] is True
            assert tool_event["run_id"] == run_id
            assert tool_event["node_id"] == "node-a"
            assert tool_event["tool"] == "browser_navigate"
            assert tool_event["result"]["url"] == page_url
            assert panel_event["run_id"] == run_id
            assert panel_event["node_id"] == "node-a"
            assert panel_event["tool"] == "read_file"
            assert panel_event["success"] is True
            post_run_metrics = client.get("/metrics").text
            assert 'trussium_harness_computer_tool_calls_total{node_id="node-a",tool="read_file",outcome="success"} 1' in post_run_metrics
            assert 'trussium_harness_computer_tool_duration_seconds_count{node_id="node-a",tool="read_file",outcome="success"} 1' in post_run_metrics
            assert "/node-a" in _PageHandler.requested_paths
            assert "/node-b" not in _PageHandler.requested_paths

            # An explicit denial is attributed to the same run and node, and
            # the browser action is not dispatched after the decision.
            approval_seen.clear()
            approval_payload.clear()
            denied_run = client.post(
                "/api/runs",
                json={"goal": "Deny the requested browser action", "node_id": "node-a"},
            )
            assert denied_run.status_code == 201
            denied_run_id = denied_run.json()["id"]
            assert approval_seen.wait(timeout=10)
            denial_response = client.post(
                f"/api/runs/{denied_run_id}/approve", json={"approved": False}
            )
            assert denial_response.status_code == 200
            denied_finished = _wait_for_run(client, denied_run_id)
            assert denied_finished["status"] == "complete"
            denied_events = _events_for_run(client, denied_run_id)
            denied_decision = next(
                event for event in denied_events if event["type"] == "approval_decision"
            )
            denied_action = next(
                event for event in denied_events if event["type"] == "tool_denied"
            )
            assert denied_decision["run_id"] == denied_run_id
            assert denied_decision["node_id"] == "node-a"
            assert denied_decision["approved"] is False
            assert denied_action["run_id"] == denied_run_id
            assert denied_action["node_id"] == "node-a"
            assert "/node-a" in _PageHandler.requested_paths

            direct_run = client.post(
                "/api/runs",
                json={"goal": "Hold for direct computer control", "node_id": "node-a"},
            )
            assert direct_run.status_code == 201
            direct_run_id = direct_run.json()["id"]
            assert direct_run_started.wait(timeout=10)
            panel_url = f"http://127.0.0.1:{web_server.server_port}/panel-control"
            with ThreadPoolExecutor(max_workers=1) as pool:
                action_future = pool.submit(
                    client.post,
                    "/api/browser/navigate",
                    json={"node_id": "node-a", "run_id": direct_run_id, "url": panel_url},
                )
                decision = None
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    decision = client.post(
                        f"/api/runs/{direct_run_id}/approve", json={"approved": True}
                    )
                    if decision.status_code == 200:
                        break
                    assert decision.status_code == 409
                    time.sleep(0.05)
                assert decision is not None and decision.status_code == 200
                panel_response = action_future.result(timeout=10)
            assert panel_response.status_code == 200, panel_response.text
            assert "/panel-control" in _PageHandler.requested_paths
            direct_run_release.set()
            assert _wait_for_run(client, direct_run_id)["status"] == "complete"
            direct_events = _events_for_run(client, direct_run_id)
            direct_approval = next(
                event for event in direct_events if event["type"] == "approval_required"
            )
            direct_action = next(
                event for event in direct_events
                if event["type"] == "computer_use"
                and event.get("tool") == "browser_navigate"
                and event.get("success")
            )
            assert direct_approval["run_id"] == direct_run_id
            assert direct_approval["node_id"] == "node-a"
            assert direct_approval["tool"] == "browser_navigate"
            assert direct_approval["arguments"] == {"url": panel_url}
            assert direct_action["run_id"] == direct_run_id
            assert direct_action["node_id"] == "node-a"

            # A disconnected/offline target is rejected. The run keeps its
            # persisted node ID and is never redirected to the healthy peer.
            node_b.stop()
            assert client.post("/api/nodes/node-b/test").json()["node"]["online"] is False
            offline_files = client.post(
                "/api/files/search",
                json={"node_id": "node-b", "query": "belongs"},
            )
            assert offline_files.status_code == 409
            assert offline_files.json()["detail"] == "fleet_node_offline"
            rejected = client.post(
                "/api/runs",
                json={"goal": "Must not fall back", "node_id": "node-b"},
            )
            assert rejected.status_code == 409
            assert client.get("/api/runs").json()[0]["node_id"] == "node-a"
            node_b.start()
            # A node can come back after the last health probe marked it
            # offline. Starting an explicitly targeted run must re-probe it,
            # not require a separate UI refresh or fall back to node-a.
            recovered = client.post(
                "/api/runs",
                json={"goal": "Run on reconnected offline node", "node_id": "node-b"},
            )
            assert recovered.status_code == 201, recovered.text
            recovered_run = recovered.json()
            assert recovered_run["node_id"] == "node-b"
            assert _wait_for_run(client, recovered_run["id"])["status"] == "complete"
            assert client.post("/api/nodes/node-b/test").json()["node"]["online"] is True

            # Restarting a sandbox with a rotated credential invalidates the
            # old hub secret; refreshing the registration restores health.
            node_a.stop()
            node_a.token = "node-a-token-v2"
            node_a.approval_secret = "d" * 40
            node_a.start()
            assert httpx.get(
                f"http://127.0.0.1:{node_a.port}/node/info",
                headers={"Authorization": "Bearer node-a-token-v1"},
                timeout=5,
            ).status_code == 401
            assert client.post("/api/nodes/node-a/test").json()["node"]["online"] is False
            refreshed = client.post(
                "/api/nodes",
                json={
                    "node_id": "node-a",
                    "mcp_url": node_a.mcp_url,
                    "mcp_token": node_a.token,
                    "approval_secret": node_a.approval_secret,
                    "policy": "ask-first",
                    "confirm_insecure_http": True,
                },
            )
            assert refreshed.status_code == 200
            assert node_a.token not in refreshed.text
            assert client.post("/api/nodes/node-a/test").json()["node"]["online"] is True

            revoked = client.delete("/api/nodes/node-a")
            assert revoked.status_code == 200
            assert all(node["node_id"] != "node-a" for node in client.get("/api/nodes").json()["nodes"])
            assert client.post(
                "/api/runs", json={"goal": "Deleted nodes cannot be targeted", "node_id": "node-a"}
            ).status_code == 404
    finally:
        direct_run_release.set()
        node_a.stop()
        node_b.stop()
        web_server.shutdown()
        web_server.server_close()
        web_thread.join(timeout=5)


def test_remote_desktop_action_deterministic_fixture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Exercise an approved remote Desktop action on a selected node with run/node attribution."""
    monkeypatch.setenv("TRUSSIUM_HARNESS_FLEET_FILE", str(tmp_path / "fleet_nodes.json"))
    monkeypatch.setenv("TRUSSIUM_HARNESS_DB", str(tmp_path / "harness.db"))

    recorded_calls: list[dict[str, Any]] = []
    run_started = threading.Event()
    run_release = threading.Event()

    class _DesktopFixtureHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            if self.path == "/node/info":
                body = json.dumps({
                    "node_id": "desktop-node",
                    "hostname": "desktop-node.local",
                    "capabilities": ["desktop", "browser"],
                    "tools": ["desktop_screenshot", "desktop_click"],
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if self.path != "/v1/mcp":
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            method = req.get("method")
            req_id = req.get("id", 1)
            if method == "tools/list":
                result: dict[str, Any] = {
                    "tools": [
                        {
                            "name": "desktop_screenshot",
                            "description": "Capture desktop screenshot",
                            "inputSchema": {"type": "object", "properties": {"max_dim": {"type": "integer"}}},
                        },
                        {
                            "name": "desktop_click",
                            "description": "Click desktop coordinate",
                            "inputSchema": {
                                "type": "object",
                                "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}},
                                "required": ["x", "y"],
                            },
                        },
                    ]
                }
            elif method == "tools/call":
                params = req.get("params") or {}
                recorded_calls.append({
                    "tool": params.get("name"),
                    "arguments": params.get("arguments"),
                    "run_id": self.headers.get("X-Trussium-Run-Id"),
                    "approval": self.headers.get("X-Trussium-Approval"),
                })
                result = {"structuredContent": {"ok": True, "tool": params.get("name")}}
            else:
                result = {}
            body = json.dumps({"jsonrpc": "2.0", "id": req_id, "result": result}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _HoldHarness:
        def __init__(self, _config: Any, *_args: Any, **_kwargs: Any) -> None:
            return

        def set_pause_hook(self, _hook: Any) -> None:
            return

        def set_cancel_checker(self, _checker: Any) -> None:
            return

        def set_subagent_cancel_checker(self, _checker: Any) -> None:
            return

        def set_approval_header_provider(self, _provider: Any) -> None:
            return

        def set_approval_run_id_provider(self, _provider: Any) -> None:
            return

        def close(self) -> None:
            return

        def run(self, _goal: str, **_kwargs: Any) -> SimpleNamespace:
            run_started.set()
            run_release.wait(timeout=15)
            return SimpleNamespace(status="complete", steps=1, final_answer="done")

    monkeypatch.setattr(harness_server, "AgentHarness", _HoldHarness)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _DesktopFixtureHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with TestClient(create_app()) as client:
            reg = client.post(
                "/api/nodes",
                json={
                    "node_id": "desktop-node",
                    "mcp_url": f"http://127.0.0.1:{server.server_port}/v1/mcp",
                    "mcp_token": "desktop-token",
                    "approval_secret": "e" * 40,
                    "policy": "ask-first",
                    "confirm_insecure_http": True,
                },
            )
            assert reg.status_code == 200, reg.text
            probe = client.post("/api/nodes/desktop-node/test")
            assert probe.status_code == 200, probe.text
            assert "desktop" in probe.json()["node"]["capabilities"]

            run_resp = client.post(
                "/api/runs",
                json={"goal": "Exercise remote desktop action", "node_id": "desktop-node"},
            )
            assert run_resp.status_code == 201, run_resp.text
            run_id = run_resp.json()["id"]
            assert run_started.wait(timeout=10)

            with ThreadPoolExecutor(max_workers=1) as pool:
                action_future = pool.submit(
                    client.post,
                    "/api/desktop/click",
                    json={"node_id": "desktop-node", "run_id": run_id, "x": 120, "y": 240},
                )
                decision = None
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    decision = client.post(
                        f"/api/runs/{run_id}/approve", json={"approved": True}
                    )
                    if decision.status_code == 200:
                        break
                    assert decision.status_code == 409
                    time.sleep(0.05)
                assert decision is not None and decision.status_code == 200
                click_resp = action_future.result(timeout=10)
            assert click_resp.status_code == 200, click_resp.text
            assert click_resp.json().get("ok") is True

            assert len(recorded_calls) == 1
            assert recorded_calls[0]["tool"] == "desktop_click"
            assert recorded_calls[0]["arguments"] == {"x": 120, "y": 240}
            assert recorded_calls[0]["run_id"] == run_id
            assert recorded_calls[0]["approval"]

            run_release.set()
            final_run = _wait_for_run(client, run_id)
            assert final_run["status"] == "complete"
            events = _events_for_run(client, run_id)
            assert any(
                ev.get("type") == "computer_use"
                and ev.get("node_id") == "desktop-node"
                and ev.get("run_id") == run_id
                and ev.get("tool") == "desktop_click"
                and ev.get("success") is True
                for ev in events
            )
    finally:
        run_release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
