"""Async client for trussium-cloud-api opt-in cross-device session sync."""

from __future__ import annotations

import os
from typing import Any

import httpx


class SessionSyncError(RuntimeError):
    """Raised when trussium-cloud-api session sync returns an error response."""

    def __init__(
        self,
        status_code: int,
        detail: str,
        *,
        current_version: int | None = None,
        server_session: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        self.current_version = current_version
        self.server_session = server_session


class SessionVersionConflictError(SessionSyncError):
    """Raised on HTTP 409 session_version_conflict during optimistic concurrency sync."""


class CloudSessionSyncClient:
    """Async HTTP client wrapping trussium-cloud-api's /v1/sessions endpoints."""

    def __init__(
        self,
        cloud_api_url: str,
        *,
        api_token: str | None = None,
        tenant_id: str | None = None,
        workspace_id: str | None = None,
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
        self.workspace_id = (
            workspace_id if workspace_id is not None else os.getenv("TRUSSIUM_CLOUD_WORKSPACE_ID", "")
        ).strip() or None
        self.timeout = timeout
        self._transport = transport

    def _build_headers(self, *, workspace_id: str | None = None) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        if self.tenant_id:
            headers["X-Tenant-ID"] = self.tenant_id
        effective_workspace = (workspace_id or self.workspace_id or "").strip()
        if effective_workspace:
            headers["X-Workspace-ID"] = effective_workspace
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        params: dict[str, str] | None = None,
        workspace_id: str | None = None,
    ) -> dict[str, Any]:
        url = f"{self.cloud_api_url}{path}"
        client_kwargs: dict[str, Any] = {"timeout": self.timeout}
        if self._transport is not None:
            client_kwargs["transport"] = self._transport
        headers = self._build_headers(workspace_id=workspace_id)
        async with httpx.AsyncClient(**client_kwargs) as client:
            res = await client.request(
                method,
                url,
                json=json,
                params=params or None,
                headers=headers or None,
            )
        if res.status_code >= 400:
            raise self._build_error(res)
        if not res.content:
            return {}
        data = res.json()
        return data if isinstance(data, dict) else {"data": data}

    @staticmethod
    def _build_error(res: httpx.Response) -> SessionSyncError:
        detail = res.text[:200] or f"Cloud API error ({res.status_code})"
        current_version: int | None = None
        server_session: dict[str, Any] | None = None
        content_type = res.headers.get("content-type", "")
        if "application/json" in content_type:
            try:
                body = res.json()
                if isinstance(body, dict):
                    for key in ("detail", "error", "message"):
                        val = body.get(key)
                        if isinstance(val, str) and val.strip():
                            detail = val.strip()
                            break
                    if isinstance(body.get("current_version"), int):
                        current_version = body["current_version"]
                    if isinstance(body.get("session"), dict):
                        server_session = body["session"]
            except Exception:
                pass
        if res.status_code == 409:
            return SessionVersionConflictError(
                res.status_code,
                detail,
                current_version=current_version,
                server_session=server_session,
            )
        return SessionSyncError(
            res.status_code,
            detail,
            current_version=current_version,
            server_session=server_session,
        )

    async def list_sessions(self, *, workspace_id: str | None = None) -> dict[str, Any]:
        """List opt-in synced sessions for the current tenant/workspace."""
        effective_ws = (workspace_id or self.workspace_id or "").strip()
        params = {"workspace_id": effective_ws} if effective_ws else None
        return await self._request("GET", "/v1/sessions", params=params, workspace_id=workspace_id)

    async def get_session(
        self,
        session_id: str,
        *,
        workspace_id: str | None = None,
    ) -> dict[str, Any]:
        """Fetch a single synced session by ID."""
        effective_ws = (workspace_id or self.workspace_id or "").strip()
        params = {"workspace_id": effective_ws} if effective_ws else None
        return await self._request(
            "GET",
            f"/v1/sessions/{session_id}",
            params=params,
            workspace_id=workspace_id,
        )

    async def sync_session(
        self,
        session_id: str,
        *,
        opt_in: bool = True,
        version: int = 0,
        workspace_id: str | None = None,
        title: str | None = None,
        device_id: str | None = None,
        messages: list[dict[str, Any]] | None = None,
        state: dict[str, Any] | None = None,
        metadata: dict[str, Any] | None = None,
        retention_days: int | None = None,
    ) -> dict[str, Any]:
        """Push an opt-in session snapshot with optimistic concurrency version."""
        effective_ws = (workspace_id or self.workspace_id or "").strip()
        payload: dict[str, Any] = {
            "session_id": session_id,
            "opt_in": bool(opt_in),
            "version": version,
        }
        if effective_ws:
            payload["workspace_id"] = effective_ws
        if title is not None:
            payload["title"] = title
        if device_id is not None:
            payload["device_id"] = device_id
        if messages is not None:
            payload["messages"] = messages
        if state is not None:
            payload["state"] = state
        if metadata is not None:
            payload["metadata"] = metadata
        if retention_days is not None:
            payload["retention_days"] = retention_days
        return await self._request(
            "POST",
            "/v1/sessions/sync",
            json=payload,
            workspace_id=effective_ws or None,
        )

    async def delete_session(
        self,
        session_id: str,
        *,
        workspace_id: str | None = None,
    ) -> dict[str, Any]:
        """Delete a synced session from trussium-cloud-api."""
        effective_ws = (workspace_id or self.workspace_id or "").strip()
        params = {"workspace_id": effective_ws} if effective_ws else None
        return await self._request(
            "DELETE",
            f"/v1/sessions/{session_id}",
            params=params,
            workspace_id=workspace_id,
        )
