"""Local FastAPI + SSE server for the Trussium Agent Harness UI."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import math
import os
import queue
import re
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse, urlunparse

import httpx
import uvicorn
import websockets
from fastapi import (
    Body,
    FastAPI,
    File,
    Header,
    HTTPException,
    Response,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from trussium_sdk import APIError, TrussiumClient

from trussium_agent_harness.checkpoints import (
    CheckpointConflictError,
    FileCheckpointRecorder,
    undo_run_checkpoints,
)
from trussium_agent_harness.cloud_runtime import CloudRuntimeBridge, CloudRuntimeError
from trussium_agent_harness.credentials import CloudCredentialStore
from trussium_agent_harness.code_review import (
    ReviewError,
    github_file,
    github_slug,
    local_changes,
    local_patch,
    local_repository,
)
from trussium_agent_harness.config import (
    DEFAULT_CLOUD_SANDBOX_URL,
    DEFAULT_CLOUD_TRUSSIUM_URL,
    DEFAULT_K8S_SANDBOX_URL,
    DEFAULT_K8S_TRUSSIUM_URL,
    HarnessConfig,
    RuntimeTarget,
)
from trussium_agent_harness.fleet_approval import canonical_json, issue_approval_header
from trussium_agent_harness.fleet_discovery import discover_sandbox_nodes
from trussium_agent_harness.harness_surface import HarnessSurface
from trussium_agent_harness.loop import AgentHarness, MCPSandboxClient
from trussium_agent_harness.model_discovery import (
    ModelCatalog,
    ModelDiscoveryCache,
    ModelDiscoveryScope,
)
from trussium_agent_harness.session_sync import (
    CloudSessionSyncClient,
    SessionSyncError,
    SessionVersionConflictError,
)
from trussium_agent_harness.store import (
    FleetPairRequest,
    HarnessSettings,
    HarnessSettingsResponse,
    HarnessSettingsUpdate,
    HarnessStore,
    ProjectCreate,
    ProjectFolder,
    ProjectFolderCreate,
    ProjectRecord,
    RunFileCheckpointInfo,
    RunRecord,
    SessionCreate,
    SessionMessage,
    SessionRecord,
    SessionUpdate,
)
from trussium_agent_harness.worker_tls import worker_tls_verify
from trussium_agent_harness.update_policy import normalize_update_policy, update_attempt_is_pending, update_attempt_is_stale, update_policy_allows_attempt

FLEET_MUTATING_TOOLS = frozenset({
    "write_file", "edit_file", "run_command", "browser_navigate", "browser_click",
    "browser_click_at", "browser_type", "browser_type_text", "browser_press_key",
    "browser_scroll", "browser_back", "browser_forward", "desktop_click", "desktop_type",
    "desktop_hotkey", "desktop_scroll", "app_focus",
})
from trussium_agent_harness.trace_refiner import propose_from_trace

logger = logging.getLogger(__name__)


class ProjectMemoryUpdate(BaseModel):
    content: str


class ProjectSurfaceUpdate(BaseModel):
    instructions: str | None = None
    guardrails: str | None = None
    lessons: str | None = None


class ProjectLessonCreate(BaseModel):
    lesson: str = Field(min_length=1, max_length=2000)


class TraceRefineRequest(BaseModel):
    status: str
    steps: int = 1
    final_answer: str = ""
    events: list[dict[str, Any]] = Field(default_factory=list)


class SkillTrustRequest(BaseModel):
    project_id: str | None = None
    sha256: str | None = None


class CloudSessionSyncRequest(BaseModel):
    opt_in: bool = False
    version: int = 0
    retention_days: int = 30
    workspace_id: str | None = None


class SpaceItemCreate(BaseModel):
    project_id: str | None = None
    name: str = Field(min_length=1, max_length=260)
    kind: str = "file"  # "file" | "folder" | "link"
    url: str | None = None
    content_b64: str | None = None


class SpaceItemUpdate(BaseModel):
    project_id: str | None = None
    starred: bool | None = None
    shared: bool | None = None


class RunStartRequest(BaseModel):
    goal: str = Field(min_length=1, max_length=8000)
    project_id: str | None = None
    target: RuntimeTarget | None = None
    session_id: str | None = None
    node_id: str | None = None
    coding_model: str | None = None
    vision_model: str | None = None
    max_steps: int = Field(default=20, ge=1, le=100)
    max_tokens: int | None = Field(default=None, ge=1)
    reasoning_effort: str = "auto"
    max_cost_usd: float | None = Field(default=None, gt=0.0)


# Safe defaults for a shared free-tier harness. Cloud-side quotas remain authoritative.
FREE_TIER_MAX_STEPS = 12
FREE_TIER_MAX_OUTPUT_TOKENS = 4096


class CloudAuthLoginRequest(BaseModel):
    token: str = Field(min_length=1)
    email: str | None = None
    plan: str = "free"
    cloud_url: str = DEFAULT_CLOUD_TRUSSIUM_URL


class SetupVerifyRequest(BaseModel):
    model: str | None = None
    runtime_url: str | None = None
    target: RuntimeTarget | None = None


class ApprovalDecisionRequest(BaseModel):
    approved: bool


class WorkerUpdateRequest(BaseModel):
    confirm: bool = False


class UndoRunRequest(BaseModel):
    force: bool = False


class BrowserNavigateRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2048)
    node_id: str | None = None
    run_id: str | None = None


class BrowserScrollRequest(BaseModel):
    delta_x: int = Field(default=0, ge=-5000, le=5000)
    delta_y: int = Field(default=500, ge=-5000, le=5000)
    node_id: str | None = None
    run_id: str | None = None


class BrowserScreenshotRequest(BaseModel):
    full_page: bool = False
    node_id: str | None = None
    run_id: str | None = None


class BrowserClickRequest(BaseModel):
    x: int = Field(ge=0, le=10000)
    y: int = Field(ge=0, le=10000)
    node_id: str | None = None
    run_id: str | None = None


class BrowserTypeRequest(BaseModel):
    text: str = Field(default="", max_length=4000)
    key: str | None = Field(default=None, max_length=64)
    submit: bool = False
    node_id: str | None = None
    run_id: str | None = None


class FleetToolRequest(BaseModel):
    node_id: str | None = None
    run_id: str | None = None


class DesktopClickRequest(FleetToolRequest):
    x: int = Field(ge=0, le=10000)
    y: int = Field(ge=0, le=10000)


class DesktopTypeRequest(FleetToolRequest):
    text: str = Field(min_length=1, max_length=4000)


class DesktopHotkeyRequest(FleetToolRequest):
    keys: list[str] = Field(min_length=1, max_length=8)


class DesktopScrollRequest(FleetToolRequest):
    delta_x: int = Field(default=0, ge=-5000, le=5000)
    delta_y: int = Field(default=500, ge=-5000, le=5000)


class DesktopScreenshotRequest(FleetToolRequest):
    max_dim: int = Field(default=1600, ge=128, le=4096)


class FilesSearchRequest(FleetToolRequest):
    query: str = Field(min_length=1, max_length=500)
    path: str = Field(default=".", min_length=1, max_length=512)


class FilesReadRequest(FleetToolRequest):
    path: str = Field(min_length=1, max_length=512)
    start_line: int = Field(default=1, ge=1)
    end_line: int = Field(default=200, ge=1, le=2000)


@dataclass
class _ActiveRun:
    node_id: str | None = None
    events: queue.Queue[dict[str, Any] | None] = field(default_factory=queue.Queue)
    history: list[dict[str, Any]] = field(default_factory=list)
    approval_event: threading.Event = field(default_factory=threading.Event)
    approval_lock: threading.Lock = field(default_factory=threading.Lock)
    approval_decision: bool = False
    pending_approval: bool = False
    finished: bool = False
    resume_event: threading.Event = field(default_factory=threading.Event)
    paused: bool = False
    cancelled: bool = False
    cancelled_subagents: set[str] = field(default_factory=set)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def __post_init__(self) -> None:
        self.resume_event.set()

    def cancel(self) -> None:
        with self.lock:
            self.cancelled = True
            self.approval_decision = False
            self.approval_event.set()
            self.paused = False
            self.resume_event.set()

    def is_cancelled(self) -> bool:
        with self.lock:
            return self.cancelled

    def cancel_subagent(self, subagent_id: str) -> None:
        with self.lock:
            self.cancelled_subagents.add(subagent_id)

    def is_subagent_cancelled(self, subagent_id: str) -> bool:
        with self.lock:
            return subagent_id in self.cancelled_subagents

    def pause(self) -> None:
        with self.lock:
            self.paused = True
            self.resume_event.clear()

    def resume(self) -> None:
        with self.lock:
            self.paused = False
            self.resume_event.set()

    def wait_if_paused(self) -> None:
        self.resume_event.wait(timeout=300.0)

    def push(self, event: dict[str, Any] | None) -> None:
        if event is not None:
            with self.lock:
                self.history.append(event)
        self.events.put(event)


HarnessFactory = Callable[
    [
        HarnessConfig,
        Callable[[str, Mapping[str, Any]], bool],
        Callable[[dict[str, Any]], None],
    ],
    AgentHarness,
]


def _default_harness_factory(
    config: HarnessConfig,
    approval_prompt: Callable[[str, Mapping[str, Any]], bool],
    on_event: Callable[[dict[str, Any]], None],
) -> AgentHarness:
    return AgentHarness(config, approval_prompt=approval_prompt, on_event=on_event)


from functools import lru_cache


@lru_cache(maxsize=2)
def _get_local_whisper_model(model_name: str) -> Any:
    from faster_whisper import WhisperModel  # type: ignore[import-not-found]

    return WhisperModel(model_name, compute_type="int8")


def create_app(
    *,
    store: HarnessStore | None = None,
    static_dir: Path | None = None,
    harness_factory: HarnessFactory | None = None,
    sandbox_factory: Callable[[str, str], MCPSandboxClient] | None = None,
) -> FastAPI:
    owned_store = store is None
    active_store = store or HarnessStore()
    factory = harness_factory or _default_harness_factory
    worker_verify = worker_tls_verify()
    make_sandbox = sandbox_factory or (
        lambda endpoint, token: MCPSandboxClient(endpoint, token, verify=worker_verify)
    )
    ui_dir = static_dir or (Path(__file__).resolve().parent / "static")
    active_runs: dict[str, _ActiveRun] = {}
    runs_lock = threading.Lock()
    discovery_cache = ModelDiscoveryCache()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        scheduler_task = asyncio.create_task(_worker_update_scheduler())
        try:
            yield
        finally:
            scheduler_task.cancel()
            try:
                await scheduler_task
            except asyncio.CancelledError:
                pass
            if owned_store:
                active_store.close()

    app = FastAPI(title="Trussium Agent Harness UI", version="0.1.0", lifespan=lifespan)
    ui_origins = [
        value.strip()
        for value in os.environ.get(
            "TRUSSIUM_HARNESS_UI_ORIGINS",
            "http://localhost:5173,http://127.0.0.1:5173,tauri://localhost,http://tauri.localhost,https://tauri.localhost",
        ).split(",")
        if value.strip()
    ]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=ui_origins,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def protect_fleet_api(request, call_next):
        # Fleet registration, run approvals, and remote computer/files actions
        # remain same-origin so a hostile page cannot trigger a hub operation.
        protected_paths = (
            "/api/nodes", "/api/runs/", "/api/browser/", "/api/desktop/", "/api/files/",
            "/api/review/", "/api/sandboxes",
        )
        if request.url.path.startswith(protected_paths) or (
            request.url.path.startswith("/api/projects/") and "/review" in request.url.path
        ):
            origin = request.headers.get("origin")
            same_origin = origin == f"{request.url.scheme}://{request.url.netloc}"
            if origin and not same_origin and origin not in ui_origins:
                return Response(status_code=403, content="cross-origin fleet request blocked")
            if request.headers.get("sec-fetch-site") == "cross-site" and origin not in ui_origins:
                return Response(status_code=403, content="cross-site fleet request blocked")
        return await call_next(request)

    @app.get("/health/live")
    async def health_live() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/favicon.ico", include_in_schema=False)
    async def favicon() -> Response:
        return Response(status_code=204)

    @app.get("/api/projects")
    async def list_projects() -> list[ProjectRecord]:
        return active_store.list_projects()

    @app.post("/api/projects", status_code=201)
    async def create_project(payload: ProjectCreate) -> ProjectRecord:
        record = active_store.create_project(payload)
        discovery_cache.invalidate()
        return record

    @app.delete("/api/projects/{project_id}")
    async def delete_project(project_id: str) -> dict[str, bool]:
        if not active_store.delete_project(project_id):
            raise HTTPException(status_code=404, detail="project_not_found")
        discovery_cache.invalidate()
        return {"deleted": True}

    def _public_settings(settings: HarnessSettings) -> HarnessSettingsResponse:
        def configured(field: str, env_name: str) -> bool:
            value = getattr(settings, field) or os.getenv(env_name, "")
            return bool(str(value).strip())

        return HarnessSettingsResponse(
            trussium_url=settings.trussium_url,
            mcp_sandbox_url=settings.mcp_sandbox_url,
            coding_model=settings.coding_model,
            vision_model=settings.vision_model,
            fallback_model=settings.fallback_model,
            cf_account_id=settings.cf_account_id,
            desktop_backend=settings.desktop_backend,
            screenshot_max_dim=settings.screenshot_max_dim,
            approval_mode=settings.approval_mode,
            mcp_sandbox_token_configured=configured("mcp_sandbox_token", "MCP_SANDBOX_TOKEN"),
            gemini_api_key_configured=configured("gemini_api_key", "GEMINI_API_KEY"),
            openai_api_key_configured=configured("openai_api_key", "OPENAI_API_KEY"),
            anthropic_api_key_configured=configured("anthropic_api_key", "ANTHROPIC_API_KEY"),
            cf_api_token_configured=configured("cf_api_token", "CF_API_TOKEN"),
        )

    @app.get("/api/settings")
    async def get_settings() -> HarnessSettingsResponse:
        return _public_settings(active_store.get_settings())

    @app.put("/api/settings")
    async def update_settings(payload: HarnessSettingsUpdate) -> HarnessSettingsResponse:
        current = active_store.get_settings()
        updates = payload.model_dump(exclude_unset=True, exclude={"clear_secret_fields"})
        for field in (
            "mcp_sandbox_token",
            "gemini_api_key",
            "openai_api_key",
            "anthropic_api_key",
            "cf_api_token",
        ):
            if not updates.get(field):
                updates.pop(field, None)
        for field in payload.clear_secret_fields:
            updates[field] = ""
        updated = active_store.update_settings(current.model_copy(update=updates))
        discovery_cache.invalidate()
        return _public_settings(updated)

    cloud_credentials = CloudCredentialStore()

    def _read_cloud_credentials() -> dict[str, Any] | None:
        return cloud_credentials.read()

    def _stored_cloud_token() -> str:
        """Return a non-expired Firebase ID token, without logging or exposing it."""
        try:
            data = _read_cloud_credentials()
            token = str(data.get("token") or "").strip() if isinstance(data, dict) else ""
            parts = token.split(".")
            if len(parts) == 3:
                padded = parts[1] + ("=" * ((4 - len(parts[1]) % 4) % 4))
                claims = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
                exp = claims.get("exp")
                if isinstance(exp, (int, float)) and exp <= time.time():
                    return ""
            return token
        except (OSError, ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError):
            return ""

    def _stored_cloud_token_expired() -> bool:
        """Report whether credentials contain a Firebase token whose expiry has passed."""
        try:
            data = _read_cloud_credentials()
            token = str(data.get("token") or "").strip() if isinstance(data, dict) else ""
            parts = token.split(".")
            if len(parts) != 3:
                return False
            padded = parts[1] + ("=" * ((4 - len(parts[1]) % 4) % 4))
            claims = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
            exp = claims.get("exp")
            return isinstance(exp, (int, float)) and exp <= time.time()
        except (OSError, ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError):
            return False

    @app.get("/api/auth/status")
    async def get_auth_status() -> dict[str, Any]:
        """Return Trussium Cloud sign-in status without exposing the raw token."""
        data = _read_cloud_credentials()
        if isinstance(data, dict) and _stored_cloud_token():
            return {
                "signed_in": True,
                "email": data.get("email") or "Connected",
                "plan": data.get("plan") or "free",
                "cloud_url": data.get("cloud_url") or DEFAULT_CLOUD_TRUSSIUM_URL,
                "credential_storage": cloud_credentials.mode,
            }
        result = {
            "signed_in": False,
            "email": None,
            "plan": None,
            "cloud_url": DEFAULT_CLOUD_TRUSSIUM_URL,
            "credential_storage": cloud_credentials.mode,
        }
        if _stored_cloud_token_expired():
            result["auth_error"] = "expired"
        return result

    @app.get("/api/auth/callback")
    async def auth_callback(token: str = "", email: str = "") -> Any:
        from fastapi.responses import RedirectResponse

        if token.strip():
            await post_auth_login(
                CloudAuthLoginRequest(token=token.strip(), email=email.strip() or None)
            )
        return RedirectResponse(url="/")

    @app.post("/api/auth/login")
    async def post_auth_login(req: CloudAuthLoginRequest) -> dict[str, Any]:
        """Store Trussium Cloud credentials in the OS key store when available."""
        payload = {
            "token": req.token.strip(),
            "email": (req.email or "").strip() or "Connected",
            "plan": req.plan.strip() or "free",
            "cloud_url": req.cloud_url.strip() or DEFAULT_CLOUD_TRUSSIUM_URL,
        }
        storage = cloud_credentials.write(payload)
        return {
            "signed_in": True,
            "email": payload["email"],
            "plan": payload["plan"],
            "cloud_url": payload["cloud_url"],
            "credential_storage": storage,
        }

    @app.post("/api/auth/logout")
    async def post_auth_logout() -> dict[str, Any]:
        """Remove stored Trussium Cloud credentials."""
        cloud_credentials.delete()
        return {
            "signed_in": False,
            "email": None,
            "plan": None,
            "cloud_url": DEFAULT_CLOUD_TRUSSIUM_URL,
            "credential_storage": cloud_credentials.mode,
        }

    @app.get("/api/telemetry/providers")
    async def get_provider_telemetry() -> dict[str, Any]:
        """Proxy per-provider token, cost, latency, and fallback telemetry from Trussium runtime."""
        url = f"{HarnessSettings().trussium_url.rstrip('/')}/v1/telemetry/providers"
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                resp = await client.get(url)
                if resp.status_code == 200:
                    data = resp.json()
                    if isinstance(data, dict):
                        return data
        except (httpx.HTTPError, ValueError):
            pass
        return {
            "providers": [],
            "totals": {
                "requests": 0,
                "fallbacks": 0,
                "total_tokens": 0,
                "cloud_tokens": 0,
                "local_tokens": 0,
                "estimated_cost_usd": 0.0,
            },
            "daily_history": [],
        }

    def _discover_catalog(runtime_url: str) -> ModelCatalog:
        found: list[str] = []
        cacheable = True
        reported_limits: dict[str, int] = {}
        ambiguous_limits: set[str] = set()
        runtime_models_url = f"{runtime_url.rstrip('/')}/v1/models"
        with httpx.Client(timeout=2.0) as client:
            for url in (runtime_models_url, "http://127.0.0.1:11434/api/tags"):
                try:
                    resp = client.get(url)
                    if resp.status_code != 200:
                        if resp.status_code not in {404, 405}:
                            cacheable = False
                        continue
                    data = resp.json()
                    if not isinstance(data, Mapping) or not any(
                        isinstance(data.get(key), list) for key in ("data", "models")
                    ):
                        cacheable = False
                        continue
                    for key in ("data", "models"):
                        items = data.get(key)
                        if not isinstance(items, list):
                            if key in data:
                                cacheable = False
                            continue
                        for item in items:
                            if not isinstance(item, Mapping):
                                cacheable = False
                                continue
                            name = item.get("id") or item.get("name")
                            if not isinstance(name, str) or not name:
                                cacheable = False
                                continue
                            if name.endswith(":cloud"):
                                continue
                            if name not in found:
                                found.append(name)
                            # Do not infer by model family or assume the selected
                            # runtime uses the local Ollama serving parameters.
                            limit = item.get("context_length")
                            if (
                                url != runtime_models_url
                                or not isinstance(limit, int)
                                or isinstance(limit, bool)
                                or limit <= 0
                                or name in ambiguous_limits
                            ):
                                continue
                            previous = reported_limits.get(name)
                            if previous is not None and previous != limit:
                                reported_limits.pop(name)
                                ambiguous_limits.add(name)
                            else:
                                reported_limits[name] = limit
                except (httpx.HTTPError, ValueError):
                    cacheable = False
                    continue
        return ModelCatalog(tuple(found), tuple(reported_limits.items()), cacheable and bool(found))

    async def _discover_models(
        settings: HarnessSettings,
        *,
        project_id: str | None,
        runtime_url: str,
        coding_model: str,
        vision_model: str,
    ) -> tuple[list[str], dict[str, int]]:
        scope = ModelDiscoveryScope.from_config(
            project_id=project_id,
            runtime_url=runtime_url,
            discovery_url=settings.trussium_url,
            coding_model=coding_model,
            vision_model=vision_model,
            fallback_model=settings.fallback_model,
        )
        # Preserve the established discovery source for routing candidates.
        # A resolved Kubernetes runtime still cannot inherit that source's limits.
        catalog = await discovery_cache.get(scope, lambda: _discover_catalog(settings.trussium_url))
        found = list(catalog.models)
        if (
            os.environ.get("GEMINI_API_KEY", "").strip()
            or os.environ.get("GOOGLE_API_KEY", "").strip()
        ):
            for gem in ("gemini-3.5-flash-lite", "gemini-2.5-flash"):
                if gem not in found:
                    found.append(gem)
        for configured in (settings.coding_model, settings.vision_model, settings.fallback_model):
            if configured and configured.lower() != "auto" and configured not in found:
                found.append(configured)
        return found, dict(catalog.context_limits)

    def _list_skills_payload(project_id: str | None = None) -> list[dict[str, Any]]:
        from trussium_agent_harness.capabilities import discover_skills, evaluate_skill_trust

        project = active_store.get_project(project_id) if project_id else None
        if project_id and project is None:
            raise HTTPException(status_code=404, detail="Project not found")
        skills = discover_skills(project_root=Path(project.folder_path) if project else None)
        trust_by_name = {t.name: t for t in active_store.list_skill_trusts()}
        return [evaluate_skill_trust(s, trust_by_name.get(s.name)) for s in skills]

    def _find_skill(name: str, project_id: str | None = None) -> Any:
        from trussium_agent_harness.capabilities import discover_skills

        if project_id is not None:
            project = active_store.get_project(project_id)
            if project is None:
                raise HTTPException(status_code=404, detail="Project not found")
            for s in discover_skills(project_root=Path(project.folder_path)):
                if s.name == name:
                    return s
            return None

        for s in discover_skills(project_root=None):
            if s.name == name:
                return s
        for project in active_store.list_projects():
            for s in discover_skills(project_root=Path(project.folder_path), include_user=False):
                if s.name == name:
                    return s
        return None

    @app.get("/api/agents")
    async def list_agents() -> dict[str, Any]:
        from trussium_agent_harness.capabilities import BUILTIN_AGENTS

        return {"agents": BUILTIN_AGENTS}

    @app.get("/api/skills")
    async def list_skills(project_id: str | None = None) -> dict[str, Any]:
        return {"skills": _list_skills_payload(project_id=project_id)}

    @app.post("/api/skills/{name}/trust")
    async def trust_skill(
        name: str,
        project_id: str | None = None,
        payload: SkillTrustRequest | None = Body(default=None),
    ) -> dict[str, Any]:
        from trussium_agent_harness.capabilities import evaluate_skill_trust

        target_project_id = (payload.project_id if payload else None) or project_id
        skill = _find_skill(name, project_id=target_project_id)
        if skill is None:
            raise HTTPException(status_code=404, detail=f"Skill '{name}' not found")
        if payload and payload.sha256 and payload.sha256 != skill.sha256:
            raise HTTPException(status_code=409, detail="Skill sha256 mismatch")

        record = active_store.set_skill_trust(skill.name, skill.sha256, trusted=True)
        return {
            "skill": evaluate_skill_trust(skill, record),
            "trusted": True,
            "sha256": record.sha256,
            "trusted_at": record.trusted_at,
        }

    @app.delete("/api/skills/{name}/trust")
    async def untrust_skill(name: str) -> dict[str, Any]:
        removed = active_store.delete_skill_trust(name)
        return {"name": name, "trusted": False, "removed": removed}

    @app.get("/api/commands")
    async def list_commands(project_id: str | None = None) -> dict[str, Any]:
        from dataclasses import asdict
        from trussium_agent_harness.capabilities import discover_commands

        project = active_store.get_project(project_id) if project_id else None
        if project_id and project is None:
            raise HTTPException(status_code=404, detail="Project not found")
        commands = discover_commands(project_root=Path(project.folder_path) if project else None)
        return {"commands": [asdict(c) for c in commands]}

    @app.get("/api/capabilities")
    async def list_capabilities(project_id: str | None = None) -> dict[str, Any]:
        from dataclasses import asdict
        from trussium_agent_harness.capabilities import BUILTIN_AGENTS, discover_commands

        project = active_store.get_project(project_id) if project_id else None
        if project_id and project is None:
            raise HTTPException(status_code=404, detail="Project not found")
        commands = discover_commands(project_root=Path(project.folder_path) if project else None)
        return {
            "agents": BUILTIN_AGENTS,
            "skills": _list_skills_payload(project_id=project_id),
            "commands": [asdict(c) for c in commands],
        }

    async def _discover_cloudflare_models(cf_account_id: str, cf_api_token: str) -> tuple[list[str], set[str], set[str]]:
        models: list[str] = []
        image_models: set[str] = set()
        stt_models: set[str] = set()
        base_url = f"https://api.cloudflare.com/client/v4/accounts/{quote(cf_account_id, safe='')}/ai/models/search"
        headers = {"Authorization": f"Bearer {cf_api_token}"}
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                for task in ("Text-to-Image", "Automatic Speech Recognition"):
                    res = await client.get(base_url, params={"task": task, "per_page": 10}, headers=headers)
                    if res.status_code >= 400:
                        continue
                    items = (res.json().get("result") or []) if res.headers.get("content-type", "").lower().startswith("application/json") else []
                    names = [str(item.get("name") or "").strip() for item in items if isinstance(item, dict) and item.get("name")]
                    if task == "Text-to-Image" and "@cf/black-forest-labs/flux-1-schnell" in names:
                        names.remove("@cf/black-forest-labs/flux-1-schnell")
                        names.insert(0, "@cf/black-forest-labs/flux-1-schnell")
                    for name in names:
                        if name not in models:
                            models.append(name)
                        if task == "Text-to-Image":
                            image_models.add(name)
                        else:
                            stt_models.add(name)
        except Exception:
            return [], set(), set()
        return models, image_models, stt_models

    @app.get("/api/models")
    async def list_models() -> dict[str, Any]:
        settings = active_store.get_settings()
        discovered, reported_limits = await _discover_models(
            settings,
            project_id=None,
            runtime_url=settings.trussium_url,
            coding_model=settings.coding_model,
            vision_model=settings.vision_model,
        )
        byo_models: list[str] = []
        if settings.openai_api_key.strip():
            byo_models.extend(["gpt-6.2-astra", "gpt-5.4", "gpt-4.1-mini"])
        if settings.anthropic_api_key.strip():
            byo_models.extend(["claude-sonnet-5.5", "claude-opus-4.5"])
        # Keep provider models discoverable in self-hosted mode even before a
        # key is entered; execution will report a clear credentials error until
        # the Gemini provider is configured.
        byo_models.extend(
            [
                "gemini-2.5-flash-lite",
                "gemini-2.5-flash",
                "gemini-3.1-flash-lite",
                "gemini-3.1-flash-lite-image",
                "gemini-3.5-flash-lite",
                "gemini-3.5-pro",
                "gemini-3.8-flash-lite",
                "gemini-4-hydrogen",
                "gemini-4-neon",
                "gemini-4-carbon",
            ]
        )
        for model_name in byo_models:
            if model_name not in discovered:
                discovered.append(model_name)
        cf_account_id = (settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip()
        cf_api_token = (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip()
        cf_image_models: set[str] = set()
        cf_stt_models: set[str] = set()
        if cf_account_id and cf_api_token:
            cf_models, cf_image_models, cf_stt_models = await _discover_cloudflare_models(cf_account_id, cf_api_token)
            for cf_name in cf_models:
                if cf_name not in discovered:
                    discovered.append(cf_name)
        model_capabilities: dict[str, dict[str, Any]] = {}
        for m in discovered:
            if m in cf_image_models:
                model_capabilities[m] = {"chat": False, "code": False, "vision": False, "image_generation": True, "provider": "Cloudflare Workers AI"}
            elif m in cf_stt_models:
                model_capabilities[m] = {"chat": False, "code": False, "vision": False, "image_generation": False, "audio_stt": True, "provider": "Cloudflare Workers AI"}
            else:
                model_capabilities[m] = {"chat": True, "code": True, "vision": True, "image_generation": "image" in m.lower()}
        return {
            "models": discovered,
            "model_context_limits": reported_limits,
            "model_capabilities": model_capabilities,
            "coding_model": settings.coding_model,
            "vision_model": settings.vision_model,
            "fallback_model": settings.fallback_model,
        }

    @app.post("/api/image/generate")
    async def generate_image(payload: dict[str, Any]) -> dict[str, Any]:
        prompt = str(payload.get("prompt") or "").strip()
        if not prompt:
            raise HTTPException(status_code=422, detail="prompt_required")
        settings = active_store.get_settings()
        cf_account_id = (settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip()
        cf_api_token = (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip()
        if not (cf_account_id and cf_api_token):
            raise HTTPException(status_code=503, detail="cf_credentials_missing")
        req_model = str(payload.get("model") or "").strip()
        cf_model = req_model if req_model.startswith("@cf/") and any(k in req_model.lower() for k in ("flux", "phoenix", "lucid", "stable-diffusion", "image")) else "@cf/black-forest-labs/flux-1-schnell"
        cf_url = f"https://api.cloudflare.com/client/v4/accounts/{quote(cf_account_id, safe='')}/ai/run/{cf_model}"
        async with httpx.AsyncClient(timeout=95.0) as client:
            response = await client.post(cf_url, json={"prompt": prompt, "steps": 4}, headers={"Authorization": f"Bearer {cf_api_token}"})
        if response.status_code >= 400:
            raise HTTPException(status_code=response.status_code, detail=f"cf_image_failed: {response.text[:400]}")
        content_type = (response.headers.get("content-type") or "").lower()
        if "application/json" in content_type:
            img_b64 = (response.json().get("result") or {}).get("image")
            if not img_b64:
                raise HTTPException(status_code=502, detail="cf_image_failed: missing image")
            media_type = "image/jpeg"
        else:
            img_b64 = base64.b64encode(response.content).decode("ascii")
            media_type = (response.headers.get("content-type") or "image/jpeg").split(";")[0].strip()
        session_id = payload.get("session_id")
        project_id = payload.get("project_id")
        if not session_id:
            session_id = active_store.create_session(project_id=project_id, title=prompt[:60]).id
        record = active_store.create_run(project_id=project_id, goal=prompt, session_id=session_id)
        answer = f"Generated image with `{cf_model}`:\n\n![Generated image](data:{media_type};base64,{img_b64})"
        active_store.finish_run(record.id, status="finished", steps=1, final_answer=answer)
        active_store.append_session_message(session_id, role="user", content=prompt, run_id=record.id)
        active_store.append_session_message(
            session_id, role="assistant", content=answer, run_id=record.id,
        )
        return {"provider": "cloudflare", "model": cf_model, "session_id": session_id, "image": {"image_data": img_b64, "image_media_type": media_type}}

    @app.get("/api/sessions")
    async def list_sessions() -> list[SessionRecord]:
        return active_store.list_sessions()

    @app.post("/api/sessions", status_code=201)
    async def create_session(payload: SessionCreate) -> SessionRecord:
        return active_store.create_session(project_id=payload.project_id, title=payload.title)

    @app.get("/api/sessions/{session_id}/messages")
    async def list_session_messages(session_id: str) -> list[SessionMessage]:
        if active_store.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="session_not_found")
        return active_store.list_session_messages(session_id)

    @app.delete("/api/sessions/{session_id}", status_code=204)
    async def delete_session(session_id: str) -> None:
        if not active_store.delete_session(session_id):
            raise HTTPException(status_code=404, detail="session_not_found")

    @app.patch("/api/sessions/{session_id}")
    async def rename_session(session_id: str, payload: SessionUpdate) -> SessionRecord:
        updated = active_store.get_session(session_id)
        if updated is not None and payload.title is not None:
            updated = active_store.rename_session(session_id, payload.title)
        if updated is not None and payload.archived is not None:
            updated = active_store.set_session_archived(session_id, payload.archived)
        if updated is not None and "project_id" in payload.model_fields_set:
            updated = active_store.set_session_project(session_id, payload.project_id)
        if updated is None:
            raise HTTPException(status_code=404, detail="session_not_found")
        return updated

    @app.get("/api/projects/{project_id}/folders")
    async def list_project_folders(project_id: str) -> list[ProjectFolder]:
        return active_store.list_project_folders(project_id)

    @app.post("/api/projects/{project_id}/folders", status_code=201)
    async def add_project_folder(project_id: str, payload: ProjectFolderCreate) -> ProjectFolder:
        return active_store.add_project_folder(project_id, payload.path, label=payload.label)

    @app.delete("/api/projects/{project_id}/folders/{folder_id}", status_code=204)
    async def remove_project_folder(project_id: str, folder_id: str) -> None:
        if not active_store.remove_project_folder(project_id, folder_id):
            raise HTTPException(status_code=404, detail="folder_not_found")

    @app.get("/api/projects/{project_id}/memory")
    async def get_project_memory(project_id: str) -> dict[str, str]:
        return {"project_id": project_id, "content": active_store.get_project_memory(project_id)}

    @app.put("/api/projects/{project_id}/memory")
    async def set_project_memory(project_id: str, payload: ProjectMemoryUpdate) -> dict[str, str]:
        content = active_store.set_project_memory(project_id, payload.content)
        return {"project_id": project_id, "content": content}

    @app.get("/api/projects/{project_id}/surface")
    async def get_project_surface(project_id: str) -> dict[str, str]:
        project = active_store.get_project(project_id)
        if project is None:
            raise HTTPException(status_code=404, detail="project_not_found")
        snapshot = HarnessSurface(Path(project.folder_path)).load()
        return {
            "project_id": project_id,
            "instructions": snapshot.instructions,
            "guardrails": snapshot.guardrails,
            "lessons": snapshot.lessons,
        }

    @app.put("/api/projects/{project_id}/surface")
    async def set_project_surface(project_id: str, payload: ProjectSurfaceUpdate) -> dict[str, str]:
        project = active_store.get_project(project_id)
        if project is None:
            raise HTTPException(status_code=404, detail="project_not_found")
        snapshot = HarnessSurface(Path(project.folder_path)).save(
            instructions=payload.instructions,
            guardrails=payload.guardrails,
            lessons=payload.lessons,
        )
        return {
            "project_id": project_id,
            "instructions": snapshot.instructions,
            "guardrails": snapshot.guardrails,
            "lessons": snapshot.lessons,
        }

    @app.post("/api/projects/{project_id}/lessons", status_code=201)
    async def append_project_lesson(project_id: str, payload: ProjectLessonCreate) -> dict[str, str]:
        project = active_store.get_project(project_id)
        if project is None:
            raise HTTPException(status_code=404, detail="project_not_found")
        lessons = HarnessSurface(Path(project.folder_path)).append_lesson(payload.lesson)
        return {"project_id": project_id, "lessons": lessons}

    @app.post("/api/system/open-external")
    async def open_external_url(payload: dict[str, str]) -> dict[str, bool]:
        import webbrowser

        url = (payload.get("url") or "").strip()
        if not url.startswith(("http://", "https://")):
            raise HTTPException(status_code=400, detail="invalid_url")
        return {"opened": webbrowser.open(url)}

    @app.post("/api/system/pick-folders")
    async def pick_folders() -> dict[str, list[str]]:
        import subprocess
        import sys

        if sys.platform != "darwin":
            return {"folders": []}
        script = (
            'set picked to choose folder with prompt "Select project folders" with multiple selections allowed\n'
            'set out to ""\n'
            'repeat with f in picked\n'
            '  set out to out & POSIX path of f & linefeed\n'
            'end repeat\n'
            'return out'
        )
        proc = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
        if proc.returncode != 0:
            return {"folders": []}
        folders = [line.rstrip("/") for line in proc.stdout.splitlines() if line.strip()]
        return {"folders": folders}

    def _space_dir(project_id: str | None) -> Path:
        if project_id:
            project = active_store.get_project(project_id)
            if project is not None and project.folder_path:
                d = Path(project.folder_path) / ".trussium" / "space"
                d.mkdir(parents=True, exist_ok=True)
                return d
        d = Path.home() / ".trussium" / "space"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _load_space_items(space_dir: Path) -> list[dict[str, Any]]:
        meta = space_dir / "space_items.json"
        if not meta.exists():
            return []
        try:
            return json.loads(meta.read_text(encoding="utf-8"))
        except Exception:
            return []

    def _save_space_items(space_dir: Path, items: list[dict[str, Any]]) -> None:
        (space_dir / "space_items.json").write_text(json.dumps(items, indent=2), encoding="utf-8")

    @app.get("/api/space/items")
    async def list_space_items(project_id: str | None = None) -> list[dict[str, Any]]:
        return _load_space_items(_space_dir(project_id))

    @app.post("/api/space/items", status_code=201)
    async def create_space_item(payload: SpaceItemCreate) -> dict[str, Any]:
        import uuid

        space_dir = _space_dir(payload.project_id)
        items = _load_space_items(space_dir)
        item_id = f"sp-{uuid.uuid4().hex[:8]}"
        if payload.kind == "folder":
            (space_dir / Path(payload.name).name).mkdir(parents=True, exist_ok=True)
        elif payload.kind == "file" and payload.content_b64:
            (space_dir / Path(payload.name).name).write_bytes(base64.b64decode(payload.content_b64))
        item = {
            "id": item_id,
            "name": payload.name,
            "kind": payload.kind,
            "url": payload.url,
            "starred": False,
            "shared": False,
        }
        items.insert(0, item)
        _save_space_items(space_dir, items)
        return item

    @app.patch("/api/space/items/{item_id}")
    async def update_space_item(item_id: str, payload: SpaceItemUpdate) -> dict[str, Any]:
        space_dir = _space_dir(payload.project_id)
        items = _load_space_items(space_dir)
        for item in items:
            if item["id"] == item_id:
                if payload.starred is not None:
                    item["starred"] = payload.starred
                if payload.shared is not None:
                    item["shared"] = payload.shared
                _save_space_items(space_dir, items)
                return item
        raise HTTPException(status_code=404, detail="space_item_not_found")

    @app.delete("/api/space/items/{item_id}")
    async def delete_space_item(item_id: str, project_id: str | None = None) -> dict[str, bool]:
        space_dir = _space_dir(project_id)
        items = _load_space_items(space_dir)
        filtered = [i for i in items if i["id"] != item_id]
        if len(filtered) == len(items):
            raise HTTPException(status_code=404, detail="space_item_not_found")
        _save_space_items(space_dir, filtered)
        return {"deleted": True}

    @app.post("/api/trace/refine")
    async def refine_trace(payload: TraceRefineRequest) -> dict[str, Any]:
        proposal = propose_from_trace(
            status=payload.status,
            steps=payload.steps,
            final_answer=payload.final_answer,
            events=payload.events,
        )
        if proposal is None:
            return {"proposal": None}
        return {"proposal": {"lesson": proposal.lesson, "reason": proposal.reason}}

    @app.post("/api/sessions/{session_id}/fork", status_code=201)
    async def fork_session(session_id: str, title: str | None = None) -> SessionRecord:
        forked = active_store.fork_session(session_id, title=title)
        if forked is None:
            raise HTTPException(status_code=404, detail="session_not_found")
        return forked

    @app.get("/api/sessions/{session_id}/export")
    async def export_session(session_id: str, format: str = "markdown") -> dict[str, Any]:
        session = active_store.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="session_not_found")
        messages = active_store.list_session_messages(session_id, limit=200)
        if format == "json":
            return {
                "session": session.model_dump(),
                "messages": [m.model_dump() for m in messages],
            }
        lines = [f"# {session.title}", ""]
        for msg in messages:
            lines.append(f"## {msg.role.capitalize()}")
            lines.append("")
            lines.append(msg.content)
            lines.append("")
        return {"session_id": session.id, "title": session.title, "markdown": "\n".join(lines)}

    @app.get("/api/runs")
    async def list_runs() -> list[RunRecord]:
        return active_store.list_runs()

    @app.post("/api/runs", status_code=201)
    async def start_run(payload: RunStartRequest) -> RunRecord:
        settings = active_store.get_settings()
        # Browser sign-in stores the cloud bearer token in the credentials file.
        # Pass it to the runtime client for every run; previously login succeeded
        # but model requests were sent without Authorization.
        cloud_token = _stored_cloud_token()
        project = active_store.get_project(payload.project_id) if payload.project_id else None
        if payload.project_id and project is None:
            raise HTTPException(status_code=404, detail="project_not_found")
        history: list[dict[str, str]] = []
        if payload.session_id:
            if active_store.get_session(payload.session_id) is None:
                raise HTTPException(status_code=404, detail="session_not_found")
            history = [
                {"role": m.role, "content": m.content}
                for m in active_store.list_session_messages(payload.session_id)
            ]

        trussium_url = settings.trussium_url
        sandbox_url = settings.mcp_sandbox_url
        sandbox_token = settings.mcp_sandbox_token
        selected_node: dict[str, Any] | None = None
        if payload.node_id:
            selected_node = fleet_nodes.get(payload.node_id)
            if selected_node is None:
                raise HTTPException(status_code=404, detail="fleet_node_not_found")
            # The stored online flag is only a recent observation. Always
            # re-authenticate the explicitly selected node so a stale offline
            # observation can recover without silently selecting another node.
            node_probe = await _probe(selected_node)
            if not node_probe.get("online"):
                selected_node.update({"online": False, "info": None})
                _save_fleet_nodes(fleet_nodes)
                raise HTTPException(status_code=409, detail="fleet_node_offline")
            selected_node.update({"online": True, "info": node_probe.get("info")})
            selected_node["capabilities"] = (node_probe.get("info") or {}).get("capabilities", [])
            selected_node["last_seen"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            _save_fleet_nodes(fleet_nodes)
            sandbox_url = str(selected_node["mcp_url"])
            sandbox_token = str(selected_node["mcp_token"])
        execution_target = payload.target or (project.target if project is not None else "local")
        if execution_target == "cloud" and not cloud_token:
            raise HTTPException(status_code=401, detail="Sign in to Trussium Cloud before starting a cloud run.")
        if execution_target == "kubernetes":
            if trussium_url == "http://127.0.0.1:9000":
                trussium_url = DEFAULT_K8S_TRUSSIUM_URL
            if sandbox_url == "http://127.0.0.1:8080/v1/mcp":
                sandbox_url = DEFAULT_K8S_SANDBOX_URL
        elif execution_target == "cloud":
            # Local service settings are intentionally independent from Cloud.
            # A user may have changed either local endpoint, but selecting
            # Cloud must still route both model inference and MCP through the
            # hosted services. The same Cloud identity authorizes both APIs.
            # Explicit fleet nodes remain an explicit run target and are only
            # selected by node_id; never silently fall back to them here.
            if selected_node is None:
                trussium_url = DEFAULT_CLOUD_TRUSSIUM_URL
                sandbox_url = DEFAULT_CLOUD_SANDBOX_URL
                sandbox_token = cloud_token

        coding_model = (
            payload.coding_model
            or (project.coding_model if project else None)
            or settings.coding_model
        )
        vision_model = (
            payload.vision_model
            or (project.vision_model if project else None)
            or settings.vision_model
        )
        discovered, reported_limits = await _discover_models(
            settings,
            project_id=payload.project_id,
            runtime_url=trussium_url,
            coding_model=coding_model,
            vision_model=vision_model,
        )
        config = HarnessConfig(
            trussium_url=trussium_url,
            coding_model=coding_model,
            vision_model=vision_model,
            mcp_sandbox_url=sandbox_url,
            mcp_sandbox_token=sandbox_token,
            worker_ca_bundle=os.environ.get("TRUSSIUM_WORKER_CA_BUNDLE") or None,
            # Only the hosted Cloud Runtime should receive the Cloud identity
            # token. A signed-in user may still choose Local; credentials must
            # not cross into a local or explicitly selected worker runtime.
            trussium_api_key=(
                cloud_token or None
                if execution_target == "cloud" and selected_node is None
                else None
            ),
            fallback_model=settings.fallback_model,
            reasoning_effort=payload.reasoning_effort,
            available_models=tuple(discovered),
            approval_mode=(
                "prompt" if selected_node and settings.approval_mode == "auto"
                else settings.approval_mode
            ),
            max_steps=min(payload.max_steps, FREE_TIER_MAX_STEPS),
            max_tokens=min(payload.max_tokens or FREE_TIER_MAX_OUTPUT_TOKENS, FREE_TIER_MAX_OUTPUT_TOKENS),
            model_context_limits=(
                tuple(reported_limits.items()) if trussium_url == settings.trussium_url else ()
            ),
        )

        record = active_store.create_run(
            project_id=payload.project_id,
            goal=payload.goal,
            session_id=payload.session_id,
            node_id=payload.node_id,
        )
        run_state = _ActiveRun(node_id=payload.node_id)
        with runs_lock:
            active_runs[record.id] = run_state
        approval_grants = threading.local()

        def take_approval_header(tool_name: str, arguments: Mapping[str, Any]) -> str | None:
            if selected_node and fleet_nodes.get(str(selected_node.get("node_id"))) is not selected_node:
                return None
            grant = getattr(approval_grants, "pending", None)
            if not isinstance(grant, tuple) or len(grant) != 3:
                return None
            granted_tool, granted_args, header = grant
            if granted_tool != tool_name or canonical_json(dict(arguments)) != granted_args:
                return None
            del approval_grants.pending
            return header

        def prompt_fn(tool_name: str, arguments: Mapping[str, Any]) -> bool:
            with run_state.approval_lock:
                if selected_node and len(str(selected_node.get("approval_secret") or "").encode()) < 32:
                    run_state.push({"type": "tool_denied", "run_id": record.id, "tool": tool_name, "node_id": payload.node_id, "node_name": selected_node.get("node_id"), "reason": "fleet_approval_secret_not_configured"})
                    return False
                with run_state.lock:
                    run_state.approval_decision = False
                    run_state.approval_event.clear()
                    run_state.pending_approval = True
                run_state.push(
                    {
                        "type": "approval_required",
                        "run_id": record.id,
                        "tool": tool_name,
                        "arguments": dict(arguments),
                        "node_id": payload.node_id,
                        "node_name": selected_node.get("node_id") if selected_node else "This computer",
                    }
                )
                signaled = run_state.approval_event.wait(timeout=300.0)
                with run_state.lock:
                    run_state.pending_approval = False
                    approved = run_state.approval_decision if signaled else False
                run_state.push(
                    {
                        "type": "approval_decision",
                        "run_id": record.id,
                        "tool": tool_name,
                        "arguments": dict(arguments),
                        "approved": approved,
                        "node_id": payload.node_id,
                        "node_name": selected_node.get("node_id") if selected_node else "This computer",
                    }
                )
                if approved and selected_node:
                    if fleet_nodes.get(str(selected_node.get("node_id"))) is not selected_node:
                        return False
                    header = issue_approval_header(
                        str(selected_node["approval_secret"]),
                        node_id=str(selected_node["node_id"]),
                        run_id=record.id,
                        tool=tool_name,
                        arguments=arguments,
                    )
                    approval_grants.pending = (tool_name, canonical_json(dict(arguments)), header)
                return approved

        def push_run_event(event: dict[str, Any]) -> None:
            attributed = dict(event)
            attributed.setdefault("run_id", record.id)
            if payload.node_id:
                attributed.setdefault("node_id", payload.node_id)
                attributed.setdefault("node_name", payload.node_id)
            run_state.push(attributed)

        def worker() -> None:
            harness: AgentHarness | None = None
            try:
                harness = factory(config, prompt_fn, push_run_event)
                if selected_node and hasattr(harness, "set_approval_header_provider"):
                    harness.set_approval_header_provider(take_approval_header)
                if selected_node and hasattr(harness, "set_approval_run_id_provider"):
                    harness.set_approval_run_id_provider(lambda: record.id)
                harness.set_pause_hook(run_state.wait_if_paused)
                if hasattr(harness, "set_cancel_checker"):
                    harness.set_cancel_checker(run_state.is_cancelled)
                if hasattr(harness, "set_subagent_cancel_checker"):
                    harness.set_subagent_cancel_checker(run_state.is_subagent_cancelled)
                if hasattr(harness, "set_checkpoint_recorder"):
                    harness.set_checkpoint_recorder(
                        FileCheckpointRecorder(
                            active_store,
                            record.id,
                            workspace_root=project.folder_path if project is not None else None,
                        )
                    )
                project_memory = (
                    active_store.get_project_memory(payload.project_id)
                    if payload.project_id
                    else ""
                )
                project_folders = (
                    active_store.list_project_folders(payload.project_id)
                    if payload.project_id
                    else []
                )
                surface = (
                    HarnessSurface(Path(project.folder_path)).load()
                    if project is not None
                    else None
                )
                if (
                    project_memory.strip()
                    or project_folders
                    or (
                        surface is not None
                        and (surface.instructions.strip() or surface.guardrails.strip() or surface.lessons.strip())
                    )
                ):
                    from trussium_agent_harness.loop import DEFAULT_SYSTEM_PROMPT

                    extra_sections: list[str] = []
                    if surface is not None:
                        if surface.instructions.strip():
                            extra_sections.append(f"Project instructions:\n{surface.instructions.strip()}")
                        if surface.guardrails.strip():
                            extra_sections.append(f"Project guardrails:\n{surface.guardrails.strip()}")
                        if surface.lessons.strip():
                            extra_sections.append(f"Project lessons:\n{surface.lessons.strip()}")
                    if project_folders:
                        folder_lines = [f"- {f.label}: {f.path}" for f in project_folders]
                        extra_sections.append("[Project Folders]\n" + "\n".join(folder_lines))
                    if project_memory.strip():
                        extra_sections.append(f"[Project Memory]\n{project_memory.strip()}")
                    result = harness.run(
                        payload.goal,
                        history=history,
                        system_prompt=f"{DEFAULT_SYSTEM_PROMPT}\n\n" + "\n\n".join(extra_sections),
                    )
                else:
                    result = harness.run(payload.goal, history=history)
                active_store.finish_run(
                    record.id,
                    status=result.status,
                    steps=result.steps,
                    final_answer=result.final_answer,
                )
                if payload.session_id:
                    active_store.append_session_message(
                        payload.session_id,
                        role="user",
                        content=payload.goal,
                        run_id=record.id,
                    )
                    if result.final_answer:
                        active_store.append_session_message(
                            payload.session_id,
                            role="assistant",
                            content=result.final_answer,
                            run_id=record.id,
                        )
            except (RuntimeError, ValueError, OSError) as exc:
                if isinstance(exc, ConnectionRefusedError) or (
                    isinstance(exc, OSError) and getattr(exc, "errno", None) in {61, 111}
                ):
                    exc = RuntimeError(
                        "Local model runtime is not running or is unreachable. "
                        "Start Ollama (ollama serve) and verify the selected model is installed."
                    )
                active_store.finish_run(
                    record.id,
                    status="error",
                    steps=0,
                    final_answer=str(exc),
                )
                if payload.session_id:
                    active_store.append_session_message(
                        payload.session_id,
                        role="user",
                        content=payload.goal,
                        run_id=record.id,
                    )
                    active_store.append_session_message(
                        payload.session_id,
                        role="assistant",
                        content=f"Error: {exc}",
                        run_id=record.id,
                    )
                run_state.push({"type": "error", "message": str(exc)})
            finally:
                if harness is not None:
                    harness.close()
                with run_state.lock:
                    run_state.finished = True
                    if run_state.pending_approval:
                        run_state.approval_decision = False
                        run_state.approval_event.set()
                        run_state.pending_approval = False
                run_state.push(None)

        threading.Thread(target=worker, daemon=True).start()
        return record

    @app.post("/api/runs/{run_id}/approve")
    async def approve_run(run_id: str, payload: ApprovalDecisionRequest) -> dict[str, bool]:
        with runs_lock:
            run_state = active_runs.get(run_id)
        if run_state is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        with run_state.lock:
            if not run_state.pending_approval:
                raise HTTPException(status_code=409, detail="no_pending_approval")
            run_state.approval_decision = payload.approved
            run_state.approval_event.set()
        return {"approved": payload.approved}

    @app.post("/api/runs/{run_id}/pause")
    async def pause_run(run_id: str) -> dict[str, bool]:
        with runs_lock:
            run_state = active_runs.get(run_id)
        if run_state is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        run_state.pause()
        run_state.push({"type": "paused", "run_id": run_id})
        return {"paused": True}

    @app.post("/api/runs/{run_id}/cancel")
    async def cancel_run(run_id: str) -> dict[str, bool]:
        with runs_lock:
            run_state = active_runs.get(run_id)
        if run_state is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        run_state.cancel()
        run_state.push({"type": "cancelled", "run_id": run_id})
        return {"cancelled": True}

    @app.post("/api/runs/{run_id}/subagents/{subagent_id}/cancel")
    async def cancel_subagent(run_id: str, subagent_id: str) -> dict[str, Any]:
        with runs_lock:
            run_state = active_runs.get(run_id)
        if run_state is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        run_state.cancel_subagent(subagent_id)
        run_state.push(
            {"type": "subagent_cancel_requested", "run_id": run_id, "subagent_id": subagent_id}
        )
        return {"cancelled": True, "subagent_id": subagent_id}

    @app.post("/api/runs/{run_id}/resume")
    async def resume_run(run_id: str) -> dict[str, bool]:
        with runs_lock:
            run_state = active_runs.get(run_id)
        if run_state is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        run_state.resume()
        run_state.push({"type": "resumed", "run_id": run_id})
        return {"paused": False}

    @app.get("/api/runs/{run_id}/checkpoints")
    async def list_run_checkpoints(run_id: str) -> list[RunFileCheckpointInfo]:
        if active_store.get_run(run_id) is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        return [
            RunFileCheckpointInfo.model_validate(cp.model_dump())
            for cp in active_store.list_run_checkpoints(run_id)
        ]

    @app.post("/api/runs/{run_id}/undo")
    async def undo_run(
        run_id: str,
        force: bool = False,
        payload: UndoRunRequest | None = None,
    ) -> dict[str, Any]:
        run_record = active_store.get_run(run_id)
        if run_record is None:
            raise HTTPException(status_code=404, detail="run_not_found")
        force_undo = force or (payload.force if payload is not None else False)
        checkpoints = active_store.list_run_checkpoints(run_id)
        sandbox_client: MCPSandboxClient | None = None
        if any(not cp.workspace_root and not Path(cp.path).is_absolute() for cp in checkpoints):
            settings = active_store.get_settings()
            sandbox_url, sandbox_token = settings.mcp_sandbox_url, settings.mcp_sandbox_token
            if run_record.node_id and run_record.node_id in fleet_nodes:
                node = fleet_nodes[run_record.node_id]
                sandbox_url = str(node["mcp_url"])
                sandbox_token = str(node["mcp_token"])
            sandbox_client = make_sandbox(sandbox_url, sandbox_token)
        try:
            return await asyncio.to_thread(
                undo_run_checkpoints,
                active_store,
                run_id,
                force=force_undo,
                sandbox_client=sandbox_client,
            )
        except CheckpointConflictError as exc:
            raise HTTPException(status_code=409, detail="checkpoint_conflict") from exc
        finally:
            if sandbox_client is not None:
                sandbox_client.close()

    @app.get("/api/runs/{run_id}/events")
    async def stream_run_events(run_id: str) -> StreamingResponse:
        with runs_lock:
            run_state = active_runs.get(run_id)
        if run_state is None:
            raise HTTPException(status_code=404, detail="run_not_found")

        async def event_stream() -> AsyncIterator[str]:
            while True:
                item = await asyncio.to_thread(run_state.events.get)
                if item is None:
                    yield "event: done\ndata: {}\n\n"
                    break
                yield f"data: {json.dumps(item)}\n\n"

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    def _run_browser_action(
        action: tuple[str, Mapping[str, Any]] | None,
        *,
        full_page: bool = False,
        fallback_url: str | None = None,
        node_id: str | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        if node_id:
            url = fallback_url or ""
            if action is not None:
                result = _run_fleet_tool(
                    action[0], action[1], node_id=node_id, capability="browser", run_id=run_id
                )
                if isinstance(result.get("url"), str):
                    url = result["url"]
            shot = _run_fleet_tool(
                "browser_screenshot", {"full_page": full_page},
                node_id=node_id, capability="browser", run_id=run_id,
            )
            return {
                "url": str(shot.get("url") or url),
                "image_data": shot.get("data"),
                "image_media_type": shot.get("media_type") or "image/png",
            }
        settings = active_store.get_settings()
        sandbox_url, sandbox_token = settings.mcp_sandbox_url, settings.mcp_sandbox_token
        if node_id:
            node = fleet_nodes.get(node_id)
            if node is None:
                raise HTTPException(status_code=404, detail="fleet_node_not_found")
            if not node.get("online"):
                raise HTTPException(status_code=409, detail="fleet_node_offline")
            sandbox_url, sandbox_token = str(node["mcp_url"]), str(node["mcp_token"])
        client = make_sandbox(sandbox_url, sandbox_token)
        try:
            url = fallback_url or ""
            if action is not None:
                res = client.call_tool(action[0], action[1])
                structured = res.get("structuredContent")
                if res.get("isError") or (
                    isinstance(structured, Mapping) and structured.get("error")
                ):
                    err = (
                        structured.get("error") if isinstance(structured, Mapping) else None
                    ) or "browser_action_failed"
                    raise HTTPException(status_code=502, detail=str(err))
                if isinstance(structured, Mapping) and isinstance(structured.get("url"), str):
                    url = structured["url"]
            shot = client.call_tool("browser_screenshot", {"full_page": full_page})
            shot_data = shot.get("structuredContent")
            if shot.get("isError") or not isinstance(shot_data, Mapping) or shot_data.get("error"):
                err = (
                    shot_data.get("error") if isinstance(shot_data, Mapping) else None
                ) or "invalid_browser_screenshot"
                raise HTTPException(status_code=502, detail=str(err))
            return {
                "url": str(shot_data.get("url") or url),
                "image_data": shot_data.get("data"),
                "image_media_type": shot_data.get("media_type") or "image/png",
            }
        except HTTPException:
            raise
        except httpx.RequestError as exc:
            raise HTTPException(
                status_code=503,
                detail="Browser tools are unavailable. Check the MCP Sandbox connection in Settings.",
            ) from exc
        except httpx.HTTPStatusError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Browser service rejected the request (HTTP {exc.response.status_code}). Check MCP Sandbox settings.",
            ) from exc
        except (RuntimeError, OSError, ValueError) as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        finally:
            client.close()

    def _run_fleet_tool(
        tool_name: str,
        arguments: Mapping[str, Any],
        *,
        node_id: str | None,
        capability: str,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        tool_started = time.monotonic()
        metric_recorded = False

        def record_tool(outcome: str) -> None:
            nonlocal metric_recorded
            if metric_recorded:
                return
            metric_recorded = True
            _record_fleet_tool_metric(
                node_id or "local", tool_name, outcome, time.monotonic() - tool_started
            )

        run_state: _ActiveRun | None = None
        if run_id:
            with runs_lock:
                run_state = active_runs.get(run_id)
            if run_state is None:
                record_tool("failure")
                raise HTTPException(status_code=404, detail="run_not_active")
            with run_state.lock:
                if run_state.finished:
                    raise HTTPException(status_code=409, detail="run_not_active")

        node_name = node_id or "This computer"

        def reject(status_code: int, detail: str) -> None:
            record_tool("failure")
            if run_state is not None:
                run_state.push({"type": "computer_use", "run_id": run_id, "node_id": node_id, "node_name": node_name, "tool": tool_name, "success": False, "error": detail})
            raise HTTPException(status_code=status_code, detail=detail)

        if run_state is not None and run_state.node_id != node_id:
            reject(409, "run_target_mismatch")

        settings = active_store.get_settings()
        sandbox_url, sandbox_token = settings.mcp_sandbox_url, settings.mcp_sandbox_token
        approval_header: str | None = None
        if node_id:
            node = fleet_nodes.get(node_id)
            if node is None:
                reject(404, "fleet_node_not_found")
            if not node.get("online"):
                reject(409, "fleet_node_offline")
            if capability not in node.get("capabilities", []):
                reject(409, f"{capability}_capability_unavailable")
            sandbox_url, sandbox_token = str(node["mcp_url"]), str(node["mcp_token"])
            node_name = str(node.get("node_id") or node_id)

            if tool_name in FLEET_MUTATING_TOOLS:
                if run_state is None:
                    reject(409, "remote_mutation_requires_active_run")
                approval_secret = str(node.get("approval_secret") or "")
                if len(approval_secret.encode()) < 32:
                    reject(409, "fleet_approval_secret_not_configured")
                with run_state.approval_lock:
                    with run_state.lock:
                        finished = run_state.finished
                        if not finished:
                            run_state.approval_decision = False
                            run_state.approval_event.clear()
                            run_state.pending_approval = True
                    if finished:
                        reject(409, "run_not_active")
                    run_state.push({
                        "type": "approval_required", "run_id": run_id,
                        "tool": tool_name, "arguments": dict(arguments),
                        "node_id": node_id, "node_name": node_name,
                    })
                    signaled = run_state.approval_event.wait(timeout=300.0)
                    with run_state.lock:
                        run_state.pending_approval = False
                        approved = run_state.approval_decision if signaled else False
                    run_state.push({
                        "type": "approval_decision", "run_id": run_id,
                        "tool": tool_name, "arguments": dict(arguments),
                        "approved": approved, "node_id": node_id, "node_name": node_name,
                    })
                    if not approved:
                        reject(403, "remote_action_not_approved")
                    if fleet_nodes.get(node_id) is not node:
                        reject(409, "fleet_node_disconnected")
                    approval_header = issue_approval_header(
                        approval_secret, node_id=node_id, run_id=str(run_id),
                        tool=tool_name, arguments=arguments,
                    )

        client = make_sandbox(sandbox_url, sandbox_token)
        try:
            if approval_header:
                result = client.call_tool(
                    tool_name, arguments, approval_header=approval_header, run_id=run_id
                )
            else:
                result = client.call_tool(tool_name, arguments)
            structured = result.get("structuredContent")
            if result.get("isError") or not isinstance(structured, Mapping) or structured.get("error"):
                error = structured.get("error") if isinstance(structured, Mapping) else None
                raise HTTPException(status_code=502, detail=str(error or f"{tool_name}_failed"))
            output = dict(structured)
        except HTTPException as exc:
            record_tool("failure")
            if run_state is not None:
                run_state.push({"type": "computer_use", "run_id": run_id, "node_id": node_id, "node_name": node_name, "tool": tool_name, "success": False, "error": exc.detail})
            raise
        except httpx.RequestError as exc:
            record_tool("failure")
            detail = "Computer tools are unavailable. Check the selected Sandbox connection."
            if run_state is not None:
                run_state.push({"type": "computer_use", "run_id": run_id, "node_id": node_id, "node_name": node_name, "tool": tool_name, "success": False, "error": detail})
            raise HTTPException(status_code=503, detail=detail) from exc
        except httpx.HTTPStatusError as exc:
            record_tool("failure")
            detail = f"Sandbox rejected {tool_name} (HTTP {exc.response.status_code})."
            if run_state is not None:
                run_state.push({"type": "computer_use", "run_id": run_id, "node_id": node_id, "node_name": node_name, "tool": tool_name, "success": False, "error": detail})
            raise HTTPException(status_code=502, detail=detail) from exc
        except (RuntimeError, OSError, ValueError, TypeError) as exc:
            record_tool("failure")
            if run_state is not None:
                run_state.push({"type": "computer_use", "run_id": run_id, "node_id": node_id, "node_name": node_name, "tool": tool_name, "success": False, "error": str(exc)})
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        finally:
            client.close()

        if run_state is not None:
            run_state.push({"type": "computer_use", "run_id": run_id, "node_id": node_id, "node_name": node_name, "tool": tool_name, "success": True})
        record_tool("success")
        return output

    @app.post("/api/desktop/screenshot")
    async def desktop_screenshot(payload: DesktopScreenshotRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "desktop_screenshot",
            {"max_dim": payload.max_dim},
            node_id=payload.node_id,
            capability="desktop",
            run_id=payload.run_id,
        )

    @app.post("/api/desktop/click")
    async def desktop_click(payload: DesktopClickRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "desktop_click",
            {"x": payload.x, "y": payload.y},
            node_id=payload.node_id,
            capability="desktop",
            run_id=payload.run_id,
        )

    @app.post("/api/desktop/type")
    async def desktop_type(payload: DesktopTypeRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "desktop_type",
            {"text": payload.text},
            node_id=payload.node_id,
            capability="desktop",
            run_id=payload.run_id,
        )

    @app.post("/api/desktop/hotkey")
    async def desktop_hotkey(payload: DesktopHotkeyRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "desktop_hotkey",
            {"keys": payload.keys},
            node_id=payload.node_id,
            capability="desktop",
            run_id=payload.run_id,
        )

    @app.post("/api/desktop/scroll")
    async def desktop_scroll(payload: DesktopScrollRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "desktop_scroll",
            {"delta_x": payload.delta_x, "delta_y": payload.delta_y},
            node_id=payload.node_id,
            capability="desktop",
            run_id=payload.run_id,
        )

    @app.post("/api/files/search")
    async def files_search(payload: FilesSearchRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "search_files",
            {"query": payload.query, "path": payload.path},
            node_id=payload.node_id,
            capability="files",
            run_id=payload.run_id,
        )

    @app.post("/api/files/read")
    async def files_read(payload: FilesReadRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_fleet_tool,
            "read_file",
            {"path": payload.path, "start_line": payload.start_line, "end_line": payload.end_line},
            node_id=payload.node_id,
            capability="files",
            run_id=payload.run_id,
        )

    @app.get("/api/computer/capabilities")
    async def computer_capabilities(node_id: str | None = None) -> dict[str, Any]:
        settings = active_store.get_settings()
        sandbox_url, sandbox_token = settings.mcp_sandbox_url, settings.mcp_sandbox_token
        if node_id:
            node = fleet_nodes.get(node_id)
            if node is None:
                return {"node_id": node_id, "capabilities": [], "available": False, "message": "Computer is not registered."}
            if not node.get("online"):
                return {"node_id": node_id, "capabilities": [], "available": False, "message": "Computer is offline."}
            sandbox_url, sandbox_token = str(node["mcp_url"]), str(node["mcp_token"])
        client = make_sandbox(sandbox_url, sandbox_token)
        try:
            names = {
                str(tool.get("name"))
                for tool in await asyncio.to_thread(client.list_tools)
                if isinstance(tool, Mapping) and tool.get("name")
            }
        except (httpx.RequestError, httpx.HTTPStatusError, RuntimeError, OSError, ValueError, TypeError):
            # Capability discovery is an optional UI hint. Keep the response
            # successful when the local Sandbox is not installed/running so
            # the Harness can render a clear unavailable state without a
            # browser-level failed-resource error.
            return {
                "node_id": node_id,
                "capabilities": [],
                "available": False,
                "message": "MCP Sandbox is unavailable or could not be authenticated.",
            }
        finally:
            client.close()
        capabilities = []
        if "browser_screenshot" in names:
            capabilities.append("browser")
        if "desktop_screenshot" in names:
            capabilities.append("desktop")
        if {"search_files", "read_file"}.issubset(names):
            capabilities.append("files")
        return {
            "node_id": node_id,
            "capabilities": capabilities,
            "available": True,
            "message": None,
        }

    @app.post("/api/browser/navigate")
    async def browser_navigate(payload: BrowserNavigateRequest) -> dict[str, Any]:
        url = payload.url.strip()
        if "://" not in url:
            url = f"https://{url}"
        return await asyncio.to_thread(
            _run_browser_action,
            ("browser_navigate", {"url": url}),
            fallback_url=url,
            node_id=payload.node_id,
            run_id=payload.run_id,
        )

    @app.post("/api/browser/screenshot")
    async def browser_screenshot(
        payload: BrowserScreenshotRequest | None = None,
    ) -> dict[str, Any]:
        full_page = payload.full_page if payload is not None else False
        return await asyncio.to_thread(_run_browser_action, None, full_page=full_page, node_id=payload.node_id if payload else None, run_id=payload.run_id if payload else None)

    @app.post("/api/browser/scroll")
    async def browser_scroll(payload: BrowserScrollRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_browser_action,
            ("browser_scroll", {"delta_x": payload.delta_x, "delta_y": payload.delta_y}),
            node_id=payload.node_id,
            run_id=payload.run_id,
        )

    @app.post("/api/browser/click")
    async def browser_click(payload: BrowserClickRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_browser_action,
            ("browser_click_at", {"x": payload.x, "y": payload.y}),
            node_id=payload.node_id,
            run_id=payload.run_id,
        )

    @app.post("/api/browser/type")
    async def browser_type(payload: BrowserTypeRequest) -> dict[str, Any]:
        if payload.key and not payload.text:
            action: tuple[str, Mapping[str, Any]] = ("browser_press_key", {"key": payload.key})
        elif payload.text:
            action = ("browser_type_text", {"text": payload.text, "submit": payload.submit})
        else:
            raise HTTPException(status_code=422, detail="text_or_key_required")
        return await asyncio.to_thread(_run_browser_action, action, node_id=payload.node_id, run_id=payload.run_id)

    @app.post("/api/browser/back")
    async def browser_back(payload: BrowserScreenshotRequest | None = None) -> dict[str, Any]:
        return await asyncio.to_thread(_run_browser_action, ("browser_back", {}), node_id=payload.node_id if payload else None, run_id=payload.run_id if payload else None)

    @app.post("/api/browser/forward")
    async def browser_forward(payload: BrowserScreenshotRequest | None = None) -> dict[str, Any]:
        return await asyncio.to_thread(_run_browser_action, ("browser_forward", {}), node_id=payload.node_id if payload else None, run_id=payload.run_id if payload else None)

    @app.websocket("/api/browser/stream")
    async def browser_stream(websocket: WebSocket) -> None:
        origin = websocket.headers.get("origin")
        if origin:
            request_scheme = {
                "ws": "http",
                "wss": "https",
            }.get(websocket.url.scheme, websocket.url.scheme)
            same_origin = f"{request_scheme}://{websocket.url.netloc}"
            if origin != same_origin and origin not in ui_origins:
                await websocket.close(code=1008)
                return
        elif websocket.headers.get("sec-fetch-site") == "cross-site":
            await websocket.close(code=1008)
            return

        settings = active_store.get_settings()
        node_id = websocket.query_params.get("node_id")
        sandbox_url, sandbox_token = settings.mcp_sandbox_url, settings.mcp_sandbox_token
        if node_id:
            node = fleet_nodes.get(node_id)
            if node is None or not node.get("online"):
                await websocket.close(code=1008)
                return
            sandbox_url, sandbox_token = str(node["mcp_url"]), str(node["mcp_token"])
        await websocket.accept()
        parsed = urlparse(sandbox_url)
        ws_scheme = "wss" if parsed.scheme == "https" else "ws"
        ws_url = urlunparse((ws_scheme, parsed.netloc, "/v1/browser/stream", "", "", ""))
        headers = (
            {"Authorization": f"Bearer {sandbox_token}"}
            if sandbox_token
            else None
        )
        try:
            async with websockets.connect(
                ws_url,
                additional_headers=headers,
                ssl=worker_verify if ws_scheme == "wss" else None,
            ) as upstream:
                async for message in upstream:
                    if isinstance(message, str):
                        await websocket.send_text(message)
                    else:
                        await websocket.send_bytes(message)
        except WebSocketDisconnect:
            return
        except (OSError, ValueError, websockets.WebSocketException):
            # Fallback to periodic screenshots if the sandbox lacks /v1/browser/stream
            try:
                while True:
                    frame = await asyncio.to_thread(
                        _run_browser_action, None, node_id=node_id
                    )
                    await websocket.send_json(
                        {
                            "media_type": frame["image_media_type"],
                            "data": frame["image_data"],
                            "url": frame["url"],
                        }
                    )
                    await asyncio.sleep(1.0)
            except WebSocketDisconnect:
                return
            except HTTPException:
                # The accepted websocket must not remain open without frames when
                # screenshot fallback cannot reach the selected sandbox.
                await websocket.close(
                    code=1011, reason="Browser screenshot unavailable"
                )
                return

    assets_dir = ui_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    fleet_file = Path(
        os.environ.get("TRUSSIUM_HARNESS_FLEET_FILE")
        or str(Path.home() / ".trussium" / "fleet_nodes.json")
    )

    def _load_fleet_nodes() -> dict[str, dict[str, Any]]:
        if not fleet_file.is_file():
            return {}
        try:
            raw = json.loads(fleet_file.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else {}
        except Exception:
            return {}

    def _save_fleet_nodes(nodes: dict[str, dict[str, Any]]) -> None:
        fleet_file.parent.mkdir(parents=True, exist_ok=True)
        try:
            fleet_file.parent.chmod(0o700)
        except OSError:
            pass
        temporary = fleet_file.with_suffix(f"{fleet_file.suffix}.tmp")
        temporary.write_text(json.dumps(nodes, indent=2), encoding="utf-8")
        try:
            temporary.chmod(0o600)
        except OSError:
            pass
        temporary.replace(fleet_file)

    def _safe_node_info(info: Mapping[str, Any]) -> dict[str, Any]:
        public_fields = {
            "node_id", "hostname", "os", "arch", "cpu_count", "load_1m", "disk_free_bytes",
            "gpu_name", "tags", "policy", "capabilities", "allowed_tools",
        }
        return {key: value for key, value in info.items() if key in public_fields}

    def _public_fleet_node(node: Mapping[str, Any]) -> dict[str, Any]:
        public = {key: value for key, value in node.items() if key not in {"mcp_token", "token", "approval_secret"}}
        public["approval_configured"] = bool(node.get("approval_secret"))
        return public

    fleet_nodes: dict[str, dict[str, Any]] = _load_fleet_nodes()

    # Process-local observations intentionally reset on restart. Persisted node
    # status can be stale, so metrics start offline until an authenticated probe.
    metrics_lock = threading.Lock()
    probe_observations: dict[str, dict[str, Any]] = {}
    probe_duration_buckets = (0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0)
    probe_histograms: dict[str, dict[str, Any]] = {}
    tool_histograms: dict[tuple[str, str, str], dict[str, Any]] = {}
    tool_call_counts: dict[tuple[str, str, str], int] = {}

    def _metric_label(value: str) -> str:
        return value.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')

    def _record_histogram(store: dict[Any, dict[str, Any]], key: Any, duration: float) -> None:
        histogram = store.setdefault(
            key,
            {"count": 0, "sum": 0.0, "buckets": [0] * len(probe_duration_buckets)},
        )
        histogram["count"] += 1
        histogram["sum"] += duration
        for index, bound in enumerate(probe_duration_buckets):
            if duration <= bound:
                histogram["buckets"][index] += 1

    def _stored_last_seen(node: Mapping[str, Any]) -> float:
        value = node.get("last_seen")
        if not isinstance(value, str) or not value:
            return 0.0
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return 0.0

    def _record_probe_metric(node_id: str, online: bool, duration: float) -> None:
        with metrics_lock:
            observation = probe_observations.setdefault(node_id, {"online": False, "last_seen": 0.0})
            observation["online"] = online
            if online:
                observation["last_seen"] = time.time()
            _record_histogram(probe_histograms, node_id, duration)

    def _record_fleet_tool_metric(
        node_id: str, tool_name: str, outcome: str, duration: float
    ) -> None:
        # Tool names come from the fixed computer-tools API; normalize any
        # unexpected internal caller to keep Prometheus cardinality bounded.
        allowed_tools = {
            "browser_navigate", "browser_click", "browser_click_at", "browser_type_text",
            "browser_scroll", "browser_back", "browser_forward", "browser_screenshot",
            "desktop_screenshot", "desktop_click", "desktop_type", "desktop_scroll",
            "search_files", "read_file",
        }
        tool = tool_name if tool_name in allowed_tools else "other"
        result = outcome if outcome in {"success", "failure"} else "failure"
        key = (node_id, tool, result)
        with metrics_lock:
            tool_call_counts[key] = tool_call_counts.get(key, 0) + 1
            _record_histogram(tool_histograms, key, duration)

    @app.get("/api/nodes")
    async def list_fleet_nodes() -> dict[str, Any]:
        return {"nodes": [_public_fleet_node(node) for node in fleet_nodes.values()]}

    @app.get("/api/nodes/discovered")
    async def discover_fleet_nodes(
        timeout_seconds: float = 1.5, interface: str | None = None
    ) -> dict[str, Any]:
        if not 0.25 <= timeout_seconds <= 5.0:
            raise HTTPException(status_code=400, detail="Discovery timeout must be between 0.25 and 5 seconds")
        interface = interface or os.environ.get("TRUSSIUM_HARNESS_DISCOVERY_INTERFACE") or None
        try:
            nodes = await asyncio.to_thread(
                discover_sandbox_nodes,
                timeout_seconds=timeout_seconds,
                interface=interface,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(status_code=503, detail="Local network discovery is unavailable") from exc
        return {
            "nodes": nodes,
            "authenticated": False,
            "interface_scoped": bool(interface),
            "message": "Discovered records are untrusted hints. Authenticate a node before connecting.",
        }
    @app.post("/api/nodes")
    async def register_fleet_node(payload: dict[str, Any]) -> dict[str, Any]:
        node_id = str(payload.get("node_id") or "").strip()
        mcp_url = str(payload.get("mcp_url") or "").strip()
        mcp_token = str(payload.get("mcp_token") or "").strip()
        approval_secret = str(payload.get("approval_secret") or "").strip()
        parsed = urlparse(mcp_url)
        if not node_id or not mcp_url or not parsed.hostname or parsed.scheme not in {"http", "https"}:
            raise HTTPException(status_code=400, detail="A node name and valid http(s) MCP URL are required")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise HTTPException(status_code=400, detail="Credentials and query strings must not be embedded in the MCP URL")
        if parsed.scheme == "http" and payload.get("confirm_insecure_http") is not True:
            raise HTTPException(status_code=400, detail="HTTP is unencrypted. Explicitly acknowledge the trusted-network risk before sending credentials.")
        if not mcp_token:
            raise HTTPException(status_code=400, detail="A node bearer token is required")
        if approval_secret and len(approval_secret.encode()) < 32:
            raise HTTPException(status_code=400, detail="Fleet approval secret must be at least 32 bytes")
        node = {
            "node_id": node_id,
            "mcp_url": mcp_url,
            "mcp_token": mcp_token,
            "approval_secret": approval_secret,
            "tags": payload.get("tags") or [],
            "policy": "ask-first",
            "online": False,
            "last_seen": None,
            "capabilities": [],
        }
        fleet_nodes[node_id] = node
        _save_fleet_nodes(fleet_nodes)
        with metrics_lock:
            probe_observations[node_id] = {"online": False, "last_seen": 0.0}
        return {"node": _public_fleet_node(node)}

    @app.post("/api/nodes/connect")
    async def connect_fleet_node(payload: dict[str, Any]) -> dict[str, Any]:
        """Authenticate a manually selected node before persisting it."""
        node_id = str(payload.get("node_id") or "").strip()
        hostname = str(payload.get("hostname") or "").strip().rstrip(".")
        mcp_url = str(payload.get("mcp_url") or "").strip()
        mcp_token = str(payload.get("mcp_token") or "").strip()
        approval_secret = str(payload.get("approval_secret") or "").strip()
        parsed = urlparse(mcp_url)
        if not node_id or not parsed.hostname or parsed.scheme not in {"http", "https"}:
            raise HTTPException(status_code=400, detail="A node identity and valid http(s) MCP URL are required")
        if payload.get("discovery_source") == "mdns" and not hostname:
            raise HTTPException(status_code=400, detail="A discovered node hostname is required")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise HTTPException(status_code=400, detail="Credentials and query strings must not be embedded in the MCP URL")
        if parsed.scheme == "http" and payload.get("confirm_insecure_http") is not True:
            raise HTTPException(status_code=400, detail="HTTP is unencrypted. Explicitly acknowledge the trusted-network risk before sending credentials.")
        if not mcp_token:
            raise HTTPException(status_code=400, detail="A node bearer token is required")
        if len(approval_secret.encode()) < 32:
            raise HTTPException(status_code=400, detail="Fleet approval secret must be at least 32 bytes")
        if node_id in fleet_nodes and payload.get("discovery_source") == "mdns":
            raise HTTPException(status_code=409, detail="This node ID is already registered. Review or disconnect the saved node first.")
        node = {
            "node_id": node_id,
            "hostname": hostname,
            "mcp_url": mcp_url,
            "mcp_token": mcp_token,
            "approval_secret": approval_secret,
            "tags": payload.get("tags") or [],
            "policy": "ask-first",
            "online": False,
            "connection_state": "discovered",
            "last_seen": None,
            "capabilities": [],
            "discovery_source": "mdns" if hostname else "manual",
        }
        result = await _probe(node)
        if not result["online"]:
            state = str(result.get("connection_state") or "offline")
            status = 401 if state == "authentication_failed" else 409
            raise HTTPException(status_code=status, detail=f"Node connection failed: {state}. No credentials were saved.")
        node.update({"online": True, "connection_state": "connected", "info": result.get("info"), "capabilities": (result.get("info") or {}).get("capabilities", [])})
        node["last_seen"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        fleet_nodes[node_id] = node
        _save_fleet_nodes(fleet_nodes)
        with metrics_lock:
            probe_observations[node_id] = {"online": True, "last_seen": time.time()}
        return {"node": _public_fleet_node(node)}

    @app.delete("/api/nodes/{node_id}")
    async def delete_fleet_node(node_id: str) -> dict[str, Any]:
        removed = fleet_nodes.pop(node_id, None) is not None
        if not removed:
            raise HTTPException(status_code=404, detail="Node not found")
        _save_fleet_nodes(fleet_nodes)
        with metrics_lock:
            probe_observations.pop(node_id, None)
            probe_histograms.pop(node_id, None)
        return {"removed": True, "node_id": node_id}

    def _node_info_url(mcp_url: str) -> str:
        base = mcp_url.rstrip("/")
        if base.endswith("/v1/mcp"):
            base = base[: -len("/v1/mcp")]
        return f"{base}/node/info"

    async def _probe(node: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        url = _node_info_url(str(node.get("mcp_url") or ""))
        online = False
        connection_state = "offline"
        info: dict[str, Any] | None = None
        try:
            async with httpx.AsyncClient(timeout=2.0, verify=worker_verify) as client:
                res = await client.get(
                    url,
                    headers={"Authorization": f"Bearer {node.get('mcp_token', '')}"},
                )
                if res.status_code in {401, 403}:
                    connection_state = "authentication_failed"
                elif res.status_code == 200:
                    info = _safe_node_info(res.json())
                    if info.get("node_id") != node.get("node_id"):
                        connection_state = "identity_mismatch"
                    elif node.get("hostname") and _normalize_hostname(str(info.get("hostname") or "")) != _normalize_hostname(str(node.get("hostname") or "")):
                        connection_state = "identity_mismatch"
                    else:
                        online = True
                        connection_state = "connected"
        except (httpx.HTTPError, ValueError, TypeError, AttributeError) as exc:
            # Keep the API response free of transport details and credentials,
            # but leave a sanitized diagnostic for operators. Otherwise a
            # reachable LAN node and a DNS/firewall failure look identical.
            logger.warning(
                "Fleet node probe failed for %s (%s)",
                node.get("node_id") or "unknown",
                type(exc).__name__,
            )
        _record_probe_metric(str(node.get("node_id") or "unknown"), online, time.monotonic() - started)
        return {**node, "online": online, "connection_state": connection_state, "info": info if online else None}

    def _normalize_hostname(hostname: str) -> str:
        return hostname.strip().rstrip(".").removesuffix(".local").casefold()

    @app.get("/api/nodes/health")
    async def fleet_nodes_health() -> dict[str, Any]:
        results = await asyncio.gather(*(_probe(n) for n in fleet_nodes.values()))
        for result in results:
            saved = fleet_nodes.get(str(result["node_id"]))
            if saved is not None:
                saved["online"] = bool(result.get("online"))
                saved["connection_state"] = result.get("connection_state", "offline")
                saved["info"] = result.get("info")
                saved["capabilities"] = (result.get("info") or {}).get("capabilities", [])
                if result.get("online"):
                    saved["last_seen"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _save_fleet_nodes(fleet_nodes)
        return {"nodes": [_public_fleet_node(node) for node in results]}

    @app.get("/api/nodes/{node_id}/updates/policy")
    async def fleet_node_update_policy(node_id: str) -> dict[str, Any]:
        node = fleet_nodes.get(node_id)
        if node is None:
            raise HTTPException(status_code=404, detail="Node not found")
        policy = node.get("update_policy") or {"mode": "manual", "timezone": None, "start": None, "end": None}
        attempt = node.get("update_attempt")
        return {"node_id": node_id, "policy": policy, "last_attempt": attempt}

    @app.put("/api/nodes/{node_id}/updates/policy")
    async def set_fleet_node_update_policy(node_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        node = fleet_nodes.get(node_id)
        if node is None:
            raise HTTPException(status_code=404, detail="Node not found")
        try:
            policy = normalize_update_policy(payload)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if policy["mode"] != "manual":
            endpoint = urlparse(str(node.get("mcp_url") or ""))
            if endpoint.scheme.lower() != "https" or not endpoint.hostname:
                raise HTTPException(
                    status_code=409,
                    detail="Automatic worker updates require a registered endpoint using verified HTTPS.",
                )
        if node.get("update_policy") != policy:
            node["update_policy"] = policy
            attempt = node.get("update_attempt")
            if not (isinstance(attempt, dict) and attempt.get("state") in {"starting", "queued", "downloading", "activating"}):
                node.pop("update_attempt", None)
            _save_fleet_nodes(fleet_nodes)
        return {"node_id": node_id, "policy": policy, "last_attempt": node.get("update_attempt")}

    @app.get("/api/nodes/{node_id}/updates/status")
    async def fleet_node_update_status(node_id: str) -> dict[str, Any]:
        """Read a worker's update state over authenticated, verified HTTPS."""
        node = fleet_nodes.get(node_id)
        if node is None:
            raise HTTPException(status_code=404, detail="Node not found")
        mcp_url = str(node.get("mcp_url") or "")
        parsed = urlparse(mcp_url)
        if parsed.scheme.lower() != "https" or not parsed.hostname:
            raise HTTPException(
                status_code=400,
                detail="Remote update status requires a worker endpoint using verified HTTPS.",
            )
        if parsed.path.rstrip("/") != "/v1/mcp" or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise HTTPException(status_code=400, detail="The registered worker MCP endpoint is invalid.")
        status_url = urlunparse(parsed._replace(path="/v1/updates/status", params="", query="", fragment=""))
        status_code = 0
        body = bytearray()
        try:
            async with httpx.AsyncClient(timeout=5.0, verify=worker_verify, follow_redirects=False) as client:
                async with client.stream(
                    "GET",
                    status_url,
                    headers={"Authorization": f"Bearer {node.get('mcp_token', '')}"},
                ) as response:
                    status_code = response.status_code
                    content_length = response.headers.get("content-length")
                    if content_length:
                        try:
                            if int(content_length) > 32 * 1024:
                                raise HTTPException(status_code=502, detail="Worker update status exceeded the response size limit.")
                        except ValueError:
                            raise HTTPException(status_code=502, detail="Worker returned an invalid update status size.")
                    if status_code == 200:
                        async for chunk in response.aiter_bytes():
                            if len(body) + len(chunk) > 32 * 1024:
                                raise HTTPException(status_code=502, detail="Worker update status exceeded the response size limit.")
                            body.extend(chunk)
        except HTTPException:
            raise
        except httpx.HTTPError as exc:
            logger.warning("Worker update status failed for %s (%s)", node_id, type(exc).__name__)
            raise HTTPException(status_code=502, detail="Could not securely read worker update status.") from exc
        if status_code == 404:
            raise HTTPException(status_code=501, detail="This worker does not expose remote update status yet.")
        if status_code in {401, 403}:
            raise HTTPException(status_code=401, detail="Worker authentication failed while reading update status.")
        if status_code != 200:
            raise HTTPException(status_code=502, detail="Worker returned an unavailable update status.")
        try:
            status = json.loads(body)
        except (ValueError, TypeError, UnicodeDecodeError) as exc:
            raise HTTPException(status_code=502, detail="Worker returned malformed update status.") from exc
        if not isinstance(status, dict) or status.get("node_id") != node_id:
            raise HTTPException(status_code=502, detail="Worker update status did not match the registered node.")
        version = status.get("version")
        target = status.get("target")
        policy = status.get("policy")
        state = status.get("state")
        limits = ((version, 64), (target, 64), (policy, 32), (state, 64))
        if not all(
            isinstance(value, str)
            and value
            and len(value) <= limit
            and not any(ord(char) < 32 for char in value)
            for value, limit in limits
        ):
            raise HTTPException(status_code=502, detail="Worker returned incomplete update status.")
        current = status.get("update")
        safe_current = None
        if current is not None:
            if not isinstance(current, dict):
                raise HTTPException(status_code=502, detail="Worker returned malformed update progress.")
            safe_current = {}
            for key, limit in (("id", 128), ("version", 64), ("state", 64)):
                value = current.get(key)
                if isinstance(value, str) and value and len(value) <= limit and not any(ord(char) < 32 for char in value):
                    safe_current[key] = value
            progress = current.get("progress")
            if (
                isinstance(progress, (int, float))
                and not isinstance(progress, bool)
                and math.isfinite(float(progress))
                and 0 <= progress <= 100
            ):
                safe_current["progress"] = progress
        remote_activation = status.get("remote_activation", "unavailable")
        if remote_activation not in {"available", "unavailable", "maintenance_required"}:
            raise HTTPException(status_code=502, detail="Worker returned an invalid remote update capability.")
        return {
            "node_id": node_id,
            "version": version,
            "target": target,
            "policy": policy,
            "state": state,
            "update": safe_current,
            "remote_activation": remote_activation,
        }

    @app.post("/api/nodes/{node_id}/updates")
    async def fleet_node_start_update(node_id: str, payload: WorkerUpdateRequest) -> dict[str, Any]:
        """Relay the signed latest release to one explicitly selected worker."""
        if payload.confirm is not True:
            raise HTTPException(status_code=400, detail="Explicit update confirmation is required.")
        node = fleet_nodes.get(node_id)
        if node is None:
            raise HTTPException(status_code=404, detail="Node not found")
        secret = str(node.get("approval_secret") or "")
        if len(secret.encode()) < 32:
            raise HTTPException(status_code=409, detail="Worker update approval secret is not configured.")
        parsed = urlparse(str(node.get("mcp_url") or ""))
        if parsed.scheme != "https" or not parsed.hostname or parsed.path.rstrip("/") != "/v1/mcp" or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise HTTPException(status_code=400, detail="Remote updates require a registered worker endpoint using verified HTTPS.")
        target_url = urlunparse(parsed._replace(path="", params="", query="", fragment="")).rstrip("/")
        try:
            async with httpx.AsyncClient(timeout=30.0, verify=worker_verify, follow_redirects=False) as client:
                status_body = bytearray()
                async with client.stream(
                    "GET",
                    f"{target_url}/v1/updates/status",
                    headers={"Authorization": f"Bearer {node.get('mcp_token', '')}"},
                ) as status_response:
                    if status_response.status_code != 200:
                        raise HTTPException(status_code=409, detail="Worker does not report update status or is not authenticated.")
                    async for chunk in status_response.aiter_bytes():
                        if len(status_body) + len(chunk) > 32 * 1024:
                            raise HTTPException(status_code=502, detail="Worker update status exceeded the response size limit.")
                        status_body.extend(chunk)
                try:
                    worker_status = json.loads(status_body)
                except (ValueError, TypeError, UnicodeDecodeError) as exc:
                    raise HTTPException(status_code=502, detail="Worker returned malformed update status.") from exc
                if not isinstance(worker_status, dict):
                    raise HTTPException(status_code=409, detail="Worker does not report update status or is not authenticated.")
                if not isinstance(worker_status, dict) or worker_status.get("node_id") != node_id:
                    raise HTTPException(status_code=502, detail="Worker identity did not match the selected node.")
                if worker_status.get("remote_activation") != "available":
                    raise HTTPException(status_code=501, detail="This worker does not have a supervised remote updater available.")
                if worker_status.get("state") not in {"idle", "succeeded", "failed"}:
                    raise HTTPException(status_code=409, detail="This worker already has an update in progress.")
                target = worker_status.get("target")
                labels = {
                    "linux-x86_64": ("linux-x86_64", "update-artifact-linux-x86_64"),
                    "macos-x86_64": ("macos-11plus-x86_64", "update-artifact-macos-11plus-x86_64"),
                    "macos-arm64": ("macos-11plus-arm64", "update-artifact-macos-11plus-arm64"),
                    "windows-x86_64": ("windows-x86_64", "update-artifact-windows-x86_64.exe"),
                }
                if target not in labels:
                    raise HTTPException(status_code=400, detail="No release artifact is published for this worker target.")
                label, artifact_name = labels[target]
                release_body = bytearray()
                async with client.stream(
                    "GET",
                    "https://api.github.com/repos/trussiumhq/trussium-mcp-sandbox/releases/latest",
                    headers={"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"},
                ) as release_response:
                    if release_response.status_code != 200:
                        raise HTTPException(status_code=502, detail="Could not read the latest Sandbox release metadata.")
                    async for chunk in release_response.aiter_bytes():
                        if len(release_body) + len(chunk) > 2 * 1024 * 1024:
                            raise HTTPException(status_code=502, detail="GitHub release metadata exceeded the response size limit.")
                        release_body.extend(chunk)
                try:
                    release = json.loads(release_body)
                except (ValueError, TypeError, UnicodeDecodeError) as exc:
                    raise HTTPException(status_code=502, detail="GitHub returned malformed release metadata.") from exc
                if not isinstance(release, dict) or not isinstance(release.get("assets"), list):
                    raise HTTPException(status_code=502, detail="GitHub returned malformed release metadata.")
                names = {f"update-manifest-{label}.json", artifact_name}
                assets = {asset.get("name"): asset for asset in release["assets"] if isinstance(asset, dict) and asset.get("name") in names}
                if set(assets) != names:
                    raise HTTPException(status_code=404, detail="The selected worker has no signed update assets in the latest release.")
                release_tag = release.get("tag_name")
                if not isinstance(release_tag, str) or re.fullmatch(r"v?\d+\.\d+\.\d+", release_tag) is None:
                    raise HTTPException(status_code=502, detail="GitHub returned an invalid stable release tag.")
                release_version = release_tag.removeprefix("v")

                async def download(asset: dict[str, Any], limit: int, file_obj: Any | None = None) -> bytes | tuple[int, str]:
                    asset_url = asset.get("browser_download_url")
                    parsed_asset = urlparse(str(asset_url or ""))
                    expected_path = f"/trussiumhq/trussium-mcp-sandbox/releases/download/{release_tag}/{asset.get('name')}"
                    if (
                        parsed_asset.scheme != "https"
                        or parsed_asset.hostname != "github.com"
                        or parsed_asset.path != expected_path
                        or parsed_asset.username
                        or parsed_asset.password
                        or parsed_asset.fragment
                    ):
                        raise HTTPException(status_code=502, detail="Release asset URL was outside the approved GitHub origin.")
                    digest = hashlib.sha256()
                    total = 0
                    out = bytearray() if file_obj is None else None
                    download_url = str(asset_url)
                    for attempt in range(2):
                        async with client.stream("GET", download_url, follow_redirects=False) as response:
                            if response.status_code in {302, 307} and attempt == 0:
                                location = response.headers.get("location", "")
                                redirect = urlparse(location)
                                if redirect.scheme != "https" or redirect.hostname not in {"release-assets.githubusercontent.com", "objects.githubusercontent.com"}:
                                    raise HTTPException(status_code=502, detail="GitHub release asset redirected outside the approved host.")
                                download_url = location
                                continue
                            if response.status_code != 200:
                                raise HTTPException(status_code=502, detail="GitHub release asset download failed.")
                            content_length = response.headers.get("content-length")
                            if content_length:
                                try:
                                    if int(content_length) > limit:
                                        raise HTTPException(status_code=502, detail="A release asset exceeded its size limit.")
                                except ValueError as exc:
                                    raise HTTPException(status_code=502, detail="GitHub returned an invalid asset length.") from exc
                            async for chunk in response.aiter_bytes():
                                total += len(chunk)
                                if total > limit:
                                    raise HTTPException(status_code=502, detail="A release asset exceeded its size limit.")
                                digest.update(chunk)
                                if file_obj is not None:
                                    file_obj.write(chunk)
                                else:
                                    out.extend(chunk)
                            break
                    else:
                        raise HTTPException(status_code=502, detail="GitHub release asset redirect could not be followed safely.")
                    return bytes(out) if out is not None else (total, digest.hexdigest())

                manifest_bytes = await download(assets[f"update-manifest-{label}.json"], 16 * 1024)
                try:
                    envelope = json.loads(manifest_bytes)
                    manifest_body = json.loads(envelope["manifest"])
                except (ValueError, TypeError, KeyError) as exc:
                    raise HTTPException(status_code=502, detail="Signed update manifest is malformed.") from exc
                if (
                    not isinstance(manifest_body, dict)
                    or manifest_body.get("schema") != 1
                    or manifest_body.get("target") != target
                    or manifest_body.get("artifact_name") != artifact_name
                    or not isinstance(manifest_body.get("version"), str)
                    or not isinstance(manifest_body.get("size"), int)
                    or isinstance(manifest_body.get("size"), bool)
                    or not 0 < manifest_body["size"] <= 1024 * 1024 * 1024
                    or not isinstance(manifest_body.get("sha256"), str)
                    or re.fullmatch(r"[0-9a-f]{64}", manifest_body["sha256"]) is None
                ):
                    raise HTTPException(status_code=502, detail="Signed update manifest does not match the selected worker.")
                version = manifest_body["version"]
                if re.fullmatch(r"\d+\.\d+\.\d+", version) is None or version != release_version:
                    raise HTTPException(status_code=502, detail="Signed update version did not match the GitHub release tag.")
                current_version = worker_status.get("version", "")
                if not isinstance(current_version, str) or re.fullmatch(r"\d+\.\d+\.\d+", current_version) is None:
                    raise HTTPException(status_code=502, detail="Worker returned an invalid installed version.")
                if tuple(map(int, version.split("."))) <= tuple(map(int, current_version.split("."))):
                    raise HTTPException(status_code=409, detail="The worker already has the latest release or a newer version.")
                update_id = str(uuid.uuid4())
                create_body = json.dumps({"update_id": update_id, "manifest": base64.urlsafe_b64encode(manifest_bytes).decode().rstrip("=")}, separators=(",", ":")).encode()
                def approval(action: str, body: bytes) -> str:
                    message = f"trussium-update-v1\n{node_id}\n{update_id}\n{action}\n{hashlib.sha256(body).hexdigest()}".encode()
                    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
                auth_header = {"Authorization": f"Bearer {node.get('mcp_token', '')}"}
                async def bounded_worker_request(method: str, url: str, *, content: Any, headers: dict[str, str]) -> int:
                    async with client.stream(method, url, content=content, headers=headers, follow_redirects=False) as response:
                        response_body = bytearray()
                        async for chunk in response.aiter_bytes():
                            if len(response_body) + len(chunk) > 32 * 1024:
                                raise HTTPException(status_code=502, detail="Worker update response exceeded the response size limit.")
                            response_body.extend(chunk)
                        return response.status_code

                response_code = await bounded_worker_request(
                    "POST",
                    f"{target_url}/v1/updates",
                    content=create_body,
                    headers={**auth_header, "Content-Type": "application/json", "X-Trussium-Update-Approval": approval("create", create_body)},
                )
                if response_code not in {200, 202}:
                    raise HTTPException(status_code=502, detail="Worker rejected the signed update manifest.")
                with tempfile.TemporaryFile() as artifact_file:
                    size, digest = await download(assets[artifact_name], 1024 * 1024 * 1024, artifact_file)
                    if size != manifest_body["size"] or not hmac.compare_digest(digest, manifest_body["sha256"]):
                        raise HTTPException(status_code=502, detail="Downloaded artifact did not match its signed manifest size and digest.")
                    artifact_file.seek(0)
                    artifact_hmac = hmac.new(secret.encode(), f"trussium-update-v1\n{node_id}\n{update_id}\nartifact\n{digest}".encode(), hashlib.sha256).hexdigest()

                    async def artifact_chunks():
                        while True:
                            chunk = artifact_file.read(64 * 1024)
                            if not chunk:
                                break
                            yield chunk

                    response_code = await bounded_worker_request(
                        "PUT",
                        f"{target_url}/v1/updates/{update_id}/artifact",
                        content=artifact_chunks(),
                        headers={**auth_header, "Content-Type": "application/octet-stream", "X-Trussium-Update-Approval": artifact_hmac},
                    )
                if response_code not in {200, 202}:
                    raise HTTPException(status_code=502, detail="Worker rejected the signed update artifact.")
                response_code = await bounded_worker_request(
                    "POST",
                    f"{target_url}/v1/updates/{update_id}/activate",
                    content=b"",
                    headers={**auth_header, "Content-Type": "application/json", "X-Trussium-Update-Approval": approval("activate", b"")},
                )
                if response_code not in {200, 202}:
                    raise HTTPException(status_code=502, detail="Worker could not safely activate the update.")
                return {"node_id": node_id, "update_id": update_id, "version": version, "state": "queued", "artifact_size": size}
        except HTTPException:
            raise
        except (httpx.HTTPError, ValueError) as exc:
            logger.warning("Worker update relay failed for %s (%s)", node_id, type(exc).__name__)
            raise HTTPException(status_code=502, detail="Could not securely relay the signed worker update.") from exc

    async def _worker_update_scheduler() -> None:
        """Apply only explicitly opted-in worker policies; manual remains the default."""
        while True:
            try:
                for node_id, node in list(fleet_nodes.items()):
                    policy = node.get("update_policy") or {"mode": "manual"}
                    attempt = node.get("update_attempt")
                    if not node.get("online"):
                        continue
                    if update_attempt_is_pending(attempt):
                        try:
                            status = await fleet_node_update_status(node_id)
                        except Exception:
                            continue
                        update = status.get("update") or {}
                        if status.get("state") == "succeeded" or update.get("state") == "succeeded":
                            attempt["state"] = "succeeded"
                            attempt["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                            attempt["next_check_at"] = time.time() + 6 * 60 * 60
                            _save_fleet_nodes(fleet_nodes)
                        elif status.get("state") == "failed" or update.get("state") == "failed":
                            attempt["state"] = "failed"
                            attempt["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                            attempt["next_check_at"] = time.time() + 6 * 60 * 60
                            _save_fleet_nodes(fleet_nodes)
                        elif attempt.get("version") and status.get("version") == attempt.get("version"):
                            attempt["state"] = "succeeded"
                            attempt["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                            attempt["next_check_at"] = time.time() + 6 * 60 * 60
                            _save_fleet_nodes(fleet_nodes)
                        elif not status.get("update") and update_attempt_is_stale(attempt):
                            # Recover a Harness restart/crash between persisting
                            # "starting" and recording the worker's update ID.
                            # The authenticated worker reports no active update,
                            # so this attempt is safe to retry after backoff.
                            attempt["state"] = "failed"
                            attempt["message"] = "The worker reported no active update after the attempt timed out."
                            attempt["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                            attempt["next_check_at"] = time.time() + 6 * 60 * 60
                            _save_fleet_nodes(fleet_nodes)
                        continue
                    if not update_policy_allows_attempt(policy, online=True, attempt=attempt):
                        continue
                    node["update_attempt"] = {
                        "state": "starting",
                        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    }
                    _save_fleet_nodes(fleet_nodes)
                    try:
                        result = await fleet_node_start_update(node_id, WorkerUpdateRequest(confirm=True))
                    except HTTPException as exc:
                        detail = str(exc.detail)
                        node["update_attempt"] = {
                            "state": "up_to_date" if "already has the latest release" in detail else "failed",
                            "message": detail[:240],
                            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "next_check_at": time.time() + 6 * 60 * 60,
                        }
                    except Exception as exc:
                        logger.warning("Automatic worker update failed for %s (%s)", node_id, type(exc).__name__)
                        node["update_attempt"] = {
                            "state": "failed",
                            "message": "Could not securely relay the signed worker update.",
                            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                            "next_check_at": time.time() + 6 * 60 * 60,
                        }
                    else:
                        node["update_attempt"] = {
                            "state": "queued",
                            "update_id": result.get("update_id"),
                            "version": result.get("version"),
                            "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        }
                    _save_fleet_nodes(fleet_nodes)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Worker update policy scheduler iteration failed")
            await asyncio.sleep(60)

    @app.post("/api/nodes/discovered/connect")
    async def connect_discovered_fleet_node(payload: dict[str, Any]) -> dict[str, Any]:
        """Authenticate the selected advertised node before persisting credentials."""
        node_id = str(payload.get("node_id") or "").strip()
        expected_hostname = str(payload.get("hostname") or "").strip().rstrip(".").lower()
        mcp_url = str(payload.get("mcp_url") or "").strip()
        mcp_token = str(payload.get("mcp_token") or "").strip()
        approval_secret = str(payload.get("approval_secret") or "").strip()
        parsed = urlparse(mcp_url)
        if not node_id or not expected_hostname.endswith(".local") or not parsed.hostname or parsed.scheme not in {"http", "https"}:
            raise HTTPException(status_code=400, detail="A discovered node and valid http(s) MCP URL are required")
        if not parsed.hostname.lower().endswith(".local"):
            raise HTTPException(status_code=400, detail="Discovered Sandbox endpoints must use the mDNS .local service hostname")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise HTTPException(status_code=400, detail="Credentials and query strings must not be embedded in the MCP URL")
        try:
            port = parsed.port
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="MCP URL contains an invalid port") from exc
        if (port is not None and not 1 <= port <= 65535) or parsed.path.rstrip("/") != "/v1/mcp":
            raise HTTPException(status_code=400, detail="Discovered MCP URL must use a valid port and /v1/mcp path")
        if parsed.scheme == "http" and (
            payload.get("allow_insecure_http") is not True
            or payload.get("confirm_insecure_http") is not True
        ):
            raise HTTPException(
                status_code=400,
                detail="Explicitly acknowledge plaintext credential exposure before connecting to an HTTP discovery result.",
            )
        if not mcp_token:
            raise HTTPException(status_code=400, detail="A node bearer token is required")
        if len(approval_secret.encode()) < 32:
            raise HTTPException(status_code=400, detail="Fleet approval secret must be at least 32 bytes")
        existing_node = fleet_nodes.get(node_id)
        existing_info = existing_node.get("info") if existing_node is not None else None
        existing_hostname = str(
            (existing_node or {}).get("hostname")
            or (existing_info.get("hostname") if isinstance(existing_info, Mapping) else "")
            or ""
        )
        if existing_hostname and _normalize_hostname(existing_hostname) != _normalize_hostname(
            expected_hostname
        ):
            raise HTTPException(
                status_code=409,
                detail="This stable node ID is already registered under a different hostname. The saved node and credentials were not changed.",
            )
        node = {
            "node_id": node_id,
            "hostname": expected_hostname,
            "mcp_url": mcp_url,
            "mcp_token": mcp_token,
            "approval_secret": approval_secret,
            "tags": payload.get("tags") or [],
            "policy": "ask-first",
            "online": False,
            "connection_state": "discovered",
            "last_seen": None,
            "capabilities": [],
            "discovery_source": "mdns",
        }
        probe = await _probe(node)
        if not probe.get("online"):
            raise HTTPException(
                status_code=401,
                detail="Authentication or advertised node identity verification failed; credentials were not saved.",
            )
        authenticated_hostname = str((probe.get("info") or {}).get("hostname") or "").strip().rstrip(".").lower()
        if authenticated_hostname != expected_hostname:
            raise HTTPException(
                status_code=401,
                detail="Authenticated Sandbox hostname did not match the selected discovery record; credentials were not saved.",
            )
        node.update({
            "online": True,
            "connection_state": "connected",
            "info": probe.get("info"),
            "capabilities": (probe.get("info") or {}).get("capabilities", []),
            "last_seen": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })
        fleet_nodes[node_id] = node
        _save_fleet_nodes(fleet_nodes)
        with metrics_lock:
            probe_observations[node_id] = {"online": True, "last_seen": time.time()}
        return {"node": _public_fleet_node(node)}

    @app.post("/api/nodes/discovered/pair")
    async def pair_discovered_fleet_node(payload: FleetPairRequest) -> dict[str, Any]:
        """Claim credentials from one selected Sandbox over verified HTTPS."""
        node_id = payload.node_id.strip()
        expected_hostname = payload.hostname.strip().rstrip(".").lower()
        mcp_url = payload.mcp_url.strip()
        code = payload.code.strip().upper().replace("-", "")
        # Crockford Base32 avoids ambiguous characters while retaining 80 bits
        # of entropy. The Sandbox enforces expiry, failed-attempt limits, and
        # one-time use; the Harness validates shape before making any request.
        if not re.fullmatch(r"[0-9A-HJKMNP-TV-Z]{16}", code):
            raise HTTPException(status_code=400, detail="Enter the 16-character pairing code shown on the selected Sandbox.")
        parsed = urlparse(mcp_url)
        if (
            not node_id
            or not expected_hostname.endswith(".local")
            or parsed.scheme.lower() != "https"
            or not parsed.hostname
            or not parsed.hostname.lower().endswith(".local")
        ):
            raise HTTPException(status_code=400, detail="Secure pairing requires a discovered .local Sandbox endpoint using HTTPS.")
        if parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path.rstrip("/") != "/v1/mcp":
            raise HTTPException(status_code=400, detail="Pairing requires a clean discovered MCP endpoint ending in /v1/mcp.")
        try:
            port = parsed.port
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Discovered MCP URL contains an invalid port.") from exc
        if port is not None and not 1 <= port <= 65535:
            raise HTTPException(status_code=400, detail="Discovered MCP URL contains an invalid port.")
        if node_id in fleet_nodes:
            raise HTTPException(status_code=409, detail="This node ID is already registered. Review or disconnect it before pairing again.")

        pair_url = urlunparse(parsed._replace(path="/v1/pair/claim", params="", query="", fragment=""))
        try:
            # `verify=True` is explicit: pairing never has an HTTP or
            # certificate-verification bypass, including on a trusted LAN.
            async with httpx.AsyncClient(timeout=5.0, verify=worker_verify) as client:
                response = await client.post(pair_url, json={"node_id": node_id, "code": code})
        except httpx.HTTPError as exc:
            logger.warning("Fleet pairing request failed for %s (%s)", node_id, type(exc).__name__)
            raise HTTPException(status_code=502, detail="Secure pairing failed. Check the node certificate and network, then request a fresh code.") from exc
        if response.status_code != 200:
            # Do not pass through response bodies; a Sandbox must never cause
            # credentials, code material, or raw upstream diagnostics to leak.
            raise HTTPException(status_code=401, detail="Pairing code was rejected or expired. Generate a new code on the selected Sandbox.")
        try:
            claimed = response.json()
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=502, detail="Sandbox returned an invalid pairing response; credentials were not saved.") from exc
        if not isinstance(claimed, dict) or claimed.get("node_id") != node_id:
            raise HTTPException(status_code=401, detail="The pairing response did not match the selected node; credentials were not saved.")
        mcp_token = claimed.get("mcp_token")
        approval_secret = claimed.get("approval_secret")
        if (
            not isinstance(mcp_token, str)
            or len(mcp_token.encode("utf-8")) < 32
            or len(mcp_token.encode("utf-8")) > 4096
            or not isinstance(approval_secret, str)
            or len(approval_secret.encode("utf-8")) < 32
            or len(approval_secret.encode("utf-8")) > 4096
        ):
            raise HTTPException(status_code=502, detail="Sandbox returned invalid pairing credentials; credentials were not saved.")

        node = {
            "node_id": node_id,
            "hostname": expected_hostname,
            "mcp_url": mcp_url,
            "mcp_token": mcp_token,
            "approval_secret": approval_secret,
            "tags": payload.tags,
            "policy": "ask-first",
            "online": False,
            "connection_state": "discovered",
            "last_seen": None,
            "capabilities": [],
            "discovery_source": "mdns",
        }
        probe = await _probe(node)
        if not probe.get("online"):
            raise HTTPException(status_code=401, detail="Paired node authentication or identity verification failed; credentials were not saved.")
        # _probe verifies both stable node ID and normalized advertised host
        # identity, including the common short-name vs `.local` form.
        node.update({
            "online": True,
            "connection_state": "connected",
            "info": probe.get("info"),
            "capabilities": (probe.get("info") or {}).get("capabilities", []),
            "last_seen": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })
        fleet_nodes[node_id] = node
        _save_fleet_nodes(fleet_nodes)
        with metrics_lock:
            probe_observations[node_id] = {"online": True, "last_seen": time.time()}
        return {"node": _public_fleet_node(node)}

    @app.post("/api/nodes/{node_id}/test")
    async def test_fleet_node(node_id: str) -> dict[str, Any]:
        node = fleet_nodes.get(node_id)
        if node is None:
            raise HTTPException(status_code=404, detail="fleet_node_not_found")
        result = await _probe(node)
        node.update({"online": result["online"], "info": result.get("info")})
        node["connection_state"] = result.get("connection_state", "offline")
        node["capabilities"] = (result.get("info") or {}).get("capabilities", [])
        if result["online"]:
            node["last_seen"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _save_fleet_nodes(fleet_nodes)
        return {"node": _public_fleet_node(node)}

    @app.post("/api/audio/transcribe")
    async def transcribe_audio(file: UploadFile = File(...)) -> dict[str, Any]:
        audio_bytes = await file.read()
        if not audio_bytes:
            raise HTTPException(status_code=400, detail="Empty audio payload")

        # Use the browser's actual recording format. MediaRecorder may produce
        # MP4 on Safari/iOS rather than WebM; a misleading suffix can prevent
        # ffmpeg/av from recognizing the audio container.
        content_type = (file.content_type or "").split(";", 1)[0].strip().lower()
        suffix = {
            "audio/webm": ".webm",
            "audio/ogg": ".ogg",
            "audio/mp4": ".mp4",
            "audio/m4a": ".m4a",
            "audio/wav": ".wav",
            "audio/x-wav": ".wav",
            "audio/aiff": ".aiff",
            "audio/x-aiff": ".aiff",
            "audio/mpeg": ".mp3",
        }.get(content_type, ".audio")
        local_whisper_error: Exception | None = None

        # 1. Local faster-whisper (if installed)
        try:
            with tempfile.NamedTemporaryFile(suffix=suffix) as tmp:
                tmp.write(audio_bytes)
                tmp.flush()
                model = _get_local_whisper_model(os.getenv("WHISPER_MODEL", "base"))
                segments, _ = model.transcribe(tmp.name)
                text = " ".join(seg.text.strip() for seg in segments).strip()
                return {"text": text, "provider": "faster-whisper"}
        except ImportError:
            configured_python = os.getenv("TRUSSIUM_STT_PYTHON", "").strip()
            repo_root = Path(__file__).resolve().parents[2]
            stt_venv = repo_root / ".venv-stt"
            candidates = [Path(configured_python)] if configured_python else []
            candidates.extend((stt_venv / "bin" / "python", stt_venv / "Scripts" / "python.exe"))
            # Prefer the explicitly configured interpreter, then a project-local
            # STT environment, and finally the current interpreter (already tried).
            stt_python = next((candidate for candidate in candidates if candidate.is_file()), None)
            if stt_python is not None and stt_python.resolve() != Path(sys.executable).resolve():
                import subprocess

                try:
                    with tempfile.NamedTemporaryFile(suffix=suffix) as tmp:
                        tmp.write(audio_bytes)
                        tmp.flush()
                        model_name = os.getenv("WHISPER_MODEL", "base")
                        proc = await asyncio.create_subprocess_exec(
                            str(stt_python),
                            "-c",
                            (
                                "import sys; from faster_whisper import WhisperModel; "
                                "m = WhisperModel(sys.argv[2], compute_type='int8'); "
                                "segs, _ = m.transcribe(sys.argv[1]); "
                                "print(' '.join(s.text.strip() for s in segs).strip())"
                            ),
                            tmp.name,
                            model_name,
                            stdout=asyncio.subprocess.PIPE,
                            stderr=asyncio.subprocess.PIPE,
                        )
                        try:
                            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=180)
                        except TimeoutError:
                            proc.kill()
                            await proc.wait()
                            raise
                    if proc.returncode == 0:
                        return {"text": stdout.decode().strip(), "provider": "faster-whisper"}
                    local_whisper_error = RuntimeError(
                        stderr.decode(errors="replace")[-500:] or "faster-whisper exited unsuccessfully"
                    )
                except (OSError, subprocess.SubprocessError, TimeoutError) as exc:
                    local_whisper_error = exc
        except Exception as exc:  # noqa: BLE001 - model load/decode errors must fall through to configured providers
            # Model initialization and lazy segment decoding can fail even when
            # faster-whisper is installed. Continue to configured hosted STT
            # providers instead of failing before reaching them.
            local_whisper_error = exc
            logger.warning("Local faster-whisper transcription failed: %s", exc)

        # 2. OpenAI Whisper (if a Settings key or OPENAI_API_KEY is configured)
        settings = active_store.get_settings()
        openai_key = (settings.openai_api_key or os.getenv("OPENAI_API_KEY", "")).strip()
        if openai_key:
            async with httpx.AsyncClient(timeout=30.0) as client:
                res = await client.post(
                    "https://api.openai.com/v1/audio/transcriptions",
                    headers={"Authorization": f"Bearer {openai_key}"},
                    data={"model": "whisper-1"},
                    files={"file": (file.filename or "audio.webm", audio_bytes, file.content_type or "audio/webm")},
                )
                if res.status_code == 200:
                    return {"text": str(res.json().get("text") or "").strip(), "provider": "openai"}
                raise HTTPException(status_code=res.status_code, detail=f"openai_stt_failed: {res.text[:200]}")

        # 3. Cloudflare Workers AI @cf/openai/whisper
        cf_account_id = (settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip()
        cf_api_token = (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip()
        if cf_account_id and cf_api_token:
            async with httpx.AsyncClient(timeout=30.0) as client:
                res = await client.post(
                    f"https://api.cloudflare.com/client/v4/accounts/{cf_account_id}/ai/run/@cf/openai/whisper",
                    headers={"Authorization": f"Bearer {cf_api_token}"},
                    content=audio_bytes,
                )
                if res.status_code == 200:
                    text = str((res.json().get("result") or {}).get("text") or "").strip()
                    return {"text": text, "provider": "cloudflare"}
                raise HTTPException(status_code=res.status_code, detail=f"cf_stt_failed: {res.text[:200]}")

        if local_whisper_error is not None:
            logger.warning("No transcription fallback was available after local Whisper failed: %s", local_whisper_error)
            raise HTTPException(
                status_code=503,
                detail="Local Whisper could not transcribe this recording. Check the Whisper model and audio format, or configure an OpenAI/Cloudflare transcription provider.",
            )
        raise HTTPException(
            status_code=503,
            detail="No speech-to-text backend is available. Install the optional faster-whisper dependency or configure an OpenAI/Cloudflare transcription provider.",
        )

    sandboxes_file = Path(
        os.environ.get("TRUSSIUM_HARNESS_SANDBOXES_FILE")
        or str(Path.home() / ".trussium" / "cloud_sandboxes.json")
    )

    def _load_sandboxes() -> dict[str, dict[str, Any]]:
        if not sandboxes_file.is_file():
            return {}
        try:
            raw = json.loads(sandboxes_file.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else {}
        except Exception:
            return {}

    def _save_sandboxes(items: dict[str, dict[str, Any]]) -> None:
        sandboxes_file.parent.mkdir(parents=True, exist_ok=True)
        sandboxes_file.write_text(json.dumps(items, indent=2), encoding="utf-8")

    cloud_sandboxes: dict[str, dict[str, Any]] = _load_sandboxes()

    github_connector_file = Path(
        os.environ.get("TRUSSIUM_HARNESS_GITHUB_CONNECTOR_FILE")
        or str(Path.home() / ".trussium" / "github_connector.json")
    )

    def _load_github_connector() -> dict[str, str]:
        if not github_connector_file.is_file():
            return {}
        try:
            raw = json.loads(github_connector_file.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else {}
        except Exception:
            return {}

    def _save_github_connector(data: dict[str, str]) -> None:
        github_connector_file.parent.mkdir(parents=True, exist_ok=True)
        github_connector_file.write_text(json.dumps(data, indent=2), encoding="utf-8")
        try:
            os.chmod(github_connector_file, 0o600)
        except OSError:
            pass

    github_connector_state: dict[str, str] = _load_github_connector()

    @app.get("/api/connectors/github")
    async def get_github_connector(q: str = "") -> dict[str, Any]:
        token = (github_connector_state.get("token") or os.getenv("GITHUB_TOKEN", "")).strip()
        if not token:
            return {"connected": False, "username": None, "repos": []}
        username = github_connector_state.get("username") or None
        repos: list[dict[str, Any]] = []
        if os.getenv("TRUSSIUM_GITHUB_SKIP_VERIFY") != "1":
            try:
                headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
                async with httpx.AsyncClient(timeout=4.0) as client:
                    if not username:
                        u_res = await client.get("https://api.github.com/user", headers=headers)
                        if u_res.status_code == 200:
                            username = u_res.json().get("login")
                    r_res = await client.get("https://api.github.com/user/repos?sort=updated&per_page=100", headers=headers)
                    if r_res.status_code == 200:
                        needle = q.strip().lower()
                        repos = [
                            {
                                "full_name": r.get("full_name"),
                                "html_url": r.get("html_url"),
                                "default_branch": r.get("default_branch") or "main",
                                "private": bool(r.get("private")),
                            }
                            for r in r_res.json()
                            if isinstance(r, dict)
                            and r.get("full_name")
                            and (not needle or needle in str(r.get("full_name")).lower())
                        ]
            except Exception:
                pass
        return {"connected": True, "username": username, "repos": repos}

    @app.post("/api/connectors/github")
    async def connect_github_connector(payload: dict[str, Any]) -> dict[str, Any]:
        token = str(payload.get("token") or "").strip()
        if not token and payload.get("use_gh_cli"):
            import subprocess

            try:
                proc = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, timeout=5)
                if proc.returncode == 0:
                    token = proc.stdout.strip()
            except Exception:
                pass
        if not token:
            raise HTTPException(status_code=400, detail="GitHub token is required")

        username = str(payload.get("username") or "").strip() or None
        if os.getenv("TRUSSIUM_GITHUB_SKIP_VERIFY") != "1":
            async with httpx.AsyncClient(timeout=5.0) as client:
                u_res = await client.get(
                    "https://api.github.com/user",
                    headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"},
                )
                if u_res.status_code != 200:
                    raise HTTPException(status_code=401, detail="Invalid GitHub token")
                username = u_res.json().get("login")

        github_connector_state.clear()
        github_connector_state["token"] = token
        if username:
            github_connector_state["username"] = username
        _save_github_connector(github_connector_state)
        return {"connected": True, "username": username}

    @app.delete("/api/connectors/github")
    async def disconnect_github_connector() -> dict[str, Any]:
        github_connector_state.clear()
        if github_connector_file.is_file():
            github_connector_file.unlink()
        return {"connected": False}

    async def _hosted_sandbox_request(
        method: str,
        path: str,
        *,
        payload: dict[str, Any] | None = None,
        params: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        cloud_api = os.getenv("TRUSSIUM_CLOUD_API_URL", "").strip().rstrip("/") or DEFAULT_CLOUD_TRUSSIUM_URL
        token = _stored_cloud_token() or os.getenv("TRUSSIUM_API_KEY", "").strip()
        if not token:
            raise HTTPException(status_code=401, detail="Sign in to Trussium Cloud to access hosted sandboxes.")
        headers = {"Authorization": f"Bearer {token}"}
        try:
            async with httpx.AsyncClient(timeout=15.0) as client, client.stream(
                method, f"{cloud_api}/v1/sandboxes{path}", headers=headers, json=payload, params=params,
            ) as response:
                result = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(result) + len(chunk) > 4 * 1024 * 1024:
                        raise HTTPException(status_code=502, detail="Hosted sandbox response exceeds the preview limit.")
                    result.extend(chunk)
                status = response.status_code
            data = json.loads(result)
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(status_code=502, detail="Could not reach the hosted sandbox service.") from exc
        if not isinstance(data, dict):
            raise HTTPException(status_code=502, detail="Unexpected response from the hosted sandbox service.")
        if not 200 <= status < 300:
            error = data.get("detail")
            if not isinstance(error, str):
                error = {
                    401: "Sign in to Trussium Cloud again to access hosted sandboxes.",
                    403: "Your account does not have access to this hosted sandbox.",
                    404: "This hosted sandbox or workspace review is unavailable.",
                    409: "The hosted workspace is not ready. Refresh to try again.",
                    422: "The hosted workspace could not provide this Git diff. Refresh to try again.",
                    429: "The hosted sandbox limit was reached.",
                    503: "Workspace review is unavailable. Check that the hosted sandbox supports review and is running.",
                }.get(status, "The hosted sandbox service could not complete this request.")
            raise HTTPException(status_code=status if 400 <= status < 600 else 502, detail=error)
        return data

    @app.get("/api/sandboxes/{sandbox_id}/review")
    async def get_hosted_workspace_review(
        sandbox_id: str, response: Response, scope: str | None = None, path: str | None = None,
    ) -> dict[str, Any]:
        if not re.fullmatch(r"sbx-[a-z0-9-]{1,59}", sandbox_id):
            raise HTTPException(status_code=404, detail="Hosted sandbox not found.")
        response.headers["Cache-Control"] = "no-store"
        if (scope is None) != (path is None):
            raise HTTPException(status_code=422, detail="Choose a file and change group together.")
        params = {"scope": scope, "path": path} if scope is not None and path is not None else None
        return await _hosted_sandbox_request(
            "GET", f"/{quote(sandbox_id, safe='')}/review", params=params,
        )

    @app.get("/api/sandboxes")
    async def list_cloud_sandboxes() -> dict[str, Any]:
        if os.getenv("TRUSSIUM_CLOUD_API_URL", "").strip() or _stored_cloud_token():
            return await _hosted_sandbox_request("GET", "")
        return {"sandboxes": list(cloud_sandboxes.values())}

    @app.post("/api/sandboxes")
    async def create_cloud_sandbox(payload: dict[str, Any]) -> dict[str, Any]:
        import uuid

        if os.getenv("TRUSSIUM_CLOUD_API_URL", "").strip() or _stored_cloud_token():
            return await _hosted_sandbox_request("POST", "", payload=payload)

        project_id = str(payload.get("project_id") or "default").strip()
        repo_url = str(payload.get("repo_url") or "").strip()
        branch = str(payload.get("branch") or "main").strip()
        sandbox_id = str(payload.get("sandbox_id") or f"sbx-{uuid.uuid4().hex[:8]}").strip()
        sandbox = {
            "sandbox_id": sandbox_id,
            "project_id": project_id,
            "repo_url": repo_url,
            "branch": branch,
            "status": "ready",
            "github_connected": bool((github_connector_state.get("token") or os.getenv("GITHUB_TOKEN", "")).strip()),
            "mcp_url": str(payload.get("mcp_url") or "").strip(),
        }
        cloud_sandboxes[sandbox_id] = sandbox
        _save_sandboxes(cloud_sandboxes)
        return {"sandbox": sandbox}

    def _review_project_folder(project_id: str) -> Path:
        project = active_store.get_project(project_id)
        if not project or not project.folder_path:
            raise HTTPException(status_code=404, detail="Link a folder to this project to review Git changes.")
        return Path(project.folder_path).expanduser()

    @app.get("/api/projects/{project_id}/review")
    def get_project_review(project_id: str) -> dict[str, Any]:
        try:
            return local_changes(_review_project_folder(project_id))
        except ReviewError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/projects/{project_id}/review/file")
    def get_project_review_file(project_id: str, scope: str, path: str) -> dict[str, Any]:
        try:
            return local_patch(_review_project_folder(project_id), scope, path)
        except ReviewError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    async def _review_sandbox(sandbox_id: str) -> dict[str, Any]:
        sandbox = next(
            (item for item in (await list_cloud_sandboxes()).get("sandboxes", [])
             if item.get("sandbox_id") == sandbox_id),
            None,
        )
        if sandbox is None:
            raise HTTPException(status_code=404, detail="Sandbox not found.")
        return sandbox

    async def _github_review(path: str, **params: str | int) -> tuple[Any, bool]:
        token = (github_connector_state.get("token") or os.getenv("GITHUB_TOKEN", "")).strip()
        headers = {"Accept": "application/vnd.github+json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                res = await client.get(f"https://api.github.com/repos/{path}", headers=headers, params=params)
            if res.status_code in {401, 403, 404, 429}:
                raise HTTPException(
                    status_code=res.status_code,
                    detail="GitHub could not provide these changes. Check repository access or the branch name, and try again.",
                )
            res.raise_for_status()
            return res.json(), "next" in res.links
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(status_code=502, detail="Could not read GitHub. Try again.") from exc

    async def _review_repository(source: str, source_id: str) -> str:
        if source == "projects":
            try:
                repo = await asyncio.to_thread(local_repository, _review_project_folder(source_id))
            except ReviewError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        elif source == "sandboxes":
            repo = github_slug(str((await _review_sandbox(source_id)).get("repo_url") or ""))
        else:
            raise HTTPException(status_code=404, detail="Review source not found.")
        if not repo:
            raise HTTPException(status_code=422, detail="This workspace has no supported GitHub repository.")
        return repo

    @app.get("/api/sandboxes/{sandbox_id}/diff")
    async def get_cloud_sandbox_diff(sandbox_id: str) -> dict[str, Any]:
        sandbox = await _review_sandbox(sandbox_id)
        repo = github_slug(str(sandbox.get("repo_url") or ""))
        branch = str(sandbox.get("branch") or "main")
        if not repo:
            return {"branch": branch, "repository": None, "files": [],
                    "notice": "Link a GitHub repository to review this sandbox’s published branch."}
        repository, _ = await _github_review(repo)
        base = repository["default_branch"]
        files = []
        if base != branch:
            comparison = quote(f"{base}...{branch}", safe="")
            try:
                result, _ = await _github_review(f"{repo}/compare/{comparison}", per_page=1)
            except HTTPException as exc:
                if exc.status_code == 404:
                    raise HTTPException(
                        status_code=404,
                        detail="GitHub could not find this comparison. Push the sandbox branch and refresh.",
                    ) from exc
                raise
            files = [github_file(item) for item in result.get("files", [])]
        return {"branch": branch, "base": base, "repository": repo, "files": files,
                "limited": len(files) >= 300}

    @app.get("/api/review/{source}/{source_id}/pulls")
    async def list_review_pulls(source: str, source_id: str, page: int = 1) -> dict[str, Any]:
        repo = await _review_repository(source, source_id)
        items, more = await _github_review(f"{repo}/pulls", state="open", per_page=30, page=max(1, page))
        return {"repository": repo, "more": more, "pulls": [
            {"number": item["number"], "title": item["title"], "draft": item["draft"],
             "head": item["head"]["label"], "base": item["base"]["ref"],
             "author": (item.get("user") or {}).get("login")}
            for item in items
        ]}

    @app.get("/api/review/{source}/{source_id}/pulls/{number}/files")
    async def list_review_pull_files(source: str, source_id: str, number: int, page: int = 1) -> dict[str, Any]:
        repo = await _review_repository(source, source_id)
        items, more = await _github_review(f"{repo}/pulls/{number}/files", per_page=30, page=max(1, page))
        return {"more": more, "files": [github_file(item) for item in items]}

    @app.post("/api/sandboxes/{sandbox_id}/pr")
    async def create_cloud_sandbox_pr(sandbox_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        sbx = await _review_sandbox(sandbox_id)
        token = (github_connector_state.get("token") or os.getenv("GITHUB_TOKEN", "")).strip()
        if not token:
            raise HTTPException(status_code=401, detail="Connect GitHub in Settings -> Providers first.")
        repo_slug = github_slug(str(sbx.get("repo_url") or ""))
        if not repo_slug:
            raise HTTPException(status_code=400, detail="A GitHub repository is required to open a PR.")
        title = str(payload.get("title") or f"Changes from sandbox {sandbox_id}").strip()
        head = str(payload.get("head") or sbx.get("branch") or "main").strip()
        body = str(payload.get("body") or f"Created from Trussium Cloud Sandbox `{sandbox_id}`.").strip()
        if os.getenv("TRUSSIUM_GITHUB_SKIP_VERIFY") == "1":
            return {"pr_url": f"https://github.com/{repo_slug}/pull/1", "number": 1, "title": title}
        base = str(payload.get("base") or "").strip()
        if not base:
            repository, _ = await _github_review(repo_slug)
            base = repository["default_branch"]
        async with httpx.AsyncClient(timeout=10.0) as client:
            res = await client.post(
                f"https://api.github.com/repos/{repo_slug}/pulls",
                headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"},
                json={"title": title, "head": head, "base": base, "body": body},
            )
            if res.status_code >= 400:
                detail = res.json().get("message") if res.headers.get("content-type", "").startswith("application/json") else res.text[:200]
                raise HTTPException(status_code=res.status_code, detail=detail or "GitHub PR creation failed")
            data = res.json()
            return {"pr_url": data.get("html_url"), "number": data.get("number"), "title": data.get("title")}

    @app.delete("/api/sandboxes/{sandbox_id}")
    async def delete_cloud_sandbox(sandbox_id: str) -> dict[str, Any]:
        if os.getenv("TRUSSIUM_CLOUD_API_URL", "").strip() or _stored_cloud_token():
            return await _hosted_sandbox_request("DELETE", f"/{quote(sandbox_id, safe='')}")

        if sandbox_id not in cloud_sandboxes:
            raise HTTPException(status_code=404, detail="Sandbox not found")
        del cloud_sandboxes[sandbox_id]
        _save_sandboxes(cloud_sandboxes)
        return {"terminated": True, "sandbox_id": sandbox_id}

    def _require_cloud_runtime_bridge() -> CloudRuntimeBridge:
        cloud_api = os.getenv("TRUSSIUM_CLOUD_API_URL", "").strip().rstrip("/") or DEFAULT_CLOUD_TRUSSIUM_URL
        cloud_token = _stored_cloud_token() or os.getenv("TRUSSIUM_CLOUD_API_TOKEN", "").strip() or None
        if not cloud_token:
            raise HTTPException(status_code=401, detail="Sign in to Trussium Cloud to use cloud runtime services.")
        return CloudRuntimeBridge(cloud_api, api_token=cloud_token)

    async def _forward_cloud_runtime(coro: Any) -> dict[str, Any]:
        try:
            return await coro
        except CloudRuntimeError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Cloud API request failed: {exc}",
            ) from exc

    @app.get("/api/cloud/runtimes")
    async def list_cloud_runtimes() -> dict[str, Any]:
        bridge = _require_cloud_runtime_bridge()
        return await _forward_cloud_runtime(bridge.list_runtimes())

    @app.post("/api/cloud/runtimes/register")
    async def register_cloud_runtime(payload: dict[str, Any]) -> dict[str, Any]:
        bridge = _require_cloud_runtime_bridge()
        name = str(payload.get("name") or "").strip()
        if not name:
            raise HTTPException(status_code=400, detail="name is required")
        workspace_id = str(payload.get("workspace_id") or "").strip()
        raw_caps = payload.get("capabilities")
        capabilities = [str(c) for c in raw_caps] if isinstance(raw_caps, list) else []
        ttl_seconds = payload.get("ttl_seconds")
        ttl = int(ttl_seconds) if isinstance(ttl_seconds, int) else None
        return await _forward_cloud_runtime(
            bridge.register(name, workspace_id, capabilities, ttl_seconds=ttl)
        )

    @app.post("/api/cloud/runtimes/{runtime_id}/heartbeat")
    async def heartbeat_cloud_runtime(
        runtime_id: str,
        payload: dict[str, Any] | None = Body(default=None),
        x_runtime_token: str | None = Header(default=None, alias="X-Runtime-Token"),
    ) -> dict[str, Any]:
        bridge = _require_cloud_runtime_bridge()
        body = payload or {}
        runtime_token = str(
            body.get("token") or body.get("runtime_token") or x_runtime_token or ""
        ).strip()
        workspace_id = str(body.get("workspace_id") or "").strip() or None
        return await _forward_cloud_runtime(
            bridge.heartbeat(runtime_id, runtime_token, workspace_id=workspace_id)
        )

    @app.post("/api/cloud/runtimes/{runtime_id}/events")
    async def post_cloud_runtime_event(
        runtime_id: str,
        payload: dict[str, Any],
        x_runtime_token: str | None = Header(default=None, alias="X-Runtime-Token"),
    ) -> dict[str, Any]:
        bridge = _require_cloud_runtime_bridge()
        runtime_token = (
            str(
                payload.get("token")
                or payload.get("runtime_token")
                or x_runtime_token
                or ""
            ).strip()
            or None
        )
        if "event" in payload and isinstance(payload["event"], dict) and "type" not in payload:
            event = payload["event"]
        else:
            event = {
                k: v for k, v in payload.items() if k not in {"token", "runtime_token"}
            }
        return await _forward_cloud_runtime(
            bridge.post_event(runtime_id, runtime_token, event)
        )

    @app.post("/api/cloud/runtimes/{runtime_id}/approvals")
    async def route_cloud_runtime_approval(
        runtime_id: str,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        bridge = _require_cloud_runtime_bridge()
        return await _forward_cloud_runtime(bridge.route_approval(runtime_id, payload))

    @app.delete("/api/cloud/runtimes/{runtime_id}")
    async def revoke_cloud_runtime(runtime_id: str) -> dict[str, Any]:
        bridge = _require_cloud_runtime_bridge()
        return await _forward_cloud_runtime(bridge.revoke(runtime_id))

    def _require_cloud_session_sync_client() -> CloudSessionSyncClient:
        cloud_api = os.getenv("TRUSSIUM_CLOUD_API_URL", "").strip().rstrip("/") or DEFAULT_CLOUD_TRUSSIUM_URL
        cloud_token = _stored_cloud_token() or os.getenv("TRUSSIUM_CLOUD_API_TOKEN", "").strip() or None
        if not cloud_token:
            raise HTTPException(status_code=401, detail="Sign in to Trussium Cloud to use session sync.")
        return CloudSessionSyncClient(cloud_api, api_token=cloud_token)

    async def _forward_cloud_session_sync(coro: Any) -> dict[str, Any]:
        try:
            return await coro
        except SessionVersionConflictError as exc:
            raise HTTPException(
                status_code=409,
                detail=exc.detail,
            ) from exc
        except SessionSyncError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Cloud API request failed: {exc}",
            ) from exc

    @app.get("/api/cloud/sessions")
    async def list_cloud_sessions(workspace_id: str | None = None) -> dict[str, Any]:
        client = _require_cloud_session_sync_client()
        return await _forward_cloud_session_sync(
            client.list_sessions(workspace_id=workspace_id)
        )

    @app.get("/api/cloud/sessions/{session_id}")
    async def get_cloud_session(
        session_id: str, workspace_id: str | None = None
    ) -> dict[str, Any]:
        client = _require_cloud_session_sync_client()
        return await _forward_cloud_session_sync(
            client.get_session(session_id, workspace_id=workspace_id)
        )

    @app.post("/api/cloud/sessions/{session_id}/sync", response_model=None)
    async def sync_cloud_session(
        session_id: str,
        payload: CloudSessionSyncRequest = Body(default_factory=CloudSessionSyncRequest),
    ) -> dict[str, Any] | JSONResponse:
        client = _require_cloud_session_sync_client()
        if not payload.opt_in:
            raise HTTPException(status_code=400, detail="opt_in_required")
        session = active_store.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="session_not_found")
        messages = active_store.list_session_messages(session_id, limit=200)
        try:
            return await client.sync_session(
                session_id,
                opt_in=payload.opt_in,
                version=payload.version,
                workspace_id=payload.workspace_id or session.project_id,
                title=session.title,
                messages=[m.model_dump() for m in messages],
                retention_days=payload.retention_days,
            )
        except SessionVersionConflictError as exc:
            return JSONResponse(
                status_code=409,
                content={
                    "detail": "session_version_conflict",
                    "current_version": exc.current_version,
                    "session": exc.server_session,
                },
            )
        except SessionSyncError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Cloud API request failed: {exc}",
            ) from exc

    @app.delete("/api/cloud/sessions/{session_id}")
    async def delete_cloud_session(
        session_id: str, workspace_id: str | None = None
    ) -> dict[str, Any]:
        client = _require_cloud_session_sync_client()
        return await _forward_cloud_session_sync(
            client.delete_session(session_id, workspace_id=workspace_id)
        )

    @app.get("/api/services/health")
    async def services_health() -> dict[str, Any]:
        issues: list[dict[str, str]] = []
        trussium_url = os.getenv("TRUSSIUM_URL", "http://127.0.0.1:9000").strip().rstrip("/")
        # Settings are the effective configuration used by Harness runs. The
        # environment variable is only a fallback for deployments that have
        # not saved a Settings value; checking it alone reports a false alert
        # for a correctly configured local or fleet setup.
        settings = active_store.get_settings()
        sandbox_url = (
            settings.mcp_sandbox_url or os.getenv("MCP_SANDBOX_URL", "")
        ).strip().rstrip("/")
        ollama_url = os.getenv("OLLAMA_BASE_URL", "http://127.0.0.1:11434").strip().rstrip("/")
        if ollama_url.endswith("/v1"):
            ollama_url = ollama_url[:-3]

        async def _check_url(name: str, url: str) -> bool:
            if not url:
                return False
            try:
                async with httpx.AsyncClient(timeout=1.5) as client:
                    res = await client.get(url)
                    return res.status_code < 500
            except Exception:
                return False

        rt_ok = await _check_url("Trussium Runtime", f"{trussium_url}/health/live")
        if not rt_ok:
            issues.append({"service": "Trussium Runtime", "severity": "error", "message": f"Trussium Runtime ({trussium_url}) is offline or unreachable."})

        if not sandbox_url:
            issues.append({"service": "MCP Sandbox", "severity": "warning", "message": "MCP_SANDBOX_URL is not configured."})
        else:
            sb_base = sandbox_url[:-7] if sandbox_url.endswith("/v1/mcp") else sandbox_url
            if not await _check_url("MCP Sandbox", f"{sb_base}/health/live"):
                issues.append({"service": "MCP Sandbox", "severity": "warning", "message": f"MCP Sandbox ({sandbox_url}) is unreachable."})

        if ollama_url and not await _check_url("Ollama", f"{ollama_url}/api/tags"):
            issues.append({"service": "Ollama", "severity": "warning", "message": f"Ollama ({ollama_url}) is not running."})

        return {"ok": len(issues) == 0, "issues": issues}

    @app.get("/api/setup/status")
    async def setup_status() -> dict[str, Any]:
        settings = active_store.get_settings()
        return {
            "model": settings.coding_model.strip(),
            "runtime_url": settings.trussium_url.strip().rstrip("/"),
            "mcp_configured": bool(settings.mcp_sandbox_url.strip()),
            "mcp_optional": True,
            "fleet_optional": True,
        }

    @app.post("/api/setup/verify")
    async def verify_setup(payload: SetupVerifyRequest | None = None) -> dict[str, Any]:
        settings = active_store.get_settings()
        runtime_url = (
            payload.runtime_url if payload and payload.runtime_url is not None else settings.trussium_url
        ).strip().rstrip("/")
        if payload and payload.target == "kubernetes" and runtime_url == "http://127.0.0.1:9000":
            runtime_url = DEFAULT_K8S_TRUSSIUM_URL
        elif payload and payload.target == "cloud" and runtime_url == "http://127.0.0.1:9000":
            runtime_url = DEFAULT_CLOUD_TRUSSIUM_URL
        model = (
            payload.model if payload and payload.model is not None else settings.coding_model
        ).strip()

        if not runtime_url:
            return {
                "ok": False,
                "model": model,
                "runtime_url": runtime_url,
                "latency_ms": 0,
                "mcp_optional": True,
                "error": "Runtime URL is not configured. Set trussium_url in Settings or pass runtime_url.",
            }
        if not model:
            return {
                "ok": False,
                "model": model,
                "runtime_url": runtime_url,
                "latency_ms": 0,
                "mcp_optional": True,
                "error": "Coding model is not configured. Set coding_model in Settings or pass model.",
            }

        cloud_token = _stored_cloud_token() or os.environ.get("TRUSSIUM_API_KEY", "").strip()
        headers = {"Authorization": f"Bearer {cloud_token}"} if cloud_token else {}

        def _verify_sync() -> dict[str, Any]:
            with httpx.Client(
                base_url=runtime_url,
                headers=headers,
                timeout=15.0,
            ) as http_client:
                client = TrussiumClient(runtime_url, http_client=http_client)
                return client.complete(
                    {
                        "model": model,
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                    }
                )

        started = time.monotonic()
        try:
            completion = await asyncio.to_thread(_verify_sync)
        except APIError as exc:
            latency_ms = max(0, int((time.monotonic() - started) * 1000))
            if exc.status_code in (401, 403):
                error_msg = (
                    f"Authentication failed (HTTP {exc.status_code}) for {runtime_url}. "
                    "Sign in or check your API key/token."
                )
            elif exc.status_code == 404:
                error_msg = (
                    f"Model '{model}' or completions endpoint was not found at {runtime_url} (HTTP 404). "
                    "Verify the model name and runtime URL."
                )
            else:
                detail = f" ({exc.code})" if exc.code else ""
                error_msg = (
                    f"Runtime {runtime_url} returned HTTP {exc.status_code}{detail} for model '{model}'."
                )
            return {
                "ok": False,
                "model": model,
                "runtime_url": runtime_url,
                "latency_ms": latency_ms,
                "mcp_optional": True,
                "error": error_msg,
            }
        except (RuntimeError, TypeError, ValueError, httpx.HTTPError, OSError) as exc:
            latency_ms = max(0, int((time.monotonic() - started) * 1000))
            return {
                "ok": False,
                "model": model,
                "runtime_url": runtime_url,
                "latency_ms": latency_ms,
                "mcp_optional": True,
                "error": (
                    f"Could not reach runtime at {runtime_url} with model '{model}': {exc}. "
                    "Verify the runtime is running and reachable."
                ),
            }

        latency_ms = max(0, int((time.monotonic() - started) * 1000))
        if not isinstance(completion, dict) or completion.get("error"):
            err_val = completion.get("error") if isinstance(completion, dict) else "Invalid completion response"
            return {
                "ok": False,
                "model": model,
                "runtime_url": runtime_url,
                "latency_ms": latency_ms,
                "mcp_optional": True,
                "error": f"Runtime {runtime_url} returned an error for model '{model}': {err_val}",
            }

        return {
            "ok": True,
            "model": model,
            "runtime_url": runtime_url,
            "latency_ms": latency_ms,
            "mcp_optional": True,
            "error": None,
        }

    @app.get("/metrics")
    async def harness_metrics() -> Response:
        lines = [
            "# HELP trussium_harness_up Trussium Agent Harness availability.",
            "# TYPE trussium_harness_up gauge",
            "trussium_harness_up 1",
            "# HELP trussium_harness_fleet_nodes_total Registered fleet workstation nodes.",
            "# TYPE trussium_harness_fleet_nodes_total gauge",
            f"trussium_harness_fleet_nodes_total {len(fleet_nodes)}",
            "# HELP trussium_harness_fleet_node_online Whether the node passed its latest authenticated health probe.",
            "# TYPE trussium_harness_fleet_node_online gauge",
            "# HELP trussium_harness_fleet_node_last_seen_timestamp_seconds Unix timestamp of the last successful authenticated probe; 0 means never seen in this process.",
            "# TYPE trussium_harness_fleet_node_last_seen_timestamp_seconds gauge",
            "# HELP trussium_harness_fleet_node_probe_duration_seconds Authenticated fleet health probe duration.",
            "# TYPE trussium_harness_fleet_node_probe_duration_seconds histogram",
            "# HELP trussium_harness_computer_tool_calls_total Direct Browser, Desktop, and Files panel tool calls.",
            "# TYPE trussium_harness_computer_tool_calls_total counter",
            "# HELP trussium_harness_computer_tool_duration_seconds Duration of direct Browser, Desktop, and Files panel tool calls.",
            "# TYPE trussium_harness_computer_tool_duration_seconds histogram",
        ]
        with metrics_lock:
            for node_id in fleet_nodes:
                node = fleet_nodes[node_id]
                observation = probe_observations.get(
                    node_id, {"online": False, "last_seen": _stored_last_seen(node)}
                )
                labels = f'node_id="{_metric_label(node_id)}"'
                lines.append(
                    f"trussium_harness_fleet_node_online{{{labels}}} "
                    f"{1 if observation['online'] else 0}"
                )
                lines.append(
                    f"trussium_harness_fleet_node_last_seen_timestamp_seconds{{{labels}}} "
                    f"{observation['last_seen']:.3f}"
                )
                histogram = probe_histograms.get(
                    node_id,
                    {"count": 0, "sum": 0.0, "buckets": [0] * len(probe_duration_buckets)},
                )
                for index, bound in enumerate(probe_duration_buckets):
                    lines.append(
                        "trussium_harness_fleet_node_probe_duration_seconds_bucket"
                        f'{{{labels},le="{bound:g}"}} {histogram["buckets"][index]}'
                    )
                lines.extend([
                    f'trussium_harness_fleet_node_probe_duration_seconds_bucket{{{labels},le="+Inf"}} {histogram["count"]}',
                    f"trussium_harness_fleet_node_probe_duration_seconds_sum{{{labels}}} {histogram['sum']:.6f}",
                    f"trussium_harness_fleet_node_probe_duration_seconds_count{{{labels}}} {histogram['count']}",
                ])
            for (node_id, tool, outcome), count in sorted(tool_call_counts.items()):
                labels = f'node_id="{_metric_label(node_id)}",tool="{_metric_label(tool)}",outcome="{outcome}"'
                lines.append(
                    f"trussium_harness_computer_tool_calls_total{{{labels}}} {count}"
                )
                histogram = tool_histograms[(node_id, tool, outcome)]
                for index, bound in enumerate(probe_duration_buckets):
                    lines.append(
                        "trussium_harness_computer_tool_duration_seconds_bucket"
                        f'{{{labels},le="{bound:g}"}} {histogram["buckets"][index]}'
                    )
                lines.extend([
                    f'trussium_harness_computer_tool_duration_seconds_bucket{{{labels},le="+Inf"}} {histogram["count"]}',
                    f"trussium_harness_computer_tool_duration_seconds_sum{{{labels}}} {histogram['sum']:.6f}",
                    f"trussium_harness_computer_tool_duration_seconds_count{{{labels}}} {histogram['count']}",
                ])
        return Response(content="\n".join(lines) + "\n", media_type="text/plain; version=0.0.4")

    @app.get("/")
    @app.get("/chat")
    @app.get("/chat/{session_id}")
    @app.get("/workspace")
    @app.get("/workspace/session/{session_id}")
    @app.get("/projects")
    @app.get("/settings/{section}")
    async def index() -> Any:
        index_file = ui_dir / "index.html"
        if index_file.is_file():
            # The HTML points at a content-hashed bundle. Do not let the browser
            # keep an old index.html after a rebuild, otherwise the new UI fixes
            # appear not to have deployed until a cache-busting URL is used.
            return FileResponse(index_file, headers={"Cache-Control": "no-store, max-age=0"})
        return HTMLResponse(
            "<html><body><h1>Trussium Agent Harness API</h1>"
            "<p>Build the frontend in <code>ui/</code> to serve the web UI.</p></body></html>"
        )

    return app


def serve_ui(*, host: str = "127.0.0.1", port: int = 8787) -> None:
    uvicorn.run(create_app(), host=host, port=port)
