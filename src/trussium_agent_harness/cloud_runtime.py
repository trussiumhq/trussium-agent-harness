"""Client bridge for trussium-cloud-api /v1/runtimes endpoints."""

from __future__ import annotations

import os
from collections.abc import Sequence
from typing import Any

import httpx


class CloudRuntimeError(RuntimeError):
    """Raised when trussium-cloud-api returns an error response."""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class CloudRuntimeBridge:
    """Async HTTP client wrapping trussium-cloud-api's /v1/runtimes API."""

    def __init__(
        self,
        cloud_api_url: str,
        *,
        api_token: str | None = None,
        tenant_id: str | None = None,
        timeout: float = 10.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        normalized_url = cloud_api_url.strip().rstrip("/")
        if not normalized_url:
            raise ValueError("cloud_api_url is required")
        self.cloud_api_url = normalized_url
        self.api_token = (
            api_token if api_token is not None else os.getenv("TRUSSIUM_CLOUD_API_TOKEN", "")
        ).strip() or None
        self.tenant_id = (
            tenant_id if tenant_id is not None else os.getenv("TRUSSIUM_CLOUD_TENANT_ID", "")
        ).strip() or None
        self.timeout = timeout
        self._transport = transport

    def _build_headers(self, *, runtime_token: str | None = None) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        elif runtime_token:
            headers["Authorization"] = f"Bearer {runtime_token}"
        if runtime_token:
            headers["X-Runtime-Token"] = runtime_token
        if self.tenant_id:
            headers["X-Tenant-ID"] = self.tenant_id
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        runtime_token: str | None = None,
    ) -> dict[str, Any]:
        url = f"{self.cloud_api_url}{path}"
        client_kwargs: dict[str, Any] = {"timeout": self.timeout}
        if self._transport is not None:
            client_kwargs["transport"] = self._transport
        headers = self._build_headers(runtime_token=runtime_token)
        async with httpx.AsyncClient(**client_kwargs) as client:
            res = await client.request(method, url, json=json, headers=headers or None)
        if res.status_code >= 400:
            detail = self._extract_error_detail(res)
            raise CloudRuntimeError(res.status_code, detail)
        if not res.content:
            return {}
        data = res.json()
        return data if isinstance(data, dict) else {"data": data}

    @staticmethod
    def _extract_error_detail(res: httpx.Response) -> str:
        content_type = res.headers.get("content-type", "")
        if "application/json" in content_type:
            try:
                body = res.json()
                if isinstance(body, dict):
                    for key in ("detail", "error", "message"):
                        val = body.get(key)
                        if isinstance(val, str) and val.strip():
                            return val.strip()
            except Exception:
                pass
        return res.text[:200] or f"Cloud API error ({res.status_code})"

    async def list_runtimes(self) -> dict[str, Any]:
        """List registered runtimes from trussium-cloud-api."""
        return await self._request("GET", "/v1/runtimes")

    async def register(
        self,
        name: str,
        workspace_id: str,
        capabilities: Sequence[str] | None = None,
        *,
        ttl_seconds: int | None = None,
    ) -> dict[str, Any]:
        """Register a runtime and return the runtime record and token."""
        payload: dict[str, Any] = {
            "name": name,
            "workspace_id": workspace_id,
            "capabilities": list(capabilities or ()),
        }
        if ttl_seconds is not None:
            payload["ttl_seconds"] = ttl_seconds
        return await self._request("POST", "/v1/runtimes/register", json=payload)

    async def heartbeat(
        self,
        runtime_id: str,
        runtime_token: str,
        *,
        workspace_id: str | None = None,
    ) -> dict[str, Any]:
        """Send a runtime heartbeat using the runtime token."""
        payload: dict[str, Any] = {"token": runtime_token}
        if workspace_id:
            payload["workspace_id"] = workspace_id
        return await self._request(
            "POST",
            f"/v1/runtimes/{runtime_id}/heartbeat",
            json=payload,
            runtime_token=runtime_token,
        )

    async def post_event(
        self,
        runtime_id: str,
        runtime_token: str | None,
        event: dict[str, Any],
    ) -> dict[str, Any]:
        """Deliver a runtime event to trussium-cloud-api."""
        return await self._request(
            "POST",
            f"/v1/runtimes/{runtime_id}/events",
            json=event,
            runtime_token=runtime_token,
        )

    async def revoke(self, runtime_id: str) -> dict[str, Any]:
        """Revoke a registered runtime."""
        return await self._request("DELETE", f"/v1/runtimes/{runtime_id}")

    async def route_approval(
        self,
        runtime_id: str,
        approval_payload: dict[str, Any],
    ) -> dict[str, Any]:
        """Route an approval decision to a registered runtime."""
        return await self._request(
            "POST",
            f"/v1/runtimes/{runtime_id}/approvals",
            json=approval_payload,
        )
