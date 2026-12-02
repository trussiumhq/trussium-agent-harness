"""End-to-end localhost HTTP smoke test for AgentHarness + Trussium + MCP Sandbox."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from trussium_agent_harness.config import HarnessConfig
from trussium_agent_harness.loop import AgentHarness


def test_e2e_localhost_http_smoke(tmp_path: Path) -> None:
    """Verify AgentHarness end-to-end over real localhost HTTP sockets."""
    workspace_file = tmp_path / "note.txt"
    trussium_calls: list[dict[str, Any]] = []

    class TrussiumHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            trussium_calls.append(body)
            step = len(trussium_calls)

            if step == 1:
                resp = {
                    "id": "chat-1",
                    "provider": "smoke",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [
                                    {
                                        "id": "c1",
                                        "name": "write_file",
                                        "arguments": {"path": "note.txt", "content": "smoke-ok"},
                                    }
                                ],
                            },
                            "finish_reason": "tool_call",
                        }
                    ],
                    "usage": {"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
                }
            elif step == 2:
                resp = {
                    "id": "chat-2",
                    "provider": "smoke",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [
                                    {"id": "c2", "name": "desktop_screenshot", "arguments": {}}
                                ],
                            },
                            "finish_reason": "tool_call",
                        }
                    ],
                    "usage": {"input_tokens": 8, "output_tokens": 5, "total_tokens": 13},
                }
            else:
                resp = {
                    "id": "chat-3",
                    "provider": "smoke",
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": "Smoke verified."},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"input_tokens": 12, "output_tokens": 3, "total_tokens": 15},
                }

            encoded = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

    class SandboxHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_POST(self) -> None:
            if self.headers.get("Authorization") != "Bearer smoke-token":
                self.send_response(401)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            rpc = json.loads(self.rfile.read(length).decode("utf-8"))
            if rpc["method"] == "tools/list":
                result: dict[str, Any] = {
                    "tools": [
                        {"name": "write_file", "description": "Write", "inputSchema": {}},
                        {"name": "desktop_screenshot", "description": "Shot", "inputSchema": {}},
                    ]
                }
            else:
                name = rpc["params"]["name"]
                args = rpc["params"]["arguments"]
                if name == "write_file":
                    workspace_file.write_text(str(args["content"]), encoding="utf-8")
                    result = {"isError": False, "structuredContent": {"path": "note.txt"}}
                else:
                    result = {
                        "isError": False,
                        "structuredContent": {"media_type": "image/png", "data": "aGVsbG8="},
                    }
            encoded = json.dumps({"jsonrpc": "2.0", "id": rpc["id"], "result": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

    t_server = ThreadingHTTPServer(("127.0.0.1", 0), TrussiumHandler)
    s_server = ThreadingHTTPServer(("127.0.0.1", 0), SandboxHandler)
    t_thread = threading.Thread(target=t_server.serve_forever, daemon=True)
    s_thread = threading.Thread(target=s_server.serve_forever, daemon=True)
    t_thread.start()
    s_thread.start()

    try:
        cfg = HarnessConfig(
            trussium_url=f"http://127.0.0.1:{t_server.server_port}",
            coding_model="qwen2.5-coder",
            vision_model="gemini-2.5-pro",
            mcp_sandbox_url=f"http://127.0.0.1:{s_server.server_port}/v1/mcp",
            mcp_sandbox_token="smoke-token",
            approval_mode="auto",
            max_steps=5,
        )
        harness = AgentHarness(cfg)
        try:
            result = harness.run("Write note.txt and take a desktop screenshot.")
        finally:
            harness.close()
    finally:
        t_server.shutdown()
        s_server.shutdown()
        t_server.server_close()
        s_server.server_close()

    assert result.status == "completed"
    assert result.final_answer == "Smoke verified."
    assert workspace_file.read_text(encoding="utf-8") == "smoke-ok"
    assert trussium_calls[0]["model"] == "qwen2.5-coder"
    assert trussium_calls[2]["model"] == "gemini-2.5-pro"
