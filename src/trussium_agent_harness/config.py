"""Configuration and environment switching for local and Kubernetes deployments."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Literal

ApprovalMode = Literal["prompt", "auto", "deny_side_effects"]
RuntimeTarget = Literal["local", "cloud", "kubernetes"]

DEFAULT_LOCAL_TRUSSIUM_URL = "http://127.0.0.1:9000"
DEFAULT_CLOUD_TRUSSIUM_URL = "https://trussiumhq.com"
DEFAULT_K8S_TRUSSIUM_URL = "http://trussium.trussium-system.svc.cluster.local:9000"
DEFAULT_LOCAL_SANDBOX_URL = "http://127.0.0.1:8080/v1/mcp"
DEFAULT_CLOUD_SANDBOX_URL = "https://trussiumhq.com/v1/mcp"
DEFAULT_K8S_SANDBOX_URL = (
    "http://trussium-mcp-sandbox.trussium-system.svc.cluster.local:8080/v1/mcp"
)


@dataclass(frozen=True)
class HarnessConfig:
    """Typed configuration for the Trussium agent harness."""

    trussium_url: str
    coding_model: str
    vision_model: str
    mcp_sandbox_url: str
    mcp_sandbox_token: str
    worker_ca_bundle: str | None = None
    trussium_api_key: str | None = None
    fallback_model: str = ""
    reasoning_effort: str = "auto"
    available_models: tuple[str, ...] = ()
    approval_mode: ApprovalMode = "prompt"
    max_steps: int = 20
    max_tokens: int | None = None
    model_context_limits: tuple[tuple[str, int], ...] = ()

    @classmethod
    def from_env(
        cls,
        *,
        target: RuntimeTarget = "local",
        coding_model: str | None = None,
        vision_model: str | None = None,
        approval_mode: ApprovalMode | None = None,
        max_steps: int | None = None,
    ) -> HarnessConfig:
        default_trussium = {
            "kubernetes": DEFAULT_K8S_TRUSSIUM_URL,
            "cloud": DEFAULT_CLOUD_TRUSSIUM_URL,
        }.get(target, DEFAULT_LOCAL_TRUSSIUM_URL)
        default_sandbox = {
            "kubernetes": DEFAULT_K8S_SANDBOX_URL,
            "cloud": DEFAULT_CLOUD_SANDBOX_URL,
        }.get(target, DEFAULT_LOCAL_SANDBOX_URL)
        resolved_coding = coding_model or os.environ.get("TRUSSIUM_CODING_MODEL", "gpt-4.1-mini")
        resolved_vision = vision_model or os.environ.get("TRUSSIUM_VISION_MODEL") or resolved_coding
        raw_approval = approval_mode or os.environ.get("TRUSSIUM_APPROVAL_MODE", "prompt")
        if raw_approval not in {"prompt", "auto", "deny_side_effects"}:
            raise ValueError(f"Unsupported approval mode: {raw_approval}")
        resolved_approval: ApprovalMode = raw_approval  # type: ignore[assignment]
        return cls(
            trussium_url=os.environ.get("TRUSSIUM_URL", default_trussium),
            trussium_api_key=os.environ.get("TRUSSIUM_API_KEY"),
            coding_model=resolved_coding,
            vision_model=resolved_vision,
            mcp_sandbox_url=os.environ.get("MCP_SANDBOX_URL", default_sandbox),
            mcp_sandbox_token=os.environ.get("MCP_SANDBOX_TOKEN", ""),
            worker_ca_bundle=os.environ.get("TRUSSIUM_WORKER_CA_BUNDLE") or None,
            fallback_model=os.environ.get("TRUSSIUM_FALLBACK_MODEL", ""),
            approval_mode=resolved_approval,
            max_steps=max_steps or int(os.environ.get("TRUSSIUM_MAX_STEPS", "20")),
        )
