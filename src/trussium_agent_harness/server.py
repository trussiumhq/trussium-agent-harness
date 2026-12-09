"""Local FastAPI + SSE server for the Trussium Agent Harness UI."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import queue
import threading
import time
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse, urlunparse

import httpx
import uvicorn
import websockets
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from trussium_agent_harness.config import (
    DEFAULT_CLOUD_SANDBOX_URL,
    DEFAULT_CLOUD_TRUSSIUM_URL,
    DEFAULT_K8S_SANDBOX_URL,
    DEFAULT_K8S_TRUSSIUM_URL,
    HarnessConfig,
)
from trussium_agent_harness.loop import AgentHarness, MCPSandboxClient
from trussium_agent_harness.model_discovery import (
    ModelCatalog,
    ModelDiscoveryCache,
    ModelDiscoveryScope,
)
from trussium_agent_harness.store import (
    HarnessSettings,
    HarnessStore,
    ProjectCreate,
    ProjectFolder,
    ProjectFolderCreate,
    ProjectRecord,
    RunRecord,
    SessionCreate,
    SessionMessage,
    SessionRecord,
    SessionUpdate,
)


def _hosted_image_configured() -> bool:
    """Whether the selected cloud route can use the hosted image adapter.

    The adapter is configured on the Cloud API, so the harness must not require
    provider credentials in its own process. A direct provider URL or stub still
    enables local development; otherwise the production cloud endpoint is the
    hosted route when a non-local Trussium URL is configured (or by default).
    """
    if os.getenv("TRUSSIUM_IMAGE_PROVIDER_URL", "").strip():
        return True
    if os.getenv("TRUSSIUM_IMAGE_PROVIDER_MODE", "").strip().lower() == "stub":
        return True
    cloud_url = os.getenv("TRUSSIUM_URL", DEFAULT_CLOUD_TRUSSIUM_URL).strip()
    parsed = urlparse(cloud_url)
    return parsed.scheme in {"http", "https"} and parsed.hostname not in {"127.0.0.1", "localhost"}


class ProjectMemoryUpdate(BaseModel):
    content: str


class RunAttachment(BaseModel):
    """Ephemeral file supplied with a run; bytes are never persisted."""

    name: str = Field(min_length=1, max_length=256)
    media_type: str = Field(min_length=1, max_length=128)
    data: str = Field(min_length=1, max_length=12_000_000)


class RunStartRequest(BaseModel):
    goal: str = Field(min_length=1, max_length=8000)
    project_id: str | None = None
    session_id: str | None = None
    coding_model: str | None = None
    vision_model: str | None = None
    max_steps: int = Field(default=20, ge=1, le=100)
    max_tokens: int | None = Field(default=None, ge=1)
    reasoning_effort: str = "auto"
    max_cost_usd: float | None = Field(default=None, gt=0.0)
    attachments: list[RunAttachment] = Field(default_factory=list, max_length=4)

class ImageGenerateRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    project_id: str | None = None
    session_id: str | None = None
    model: str | None = None
    size: str | None = None
    quality: str | None = None


_ATTACHMENT_TEXT_TYPES = {"text/plain", "text/markdown", "text/csv", "text/html", "application/json", "application/xml", "application/javascript", "text/javascript", "text/typescript", "application/x-python", "text/x-python", "text/css", "application/sql"}
_ATTACHMENT_IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}


def _normalise_attachments(items: list[RunAttachment]) -> list[dict[str, Any]]:
    """Validate and convert browser data URLs into provider message parts."""
    parts: list[dict[str, Any]] = []
    for item in items:
        media_type = item.media_type.lower().split(";", 1)[0].strip()
        name = Path(item.name).name
        raw = item.data.split(",", 1)[1] if item.data.startswith("data:") and "," in item.data else item.data
        if media_type in _ATTACHMENT_IMAGE_TYPES or media_type == "application/pdf":
            parts.append({"name": name, "media_type": media_type, "data": raw, "kind": "binary"})
        elif media_type in _ATTACHMENT_TEXT_TYPES or media_type.startswith("text/"):
            try:
                decoded = base64.b64decode(raw).decode("utf-8", errors="replace")
            except (ValueError, UnicodeError) as exc:
                raise HTTPException(status_code=400, detail=f"invalid_attachment:{name}") from exc
            parts.append({"name": name, "media_type": media_type, "text": decoded[:200_000], "kind": "text"})
        else:
            raise HTTPException(status_code=415, detail=f"unsupported_attachment_type:{media_type}")
    return parts


# Safe defaults for a shared free-tier harness. Cloud-side quotas remain authoritative.
FREE_TIER_MAX_STEPS = 12
FREE_TIER_MAX_OUTPUT_TOKENS = 4096
# Hosted image generation is deliberately capped independently from text.  The
# cloud service is the source of truth for authenticated accounts; these values
# let the local harness explain the route and keep an unauthenticated demo safe.
FREE_TIER_IMAGE_CREDITS = 3
IMAGE_CREDIT_COST = 1

# Conservative harness-side budgets for free-tier models. Provider quotas remain
# authoritative; these limits prevent a single run from exhausting the local
# free-tier allowance and are intentionally easy to revise as plans change.
MODEL_FREE_TIER_LIMITS: dict[str, tuple[int, int]] = {
    "gemini-2.5-flash-lite": (12, 4096),
    "gemini-3.5-flash-lite": (12, 4096),
    "gemini-3.8-flash": (12, 4096),
}


def _model_free_tier_limits(model: str) -> tuple[int, int]:
    normalized = model.strip().lower()
    for name, limits in MODEL_FREE_TIER_LIMITS.items():
        if normalized == name or normalized.startswith(f"{name}-"):
            return limits
    return FREE_TIER_MAX_STEPS, FREE_TIER_MAX_OUTPUT_TOKENS


class CloudAuthLoginRequest(BaseModel):
    token: str = Field(min_length=1)
    email: str | None = None
    plan: str = "free"
    cloud_url: str = "https://trussium.cloud"


class ApprovalDecisionRequest(BaseModel):
    approved: bool


class BrowserNavigateRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2048)


class BrowserScrollRequest(BaseModel):
    delta_x: int = Field(default=0, ge=-5000, le=5000)
    delta_y: int = Field(default=500, ge=-5000, le=5000)


class BrowserScreenshotRequest(BaseModel):
    full_page: bool = False


class BrowserClickRequest(BaseModel):
    x: int = Field(ge=0, le=10000)
    y: int = Field(ge=0, le=10000)


class BrowserTypeRequest(BaseModel):
    text: str = Field(default="", max_length=4000)
    key: str | None = Field(default=None, max_length=64)
    submit: bool = False


@dataclass
class _ActiveRun:
    events: queue.Queue[dict[str, Any] | None] = field(default_factory=queue.Queue)
    history: list[dict[str, Any]] = field(default_factory=list)
    approval_event: threading.Event = field(default_factory=threading.Event)
    approval_decision: bool = False
    pending_approval: bool = False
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
    make_sandbox = sandbox_factory or MCPSandboxClient
    ui_dir = static_dir or (Path(__file__).resolve().parent / "static")
    active_runs: dict[str, _ActiveRun] = {}
    runs_lock = threading.Lock()
    discovery_cache = ModelDiscoveryCache()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        try:
            yield
        finally:
            if owned_store:
                active_store.close()

    app = FastAPI(title="Trussium Agent Harness UI", version="0.1.0", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/health/live")
    async def health_live() -> dict[str, str]:
        return {"status": "ok"}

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

    @app.get("/api/settings")
    async def get_settings() -> HarnessSettings:
        return active_store.get_settings()

    @app.put("/api/settings")
    async def update_settings(payload: HarnessSettings) -> HarnessSettings:
        updated = active_store.update_settings(payload)
        discovery_cache.invalidate()
        return updated

    def _credentials_path() -> Path:
        override = os.environ.get("TRUSSIUM_CREDENTIALS_PATH", "").strip()
        return Path(override) if override else Path.home() / ".trussium" / "credentials.json"

    def _stored_cloud_token() -> str:
        """Return a non-expired Firebase ID token, without logging or exposing it."""
        try:
            data = json.loads(_credentials_path().read_text(encoding="utf-8"))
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
            data = json.loads(_credentials_path().read_text(encoding="utf-8"))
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

    def _cloud_workspace(token: str, project_id: str | None) -> str:
        """Resolve the Cloud API workspace from the signed-in token claims."""
        try:
            parts = token.split(".")
            if len(parts) == 3:
                padded = parts[1] + ("=" * ((4 - len(parts[1]) % 4) % 4))
                claims = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
                workspaces = claims.get("trussium:workspaces")
                if isinstance(workspaces, list) and workspaces and isinstance(workspaces[0], str):
                    return workspaces[0]
        except (ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError):
            pass
        return os.getenv("TRUSSIUM_CLOUD_WORKSPACE", "ws-trussium-cloud").strip() or (project_id or "default")

    @app.get("/api/auth/status")
    async def get_auth_status() -> dict[str, Any]:
        """Return Trussium Cloud sign-in status without exposing the raw token."""
        cred_path = _credentials_path()
        if cred_path.exists():
            try:
                data = json.loads(cred_path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and _stored_cloud_token():
                    return {
                        "signed_in": True,
                        "email": data.get("email") or "Connected",
                        "plan": data.get("plan") or "free",
                        "cloud_url": data.get("cloud_url") or "https://trussium.cloud",
                    }
            except (OSError, ValueError):
                pass
        result = {
            "signed_in": False,
            "email": None,
            "plan": None,
            "cloud_url": "https://trussium.cloud",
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
        """Store Trussium Cloud credentials locally with 0600 permissions."""
        cred_path = _credentials_path()
        cred_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "token": req.token.strip(),
            "email": (req.email or "").strip() or "Connected",
            "plan": req.plan.strip() or "free",
            "cloud_url": req.cloud_url.strip() or "https://trussium.cloud",
        }
        cred_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        try:
            cred_path.chmod(0o600)
        except OSError:
            pass
        hosted_image_configured = _hosted_image_configured()
        return {
            "signed_in": True,
            "email": payload["email"],
            "plan": payload["plan"],
            "cloud_url": payload["cloud_url"],
        }

    @app.post("/api/auth/logout")
    async def post_auth_logout() -> dict[str, Any]:
        """Remove stored Trussium Cloud credentials."""
        cred_path = _credentials_path()
        if cred_path.exists():
            cred_path.unlink()
        return {
            "signed_in": False,
            "email": None,
            "plan": None,
            "cloud_url": "https://trussium.cloud",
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
        if _hosted_image_configured():
            for image_model in (
                os.environ.get("TRUSSIUM_GEMINI_IMAGE_MODEL", "").strip(),
                "gemini-2.5-flash-image",
                "gemini-3.1-flash-image",
            ):
                if image_model and image_model not in found:
                    found.append(image_model)
        for configured in (settings.coding_model, settings.vision_model, settings.fallback_model):
            if configured and configured.lower() != "auto" and configured not in found:
                found.append(configured)
        return found, dict(catalog.context_limits)

    @app.get("/api/agents")
    async def list_agents() -> dict[str, Any]:
        from trussium_agent_harness.capabilities import BUILTIN_AGENTS

        return {"agents": BUILTIN_AGENTS}

    @app.get("/api/skills")
    async def list_skills(project_id: str | None = None) -> dict[str, Any]:
        from trussium_agent_harness.capabilities import discover_skills

        project = active_store.get_project(project_id) if project_id else None
        skills = discover_skills(project_root=Path(project.folder_path) if project else None)
        return {
            "skills": [
                {"name": s.name, "description": s.description, "path": s.path} for s in skills
            ]
        }

    @app.get("/api/commands")
    async def list_commands() -> dict[str, Any]:
        from trussium_agent_harness.capabilities import BUILTIN_COMMANDS

        return {"commands": [{"name": k, "description": v} for k, v in BUILTIN_COMMANDS.items()]}

    @app.get("/api/audio/capabilities")
    async def audio_capabilities() -> dict[str, Any]:
        import importlib.util
        settings = active_store.get_settings()
        cf_configured = bool((settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip() and (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip())
        return {
            "stt": {
                "cloud": True,
                "cloudflare_whisper": cf_configured,
                "whisper": importlib.util.find_spec("faster_whisper") is not None or importlib.util.find_spec("whisper") is not None,
            },
            "tts": {
                "piper": importlib.util.find_spec("piper") is not None,
                "kokoro": importlib.util.find_spec("kokoro") is not None,
            },
        }

    from fastapi import File

    @app.post("/api/audio/transcribe")
    async def transcribe_audio(file: Any = File(None)) -> dict[str, Any]:
        if file is None:
            return {"text": "", "backend": "none", "error": "no_audio_file"}
        audio_bytes = await file.read()
        if not audio_bytes:
            return {"text": "", "backend": "none", "error": "empty_audio_file"}
        if len(audio_bytes) > 20 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="audio_too_large: max 20MB for free-tier transcription")

        settings = active_store.get_settings()
        mime_type = (getattr(file, "content_type", None) or "audio/webm").split(";")[0].strip() or "audio/webm"
        gemini_key = (settings.gemini_api_key or os.getenv("GEMINI_API_KEY", "")).strip()
        cf_account_id = (settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip()
        cf_api_token = (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip()
        last_error: str | None = None

        if gemini_key:
            import base64
            gemini_model = "gemini-3.5-flash-lite"
            gemini_url = f"https://generativelanguage.googleapis.com/v1beta/models/{gemini_model}:generateContent"
            payload = {
                "contents": [{
                    "parts": [
                        {"text": "Transcribe this audio accurately. Return only the transcript text."},
                        {"inline_data": {"mime_type": mime_type, "data": base64.b64encode(audio_bytes).decode("ascii")}},
                    ]
                }]
            }
            try:
                async with httpx.AsyncClient(timeout=45.0) as client:
                    res = await client.post(gemini_url, params={"key": gemini_key}, json=payload)
                if res.status_code < 400:
                    candidates = res.json().get("candidates") or []
                    parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
                    text = " ".join(str(p.get("text") or "").strip() for p in parts if isinstance(p, dict)).strip()
                    return {"text": text, "backend": "gemini", "model": gemini_model, "fallback_used": False}
                last_error = f"gemini_stt_{res.status_code}: {res.text[:200]}"
            except Exception as exc:
                last_error = f"gemini_stt_error: {exc}"

        if cf_account_id and cf_api_token:
            cf_model = "@cf/openai/whisper"
            cf_url = f"https://api.cloudflare.com/client/v4/accounts/{quote(cf_account_id, safe='')}/ai/run/{cf_model}"
            try:
                async with httpx.AsyncClient(timeout=45.0) as client:
                    res = await client.post(
                        cf_url,
                        content=audio_bytes,
                        headers={"Authorization": f"Bearer {cf_api_token}", "Content-Type": mime_type},
                    )
                if res.status_code < 400:
                    data = res.json()
                    text = str((data.get("result") or {}).get("text") or data.get("text") or "").strip()
                    return {"text": text, "backend": "cloudflare", "model": cf_model, "fallback_used": bool(last_error)}
                last_error = f"cf_stt_{res.status_code}: {res.text[:200]}"
            except Exception as exc:
                last_error = f"cf_stt_error: {exc}"

        if last_error:
            raise HTTPException(status_code=503, detail=last_error)
        raise HTTPException(status_code=503, detail="no_stt_provider_configured")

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
        hosted_image_configured = _hosted_image_configured()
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
        if settings.gemini_api_key.strip():
            byo_models.extend(
                ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-pro"]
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
        capabilities: dict[str, dict[str, Any]] = {}
        for model in discovered:
            if model in cf_image_models:
                capabilities[model] = {
                    "chat": False,
                    "code": False,
                    "vision": False,
                    "image_generation": True,
                    "provider": "Cloudflare Workers AI",
                }
            elif model in cf_stt_models:
                capabilities[model] = {
                    "chat": False,
                    "code": False,
                    "vision": False,
                    "image_generation": False,
                    "audio_stt": True,
                    "provider": "Cloudflare Workers AI",
                }
            else:
                capabilities[model] = {
                    "chat": True,
                    "code": True,
                    "vision": True,
                    "image_generation": hosted_image_configured and ("image" in model.lower()),
                }
        return {
            "models": discovered,
            "model_capabilities": capabilities,
            "model_context_limits": reported_limits,
            "coding_model": settings.coding_model,
            "vision_model": settings.vision_model,
            "fallback_model": settings.fallback_model,
        }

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

    @app.get("/api/usage/limits")
    async def get_usage_limits(model: str | None = None) -> dict[str, Any]:
        settings = active_store.get_settings()
        selected = (model or settings.coding_model or "auto").strip()
        steps, output_tokens = _model_free_tier_limits(selected)
        hosted_image_configured = _hosted_image_configured()
        cf_image_configured = bool((settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip() and (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip())
        hf_image_configured = bool((settings.hf_token or os.getenv("HF_TOKEN", "")).strip())
        image_supported = hosted_image_configured or cf_image_configured or hf_image_configured
        current = time.gmtime()
        next_month = current.tm_year + (1 if current.tm_mon == 12 else 0), 1 if current.tm_mon == 12 else current.tm_mon + 1
        reset_at = time.strftime("%Y-%m-%dT00:00:00Z", (*next_month, 1, 0, 0, 0, 0, 0, 0))
        return {
            "plan": "free",
            "model": selected,
            "max_steps": steps,
            "max_output_tokens": output_tokens,
            "image_generation_supported": image_supported,
            "image_credits_monthly": FREE_TIER_IMAGE_CREDITS,
            "image_credits_used": 0,
            "image_credits_remaining": FREE_TIER_IMAGE_CREDITS,
            "image_credit_cost": IMAGE_CREDIT_COST,
            "image_generation_routes": (["hosted", "byo", "local"] if image_supported else ["byo", "local"]),
            "image_reset_window": "monthly",
            "image_reset_at": reset_at,
            "reset_window": "per_run",
            "provider_authoritative": True,
        }

    def _persist_generated_image(payload: ImageGenerateRequest, result: dict[str, Any]) -> dict[str, Any]:
        session_id = payload.session_id
        if not session_id:
            session = active_store.create_session(
                project_id=payload.project_id,
                title=payload.prompt[:60],
            )
            session_id = session.id
        img = result.get("image") or {}
        img_data = img.get("image_data") or ""
        media_type = img.get("image_media_type") or "image/jpeg"
        used_model = result.get("model") or "image-model"
        record = active_store.create_run(
            project_id=payload.project_id,
            goal=payload.prompt,
            session_id=session_id,
        )
        answer = f"Generated image with `{used_model}`:\n\n![Generated image](data:{media_type};base64,{img_data})"
        active_store.finish_run(record.id, status="finished", steps=1, final_answer=answer)
        active_store.append_session_message(session_id, role="user", content=payload.prompt, run_id=record.id)
        active_store.append_session_message(
            session_id,
            role="assistant",
            content=answer,
            run_id=record.id,
            attachments=[{"name": f"generated-image.{media_type.split('/')[1] or 'jpg'}", "media_type": media_type, "data": img_data}],
        )
        result["session_id"] = session_id
        return result

    @app.post("/api/image/generate")
    async def generate_image(payload: ImageGenerateRequest) -> dict[str, Any]:
        settings = active_store.get_settings()
        cf_account_id = (settings.cf_account_id or os.getenv("CF_ACCOUNT_ID", "")).strip()
        cf_api_token = (settings.cf_api_token or os.getenv("CF_API_TOKEN", "")).strip()
        if cf_account_id and cf_api_token:
            import base64
            req_model = (payload.model or "").strip()
            if req_model.startswith("@cf/") and any(k in req_model.lower() for k in ("flux", "phoenix", "lucid", "stable-diffusion", "image")):
                cf_model = req_model
            else:
                cf_model = "@cf/black-forest-labs/flux-1-schnell"
            cf_url = f"https://api.cloudflare.com/client/v4/accounts/{quote(cf_account_id, safe='')}/ai/run/{cf_model}"
            async with httpx.AsyncClient(timeout=95.0) as client:
                response = await client.post(
                    cf_url,
                    json={"prompt": payload.prompt, "steps": 4},
                    headers={"Authorization": f"Bearer {cf_api_token}"},
                )
            if response.status_code >= 400:
                raise HTTPException(status_code=response.status_code, detail=f"cf_image_failed: {response.text[:400]}")
            content_type = (response.headers.get("content-type") or "").lower()
            if "application/json" in content_type:
                data = response.json()
                img_b64 = (data.get("result") or {}).get("image")
                if not img_b64:
                    raise HTTPException(status_code=502, detail=f"cf_image_failed: {response.text[:400]}")
                return _persist_generated_image(payload, {
                    "provider": "cloudflare",
                    "model": cf_model,
                    "image": {"image_data": img_b64, "image_media_type": "image/jpeg"},
                })
            encoded = base64.b64encode(response.content).decode("ascii")
            media_type = (response.headers.get("content-type") or "image/jpeg").split(";")[0].strip()
            return _persist_generated_image(payload, {
                "provider": "cloudflare",
                "model": cf_model,
                "image": {"image_data": encoded, "image_media_type": media_type},
            })
        hf_token = (settings.hf_token or os.getenv("HF_TOKEN", "")).strip()
        if hf_token:
            import base64
            hf_url = "https://router.huggingface.co/fal-ai/fal-ai/flux/schnell"
            async with httpx.AsyncClient(timeout=95.0) as client:
                response = await client.post(
                    hf_url,
                    json={"prompt": payload.prompt},
                    headers={"Authorization": f"Bearer {hf_token}"},
                )
                if response.status_code >= 400:
                    raise HTTPException(status_code=response.status_code, detail=f"hf_image_failed: {response.text[:400]}")
                content_type = (response.headers.get("content-type") or "").lower()
                if "application/json" in content_type:
                    data = response.json()
                    images = data.get("images") or []
                    img_url = images[0].get("url") if images and isinstance(images[0], dict) else None
                    if not img_url:
                        raise HTTPException(status_code=502, detail="hf_image_failed: missing image url")
                    img_res = await client.get(img_url)
                    if img_res.status_code >= 400:
                        raise HTTPException(status_code=img_res.status_code, detail="hf_image_failed: image download failed")
                    raw_bytes = img_res.content
                    media_type = (img_res.headers.get("content-type") or "image/png").split(";")[0].strip()
                else:
                    raw_bytes = response.content
                    media_type = (response.headers.get("content-type") or "image/png").split(";")[0].strip()
            encoded = base64.b64encode(raw_bytes).decode("ascii")
            return {
                "provider": "huggingface",
                "model": "black-forest-labs/FLUX.1-schnell",
                "image": {"image_data": encoded, "image_media_type": media_type},
            }
        token = _stored_cloud_token()
        if not token:
            raise HTTPException(status_code=401, detail="cloud_auth_required")
        workspace = _cloud_workspace(token, payload.project_id)
        url = f"{settings.trussium_url.rstrip('/')}/v1/workspaces/{quote(workspace, safe='')}/media/image"
        body = {k: v for k, v in payload.model_dump().items() if k not in {"project_id"} and v is not None}
        async with httpx.AsyncClient(timeout=95.0) as client:
            response = await client.post(url, json=body, headers={"Authorization": f"Bearer {token}"})
        if response.status_code >= 400:
            raise HTTPException(status_code=response.status_code, detail=response.text[:500])
        return response.json()

    @app.post("/api/runs", status_code=201)
    async def start_run(payload: RunStartRequest) -> RunRecord:
        attachments = _normalise_attachments(payload.attachments)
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
        if project is not None and project.target == "kubernetes":
            if trussium_url == "http://127.0.0.1:9000":
                trussium_url = DEFAULT_K8S_TRUSSIUM_URL
            if sandbox_url == "http://127.0.0.1:8080/v1/mcp":
                sandbox_url = DEFAULT_K8S_SANDBOX_URL
        elif project is not None and project.target == "cloud":
            if trussium_url == "http://127.0.0.1:9000":
                trussium_url = DEFAULT_CLOUD_TRUSSIUM_URL
            if sandbox_url == "http://127.0.0.1:8080/v1/mcp":
                sandbox_url = DEFAULT_CLOUD_SANDBOX_URL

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
        model_step_limit, model_token_limit = _model_free_tier_limits(coding_model)
        config = HarnessConfig(
            trussium_url=trussium_url,
            coding_model=coding_model,
            vision_model=vision_model,
            mcp_sandbox_url=sandbox_url,
            mcp_sandbox_token=settings.mcp_sandbox_token,
            trussium_api_key=cloud_token or None,
            fallback_model=settings.fallback_model,
            reasoning_effort=payload.reasoning_effort,
            available_models=tuple(discovered),
            approval_mode=settings.approval_mode,
            max_steps=min(payload.max_steps, model_step_limit, FREE_TIER_MAX_STEPS),
            max_tokens=min(payload.max_tokens or model_token_limit, model_token_limit, FREE_TIER_MAX_OUTPUT_TOKENS),
            model_context_limits=(
                tuple(reported_limits.items()) if trussium_url == settings.trussium_url else ()
            ),
        )

        record = active_store.create_run(
            project_id=payload.project_id,
            goal=payload.goal,
            session_id=payload.session_id,
        )
        run_state = _ActiveRun()
        with runs_lock:
            active_runs[record.id] = run_state

        def prompt_fn(tool_name: str, arguments: Mapping[str, Any]) -> bool:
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
                }
            )
            signaled = run_state.approval_event.wait(timeout=300.0)
            with run_state.lock:
                run_state.pending_approval = False
                return run_state.approval_decision if signaled else False

        def worker() -> None:
            harness: AgentHarness | None = None
            try:
                harness = factory(config, prompt_fn, run_state.push)
                harness.set_pause_hook(run_state.wait_if_paused)
                if hasattr(harness, "set_cancel_checker"):
                    harness.set_cancel_checker(run_state.is_cancelled)
                if hasattr(harness, "set_subagent_cancel_checker"):
                    harness.set_subagent_cancel_checker(run_state.is_subagent_cancelled)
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
                if project_memory.strip() or project_folders:
                    from trussium_agent_harness.loop import DEFAULT_SYSTEM_PROMPT

                    extra_sections: list[str] = []
                    if project_folders:
                        folder_lines = [f"- {f.label}: {f.path}" for f in project_folders]
                        extra_sections.append("[Project Folders]\n" + "\n".join(folder_lines))
                    if project_memory.strip():
                        extra_sections.append(f"[Project Memory]\n{project_memory.strip()}")
                    run_kwargs: dict[str, Any] = {
                        "history": history,
                        "system_prompt": f"{DEFAULT_SYSTEM_PROMPT}\n\n" + "\n\n".join(extra_sections),
                    }
                    if attachments:
                        run_kwargs["attachments"] = attachments
                    result = harness.run(payload.goal, **run_kwargs)
                else:
                    run_kwargs = {"history": history}
                    if attachments:
                        run_kwargs["attachments"] = attachments
                    result = harness.run(payload.goal, **run_kwargs)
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
                        attachments=attachments,
                    )
                    if result.final_answer:
                        active_store.append_session_message(
                            payload.session_id,
                            role="assistant",
                            content=result.final_answer,
                            run_id=record.id,
                        )
            except Exception as exc:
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
                        attachments=attachments,
                    )
                    active_store.append_session_message(
                        payload.session_id,
                        role="assistant",
                        content=f"Run failed: {exc}",
                        run_id=record.id,
                    )
                run_state.push({"type": "error", "message": str(exc)})
            finally:
                if harness is not None:
                    harness.close()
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
    ) -> dict[str, Any]:
        settings = active_store.get_settings()
        client = make_sandbox(settings.mcp_sandbox_url, settings.mcp_sandbox_token)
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
        except (RuntimeError, OSError, ValueError) as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        finally:
            client.close()

    @app.post("/api/browser/navigate")
    async def browser_navigate(payload: BrowserNavigateRequest) -> dict[str, Any]:
        url = payload.url.strip()
        if "://" not in url:
            url = f"https://{url}"
        return await asyncio.to_thread(
            _run_browser_action,
            ("browser_navigate", {"url": url}),
            fallback_url=url,
        )

    @app.post("/api/browser/screenshot")
    async def browser_screenshot(
        payload: BrowserScreenshotRequest | None = None,
    ) -> dict[str, Any]:
        full_page = payload.full_page if payload is not None else False
        return await asyncio.to_thread(_run_browser_action, None, full_page=full_page)

    @app.post("/api/browser/scroll")
    async def browser_scroll(payload: BrowserScrollRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_browser_action,
            ("browser_scroll", {"delta_x": payload.delta_x, "delta_y": payload.delta_y}),
        )

    @app.post("/api/browser/click")
    async def browser_click(payload: BrowserClickRequest) -> dict[str, Any]:
        return await asyncio.to_thread(
            _run_browser_action,
            ("browser_click_at", {"x": payload.x, "y": payload.y}),
        )

    @app.post("/api/browser/type")
    async def browser_type(payload: BrowserTypeRequest) -> dict[str, Any]:
        if payload.key and not payload.text:
            action: tuple[str, Mapping[str, Any]] = ("browser_press_key", {"key": payload.key})
        elif payload.text:
            action = ("browser_type_text", {"text": payload.text, "submit": payload.submit})
        else:
            raise HTTPException(status_code=422, detail="text_or_key_required")
        return await asyncio.to_thread(_run_browser_action, action)

    @app.post("/api/browser/back")
    async def browser_back() -> dict[str, Any]:
        return await asyncio.to_thread(_run_browser_action, ("browser_back", {}))

    @app.post("/api/browser/forward")
    async def browser_forward() -> dict[str, Any]:
        return await asyncio.to_thread(_run_browser_action, ("browser_forward", {}))

    @app.websocket("/api/browser/stream")
    async def browser_stream(websocket: WebSocket) -> None:
        await websocket.accept()
        settings = active_store.get_settings()
        parsed = urlparse(settings.mcp_sandbox_url)
        ws_scheme = "wss" if parsed.scheme == "https" else "ws"
        query = f"token={quote(settings.mcp_sandbox_token)}" if settings.mcp_sandbox_token else ""
        ws_url = urlunparse((ws_scheme, parsed.netloc, "/v1/browser/stream", "", query, ""))
        headers = (
            {"Authorization": f"Bearer {settings.mcp_sandbox_token}"}
            if settings.mcp_sandbox_token
            else None
        )
        try:
            async with websockets.connect(ws_url, additional_headers=headers) as upstream:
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
                    frame = await asyncio.to_thread(_run_browser_action, None)
                    await websocket.send_json(
                        {
                            "media_type": frame["image_media_type"],
                            "data": frame["image_data"],
                            "url": frame["url"],
                        }
                    )
                    await asyncio.sleep(1.0)
            except (WebSocketDisconnect, HTTPException):
                return

    assets_dir = ui_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/")
    async def index() -> Any:
        index_file = ui_dir / "index.html"
        if index_file.is_file():
            return FileResponse(index_file)
        return HTMLResponse(
            "<html><body><h1>Trussium Agent Harness API</h1>"
            "<p>Build the frontend in <code>ui/</code> to serve the web UI.</p></body></html>"
        )

    return app


def serve_ui(*, host: str = "127.0.0.1", port: int = 8787) -> None:
    uvicorn.run(create_app(), host=host, port=port)
