"""Outbound WebSocket relay client for remote harness control."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import quote

import websockets


class HarnessRelayClient:
    """Connects outbound to trussium-cloud-api and dispatches relayed commands."""

    def __init__(
        self,
        cloud_url: str,
        token: str,
        harness_id: str,
        handler: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    ) -> None:
        self.cloud_url = cloud_url.rstrip("/")
        self.token = token
        self.harness_id = harness_id
        self.handler = handler
        self._last_seq = 0

    def ws_url(self) -> str:
        base = self.cloud_url.replace("https://", "wss://").replace("http://", "ws://")
        return f"{base}/v1/harness/connect?harness_id={quote(self.harness_id, safe='')}"

    async def process_message(self, raw: str) -> str:
        payload = json.loads(raw)
        seq = int(payload.get("seq") or 0)
        if seq and seq <= self._last_seq:
            return json.dumps({"id": payload.get("id", ""), "error": "replayed_seq"})
        if seq:
            self._last_seq = seq
        result = await self.handler(payload)
        return json.dumps({"id": payload.get("id", ""), "result": result})

    async def run_once(self) -> None:
        headers = {"Authorization": f"Bearer {self.token}"}
        async with websockets.connect(self.ws_url(), additional_headers=headers) as ws:
            async for raw in ws:
                reply = await self.process_message(str(raw))
                await ws.send(reply)
