from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from trussium_agent_harness.session_sync import (
    CloudSessionSyncClient,
    SessionSyncError,
    SessionVersionConflictError,
)


def _make_session_sync_transport(
    recorded: list[tuple[str, str, dict[str, Any] | None, dict[str, str]]],
) -> httpx.MockTransport:
    store: dict[str, dict[str, Any]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        recorded.append((request.method, request.url.path, body, dict(request.headers)))
        path = request.url.path

        if request.method == "POST" and path == "/v1/sessions/sync":
            assert body is not None
            if not body.get("opt_in"):
                return httpx.Response(400, json={"error": "opt_in_required"})
            sid = body["session_id"]
            existing = store.get(sid)
            expected_version = body.get("version", 0)
            if existing is None:
                if expected_version != 0:
                    return httpx.Response(
                        409,
                        json={"error": "session_version_conflict", "current_version": 0},
                    )
                rec = {
                    "id": sid,
                    "workspace_id": body.get("workspace_id", "ws-1"),
                    "opt_in": True,
                    "version": 1,
                    "title": body.get("title", ""),
                    "device_id": body.get("device_id", ""),
                    "messages": body.get("messages", []),
                    "retention_days": body.get("retention_days", 30),
                }
                store[sid] = rec
                return httpx.Response(200, json={"session": rec})

            if expected_version != existing["version"]:
                return httpx.Response(
                    409,
                    json={
                        "error": "session_version_conflict",
                        "current_version": existing["version"],
                        "session": existing,
                    },
                )
            updated = {
                **existing,
                "version": existing["version"] + 1,
                "messages": body.get("messages", existing["messages"]),
            }
            store[sid] = updated
            return httpx.Response(200, json={"session": updated})

        if request.method == "GET" and path == "/v1/sessions":
            return httpx.Response(200, json={"sessions": list(store.values())})

        if request.method == "GET" and path.startswith("/v1/sessions/"):
            sid = path.removeprefix("/v1/sessions/")
            rec = store.get(sid)
            if rec is None:
                return httpx.Response(404, json={"error": "session_not_found"})
            return httpx.Response(200, json={"session": rec})

        if request.method == "DELETE" and path.startswith("/v1/sessions/"):
            sid = path.removeprefix("/v1/sessions/")
            if sid not in store:
                return httpx.Response(404, json={"error": "session_not_found"})
            del store[sid]
            return httpx.Response(200, json={"deleted": True, "id": sid})

        return httpx.Response(404, json={"error": "not_found"})

    return httpx.MockTransport(handler)


def test_session_sync_opt_in_payload_conflict_and_deletion() -> None:
    recorded: list[tuple[str, str, dict[str, Any] | None, dict[str, str]]] = []
    client = CloudSessionSyncClient(
        "https://cloud.trussium.test",
        api_token="api-tok-1",
        tenant_id="tenant-1",
        workspace_id="ws-1",
        transport=_make_session_sync_transport(recorded),
    )

    async def run() -> None:
        # Opt-in false is rejected by server
        with pytest.raises(SessionSyncError) as opt_err:
            await client.sync_session("sess-1", opt_in=False, version=0)
        assert opt_err.value.status_code == 400
        assert opt_err.value.detail == "opt_in_required"

        # Initial opt-in sync creates version 1
        res1 = await client.sync_session(
            "sess-1",
            opt_in=True,
            version=0,
            title="Laptop Session",
            device_id="macbook-pro",
            messages=[{"role": "user", "content": "hello"}],
            retention_days=14,
        )
        assert res1["session"]["version"] == 1
        assert res1["session"]["opt_in"] is True
        assert res1["session"]["retention_days"] == 14

        # List & get
        listed = await client.list_sessions()
        assert len(listed["sessions"]) == 1
        fetched = await client.get_session("sess-1")
        assert fetched["session"]["id"] == "sess-1"

        # Update to version 2
        res2 = await client.sync_session(
            "sess-1",
            opt_in=True,
            version=1,
            messages=[
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "hi"},
            ],
        )
        assert res2["session"]["version"] == 2

        # Stale version 1 raises SessionVersionConflictError (409)
        with pytest.raises(SessionVersionConflictError) as conflict_err:
            await client.sync_session("sess-1", opt_in=True, version=1)
        assert conflict_err.value.status_code == 409
        assert conflict_err.value.detail == "session_version_conflict"
        assert conflict_err.value.current_version == 2
        assert conflict_err.value.server_session is not None
        assert conflict_err.value.server_session["version"] == 2

        # Delete removes session
        deleted = await client.delete_session("sess-1")
        assert deleted["deleted"] is True
        with pytest.raises(SessionSyncError) as not_found:
            await client.get_session("sess-1")
        assert not_found.value.status_code == 404

    asyncio.run(run())

    # Verify opt-in payload and auth headers on initial sync
    sync_calls = [item for item in recorded if item[0] == "POST" and item[1] == "/v1/sessions/sync"]
    assert sync_calls[1][2] == {
        "session_id": "sess-1",
        "opt_in": True,
        "version": 0,
        "workspace_id": "ws-1",
        "title": "Laptop Session",
        "device_id": "macbook-pro",
        "messages": [{"role": "user", "content": "hello"}],
        "retention_days": 14,
    }
    assert sync_calls[1][3]["authorization"] == "Bearer api-tok-1"
    assert sync_calls[1][3]["x-tenant-id"] == "tenant-1"
    assert sync_calls[1][3]["x-workspace-id"] == "ws-1"
